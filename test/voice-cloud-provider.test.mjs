// 语音输入：DeepSeek 云端 ASR provider 的隔离测试（S2）。
//
// 一律用注入的 fetch 假实现：不真下载模型、不发真实付费请求、不读真实 Key。
// 覆盖：multipart 构造、凭据缺失/无效、状态码映射、本地上限、abort/超时，
// 以及「Key 不出现在任何错误 message 里」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	DEEPSEEK_ASR_ENDPOINT,
	DEEPSEEK_CLOUD_LANGUAGES,
	DEEPSEEK_CLOUD_PROVIDER_ID,
	DEEPSEEK_MAX_AUDIO_BYTES,
	classifyDeepSeekStatus,
	createDeepSeekSpeechProvider,
	registerDeepSeekSpeechProvider,
} from '../lib/voice-cloud-provider.js';
import { VOICE_REASONS, VoiceError } from '../lib/voice-capabilities.js';
import { canonicalWav, wavOfSeconds } from './fixtures/voice-wav.mjs';

const KEY = 'sk-super-secret-key';
const WAV = canonicalWav(3200); // 0.2 s

/** 断言 Promise 以指定稳定码拒绝，且 message 只有稳定码（不含 Key）。 */
async function rejectsWithCode(promise, code) {
	await assert.rejects(promise, (err) => {
		assert.ok(err instanceof VoiceError, `应为 VoiceError，实际 ${err?.name}: ${err?.message}`);
		assert.equal(err.code, code);
		assert.equal(err.message, code, '错误 message 只能是稳定码');
		assert.ok(!err.message.includes(KEY), 'Key 不得出现在错误里');
		return true;
	});
}

/** 假 fetch：记录调用，返回固定响应。 */
function fakeFetch(handler) {
	const calls = [];
	const impl = async (url, init) => {
		calls.push({ url, init });
		return handler(url, init, calls.length);
	};
	return { impl, calls };
}

/** 200 成功响应。 */
function okResponse(payload = { request_id: 'r1', text: '你好', duration_ms: 1200 }) {
	return { ok: true, status: 200, json: async () => payload };
}

test('provider info：id/location/languages 固定，且无 preparation（云端即时可用）', () => {
	const { impl } = fakeFetch(() => okResponse());
	const provider = createDeepSeekSpeechProvider({ resolveKey: async () => KEY, fetchImpl: impl });
	assert.equal(provider.info.id, DEEPSEEK_CLOUD_PROVIDER_ID);
	assert.equal(provider.info.id, 'deepseek-cloud');
	assert.equal(provider.info.name, 'DeepSeek ASR (cloud)');
	assert.equal(provider.info.location, 'cloud');
	assert.deepEqual([...provider.info.languages], ['auto', 'zh', 'en', 'yue', 'ja', 'ko']);
	assert.deepEqual([...DEEPSEEK_CLOUD_LANGUAGES], [...provider.info.languages]);
	assert.equal('preparation' in provider, false, '云端不得有 preparation 流程');
	assert.equal('downloadSources' in provider.info, false);
	assert.equal('setupEstimate' in provider.info, false);
});

test('multipart：POST 官方 ASR，file 字段为 audio/wav、文件名 speech.wav，Key 只在 Authorization', async () => {
	const { impl, calls } = fakeFetch(() => okResponse());
	let resolved = 0;
	const provider = createDeepSeekSpeechProvider({
		resolveKey: async () => { resolved += 1; return KEY; },
		fetchImpl: impl,
	});
	const result = await provider.transcribe({ audio: WAV, language: 'zh' }, new AbortController().signal);
	assert.equal(resolved, 1);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, DEEPSEEK_ASR_ENDPOINT);
	assert.equal(calls[0].init.method, 'POST');
	assert.equal(calls[0].init.headers.authorization, `Bearer ${KEY}`);
	const file = calls[0].init.body.get('file');
	assert.ok(file, 'multipart 必须带 file 字段');
	assert.equal(file.name, 'speech.wav');
	assert.equal(file.type, 'audio/wav');
	assert.deepEqual(Buffer.from(await file.arrayBuffer()), WAV, '上传字节必须与规范 WAV 完全一致');
	assert.equal(result.text, '你好');
	assert.equal(result.audioSeconds, 1.2, 'audioSeconds 取 duration_ms/1000');
	assert.ok(result.inferenceSeconds >= 0);
});

test('空文本是合法结果（没识别到语音），不视为错误', async () => {
	const { impl } = fakeFetch(() => okResponse({ text: '', duration_ms: 0 }));
	const provider = createDeepSeekSpeechProvider({ resolveKey: async () => KEY, fetchImpl: impl });
	const result = await provider.transcribe({ audio: WAV }, new AbortController().signal);
	assert.equal(result.text, '');
	assert.equal(result.audioSeconds, 0, '无 duration_ms 或 0 时回退本地时长');
});

test('凭据缺失或解析抛错 → credentials-missing，且不发请求', async () => {
	for (const resolveKey of [async () => undefined, async () => '', async () => { throw new Error('store gone'); }]) {
		const { impl, calls } = fakeFetch(() => okResponse());
		const provider = createDeepSeekSpeechProvider({ resolveKey, fetchImpl: impl });
		await rejectsWithCode(provider.transcribe({ audio: WAV }, new AbortController().signal), VOICE_REASONS.CREDENTIALS_MISSING);
		assert.equal(calls.length, 0, '缺凭据不得发起付费请求');
	}
});

test('状态码映射表稳定（含未分类 → transcription-failed）', () => {
	assert.equal(classifyDeepSeekStatus(400), VOICE_REASONS.INVALID_AUDIO);
	assert.equal(classifyDeepSeekStatus(413), VOICE_REASONS.AUDIO_TOO_LARGE);
	assert.equal(classifyDeepSeekStatus(401), VOICE_REASONS.CREDENTIALS_INVALID);
	assert.equal(classifyDeepSeekStatus(403), VOICE_REASONS.CREDENTIALS_INVALID);
	assert.equal(classifyDeepSeekStatus(408), VOICE_REASONS.UPSTREAM_TIMEOUT);
	assert.equal(classifyDeepSeekStatus(504), VOICE_REASONS.UPSTREAM_TIMEOUT);
	assert.equal(classifyDeepSeekStatus(429), VOICE_REASONS.UPSTREAM_BUSY);
	assert.equal(classifyDeepSeekStatus(503), VOICE_REASONS.UPSTREAM_BUSY);
	assert.equal(classifyDeepSeekStatus(500), VOICE_REASONS.TRANSCRIPTION_FAILED);
	assert.equal(classifyDeepSeekStatus(undefined), VOICE_REASONS.TRANSCRIPTION_FAILED);
});

test('上游非 2xx → 稳定码（错误里不含 Key/上游正文）', async () => {
	for (const [status, code] of [
		[400, VOICE_REASONS.INVALID_AUDIO],
		[413, VOICE_REASONS.AUDIO_TOO_LARGE],
		[401, VOICE_REASONS.CREDENTIALS_INVALID],
		[403, VOICE_REASONS.CREDENTIALS_INVALID],
		[408, VOICE_REASONS.UPSTREAM_TIMEOUT],
		[429, VOICE_REASONS.UPSTREAM_BUSY],
		[503, VOICE_REASONS.UPSTREAM_BUSY],
		[504, VOICE_REASONS.UPSTREAM_TIMEOUT],
		[500, VOICE_REASONS.TRANSCRIPTION_FAILED],
	]) {
		const { impl } = fakeFetch(() => ({
			ok: false,
			status,
			json: async () => ({ error: `upstream detail with ${KEY}` }),
		}));
		const provider = createDeepSeekSpeechProvider({ resolveKey: async () => KEY, fetchImpl: impl });
		await rejectsWithCode(provider.transcribe({ audio: WAV }, new AbortController().signal), code);
	}
});

test('200 但 body 非 JSON / 缺 text → transcription-failed', async () => {
	for (const response of [
		{ ok: true, status: 200, json: async () => { throw new Error('not-json'); } },
		{ ok: true, status: 200, json: async () => ({ request_id: 'r1' }) },
		{ ok: true, status: 200, json: async () => ({ text: 42 }) },
	]) {
		const { impl } = fakeFetch(() => response);
		const provider = createDeepSeekSpeechProvider({ resolveKey: async () => KEY, fetchImpl: impl });
		await rejectsWithCode(provider.transcribe({ audio: WAV }, new AbortController().signal), VOICE_REASONS.TRANSCRIPTION_FAILED);
	}
});

test('网络失败 → transcription-failed；上游超时 → upstream-timeout（都不含 Key）', async () => {
	const { impl } = fakeFetch(() => { throw new TypeError('fetch failed: dns lookup https://x?token=1'); });
	const provider = createDeepSeekSpeechProvider({ resolveKey: async () => KEY, fetchImpl: impl });
	await rejectsWithCode(provider.transcribe({ audio: WAV }, new AbortController().signal), VOICE_REASONS.TRANSCRIPTION_FAILED);

	const hanging = fakeFetch((_url, init) => new Promise((_, reject) => {
		init.signal.addEventListener('abort', () => {
			const err = new Error('aborted');
			err.name = 'AbortError';
			reject(err);
		}, { once: true });
	}));
	const timed = createDeepSeekSpeechProvider({
		resolveKey: async () => KEY,
		fetchImpl: hanging.impl,
		upstreamTimeoutMs: 20,
	});
	await rejectsWithCode(timed.transcribe({ audio: WAV }, new AbortController().signal), VOICE_REASONS.UPSTREAM_TIMEOUT);
});

test('调用方 abort → AbortError 透传（由 adapter 判为取消，不映射成业务错误）', async () => {
	const { impl } = fakeFetch((_url, init) => new Promise((_, reject) => {
		init.signal.addEventListener('abort', () => {
			const err = new Error('aborted');
			err.name = 'AbortError';
			reject(err);
		}, { once: true });
	}));
	const provider = createDeepSeekSpeechProvider({ resolveKey: async () => KEY, fetchImpl: impl });
	const ac = new AbortController();
	const pending = provider.transcribe({ audio: WAV }, ac.signal);
	setImmediate(() => ac.abort());
	await assert.rejects(pending, (err) => err.name === 'AbortError');
});

test('本地先收敛上限：非规范 WAV / 超时长 / 超字节都在请求前拒绝', async () => {
	const { impl, calls } = fakeFetch(() => okResponse());
	const provider = createDeepSeekSpeechProvider({ resolveKey: async () => KEY, fetchImpl: impl });
	const bad = canonicalWav(100);
	bad.writeUInt32LE(44100, 24);
	await rejectsWithCode(provider.transcribe({ audio: bad }, new AbortController().signal), VOICE_REASONS.INVALID_AUDIO);
	await rejectsWithCode(provider.transcribe({ audio: wavOfSeconds(121) }, new AbortController().signal), VOICE_REASONS.AUDIO_TOO_LONG);
	await rejectsWithCode(
		provider.transcribe({ audio: Buffer.alloc(DEEPSEEK_MAX_AUDIO_BYTES + 44) }, new AbortController().signal),
		VOICE_REASONS.AUDIO_TOO_LARGE,
	);
	await rejectsWithCode(provider.transcribe({ audio: new Uint8Array(0) }, new AbortController().signal), VOICE_REASONS.INVALID_AUDIO);
	assert.equal(calls.length, 0, '本地校验失败绝不发请求（不烧钱）');
});

test('宿主上限按调用时收敛（getLimits 优先，且不越过云端 8 MiB / 120 s）', async () => {
	const { impl, calls } = fakeFetch(() => okResponse());
	const provider = createDeepSeekSpeechProvider({
		resolveKey: async () => KEY,
		fetchImpl: impl,
		getLimits: () => ({ maxAudioBytes: 1000, maxDurationSeconds: 1 }),
	});
	await rejectsWithCode(provider.transcribe({ audio: WAV }, new AbortController().signal), VOICE_REASONS.AUDIO_TOO_LARGE);
	assert.equal(calls.length, 0);
});

test('registerDeepSeekSpeechProvider：注册一次、幂等释放、重复 id 只 warn 不抛', async () => {
	const registered = [];
	let disposed = 0;
	const speechToText = {
		register(provider) {
			registered.push(provider);
			return async () => { disposed += 1; };
		},
	};
	const dispose = registerDeepSeekSpeechProvider(speechToText, { resolveKey: async () => KEY, fetchImpl: async () => okResponse() });
	assert.equal(registered.length, 1);
	assert.equal(registered[0].info.id, 'deepseek-cloud');
	await dispose();
	await dispose();
	assert.equal(disposed, 1, '释放必须幂等');

	const warns = [];
	const conflict = {
		register() { throw new Error(`Speech provider already registered: deepseek-cloud ${KEY}`); },
	};
	const noop = registerDeepSeekSpeechProvider(conflict, {
		resolveKey: async () => KEY,
		fetchImpl: async () => okResponse(),
		logger: { warn: (line) => warns.push(line) },
	});
	await noop();
	assert.equal(warns.length, 1);
	assert.ok(!warns[0].includes(KEY), 'warn 不得含 Key/原始 error message');

	const missing = [];
	const missingDispose = registerDeepSeekSpeechProvider(undefined, {
		logger: { warn: (line) => missing.push(line) },
	});
	await missingDispose();
	assert.equal(missing.length, 1, '缺服务只 warn 一行，不阻断插件');
});
