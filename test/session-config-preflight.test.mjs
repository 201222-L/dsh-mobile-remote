// 回归：POST /m/api/session-config 组合字段请求先完成全部预检，再执行写入。
//
// 原行为先执行 selectModel / applyPermissionPreset，之后才校验 teamEnabled 类型、
// 团队能力位与休眠恢复；混合请求失败时会留下模型/权限的部分变更。本测试覆盖：
// - 混合请求校验失败（400/422/409/503）均零写入，配置保持不变；
// - 休眠会话恢复失败不改变模型/权限/团队，且不会继续执行后续写入；
// - 组合成功按“模型 → 权限 → 团队”原顺序执行并返回新配置；
// - 纯团队（活/休眠）、单字段请求与会话不存在分支保持既有行为。
//
// 使用最小假宿主（agents/sessions/sessionQuery/permissionPresets/sessionProjections/
// typertGateway/agentTeams），不访问真实宿主或网络；不依赖宿主私有锁或额外端点。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { apply } from '../lib/index.js';

const config = {
  path: '/m',
  authToken: 'test-token-long-enough',
  cookieName: 'dsh_mobile_token',
  trustedHosts: [],
  sessionTtlMs: 60000,
  rechargeUrl: 'https://example.test',
  maxConnections: 4,
  pushUrls: [],
  pushCooldownMs: 1000,
  doneGraceMs: 1000,
  pushContent: 'minimal',
  rateLimit: {},
  lanBridge: { enabled: false },
  approvalMode: 'desktop',
};

function harness({
  live = true,
  projection = { enabled: false, tasks: [] },
  registration = true,
  teamService = true,
  permissionService = true,
  resumeFlipsLive = true,
  resumeResult,
  setError,
  selectError,
  permissionNames = ['read-only', 'workspace-write', 'danger-full-access'],
  modelSelection = { provider: 'openai-codex', model: 'gpt-6-luna', reasoningEffort: 'low' },
} = {}) {
  const routes = [];
  const modelCalls = [];
  const permissionWrites = [];
  const teamWrites = [];
  const order = [];
  const resumed = [];
  let isLive = live;
  let currentPermission = 'workspace-write';
  let nextSelection = { ...modelSelection };
  const session = { id: 'existing', header: { cwd: process.cwd() }, snapshotEvents: () => [] };
  const resolvedAgent = { id: 'existing', session };
  const agents = {
    get: (id) => (isLive && id === 'existing' ? resolvedAgent : undefined),
    list: () => [],
    roots: () => [],
    resume: async (request) => {
      resumed.push(request);
      if (resumeFlipsLive) isLive = true;
      return resumeResult === undefined ? { agent: resolvedAgent } : resumeResult;
    },
  };
  const permissionPresets = {
    names: permissionNames,
    current: () => currentPermission,
    apply: (_session, preset) => {
      permissionWrites.push(preset);
      order.push('permission');
      currentPermission = preset;
    },
  };
  const gateway = {
    async invokeRpc(endpoint, payload, _signal, _peer) {
      modelCalls.push({ endpoint, args: payload.args });
      if (endpoint === 'session/selectModel') {
        order.push('model');
        if (selectError) return { ok: false, error: { code: 'session/model-unavailable', message: 'invalid model' } };
        const request = payload.args.request;
        nextSelection = {
          provider: request.provider,
          model: request.model,
          reasoningEffort: request.reasoningEffort ?? nextSelection.reasoningEffort,
        };
        return { ok: true, value: {} };
      }
      return { ok: true, value: {} };
    },
    async stream() {
      return (async function* () {
        yield { type: 'baseline', value: { projections: { existing: { values: { modelSelection: { next: nextSelection } } } } } };
      })();
    },
  };
  const services = new Map([
    ['agents', agents],
    ['sessions', { get: (id) => (isLive && id === 'existing' ? session : undefined) }],
    ['sessionQuery', { readSession: async () => ({ events: [] }) }],
    [
      'sessionProjections',
      {
        registrations: new Map(registration ? [['agentTeam', {}]] : []),
        stateOf: (_session, name) => (name === 'agentTeam' ? projection : undefined),
      },
    ],
    ['typertGateway', gateway],
  ]);
  if (permissionService) services.set('permissionPresets', permissionPresets);
  if (teamService) {
    services.set('agentTeams', {
      isEnabled: () => projection.enabled === true,
      setEnabled: async (agent, enabled) => {
        teamWrites.push({ agentId: agent?.id, enabled });
        order.push('team');
        if (setError) throw setError;
        projection.enabled = enabled;
      },
    });
  }
  const ctx = {
    webServer: { host: '127.0.0.1', port: 3080, register(route) { routes.push(route); return () => {}; } },
    logger: { info() {}, warn() {}, error() {} },
    get: (name) => services.get(name),
    provide: (name, value) => services.set(name, value),
    on: () => () => {},
    effect: (cb) => { const d = cb?.(); return typeof d === 'function' ? d : () => {}; },
    inject() {},
    waterfall: async () => 'unavailable',
  };
  const dispose = apply(ctx, config);
  return {
    route: routes.find((route) => route.path === '/m/api').handler,
    modelCalls,
    permissionWrites,
    teamWrites,
    order,
    resumed,
    dispose,
    projection,
  };
}

async function request(route, path, body) {
  const req = new EventEmitter();
  req.url = path;
  req.method = body === undefined ? 'GET' : 'POST';
  req.headers = { host: '127.0.0.1', 'x-mobile-token': config.authToken, 'content-type': 'application/json' };
  req.socket = { remoteAddress: '127.0.0.1' };
  const res = new EventEmitter();
  let text = '';
  res.headersSent = false;
  res.writeHead = (status) => { res.statusCode = status; res.headersSent = true; };
  res.write = (value) => { text += value; return true; };
  res.end = (value) => { if (value) text += value; res.emit('finish'); };
  res.destroy = () => res.emit('close');
  const done = new Promise((resolve) => res.once('finish', resolve));
  route(req, res);
  if (body !== undefined) {
    queueMicrotask(() => {
      req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
    });
  }
  await done;
  return { status: res.statusCode, body: JSON.parse(text || '{}') };
}

const getConfig = (h) => request(h.route, '/m/api/session-config?sessionId=existing');

function assertNoWrites(h) {
  assert.equal(h.modelCalls.length, 0, '模型选择 RPC 不应被调用');
  assert.equal(h.permissionWrites.length, 0, '权限预设不应被应用');
  assert.equal(h.teamWrites.length, 0, '团队设置不应被写入');
}

test('组合请求：非法 teamEnabled 在预检阶段拒绝，模型/权限/团队零变更', async () => {
  const h = harness();
  try {
    const before = await getConfig(h);
    assert.equal(before.body.config.model, 'gpt-6-luna');
    assert.equal(before.body.config.reasoningEffort, 'low');
    assert.equal(before.body.config.permissionPreset, 'workspace-write');
    assert.equal(before.body.config.teamMode.enabled, false);

    const result = await request(h.route, '/m/api/session-config', {
      sessionId: 'existing',
      provider: 'openai-codex',
      model: 'gpt-6-luna',
      reasoningEffort: 'high',
      permissionPreset: 'workspace-write',
      teamEnabled: 'yes',
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'bad-request');
    assertNoWrites(h);

    const after = await getConfig(h);
    assert.equal(after.body.config.provider, 'openai-codex');
    assert.equal(after.body.config.model, 'gpt-6-luna');
    assert.equal(after.body.config.reasoningEffort, 'low');
    assert.equal(after.body.config.permissionPreset, 'workspace-write');
    assert.equal(after.body.config.teamMode.enabled, false);

    // 预检失败不得占用任何锁/状态：随后纯团队请求仍可成功。
    const ok = await request(h.route, '/m/api/session-config', { sessionId: 'existing', teamEnabled: true });
    assert.equal(ok.status, 200);
    assert.deepEqual(h.teamWrites, [{ agentId: 'existing', enabled: true }]);
    assert.equal(ok.body.config.teamMode.enabled, true);
  } finally {
    h.dispose?.();
  }
});

test('组合请求：danger-full-access 缺 confirmDanger 时拒绝且不写模型', async () => {
  const h = harness();
  try {
    const result = await request(h.route, '/m/api/session-config', {
      sessionId: 'existing',
      provider: 'openai-codex',
      model: 'gpt-6-luna',
      permissionPreset: 'danger-full-access',
      teamEnabled: true,
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'risk-confirmation-required');
    assertNoWrites(h);
    const after = await getConfig(h);
    assert.equal(after.body.config.model, 'gpt-6-luna');
    assert.equal(after.body.config.permissionPreset, 'workspace-write');
    assert.equal(after.body.config.teamMode.enabled, false);
  } finally {
    h.dispose?.();
  }
});

test('组合请求：未知权限预设拒绝且零变更', async () => {
  const h = harness();
  try {
    const result = await request(h.route, '/m/api/session-config', {
      sessionId: 'existing',
      provider: 'openai-codex',
      model: 'gpt-6-luna',
      permissionPreset: 'bogus-preset',
      teamEnabled: true,
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'permission-apply-failed');
    assert.match(result.body.detail ?? '', /unknown permission preset/);
    assertNoWrites(h);
    const after = await getConfig(h);
    assert.equal(after.body.config.model, 'gpt-6-luna');
    assert.equal(after.body.config.permissionPreset, 'workspace-write');
    assert.equal(after.body.config.teamMode.enabled, false);
  } finally {
    h.dispose?.();
  }
});

test('组合请求：权限服务不可用返回 503 且不改模型/团队', async () => {
  const h = harness({ permissionService: false });
  try {
    const result = await request(h.route, '/m/api/session-config', {
      sessionId: 'existing',
      provider: 'openai-codex',
      model: 'gpt-6-luna',
      permissionPreset: 'workspace-write',
      teamEnabled: true,
    });
    assert.equal(result.status, 503);
    assert.equal(result.body.error, 'permission-apply-failed');
    assertNoWrites(h);
    const after = await getConfig(h);
    assert.equal(after.body.config.model, 'gpt-6-luna');
  } finally {
    h.dispose?.();
  }
});

test('组合请求：团队能力缺失（无服务或无投影注册）返回 422 且零变更', async () => {
  for (const options of [{ teamService: false }, { registration: false }]) {
    const h = harness(options);
    try {
      const result = await request(h.route, '/m/api/session-config', {
        sessionId: 'existing',
        provider: 'openai-codex',
        model: 'gpt-6-luna',
        reasoningEffort: 'high',
        permissionPreset: 'workspace-write',
        teamEnabled: true,
      });
      assert.equal(result.status, 422);
      assert.equal(result.body.error, 'team-mode-unsupported');
      assertNoWrites(h);
      const after = await getConfig(h);
      assert.equal(after.body.config.model, 'gpt-6-luna');
      assert.equal(after.body.config.reasoningEffort, 'low');
      assert.equal(after.body.config.permissionPreset, 'workspace-write');
    } finally {
      h.dispose?.();
    }
  }
});

test('组合请求：休眠会话恢复失败返回 409，不写模型/权限/团队', async () => {
  const h = harness({ live: false, resumeResult: null, resumeFlipsLive: false });
  try {
    const result = await request(h.route, '/m/api/session-config', {
      sessionId: 'existing',
      provider: 'openai-codex',
      model: 'gpt-6-luna',
      reasoningEffort: 'high',
      teamEnabled: true,
    });
    assert.equal(result.status, 409);
    assert.equal(result.body.error, 'session-not-live');
    assert.equal(h.resumed.length, 1);
    assert.equal(h.resumed[0]?.resumeSessionId, 'existing');
    assertNoWrites(h);
  } finally {
    h.dispose?.();
  }
});

test('既有分支：带 permissionPreset 的休眠会话仍返回 404，不触发恢复或写入', async () => {
  const h = harness({ live: false });
  try {
    const result = await request(h.route, '/m/api/session-config', {
      sessionId: 'existing',
      provider: 'openai-codex',
      model: 'gpt-6-luna',
      permissionPreset: 'workspace-write',
      teamEnabled: true,
    });
    assert.equal(result.status, 404);
    assert.equal(result.body.error, 'session-not-found');
    assert.equal(h.resumed.length, 0);
    assertNoWrites(h);
  } finally {
    h.dispose?.();
  }
});

test('组合成功：全部预检通过后按 模型→权限→团队 执行并返回新配置', async () => {
  const h = harness();
  try {
    const result = await request(h.route, '/m/api/session-config', {
      sessionId: 'existing',
      provider: 'openai-codex',
      model: 'gpt-6-luna',
      reasoningEffort: 'high',
      permissionPreset: 'workspace-write',
      teamEnabled: true,
    });
    assert.equal(result.status, 200);
    assert.deepEqual(h.order, ['model', 'permission', 'team']);
    assert.equal(h.modelCalls.length, 1);
    assert.deepEqual(h.modelCalls[0], {
      endpoint: 'session/selectModel',
      args: { request: { sessionId: 'existing', provider: 'openai-codex', model: 'gpt-6-luna', reasoningEffort: 'high' } },
    });
    assert.deepEqual(h.permissionWrites, ['workspace-write']);
    assert.deepEqual(h.teamWrites, [{ agentId: 'existing', enabled: true }]);
    assert.equal(result.body.config.model, 'gpt-6-luna');
    assert.equal(result.body.config.reasoningEffort, 'high');
    assert.equal(result.body.config.permissionPreset, 'workspace-write');
    assert.equal(result.body.config.teamMode.enabled, true);
  } finally {
    h.dispose?.();
  }
});

test('执行阶段：模型 RPC 失败时不继续写权限/团队', async () => {
  const h = harness({ selectError: true });
  try {
    const result = await request(h.route, '/m/api/session-config', {
      sessionId: 'existing',
      provider: 'openai-codex',
      model: 'gpt-6-luna',
      permissionPreset: 'workspace-write',
      teamEnabled: true,
    });
    assert.notEqual(result.status, 200);
    assert.equal(result.body.error, 'session/model-unavailable');
    assert.deepEqual(h.order, ['model']);
    assert.equal(h.permissionWrites.length, 0);
    assert.equal(h.teamWrites.length, 0);
  } finally {
    h.dispose?.();
  }
});

test('纯团队请求不回归：活会话与休眠会话恢复路径', async () => {
  const live = harness();
  try {
    const result = await request(live.route, '/m/api/session-config', { sessionId: 'existing', teamEnabled: true });
    assert.equal(result.status, 200);
    assert.deepEqual(live.teamWrites, [{ agentId: 'existing', enabled: true }]);
    assert.equal(live.resumed.length, 0);
    assert.equal(live.modelCalls.length, 0);
    assert.equal(live.permissionWrites.length, 0);
  } finally {
    live.dispose?.();
  }

  const dormant = harness({ live: false });
  try {
    const result = await request(dormant.route, '/m/api/session-config', { sessionId: 'existing', teamEnabled: true });
    assert.equal(result.status, 200);
    assert.equal(dormant.resumed.length, 1);
    assert.equal(dormant.resumed[0]?.resumeSessionId, 'existing');
    assert.deepEqual(dormant.teamWrites, [{ agentId: 'existing', enabled: true }]);
    assert.equal(dormant.modelCalls.length, 0);
  } finally {
    dormant.dispose?.();
  }
});

test('单字段请求不回归：只改模型 / 只改权限 / 只改强度', async () => {
  const h = harness();
  try {
    const modelOnly = await request(h.route, '/m/api/session-config', {
      sessionId: 'existing',
      provider: 'openai-codex',
      model: 'gpt-6-luna',
      reasoningEffort: 'high',
    });
    assert.equal(modelOnly.status, 200);
    assert.equal(h.modelCalls.length, 1);
    assert.equal(h.permissionWrites.length, 0);
    assert.equal(h.teamWrites.length, 0);

    const permissionOnly = await request(h.route, '/m/api/session-config', {
      sessionId: 'existing',
      permissionPreset: 'workspace-write',
    });
    assert.equal(permissionOnly.status, 200);
    assert.deepEqual(h.permissionWrites, ['workspace-write']);
    assert.equal(h.modelCalls.length, 1, '权限单字段请求不应新增模型写入');
    assert.equal(h.teamWrites.length, 0);

    const effortOnly = await request(h.route, '/m/api/session-config', {
      sessionId: 'existing',
      reasoningEffort: 'high',
    });
    assert.equal(effortOnly.status, 200);
    assert.equal(h.modelCalls.length, 2, '只改强度仍需一次模型选择 RPC');
    assert.deepEqual(h.modelCalls[1], {
      endpoint: 'session/selectModel',
      args: { request: { sessionId: 'existing', provider: 'openai-codex', model: 'gpt-6-luna', reasoningEffort: 'high' } },
    });
    assert.equal(h.teamWrites.length, 0);
  } finally {
    h.dispose?.();
  }
});
