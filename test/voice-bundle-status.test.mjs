// bundle 状态：host-local 不可用原因细分（voice-input-bundle 状态）的隔离测试。
//
// 覆盖：
// - 只读判定：profile package.json 的 dsh.profile.bundles 声明 → declared/absent；
//   文件缺失、JSON 损坏、bundles 形状异常、无 profileContext → unknown（fail-closed）；
// - 原因映射：declared → pending-restart；absent → disabled；unknown → speech-service-missing；
// - catalog：三种原因出现在 host-local 占位（available:false），形状不新增字段；
//   非法/伪造原因一律回退 speech-service-missing，不泄露路径/凭据；
// - 真实 apply() + 假 ctx + 假 profile 目录：GET /m/api/voice/catalog 端到端；
// - 服务存在时形状与 完全一致（不被 影响）。
//
// 不访问真实宿主、不加载/import 语音 bundle、不 prepare、不下载、不写任何 profile。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/index.js';
import {
	HOST_LOCAL_PROVIDER_ID,
	VOICE_INPUT_BUNDLE_PACKAGE,
	VOICE_REASONS,
	buildVoiceCatalog,
	hostLocalUnavailableReasonFor,
	readVoiceSnapshot,
	unavailableHostLocalProvider,
} from '../lib/voice-capabilities.js';
import {
	VOICE_INPUT_BUNDLE_STATE,
	readVoiceInputBundleState,
	resolveHostLocalUnavailableReason,
} from '../lib/voice-bundle-state.js';
import { createVoiceAdapter } from '../lib/voice-adapter.js';

const BUNDLE = '@deepseek-ai/dsh-experimental-voice-input-bundle';

/** 云端 provider info（与 voice-cloud-provider.js 的冻结 info 同形）。 */
const cloudInfo = {
	id: 'deepseek-cloud',
	name: 'DeepSeek ASR (cloud)',
	location: 'cloud',
	languages: ['auto', 'zh'],
};

/** 假 profile 目录：写入给定的 package.json 文本。 */
function profileDirWith(packageJson) {
	const dir = mkdtempSync(join(tmpdir(), 'dsh196-profile-'));
	if (packageJson !== undefined) {
		writeFileSync(join(dir, 'package.json'), typeof packageJson === 'string'
			? packageJson
			: JSON.stringify(packageJson));
	}
	return dir;
}

function profileWithBundles(bundles) {
	return profileDirWith({ name: 'dsh-profile-web', dsh: { profile: { bundles } } });
}

// ── 只读判定 ──────────────────────────────────────────────────────────────

test('bundles 含 bundle → declared', () => {
	const dir = profileWithBundles(['@deepseek-ai/dsh-base', BUNDLE]);
	try {
		assert.equal(readVoiceInputBundleState({ profileDir: dir }), VOICE_INPUT_BUNDLE_STATE.DECLARED);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('bundles 不含 bundle → absent（模拟用户移除声明）', () => {
	const dir = profileWithBundles(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']);
	try {
		assert.equal(readVoiceInputBundleState({ profileDir: dir }), VOICE_INPUT_BUNDLE_STATE.ABSENT);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('bundles 为空数组 → absent（不猜成 unknown）', () => {
	const dir = profileWithBundles([]);
	try {
		assert.equal(readVoiceInputBundleState({ profileDir: dir }), VOICE_INPUT_BUNDLE_STATE.ABSENT);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('读不到/形状异常 → unknown（fail-closed，不猜「未启用」）', () => {
	const missingFile = profileDirWith(undefined);
	const brokenJson = profileDirWith('{ not json');
	const noProfile = profileDirWith({ name: 'dsh-profile-web' });
	const bundlesNotArray = profileDirWith({ dsh: { profile: { bundles: BUNDLE } } });
	const bundlesNonString = profileDirWith({ dsh: { profile: { bundles: [BUNDLE, 42] } } });
	const nullDoc = profileDirWith('null');
	const dirs = [missingFile, brokenJson, noProfile, bundlesNotArray, bundlesNonString, nullDoc];
	try {
		for (const dir of dirs) {
			assert.equal(
				readVoiceInputBundleState({ profileDir: dir }),
				VOICE_INPUT_BUNDLE_STATE.UNKNOWN,
				dir,
			);
		}
		// 非目录/空串/非字符串同样 fail-closed。
		for (const profileDir of ['', '   ', undefined, null, 42, {}]) {
			assert.equal(readVoiceInputBundleState({ profileDir }), VOICE_INPUT_BUNDLE_STATE.UNKNOWN);
		}
	} finally {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	}
});

test('读取实现抛错（权限等）→ unknown，不向外抛', () => {
	const state = readVoiceInputBundleState({
		profileDir: '/nonexistent-profile',
		readFile: () => { throw new Error('EACCES /home/secret/path'); },
	});
	assert.equal(state, VOICE_INPUT_BUNDLE_STATE.UNKNOWN);
});

test('状态 → 原因码映射（未知一律回退 speech-service-missing 语义）', () => {
	assert.equal(
		hostLocalUnavailableReasonFor('declared'),
		VOICE_REASONS.VOICE_INPUT_BUNDLE_PENDING_RESTART,
	);
	assert.equal(
		hostLocalUnavailableReasonFor('absent'),
		VOICE_REASONS.VOICE_INPUT_BUNDLE_DISABLED,
	);
	for (const state of ['unknown', '', 'declared-but-broken', undefined, null]) {
		assert.equal(hostLocalUnavailableReasonFor(state), VOICE_REASONS.SERVICE_MISSING);
	}
});

test('resolveHostLocalUnavailableReason 组合判定（真实假 profile 目录）', () => {
	const declared = profileWithBundles([BUNDLE]);
	const absent = profileWithBundles(['@deepseek-ai/dsh-base']);
	try {
		assert.equal(
			resolveHostLocalUnavailableReason({ profileDir: declared }),
			'voice-input-bundle-pending-restart',
		);
		assert.equal(
			resolveHostLocalUnavailableReason({ profileDir: absent }),
			'voice-input-bundle-disabled',
		);
		assert.equal(
			resolveHostLocalUnavailableReason({ profileDir: '/nonexistent-profile' }),
			'speech-service-missing',
		);
	} finally {
		rmSync(declared, { recursive: true, force: true });
		rmSync(absent, { recursive: true, force: true });
	}
});

// ── catalog 投影 ─────────────────────────────────────────────────────────

test('catalog 三种原因均投影为 host-local 占位，形状不新增字段', async () => {
	for (const [reason, expected] of [
		['voice-input-bundle-pending-restart', 'voice-input-bundle-pending-restart'],
		['voice-input-bundle-disabled', 'voice-input-bundle-disabled'],
		['speech-service-missing', 'speech-service-missing'],
	]) {
		const view = await buildVoiceCatalog({
			getService: () => undefined,
			getController: () => undefined,
			staticProviders: [cloudInfo],
			resolveKey: async () => false,
			hostLocalReason: reason,
		});
		assert.equal(view.ok, true, reason);
		assert.equal(view.supported, true, reason);
		const local = view.providers.find((p) => p.id === HOST_LOCAL_PROVIDER_ID);
		assert.ok(local, reason);
		assert.deepEqual(Object.keys(local).sort(), [
			'available', 'id', 'languages', 'location', 'name', 'preparation', 'reason',
		]);
		assert.equal(local.available, false, reason);
		assert.equal(local.reason, expected, reason);
		// 不可用 provider 不带 configured。
		assert.equal('configured' in local, false, reason);
		assert.equal(view.providers.some((p) => p.available !== false && p.id === HOST_LOCAL_PROVIDER_ID), false);
	}
});

test('非法/伪造原因 → 回退 speech-service-missing，不泄露其内容', async () => {
	const forged = '/home/user/secret-project/sk-LEAK';
	const view = await buildVoiceCatalog({
		getService: () => undefined,
		staticProviders: [cloudInfo],
		hostLocalReason: forged,
	});
	const local = view.providers.find((p) => p.id === HOST_LOCAL_PROVIDER_ID);
	assert.equal(local.reason, VOICE_REASONS.SERVICE_MISSING);
	assert.ok(!JSON.stringify(view).includes('sk-LEAK'));
	assert.ok(!JSON.stringify(view).includes('/home/user'));
});

test('占位构造函数白名单（直接调用也不接受任意 reason）', () => {
	assert.equal(unavailableHostLocalProvider('voice-input-bundle-disabled').reason, 'voice-input-bundle-disabled');
	assert.equal(unavailableHostLocalProvider('voice-input-bundle-pending-restart').reason, 'voice-input-bundle-pending-restart');
	assert.equal(unavailableHostLocalProvider('provider-unprepared').reason, 'speech-service-missing');
	assert.equal(unavailableHostLocalProvider().reason, 'speech-service-missing');
});

test('服务存在时 catalog 形状与基线一致', async () => {
	const service = {
		snapshot: () => ({
			providers: [
				{
					id: 'sensevoice-local',
					name: 'SenseVoiceSmall (INT8)',
					location: 'host-local',
					languages: ['auto', 'zh'],
					preparation: { phase: 'unprepared' },
				},
				cloudInfo,
			],
		}),
	};
	const view = await buildVoiceCatalog({
		getService: () => service,
		getController: () => undefined,
		resolveKey: async () => true,
		// 即便注入了原因，服务存在时也不得把 host-local 改成 available:false。
		hostLocalReason: 'voice-input-bundle-pending-restart',
	});
	const local = view.providers.find((p) => p.id === HOST_LOCAL_PROVIDER_ID);
	assert.equal(local.available, undefined);
	assert.equal(local.reason, undefined);
	assert.equal(local.preparation, 'unprepared');
	assert.equal(local.configured, true);
});

test('readVoiceSnapshot 在无服务时使用传入原因；默认回退 speech-service-missing', () => {
	const disabled = readVoiceSnapshot({
		getService: () => undefined,
		staticProviders: [cloudInfo],
		hostLocalReason: 'voice-input-bundle-disabled',
	});
	assert.equal(
		disabled.snapshot.providers.find((p) => p.id === HOST_LOCAL_PROVIDER_ID).reason,
		'voice-input-bundle-disabled',
	);
	const fallback = readVoiceSnapshot({ getService: () => undefined, staticProviders: [cloudInfo] });
	assert.equal(
		fallback.snapshot.providers.find((p) => p.id === HOST_LOCAL_PROVIDER_ID).reason,
		'speech-service-missing',
	);
});

// ── adapter 接线 ─────────────────────────────────────────────────────────

test('adapter catalog 从 getHostLocalUnavailableReason 取原因；抛错回退', async () => {
	const adapter = createVoiceAdapter({
		getService: () => undefined,
		getController: () => undefined,
		getStaticProviders: () => [cloudInfo],
		getHostLocalUnavailableReason: () => 'voice-input-bundle-pending-restart',
		resolveKey: async () => false,
	});
	const view = await adapter.catalog();
	assert.equal(
		view.providers.find((p) => p.id === HOST_LOCAL_PROVIDER_ID).reason,
		'voice-input-bundle-pending-restart',
	);

	const throwing = createVoiceAdapter({
		getService: () => undefined,
		getStaticProviders: () => [cloudInfo],
		getHostLocalUnavailableReason: () => { throw new Error('/home/secret sk-LEAK'); },
	});
	const thrown = await throwing.catalog();
	assert.equal(
		thrown.providers.find((p) => p.id === HOST_LOCAL_PROVIDER_ID).reason,
		'speech-service-missing',
	);
	assert.ok(!JSON.stringify(thrown).includes('sk-LEAK'));
	assert.ok(!JSON.stringify(thrown).includes('/home/secret'));
});

// ── 真实 apply() 端到端（假 ctx + 假 profile 目录） ────────────────────────

const CONFIG = {
	path: '/m',
	authToken: '1234567890123456',
	cookieName: 'dsh_mobile_token',
	trustedHosts: [],
	sessionTtlMs: 60_000,
	rechargeUrl: 'https://example.test/top-up',
	maxConnections: 4,
	pushUrls: [],
	pushCooldownMs: 1,
	doneGraceMs: 1,
	pushContent: 'minimal',
	rateLimit: {},
	lanBridge: { enabled: false, port: 3080, host: '127.0.0.1' },
	approvalMode: 'both',
};

class FakeResponse extends EventEmitter {
	constructor() {
		super();
		this.statusCode = 0;
		this.headers = {};
		this.chunks = [];
		this.writableEnded = false;
		this.destroyed = false;
	}
	writeHead(statusCode, headers = {}) { this.statusCode = statusCode; this.headers = headers; }
	write(chunk) { this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); return true; }
	end(chunk = '') {
		if (chunk !== '') this.write(chunk);
		this.writableEnded = true;
		this.emit('finish');
	}
	destroy() { this.destroyed = true; this.emit('close'); }
}

class FakeRequest extends EventEmitter {
	constructor(url, method = 'GET', headers = {}) {
		super();
		this.url = url;
		this.method = method;
		this.headers = { host: '127.0.0.1', 'x-mobile-token': CONFIG.authToken, ...headers };
		this.socket = { remoteAddress: '127.0.0.1' };
	}
}

function createHarness(services = {}) {
	const routes = [];
	const provided = new Map(Object.entries(services));
	const ctx = {
		webServer: {
			host: '127.0.0.1',
			port: 43120,
			register(spec) { routes.push(spec); return () => {}; },
		},
		logger: { warn() {}, info() {}, debug() {} },
		get(name) { return provided.get(name); },
		provide(name, value) { provided.set(name, value); },
		on() { return () => {}; },
		effect(callback) {
			const disposer = callback?.();
			return typeof disposer === 'function' ? disposer : () => {};
		},
		inject() {},
		waterfall: async () => 'unavailable',
	};
	const dispose = apply(ctx, CONFIG, {});
	return {
		route: routes.find((route) => route.path === '/m/api').handler,
		clean() { dispose?.(); },
	};
}

async function call(route, { url, method = 'GET', body } = {}) {
	const req = new FakeRequest(url, method);
	const res = new FakeResponse();
	const finished = new Promise((resolve) => res.once('finish', resolve));
	route(req, res);
	if (body !== undefined) {
		const payload = Buffer.from(JSON.stringify(body));
		if (!('content-length' in req.headers)) req.headers['content-length'] = String(payload.length);
		setImmediate(() => {
			if (res.writableEnded) return;
			req.emit('data', payload);
			req.emit('end');
		});
	}
	await finished;
	const text = Buffer.concat(res.chunks).toString('utf8');
	let parsed;
	try { parsed = JSON.parse(text); } catch { parsed = text; }
	return { status: res.statusCode, body: parsed };
}

test('端到端：真实 apply() 按 profile bundles 下发三种 host-local 原因', async () => {
	const savedKey = process.env.DEEPSEEK_API_KEY;
	delete process.env.DEEPSEEK_API_KEY;
	const cases = [];
	try {
		const declared = profileWithBundles([BUNDLE]);
		cases.push([declared, 'voice-input-bundle-pending-restart']);
		const absent = profileWithBundles(['@deepseek-ai/dsh-base']);
		cases.push([absent, 'voice-input-bundle-disabled']);
		for (const [dir, expected] of cases) {
			const h = createHarness({ profileContext: { name: 'web', dir, home: tmpdir() } });
			try {
				const res = await call(h.route, { url: '/m/api/voice/catalog' });
				assert.equal(res.status, 200, expected);
				assert.equal(res.body.ok, true);
				const local = res.body.providers.find((p) => p.id === HOST_LOCAL_PROVIDER_ID);
				assert.equal(local.available, false, expected);
				assert.equal(local.reason, expected);
				const cloud = res.body.providers.find((p) => p.id === 'deepseek-cloud');
				assert.equal(cloud.configured, false, '无 Key → configured:false');
				// 路径/文件内容绝不进入响应。
				assert.ok(!JSON.stringify(res.body).includes(dir));
				assert.ok(!JSON.stringify(res.body).includes('package.json'));
			} finally { h.clean(); }
		}

		// 无 profileContext（旧宿主形态）→ 回退 的 speech-service-missing。
		const h = createHarness({});
		try {
			const res = await call(h.route, { url: '/m/api/voice/catalog' });
			const local = res.body.providers.find((p) => p.id === HOST_LOCAL_PROVIDER_ID);
			assert.equal(local.reason, 'speech-service-missing');
		} finally { h.clean(); }
	} finally {
		for (const entry of cases) rmSync(entry[0], { recursive: true, force: true });
		if (savedKey === undefined) delete process.env.DEEPSEEK_API_KEY;
		else process.env.DEEPSEEK_API_KEY = savedKey;
	}
});

test('端到端：服务缺失时 prepare/本地转写仍 503 speech-service-missing（原因细分不改变错误码）', async () => {
	const dir = profileWithBundles([BUNDLE]);
	const h = createHarness({ profileContext: { name: 'web', dir, home: tmpdir() } });
	try {
		for (const [url, method, body] of [
			['/m/api/voice/prepare', 'POST', { providerId: HOST_LOCAL_PROVIDER_ID }],
			['/m/api/voice/transcribe', 'POST', { providerId: HOST_LOCAL_PROVIDER_ID, audioBase64: '' }],
		]) {
			const res = await call(h.route, { url, method, body });
			assert.equal(res.status, 503, url);
			assert.equal(res.body.error, 'speech-service-missing', url);
		}
	} finally {
		h.clean();
		rmSync(dir, { recursive: true, force: true });
	}
});
