// 语音输入：宿主侧语音能力投影 + 转写请求的规范校验（纯函数，可隔离测试）。
//
// 设计约束（DSH speechToText 契约）：
// - fail-closed：宿主没有 speechToText / speechController 时只报 supported:false，
//   不猜测、不按版本号推断、不宣称已启用。
// - 只读投影：仅暴露 id/name/location/languages/准备阶段；凭据、密钥、路径、URL 查询、
//   base64 音频等一律递归剥离，绝不进入响应或日志。
// - 不下载模型、不 prepare、不写 profile：本模块只读 snapshot，不触发任何副作用。
// - 转写请求校验：规范 base64 + 16kHz 单声道 PCM16 WAV（对齐 DSH validateWave），
//   显式 provider、无回退；校验通过前的任何数据都不会被送去识别。
// - 不自动发送、不写会话事件/附件：本模块只产出文字投影，提交仍由用户显式完成。

/** 默认录音限制（与 DSH speechController.Config 一致；宿主投影到时以投影为准）。 */
export const DEFAULT_VOICE_LIMITS = Object.freeze({
	maxAudioBytes: 4 * 1024 * 1024,
	maxDurationSeconds: 120,
});

/** 宿主本地识别 provider 的稳定 id（App 路由键；无语音服务时据此标记不可用）。 */
export const HOST_LOCAL_PROVIDER_ID = 'sensevoice-local';

/**
 * 电脑端本地识别依赖的 DSH 实验性语音输入 bundle（bundle 状态）。
 *
 * 只用于**诊断/文案**：本插件不加载、不 import、不写该 bundle，也不新增识别实现。
 * `@deepseek-ai/dsh-experimental-voice-input-bundle` 组合 `speechToText` 服务 +
 * SenseVoice provider + remote API + Web 麦克风 UI。
 */
export const VOICE_INPUT_BUNDLE_PACKAGE = '@deepseek-ai/dsh-experimental-voice-input-bundle';

/** 稳定原因码：UI 据此提示，绝不带路径/凭据/底层错误。 */
export const VOICE_REASONS = Object.freeze({
	OK: 'ok',
	SERVICE_MISSING: 'speech-service-missing',
	/** ：profile 的 `dsh.profile.bundles` 未声明语音输入 bundle（明确未启用）。 */
	VOICE_INPUT_BUNDLE_DISABLED: 'voice-input-bundle-disabled',
	/** ：bundle 已声明但 `speechToText` 服务不存在（启用后尚未重启宿主）。 */
	VOICE_INPUT_BUNDLE_PENDING_RESTART: 'voice-input-bundle-pending-restart',
	SNAPSHOT_UNAVAILABLE: 'snapshot-unavailable',
	PROJECTION_FAILED: 'projection-failed',
	INVALID_AUDIO: 'invalid-audio',
	AUDIO_TOO_LARGE: 'audio-too-large',
	AUDIO_TOO_LONG: 'audio-too-long',
	UNKNOWN_PROVIDER: 'unknown-provider',
	PROVIDER_NOT_PREPARABLE: 'provider-not-preparable',
	PROVIDER_UNPREPARED: 'provider-unprepared',
	BUSY: 'busy',
	CREDENTIALS_MISSING: 'credentials-missing',
	CREDENTIALS_INVALID: 'credentials-invalid',
	TRANSCRIPTION_FAILED: 'transcription-failed',
	UPSTREAM_BUSY: 'upstream-busy',
	UPSTREAM_TIMEOUT: 'upstream-timeout',
	CANCEL_TIMEOUT: 'cancel-timeout',
});

/**
 * `speechToText` 缺失时的 host-local 占位投影（语音能力投影，原因细分见 ）。
 *
 * 只表达「这个方式明确不可用 + 原因」，**不伪造任何可用能力**：App 见到
 * `available:false` 就必须按不可用处理，不得据此发起 prepare/transcribe。
 * id 取 App 的固定路由键，保证设置页/语音面板无需新增 id 映射。
 *
 * 原因码只允许以下三个（其余任何输入一律回退 `speech-service-missing`，fail-closed）：
 * - `voice-input-bundle-disabled`：profile bundles 未声明 bundle → 未启用；
 * - `voice-input-bundle-pending-restart`：已声明但服务未起来 → 待重启；
 * - `speech-service-missing`：无法判定（读不到 profile/形状异常）→ 保持 语义。
 * @param {string} [reason] 已由 `resolveHostLocalUnavailableReason` 归一化的原因码。
 */
export function unavailableHostLocalProvider(reason = VOICE_REASONS.SERVICE_MISSING) {
	const allowed = reason === VOICE_REASONS.VOICE_INPUT_BUNDLE_DISABLED
		|| reason === VOICE_REASONS.VOICE_INPUT_BUNDLE_PENDING_RESTART;
	return Object.freeze({
		id: HOST_LOCAL_PROVIDER_ID,
		name: 'SenseVoice (host-local)',
		location: 'host-local',
		languages: [],
		available: false,
		reason: allowed ? reason : VOICE_REASONS.SERVICE_MISSING,
	});
}

/** 默认占位。 */
export const UNAVAILABLE_HOST_LOCAL_PROVIDER = unavailableHostLocalProvider();

/**
 * profile bundles 只读判定结果 → host-local 不可用原因码（bundle 状态）。
 *
 * `voice-bundle-state.js` 只负责读 `<profileDir>/package.json`；映射（稳定码）留在这里，
 * 保证原因码只有 `VOICE_REASONS` 一个真相。未知状态不猜，回退 的
 * `speech-service-missing`。
 * @param {'declared'|'absent'|'unknown'|string} state profile bundles 判定结果。
 * @returns {string}
 */
export function hostLocalUnavailableReasonFor(state) {
	if (state === 'declared') return VOICE_REASONS.VOICE_INPUT_BUNDLE_PENDING_RESTART;
	if (state === 'absent') return VOICE_REASONS.VOICE_INPUT_BUNDLE_DISABLED;
	return VOICE_REASONS.SERVICE_MISSING;
}

/**
 * 语音端点的稳定错误类型。
 *
 * 只用 `VOICE_REASONS` 里的码作为 message（契约「detail 纪律」）：底层 provider/上游
 * 的原始 message、URL、Key 一律不进入该错误，端点据此回固定错误码。
 */
export class VoiceError extends Error {
	/** @param {string} code 稳定原因码。 */
	constructor(code) {
		super(code);
		this.name = 'VoiceError';
		this.code = code;
	}
}

/**
 * 原因码 → HTTP 状态（唯一映射表，供端点与测试共用）。
 * 未登记的新码按 502 transcription-failed 处理（fail-closed，不猜状态）。
 * @param {string} code 稳定原因码。
 * @returns {number}
 */
export function voiceErrorStatus(code) {
	switch (code) {
		case VOICE_REASONS.SERVICE_MISSING:
		case VOICE_REASONS.SNAPSHOT_UNAVAILABLE:
		case VOICE_REASONS.PROJECTION_FAILED:
		case VOICE_REASONS.UPSTREAM_BUSY:
			return 503;
		case VOICE_REASONS.UNKNOWN_PROVIDER:
		case VOICE_REASONS.PROVIDER_NOT_PREPARABLE:
		case VOICE_REASONS.INVALID_AUDIO:
		case VOICE_REASONS.AUDIO_TOO_LONG:
			return 400;
		case VOICE_REASONS.AUDIO_TOO_LARGE:
			return 413;
		case VOICE_REASONS.PROVIDER_UNPREPARED:
		case VOICE_REASONS.BUSY:
			return 409;
		case VOICE_REASONS.UPSTREAM_TIMEOUT:
		case VOICE_REASONS.CANCEL_TIMEOUT:
			return 504;
		case VOICE_REASONS.CREDENTIALS_MISSING:
		case VOICE_REASONS.CREDENTIALS_INVALID:
		case VOICE_REASONS.TRANSCRIPTION_FAILED:
		default:
			return 502;
	}
}

/** 录音格式投影（权威 DTO；App 据此构造规范 WAV）。 */
export const VOICE_AUDIO_FORMAT = Object.freeze({
	container: 'wav',
	codec: 'pcm16',
	sampleRate: 16000,
	channels: 1,
	bitsPerSample: 16,
});

/**
 * 自由字符串过滤：provider 的 id/name/preparation/language 由宿主插件提供，
 * 不能盲信。任何含凭据/路径/URL/查询/base64 等敏感形态的值一律改为安全占位符，
 * 防止 DSH 侧插件异常或被篡改时把 token/路径带进 App 投影/日志。
 */
const SENSITIVE_VALUE = /(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|(?:\/|\\)[\w.~-]+\/|sk-[A-Za-z0-9]|bearer\s|token|secret|password|credential|api[_-]?key|authorization|cookie|[?&]\w+=|@|=|%[0-9a-f]{2}|[A-Za-z0-9+/]{40,}={0,2})/i;

/** 清洗自由字符串：仅放行短、无敏感形态的可打印文本；否则丢弃。 */
function safeLabel(value, fallback = '') {
	if (typeof value !== 'string') return fallback;
	const s = value.trim();
	if (s.length === 0 || s.length > 64 || SENSITIVE_VALUE.test(s)) return fallback;
	// 控制字符（含换行/制表）会被用于日志注入，直接拒绝。
	// eslint-disable-next-line no-control-regex
	if (/[\x00-\x1f\x7f]/.test(s)) return fallback;
	return s;
}

/** 枚举白名单：只允许以下准备阶段/步骤值，其余归为 unknown。 */
const PREPARATION_PHASES = new Set([
	'unprepared', 'ready', 'standby', 'cancelled', 'downloading', 'checking',
	'loading', 'waking', 'cancelling', 'failed',
]);
const PREPARATION_STEPS = new Set(['check', 'model', 'vad', 'verify', 'load']);

/** 可投影的稳定原因码白名单。 */
const PROVIDER_REASONS = new Set(Object.values(VOICE_REASONS));

/** 单个 provider 的白名单投影；未知字段一律丢弃，自由字符串经过安全过滤。 */
function projectProvider(p) {
	if (!p || typeof p !== 'object') return null;
	// id 是路由键：只允许安全标签，非法值整条丢弃，避免把 token 当 provider id 投影。
	const id = safeLabel(p.id);
	if (!id) return null;
	const location = p.location === 'host-local' || p.location === 'cloud'
		? p.location : 'unknown';
	const languages = Array.isArray(p.languages)
		? p.languages
			.filter((x) => typeof x === 'string' && x.length > 0 && x.length <= 32 && !SENSITIVE_VALUE.test(x))
			.slice(0, 32)
		: [];
	// 准备状态只取枚举 phase/step，绝不透传原始字符串/URL/源/底层错误。
	let preparation = '';
	if (p.preparation && typeof p.preparation === 'object') {
		const phase = typeof p.preparation.phase === 'string' ? p.preparation.phase : '';
		const step = typeof p.preparation.step === 'string' ? p.preparation.step : '';
		preparation = (PREPARATION_PHASES.has(phase) ? phase : 'unknown')
			+ (PREPARATION_STEPS.has(step) ? `:${step}` : '');
	}
	return {
		id,
		name: safeLabel(p.name, id),
		location,
		languages,
		preparation,
	};
}

/** 非负有限数字；非法值返回 null（绝不把字符串/NaN 投影出去）。 */
function finiteNonNegative(value) {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** 正有限数字；非法值返回 null。 */
function finitePositive(value) {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * catalog 端点的单 provider 白名单投影（契约）。
 *
 * 在只读投影之上追加 `preparationProgress`（仅 downloading）与 `setupEstimate`（只放数字）；
 * `downloadSources`、URL、源、错误原文一律不投影。`configured` 由调用方按 location 填。
 * @param {any} p 宿主快照里的 provider view。
 */
function projectCatalogProvider(p) {
	const base = projectProvider(p);
	if (!base) return null;
	const out = { ...base };
	// 只有显式标记不可用的 provider 才带 available/reason；其余形状与现状一致。
	if (p.available === false) {
		out.available = false;
		const reason = safeLabel(p.reason);
		out.reason = PROVIDER_REASONS.has(reason) ? reason : VOICE_REASONS.SERVICE_MISSING;
	}
	const prep = p.preparation;
	if (prep && typeof prep === 'object' && prep.phase === 'downloading') {
		const completedBytes = finiteNonNegative(prep.completedBytes);
		const totalBytes = finiteNonNegative(prep.totalBytes);
		if (completedBytes !== null) {
			out.preparationProgress = totalBytes === null
				? { completedBytes }
				: { completedBytes, totalBytes };
		}
	}
	const estimate = p.setupEstimate;
	if (estimate && typeof estimate === 'object') {
		const diskBytes = finitePositive(estimate.recommendedDiskBytes);
		const memoryBytes = finitePositive(estimate.expectedMemoryBytes);
		const minutesMin = finitePositive(estimate.minimumMinutes);
		const minutesMax = finitePositive(estimate.maximumMinutes);
		// 四项齐备才放；缺一项整块省略，UI 用兜底文案（契约）。
		if (diskBytes !== null && memoryBytes !== null && minutesMin !== null && minutesMax !== null) {
			out.setupEstimate = { diskBytes, memoryBytes, minutesMin, minutesMax };
		}
	}
	return out;
}

/**
 * 读取一次权威 roster（catalog 端点与 adapter 共用，单一真相）。
 *
 * 优先级：`speechController.catalog()`（= snapshot + 录音上限）→ `speechToText.snapshot()`
 * （用 `limits`/默认上限）→ **静态 provider 子集**（语音能力投影：`speechToText` 缺失时
 * 云端仍可用，附 host-local 显式不可用占位）。前两者都拿不到且没有静态 provider 时，
 * 仍按 fail-closed 抛 `VoiceError`（稳定码）。
 * @param {{getService?:()=>any, getController?:()=>any, limits?:object,
 *          staticProviders?:Array<object>, hostLocalReason?:string}} deps
 *   `hostLocalReason` 是 bundle 状态 细分的 host-local 不可用原因（只允许三个稳定码，
 *   其余一律回退 `speech-service-missing`）。
 * @returns {{snapshot:any, limits:{maxAudioBytes:number,maxDurationSeconds:number}}}
 */
export function readVoiceSnapshot(deps) {
	let controller;
	try {
		controller = deps?.getController?.();
	} catch {
		controller = undefined;
	}
	// controller 才是转写/准备的真实入口，且可以独立于 speechToText 存在。
	if (controller && typeof controller.catalog === 'function') {
		let view;
		try {
			view = controller.catalog();
		} catch {
			throw new VoiceError(VOICE_REASONS.SNAPSHOT_UNAVAILABLE);
		}
		if (!view || typeof view !== 'object' || !Array.isArray(view.providers)) {
			throw new VoiceError(VOICE_REASONS.SNAPSHOT_UNAVAILABLE);
		}
		return { snapshot: view, limits: normalizeLimits(view) };
	}
	let service;
	try {
		service = deps?.getService?.();
	} catch {
		throw new VoiceError(VOICE_REASONS.PROJECTION_FAILED);
	}
	if (!service || typeof service.snapshot !== 'function') {
		// 无语音服务时返回静态可用子集（云端 + host-local 明确不可用），
		// 绝不把云端一起藏起来，也绝不伪造 host-local 可用。
		const staticProviders = Array.isArray(deps?.staticProviders)
			? deps.staticProviders.filter((p) => p && typeof p === 'object' && typeof p.id === 'string' && p.id !== '')
			: [];
		if (staticProviders.length === 0) throw new VoiceError(VOICE_REASONS.SERVICE_MISSING);
		// 无服务时用调用方判定出的原因（disabled/pending-restart/回退）；占位自身
		// 会再次白名单校验，异常值不会进入响应。
		const hostLocal = unavailableHostLocalProvider(deps?.hostLocalReason);
		const ids = new Set(staticProviders.map((p) => p.id));
		const providers = ids.has(hostLocal.id)
			? staticProviders
			: [...staticProviders, hostLocal];
		return {
			snapshot: { providers },
			limits: normalizeLimits(deps?.limits),
		};
	}
	let snapshot;
	try {
		snapshot = service.snapshot();
	} catch {
		throw new VoiceError(VOICE_REASONS.SNAPSHOT_UNAVAILABLE);
	}
	if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.providers)) {
		throw new VoiceError(VOICE_REASONS.SNAPSHOT_UNAVAILABLE);
	}
	return { snapshot, limits: normalizeLimits(deps?.limits) };
}

/**
 * `GET /m/api/voice/catalog` 的权威 DTO（契约）。
 *
 * `configured` 只对云端 provider 有意义：调用方注入的 `resolveKey` **只探存在性**，
 * Key 本身绝不进入返回值；本地 provider 恒 true。任何失败只回稳定码。
 *
 * @param {object} deps
 * @param {() => any} deps.getService 读 speechToText。
 * @param {() => any} [deps.getController] 读 speechController（录音上限真相）。
 * @param {() => Promise<string|undefined>} [deps.resolveKey] 凭据存在性探测（不返回值内容）。
 * @param {object} [deps.limits] 缺 controller 时的上限来源。
 * @param {Array<object>} [deps.staticProviders] 无语音服务时仍可用的 provider。
 * @param {string} [deps.hostLocalReason] host-local 不可用细分原因。
 * @returns {Promise<object>} 成功含 ok/supported/上限/格式/providers；失败含 ok:false + reason。
 */
export async function buildVoiceCatalog(deps) {
	const fallback = (reason) => ({
		ok: false,
		supported: false,
		reason,
		maxAudioBytes: DEFAULT_VOICE_LIMITS.maxAudioBytes,
		maxDurationSeconds: DEFAULT_VOICE_LIMITS.maxDurationSeconds,
		audioFormat: VOICE_AUDIO_FORMAT,
		providers: [],
	});
	let roster;
	try {
		roster = readVoiceSnapshot(deps);
	} catch (err) {
		return fallback(err instanceof VoiceError ? err.code : VOICE_REASONS.PROJECTION_FAILED);
	}
	const providers = roster.snapshot.providers.map(projectCatalogProvider).filter((p) => p !== null);
	if (providers.length === 0) return fallback(VOICE_REASONS.SNAPSHOT_UNAVAILABLE);
	let configured = true;
	if (providers.some((p) => p.location === 'cloud')) {
		try {
			configured = Boolean(await deps?.resolveKey?.());
		} catch {
			configured = false;
		}
	}
	return {
		ok: true,
		supported: true,
		maxAudioBytes: roster.limits.maxAudioBytes,
		maxDurationSeconds: roster.limits.maxDurationSeconds,
		audioFormat: VOICE_AUDIO_FORMAT,
		providers: providers.map((p) => {
			// 显式不可用的 provider 保持 available:false + reason，绝不改写成可用。
			if (p.available === false) return p;
			if (p.location === 'cloud') return { ...p, configured };
			if (p.location === 'host-local') return { ...p, configured: true };
			return p;
		}),
	};
}

/**
 * 读取宿主 speechToText 快照，产出 fail-closed 的安全投影。
 *
 * @param {object} deps
 * @param {() => any} deps.getService 读取 ctx 服务的函数（缺服务时应返回 undefined）。
 * @param {object} [deps.limits] 录音限制投影；缺省用 DEFAULT_VOICE_LIMITS。
 * @returns {{supported:boolean, reason:string, maxAudioBytes:number,
 *            maxDurationSeconds:number, providers:Array}}
 */
export function buildVoiceCapabilities(deps) {
	const limits = normalizeLimits(deps?.limits);
	const base = {
		supported: false,
		reason: VOICE_REASONS.SERVICE_MISSING,
		maxAudioBytes: limits.maxAudioBytes,
		maxDurationSeconds: limits.maxDurationSeconds,
		providers: [],
	};
	let service;
	try {
		service = deps?.getService?.();
	} catch {
		return { ...base, reason: VOICE_REASONS.PROJECTION_FAILED };
	}
	if (!service || typeof service.snapshot !== 'function') return base;

	let snapshot;
	try {
		snapshot = service.snapshot();
	} catch {
		return { ...base, reason: VOICE_REASONS.SNAPSHOT_UNAVAILABLE };
	}
	if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.providers)) {
		return { ...base, reason: VOICE_REASONS.SNAPSHOT_UNAVAILABLE };
	}

	const providers = snapshot.providers
		.map(projectProvider)
		.filter((p) => p !== null);
	// 即便投影成功，若没有任何可用 provider 也不宣称 supported，避免 UI 误报已启用。
	if (providers.length === 0) {
		return { ...base, reason: VOICE_REASONS.SNAPSHOT_UNAVAILABLE };
	}
	return {
		...base,
		supported: true,
		reason: VOICE_REASONS.OK,
		providers,
	};
}

/** 归一化录音上限：非法/缺失回退默认，绝不放大上限。 */
export function normalizeLimits(limits) {
	const bytes = Number(limits?.maxAudioBytes);
	const seconds = Number(limits?.maxDurationSeconds);
	return {
		maxAudioBytes: Number.isFinite(bytes) && bytes > 46
			? Math.floor(bytes) : DEFAULT_VOICE_LIMITS.maxAudioBytes,
		maxDurationSeconds: Number.isFinite(seconds) && seconds > 0
			? Math.floor(seconds) : DEFAULT_VOICE_LIMITS.maxDurationSeconds,
	};
}

/** 严格校验规范 base64（拒绝非 canonical 编码，避免把垃圾数据送去 provider）。 */
function decodeCanonicalBase64(encoded, maxBytes) {
	if (typeof encoded !== 'string' || encoded.length === 0) return null;
	// base64 长度必须是 4 的倍数；只允许标准字母表 + 末尾最多两个 '='。
	if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return null;
	// 上限先按编码长度粗筛，避免解码超大 payload。
	if (encoded.length > Math.ceil(maxBytes / 3) * 4) return null;
	let audio;
	try {
		audio = Buffer.from(encoded, 'base64');
	} catch {
		return null;
	}
	if (audio.toString('base64') !== encoded) return null; // 非 canonical（尾部填充位非零）
	if (audio.length > maxBytes) return null;
	return audio;
}

/**
 * 校验 WAV 头，返回音频时长（秒）；与 DSH `validateWave` 同一套规则。
 * 16kHz / 单声道 / PCM16 / 16bit / 32000 byteRate / 长度一致 / 偶数样本字节。
 */
export function validateCanonicalWave(audio, maxDurationSeconds) {
	if (!Buffer.isBuffer(audio)) throw new Error(VOICE_REASONS.INVALID_AUDIO);
	const ok = audio.length >= 46
		&& audio.toString('ascii', 0, 4) === 'RIFF'
		&& audio.toString('ascii', 8, 12) === 'WAVE'
		&& audio.toString('ascii', 12, 16) === 'fmt '
		&& audio.readUInt32LE(16) === 16
		&& audio.readUInt16LE(20) === 1
		&& audio.readUInt16LE(22) === 1
		&& audio.readUInt32LE(24) === 16000
		&& audio.readUInt32LE(28) === 32000
		&& audio.readUInt16LE(32) === 2
		&& audio.readUInt16LE(34) === 16
		&& audio.toString('ascii', 36, 40) === 'data'
		&& audio.readUInt32LE(4) === audio.length - 8
		&& audio.readUInt32LE(40) === audio.length - 44
		&& (audio.length - 44) % 2 === 0;
	if (!ok) throw new Error(VOICE_REASONS.INVALID_AUDIO);
	const seconds = (audio.length - 44) / 32000;
	if (seconds > maxDurationSeconds) throw new Error(VOICE_REASONS.AUDIO_TOO_LONG);
	return seconds;
}

/**
 * 校验一次转写请求，返回供网关调用的规范输入。校验失败抛稳定 reason。
 * 只接受显式 providerId；不允许"默认/自动选择"（避免静默切换服务）。
 */
export function validateTranscriptionRequest(request, caps) {
	const limits = normalizeLimits(caps);
	if (!request || typeof request !== 'object') throw new Error(VOICE_REASONS.INVALID_AUDIO);
	const providerId = typeof request.providerId === 'string' ? request.providerId : '';
	if (!providerId) throw new Error(VOICE_REASONS.UNKNOWN_PROVIDER);
	const known = Array.isArray(caps?.providers)
		? caps.providers.some((p) => p && p.id === providerId) : false;
	if (!known) throw new Error(VOICE_REASONS.UNKNOWN_PROVIDER);
	const audio = decodeCanonicalBase64(request.audioBase64, limits.maxAudioBytes);
	if (!audio) throw new Error(VOICE_REASONS.INVALID_AUDIO);
	const audioSeconds = validateCanonicalWave(audio, limits.maxDurationSeconds);
	const language = typeof request.language === 'string' && request.language.length <= 32
		? request.language : undefined;
	return {
		providerId,
		language,
		audioSeconds,
		// 不返回 base64 给日志/事件；调用方用原始 buffer 直接送 provider。
		audio,
	};
}

/**
 * 把 provider 的转写结果投影成只含文字与时长的对象（无音频、无凭据、无路径）。
 */
export function projectTranscript(result) {
	if (!result || typeof result !== 'object' || typeof result.text !== 'string') {
		throw new Error(VOICE_REASONS.TRANSCRIPTION_FAILED);
	}
	const ms = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;
	return {
		text: result.text.slice(0, 20000),
		audioSeconds: ms(result.audioSeconds),
		inferenceSeconds: ms(result.inferenceSeconds),
	};
}

/** 供端点登记与测试断言的能力键。 */
export const VOICE_CAPABILITY_KEY = 'speech';
