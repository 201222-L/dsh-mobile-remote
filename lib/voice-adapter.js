// 语音输入：宿主侧语音端点 adapter（S1）。
//
// 职责边界（API 契约见 docs/03-api.md）：
// - 4 个 `/m/api/voice/*` 的业务语义：catalog / prepare / prepare-cancel / transcribe；
// - 一切校验在调用 provider **之前**完成（显式 provider、体限、canonical base64、规范 WAV、时长）；
// - 错误只回 `VOICE_REASONS` 稳定码，绝不透传 provider/上游原始 message、URL、Key、路径；
// - 不写 profile、不发消息、不写会话事件/附件、不落盘；音频只在本次调用内存里存在；
// - 并发闸门为全进程 in-flight 上限（不排队：provider 自己有有界队列）。
//
// 端点（lib/index.js）只做 HTTP 接线：鉴权/方法/体限/JSON/错误码 → 本模块。

import {
	DEFAULT_VOICE_LIMITS,
	VOICE_REASONS,
	VoiceError,
	buildVoiceCatalog,
	projectTranscript,
	readVoiceSnapshot,
	validateTranscriptionRequest,
} from './voice-capabilities.js';

/** 全进程 in-flight 上限（契约）；超出回 409 busy，不做自有队列。 */
export const VOICE_MAX_IN_FLIGHT = 2;

/** 端点请求体硬上限（契约：`min(16 MiB, …)`）。 */
export const VOICE_HARD_BODY_LIMIT = 16 * 1024 * 1024;

/** 端点请求体下限（契约：`max(8 MiB, …)`）。 */
export const VOICE_MIN_BODY_LIMIT = 8 * 1024 * 1024;

/** provider 可转写的准备阶段（取 `:` 之前的 phase；`ready:load` 仍是 ready）。 */
const READY_PHASES = new Set(['ready', 'standby']);

/** 取消准备超时默认值：远大于典型准备耗时（契约 cancel-timeout）。 */
export const DEFAULT_CANCEL_TIMEOUT_MS = 60_000;

/**
 * 端点请求体上限（纯函数，契约）：
 * `min(16 MiB, max(8 MiB, ceil(maxAudioBytes * 4 / 3) + 8192))`。
 * @param {number} maxAudioBytes provider/宿主允许的音频字节上限。
 * @returns {number}
 */
export function voiceBodyLimit(maxAudioBytes) {
	const bytes = Number(maxAudioBytes);
	const audioBytes = Number.isFinite(bytes) && bytes > 0
		? bytes
		: DEFAULT_VOICE_LIMITS.maxAudioBytes;
	return Math.min(
		VOICE_HARD_BODY_LIMIT,
		Math.max(VOICE_MIN_BODY_LIMIT, Math.ceil((audioBytes * 4) / 3) + 8192),
	);
}

/** 客户端断开/宿主卸载导致的取消：端点不写响应（连接已不可用或正在关闭）。 */
export class VoiceCancelled extends Error {
	constructor() {
		super('aborted');
		this.name = 'VoiceCancelled';
	}
}

/** 从裸快照/投影里取准备阶段（兼容对象与扁平字符串两种形状）。 */
function phaseOf(preparation) {
	if (typeof preparation === 'string') return preparation.split(':')[0];
	if (preparation && typeof preparation === 'object' && typeof preparation.phase === 'string') {
		return preparation.phase;
	}
	return '';
}

/** 校验 body.providerId：必须是显式非空字符串（禁止默认 provider 回退）。 */
function providerIdOf(body) {
	if (!body || typeof body !== 'object') throw new VoiceError(VOICE_REASONS.UNKNOWN_PROVIDER);
	const id = body.providerId;
	if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
		throw new VoiceError(VOICE_REASONS.UNKNOWN_PROVIDER);
	}
	return id;
}

/** 宿主快照里的 provider view 是否本次 roster 的一员。 */
function providerViewOf(snapshot, id) {
	const providers = Array.isArray(snapshot?.providers) ? snapshot.providers : [];
	return providers.find((p) => p && p.id === id) ?? null;
}

/**
 * 目标 provider 是否支持「准备」。
 *
 * 快照会把无 preparation 的 provider 统一填成 `{phase:'ready'}`，无法据此区分；因此
 * 优先读注册表上的 provider.preparation（防御式、形状变化时回退）：
 * - 云端 provider 按设计无准备流程 → 不可准备；
 * - 注册表不可读时，host-local 视为可准备（prepare 本身是幂等 join-or-start）。
 */
function isPreparable(getService, providerView, id) {
	if (!providerView) return false;
	if (providerView.location === 'cloud') return false;
	try {
		const service = getService();
		const registration = service?.providers?.get?.(id);
		const preparation = registration?.provider?.preparation;
		if (preparation && typeof preparation === 'object') {
			return typeof preparation.prepare === 'function';
		}
		if (registration && registration.provider) return false;
	} catch {
		// 注册表形状不可读 → 按下一条保守回退。
	}
	return providerView.location === 'host-local';
}

/** 把请求校验抛出的稳定码包装成 VoiceError；其它一律 transcription-failed。 */
function asVoiceError(err) {
	if (err instanceof VoiceError) return err;
	const message = typeof err?.message === 'string' ? err.message : '';
	const known = [
		VOICE_REASONS.INVALID_AUDIO,
		VOICE_REASONS.AUDIO_TOO_LARGE,
		VOICE_REASONS.AUDIO_TOO_LONG,
		VOICE_REASONS.UNKNOWN_PROVIDER,
		VOICE_REASONS.PROVIDER_UNPREPARED,
	];
	return new VoiceError(known.includes(message) ? message : VOICE_REASONS.TRANSCRIPTION_FAILED);
}

/** 所有稳定码集合（用于 pass-through 识别 provider 抛出的稳定码）。 */
const STABLE_CODES = new Set(Object.values(VOICE_REASONS).filter((code) => code !== VOICE_REASONS.OK));

/**
 * 上游/provider 失败 → 稳定码。
 *
 * 只看错误里的**码/形状**，绝不把原始 message 写进响应或日志。provider 自己抛出的
 * 稳定码（如 `credentials-missing`）会被 DSH RemoteError 包成
 * `speech/transcription-failed` + `{reason:<原 message>}`，因此优先从 reason 里认。
 * @param {any} err provider/controller 抛出的错误。
 * @returns {VoiceError}
 */
function classifyProviderFailure(err) {
	if (err instanceof VoiceError) return err;
	const candidates = [err?.code, err?.data?.reason, err?.details?.reason, err?.message, err?.cause?.message];
	for (const candidate of candidates) {
		if (typeof candidate === 'string' && STABLE_CODES.has(candidate)) return new VoiceError(candidate);
	}
	const text = candidates.filter((x) => typeof x === 'string').join(' ');
	if (/speech\/invalid-audio|invalid audio|canonical base64|validateWave/i.test(text)) {
		return new VoiceError(VOICE_REASONS.INVALID_AUDIO);
	}
	if (/does not support language|provider is unavailable|no longer registered/i.test(text)) {
		return new VoiceError(VOICE_REASONS.UNKNOWN_PROVIDER);
	}
	if (/unprepared|not prepared|prepare/i.test(text)) {
		return new VoiceError(VOICE_REASONS.PROVIDER_UNPREPARED);
	}
	return new VoiceError(VOICE_REASONS.TRANSCRIPTION_FAILED);
}

/** Promise + 超时：超时抛稳定码，settle 后清理定时器。 */
function withTimeout(promise, timeoutMs, code) {
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new VoiceError(code)), Math.max(1, timeoutMs));
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * 创建语音端点 adapter。
 *
 * @param {object} deps
 * @param {() => any} deps.getService 读 `speechToText`（缺服务时返回 undefined）。
 * @param {() => any} deps.getController 读 `speechController`（缺服务时返回 undefined）。
 * @param {() => Promise<string|undefined>} [deps.resolveKey] 云端凭据存在性探测（返回值不投影）。
 * @param {() => Array<object>} [deps.getStaticProviders] 无语音服务时仍可用的 provider 投影。
 * @param {() => string} [deps.getHostLocalUnavailableReason] host-local 不可用细分原因：
 *   返回 `voice-input-bundle-disabled` / `voice-input-bundle-pending-restart` /
 *   `speech-service-missing`；抛错/非法值一律回退 `speech-service-missing`。
 * @param {(id:string) => ({transcribe:Function}|undefined)} [deps.getDirectProvider]
 *   无 controller 时可直接调用的 provider。
 * @param {{warn?:Function, info?:Function, debug?:Function}} [deps.logger] 宿主日志（只写稳定码）。
 * @param {object} [deps.limits] 无 controller 时的录音上限来源。
 * @param {number} [deps.maxInFlight] 并发闸门（默认 2，测试可注入）。
 * @param {number} [deps.cancelTimeoutMs] 取消准备超时（默认 60s，测试可注入）。
 * @returns {{catalog:Function, prepare:Function, cancel:Function, transcribe:Function, limits:Function}}
 */
export function createVoiceAdapter(deps = {}) {
	const logger = deps.logger ?? {};
	const getService = () => {
		try {
			return deps.getService?.();
		} catch {
			return undefined;
		}
	};
	const getController = () => {
		try {
			return deps.getController?.();
		} catch {
			return undefined;
		}
	};
	/** 无语音服务时的静态 provider 投影。 */
	const staticProviders = () => {
		try {
			const rows = deps.getStaticProviders?.();
			return Array.isArray(rows) ? rows : [];
		} catch {
			return [];
		}
	};
	/**
	 * host-local 不可用原因：只在无语音服务时才被占位投影使用；读取异常
	 * fail-closed 回 `speech-service-missing`（不把 profile 路径/错误带出去）。
	 */
	const hostLocalReason = () => {
		try {
			const reason = deps.getHostLocalUnavailableReason?.();
			return typeof reason === 'string' && reason !== ''
				? reason
				: VOICE_REASONS.SERVICE_MISSING;
		} catch {
			return VOICE_REASONS.SERVICE_MISSING;
		}
	};
	/** 仅云端 provider 允许绕过 controller 直连；本地 provider 缺 controller 一律 fail-closed。 */
	const directProviderFor = (providerView) => {
		if (!providerView || providerView.location !== 'cloud') return undefined;
		try {
			const provider = deps.getDirectProvider?.(providerView.id);
			return provider && typeof provider.transcribe === 'function' ? provider : undefined;
		} catch {
			return undefined;
		}
	};
	const maxInFlight = Number.isInteger(deps.maxInFlight) && deps.maxInFlight > 0
		? deps.maxInFlight
		: VOICE_MAX_IN_FLIGHT;
	const cancelTimeoutMs = Number.isFinite(deps.cancelTimeoutMs) && deps.cancelTimeoutMs > 0
		? deps.cancelTimeoutMs
		: DEFAULT_CANCEL_TIMEOUT_MS;
	let inFlight = 0;

	/** 一次权威 roster 读取（catalog 端点/每个写端点各读一次，不吃缓存）。 */
	const readRoster = () => readVoiceSnapshot({
		getService,
		getController,
		limits: deps.limits,
		staticProviders: staticProviders(),
		hostLocalReason: hostLocalReason(),
	});

	/** 需要 speechController 的端点统一 fail-closed：缺服务 → 503 speech-service-missing。 */
	const requireController = (method) => {
		const controller = getController();
		if (!controller || typeof controller[method] !== 'function') {
			throw new VoiceError(VOICE_REASONS.SERVICE_MISSING);
		}
		return controller;
	};

	/** 动作完成后立即回读该 provider 状态（契约：prepare/cancel 响应带 provider）。 */
	const currentProvider = async (providerId) => {
		const view = await buildVoiceCatalog({
			getService,
			getController,
			limits: deps.limits,
			resolveKey: deps.resolveKey,
			staticProviders: staticProviders(),
			hostLocalReason: hostLocalReason(),
		});
		if (!view.ok) throw new VoiceError(view.reason || VOICE_REASONS.PROJECTION_FAILED);
		const provider = view.providers.find((p) => p.id === providerId);
		if (!provider) throw new VoiceError(VOICE_REASONS.UNKNOWN_PROVIDER);
		return provider;
	};

	/** `GET /voice/catalog`：权威、每次现取；不 prepare、不下载。 */
	async function catalog() {
		const view = await buildVoiceCatalog({
			getService,
			getController,
			limits: deps.limits,
			resolveKey: deps.resolveKey,
			staticProviders: staticProviders(),
			hostLocalReason: hostLocalReason(),
		});
		if (!view.ok) throw new VoiceError(view.reason || VOICE_REASONS.PROJECTION_FAILED);
		return view;
	}

	/** `POST /voice/prepare`：join-or-start；用户确认后才由 App 调用（端点不自作主张下载）。 */
	async function prepare(body) {
		const controller = requireController('prepare');
		const roster = readRoster();
		const providerId = providerIdOf(body);
		const providerView = providerViewOf(roster.snapshot, providerId);
		if (!providerView) throw new VoiceError(VOICE_REASONS.UNKNOWN_PROVIDER);
		if (!isPreparable(getService, providerView, providerId)) {
			throw new VoiceError(VOICE_REASONS.PROVIDER_NOT_PREPARABLE);
		}
		try {
			controller.prepare(providerId);
		} catch (err) {
			const text = String(err?.message ?? '');
			const code = /unavailable|unknown/i.test(text)
				? VOICE_REASONS.UNKNOWN_PROVIDER
				: VOICE_REASONS.PROJECTION_FAILED;
			logger.warn?.(`mobile-remote: voice prepare failed code=${code}`);
			throw new VoiceError(code);
		}
		return { ok: true, provider: await currentProvider(providerId) };
	}

	/** `POST /voice/prepare/cancel`：显式取消准备；断开连接不等于取消（本端点才取消）。 */
	async function cancel(body) {
		const controller = requireController('cancelPreparation');
		const roster = readRoster();
		const providerId = providerIdOf(body);
		if (!providerViewOf(roster.snapshot, providerId)) {
			throw new VoiceError(VOICE_REASONS.UNKNOWN_PROVIDER);
		}
		try {
			await withTimeout(
				Promise.resolve().then(() => controller.cancelPreparation(providerId)),
				cancelTimeoutMs,
				VOICE_REASONS.CANCEL_TIMEOUT,
			);
		} catch (err) {
			if (err instanceof VoiceError) throw err;
			const code = /unavailable|unknown/i.test(String(err?.message ?? ''))
				? VOICE_REASONS.UNKNOWN_PROVIDER
				: VOICE_REASONS.PROJECTION_FAILED;
			logger.warn?.(`mobile-remote: voice cancel failed code=${code}`);
			throw new VoiceError(code);
		}
		return { ok: true, provider: await currentProvider(providerId) };
	}

	/**
	 * `POST /voice/transcribe`：一次请求 = 一次调用（不幂等）。
	 *
	 * 校验顺序（契约）：显式 provider → 体限 → canonical base64 → 规范 WAV/时长 →
	 * 语言（可选）→ 准备阶段 → 并发闸门 → provider。任何失败都不会把音频送出去。
	 *
	 * @param {any} body `{providerId, language?, audioBase64}`。
	 * @param {{signal?:AbortSignal}} [context] 客户端断开/宿主卸载的组合信号。
	 * @returns {Promise<{ok:true,text:string,audioSeconds:number,inferenceSeconds:number}>}
	 */
	async function transcribe(body, context = {}) {
		const signal = context.signal ?? new AbortController().signal;
		if (signal.aborted) throw new VoiceCancelled();
		// speechController 缺失不再是全局硬失败——云端 provider 可直连（仅云端）。
		const controller = getController();
		const controllerReady = Boolean(controller && typeof controller.transcribe === 'function');
		const roster = readRoster();
		const providerId = providerIdOf(body);
		const providerView = providerViewOf(roster.snapshot, providerId);
		if (!providerView) throw new VoiceError(VOICE_REASONS.UNKNOWN_PROVIDER);
		const direct = controllerReady ? undefined : directProviderFor(providerView);
		if (!controllerReady && !direct) throw new VoiceError(VOICE_REASONS.SERVICE_MISSING);

		const bodyLimit = voiceBodyLimit(roster.limits.maxAudioBytes);
		const encoded = body?.audioBase64;
		if (typeof encoded === 'string' && encoded.length > bodyLimit) {
			throw new VoiceError(VOICE_REASONS.AUDIO_TOO_LARGE);
		}

		// 可选 language：本轮 App 一律不传；传了就必须被该 provider 接受（契约）。
		let language;
		if (body?.language !== undefined) {
			if (typeof body.language !== 'string' || body.language.length === 0 || body.language.length > 32) {
				throw new VoiceError(VOICE_REASONS.UNKNOWN_PROVIDER);
			}
			const accepted = Array.isArray(providerView.languages) ? providerView.languages : [];
			if (accepted.length > 0 && !accepted.includes(body.language)) {
				throw new VoiceError(VOICE_REASONS.UNKNOWN_PROVIDER);
			}
			language = body.language;
		}

		let validated;
		try {
			validated = validateTranscriptionRequest(
				{ providerId, language, audioBase64: encoded },
				{
					maxAudioBytes: roster.limits.maxAudioBytes,
					maxDurationSeconds: roster.limits.maxDurationSeconds,
					providers: roster.snapshot.providers,
				},
			);
		} catch (err) {
			throw asVoiceError(err);
		}

		// 未 ready/standby 不允许转写（DSH 明确转写不会触发准备，先送必失败）。
		if (!READY_PHASES.has(phaseOf(providerView.preparation))) {
			throw new VoiceError(VOICE_REASONS.PROVIDER_UNPREPARED);
		}

		if (inFlight >= maxInFlight) {
			logger.warn?.(`mobile-remote: voice transcribe busy inFlight=${inFlight}`);
			throw new VoiceError(VOICE_REASONS.BUSY);
		}
		inFlight += 1;
		try {
			const request = {
				audioBase64: encoded,
				providerId,
				...(language === undefined ? {} : { language }),
			};
			// 直连（无 controller）只发生在云端 provider 上；请求体与校验结果保持一致，
			// 只是把规范 WAV buffer 直接交给 provider（不再经过宿主 speechController）。
			const result = controllerReady
				? await controller.transcribe(request, signal)
				: await direct.transcribe(
					{ audio: validated.audio, ...(language === undefined ? {} : { language }) },
					signal,
				);
			if (signal.aborted) throw new VoiceCancelled();
			const transcript = projectTranscript(result);
			return { ok: true, ...transcript };
		} catch (err) {
			if (err instanceof VoiceCancelled) throw err;
			if (signal.aborted || err?.name === 'AbortError') throw new VoiceCancelled();
			const mapped = classifyProviderFailure(err);
			// 只记稳定码：不含音频、转写文本、Key、上游 URL/message。
			logger.warn?.(`mobile-remote: voice transcribe failed code=${mapped.code} validSeconds=${validated.audioSeconds}`);
			throw mapped;
		} finally {
			inFlight -= 1;
		}
	}

	/** 读当前录音上限（端点读 body 前的 content-length 预检用）。 */
	function limits() {
		return readRoster().limits;
	}

	/** 测试/诊断用：当前 in-flight 数（不含任何用户内容）。 */
	function state() {
		return { inFlight };
	}

	return { catalog, prepare, cancel, transcribe, limits, state };
}
