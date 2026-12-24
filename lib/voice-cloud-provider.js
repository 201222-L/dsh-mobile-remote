// 语音输入：DeepSeek 官方云端 ASR provider（S2）。
//
// 设计依据：API 契约（docs/03-api.md）与
// DeepSeek 官方 ASR 文档（2026-12-01 抓取）：POST /v1/tools/asr，multipart `file`，
// 16-bit PCM WAV / Ogg Opus，≤ 8 MiB，≤ 120 s，按音频时长计费。
//
// 硬约束：
// - Key 只从**电脑端**凭据/环境变量取（由调用方注入 resolveKey），手机侧零接触；
// - Key 只出现在 Authorization 头里：不写日志、不进错误 message、不进 info；
// - 音频/转写不落盘、不写会话事件；provider 无 preparation（云端即时可用）；
// - 本模块不主动下载/付费：测试一律用注入的 fetch 假实现。

import { performance } from 'node:perf_hooks';
import {
	DEFAULT_VOICE_LIMITS,
	VOICE_REASONS,
	VoiceError,
	validateCanonicalWave,
} from './voice-capabilities.js';

/** 云端 provider id（刻意不用 `deepseek`，避免与将来同名 provider 冲突）。 */
export const DEEPSEEK_CLOUD_PROVIDER_ID = 'deepseek-cloud';

/** DeepSeek 官方 ASR 端点。 */
export const DEEPSEEK_ASR_ENDPOINT = 'https://api.deepseek.com/v1/tools/asr';

/** 与 SenseVoice 同集合：resolve() 会用全局 language 校验，云端自动识别、忽略该提示。 */
export const DEEPSEEK_CLOUD_LANGUAGES = Object.freeze(['auto', 'zh', 'en', 'yue', 'ja', 'ko']);

/** DeepSeek 侧硬上限（契约）。 */
export const DEEPSEEK_MAX_AUDIO_BYTES = 8 * 1024 * 1024;
export const DEEPSEEK_MAX_DURATION_SECONDS = 120;

/** 单次上游调用的兜底超时（避免网络卡死永久占用 in-flight 槽）。 */
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 180_000;

/**
 * DeepSeek HTTP 状态 → 稳定原因码（契约）。
 * @param {number} status
 * @returns {string}
 */
export function classifyDeepSeekStatus(status) {
	const code = Number(status);
	if (code === 400) return VOICE_REASONS.INVALID_AUDIO;
	if (code === 413) return VOICE_REASONS.AUDIO_TOO_LARGE;
	if (code === 401 || code === 403) return VOICE_REASONS.CREDENTIALS_INVALID;
	if (code === 408 || code === 504) return VOICE_REASONS.UPSTREAM_TIMEOUT;
	if (code === 429 || code === 503) return VOICE_REASONS.UPSTREAM_BUSY;
	return VOICE_REASONS.TRANSCRIPTION_FAILED;
}

/** 把 audio 视图转成独立 Buffer（不与调用方共享内存，Blob/校验都用它）。 */
function toBuffer(audio) {
	if (Buffer.isBuffer(audio)) return audio;
	if (audio instanceof Uint8Array) return Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
	return null;
}

/** 正有限数，否则回退。 */
function positiveOr(value, fallback) {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * 创建 DeepSeek 云端 `SpeechProvider`。
 *
 * @param {object} options
 * @param {() => Promise<string|undefined>} options.resolveKey 电脑端凭据解析（返回 Key 或 undefined）。
 * @param {typeof fetch} options.fetchImpl 注入的 fetch（测试用假实现，绝不真发付费请求）。
 * @param {string} [options.endpoint] 上游端点（默认官方 ASR）。
 * @param {number} [options.maxAudioBytes] 宿主音频字节上限（会与 8 MiB 取 min）。
 * @param {number} [options.maxDurationSeconds] 宿主时长上限（会与 120 s 取 min）。
 * @param {() => {maxAudioBytes?:number,maxDurationSeconds?:number}} [options.getLimits] 调用时读取宿主上限（优先于静态值）。
 * @param {number} [options.upstreamTimeoutMs] 单次上游调用超时。
 * @param {() => number} [options.now] 计时函数（默认 performance.now，便于测试）。
 * @returns {{info: object, transcribe: Function}}
 */
export function createDeepSeekSpeechProvider(options = {}) {
	const { resolveKey, fetchImpl } = options;
	if (typeof resolveKey !== 'function') throw new TypeError('resolveKey is required');
	if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl is required');
	const endpoint = typeof options.endpoint === 'string' && options.endpoint !== ''
		? options.endpoint
		: DEEPSEEK_ASR_ENDPOINT;
	const staticMaxAudioBytes = positiveOr(options.maxAudioBytes, DEFAULT_VOICE_LIMITS.maxAudioBytes);
	const staticMaxDurationSeconds = positiveOr(options.maxDurationSeconds, DEFAULT_VOICE_LIMITS.maxDurationSeconds);
	const upstreamTimeoutMs = positiveOr(options.upstreamTimeoutMs, DEFAULT_UPSTREAM_TIMEOUT_MS);
	const now = typeof options.now === 'function' ? options.now : () => performance.now();

	/**
	 * 每次转写时收敛上限：min(宿主当前上限, DeepSeek 上限)。
	 * 宿主 speechController 可能晚于 provider 注册出现，故按调用时读取。
	 */
	const effectiveLimits = () => {
		let host = {};
		try {
			host = options.getLimits?.() ?? {};
		} catch {
			host = {};
		}
		return {
			maxAudioBytes: Math.min(positiveOr(host?.maxAudioBytes, staticMaxAudioBytes), DEEPSEEK_MAX_AUDIO_BYTES),
			maxDurationSeconds: Math.min(positiveOr(host?.maxDurationSeconds, staticMaxDurationSeconds), DEEPSEEK_MAX_DURATION_SECONDS),
		};
	};

	const info = Object.freeze({
		id: DEEPSEEK_CLOUD_PROVIDER_ID,
		name: 'DeepSeek ASR (cloud)',
		location: 'cloud',
		languages: DEEPSEEK_CLOUD_LANGUAGES,
	});

	/**
	 * 转写一段完整录音；一次调用 = 一次上游请求（不重试、不回退到本地）。
	 * @param {{audio:Uint8Array, language?:string}} input
	 * @param {AbortSignal} signal 调用方/注册生命周期取消信号。
	 * @returns {Promise<{text:string,audioSeconds:number,inferenceSeconds:number}>}
	 */
	async function transcribe(input, signal) {
		signal?.throwIfAborted?.();
		const audio = toBuffer(input?.audio);
		if (!audio) throw new VoiceError(VOICE_REASONS.INVALID_AUDIO);
		const limits = effectiveLimits();
		// 本地先收敛上限：超限绝不发给上游再吃 400/413（契约）。
		if (audio.length > limits.maxAudioBytes) throw new VoiceError(VOICE_REASONS.AUDIO_TOO_LARGE);
		let audioSeconds;
		try {
			audioSeconds = validateCanonicalWave(audio, limits.maxDurationSeconds);
		} catch (err) {
			const message = typeof err?.message === 'string' ? err.message : '';
			throw new VoiceError(message === VOICE_REASONS.AUDIO_TOO_LONG
				? VOICE_REASONS.AUDIO_TOO_LONG
				: VOICE_REASONS.INVALID_AUDIO);
		}

		let key;
		try {
			key = await resolveKey();
		} catch {
			key = undefined;
		}
		if (typeof key !== 'string' || key === '') throw new VoiceError(VOICE_REASONS.CREDENTIALS_MISSING);

		const form = new FormData();
		form.append('file', new Blob([audio], { type: 'audio/wav' }), 'speech.wav');

		const timeoutSignal = AbortSignal.timeout(upstreamTimeoutMs);
		const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
		const started = now();
		let response;
		try {
			response = await fetchImpl(endpoint, {
				method: 'POST',
				headers: { authorization: `Bearer ${key}` },
				body: form,
				signal: combined,
			});
		} catch (err) {
			if (signal?.aborted) {
				const aborted = new Error('aborted');
				aborted.name = 'AbortError';
				throw aborted;
			}
			if (timeoutSignal.aborted) throw new VoiceError(VOICE_REASONS.UPSTREAM_TIMEOUT);
			throw new VoiceError(VOICE_REASONS.TRANSCRIPTION_FAILED);
		}

		if (!response || response.ok !== true) {
			throw new VoiceError(classifyDeepSeekStatus(response?.status));
		}
		let payload;
		try {
			payload = await response.json();
		} catch {
			throw new VoiceError(VOICE_REASONS.TRANSCRIPTION_FAILED);
		}
		if (!payload || typeof payload !== 'object' || typeof payload.text !== 'string') {
			throw new VoiceError(VOICE_REASONS.TRANSCRIPTION_FAILED);
		}
		const durationMs = payload.duration_ms;
		const upstreamSeconds = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0
			? durationMs / 1000
			: audioSeconds;
		const elapsed = now() - started;
		return {
			// 空串 = 没识别到语音，是合法结果，不是错误（契约）。
			text: payload.text,
			audioSeconds: upstreamSeconds,
			inferenceSeconds: Number.isFinite(elapsed) && elapsed > 0 ? elapsed / 1000 : 0,
		};
	}

	return { info, transcribe };
}

/**
 * 把一个**已构造**的 provider 注册到宿主 `speechToText`（语音能力投影）。
 *
 * 与 `registerDeepSeekSpeechProvider` 分开：云端 provider 现在无条件构造（无语音服务时
 * 由 adapter 直连调用），本函数只处理「有服务时挂进宿主注册表」。重复 id / 服务异常
 * 只回一行脱敏 warn，不阻断插件；返回幂等异步 disposer。
 * @param {any} speechToText `ctx.speechToText`（缺服务时传 undefined）。
 * @param {{info?:object, transcribe?:Function}} provider 已构造的 provider。
 * @param {object} [options] 额外支持 `logger`。
 * @returns {() => Promise<void>}
 */
export function registerSpeechProvider(speechToText, provider, options = {}) {
	const logger = options.logger ?? {};
	const noop = () => {};
	if (!speechToText || typeof speechToText.register !== 'function') {
		logger.warn?.('mobile-remote: 宿主无 speechToText，跳过 deepseek-cloud provider 注册');
		return noop;
	}
	if (!provider || typeof provider.transcribe !== 'function') {
		logger.warn?.('mobile-remote: deepseek-cloud provider 不可用，跳过注册');
		return noop;
	}
	let dispose;
	try {
		dispose = speechToText.register(provider);
	} catch {
		// id 冲突或服务异常：不替换既有注册、不阻断插件。
		logger.warn?.('mobile-remote: deepseek-cloud provider 注册失败（id 冲突或服务异常）');
		return noop;
	}
	let disposed = false;
	return async () => {
		if (disposed) return;
		disposed = true;
		try {
			await dispose();
		} catch {
			// 卸载失败不阻断插件卸载。
		}
	};
}

/**
 * 条件注册云端 provider（契约；便捷入口，内部构造后交给 `registerSpeechProvider`）。
 *
 * @param {any} speechToText `ctx.speechToText`（缺服务时传 undefined）。
 * @param {object} options 见 createDeepSeekSpeechProvider，额外支持 `logger` 与已构造的 `provider`。
 * @returns {() => Promise<void>}
 */
export function registerDeepSeekSpeechProvider(speechToText, options = {}) {
	const logger = options.logger ?? {};
	const noop = () => {};
	if (options.provider) return registerSpeechProvider(speechToText, options.provider, options);
	if (!speechToText || typeof speechToText.register !== 'function') {
		logger.warn?.('mobile-remote: 宿主无 speechToText，跳过 deepseek-cloud provider 注册');
		return noop;
	}
	let provider;
	try {
		provider = createDeepSeekSpeechProvider(options);
	} catch {
		logger.warn?.('mobile-remote: deepseek-cloud provider 构造失败');
		return noop;
	}
	return registerSpeechProvider(speechToText, provider, options);
}
