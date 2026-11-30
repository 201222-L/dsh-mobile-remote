// v3.4：智能体团队（Team）模式——能力探测、投影/事件折叠、会话配置读写。
//
// 契约（docs/03-api.md §6.29）：
// - `GET /m/api/session-config` 的 `config.teamMode` 在宿主同时具备
//   `agentTeams.setEnabled` 与 `agentTeam` 投影时才有值，否则为 null；
// - `POST /m/api/session-config { teamEnabled }` 走内核 `agentTeams.setEnabled`，
//   休眠会话先恢复（与 /send、/commands 同一条路径）；
// - 能力缺失 → 422 `team-mode-unsupported`，不静默成功。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  apply,
  foldTeamModeFromEvents,
  teamModeCapabilityOf,
  teamModeViewOf,
} from '../lib/index.js';

const config = {
  path: '/m', authToken: 'test-token-long-enough', cookieName: 'dsh_mobile_token', trustedHosts: [],
  sessionTtlMs: 60000, rechargeUrl: 'https://example.test', maxConnections: 4,
  pushUrls: [], pushCooldownMs: 1000, doneGraceMs: 1000, pushContent: 'minimal',
  rateLimit: {}, lanBridge: { enabled: false }, approvalMode: 'desktop',
};

const session = { id: 'existing', header: { cwd: process.cwd() }, snapshotEvents: () => [] };

/**
 * 装配一个只关心团队模式的最小宿主。
 * @param {object} options 宿主变体。
 * @returns {{route: Function, calls: object[], setEnabled: Function|null, resume: Function[]}}
 */
function harness({
  projection,
  teamService = true,
  registration = true,
  live = true,
  dormantEvents = [],
  resumeResult = { agent: { id: 'existing', session } },
  resumeFlipsLive = true,
  setError,
} = {}) {
  const routes = [];
  const calls = [];
  const resumed = [];
  const agents = {
    get: id => (live && id === 'existing' ? { id, session } : undefined),
    list: () => [],
    roots: () => [],
    resume: async request => {
      resumed.push(request);
      if (resumeFlipsLive) live = true;
      return resumeResult;
    },
  };
  const services = new Map([
    ['agents', agents],
    ['sessions', { get: id => (live && id === 'existing' ? session : undefined) }],
    ['sessionQuery', { readSession: async () => ({ events: dormantEvents }) }],
    [
      'sessionProjections',
      {
        registrations: new Map(registration ? [['agentTeam', {}]] : []),
        stateOf: (_session, name) => (name === 'agentTeam' ? projection : undefined),
      },
    ],
    [
      'typertGateway',
      {
        async invokeRpc() { return { ok: true, value: {} }; },
        async stream() {
          return (async function* () {
            yield { type: 'baseline', value: { projections: { existing: { values: {} } } } };
          })();
        },
      },
    ],
  ]);
  if (teamService) {
    services.set('agentTeams', {
      isEnabled: () => projection?.enabled === true,
      setEnabled: async (agent, enabled) => {
        calls.push({ agent, enabled });
        if (setError) throw setError;
      },
    });
  }
  const ctx = {
    webServer: { host: '127.0.0.1', port: 3080, register(route) { routes.push(route); return () => {}; } },
    logger: { info() {}, warn() {}, error() {} },
    get: name => services.get(name),
    provide: (name, value) => services.set(name, value),
    on: () => () => {},
    effect: cb => { const d = cb?.(); return typeof d === 'function' ? d : () => {}; },
    inject() {}, waterfall: async () => 'unavailable',
  };
  const dispose = apply(ctx, config);
  return {
    route: routes.find(r => r.path === '/m/api').handler,
    calls,
    resumed,
    dispose,
    registrations: services.get('sessionProjections').registrations,
  };
}

async function request(route, path, body) {
  const req = new EventEmitter();
  req.url = path; req.method = body === undefined ? 'GET' : 'POST';
  req.headers = { host: '127.0.0.1', 'x-mobile-token': config.authToken, 'content-type': 'application/json' };
  req.socket = { remoteAddress: '127.0.0.1' };
  const res = new EventEmitter();
  let text = '';
  res.headersSent = false;
  res.writeHead = status => { res.statusCode = status; res.headersSent = true; };
  res.write = value => { text += value; return true; };
  res.end = value => { if (value) text += value; res.emit('finish'); };
  res.destroy = () => res.emit('close');
  const done = new Promise(resolve => res.once('finish', resolve));
  route(req, res);
  if (body !== undefined) queueMicrotask(() => {
    req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end');
  });
  await done;
  return { status: res.statusCode, body: JSON.parse(text || '{}') };
}

test('能力位要求服务与投影同时存在，缺一不声明支持', () => {
  const scoped = services => ({
    get: name => services[name],
    logger: { warn() {} },
  });
  const projections = { registrations: new Map([['agentTeam', {}]]) };
  const service = { setEnabled: async () => {} };
  assert.deepEqual(
    teamModeCapabilityOf(scoped({ sessionProjections: projections, agentTeams: service })),
    { supported: true, readable: true, writable: true },
  );
  assert.deepEqual(
    teamModeCapabilityOf(scoped({ sessionProjections: projections })),
    { supported: false, readable: true, writable: false },
  );
  assert.deepEqual(
    teamModeCapabilityOf(scoped({ agentTeams: service })),
    { supported: false, readable: false, writable: true },
  );
  // get 抛错也不能让端点 500。
  assert.deepEqual(
    teamModeCapabilityOf({ get() { throw new Error('boom'); } }),
    { supported: false, readable: false, writable: false },
  );
});

test('投影归一：tasks 计数并保留 failure，缺失投影返回 null', () => {
  assert.equal(teamModeViewOf(undefined), null);
  assert.equal(teamModeViewOf(null), null);
  assert.deepEqual(teamModeViewOf({ enabled: true, tasks: [{ id: 'a' }, { id: 'b' }] }), { enabled: true, tasks: 2 });
  assert.deepEqual(
    teamModeViewOf({ enabled: false, tasks: [], failure: 'TEAM_TASK_STALE_REVISION' }),
    { enabled: false, tasks: 0, failure: 'TEAM_TASK_STALE_REVISION' },
  );
  // 空字符串 failure 不下发，避免 App 当成真错误。
  assert.equal('failure' in teamModeViewOf({ enabled: false, tasks: [], failure: '' }), false);
});

test('事件折叠：显式选择优先，无选择时有未删除任务即开启', () => {
  assert.deepEqual(foldTeamModeFromEvents([]), { enabled: false, explicit: false, tasks: 0 });
  assert.deepEqual(
    foldTeamModeFromEvents([{ type: 'team/mode', data: { enabled: true } }]),
    { enabled: true, explicit: true, tasks: 0 },
  );
  assert.deepEqual(
    foldTeamModeFromEvents([
      { type: 'team/mode', data: { enabled: true } },
      { type: 'team/mode', data: { enabled: false } },
    ]),
    { enabled: false, explicit: true, tasks: 0 },
  );
  const task = (id, status) => ({ type: 'team/task', data: { task: { id, status } } });
  // 没有显式选择 + 有任务 → 开启（与内核持久化规则一致）。
  assert.deepEqual(foldTeamModeFromEvents([task('task-1', 'in_progress')]), { enabled: true, explicit: false, tasks: 1 });
  // 同一任务多条快照只按最新一条计数。
  assert.deepEqual(
    foldTeamModeFromEvents([task('task-1', 'pending'), task('task-1', 'completed')]),
    { enabled: true, explicit: false, tasks: 1 },
  );
  assert.deepEqual(
    foldTeamModeFromEvents([task('task-1', 'completed'), task('task-1', 'deleted'), task('task-2', 'pending')]),
    { enabled: true, explicit: false, tasks: 1 },
  );
  // 显式关闭压过历史任务板。
  assert.deepEqual(
    foldTeamModeFromEvents([task('task-1', 'pending'), { type: 'team/mode', data: { enabled: false } }]),
    { enabled: false, explicit: true, tasks: 1 },
  );
});

test('GET 会话配置：活会话读 agentTeam 投影', async () => {
  const h = harness({ projection: { enabled: true, tasks: [{ id: 'task-1' }] } });
  try {
    const result = await request(h.route, '/m/api/session-config?sessionId=existing');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.config.teamMode, { supported: true, enabled: true, tasks: 1, source: 'projection' });
  } finally { h.dispose?.(); }
});

test('GET 会话配置：宿主没有团队服务时 teamMode 为 null', async () => {
  const h = harness({ projection: { enabled: true, tasks: [] }, teamService: false });
  try {
    const result = await request(h.route, '/m/api/session-config?sessionId=existing');
    assert.equal(result.status, 200);
    assert.equal(result.body.config.teamMode, null);
  } finally { h.dispose?.(); }
});

test('GET 会话配置：休眠会话用事件折叠，不冒充已关闭', async () => {
  const h = harness({
    live: false,
    dormantEvents: [{ type: 'team/task', data: { task: { id: 'task-9', status: 'pending' } } }],
  });
  try {
    const result = await request(h.route, '/m/api/session-config?sessionId=existing');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.config.teamMode, { supported: true, enabled: true, tasks: 1, source: 'task-board' });
  } finally { h.dispose?.(); }
});

test('POST 团队模式：活会话直接调用内核 setEnabled', async () => {
  const h = harness({ projection: { enabled: false, tasks: [] } });
  try {
    const result = await request(h.route, '/m/api/session-config', { sessionId: 'existing', teamEnabled: true });
    assert.equal(result.status, 200);
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].enabled, true);
    assert.equal(h.calls[0].agent.id, 'existing');
    assert.equal(h.resumed.length, 0);
  } finally { h.dispose?.(); }
});

test('POST 团队模式：休眠会话先恢复再切换，不报 session-not-found', async () => {
  const h = harness({ live: false });
  try {
    const result = await request(h.route, '/m/api/session-config', { sessionId: 'existing', teamEnabled: true });
    assert.equal(result.status, 200);
    assert.equal(h.resumed.length, 1);
    assert.equal(h.resumed[0].resumeSessionId, 'existing');
    assert.equal(h.calls.length, 1);
  } finally { h.dispose?.(); }
});

test('POST 团队模式：能力缺失返回 422，不静默成功', async () => {
  const h = harness({ teamService: false });
  try {
    const result = await request(h.route, '/m/api/session-config', { sessionId: 'existing', teamEnabled: true });
    assert.equal(result.status, 422);
    assert.equal(result.body.error, 'team-mode-unsupported');
    assert.equal(h.calls.length, 0);
  } finally { h.dispose?.(); }
});

test('POST 团队模式：非布尔值 400，内核报错按码透传', async () => {
  const bad = harness({});
  try {
    const result = await request(bad.route, '/m/api/session-config', { sessionId: 'existing', teamEnabled: 'yes' });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'bad-request');
    assert.equal(bad.calls.length, 0);
  } finally { bad.dispose?.(); }

  const failing = harness({
    setError: Object.assign(new Error('only the root may select team mode'), { code: 'TEAM_NOT_ROOT' }),
  });
  try {
    const result = await request(failing.route, '/m/api/session-config', { sessionId: 'existing', teamEnabled: true });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'TEAM_NOT_ROOT');
  } finally { failing.dispose?.(); }
});

test('POST 团队模式：恢复失败给 409 session-not-live 而不是假装成功', async () => {
  const h = harness({ live: false, resumeResult: null, resumeFlipsLive: false });
  try {
    const result = await request(h.route, '/m/api/session-config', { sessionId: 'existing', teamEnabled: true });
    assert.equal(result.status, 409);
    assert.equal(result.body.error, 'session-not-live');
    assert.equal(h.calls.length, 0);
  } finally { h.dispose?.(); }
});
