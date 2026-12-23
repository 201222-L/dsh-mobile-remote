// 语音输入：宿主侧语音能力投影 + 请求校验的隔离测试。
// 断言 fail-closed、凭据/音频/路径不外泄、WAV 规范与显式 provider。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	DEFAULT_VOICE_LIMITS,
	HOST_LOCAL_PROVIDER_ID,
	VOICE_CAPABILITY_KEY,
	VOICE_REASONS,
	buildVoiceCapabilities,
	buildVoiceCatalog,
	projectTranscript,
	readVoiceSnapshot,
	validateCanonicalWave,
	validateTranscriptionRequest,
} from '../lib/voice-capabilities.js';

/** 构造一个规范 WAV（16kHz 单声道 PCM16）。 */
function wav(sampleCount = 3200) {
	const data = Buffer.alloc(sampleCount * 2);
	const out = Buffer.alloc(44 + data.length);
	out.write('RIFF', 0, 'ascii');
	out.writeUInt32LE(out.length - 8, 4);
	out.write('WAVE', 8, 'ascii');
	out.write('fmt ', 12, 'ascii');
	out.writeUInt32LE(16, 16);
	out.writeUInt16LE(1, 20); // PCM
	out.writeUInt16LE(1, 22); // mono
	out.writeUInt32LE(16000, 24);
	out.writeUInt32LE(32000, 28);
	out.writeUInt16LE(2, 32);
	out.writeUInt16LE(16, 34);
	out.write('data', 36, 'ascii');
	out.writeUInt32LE(data.length, 40);
	data.copy(out, 44);
	return out;
}

const localProvider = {
	id: 'sensevoice-local',
	name: 'SenseVoice',
	location: 'host-local',
	languages: ['auto', 'zh', 'en'],
	preparation: { phase: 'ready', steps: [{ kind: 'load', status: 'complete' }] },
};
const cloudProvider = {
	id: 'deepseek',
	name: 'DeepSeek ASR',
	location: 'cloud',
	languages: ['auto'],
};

test('缺服务 → fail-closed supported:false，不外泄任何东西', () => {
	const view = buildVoiceCapabilities({ getService: () => undefined });
	assert.equal(view.supported, false);
	assert.equal(view.reason, VOICE_REASONS.SERVICE_MISSING);
	assert.deepEqual(view.providers, []);
});

test('getService 抛错 → projection-failed，不把错误细节带出去', () => {
	const view = buildVoiceCapabilities({
		getService: () => { throw new Error('/secret/path token=abc'); },
	});
	assert.equal(view.supported, false);
	assert.equal(view.reason, VOICE_REASONS.PROJECTION_FAILED);
	assert.ok(!JSON.stringify(view).includes('secret'));
});

test('snapshot 抛错 → snapshot-unavailable', () => {
	const view = buildVoiceCapabilities({
		getService: () => ({ snapshot: () => { throw new Error('boom'); } }),
	});
	assert.equal(view.reason, VOICE_REASONS.SNAPSHOT_UNAVAILABLE);
});

test('正常快照 → supported:true，只投影安全字段', () => {
	const view = buildVoiceCapabilities({
		getService: () => ({
			snapshot: () => ({ providers: [localProvider, cloudProvider], selection: { providerId: 'sensevoice-local', language: 'auto' } }),
		}),
	});
	assert.equal(view.supported, true);
	assert.equal(view.reason, VOICE_REASONS.OK);
	assert.equal(view.providers.length, 2);
	assert.deepEqual(view.providers.map((p) => p.id), ['sensevoice-local', 'deepseek']);
	assert.equal(view.providers[0].preparation, 'ready');
	assert.equal(view.providers[0].languages.length, 3);
});

test('投影递归剥离凭据/路径/URL/音频字段（纵深防御）', () => {
	const evil = {
		...localProvider,
		apiKey: 'sk-secret',
		credentialRef: 'secret',
		modelPath: '/home/user/.dsh/models',
		downloadSource: 'https://user:pass@evil.example/x?token=1',
		audioBase64: 'AAAA',
		url: 'https://evil.example',
		headers: { Authorization: 'Bearer token' },
		preparation: { phase: 'downloading', source: 'https://x/y', token: 'abc' },
	};
	const view = buildVoiceCapabilities({
		getService: () => ({ snapshot: () => ({ providers: [evil] }) }),
	});
	const json = JSON.stringify(view);
	for (const leak of ['sk-secret', 'secret', '/home/user', 'evil.example', 'AAAA', 'Bearer', 'token=1']) {
		assert.ok(!json.includes(leak), `投影泄露了 ${leak}`);
	}
	// 准备阶段只取枚举值，源/token 等自由字符串被丢弃。
	assert.equal(view.providers[0].preparation, 'downloading');
});

test('provider 的 id/name/language 自由字符串含敏感形态时被清洗或丢弃', () => {
	const evilProvider = {
		id: 'sk-abcdefghijklmnop',
		name: 'SenseVoice /home/user/.dsh/models',
		location: 'host-local',
		languages: ['auto', 'token=abc', 'https://evil.example/x', 'zh'],
		preparation: { phase: 'dow±loaded', step: 'unknown-step' },
	};
	const view = buildVoiceCapabilities({
		getService: () => ({ snapshot: () => ({ providers: [evilProvider] }) }),
	});
	// id 含 sk- 敏感形态 → 整条丢弃 → 没有 provider → fail-closed。
	assert.equal(view.supported, false);
	assert.deepEqual(view.providers, []);

	const safeButWeirdName = buildVoiceCapabilities({
		getService: () => ({
			snapshot: () => ({
				providers: [{
					id: 'sensevoice-local',
					name: 'SenseVoice /home/user/.dsh/models',
					location: 'host-local',
					languages: ['auto', 'token=abc', 'zh'],
					preparation: { phase: 'downloading', step: 'nope' },
				}],
			}),
		}),
	});
	const p = safeButWeirdName.providers[0];
	assert.equal(p.name, 'sensevoice-local', '含路径的 name 回退到安全 id');
	assert.deepEqual(p.languages, ['auto', 'zh'], '含敏感形态的语言被丢弃');
	assert.equal(p.preparation, 'downloading', '非法 step 被丢弃为 unknown');
});

test('枚举白名单：合法 phase/step 通过，非法值归为 unknown', () => {
	const view = buildVoiceCapabilities({
		getService: () => ({
			snapshot: () => ({
				providers: [{
					id: 'sensevoice-local', location: 'host-local',
					preparation: { phase: 'ready', step: 'load' },
				}],
			}),
		}),
	});
	assert.equal(view.providers[0].preparation, 'ready:load');
});

test('没有任何 provider → supported:false（不误报已启用）', () => {
	const view = buildVoiceCapabilities({
		getService: () => ({ snapshot: () => ({ providers: [] }) }),
	});
	assert.equal(view.supported, false);
	assert.equal(view.reason, VOICE_REASONS.SNAPSHOT_UNAVAILABLE);
});

test('provider 缺 id → 丢弃，不出现在投影里', () => {
	const view = buildVoiceCapabilities({
		getService: () => ({ snapshot: () => ({ providers: [{ name: 'no id' }, localProvider] }) }),
	});
	assert.equal(view.providers.length, 1);
	assert.equal(view.providers[0].id, 'sensevoice-local');
});

test('限制投影：非法/缺失值回退到默认值，不放大上限', () => {
	const view = buildVoiceCapabilities({
		getService: () => ({ snapshot: () => ({ providers: [localProvider] }) }),
		limits: { maxAudioBytes: -1, maxDurationSeconds: 'abc' },
	});
	assert.equal(view.maxAudioBytes, DEFAULT_VOICE_LIMITS.maxAudioBytes);
	assert.equal(view.maxDurationSeconds, DEFAULT_VOICE_LIMITS.maxDurationSeconds);
});

test('validateCanonicalWave 接受规范 WAV 并返回时长', () => {
	// 3200 个 PCM16 样本 = 6400 字节，16kHz×2 字节/样本 → 0.2 秒。
	assert.equal(validateCanonicalWave(wav(3200), 120), 0.2);
});

test('validateCanonicalWave 拒绝非规范头/长度', () => {
	const bad = wav(100);
	bad.writeUInt32LE(44100, 24);
	assert.throws(() => validateCanonicalWave(bad, 120), /invalid-audio/);

	const truncated = wav(100);
	truncated.writeUInt32LE(99, 40);
	assert.throws(() => validateCanonicalWave(truncated, 120), /invalid-audio/);
});

test('validateCanonicalWave 拒绝超时录音', () => {
	assert.throws(() => validateCanonicalWave(wav(32000 * 121), 120), /audio-too-long/);
});

test('转写请求必须显式 provider，且 provider 必须在投影内（无回退/自动切换）', () => {
	const caps = buildVoiceCapabilities({
		getService: () => ({ snapshot: () => ({ providers: [localProvider] }) }),
	});
	const audio = wav(3200).toString('base64');
	assert.throws(
		() => validateTranscriptionRequest({ audioBase64: audio }, caps),
		/unknown-provider/,
	);
	assert.throws(
		() => validateTranscriptionRequest({ audioBase64: audio, providerId: 'deepseek' }, caps),
		/unknown-provider/,
	);
	const ok = validateTranscriptionRequest(
		{ audioBase64: audio, providerId: 'sensevoice-local', language: 'auto' },
		caps,
	);
	assert.equal(ok.providerId, 'sensevoice-local');
	assert.equal(ok.audioSeconds, 0.2);
	assert.ok(Buffer.isBuffer(ok.audio), '校验成功才可能把音频交给 provider');
});

test('转写请求拒绝非 canonical base64 / 非 WAV / 超上限', () => {
	const caps = buildVoiceCapabilities({
		getService: () => ({ snapshot: () => ({ providers: [cloudProvider] }) }),
	});
	const req = (audioBase64) => ({ audioBase64, providerId: 'deepseek' });
	assert.throws(() => validateTranscriptionRequest(req('!!!!'), caps), /invalid-audio/);
	assert.throws(() => validateTranscriptionRequest(req('AAAA'), caps), /invalid-audio/);
	const huge = Buffer.alloc(DEFAULT_VOICE_LIMITS.maxAudioBytes + 44).toString('base64');
	assert.throws(() => validateTranscriptionRequest(req(huge), caps), /invalid-audio/);
});

test('projectTranscript 只产出文字与时长，剥离音频/凭据/路径', () => {
	const out = projectTranscript({
		text: '你好',
		audioSeconds: 1.2,
		inferenceSeconds: 0.3,
		audioBase64: 'AAAA',
		apiKey: 'sk-secret',
		path: '/home/user',
	});
	assert.deepEqual(out, { text: '你好', audioSeconds: 1.2, inferenceSeconds: 0.3 });
});

test('原因码与能力键稳定（供 UI 与端点使用）', () => {
	assert.equal(VOICE_CAPABILITY_KEY, 'speech');
	assert.equal(VOICE_REASONS.SERVICE_MISSING, 'speech-service-missing');
	assert.equal(VOICE_REASONS.INVALID_AUDIO, 'invalid-audio');
});

// ── 语音能力投影：无 speechToText 时 catalog 返回 ok:true 的可用子集 ─────────────

/** 云端 provider 的 info（与 voice-cloud-provider.js 的冻结 info 同形）。 */
const cloudInfo = {
	id: 'deepseek-cloud',
	name: 'DeepSeek ASR (cloud)',
	location: 'cloud',
	languages: ['auto', 'zh'],
};

test('无语音服务 → catalog ok:true，含云端 + host-local 明确不可用（不伪造可用）', async () => {
	const view = await buildVoiceCatalog({
		getService: () => undefined,
		getController: () => undefined,
		staticProviders: [cloudInfo],
		resolveKey: async () => true,
	});
	assert.equal(view.ok, true);
	assert.equal(view.supported, true);
	assert.equal(view.maxAudioBytes, DEFAULT_VOICE_LIMITS.maxAudioBytes);
	assert.equal(view.maxDurationSeconds, DEFAULT_VOICE_LIMITS.maxDurationSeconds);
	assert.deepEqual(view.providers.map((p) => p.id), ['deepseek-cloud', HOST_LOCAL_PROVIDER_ID]);
	const [cloud, local] = view.providers;
	assert.equal(cloud.location, 'cloud');
	assert.equal(cloud.configured, true);
	assert.equal(local.location, 'host-local');
	assert.equal(local.available, false);
	assert.equal(local.reason, VOICE_REASONS.SERVICE_MISSING);
	assert.equal('preparationProgress' in local, false);
	// 不是「可用但未准备」：不得给 prepare 留幻想。
	assert.notEqual(local.preparation, 'ready');
});

test('Key 缺失或解析异常 → configured:false；Key 本身不进入响应', async () => {
	for (const resolveKey of [async () => undefined, async () => { throw new Error('sk-LEAK'); }]) {
		const view = await buildVoiceCatalog({
			getService: () => undefined,
			staticProviders: [cloudInfo],
			resolveKey,
		});
		const cloud = view.providers.find((p) => p.id === 'deepseek-cloud');
		assert.equal(cloud.configured, false);
		assert.ok(!JSON.stringify(view).includes('sk-LEAK'));
	}
});

test('无静态 provider → 仍 fail-closed（不伪造空 roster）', async () => {
	const view = await buildVoiceCatalog({
		getService: () => undefined,
		getController: () => undefined,
		resolveKey: async () => true,
	});
	assert.equal(view.ok, false);
	assert.equal(view.supported, false);
	assert.equal(view.reason, VOICE_REASONS.SERVICE_MISSING);
	assert.deepEqual(view.providers, []);
});

test('controller 独立存在（无 speechToText）→ 以 controller 的权威 roster 为准', async () => {
	const roster = {
		providers: [localProvider],
		maxAudioBytes: 123456,
		maxDurationSeconds: 30,
	};
	const view = await buildVoiceCatalog({
		getService: () => undefined,
		getController: () => ({ catalog: () => roster }),
		staticProviders: [cloudInfo],
	});
	assert.equal(view.ok, true);
	assert.deepEqual(view.providers.map((p) => p.id), ['sensevoice-local']);
	assert.equal(view.maxDurationSeconds, 30);
});

test('readVoiceSnapshot 无服务时带 host-local 占位；有服务时形状不变', () => {
	const degraded = readVoiceSnapshot({ getService: () => undefined, staticProviders: [cloudInfo] });
	assert.deepEqual(degraded.snapshot.providers.map((p) => p.id), ['deepseek-cloud', HOST_LOCAL_PROVIDER_ID]);
	assert.equal(degraded.limits.maxDurationSeconds, DEFAULT_VOICE_LIMITS.maxDurationSeconds);

	const normal = readVoiceSnapshot({
		getService: () => ({ snapshot: () => ({ providers: [localProvider] }) }),
		staticProviders: [cloudInfo],
	});
	assert.deepEqual(normal.snapshot.providers.map((p) => p.id), ['sensevoice-local']);
});
