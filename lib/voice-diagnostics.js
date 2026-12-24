// 语音诊断：App → 宿主的**语音系统识别失败诊断摘要**（只读、受限、只写宿主日志）。
//
// 背景：系统识别失败若只显示「识别失败」，numeric code 会被丢弃，用户无法定位。
// App 把一条已白名单化的摘要交给电脑端日志，便于用户贴日志排查。
//
// 硬约束（契约见 docs/03-api.md）：
// - 不接受、也不记录音频/转写文本/token/用户名/绝对路径/自由文本 message；
// - 字段是**固定白名单**：未知键、类型不符、超长/非法字符一律整条拒绝（不宽容解析）；
// - 输出只有一行稳定 `key=value` 摘要，值全部经过正则/数值范围校验，避免日志注入；
// - 限流是纯函数（便于用假时钟单测），调用方只持有进程内状态。

export const VOICE_DIAGNOSTIC_SCHEMA = 1;

/** 请求体硬上限（4 KiB）。 */
export const VOICE_DIAGNOSTIC_BODY_LIMIT = 4 * 1024;

/** 限流：滑动窗口 60s 最多 10 条，且两条之间至少 2s。 */
export const VOICE_DIAGNOSTIC_WINDOW_MS = 60_000;
export const VOICE_DIAGNOSTIC_MAX_PER_WINDOW = 10;
export const VOICE_DIAGNOSTIC_MIN_INTERVAL_MS = 2_000;

/** 当前 App 只会用 system；其余两项留给未来（白名单固定，不接受任意字符串）。 */
export const VOICE_DIAGNOSTIC_METHODS = Object.freeze([
	"system",
	"host-local",
	"deepseek-cloud",
]);

/** 契约 的稳定短码（与 App/Kotlin 侧一致）。 */
export const VOICE_DIAGNOSTIC_REASONS = Object.freeze([
	"permission",
	"audio",
	"busy",
	"no-match",
	"timeout",
	"network",
	"system",
]);

const METHOD_SET = new Set(VOICE_DIAGNOSTIC_METHODS);
const REASON_SET = new Set(VOICE_DIAGNOSTIC_REASONS);
const BODY_KEYS = ["schema", "method", "reason", "errorCode", "diagnostics", "occurredAt"];
const DIAGNOSTIC_KEYS = [
	"recognitionAvailable",
	"recognizerService",
	"languageTag",
	"deviceLocale",
	"sdkInt",
];
// 包名/服务标识：只允许字母数字与 . _ -（不允许空格、斜杠、控制字符）。
const SERVICE_PATTERN = /^[A-Za-z0-9._-]{0,128}$/;
// BCP47 语言标签：只允许字母数字与 -。
const LOCALE_PATTERN = /^[A-Za-z0-9-]{0,35}$/;
const MAX_OCCURRED_AT = 32;
const MAX_ERROR_CODE = 10_000;
const MIN_ERROR_CODE = -1;
const MAX_SDK_INT = 1_000;

const fail = () => ({ ok: false });

function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value, allowed) {
	const keys = Object.keys(value);
	return keys.every((key) => allowed.includes(key));
}

function validOccurredAt(value) {
	return typeof value === "string"
		&& value.length > 0
		&& value.length <= MAX_OCCURRED_AT
		&& !Number.isNaN(Date.parse(value));
}

/**
 * 校验一条诊断摘要。成功返回 `{ok:true, value}`（value 只含白名单字段的浅拷贝）；
 * 任何不符返回 `{ok:false}`，调用方只回固定错误码、不打印请求体。
 */
export function validateVoiceDiagnostic(body) {
	if (!isPlainObject(body)) return fail();
	if (!hasOnlyKeys(body, BODY_KEYS)) return fail();
	if (body.schema !== VOICE_DIAGNOSTIC_SCHEMA) return fail();
	if (typeof body.method !== "string" || !METHOD_SET.has(body.method)) return fail();
	if (typeof body.reason !== "string" || !REASON_SET.has(body.reason)) return fail();
	if (!("errorCode" in body)) return fail();
	const code = body.errorCode;
	if (code !== null) {
		if (!Number.isInteger(code) || code < MIN_ERROR_CODE || code > MAX_ERROR_CODE) return fail();
	}
	if (!validOccurredAt(body.occurredAt)) return fail();

	let diagnostics;
	if (body.diagnostics !== undefined) {
		const raw = body.diagnostics;
		if (!isPlainObject(raw)) return fail();
		if (!hasOnlyKeys(raw, DIAGNOSTIC_KEYS)) return fail();
		for (const key of DIAGNOSTIC_KEYS) {
			if (!(key in raw)) return fail();
		}
		if (typeof raw.recognitionAvailable !== "boolean") return fail();
		if (typeof raw.recognizerService !== "string" || !SERVICE_PATTERN.test(raw.recognizerService)) return fail();
		if (typeof raw.languageTag !== "string" || !LOCALE_PATTERN.test(raw.languageTag)) return fail();
		if (typeof raw.deviceLocale !== "string" || !LOCALE_PATTERN.test(raw.deviceLocale)) return fail();
		if (!Number.isInteger(raw.sdkInt) || raw.sdkInt < 0 || raw.sdkInt > MAX_SDK_INT) return fail();
		diagnostics = {
			recognitionAvailable: raw.recognitionAvailable,
			recognizerService: raw.recognizerService,
			languageTag: raw.languageTag,
			deviceLocale: raw.deviceLocale,
			sdkInt: raw.sdkInt,
		};
	}

	return {
		ok: true,
		value: {
			schema: VOICE_DIAGNOSTIC_SCHEMA,
			method: body.method,
			reason: body.reason,
			errorCode: code,
			occurredAt: body.occurredAt,
			...(diagnostics === undefined ? {} : { diagnostics }),
		},
	};
}

/**
 * 稳定一行日志（`ctx.logger.warn`）。字段值均已通过 [validateVoiceDiagnostic]，
 * 因此可以直接拼接；仍显式给空串占位，便于 grep。
 */
export function formatVoiceDiagnostic(value) {
	const parts = [
		`method=${value.method}`,
		`reason=${value.reason}`,
		`code=${value.errorCode === null ? "null" : value.errorCode}`,
		`at=${value.occurredAt}`,
	];
	const diagnostics = value.diagnostics;
	if (diagnostics) {
		parts.push(
			`recognitionAvailable=${diagnostics.recognitionAvailable}`,
			`service=${diagnostics.recognizerService || "-"}`,
			`language=${diagnostics.languageTag || "-"}`,
			`locale=${diagnostics.deviceLocale || "-"}`,
			`sdk=${diagnostics.sdkInt}`,
		);
	}
	return parts.join(" ");
}

/**
 * 进程内限流决策（纯函数；就地更新传入的 state）。
 *
 * 返回 `{allowed, retryAfterSeconds, state}`；被拒时**不**增加计数，
 * 但可能已把过期窗口重置（这是安全的：重置只是允许后续请求）。
 */
export function voiceDiagnosticRateDecision(
	state,
	now,
	{
		windowMs = VOICE_DIAGNOSTIC_WINDOW_MS,
		maxPerWindow = VOICE_DIAGNOSTIC_MAX_PER_WINDOW,
		minIntervalMs = VOICE_DIAGNOSTIC_MIN_INTERVAL_MS,
	} = {},
) {
	const current = state && typeof state === "object"
		? state
		: { windowStart: 0, count: 0, lastAt: 0 };
	if (!Number.isFinite(current.windowStart) || now - current.windowStart >= windowMs) {
		current.windowStart = now;
		current.count = 0;
	}
	if (current.count >= maxPerWindow) {
		return {
			allowed: false,
			retryAfterSeconds: Math.max(1, Math.ceil((current.windowStart + windowMs - now) / 1000)),
			state: current,
		};
	}
	if (current.lastAt > 0 && now - current.lastAt < minIntervalMs) {
		return {
			allowed: false,
			retryAfterSeconds: Math.max(1, Math.ceil((current.lastAt + minIntervalMs - now) / 1000)),
			state: current,
		};
	}
	current.count += 1;
	current.lastAt = now;
	return { allowed: true, retryAfterSeconds: 0, state: current };
}
