// 语音输入：宿主语音 adapter 的隔离测试（S1）。
//
// 覆盖：catalog DTO 白名单/脱敏/configured、体限纯函数、请求校验（规范 WAV/大小/时长/
// 未知 provider/未准备）、并发闸门、取消超时、错误映射、abort，以及
// 「Key/音频/转写文本不进入错误或日志参数」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	VOICE_HARD_BODY_LIMIT,
	VOICE_MAX_IN_FLIGHT,
	VOICE_MIN_BODY_LIMIT,
	VoiceCancelled,
	createVoiceAdapter,
	voiceBodyLimit,
} from '../lib/voice-adapter.js';
import {
	DEFAULT_VOICE_LIMITS,
	VOICE_REASONS,
	VoiceError,
	buildVoiceCatalog,
	voiceErrorStatus,
} from '../lib/voice-capabilities.js';
import { canonicalWav, wavOfSeconds } from './fixtures/voice-wav.mjs';

const MiB = 1024 * 1024;
const WAV = canonicalWav(3200); // 0.2 s，规范 WAV
const WAV_B64 = WAV.toString('base64');

/** 构造一个宿主 provider view（默认本地、已 ready）。 */
function providerView(overrides = {}) {
	return {
		id: 'sensevoice-local',
		name: 'SenseVoiceSmall (INT8)',
		location: 'host-local',
		languages: ['auto', 'zh', 'en'],
		preparation: { phase: 'ready' },
		...overrides,
	};
}

/** 构造 controller.catalog() 形状的视图。 */
function catalogView(providers, limits = {}) {
	return {
		providers,
		selection: { providerId: providers[0]?.id ?? '', language: 'auto' },
		maxAudioBytes: limits.maxAudioBytes ?? DEFAULT_VOICE_LIMITS.maxAudioBytes,
		maxDurationSeconds: limits.maxDurationSeconds ?? DEFAULT_VOICE_LIMITS.maxDurationSeconds,
	};
}

/** 模拟 DSH speechToText.register 的注册表（isPreparable 用）。 */
function registryFor(view) {
	return {
		providers: new Map(view.providers.map((p) => [
			p.id,
			{ provider: p.location === 'cloud' ? {} : { preparation: { prepare() {} } } },
		])),
	};
}

/** 假 controller：记录调用、可切换 provider 准备状态。 */
function fakeController(state) {
	const calls = { prepare: [], cancel: [], transcribe: [] };
	return {
		calls,
		catalog: () => state.view,
		prepare(providerId) {
			calls.prepare.push(providerId);
			const provider = state.view.providers.find((p) => p.id === providerId);
			if (provider) provider.preparation = { phase: 'checking' };
		},
		async cancelPreparation(providerId) {
			calls.cancel.push(providerId);
			const provider = state.view.providers.find((p) => p.id === providerId);
			if (provider) provider.preparation = { phase: 'cancelled' };
		},
		async transcribe(request, signal) {
			calls.transcribe.push({ request, signal });
			return { text: '上海今天天气怎么样？', audioSeconds: 0.2, inferenceSeconds: 0.05 };
		},
	};
}

/** 组装 adapter + 假服务。 */
function harness(options = {}) {
	const state = { view: options.view ?? catalogView([providerView()]) };
	const controller = options.controller ?? fakeController(state);
	const logs = [];
	const service = options.service === undefined
		? { snapshot: () => state.view, ...registryFor(state.view) }
		: options.service;
	const adapter = createVoiceAdapter({
		getService: () => service,
		getController: () => (options.controllerMissing ? undefined : controller),
		getStaticProviders: options.getStaticProviders,
		getDirectProvider: options.getDirectProvider,
		resolveKey: options.resolveKey,
		logger: { warn: (message) => logs.push(message), info() {}, debug() {} },
		limits: options.limits,
		cancelTimeoutMs: options.cancelTimeoutMs,
		maxInFlight: options.maxInFlight,
	});
	return { adapter, controller, state, logs };
}

/** 断言 Promise 以指定稳定码拒绝。 */
async function rejectsWithCode(promise, code) {
	await assert.rejects(promise, (err) => {
		assert.ok(err instanceof VoiceError, `应抛 VoiceError，实际 ${err?.name}: ${err?.message}`);
		assert.equal(err.code, code);
		return true;
	});
}

test('voiceBodyLimit 是契约纯函数：8 MiB 下限、16 MiB 上限、按 maxAudioBytes 放大', () => {
	assert.equal(voiceBodyLimit(4 * MiB), 8 * MiB);
	assert.equal(voiceBodyLimit(8 * MiB), Math.ceil((8 * MiB * 4) / 3) + 8192);
	assert.equal(voiceBodyLimit(100 * MiB), VOICE_HARD_BODY_LIMIT);
	assert.equal(voiceBodyLimit(undefined), VOICE_MIN_BODY_LIMIT);
	assert.equal(voiceBodyLimit(-1), VOICE_MIN_BODY_LIMIT);
	assert.equal(voiceBodyLimit(VOICE_HARD_BODY_LIMIT), VOICE_HARD_BODY_LIMIT, '不得越过 16 MiB 硬上限');
});

test('catalog：缺服务且缺 controller → speech-service-missing（fail-closed，不伪造空 roster）', async () => {
	const { adapter, logs } = harness({ service: null, controllerMissing: true });
	await rejectsWithCode(adapter.catalog(), VOICE_REASONS.SERVICE_MISSING);
	assert.deepEqual(logs, [], 'catalog 失败不写含内容的日志');
});

test('catalog：controller.catalog 抛错 → snapshot-unavailable，不泄露错误原文', async () => {
	const state = { view: catalogView([providerView()]) };
	const controller = fakeController(state);
	controller.catalog = () => { throw new Error('boom /home/user token=abc'); };
	const adapter = createVoiceAdapter({
		getService: () => ({ snapshot: () => state.view }),
		getController: () => controller,
		logger: { warn() {} },
	});
	await rejectsWithCode(adapter.catalog(), VOICE_REASONS.SNAPSHOT_UNAVAILABLE);
});

test('catalog：白名单投影（setupEstimate 数字、downloading 进度、脱敏、configured）', async () => {
	const local = providerView({
		setupEstimate: {
			recommendedDiskBytes: 239_000_000,
			expectedMemoryBytes: 400_000_000,
			minimumMinutes: 1,
			maximumMinutes: 10,
			downloadSources: ['https://evil.example/model?token=abc'],
			url: 'https://evil.example',
		},
		downloadSources: ['https://evil.example/model'],
		apiKey: 'sk-LEAK',
	});
	const downloading = providerView({
		id: 'sensevoice-large',
		name: 'SenseVoice /home/user/models',
		preparation: { phase: 'downloading', step: 'model', completedBytes: 1024, totalBytes: 4096, source: 'https://evil.example/x' },
	});
	const cloud = providerView({
		id: 'deepseek-cloud',
		name: 'DeepSeek ASR (cloud)',
		location: 'cloud',
		preparation: { phase: 'ready' },
	});
	const { adapter } = harness({
		view: catalogView([local, downloading, cloud]),
		resolveKey: async () => 'sk-LIVE-SECRET',
	});
	const body = await adapter.catalog();
	assert.equal(body.ok, true);
	assert.equal(body.supported, true);
	assert.deepEqual(Object.keys(body).sort(), ['audioFormat', 'maxAudioBytes', 'maxDurationSeconds', 'ok', 'providers', 'supported']);
	assert.equal(body.maxAudioBytes, DEFAULT_VOICE_LIMITS.maxAudioBytes);
	assert.equal(body.maxDurationSeconds, DEFAULT_VOICE_LIMITS.maxDurationSeconds);
	assert.deepEqual(body.audioFormat, { container: 'wav', codec: 'pcm16', sampleRate: 16000, channels: 1, bitsPerSample: 16 });
	assert.equal(body.providers.length, 3);

	const [localOut, downloadingOut, cloudOut] = body.providers;
	assert.deepEqual(localOut.setupEstimate, { diskBytes: 239_000_000, memoryBytes: 400_000_000, minutesMin: 1, minutesMax: 10 });
	assert.equal(localOut.configured, true, '本地 provider 恒 configured:true');
	assert.equal('preparationProgress' in localOut, false, '非 downloading 不带进度');
	assert.equal(downloadingOut.name, 'sensevoice-large', '含路径的 name 回退到安全 id');
	assert.deepEqual(downloadingOut.preparationProgress, { completedBytes: 1024, totalBytes: 4096 });
	assert.equal(downloadingOut.preparation, 'downloading:model');
	assert.equal(cloudOut.configured, true, 'resolveKey 返回 Key → 只投影存在性 true');

	const json = JSON.stringify(body);
	for (const leak of ['sk-LIVE-SECRET', 'sk-LEAK', 'evil.example', '/home/user', 'token=abc', 'downloadSources']) {
		assert.ok(!json.includes(leak), `catalog 泄露了 ${leak}`);
	}
});

test('catalog：云端 configured 只探存在性（缺 Key/抛错 → false，Key 不进响应）', async () => {
	const cloud = providerView({ id: 'deepseek-cloud', name: 'DeepSeek ASR (cloud)', location: 'cloud' });
	for (const [resolveKey, expected] of [
		[async () => undefined, false],
		[async () => { throw new Error('credential store /home/user token=abc'); }, false],
		[async () => 'sk-SECRET', true],
	]) {
		const { adapter } = harness({ view: catalogView([providerView(cloud)]), resolveKey });
		const body = await adapter.catalog();
		assert.equal(body.providers[0].configured, expected);
		assert.ok(!JSON.stringify(body).includes('sk-SECRET'));
	}
});

test('catalog：setupEstimate 缺项/非数字 → 整块省略；非白名单 phase → unknown', async () => {
	const broken = providerView({
		setupEstimate: { recommendedDiskBytes: 1, expectedMemoryBytes: 0, minimumMinutes: 1, maximumMinutes: 10 },
		preparation: { phase: 'evil-phase', step: 'nope' },
	});
	const { adapter } = harness({ view: catalogView([broken]) });
	const body = await adapter.catalog();
	assert.equal('setupEstimate' in body.providers[0], false);
	assert.equal(body.providers[0].preparation, 'unknown');
});

test('prepare：未知 provider → 400 unknown-provider；云端 → provider-not-preparable（不触发下载）', async () => {
	const local = providerView();
	const cloud = providerView({ id: 'deepseek-cloud', name: 'DeepSeek ASR (cloud)', location: 'cloud' });
	const { adapter, controller } = harness({ view: catalogView([local, cloud]) });
	await rejectsWithCode(adapter.prepare({ providerId: 'nope' }), VOICE_REASONS.UNKNOWN_PROVIDER);
	await rejectsWithCode(adapter.prepare({}), VOICE_REASONS.UNKNOWN_PROVIDER);
	await rejectsWithCode(adapter.prepare({ providerId: 'deepseek-cloud' }), VOICE_REASONS.PROVIDER_NOT_PREPARABLE);
	assert.deepEqual(controller.calls.prepare, [], '不可准备的 provider 不得调用 prepare');
});

test('prepare：join-or-start 后立即回读 provider 状态', async () => {
	const { adapter, controller, state } = harness();
	const result = await adapter.prepare({ providerId: 'sensevoice-local' });
	assert.deepEqual(controller.calls.prepare, ['sensevoice-local']);
	assert.equal(result.ok, true);
	assert.equal(result.provider.id, 'sensevoice-local');
	assert.equal(result.provider.preparation, 'checking', '响应取自 prepare 后的新鲜快照');
	assert.equal(state.view.providers[0].preparation.phase, 'checking');
});

test('prepare/cancel：缺 controller → 503 speech-service-missing', async () => {
	const { adapter } = harness({ controllerMissing: true });
	await rejectsWithCode(adapter.prepare({ providerId: 'sensevoice-local' }), VOICE_REASONS.SERVICE_MISSING);
	await rejectsWithCode(adapter.cancel({ providerId: 'sensevoice-local' }), VOICE_REASONS.SERVICE_MISSING);
});

test('cancel：显式取消准备并回读；未知 provider 拒绝；超时 → cancel-timeout', async () => {
	const { adapter, controller } = harness();
	const result = await adapter.cancel({ providerId: 'sensevoice-local' });
	assert.deepEqual(controller.calls.cancel, ['sensevoice-local']);
	assert.equal(result.ok, true);
	assert.equal(result.provider.preparation, 'cancelled');
	await rejectsWithCode(adapter.cancel({ providerId: 'nope' }), VOICE_REASONS.UNKNOWN_PROVIDER);

	const state = { view: catalogView([providerView()]) };
	const hanging = fakeController(state);
	hanging.cancelPreparation = () => new Promise(() => {});
	const timed = createVoiceAdapter({
		getService: () => ({ snapshot: () => state.view, ...registryFor(state.view) }),
		getController: () => hanging,
		cancelTimeoutMs: 20,
		logger: { warn() {} },
	});
	await rejectsWithCode(timed.cancel({ providerId: 'sensevoice-local' }), VOICE_REASONS.CANCEL_TIMEOUT);
});

test('transcribe：规范 WAV 成功 → 只回文字/时长；显式 provider 原样传给 controller', async () => {
	const { adapter, controller } = harness();
	const result = await adapter.transcribe({ providerId: 'sensevoice-local', audioBase64: WAV_B64 });
	assert.deepEqual(result, { ok: true, text: '上海今天天气怎么样？', audioSeconds: 0.2, inferenceSeconds: 0.05 });
	assert.equal(controller.calls.transcribe.length, 1);
	const { request, signal } = controller.calls.transcribe[0];
	assert.equal(request.providerId, 'sensevoice-local');
	assert.equal(request.audioBase64, WAV_B64);
	assert.equal('language' in request, false, '未传 language 时不得补默认值');
	assert.equal(typeof signal?.aborted, 'boolean');
});

test('transcribe：显式 provider 必须在本次 roster（缺/未知/默认回退都 400）', async () => {
	const { adapter, controller } = harness();
	await rejectsWithCode(adapter.transcribe({ audioBase64: WAV_B64 }), VOICE_REASONS.UNKNOWN_PROVIDER);
	await rejectsWithCode(adapter.transcribe({ providerId: 'default', audioBase64: WAV_B64 }), VOICE_REASONS.UNKNOWN_PROVIDER);
	assert.equal(controller.calls.transcribe.length, 0, '未知 provider 绝不调用 recognition');
});

test('transcribe：非 canonical base64 / 非规范 WAV → invalid-audio；超时长 → audio-too-long', async () => {
	const { adapter, controller } = harness();
	await rejectsWithCode(adapter.transcribe({ providerId: 'sensevoice-local', audioBase64: '!!!!' }), VOICE_REASONS.INVALID_AUDIO);
	await rejectsWithCode(adapter.transcribe({ providerId: 'sensevoice-local', audioBase64: Buffer.from('not-wav').toString('base64') }), VOICE_REASONS.INVALID_AUDIO);
	await rejectsWithCode(
		adapter.transcribe({ providerId: 'sensevoice-local', audioBase64: wavOfSeconds(121).toString('base64') }),
		VOICE_REASONS.AUDIO_TOO_LONG,
	);
	assert.equal(controller.calls.transcribe.length, 0, '非法音频不得送 provider');
});

test('transcribe：体限超限 → 413 audio-too-large（在解码/调用前拒绝）', async () => {
	const { adapter, controller } = harness();
	await rejectsWithCode(
		adapter.transcribe({ providerId: 'sensevoice-local', audioBase64: 'A'.repeat(VOICE_MIN_BODY_LIMIT + 4) }),
		VOICE_REASONS.AUDIO_TOO_LARGE,
	);
	assert.equal(controller.calls.transcribe.length, 0);
});

test('transcribe：provider 未 ready/standby → 409 provider-unprepared', async () => {
	const downloading = providerView({ preparation: { phase: 'downloading', completedBytes: 1, totalBytes: 10 } });
	const { adapter, controller } = harness({ view: catalogView([downloading]) });
	await rejectsWithCode(adapter.transcribe({ providerId: 'sensevoice-local', audioBase64: WAV_B64 }), VOICE_REASONS.PROVIDER_UNPREPARED);
	assert.equal(controller.calls.transcribe.length, 0);
});

test('transcribe：并发闸门（默认 2）→ 超出回 409 busy，不排队', async () => {
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const state = { view: catalogView([providerView()]) };
	const controller = fakeController(state);
	controller.transcribe = async (request, signal) => {
		controller.calls.transcribe.push({ request, signal });
		await gate;
		return { text: 'ok', audioSeconds: 0.2, inferenceSeconds: 0.01 };
	};
	const adapter = createVoiceAdapter({
		getService: () => ({ snapshot: () => state.view, ...registryFor(state.view) }),
		getController: () => controller,
		logger: { warn() {} },
	});
	const first = adapter.transcribe({ providerId: 'sensevoice-local', audioBase64: WAV_B64 });
	const second = adapter.transcribe({ providerId: 'sensevoice-local', audioBase64: WAV_B64 });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(adapter.state().inFlight, VOICE_MAX_IN_FLIGHT);
	await rejectsWithCode(adapter.transcribe({ providerId: 'sensevoice-local', audioBase64: WAV_B64 }), VOICE_REASONS.BUSY);
	release();
	const results = await Promise.all([first, second]);
	assert.deepEqual(results.map((r) => r.ok), [true, true]);
	assert.equal(adapter.state().inFlight, 0);
});

test('transcribe：abort → VoiceCancelled，不写错误码（宿主只释放资源）', async () => {
	const state = { view: catalogView([providerView()]) };
	const controller = fakeController(state);
	controller.transcribe = (request, signal) => new Promise((_, reject) => {
		signal.addEventListener('abort', () => {
			const err = new Error('aborted');
			err.name = 'AbortError';
			reject(err);
		}, { once: true });
	});
	const adapter = createVoiceAdapter({
		getService: () => ({ snapshot: () => state.view, ...registryFor(state.view) }),
		getController: () => controller,
		logger: { warn() {} },
	});
	const ac = new AbortController();
	const pending = adapter.transcribe({ providerId: 'sensevoice-local', audioBase64: WAV_B64 }, { signal: ac.signal });
	await new Promise((resolve) => setImmediate(resolve));
	ac.abort();
	await assert.rejects(pending, (err) => err instanceof VoiceCancelled);
	assert.equal(adapter.state().inFlight, 0);
});

test('transcribe：provider 失败只映射稳定码；原始 message/Key 不进错误与日志', async () => {
	const state = { view: catalogView([providerView()]) };
	const controller = fakeController(state);
	const cases = [
		['upstream-busy', VOICE_REASONS.UPSTREAM_BUSY],
		['credentials-missing', VOICE_REASONS.CREDENTIALS_MISSING],
		['transcription-failed', VOICE_REASONS.TRANSCRIPTION_FAILED],
		['Speech provider is unavailable: sensevoice-local', VOICE_REASONS.UNKNOWN_PROVIDER],
	];
	for (const [message, expected] of cases) {
		const logs = [];
		controller.transcribe = async () => { throw new Error(message); };
		const adapter = createVoiceAdapter({
			getService: () => ({ snapshot: () => state.view, ...registryFor(state.view) }),
			getController: () => controller,
			logger: { warn: (line) => logs.push(line) },
		});
		await rejectsWithCode(adapter.transcribe({ providerId: 'sensevoice-local', audioBase64: WAV_B64 }), expected);
		assert.ok(logs.length >= 1);
		if (message === 'Speech provider is unavailable: sensevoice-local') {
			assert.ok(!logs.join(' ').includes(message), `日志泄露了原始 message：${logs.join(' ')}`);
		}
		assert.ok(logs.every((line) => line.startsWith('mobile-remote: voice ')), '日志只有固定前缀');
	}

	const logs = [];
	controller.transcribe = async () => { throw new Error('sk-LEAK /home/user/project token=abc'); };
	const adapter = createVoiceAdapter({
		getService: () => ({ snapshot: () => state.view, ...registryFor(state.view) }),
		getController: () => controller,
		logger: { warn: (line) => logs.push(line) },
	});
	await assert.rejects(
		adapter.transcribe({ providerId: 'sensevoice-local', audioBase64: WAV_B64 }),
		(err) => {
			assert.equal(err.code, VOICE_REASONS.TRANSCRIPTION_FAILED);
			assert.equal(err.message, VOICE_REASONS.TRANSCRIPTION_FAILED, '错误 message 只能是稳定码');
			assert.ok(!String(err.message).includes('sk-LEAK'));
			return true;
		},
	);
	assert.ok(!logs.join(' ').includes('sk-LEAK'));
	assert.ok(!logs.join(' ').includes('/home/user'));
});

test('transcribe：language 可选，但必须被该 provider 接受（长度 ≤ 32）', async () => {
	const { adapter, controller } = harness();
	const ok = await adapter.transcribe({ providerId: 'sensevoice-local', language: 'zh', audioBase64: WAV_B64 });
	assert.equal(ok.ok, true);
	assert.equal(controller.calls.transcribe[0].request.language, 'zh');
	await rejectsWithCode(adapter.transcribe({ providerId: 'sensevoice-local', language: 'fr', audioBase64: WAV_B64 }), VOICE_REASONS.UNKNOWN_PROVIDER);
	await rejectsWithCode(adapter.transcribe({ providerId: 'sensevoice-local', language: 'x'.repeat(33), audioBase64: WAV_B64 }), VOICE_REASONS.UNKNOWN_PROVIDER);
});

test('catalog：无 controller 时退回 speechToText.snapshot 并用默认上限', async () => {
	const state = { view: catalogView([providerView()]) };
	const adapter = createVoiceAdapter({
		getService: () => ({ snapshot: () => state.view }),
		getController: () => undefined,
		resolveKey: async () => undefined,
		logger: { warn() {} },
	});
	const body = await adapter.catalog();
	assert.equal(body.ok, true);
	assert.equal(body.maxAudioBytes, DEFAULT_VOICE_LIMITS.maxAudioBytes);
	assert.equal(body.maxDurationSeconds, DEFAULT_VOICE_LIMITS.maxDurationSeconds);
	// 但写端点仍 fail-closed（没有 controller 就无法 prepare/transcribe）。
	await rejectsWithCode(adapter.transcribe({ providerId: 'sensevoice-local', audioBase64: WAV_B64 }), VOICE_REASONS.SERVICE_MISSING);
});

test('buildVoiceCatalog 失败原因稳定码 + HTTP 映射表', () => {
	assert.equal(voiceErrorStatus(VOICE_REASONS.SERVICE_MISSING), 503);
	assert.equal(voiceErrorStatus(VOICE_REASONS.UNKNOWN_PROVIDER), 400);
	assert.equal(voiceErrorStatus(VOICE_REASONS.PROVIDER_NOT_PREPARABLE), 400);
	assert.equal(voiceErrorStatus(VOICE_REASONS.INVALID_AUDIO), 400);
	assert.equal(voiceErrorStatus(VOICE_REASONS.AUDIO_TOO_LONG), 400);
	assert.equal(voiceErrorStatus(VOICE_REASONS.AUDIO_TOO_LARGE), 413);
	assert.equal(voiceErrorStatus(VOICE_REASONS.PROVIDER_UNPREPARED), 409);
	assert.equal(voiceErrorStatus(VOICE_REASONS.BUSY), 409);
	assert.equal(voiceErrorStatus(VOICE_REASONS.CREDENTIALS_MISSING), 502);
	assert.equal(voiceErrorStatus(VOICE_REASONS.CREDENTIALS_INVALID), 502);
	assert.equal(voiceErrorStatus(VOICE_REASONS.TRANSCRIPTION_FAILED), 502);
	assert.equal(voiceErrorStatus(VOICE_REASONS.UPSTREAM_BUSY), 503);
	assert.equal(voiceErrorStatus(VOICE_REASONS.UPSTREAM_TIMEOUT), 504);
	assert.equal(voiceErrorStatus(VOICE_REASONS.CANCEL_TIMEOUT), 504);
});

test('buildVoiceCatalog：snapshot 抛错 → ok:false + snapshot-unavailable（不进 200）', async () => {
	const body = await buildVoiceCatalog({
		getService: () => ({ snapshot: () => { throw new Error('bad'); } }),
	});
	assert.equal(body.ok, false);
	assert.equal(body.reason, VOICE_REASONS.SNAPSHOT_UNAVAILABLE);
	assert.deepEqual(body.providers, []);
});

// ── 语音能力投影：云端 provider 与 speechToText/controller 解耦 ────────────────

const CLOUD_INFO = {
	id: 'deepseek-cloud',
	name: 'DeepSeek ASR (cloud)',
	location: 'cloud',
	languages: ['auto', 'zh'],
	// 云端无 preparation（即时可用）；与 index.js 的静态投影一致。
	preparation: { phase: 'ready' },
};

/** 直连云端 provider 的假实现：记录调用、校验收到的 audio 是 Buffer。 */
function fakeDirectProvider() {
	const calls = [];
	return {
		calls,
		async transcribe(input, signal) {
			calls.push({ input, signal });
			return { text: '云端结果', audioSeconds: 0.2, inferenceSeconds: 0.05 };
		},
	};
}

test('catalog 无服务但有静态云端 → 200 可用子集；host-local 标不可用+原因', async () => {
	const { adapter } = harness({
		service: null,
		controllerMissing: true,
		getStaticProviders: () => [CLOUD_INFO],
		resolveKey: async () => 'sk-LIVE-SECRET',
	});
	const body = await adapter.catalog();
	assert.equal(body.ok, true);
	assert.equal(body.supported, true);
	const [cloud, local] = body.providers;
	assert.equal(cloud.id, 'deepseek-cloud');
	assert.equal(cloud.configured, true);
	assert.equal(local.id, 'sensevoice-local');
	assert.equal(local.available, false);
	assert.equal(local.reason, VOICE_REASONS.SERVICE_MISSING);
	assert.ok(!JSON.stringify(body).includes('sk-LIVE-SECRET'));
});

test('无 controller 时云端走直连（规范 WAV Buffer），不调宿主 controller', async () => {
	const direct = fakeDirectProvider();
	const { adapter, controller } = harness({
		service: null,
		controllerMissing: true,
		getStaticProviders: () => [CLOUD_INFO],
		getDirectProvider: (id) => (id === 'deepseek-cloud' ? direct : undefined),
		resolveKey: async () => 'sk-LIVE',
	});
	const result = await adapter.transcribe({ providerId: 'deepseek-cloud', audioBase64: WAV_B64 });
	assert.deepEqual(result, { ok: true, text: '云端结果', audioSeconds: 0.2, inferenceSeconds: 0.05 });
	assert.equal(controller.calls.transcribe.length, 0, '不得调用宿主 controller');
	assert.equal(direct.calls.length, 1);
	assert.ok(Buffer.isBuffer(direct.calls[0].input.audio), '直连传规范 WAV Buffer');
	assert.equal(direct.calls[0].input.audio.toString('base64'), WAV_B64);
	assert.equal('language' in direct.calls[0].input, false, '未传 language 时不补默认值');
});

test('无 controller 时本地 provider 仍 fail-closed；非法音频绝不直连', async () => {
	const direct = fakeDirectProvider();
	const { adapter } = harness({
		service: null,
		controllerMissing: true,
		getStaticProviders: () => [CLOUD_INFO],
		getDirectProvider: () => direct,
	});
	await rejectsWithCode(
		adapter.transcribe({ providerId: 'sensevoice-local', audioBase64: WAV_B64 }),
		VOICE_REASONS.SERVICE_MISSING,
	);
	await rejectsWithCode(
		adapter.transcribe({ providerId: 'deepseek-cloud', audioBase64: '!!!!' }),
		VOICE_REASONS.INVALID_AUDIO,
	);
	assert.equal(direct.calls.length, 0, '校验失败不得直连云端');
});

test('无 controller 且云端直连不可用 → 503（不伪造可用）', async () => {
	const { adapter } = harness({
		service: null,
		controllerMissing: true,
		getStaticProviders: () => [CLOUD_INFO],
	});
	await rejectsWithCode(
		adapter.transcribe({ providerId: 'deepseek-cloud', audioBase64: WAV_B64 }),
		VOICE_REASONS.SERVICE_MISSING,
	);
});
