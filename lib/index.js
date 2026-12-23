/**
 * dsh-mobile-remote — 手机远程操作 dsh agent 的 host 插件。
 *
 * 在 web profile 的 webserver 上注册 /m 前缀路由，提供移动端 API 与 SSE 事件桥：
 * 发消息（agent.followup / steer）、看进度与收通知（session/event + agent/status
 * 事件桥 → SSE）、会话历史、二维码、充值入口。
 *
 * 设计依据见 docs/01-PRD.md ~ docs/04-security.md。
 */
import { networkInterfaces, homedir } from "node:os";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
	accessSync, closeSync, constants, createReadStream, existsSync, fstatSync, linkSync, mkdirSync, openSync,
	readFileSync, lstatSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, unlinkSync,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { join, sep, resolve, basename, dirname, extname, isAbsolute, relative } from "node:path";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { installationId } from "./host-identity.js";
import { nativeImageHandles } from "./image-handle.js";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { ReleaseUpdater } from "./release-updater.js";
import { preparePluginInstall } from "./update-helper.js";
import { officialNpm } from "./official-npm.js";
import z from "@deepseek-ai/schemastery";
import QRCode from "qrcode";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { setSandboxMode } from "@deepseek-ai/dsh-sandbox-policy";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { scopeTarget } from "@deepseek-ai/dsh-scope";
import {
	ACCOUNT_FAILURE,
	codexAccountFailureCode,
	normalizeCodexUsage,
	normalizeDeepSeekBalance,
	normalizeOpenCodeUsage,
	openCodeAccountFailureCode,
	parseOpenCodeAccounts,
	sanitizeAccountLabel,
	sanitizeMaskedEmail,
} from "./account-usage.js";
import { createAccountUsageCache } from "./account-usage-cache.js";
import { createTitleCache } from "./session-title-cache.js";
import { createSessionTitleRefresher, DEFAULT_TITLE_REFRESH_BUDGET_MS, DEFAULT_TITLE_REFRESH_CONCURRENCY } from "./session-title-refresh.js";
export { normalizeCodexUsage, normalizeDeepSeekBalance, normalizeOpenCodeUsage, usageWindowLabel } from "./account-usage.js";
import { createGitReadService } from "./git-read-service.js";
// 语音输入：宿主侧语音能力只读投影（fail-closed；不下载模型/不 prepare/不转写/不写 profile）。
import { VOICE_REASONS, VoiceError, buildVoiceCapabilities, voiceErrorStatus } from "./voice-capabilities.js";
// 语音输入：/voice/* 端点业务实现 + DeepSeek 云端 provider（可选注入）。
import { VoiceCancelled, createVoiceAdapter, voiceBodyLimit } from "./voice-adapter.js";
// 语音诊断：App→宿主只读诊断摘要（系统识别失败；只写宿主日志）。
import {
	VOICE_DIAGNOSTIC_BODY_LIMIT,
	formatVoiceDiagnostic,
	validateVoiceDiagnostic,
	voiceDiagnosticRateDecision,
} from "./voice-diagnostics.js";
import { createDeepSeekSpeechProvider, registerSpeechProvider } from "./voice-cloud-provider.js";
// bundle 状态：host-local 不可用原因细分（只读 profile package.json 的 bundle 声明）。
import { resolveHostLocalUnavailableReason } from "./voice-bundle-state.js";

// 与 App 对齐提示同源的版本头上报（原 app-alignment.js 依赖已排除的更新模块，
// 这里只保留 SSE 连接元数据所需的只读解析）。
const APP_VERSION_HEADER = "x-mobile-app-version";
const readAppVersionHeader = (headers) => {
	if (!headers || typeof headers !== "object") return "";
	const raw = headers[APP_VERSION_HEADER];
	const value = Array.isArray(raw) ? raw[0] : raw;
	return typeof value === "string" ? value.trim() : "";
};
import {
	createSseConnectionMeta,
	decideConnectionAdmission,
	formatDurationMs,
	SSE_BACKPRESSURE_BYTES,
	SSE_EVICT_MIN_AGE_MS,
	SSE_HEARTBEAT_MS,
	SSE_REJECT_LOG_WINDOW_MS,
	sseConnectionStats,
} from "./sse-connections.js";
// DSH 设置只读查看器的宿主侧白名单投影（固定白名单 + 三层脱敏，fail-closed）。
import { buildHostSettingsView } from "./host-settings.js";
import { HOST_SETTINGS_WHITELIST_VERSION } from "./host-settings-whitelist.js";

/** Cordis 插件名（cordis.patch.yml 中按此 id 引用）。 */
export const name = "mobile-remote";
/** 必需服务：webServer 是路由载体；agents/sessions 惰性获取。 */
export const inject = ["webServer"];

/**
 * 会话枚举预算的默认值（毫秒，issue #27）。
 *
 * **必须小于客户端的请求超时**：App 对 `/sessions` 用的是 `getJson` 的默认超时 **15 秒**
 * （`dsh-mobile-app/lib/api.dart`）。若服务端预算更大，冷首轮落在 15–30 秒时会出现
 * 「服务端最终返回 200、客户端已经先放弃」——用户既拿不到列表、也拿不到明确失败。
 * 取 12 秒 = 15 秒 − 3 秒余量（网络往返 + ~110KB JSON 序列化）。
 *
 * 与 `Config.enumerationBudgetMs` 的 schema 默认保持一致；运行时另有兜底：宿主把**原始**
 * config 传给 `apply()`（schema 默认值不在这里生效），缺字段时必须回落到本常量，
 * 否则 `undefined - elapsed` 会得到 NaN、`setTimeout(NaN)` 立即触发 → 冷启动误判超时。
 */
export const DEFAULT_ENUMERATION_BUDGET_MS = 12_000;

/**
 * 启动预热里标题折叠的**有限生命期**（毫秒，issue #28 复核 BLOCKING 2）。
 *
 * 它**不是**响应路径的 1.5 秒预算：预热要跑完整轮折叠才有意义，但绝不能像响应路径那样在
 * 预算到点后把 run 提升为「永久后台」——一次挂住的预热会让之后健康的请求一直 join 这个坏 run、
 * 只拿到短码。到点即由 `release()` 退休该 run（若无其它等待者），健康请求随后可重新开始。
 */
export const DEFAULT_WARM_UP_TITLE_BUDGET_MS = 10_000;

/** 插件配置 schema。 */
export const Config = z.object({
	updates: z.object({
		source: z.string().default("github"),
		channel: z.string().default("stable"),
		npmPackage: z.string().default(officialNpm.plugin),
		profileDirectory: z.string().default(""),
		stopCommand: z.array(z.string()).default([]),
		restartCommand: z.array(z.string()).default([]),
		healthUrl: z.string().default(""),
	}).default({}),
	/** 移动页挂载路径：单段、以 / 开头。禁止 "/"（会劫持桌面 SPA fallback）。 */
	path: z.string().pattern(/^\/[a-zA-Z0-9_-]+$/).default("/m"),
	/** 访问口令。留空仅接受回环来源，远程访问请配置 ≥16 字符随机串。 */
	authToken: z.string().default(""),
	/** 认证 cookie 名。 */
	cookieName: z.string().default("dsh_mobile_token"),
	/**
	 * 额外可信主机（Host 校验白名单扩展）：内网穿透/中继场景显式声明。
	 * 例如 frp 中转时 App 通过 `http://<VPS地址>:3080` 访问，请求的 Host 头是 VPS 地址，
	 * 默认 Host 校验会拒绝；把 VPS 地址（IP 或域名，不带端口）加进此列表即可放行。
	 * 注意：仅在确信中继通道安全（加密隧道）+ 开启 authToken 的前提下配置。
	 */
	trustedHosts: z.array(z.string()).default([]),
	/** 登录会话有效期（毫秒），默认 30 天。 */
	sessionTtlMs: z.number().default(30 * 24 * 3600 * 1000),
	/**
	 * 会话枚举（`sessionQuery.listSessions`）自己的时间预算（毫秒，默认 12 秒）。
	 *
	 * issue #27：枚举是端点的**核心数据**，不能用标题折叠的 1.5s 预算去掐——宿主刚重启时
	 * 内核语料状态是冷的（维护者 note 793 实测全量 `persistence.stat()` 约 22 秒），枚举必然
	 * 超过 1.5s，于是冷启动首次请求直接 504，用户拿不到列表。标题折叠仍保留 ≤1.5s 预算
	 * （超预算的会话先用短码兜底、随后后台预热）。此预算只用于**兜底**：真慢到这个量级
	 * 仍显式 504，不会无限挂住唯一入口。
	 *
	 * **取值必须小于客户端超时**（App 对 `/sessions` 是 15 秒）：服务端要先于客户端给出结论，
	 * 否则会出现「服务端最终 200、客户端已放弃」。理由与余量见 `DEFAULT_ENUMERATION_BUDGET_MS`。
	 */
	enumerationBudgetMs: z.number().min(0).default(DEFAULT_ENUMERATION_BUDGET_MS),
	/**
	 * 是否在插件初始化时预热会话列表路径（默认 `true`，issue #28）。
	 *
	 * 冷路径（语料枚举 + revision 扫描 + 标题折叠）会长时间占住宿主的事件循环——实测同一窗口内
	 * 不碰语料的 `/m/api/bootstrap` 被推迟 **8.48 秒**，宿主重启后第一次 `/sessions` 要等
	 * 10–60 秒，远超 App 的 15 秒请求超时；而且预算/定时器在这种阻塞下**无法准时触发**。
	 * 预热把这份冷代价挪到用户请求之前：初始化后主动跑一遍与请求**同一条**路径（枚举 +
	 * 标题折叠，复用同一套缓存与 single-flight），用户即使恰好撞上也只是加入同一轮工作。
	 * 置 `false` 则完全不预热，行为与不开启时一致。
	 */
	warmUpOnStart: z.boolean().default(true),
	/** 启动预热里标题折叠的生命期（毫秒，默认 10 秒，issue #28）；语义见 `DEFAULT_WARM_UP_TITLE_BUDGET_MS`。 */
	warmUpTitleBudgetMs: z.number().min(0).default(DEFAULT_WARM_UP_TITLE_BUDGET_MS),
	/**
	 * `/turn-outline` 的有界等待上限（毫秒，默认 5000）。
	 *
	 * 该值来自 issue #25 的性能前置实测（单会话冷折叠最坏 1.8 s，见
	 * `reports/25-cold-fold-20261009.md`），从**请求到达**时开始计时、包含排队时间；
	 * 超时即向活连接回明确的降级结果，而真正未结束的观察仍占住执行槽直到结束。
	 * 暴露成配置只为在契约门禁里用更短的截止时间做**端点级**定时测试。
	 */
	turnOutlineTimeoutMs: z.number().default(5000),
	/** 充值入口跳转地址。 */
	rechargeUrl: z.string().default("https://platform.deepseek.com/top_up"),
	/** SSE 连接数上限。 */
	maxConnections: z.number().default(16),
	/**
	 * issue #131：SSE 配额满时，允许驱逐的「满龄候选」最小年龄（毫秒，默认 60 秒）。
	 *
	 * 旧实现满额直接 503，旧 App/被杀进程留下的半开连接会把配额永久占满；现在按
	 * **stalled 优先 → 同 clientId → 同 clientIp → 最旧** 选 1 条满龄连接再接受新连接。
	 * 60s 是硬下限（多设备/重连风暴保护），只允许调高。age 只是门槛而非判活依据。
	 */
	sseEvictMinAgeMs: z.number().min(SSE_EVICT_MIN_AGE_MS).default(SSE_EVICT_MIN_AGE_MS),
	/**
	 * 推送桥（Phase 2）：agent 完成/需要回答/失败 → 手机系统通知。
	 * 每个条目一个通道；format:
	 *   serverchan — POST url（形如 https://sctapi.ftqq.com/<SendKey>.send 或
	 *   Server酱³ 官方 https://<uid>.push.ft07.com/send/<sendkey>.send），form: title/desp
	 *   ntfy        — 配置填主题地址（形如 https://ntfy.sh/<topic>）；实际请求为
	 *                 json POST 到服务器根地址 + body 内带 topic（v3.1.4 修正，
	 *                 见 ntfyPublish：发到主题地址会被当纯文本，标题丢失）
	 *   bark        — POST url（形如 https://api.day.app/<key>），json: { title, body }
	 *   generic     — POST url，json: { kind, title, detail, sessionId, time }
	 */
	pushUrls: z
		.array(z.object({ name: z.string().default("push"), url: z.string().required(), format: z.string().default("generic") }))
		.default([]),
	/** 推送节流：同会话同类型的最小间隔（毫秒），默认 60 秒。 */
	pushCooldownMs: z.number().default(60_000),
	/**
	 * 真结束判定宽限（毫秒，v2.8.0）：agent 转为 idle 后需稳定此时长、
	 * 且无 active goal，才判定"对话真正结束"并通知——多轮大任务不再
	 * 每完成一个子轮次就推一次"任务完成"。
	 */
	doneGraceMs: z.number().default(15_000),
	/**
	 * 推送内容级别（v2.6.0）：
	 *   minimal  — 默认。只推事件类型 + 会话短码，会话标题/错误详情等核心内容
	 *              不进第三方推送通道（Server酱/ntfy/Bark 等）。
	 *   standard — 含会话标题与事件详情（旧行为）。第三方服务会看到这些内容，
	 *              仅在信任通道时开启。
	 */
	pushContent: z.string().default("minimal"),
	/**
	 * 登录失败限流（v2.6.0，仅 authToken 启用时生效）：
	 * 窗口内失败次数 ≥ maxFailures → 429，窗口过后自动恢复；认证成功重置计数。
	 */
	rateLimit: z
		.object({
			maxFailures: z.number().default(10),
			windowMs: z.number().default(60_000),
			blockMs: z.number().default(60_000),
		})
		.default({}),
	/**
	 * LAN 桥（v2.9.0）：桌面版（dsh-plugin-desktop）强制 webserver 只听回环，手机无法直连；
	 * 插件在 DSH 进程内自建第二个 HTTP 监听，把 `${path}` 前缀请求流式转发到回环 webserver。
	 * 仅暴露移动端面（不转发 /api 网关、qr-config/qr.png）；未配置 authToken 时拒绝启动。
	 * 默认关闭；启用后手机访问 `http://<电脑局域网IP>:<port>/m`（App 扫码/手动填均可）。
	 */
	lanBridge: z
		.object({
			enabled: z.boolean().default(false),
			// v2.9.0 review(M#7)：port 合法区间 1-65535（0=随机端口会与上报地址错位），host 非空
			port: z.number().min(1).max(65535).default(3080),
			host: z.string().min(1).default("0.0.0.0"),
		})
		.default({}),
	/**
	 * 审批/问询呈现策略（v3.1.3，issue #9——手机在线时桌面端不再弹审批框）：
	 *   both（默认）——桌面 GUI 与手机同时收到审批/问询待办，任一端先答即生效、另一端
	 *     自动收卡（对齐 v3.1.1 帧桥广播体验）。要求内核 0.1.2-rc.1+（桌面 v2.0.5+，
	 *     即 approval/request 瀑布 + $events 远程事件通道）；旧宿主自动降级 mobile。
	 *   mobile —— 手机在线时由手机独占应答（v3.1.2 行为），离线交桌面 GUI。外出远程用。
	 *   desktop —— 一律交给桌面 GUI（手机不弹审批/问询卡）。常驻电脑前、不远程审批用。
	 * 桌面端/手机端均无应答时保持超时 fail-close（FAQ「问询/审批弹窗类」+ docs/09 §2.1）。
	 */
	approvalMode: z
		.union([z.const("both"), z.const("mobile"), z.const("desktop")])
		.default("both"),
	/**
	 * 是否允许手机离线时仍由手机侧接管审批/问询（毫秒；**> 0 启用**，0 = 关闭并恢复
	 * v3.2.0 的"离线一律交桌面 GUI"行为）。默认 300000。
	 *
	 * 本版本起，**数值不再作为等待上限**：离线接管后不 arm 任何超时
	 * （对齐「离线条目不按时间消失」），条目保留到结算 / 另一端先答 / Context
	 * 释放 / 容量逐出。字段与范围保留只为兼容既有 cordis 配置。
	 *
	 * 为什么需要离线接管（v3.2.x 跑在 DSH 0.2.x 上的实测缺陷）：$events 通道不可用时
	 * approvalMode 降级为 mobile 语义，而手机离线时 answerer 直接 next() 把审批让给桌面；
	 * 人不在电脑前时桌面无人应答，内核 approval promise 永久悬挂——会话一直 running、
	 * 手机端既无卡片也无待办、连"停止"都因网关签名变化而 400。开启本项后离线也建条目
	 * 并写回放帧，打开 App 时卡片会被补发。
	 */
	offlineHoldMs: z.number().min(0).max(3_600_000).default(300_000),
	/**
	 * 手机离线时是否**同时**让桌面 GUI 弹卡（默认 true）。
	 * 关掉后回到"离线即由手机独占、桌面不弹"；需要在家用桌面审批时保持默认。
	 */
	offlineAlsoDesktop: z.boolean().default(true),
	/**
	 * 审批/问询推送的宽限期（毫秒，0 = 立即推送）。默认 5000。
	 *
	 * 审批/问询到达时先挂起这么久再决定要不要推送：期间条目若被结算（桌面先答、另一端
	 * 已处理、自动批准），整条通知都不再发出。否则"人就坐在电脑前秒点一下"，手机照样
	 * 会响一次 —— 纯噪音。与 zen-remote 的同名策略一致（它的默认值也是 5 秒）。
	 */
	pushApprovalGraceMs: z.number().min(0).max(60_000).default(5_000),
});

/**
 * 对话时间线能力：摘要仍是列表/实时更新的轻量表示，完整事件通过
 * /event-detail 按需读取。未知事件也保留，不能因为 App 尚未认识它就静默丢弃。
 */
const EVENT_DETAIL_MAX_BYTES = 8 * 1024 * 1024;
/** DSH 0.1.5-rc.x 核心缺陷（seeded 会话前缀校验）的精确错误串——**模块级唯一定义**：
 *  `classifyEventDetailReadError` 与 activate 内的休眠会话分类／配置恢复共用同一份；
 *  此前 activate 作用域另有一份重复字面量互相遮蔽，两处必须同步修改才不会失配。 */
const SEEDED_PREFIX_ERROR_MESSAGE = "seeded session constructor seed must equal its inherited prefix";

/** 主机绝对路径脱敏（v3.1.5 S7）：抹掉 POSIX 多段路径与 Windows 盘符路径。
 *  宿主错误 message 常带工作区/会话/设置文件路径。此前只在服务端日志与推送里用过，
 *  结果 `/files`、`/directories`、`rpcError` 等把主机绝对路径原样回给了客户端——
 *  现在日志、HTTP 错误详情、推送正文统一走这里（原文只进服务端日志）。
 *  刻意保留单段 `/foo`（如 URL 的路径段不会被整段吞掉）。 */
const REDACT_PATH_PATTERN = /(?:\/[A-Za-z0-9_.-]+){2,}|[A-Za-z]:\\[^\s"']*/g;
export function redactPathText(value) {
	return String(value ?? "").replace(REDACT_PATH_PATTERN, "<redacted>");
}

/** `/event-detail` 对外只暴露稳定错误语义；原始异常仅写服务端日志。 */
function classifyEventDetailReadError(err) {
	const chain = [];
	for (let current = err, depth = 0; current && depth < 6; current = current.cause, depth++) chain.push(current);
	const codes = new Set(chain.map((item) => item?.code).filter((code) => typeof code === "string"));
	const messages = chain.map((item) => String(item?.message ?? item ?? ""));
	// 有界等待超时：必须与"读取失败"分开（issue #25 两类原因给用户的说法不同）。
	// 宿主可能把 `AbortSignal.timeout` 的 reason 包进 SessionQueryError.cause，
	// 所以按整条 cause 链判断，而不是只看最外层。
	if (codes.has("ABORT_ERR") || chain.some((item) => item?.name === "TimeoutError" || item?.name === "AbortError")) {
		return { timeout: true };
	}
	if (codes.has("SESSION_QUERY_SESSION_NOT_FOUND") || codes.has("session-not-found")) {
		return { status: 404, code: "session-not-found", detail: "会话不存在" };
	}
	if (codes.has("SESSION_QUERY_CORRUPT_SESSION") || codes.has("session-corrupt")) {
		return { status: 500, code: "session-corrupt", detail: "会话数据损坏" };
	}
	if (messages.some((message) => message.includes(SEEDED_PREFIX_ERROR_MESSAGE))) {
		return { seeded: true };
	}
	return { status: 500, code: "event-read-failed", detail: "事件详情读取失败" };
}

const EVENT_TIMELINE_CAPABILITIES = {
	version: 1,
	live: true,
	history: true,
	detail: true,
	unknownEvents: true,
	callCorrelation: true,
};

/**
 * 普通文件下载能力：Range / HEAD / ETag（v3.2.3）。
 *
 * App 用它决定能不能"只取前 256 KiB 预览"和"大文件断点续传"；不存在该能力位时
 * 自动退回整文件 GET（旧插件行为）。
 */
const FILE_RANGE_CAPABILITIES = {
	version: 1,
	supported: true,
};

/** 读请求头单值文本（防御数组/非字符串）。 */
export function requestHeaderText(req, name) {
	const raw = req?.headers?.[name];
	const value = Array.isArray(raw) ? raw[0] : raw;
	return typeof value === "string" ? value : "";
}

/**
 * 轮次大纲能力（issue #25 二期）：插件把宿主的 `turnOutline` 投影透出为移动端契约，
 * 使刻度轨能画出「整个会话的全部轮次」，而不是只有已加载窗口。
 */
const TURN_OUTLINE_CAPABILITIES = {
	version: 1,
	supported: true,
	/** 未加载轮次可跳转（App 以短淡刻度区分）。 */
	unloaded: true,
	/** 超过体积上限时按体积截断并显式标记，绝不静默截断。 */
	truncated: true,
};
/** 宿主未挂载该投影时的能力声明：必须与"可用"区分，App 据此退回一期行为。 */
const TURN_OUTLINE_CAPABILITY_MISSING = { version: 1, supported: false };

/**
 * 轮末产出物能力位（v3.3，issue #53 / docs/03-api.md §6.20）。
 *
 * `presented` 恒为真（本插件负责投影 `deliverables/presented` 声明）；
 * `changed`/`changesDiff` 只在宿主**真的注册**了 `workspaceChanges` 服务时为真，
 * 不按宿主版本推断（ADR 0017 三态探测）。
 */
const TURN_TAIL_CAPABILITY_VERSION = 1;
/** 摘要文件列表的移动端上限（§6.21；超出的部分展示 `truncated`，`total` 仍是全量）。 */
export const TURN_TAIL_MAX_FILES = 200;
/** 统一 diff 文本体积上限（§6.22）：超出按行边界截断并置 `truncated`。 */
export const TURN_TAIL_DIFF_MAX_BYTES = 512 * 1024;

/**
 * M3（issue #54 Batch 1 / issue #66 Batch 2-A）：本插件实际投影的工具集合与能力位。
 *
 * App 以 `capabilities.toolCards.tools` 决定哪些工具用专用卡；未列入的工具（未知/自定义）
 * 一律回退现有通用卡。声明按**本插件实现**给出，不按宿主版本推断（ADR 0017）。
 * issue #66：追加 todo_write / ask_user_question / skill 三个非文件工具（只增集合、version 不变）。
 */
export const TOOL_CARD_TOOLS = Object.freeze([
	"bash",
	"pwsh",
	"read",
	"write",
	"edit",
	"grep",
	"glob",
	"web_fetch",
	"web_search",
	"read_image",
	"todo_write",
	"ask_user_question",
	"skill",
]);
/** 工具卡结构化投影版本（只增不改）。 */
export const TOOL_CARDS_CAPABILITY_VERSION = 1;
/** PTC 子调用树的工具卡能力版本（issue #68，只增不改）。 */
export const TOOL_CARDS_PTC_VERSION = 1;
/** PTC 子调用投影上限（issue #68 契约 §1.6）：同一 root 最多 50 个子调用。 */
const PTC_MAX_SUBCALLS = 50;
/** 单个子调用 summary 的 JSON 体积预算（issue #68 契约 §1.4，超出整份降级）。 */
const PTC_MAX_SUMMARY_BYTES = 2048;
/** PTC 事件 id 长度上限（rootCallId/parentCallId/callId）；超长一律视为非法。 */
const PTC_MAX_ID_LENGTH = 300;
/** write/edit 摘要内联 diff 的体积上限（§issue #54 note 1761）：超出缺省并标 diffTruncated。 */
export const TOOL_CARD_DIFF_MAX_BYTES = 8 * 1024;
/**
 * issue #67：工具卡路径可预览的 cwd 相对路径上限（§6.24）。
 * 超长**整段缺省**，绝不截断——截断后的路径会指向另一个文件。
 */
export const TOOL_CARD_PREVIEW_PATH_MAX = 300;
/** 工具名 → 卡片 kind（未列入即通用卡）。 */
const TOOL_CARD_KIND = Object.freeze({
	bash: "command",
	pwsh: "command",
	read: "file",
	write: "file",
	edit: "file",
	grep: "search",
	glob: "search",
	web_fetch: "web",
	web_search: "web",
	read_image: "image",
	todo_write: "todo",
	ask_user_question: "question",
	skill: "skill",
});

/**
 * issue #66（M3 Batch 2-A）非文件工具投影上限（团队契约 /tmp/issue66-contract.md §1.2–§1.3）。
 * 全部只影响摘要体积，超限按契约截断/丢弃，绝不抛错。
 */
const TOOL_CARD_MAX_TODO_ITEMS = 50;
const TOOL_CARD_MAX_TODO_CONTENT = 200;
const TOOL_CARD_MAX_QUESTIONS = 10;
const TOOL_CARD_MAX_QUESTION_ID = 120;
const TOOL_CARD_MAX_QUESTION_TEXT = 300;
const TOOL_CARD_MAX_QUESTION_HEADER = 80;
const TOOL_CARD_MAX_QUESTION_OPTIONS = 20;
const TOOL_CARD_MAX_OPTION_LABEL = 120;
const TOOL_CARD_MAX_OPTION_DESCRIPTION = 200;
const TOOL_CARD_MAX_SKILL_NAME = 120;
const TOOL_CARD_MAX_ANSWER_ITEMS = 10;
const TOOL_CARD_MAX_ANSWER_VALUES = 20;
const TOOL_CARD_MAX_ANSWER_TEXT = 200;
/** todo 状态的宿主枚举（与 `todo/write` 事件投影同口径）。 */
const TOOL_CARD_TODO_STATUSES = Object.freeze(["pending", "in_progress", "completed"]);

/**
 * 冷折叠有界等待上限（issue #25 性能前置实测，2026-10-09）：单会话最坏实测 1.8 s
 * （证据见 reports/25-cold-fold-20261009.md），并发时单会话仍 ≤1.8 s；5 s ≈3× 余量。
 * 代价几乎全在「全量读日志」，折叠只占 0.4%–1.3%，所以限的是读而不是折。
 */
const TURN_OUTLINE_TIMEOUT_MS = 5000;
/**
 * 大纲整值下发的体积上限（同一实测）：全网最大 77 KB / 288 轮、p99 29.5 KB、p50 220 B；
 * 256 KB ≈3× 余量，正常会话永不触发。按**体积**而不是轮数截断——12 轮的会话也可能只有 3 KB。
 */
const TURN_OUTLINE_MAX_BYTES = 256 * 1024;

/**
 * 有界执行槽的队列上限（issue #25 评审 P1）：冷折叠并发 1，但**队列必须有界**——
 * 否则多会话/重试会把 Promise 无限追加下去，等待时间任意增长。
 * 队列满时立刻返回明确降级（`turn-outline-busy`），而不是继续排队。
 */
const TURN_OUTLINE_QUEUE_MAX = 8;

/**
 * 轮次大纲冷折叠的有界执行槽（并发 1 + 队列上限 + 任务级取消）。
 *
 * - `run(task, { signal })`：并发 1 串行执行；队列满立刻拒绝（`TURN_OUTLINE_BUSY`）；
 * - 任务**执行前**检查 `signal`：排队期间就已超时（或客户端已断开）的任务出队即被
 *   拒绝，不占用执行槽——截止时间因此覆盖排队时间，而不只是执行时间；
 * - 真正开始执行的观察不会被强行打断（同步折叠不可中断），它会继续占住执行槽直到
 *   结束，调用方负责在拿到迟到 lease 时 dispose，避免并发突破或 pin 泄漏。
 * @param {{maxQueue?: number}} [options]
 */
export function createTurnOutlineQueue({ maxQueue = TURN_OUTLINE_QUEUE_MAX } = {}) {
	const waiting = [];
	let running = false;
	const pump = () => {
		if (running) return;
		const entry = waiting.shift();
		if (entry === undefined) return;
		running = true;
		Promise.resolve()
			.then(() => {
				entry.signal?.throwIfAborted();
				return entry.task();
			})
			.then(entry.resolve, entry.reject)
			.finally(() => {
				running = false;
				pump();
			});
	};
	return {
		run(task, options = {}) {
			return new Promise((resolve, reject) => {
				// 预取消 signal：在容量判断**之前**就拒。否则它会白占一个队列条目
				// （甚至把后面的活请求挤成 busy），直到执行槽空出才被丢掉。
				if (options.signal?.aborted) {
					reject(options.signal.reason ?? Object.assign(new Error("aborted before queueing"), { name: "AbortError" }));
					return;
				}
				if (waiting.length >= maxQueue) {
					reject(Object.assign(new Error("turn outline queue is full"), { code: "TURN_OUTLINE_BUSY" }));
					return;
				}
				const entry = { task, resolve, reject, signal: options.signal };
				// 排队期间截止时间到达（或客户端断开）→ **立即**出队并拒绝，
				// 不等执行槽空出：否则 App 已经超时放弃，服务端还在替它排队。
				const onAbort = () => {
					const index = waiting.indexOf(entry);
					if (index < 0) return;
					waiting.splice(index, 1);
					reject(entry.signal?.reason ?? Object.assign(new Error("aborted while queued"), { name: "AbortError" }));
				};
				entry.signal?.addEventListener?.("abort", onAbort, { once: true });
				waiting.push(entry);
				pump();
			});
		},
		get pending() {
			return waiting.length;
		},
		get busy() {
			return running;
		},
	};
}

/**
 * 有界等待：把"响应"与"真正的工作"分开（issue #25 第二轮评审 P1）。
 *
 * - 截止时间/取消到达 → 立刻返回 `{ status: "timedOut" }`，**不取消**底层 `work`：
 *   它（以及它占的执行槽）会继续到真正结束，所以并发 1 不会被 Promise.race 打破；
 * - 底层的迟到结果不再回写成功：它交给 `onLate(value)`（调用方用来 dispose 迟到 lease）；
 * - 截止时间从调用方传入的 signal 或 `deadlineMs` 起算，两者取先到者。
 * @template T
 * @param {Promise<T>} work 真正的工作。
 * @param {{deadlineMs: number, signal?: AbortSignal, onLate?: (value: T) => void}} options
 * @returns {Promise<{status: "settled", value: T} | {status: "failed", error: unknown} | {status: "timedOut"}>}
 */
export function raceWithDeadline(work, { deadlineMs, signal, onLate }) {
	let late = false;
	/** @type {ReturnType<typeof setTimeout> | null} */
	let timer = null;
	/** 截止时间到达时置位并结束竞速（在下面的 executor 内赋值）。 */
	let fire = null;
	/** 具名 abort handler：竞速结束后必须能移除（第三轮评审 P3）。 */
	const onAbort = () => {
		fire?.();
	};
	const settled = Promise.resolve(work).then(
		(value) => {
			if (late) {
				try {
					onLate?.(value);
				} catch {
					/* 迟到处理失败不影响响应 */
				}
				return null;
			}
			return { status: "settled", value };
		},
		(error) => (late ? null : { status: "failed", error }),
	);
	const deadline = new Promise((resolve) => {
		// `late` 必须在**同步**路径上置位：否则"截止刚触发、work 恰好同刻 settle"
		// 的窗口里会把迟到结果当成正常结果回写。
		fire = () => {
			if (late) return;
			late = true;
			resolve({ status: "timedOut" });
		};
		timer = setTimeout(fire, deadlineMs);
		if (signal?.aborted) {
			fire();
			return;
		}
		signal?.addEventListener?.("abort", onAbort, { once: true });
	});
	// 竞速结束后**必须清理**定时器与监听器（第三轮评审 P3）：短命调用/测试进程不该
	// 为了一个已经不需要的截止时间继续等下去，signal 上也不该留下无用 listener。
	// 注意：清理的是"响应侧"的资源，底层 work 的迟到处理仍然保留（见 onLate）。
	return Promise.race([settled, deadline]).finally(() => {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
		try {
			signal?.removeEventListener?.("abort", onAbort);
		} catch {
			/* 移除失败不影响结果 */
		}
	});
}

/**
 * 轮次大纲能力探测：**只有真的能拿到大纲才算支持**——
 * 投影服务存在但 `turnOutline` 单元未注册（宿主裁剪/降级）不算，观察接口缺失也不算。
 * `/bootstrap`、SSE hello 与端点必须使用同一判据，否则会出现"声明支持、端点却说能力缺失"
 * 的矛盾（issue #25 评审 P2）。注意这里判的是**全局单元是否注册**，
 * 与"某个会话的陈旧缓存行缺这个键"无关，后者不得被判成能力缺失。
 * @param {any} ctx 插件上下文。
 * @returns {typeof TURN_OUTLINE_CAPABILITIES | typeof TURN_OUTLINE_CAPABILITY_MISSING}
 */
export function turnOutlineCapabilityOf(ctx) {
	const query = ctx.get("sessionQuery");
	const registered = sessionProjectionRegistered(ctx, "turnOutline");
	const observable = typeof query?.observeSession === "function";
	return registered && observable ? TURN_OUTLINE_CAPABILITIES : TURN_OUTLINE_CAPABILITY_MISSING;
}

/**
 * 会话投影单元是否已注册（DSH 0.3.0 兼容）。
 *
 * DSH 0.2.x 在 `sessionProjections` 服务上公开 `registrations` Map（key → 注册项）；
 * 0.3.0（rc.1 实测）把它收成私有 `viewCells` Map，`registrations` 不再存在，也没有新的
 * 公开查询面。能力探测按**形状**取值，不做宿主版本门禁（ADR 0017）：
 *   1. 先试旧形状 `registrations.has(key)`；
 *   2. 再试新形状 `viewCells.get(key)`。0.3.0 的条目形状是 `{ def, cells, refs }`：
 *      `refs` 是注册引用计数，注册时为 1，共享递增，释放递减到 0 后条目仍留在 Map 里。
 *      因此只认数值安全正整数 `Number.isSafeInteger(refs) && refs > 0`；`{}`、NaN、
 *      字符串、布尔、0/负数、条目本身为假值一律不算注册（形状漂移时宁可不声明能力）；
 *   3. 两者都不可用或读取抛错 → `false`（保持降级，绝不让端点 500）。
 * 0.2 形状在第一步就命中，语义与旧的 `registrations.has` 等价。
 * @param {any} ctx 插件上下文。
 * @param {string} key 投影键（`turnOutline` / `agentTeam`）。
 * @returns {boolean}
 */
export function sessionProjectionRegistered(ctx, key) {
	let registry;
	try {
		registry = ctx.get("sessionProjections");
	} catch {
		return false;
	}
	try {
		if (registry?.registrations?.has?.(key) === true) return true;
	} catch {
		// 旧形状读取异常：继续尝试新形状
	}
	try {
		const cell = registry?.viewCells?.get?.(key);
		if (cell === undefined || cell === null) return false;
		const refs = cell.refs;
		return Number.isSafeInteger(refs) && refs > 0;
	} catch {
		return false;
	}
}

/**
 * 轮末产出物能力探测（issue #53）：bootstrap、SSE hello 与三个端点必须使用同一判据。
 * 宿主没有 `workspaceChanges` 时仍声明 `presented: true`（交付文件来自会话日志），
 * 但 `changed`/`changesDiff` 为假，App 据此不渲染改动卡。
 * @param {any} ctx 插件上下文。
 * @returns {{version: number, presented: boolean, changed: boolean, changesDiff: boolean}}
 */
export function turnTailCapabilityOf(ctx) {
	const service = ctx.get("workspaceChanges");
	let readable = false;
	let diffable = false;
	try {
		readable = typeof service?.summary === "function";
		diffable = typeof service?.diff === "function";
	} catch {
		readable = false;
		diffable = false;
	}
	return {
		version: TURN_TAIL_CAPABILITY_VERSION,
		presented: true,
		changed: readable,
		changesDiff: readable && diffable,
	};
}

/**
 * 工具卡能力位（issue #54）：始终声明本插件实际投影的工具集合。
 * bootstrap 与 SSE hello 同判据、同形状；旧插件不下发 → App 全部回退通用卡。
 * issue #68：追加 `ptc: { version: 1 }`（子调用树）；键序保持 version→tools→ptc，
 * 既有 `"toolCards":{"version":1,"tools":` 文本断言不受影响。
 * @returns {{version: number, tools: string[], ptc: {version: number}}}
 */
export function toolCardsCapabilityOf() {
	return {
		version: TOOL_CARDS_CAPABILITY_VERSION,
		tools: [...TOOL_CARD_TOOLS],
		ptc: { version: TOOL_CARDS_PTC_VERSION },
	};
}

/**
 * 语音能力投影（bootstrap 与 SSE hello 同判据、同形状）。
 *
 * 只读 `ctx.speechToText.snapshot()`，不 prepare/不下载/不转写/不写 profile；
 * 宿主导出的 speechController 配置作为录音上限。缺服务或投影失败即 fail-closed
 * （supported:false），App 据此隐藏/禁用宿主方式，系统方式由手机侧独立判定。
 * 危险动作一律不做：不上传音频、不读凭据、不发消息。
 * @param {any} ctx 插件上下文。
 * @returns {object} 安全语音能力投影。
 */
export function speechCapabilityOf(ctx) {
	let controller;
	try {
		controller = ctx.get("speechController");
	} catch {
		controller = undefined;
	}
	const limits = controller && typeof controller.catalog === "function"
		? (() => { try { return controller.catalog(); } catch { return undefined; } })()
		: undefined;
	return buildVoiceCapabilities({
		getService: () => {
			try { return ctx.get("speechToText"); } catch { return undefined; }
		},
		limits,
	});
}

/**
 * 智能体团队（Team）模式能力位（v3.4，对齐 PC 端模型菜单）。
 *
 * 宿主 0.2.1-rc.2+ 的 `@deepseek-ai/dsh-agent-team` 提供
 * `ctx.agentTeams.setEnabled(agent, enabled)`，并把选择发布为根会话的 `agentTeam` 投影
 * （`{enabled, tasks, failure?}`）。**读写两侧都必须在**才声明支持：只有服务没有投影时
 * 读不到当前选择，只有投影没有服务时开关点了没反应——两种都该让 App 隐藏开关，
 * 而不是渲染一个假开关（ADR 0017：按能力探测，不按宿主版本推断）。
 * @param {any} ctx 插件上下文。
 * @returns {{supported: boolean, readable: boolean, writable: boolean}}
 */
export function teamModeCapabilityOf(ctx) {
	let readable = false;
	let writable = false;
	try {
		// DSH 0.3.0 不再公开 registrations（改私有 viewCells），统一走形状探测。
		readable = sessionProjectionRegistered(ctx, "agentTeam");
	} catch {
		readable = false;
	}
	try {
		writable = typeof ctx.get("agentTeams")?.setEnabled === "function";
	} catch {
		writable = false;
	}
	return { supported: readable && writable, readable, writable };
}

/**
 * 把宿主的 `agentTeam` 投影归一成移动端契约。
 * 投影缺失（旧宿主、子代理会话、会话未挂载且不可折叠）返回 null——调用方据此隐藏开关，
 * 不用 `false` 冒充"已关闭"。
 * @param {any} projection 宿主投影值。
 * @returns {{enabled: boolean, tasks: number, failure?: string}|null}
 */
export function teamModeViewOf(projection) {
	if (!projection || typeof projection !== "object") return null;
	const view = {
		enabled: projection.enabled === true,
		tasks: Array.isArray(projection.tasks) ? projection.tasks.length : 0,
	};
	if (typeof projection.failure === "string" && projection.failure !== "") view.failure = projection.failure;
	return view;
}

/**
 * 从会话原始事件折叠团队模式（休眠会话没有 `agentTeam` 投影可读）。
 *
 * 判据与内核一致（`docs/persistence-changes/2026-10-19-session-team-mode`）：
 * 显式 `team/mode` 优先；没有显式选择时，**有未删除的历史任务**视为开启，否则关闭。
 * `team/task` 每次变更都写完整快照，所以按 task id 取最新一条再数，不能按事件条数数。
 * @param {any[]} events 会话原始事件（`team/mode`、`team/task`）。
 * @returns {{enabled: boolean, explicit: boolean, tasks: number}}
 */
export function foldTeamModeFromEvents(events) {
	let explicit = null;
	const latestStatus = new Map();
	for (const event of events ?? []) {
		if (event?.type === "team/mode") {
			if (typeof event.data?.enabled === "boolean") explicit = event.data.enabled;
			continue;
		}
		if (event?.type === "team/task") {
			const task = event.data?.task;
			if (task && typeof task.id === "string" && typeof task.status === "string") {
				latestStatus.set(task.id, task.status);
			}
		}
	}
	let tasks = 0;
	for (const status of latestStatus.values()) {
		if (status !== "deleted") tasks++;
	}
	return { enabled: explicit ?? tasks > 0, explicit: explicit !== null, tasks };
}

/**
 * 新端点专用的失败分类：在通用分类之上，**先**识别整条 cause 链里的 seeded 前缀缺陷。
 * 真实宿主的 `observeSession` 会把这个已知兼容缺陷包进
 * `SessionQueryError(code=SESSION_QUERY_CORRUPT_SESSION, cause=seeded Error)`，
 * 若按通用分类先判 corrupt，稳定降级契约就到不了（issue #25 评审 WARNING）。
 * 刻意不改动 `classifyEventDetailReadError` 本身，避免顺带改变 `/event-detail` 的既有约定。
 * @param {unknown} err
 */
export function classifyTurnOutlineReadError(err) {
	const classified = classifyEventDetailReadError(err);
	if (classified.timeout === true || classified.seeded === true) return classified;
	for (let current = err, depth = 0; current && depth < 6; current = current.cause, depth++) {
		const message = String(current?.message ?? "");
		if (message.includes(SEEDED_PREFIX_ERROR_MESSAGE)) return { seeded: true };
	}
	return classified;
}

/**
 * 按体积从**最新**往回截断轮次大纲，返回下发用的轮次数组与显式截断标记。
 * 至少保留 1 轮（单轮即超限也不能下发空数组——那会被 App 读成"没有轮次"）。
 * @param {unknown} turns 宿主投影值（轮次数组）。
 * @param {number} maxBytes 体积上限。
 * @returns {{turns: unknown[], truncated: boolean, dropped: number}}
 */
export function clampTurnOutline(turns, maxBytes = TURN_OUTLINE_MAX_BYTES) {
	const rows = Array.isArray(turns) ? turns : [];
	let total = 2; // "[]"
	let keep = 0;
	for (let index = rows.length - 1; index >= 0; index--) {
		let size;
		try {
			size = Buffer.byteLength(JSON.stringify(rows[index]) ?? "", "utf8") + 1;
		} catch {
			size = Number.POSITIVE_INFINITY;
		}
		if (keep > 0 && total + size > maxBytes) break;
		total += size;
		keep += 1;
	}
	const sliced = keep >= rows.length ? rows : rows.slice(rows.length - keep);
	return { turns: sliced, truncated: keep < rows.length, dropped: rows.length - keep };
}

/**
 * 把一个宿主投影快照映射为 `/turn-outline` 的稳定状态。三态用**显式状态字段**表达，
 * 空数组不得用来表示"没有轮次"（ADR 0017「按能力探测、显式报告」的同款应用）。
 * @param {unknown} snapshot 宿主观察面返回的 `{ asOfSeq, values }`。
 * @returns {{state: "capability-missing"|"empty"|"available", asOfSeq: number|null, turns: unknown[], truncated: boolean, dropped: number}}
 */
export function turnOutlineStateOf(snapshot) {
	const values = snapshot?.values;
	const present = typeof values === "object" && values !== null && Object.prototype.hasOwnProperty.call(values, "turnOutline");
	if (!present) {
		// 投影单元未注册（宿主没挂这份投影）：能力缺失，不是"这个会话没有轮次"。
		return { state: "capability-missing", asOfSeq: null, turns: [], truncated: false, dropped: 0 };
	}
	const raw = Array.isArray(values.turnOutline) ? values.turnOutline : [];
	const clamped = clampTurnOutline(raw);
	return {
		state: raw.length === 0 ? "empty" : "available",
		asOfSeq: Number.isSafeInteger(snapshot?.asOfSeq) ? snapshot.asOfSeq : null,
		...clamped,
	};
}

// 这些是明确的运行时/重建/快照日志，不是移动端 Conversation timeline 节点，
// 历史、实时与 /event-detail 三处都不得返回（事件保真契约）：
// - assistant/chunk：实时草稿 delta；
// - assistant/attempt：重试/中断时落盘的一次尝试的原始 stream 记录（重建元数据）；
// - request/header：含 system prompt/tool schema 的请求快照，不能进入 App 原始详情；
// - request/context、session/end-seed、step 边界：重建/生命周期元数据；
// - compaction/end：不落时间线卡片，但作为实时控制帧通知 App 重载快照；
// - compaction/start、compaction/summary、compaction/prune：压缩生命周期与摘要正文——
//   summary 就是替换 shadowed 区间后的上下文快照（还带 rawOutput），永不呈现；
// - agent/inbox/spliced：队列投影，单独经 mobile/queue 回放；
// - system/message：DSH surface 的系统提示词，产品约定即使 debug 也隐藏。
// - `llm-request` 结尾的 LLM 请求快照（session/title-llm-request、
//   web/deepseek-search-llm-request …）：完整的 LLM 请求——system prompt、messages 正文、
//   route/endpoint 全在 data 里。它们**不是**内核的"内部记录"，而是 provider 落盘的 required
//   事件，所以逐个枚举的黑名单漏过一次：PR #24 复核实测这两类事件曾随 /history 声明 detail
//   指针、再被 /event-detail 原样 200 返回（含 systemPrompt 与主机路径）。此处改按命名约定
//   拦截（LLM_REQUEST_TYPE_PATTERN），未来任何 provider 记录请求快照都不会因为漏登记而泄露。
// 其余未知 required 事件保留，避免新版本的用户可见事件被旧白名单静默吞掉。
const REPLAY_IGNORED_TYPES = new Set([
	"assistant/chunk",
	"assistant/live-chunk",
	"assistant/attempt",
	"agent/inbox/spliced",
	"request/header",
	"request/context",
	"session/end-seed",
	"step/start",
	"step/end",
	"system/message",
	"compaction/start",
	"compaction/summary",
	"compaction/prune",
	"compaction/end",
	// issue #53（ADR 0027 §4）：`workspace/changes` 只携带轮号，对移动时间线没有呈现价值；
	// 移出移动时间线投影（历史、实时、/event-detail 三处同规则），会话日志仍是宿主事实。
	// 这不是丢未知事件（对照 ADR 0006）：已知且不具呈现价值的事件不进移动时间线。
	"workspace/changes",
]);
/** 请求快照的命名约定：类型以 `llm-request` 结尾，前一段分隔符为 `/` 或 `-`
 *  （内核现实形态：`session/title-llm-request`、`web/deepseek-search-llm-request`；
 *  未来也可能是 `<scope>/llm-request`）。data 是发往模型的完整请求
 *  （system prompt + messages + route），永不呈现。规则只在 isTimelineRecord 一处生效，
 *  历史、实时与 /event-detail 三处同时收口（不逐个登记类型名，避免新增 provider 时漏登记）。 */
const LLM_REQUEST_TYPE_PATTERN = /(?:^|[/-])llm-request$/;
export const isTimelineRecord = (event) => Boolean(
	event
	&& typeof event.type === "string"
	&& !REPLAY_IGNORED_TYPES.has(event.type)
	&& !LLM_REQUEST_TYPE_PATTERN.test(event.type)
);
// 实时草稿必须保留 token delta；它不进入 durable history，但同一 session/event
// envelope 仍让 App 以 seq 去重。其它内部记录不要只在 live 出现，否则重连后会消失。
const LIVE_ONLY_TYPES = new Set(["assistant/chunk", "assistant/live-chunk"]);
// Projection-only controls are not timeline cards, but must reach an active App so
// it can discard stale projections and reload the durable snapshot after compaction.
const LIVE_CONTROL_TYPES = new Set(["compaction/end"]);
export const isLiveTimelineRecord = (event) => Boolean(
	event && typeof event.type === "string" && (isTimelineRecord(event) || LIVE_ONLY_TYPES.has(event.type) || LIVE_CONTROL_TYPES.has(event.type))
);

/**
 * `/event-detail` 的**类型 allow-list（fail-closed）**：只有列在这里的类型才允许经详情端点
 * 取回原始事件；其余（内核新增类型、插件自定义类型、未命名/未知类型）一律 404
 * `event-not-found`，不再把原始 data 交出去。
 *
 * 清单依据（不是随手挑的）：这正是 `summarizeEventCore` **逐个类型显式审过载荷**并下发给
 * App 的类型——其余类型走 default 分支只下发 `{seq,type}`（无 data），App 从来不消费它们的
 * data，因此详情端点也不该借「调试查看原始事件」入口把 system prompt / messages / 请求快照 /
 * 生命周期内部记录原样交出去。`assistant/chunk` / `assistant/live-chunk` 虽被 App 消费，但它们是
 * 实时草稿（isTimelineRecord=false、不落 durable history），没有可取的详情，故不在清单内。
 * 收紧详情面**不影响** `/history`：未知可见事件依旧保留（事件保真契约）。
 */
const DETAIL_VISIBLE_TYPES = new Set([
	"user/message",
	"assistant/message",
	"tool/call",
	"tool/result",
	"todo/write",
	"turn/start",
	"turn/end",
]);
/** 纯函数导出：供契约自检（tools/timeline-contract-check.mjs）直接断言 allow-list 边界。 */
export const isDetailVisibleType = (type) => typeof type === "string" && DETAIL_VISIBLE_TYPES.has(type);

/**
 * 「最新消息时间」（`lastMessageAt`，ADR 0013）只承认**用户/助手可见对话消息**。
 * 这是唯一判定点：实时事件流与会话日志回填共用同一集合，避免两处规则漂移。
 * 工具活动、生命周期、协议元数据、系统注入都不算——它们不代表"最近有对话"。
 */
export const MESSAGE_EVENT_TYPES = new Set(["user/message", "assistant/message"]);
/** 纯函数导出：供路由测试与契约自检直接断言。 */
export const isMessageEventType = (type) => typeof type === "string" && MESSAGE_EVENT_TYPES.has(type);

/**
 * 该事件是否**更新 `lastMessageAt`** ——即"这是一条用户能看到的对话消息"。
 *
 * 只按事件类型判定是不够的（issue #14 复核发现）：
 *  - `user/message` 也承载系统注入（`source.kind` 为 `plugin` / `tool` / `model` 等，
 *    摘要层同样透出 `sourceKind`），App 在普通模式下**不渲染**这些注入；
 *  - `assistant/message` 含**正文为空**的工具阶段中间产物，App 显式跳过不渲染。
 *
 * 若把它们计入，一次插件上下文注入或一次纯工具调用就会把会话顶到列表最前——
 * 但那并不是「最近有对话」，与 ADR/CONTEXT 的「可见对话消息」定义相悖。
 * 实时流（onSessionEvent）与日志回填（latestMessageTimeOf）共用本谓词，保证口径一致。
 */
export const isVisibleConversationMessage = (event) => {
	const type = event?.type;
	if (!isMessageEventType(type)) return false;
	if (type === "assistant/message") {
		// 与 App 渲染口径一致：正文为空的多步中间产物不构成可见消息。
		// 图片不作为可见性依据——App 对空正文的 assistant 消息整条跳过（含其图片）。
		const message = event?.data?.message;
		if (!message || typeof message !== "object") return false;
		return blocksToText(message.content).trim() !== "";
	}
	// user/message：只认真人发言（source.kind === "user" 或无 source 的旧内核）
	const kind = event?.data?.source?.kind;
	return kind === undefined || kind === null || kind === "user";
};

/** issue #109：事件列表里是否至少有一条可见对话消息（判空口径之一，不看 time）。 */
export const hasVisibleConversationMessage = (events) =>
	Array.isArray(events) && events.some((event) => isVisibleConversationMessage(event));

/**
 * issue #109：会话是否为“空对话”（零可见消息且无工具调用/结果）。
 * tool/call、tool/result 是有价值的会话活动，不能被当成空会话删除；
 * 空 assistant、系统注入、纯配置/生命周期事件不算活动。
 */
export const isEmptyConversationSessionEvents = (events) => {
	if (!Array.isArray(events) || events.length === 0) return true;
	if (hasVisibleConversationMessage(events)) return false;
	return !events.some((event) => event?.type === "tool/call" || event?.type === "tool/result");
};

/**
 * 会话列表排序键（ADR 0013）：`lastMessageAt` → `lastActivity` → `createdAt`。
 * 后两级只为旧内核/旧插件降级保留，新版正常路径恒有 `lastMessageAt`。
 */
export const sessionListSortKey = (row) => {
	if (typeof row?.lastMessageAt === "number") return row.lastMessageAt;
	if (typeof row?.lastActivity === "number") return row.lastActivity;
	return typeof row?.createdAt === "number" ? row.createdAt : 0;
};
/** 会话列表排序：时间倒序；**等值时以 id 为次级键**，保证顺序稳定不抖动（US29）。 */
export const compareSessionsForList = (a, b) => {
	const diff = sessionListSortKey(b) - sessionListSortKey(a);
	if (diff !== 0) return diff;
	return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
};
/** 取会话日志里最新一条**可见对话消息**的时间（回填用）；无消息返回 null。 */
export const latestMessageTimeOf = (events) => {
	let latest = null;
	for (const event of events ?? []) {
		if (!isVisibleConversationMessage(event)) continue;
		const time = typeof event.time === "number" && Number.isFinite(event.time) ? event.time : null;
		if (time === null) continue;
		if (latest === null || time > latest) latest = time;
	}
	return latest;
};

/**
 * issue #124/#133：agent → 会话 id 的唯一归一（与 apply 内 `agentSessionId` 同源）。
 *
 * 生产 `agents.list()` 原生对象是 `{ id: "session:<sid>" | 其他, session: { id } }`，
 * **没有**直接的 `agent.sessionId` 字段；任何聚合/SSE 替换都必须经此函数。
 */
export const agentSessionIdOf = (agent) =>
	agent?.session?.id ?? String(agent?.id ?? "").replace(/^session:/, "");

/**
 * issue #124/#133：从会话行/会话头构建「子代理 → 父会话」映射。
 *
 * 只认 `origin === "subagent"`：用户主动 fork 的会话只有 `parentSession` 而没有
 * `origin`，不得当子代理聚合（ADR 0013）。
 */
export const buildSubagentParentById = (rows) => {
	const parentById = new Map();
	for (const row of rows ?? []) {
		if (row?.origin !== "subagent") continue;
		const id = typeof row?.id === "string" ? row.id : "";
		const parent = typeof row?.parentSession === "string" ? row.parentSession : "";
		if (id === "" || parent === "") continue;
		parentById.set(id, parent);
	}
	return parentById;
};

/** 从子代理会话沿 parentById 向上找主会话根；链断/成环 → null（不猜）。 */
export const resolveSubagentRoot = (sessionId, parentById, knownSessionIds = null) => {
	if (typeof sessionId !== "string" || sessionId === "" || !parentById?.has?.(sessionId)) return null;
	const visited = new Set([sessionId]);
	let current = sessionId;
	while (parentById.has(current)) {
		const parent = parentById.get(current);
		if (typeof parent !== "string" || parent === "" || visited.has(parent)) return null;
		visited.add(parent);
		current = parent;
	}
	// 链断了（根会话不在本次已知会话集合里）同样视为解析失败，不猜。
	if (knownSessionIds && !knownSessionIds.has(current)) return null;
	return current;
};

/**
 * 递归统计**每个会话**下 running 的子代理 descendant 数（不含自身）。
 *
 * 例如 root → child → grandchild（running）：root 计 1、child 计 1、grandchild 计 0。
 * 单一来源：`agents.list()` 的 status（AgentStatus 只有 running/idle；activity 不算）。
 * 只认 origin=subagent 链（parentById 已过滤 fork）；链上未知会话/成环即停止，不猜。
 */
export const computeSubagentRunningCounts = (agentsList, parentById, knownSessionIds = null) => {
	const counts = new Map();
	for (const agent of agentsList ?? []) {
		if (agent?.status !== "running") continue;
		const sid = agentSessionIdOf(agent);
		if (sid === "" || !parentById?.has?.(sid)) continue; // 非子代理（含根自身）不计
		const visited = new Set([sid]);
		let current = sid;
		while (parentById.has(current)) {
			const parent = parentById.get(current);
			if (typeof parent !== "string" || parent === "" || visited.has(parent)) break;
			if (knownSessionIds && !knownSessionIds.has(parent)) break; // 根/链断：不猜
			visited.add(parent);
			counts.set(parent, (counts.get(parent) ?? 0) + 1);
			current = parent;
		}
	}
	return counts;
};

/**
 * 构造一条 `agent/status` SSE 帧（issue #124/#133）。
 *
 * - `rootSessionId`：该 agent 所属主会话根（子代理沿 parentSession 上溯；根 agent 即自身）；
 * - `subagentsRunning`：该根下递归 running 子代理数（**0 也发**）；
 * - 子代理 root 解析失败时**省略**两字段（不猜），客户端回落本地树聚合。
 */
export const subagentStatusPayload = ({
	sessionId,
	agentId,
	status,
	agentsList,
	parentById,
	rootHint,
	knownSessionIds = null,
}) => {
	const sid = typeof sessionId === "string" ? sessionId : "";
	const child = parentById?.has?.(sid) === true;
	const payload = {
		type: "agent/status",
		sessionId,
		agentId,
		status,
		child,
	};
	let root = null;
	if (child) root = resolveSubagentRoot(sid, parentById, knownSessionIds) ?? (typeof rootHint === "string" && rootHint !== "" ? rootHint : null);
	else if (sid !== "") root = typeof rootHint === "string" && rootHint !== "" ? rootHint : sid;
	if (root === null) return payload; // root 解析失败：不猜
	// 当前 frames 的 status 覆盖 agents.list() 的同会话项，保证计数含本次启停。
	const live = [];
	let found = false;
	for (const agent of agentsList ?? []) {
		if (agentSessionIdOf(agent) === sid) {
			live.push({ ...agent, status });
			found = true;
		} else {
			live.push(agent);
		}
	}
	if (!found && sid !== "") live.push({ session: { id: sid }, status });
	const counts = computeSubagentRunningCounts(live, parentById, knownSessionIds);
	return { ...payload, rootSessionId: root, subagentsRunning: counts.get(root) ?? 0 };
};

/**
 * issue #109：默认列表要排除「零可见消息」会话，但 `lastMessageAt` 对休眠会话是
 * 异步回填的。过滤前对未知会话做一次**有界**消息时间解析（与后台回填共用读取/缓存），
 * 超预算的未知项保留（宁可多显示，不能误删有消息的会话）。
 */
const EMPTY_FILTER_BACKFILL_BUDGET_MS = 2_500;
// issue #109 实机（alpha.18）空会话日志实测为 4–7 个配置事件（session/permission/
// sandbox/approval/model/end-seed）；正常对话会话至少还会多出 turn/step/消息事件。
// 阈值留一档余量到 8，并辅以 sizeBytes 仅作 eventCount 缺失时的保守回退。
const EMPTY_SESSION_MAX_EVENTS = 8;
const EMPTY_SESSION_MAX_SAFE_BYTES = 1_024;
const EMPTY_SESSION_GREY_MAX_BYTES = 2_048;
const PERSISTENCE_SNAPSHOT_BUDGET_MS = 1_500;

/** 完整语料观测的新鲜度上限：超过它说明最近没人拉过列表，语料可能落后于新建会话。 */
export const CORPUS_FRESH_MS = 30 * 60 * 1000;

/**
 * 规划 `messageTimeMap` 的存在性剪枝（**纯函数**，供契约自检直接断言）。
 *
 * 为什么按存在性、而不按消息时间的新旧：该表的值是「最近一条消息**发生**的时间」，
 * 不是记录的时效。一个 10 天没说话但**依然存在**的会话若被删掉排序键，就会掉回
 * `lastActivity` 排序而莫名上浮，并触发反复回填。所以只在**会话确实消失**时清理。
 *
 * 三条安全约束：
 *  1. 从未观测过完整语料（`corpusObservedAt === 0`）→ 不剪枝（回退分支只有活动会话，
 *     拿它当"全量"会误删休眠会话）；
 *  2. 观测过旧（超过 [CORPUS_FRESH_MS]）→ 不剪枝，且清空待确认集合（否则陈旧判断会被
 *     当成"第一次确认"，下一轮直接误删）；
 *  3. 连续两次观测都缺失才删（[misses] 是上一次的待删集合），躲开"新建会话尚未落盘"竞态。
 *
 * @returns `{ remove, misses }`：本轮应删除的 id，以及下一轮的待确认集合。
 */
export const planMessageTimePrune = ({
	messageTimeIds,
	corpusIds,
	corpusObservedAt,
	misses = new Set(),
	now,
	freshMs = CORPUS_FRESH_MS,
}) => {
	const corpus = corpusIds instanceof Set ? corpusIds : new Set(corpusIds ?? []);
	const fresh = corpusObservedAt > 0 && corpus.size > 0 && now - corpusObservedAt <= freshMs;
	if (!fresh) {
		// 无观测/观测过旧：不剪枝；丢弃待确认集合，避免陈旧判断变成"已确认"
		return { remove: [], misses: new Set() };
	}
	const nextMisses = new Set();
	const remove = [];
	for (const id of messageTimeIds ?? []) {
		if (corpus.has(id)) continue; // 会话仍存在：保留排序键（哪怕是很久以前的）
		if (misses.has(id)) remove.push(id); // 连续两次缺失 → 确认消失
		else nextMisses.add(id); // 第一次缺失 → 待下轮确认
	}
	return { remove, misses: nextMisses };
};

/** 截断字符串到上限（超出加省略号），避免移动端流量/渲染膨胀。
 * P2：截断提示本身计入上限——输出总长严格 ≤ max（对齐文档的"≤ N 字符"语义）。 */
function clampText(text, max) {
	text = text === undefined || text === null ? "" : String(text);
	if (text.length <= max) return text;
	const suffix = "\n…（已截断）";
	const keep = max - suffix.length;
	return keep > 0 ? `${text.slice(0, keep)}${suffix}` : text.slice(0, max);
}

/** v3.1.2：文件下载 MIME（扩展名映射，兜底 octet-stream）。 */
const FILE_MIME = {
	".txt": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8", ".json": "application/json",
	".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
	".gif": "image/gif", ".webp": "image/webp", ".zip": "application/zip", ".gz": "application/gzip",
	".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".csv": "text/csv; charset=utf-8", ".yaml": "text/yaml; charset=utf-8", ".yml": "text/yaml; charset=utf-8",
	".js": "text/javascript; charset=utf-8", ".ts": "text/plain; charset=utf-8", ".py": "text/plain; charset=utf-8",
	".html": "text/html; charset=utf-8", ".mp4": "video/mp4", ".apk": "application/vnd.android.package-archive",
};

/** issue #94：图片字节端点的白名单/嗅探（不依赖扩展名信任）。 */
const IMAGE_EXTENSIONS = new Map([
	[".png", "image/png"],
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".gif", "image/gif"],
	[".webp", "image/webp"],
]);
const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const IMAGE_MAX_DIMENSION = 8192;
const IMAGE_MAX_PIXELS = 40_000_000;

/** 按 magic bytes 嗅探图片类型；未知返回 null。 */
function sniffImageBufferType(buf) {
	if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
	if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
	if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
	const ascii = buf.subarray(0, 6).toString("ascii");
	if (ascii === "GIF87a" || ascii === "GIF89a") return "image/gif";
	if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
	return null;
}

/**
 * 扩展名/内容不符（extension-content mismatch）：解析一个受支持的图片类型，**扩展名与内容不一致时以内容为准**。
 *
 * 为什么不再要求「扩展名推定类型 === magic 嗅探类型」：
 * magic 嗅探的**目的**就是不信任扩展名。扩展名与内容不符在日常里极常见——截图工具、
 * 浏览器「另存为」、下载重命名、IM 转存都会产生 `.png` 里装 JPEG 这种文件。既然已经
 * 用 magic 确认"这是受支持的图片"，再因为扩展名不符而拒绝，等于**安全校验通过后又用
 * 不可信信号否决它**，逻辑自相矛盾（此前 `docs/screenshots/04-chat.png` 就是这样被
 * 415 拒绝的）。
 *
 * 安全边界**一条不降**：
 * - 扩展名仍必须在 `IMAGE_EXTENSIONS` 白名单内（`.svg`/`.heic`/`.avif`/任意未知扩展名照旧拒绝）；
 * - magic 仍必须嗅探成功且属于受支持集合（嗅探不出 → null，调用方照旧 415，防止把非图片
 *   文件改名成 `.png` 蒙混过关）；
 * - 返回的 `contentType` 恒为**嗅探值**，绝不用扩展名推定值去声明类型。
 *
 * @param {string} extension 小写扩展名（含点），来自服务端自身的 `extname()`，不是客户端输入。
 * @param {Buffer} bytes 已读入内存并通过大小校验的文件内容。
 * @returns {{contentType: string, mismatch: boolean} | null} 不受支持时返回 null。
 *
 */
export function resolveSupportedImageType(extension, bytes) {
	if (!IMAGE_EXTENSIONS.has(extension)) return null;
	const sniffed = sniffImageBufferType(bytes);
	if (!sniffed) return null;
	// 嗅探器目前只会返回白名单里的四种类型；保留显式成员判断，避免日后扩张嗅探器时
	// 意外接受一个扩展名白名单外的类型（那时 content-type 会与契约不一致）。
	if (sniffed !== IMAGE_EXTENSIONS.get(extension)) {
		const supported = new Set(IMAGE_EXTENSIONS.values());
		if (!supported.has(sniffed)) return null;
		return { contentType: sniffed, mismatch: true };
	}
	return { contentType: sniffed, mismatch: false };
}

/** 从图片头解析像素尺寸（支持 PNG/GIF/WebP/JPEG）；解析不到返回 null。 */
function imageDimensions(buf) {
	try {
		if (sniffImageBufferType(buf) === "image/png") {
			return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
		}
		if (sniffImageBufferType(buf) === "image/gif") {
			return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
		}
		if (sniffImageBufferType(buf) === "image/webp") {
			const chunk = buf.subarray(12, 16).toString("ascii");
			if (chunk === "VP8X") {
				return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
			}
			if (chunk === "VP8 " && buf.length >= 30) {
				return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
			}
			if (chunk === "VP8L" && buf.length >= 25) {
				const b = buf.readUInt32LE(21);
				return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
			}
			return null;
		}
		if (sniffImageBufferType(buf) === "image/jpeg") {
			let i = 2;
			while (i + 9 < buf.length) {
				if (buf[i] !== 0xff) return null;
				const marker = buf[i + 1];
				const length = buf.readUInt16BE(i + 2);
				if (length < 2) return null;
				// SOF0-SOF15（排除 DHT/JPG/DAC）带尺寸。
				if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
					return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
				}
				i += 2 + length;
			}
		}
	} catch {
		return null;
	}
	return null;
}
/** Only read via the verified handle. Linux resolves procfs, macOS F_GETPATH,
 * Windows GetFinalPathNameByHandleW. Missing support always fails closed. */
export function openVerifiedWorkspaceImage({
	candidateLex,
	cwdReal,
	workspaceRoots,
	expectedType,
	consent = null,
	platform = process.platform,
	fs = null,
	maxBytes = IMAGE_MAX_BYTES,
}) {
	const inside = (parent, child) => {
		const rel = relative(parent, child);
		return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
	};
	if (!fs && platform === process.platform && platform !== "linux") {
		fs = nativeImageHandles();
	}
	fs ??= { existsSync, openSync, fstatSync, readlinkSync, closeSync, readSync, constants };
	const noFollow = fs.constants?.O_NOFOLLOW;
	if (!fs.pathOf && (platform !== "linux" || noFollow == null || !fs.existsSync?.("/proc/self/fd"))) {
		return { ok: false, status: 501, code: "image-verification-unavailable" };
	}
	let fd = null;
	try {
		try {
			fd = fs.pathOf ? fs.openSync(candidateLex) : fs.openSync(
				candidateLex,
				fs.constants.O_RDONLY | noFollow | (fs.constants.O_NONBLOCK ?? 0),
			);
		} catch (err) {
			if (err?.code === "ELOOP") return { ok: false, status: 403, code: "path-outside-workspace" };
			if (err?.code === "EACCES" || err?.code === "EPERM") return { ok: false, status: 403, code: "path-outside-workspace" };
			return { ok: false, status: 404, code: "image-not-found" };
		}
		let st;
		try { st = fs.fstatSync(fd); } catch { return { ok: false, status: 404, code: "image-not-found" }; }
		if (!st.isFile()) return { ok: false, status: 404, code: "image-not-found" };
		if (st.size <= 0) return { ok: false, status: 404, code: "image-not-found" };
		if (st.size > maxBytes) return { ok: false, status: 413, code: "image-too-large" };
		let actual;
		try { actual = fs.pathOf ? fs.pathOf(fd) : fs.readlinkSync(`/proc/self/fd/${fd}`); }
		catch { return { ok: false, status: 501, code: "image-verification-unavailable" }; }
		actual = String(actual ?? "").replace(/ \(deleted\)$/, "");
		if (!isAbsolute(actual)) return { ok: false, status: 501, code: "image-verification-unavailable" };
		// 实际文件名也必须仍是期望图片扩展名（防止中间目录换链后指向别的文件）。
		if (IMAGE_EXTENSIONS.get(extname(actual).toLowerCase()) !== expectedType) {
			return { ok: false, status: 403, code: "path-outside-workspace" };
		}
		if (consent) {
			// issue #98：工作区外读取必须由 fd 实际路径匹配授权（once=精确文件；
			// session-directory=图片所在目录，不递归）。授权不绕过 fd 校验。
			if (consent.scope === "once") {
				if (actual !== consent.realPath) return { ok: false, status: 403, code: "consent-invalid" };
			} else if (consent.scope === "session-directory") {
				if (dirname(actual) !== consent.realDir) return { ok: false, status: 403, code: "consent-invalid" };
			} else {
				return { ok: false, status: 403, code: "consent-invalid" };
			}
		} else {
			// open 后（含中间目录换链）实际文件必须仍在 cwd real 与某个登记工作区内。
			if (!inside(cwdReal, actual)) return { ok: false, status: 403, code: "path-outside-workspace" };
			let inWorkspace = false;
			for (const root of workspaceRoots) {
				if (inside(root, actual)) { inWorkspace = true; break; }
			}
			if (!inWorkspace) return { ok: false, status: 403, code: "workspace-not-authorized" };
		}
		const buffer = Buffer.alloc(st.size);
		let offset = 0;
		while (offset < st.size) {
			let read = 0;
			try { read = fs.readSync(fd, buffer, offset, st.size - offset, offset); }
			catch { return { ok: false, status: 404, code: "image-not-found" }; }
			if (!Number.isInteger(read) || read <= 0) break;
			offset += read;
		}
		if (offset === 0) return { ok: false, status: 404, code: "image-not-found" };
		return { ok: true, bytes: buffer.subarray(0, offset), actualPath: actual };
	} finally {
		if (fd !== null) {
			try { fs.closeSync(fd); } catch {}
		}
	}
}

/** issue #98：工作区外图片的会话授权（仅内存、12h TTL、不可伪造、绑定 session）。 */
export function createWorkspaceImageConsentStore({ ttlMs = 12 * 60 * 60 * 1000, maxEntries = 512 } = {}) {
	const entries = new Map();
	const cleanup = (now = Date.now()) => {
		for (const [id, entry] of entries) {
			if (entry.expiresAtMs <= now) entries.delete(id);
		}
	};
	return {
		issue({ sessionId, scope, realPath, realDir, ttl = ttlMs }) {
			if (typeof sessionId !== "string" || sessionId === "") throw new Error("session-required");
			if (scope !== "once" && scope !== "session-directory") throw new Error("invalid-scope");
			cleanup();
			while (entries.size >= maxEntries) entries.delete(entries.keys().next().value);
			const consentId = randomBytes(24).toString("base64url");
			const expiresAtMs = Date.now() + ttl;
			entries.set(consentId, { sessionId, scope, realPath, realDir, expiresAtMs });
			return { consentId, scope, expiresAt: new Date(expiresAtMs).toISOString() };
		},
		lookup(consentId, sessionId) {
			if (typeof consentId !== "string" || consentId === "") return null;
			cleanup();
			const entry = entries.get(consentId);
			if (!entry || entry.sessionId !== sessionId) return null;
			if (entry.expiresAtMs <= Date.now()) {
				entries.delete(consentId);
				return null;
			}
			return entry;
		},
		clear() { entries.clear(); },
		size: () => entries.size,
	};
}

const fileMimeOf = (name) => FILE_MIME[extname(name).toLowerCase()] ?? "application/octet-stream";

/**
 * `GET /m/api/directories` 条目可见性（issue #45）。
 *
 * 默认隐藏所有点开头条目；`includeHidden=1` 时保留点开头文件/目录。
 * 名称恰为 `.git` 的条目（文件或目录）**永远排除**：既避免把对象库/可能含
 * 凭据的 `.git/config` 暴露给文件浏览，也不提供进入其内部的入口。
 * dirs / files / fileEntries 三条列表共用这一条规则，避免实现分叉。
 */
const directoryEntryVisible = (name, includeHidden) => name !== ".git" && (includeHidden || !String(name).startsWith("."));

/** 旧宿主逐个标题兜底的读取宽度：与宿主 `persistedReadConcurrency` 默认值一致（≤4）。 */
const TITLE_FALLBACK_READ_WIDTH = DEFAULT_TITLE_REFRESH_CONCURRENCY;
/**
 * 有界并发映射（保持入参顺序）。用于**不能**一次性扇出的上游读取：
 * 逐个 `readTitleSnapshot` 在真实宿主上每次都会自带一轮全语料枚举，
 * `Promise.all(ids)` 会让 N 个枚举同时开跑。
 */
const mapBounded = async (items, width, worker) => {
	const list = [...items];
	if (list.length === 0) return [];
	const results = new Array(list.length);
	let cursor = 0;
	const run = async () => {
		for (;;) {
			const index = cursor;
			cursor += 1;
			if (index >= list.length) return;
			results[index] = await worker(list[index], index);
		}
	};
	// 评审 note 908：不能用 `Promise.all`——它**首拒即返回**，调用方（以及它背后的折叠串行门）
	// 会在其余 worker 仍在清理时就被释放；重试随即再开一路，旧 3 路 + 新 4 路叠加实测
	// maxActive=7，突破 ≤4 的读取宽度上限。改为等**全部** worker settle 之后再重抛原失败，
	// 使"在途读取"真正受调用方生命周期约束。
	const settled = await Promise.allSettled(Array.from({ length: Math.min(width, list.length) }, run));
	const failed = settled.find((entry) => entry.status === "rejected");
	if (failed) throw failed.reason;
	return results;
};

// ── 宿主 API 代际探测（ADR 0017）────────────────────────────────────────────
// 宿主不为 API 声明契约版本，插件只能按**结构特征**探测当前是哪一代，而不是查版本号。
// 下列四处差异都在宿主 0.2.0 一并发生；各自用最贴近该处差异的结构特征判别，
// 是为了避免"用一个特征的版本号去推断另一个特征"这种脆弱做法。
// 判别必须是"服务存在但语义不同"也能识别的——这正是能力语义漂移的形态。

/**
 * 任务服务的代际：0.2.0 同时带来两处差异——`list`/`kill` 改收 SessionId **字符串**
 * （0.1.x 收 **Agent 对象**，实现内部取其 `.id`），以及事件回调
 * `onJobsChanged`/`onJobDone` 被统一的 `events.subscribe(filter, listener)` 取代。
 * 两处同版发生，故共用同一个结构探测（事件流是否存在），避免"用一个特征的版本
 * 去推断另一个特征"。传错 caller 形状不报错，只是恒返回空。
 */
export const jobsNeedsSessionId = (jobs) => typeof jobs?.events?.subscribe === "function";

/** 设置读取方式：0.2.0 移除了 `get(ns)`，改由 `describe()` 返回描述符数组。 */
export const settingsReadsByDescribe = (settings) =>
	typeof settings?.get !== "function" && typeof settings?.describe === "function";

/**
 * 事件流打开：0.2.0 在途中插入了 uplink/peer，取消信号从**第 3 位移到第 5 位**。
 * 传错位不会报参数错误——信号落进 uplink、真正的 signal 为 undefined，
 * 宿主在 `AbortSignal.any` 处抛错并被重试循环吞掉，表现为"该通道不可用"。
 * 按形参个数判别（0.1.x 为 3，0.2.0 为 6）。
 */
export const wireStreamTakesControl = (gateway) =>
	typeof gateway?.openWireStream === "function" && gateway.openWireStream.length >= 5;

/**
 * 进程内网关调用的 Peer 来源（issue #34，DSH 0.2.1-rc.2）。
 *
 * 宿主 0.2.1 删除了 `typertGateway.operatorPeer()` / `connection.operator` 兜底，改为
 * **每一个**网关入口（`invokeRpc` / `stream` / `openWireStream` / `dispatchRpc`）都先
 * `assertPeerLive(peer)`——进程内调用者必须显式传一个活着的 Peer（`InvokeRemoteRequest.peer`
 * 已是必填）。0.2.1 给进程内调用者的入口是 `connection.createPeer({ principal, interactions })`。
 *
 * 返回值即"插件该走哪条 peer 路径"：
 * - `createPeer`   0.2.1+：由 `ctx.connection.createPeer` 现造 owner Peer；
 * - `operatorPeer` 0.2.0：网关自带 operator Peer 兜底，插件继续传 undefined 即可；
 * - `none`         网关入口在、但两条 peer 来源都没有 —— 调用必失败（能力语义漂移）。
 *
 * 按结构特征判别，不按版本号（ADR 0017）。
 */
export const hostPeerSource = (gateway, connection) => {
	if (typeof connection?.createPeer === "function") return "createPeer";
	if (typeof gateway?.operatorPeer === "function") return "operatorPeer";
	return "none";
};

/**
 * 0.2.1+：创建一个进程内 owner Peer（与浏览器 GUI 同主体，`interactions: "answer"` 才能开
 * `$events` 转发流）。旧代没有 `createPeer` 时返回 undefined，让网关自己兜底。
 */
export const createInProcessPeer = (connection) => {
	if (typeof connection?.createPeer !== "function") return undefined;
	return connection.createPeer({ principal: { kind: "owner" }, interactions: "answer" });
};

/**
 * 跨代读取一个设置节：0.2.0 走 `describe()` 找同名描述符取其 `value`；
 * 0.1.x 走 `get(ns)`。两代都取不到时返回 undefined（调用方按"无此配置"处理）。
 */
export const readSettingsSection = (settings, ns) => {
	const result = readSettingsSectionStrict(settings, ns);
	return result.ok ? result.value : undefined;
};

/**
 * **严格**读取一个设置节（issue #21 评审 WARNING 3）。
 *
 * `readSettingsSection` 会把"读取抛错""describe 返回形状不合法""方法缺失"全部折叠成
 * undefined，调用方再用 `?? {}` 兜底 —— 于是**读取失败被伪装成"命名空间不存在"**。
 * 对 Codex 代理配置而言这是致命的：插件会据此判定"用户没开代理"、静默改走直连。
 *
 * 本函数把三件事分开：
 * - `{ ok: true, value }` —— 读到了（`value` 可能是 undefined，表示命名空间确实不存在）；
 * - `{ ok: false, reason }` —— **读不到**（方法缺失 / 抛错 / 描述符形状漂移）。
 *
 * @returns {{ok: true, value: unknown} | {ok: false, reason: string}}
 */
export const readSettingsSectionStrict = (settings, ns) => {
	if (!settings) return { ok: false, reason: "settings-service-missing" };
	if (typeof ns !== "string" || ns === "") return { ok: false, reason: "namespace-invalid" };
	// 0.1.x：get(ns)
	if (typeof settings.get === "function") {
		try {
			return { ok: true, value: settings.get(ns) };
		} catch {
			return { ok: false, reason: "settings-get-threw" };
		}
	}
	// 0.2.x：describe() → 描述符数组
	if (typeof settings.describe === "function") {
		let rows;
		try {
			rows = settings.describe();
		} catch {
			return { ok: false, reason: "settings-describe-threw" };
		}
		// 形状漂移（返回对象而非数组、或行结构不认识）属于**读不到**，不是"不存在"
		if (!Array.isArray(rows)) return { ok: false, reason: "settings-describe-shape-invalid" };
		const row = rows.find((candidate) => candidate?.ns === ns);
		if (row === undefined) return { ok: true, value: undefined }; // 命名空间确实不存在
		if (!Object.prototype.hasOwnProperty.call(row, "value")) return { ok: false, reason: "settings-descriptor-without-value" };
		return { ok: true, value: row.value };
	}
	return { ok: false, reason: "settings-has-no-read-method" };
};

/**
 * 任务查询 / 终止的 caller 实参：0.2.0 要 SessionId **字符串**，0.1.x 要 **Agent 对象**。
 * 传错形状不会报参数错误：列表恒返回空（看起来像"这个会话确实没有任务"），
 * 终止则报"任务属于另一个会话"。因此必须按代际给出正确形状。
 * caller 缺失时两代都接受 undefined，原样传 undefined。
 */
export const jobsCallerFor = (jobs, agent, sessionId) => {
	if (!jobsNeedsSessionId(jobs)) return agent;
	if (typeof sessionId === "string" && sessionId !== "") return sessionId;
	const id = agent?.session?.id ?? agent?.id;
	return typeof id === "string" && id !== "" ? id.replace(/^session:/, "") : undefined;
};

/**
 * 单项宿主能力的状态（ADR 0017 要求的三态报告）。仅报"服务在不在"不够：
 * 本次四处不兼容**全部**是"服务在、调用不报错、语义已变"，两分法看不见它们。
 *  · `ok`      服务与插件真正调用的成员都在；
 *  · `drift`   服务在，但成员形状不是插件认识的样子（能力语义漂移）；
 *  · `missing` 服务本身不存在。
 * 判定谓词由调用方给出——每项能力"什么算可用"的定义不同（例如 tasks 有两代合法形状）。
 */
export const capabilityState = (service, predicate) => {
	if (!service) return "missing";
	try {
		return predicate(service) ? "ok" : "drift";
	} catch {
		return "drift"; // 探测自身抛错，同样说明形状不符预期
	}
};

/**
 * 二维码地址排序（issue #49）。
 *
 * 默认保持「局域网私有地址优先」：在家扫码必须给手机可达的局域网地址，组网地址
 * （Tailscale CGNAT 100.64/10）排在其后，避免「桌面有 Tailscale、手机没登录 → 扫到黑洞」。
 *
 * 例外：**当前没有任何局域网私有地址**时，把 Tailscale 提到最前。这类机器（校园网 / 热点 /
 * 只剩虚拟网卡）若不这样排，唯一可用的组网地址会被「其他」段压到后面，二维码首选变成不可达地址。
 * 两种情形都按「手机能否直接到达」取最优，而不是按网卡枚举顺序。
 *
 * 排序：0 = 10./192.168.x；1 = 172.16-31；2 = 100.64/10；3 = 其他。
 */
export const orderQrAddresses = (ips) => {
	const rankOf = (ip) => {
		const o = String(ip).split(".").map(Number);
		if (o.length !== 4 || o.some((n) => !Number.isFinite(n))) return 3;
		if (o[0] === 10 || (o[0] === 192 && o[1] === 168)) return 0;
		if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return 1;
		if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return 2;
		return 3;
	};
	const hasLanPrivate = ips.some((ip) => {
		const rank = rankOf(ip);
		return rank === 0 || rank === 1;
	});
	// 没有局域网私有地址时，把 CGNAT 从 2 提到 0（其余保持原相对次序）
	const adjusted = (ip) => (rankOf(ip) === 2 && !hasLanPrivate ? 0 : rankOf(ip));
	return [...ips].sort((a, b) => adjusted(a) - adjusted(b));
};

/** 从 ContentBlock[] 提取纯文本（默认过滤 tool-call；user 消息的 image 保留占位）。 */
export function blocksToText(blocks, { includeToolCalls = false, imagePlaceholder = true } = {}) {
	let out = "";
	for (const block of blocks ?? []) {
		if (block?.type === "text") out += block.text;
		else if (block?.type === "tool-call" && includeToolCalls) out += `\n[工具调用: ${block.name}]\n`;
		else if (block?.type === "image" && imagePlaceholder) out += "\n[图片]\n";
	}
	return out;
}

/** v3.0.0(热修 07)：回执过期判定（顶层纯函数，便于单测）——now 超过 at+ttl 即过期。 */
export function receiptExpired(at, now, ttl = 15 * 60 * 1000) {
	return now - at > ttl;
}

/** v3.0.0(热修 08)：回执**全量**过期/上限清理（顶层纯函数，可单测）——返回是否有删除。
 * 语义对齐 receiptExpired：恰好 TTL 边界不算过期，仅超过才算；超上限按最旧淘汰。 */
export function pruneReceiptMap(receipts, now = Date.now(), ttl = 15 * 60 * 1000, max = 2000) {
	let changed = false;
	for (const [k, v] of receipts) {
		if (now - v.at > ttl) { receipts.delete(k); changed = true; }
	}
	while (receipts.size > max) { receipts.delete(receipts.keys().next().value); changed = true; }
	return changed;
}

/** v3.1.1(issue #5)：把客户端传来的路径按目标平台归一化分隔符。
 * 旧版移动端按 Windows 习惯用 `\` 拼路径（WSL/Linux 上把 `/home` 拼成 `/\home`，
 * readdir 必然 ENOENT）；服务端统一换成当前平台分隔符后浏览/建夹/建会话才能命中
 * 真实目录。仅换分隔符：不展开 ..、不解析软链、不改其余字符。
 * platform 参数仅用于单测固定平台；调用点一律用默认值。 */
export function normalizeServerPath(p, platform = process.platform) {
	if (typeof p !== "string") return p;
	return platform === "win32" ? p.replaceAll("/", "\\") : p.replaceAll("\\", "/");
}

/**
 * v3.1.5（PR #11 P1）:校验手机端提交的问询答案，不信任移动端 UI。
 *
 * 内核 `dsh-tool-ask-user` 直接展开答案字段（`selected: [...answer.selected]`，
 * 见 @deepseek-ai/dsh-tool-ask-user/lib/index.js:107-111），`ctx.userQuestions.ask()`
 * 本身不做任何形状校验（@deepseek-ai/dsh-user-questions/lib/index.js:69-78）：
 * `selected` 缺失/为 null 会在内核里抛 TypeError，选项未声明/一问多答则会把
 * 模型收到伪造答案。故在插件边界逐条校验，非法一律 400 且保留 pending 可重试。
 *
 * @returns `{ ok: true }` 或 `{ ok: false, code, detail }`。
 */
export function validateQuestionAnswers(questions, answers) {
	if (!Array.isArray(questions) || questions.length === 0) {
		return { ok: false, code: "question-answer-invalid", detail: "问询条目缺少 questions" };
	}
	if (!Array.isArray(answers) || answers.length !== questions.length) {
		return { ok: false, code: "question-answer-invalid", detail: "每个问题必须恰好对应一个答案" };
	}
	const byId = new Map();
	for (const answer of answers) {
		// id 必须是自身属性且不重复（重复 id 会让"每问一答"变成一问多答）
		if (!answer || typeof answer !== "object" || typeof answer.id !== "string" || byId.has(answer.id)) {
			return { ok: false, code: "question-answer-invalid", detail: "答案 id 无效或重复" };
		}
		byId.set(answer.id, answer);
	}
	for (const question of questions) {
		if (!question || typeof question.id !== "string") {
			return { ok: false, code: "question-answer-invalid", detail: "问题 id 无效" };
		}
		const answer = byId.get(question.id);
		if (!answer) return { ok: false, code: "question-answer-invalid", detail: `缺少问题 ${question.id} 的答案` };
		// selected 必须是自身属性且为 string[]：不接受 null/undefined 兜底，
		// 否则内核 `[...answer.selected]` 抛 TypeError（本函数的存在理由之一）
		if (!Object.hasOwn(answer, "selected") || !Array.isArray(answer.selected)) {
			return { ok: false, code: "question-answer-invalid", detail: `问题 ${question.id} 的 selected 无效` };
		}
		const selected = answer.selected;
		let custom = "";
		if (Object.hasOwn(answer, "custom")) {
			if (typeof answer.custom !== "string") {
				return { ok: false, code: "question-answer-invalid", detail: `问题 ${question.id} 的 custom 无效` };
			}
			custom = answer.custom;
		}
		if (selected.some((label) => typeof label !== "string")) {
			return { ok: false, code: "question-answer-invalid", detail: `问题 ${question.id} 的 selected 无效` };
		}
		if (new Set(selected).size !== selected.length) {
			return { ok: false, code: "question-answer-invalid", detail: `问题 ${question.id} 的选项重复` };
		}
		const labels = new Set((Array.isArray(question.options) ? question.options : [])
			.filter((option) => option && typeof option.label === "string")
			.map((option) => option.label));
		if (selected.some((label) => !labels.has(label))) {
			return { ok: false, code: "question-answer-invalid", detail: `问题 ${question.id} 含未声明选项` };
		}
		if (!question.multiSelect && selected.length > 1) {
			return { ok: false, code: "question-answer-invalid", detail: `问题 ${question.id} 只能单选` };
		}
		if (!question.multiSelect && custom.trim() !== "" && selected.length > 0) {
			return { ok: false, code: "question-answer-invalid", detail: `问题 ${question.id} 不能同时提交选项和自定义答案` };
		}
		if (selected.length === 0 && custom.trim() === "") {
			return { ok: false, code: "question-answer-invalid", detail: `问题 ${question.id} 未回答` };
		}
	}
	return { ok: true };
}

/** 统计 reasoning 字符数。 */
function reasoningChars(blocks) {
	let n = 0;
	for (const block of blocks ?? []) if (block?.type === "reasoning") n += block.text.length;
	return n;
}

/** 提取 thinking-chain（reasoning）正文：拼接全部 reasoning 类型 content block 的文本。 */
function reasoningText(blocks) {
	let out = "";
	for (const block of blocks ?? []) {
		if (block?.type === "reasoning" && typeof block.text === "string") out += block.text;
	}
	return out;
}

/** DSH `session.attachment` 请求 schema 允许的媒体类型（strict enum）。 */
const ATTACHMENT_MEDIA_TYPES = Object.freeze(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** attachmentId 基本形状校验：不透明存储 id（允许 `sha256:` 等），拒绝空白/控制字符。 */
export function attachmentIdValid(value) {
	return typeof value === "string"
		&& value.length > 0
		&& value.length <= 512
		&& !/[\s\u0000-\u001f\u007f]/.test(value);
}

/**
 * 从原始 attachment ref 提取 `session.attachment` strict schema 允许的完整引用：
 * `{attachmentId,mediaType,bytes,width,height,name?,originalDimensions?}`，mediaType
 * 仅 png/jpeg/webp/gif。字段缺失/非法一律 fail-closed 返回 null。
 */
export function attachmentRefFrom(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const attachmentId = typeof value.attachmentId === "string" ? value.attachmentId : "";
	if (!attachmentIdValid(attachmentId)) return null;
	const mediaType = typeof value.mediaType === "string" ? value.mediaType : "";
	if (!ATTACHMENT_MEDIA_TYPES.includes(mediaType)) return null;
	const bytes = value.bytes;
	const width = value.width;
	const height = value.height;
	if (!Number.isFinite(bytes) || bytes <= 0) return null;
	if (!Number.isFinite(width) || width <= 0) return null;
	if (!Number.isFinite(height) || height <= 0) return null;
	const ref = { attachmentId, mediaType, bytes, width, height };
	if (typeof value.name === "string" && value.name !== "") {
		const name = value.name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
		if (name !== "") ref.name = name.slice(0, 512);
	}
	const dimensions = value.originalDimensions;
	if (dimensions && typeof dimensions === "object"
		&& Number.isFinite(dimensions.width) && dimensions.width > 0
		&& Number.isFinite(dimensions.height) && dimensions.height > 0) {
		ref.originalDimensions = { width: dimensions.width, height: dimensions.height };
	}
	return ref;
}

/**
 * 按 attachmentId 从会话原始事件里找完整 image attachment ref：user/assistant message
 * content、tool/result 嵌套 tool-result content、images[] flat ref 都接受；找不到/
 * 字段不完整返回 null（不猜测、不按路径读文件）。
 */
export function extractAttachmentRef(events, attachmentId) {
	if (!Array.isArray(events) || !attachmentIdValid(attachmentId)) return null;
	let found = null;
	const seen = new Set();
	const consider = (value) => {
		if (found || !value || typeof value !== "object") return;
		const ref = attachmentRefFrom(value);
		if (ref && ref.attachmentId === attachmentId) found = ref;
	};
	const visit = (value, depth) => {
		if (found || depth > 12 || value === null || value === undefined) return;
		if (Array.isArray(value)) {
			for (const entry of value) visit(entry, depth + 1);
			return;
		}
		if (typeof value !== "object") return;
		if (seen.has(value)) return;
		seen.add(value);
		if (value.type === "image" && value.attachment) consider(value.attachment);
		consider(value);
		for (const key of Object.keys(value)) {
			const child = value[key];
			if (child !== null && typeof child === "object") visit(child, depth + 1);
		}
	};
	for (const event of events) {
		if (event !== null && typeof event === "object") visit(event.data ?? event, 0);
		if (found) break;
	}
	return found;
}

/** image attachment 引用 → 移动端图片元数据（仅引用不含字节；渲染时 App 按 attachmentId 走 /attachment 端点拉取）。 */
function imageMetaOf(ref) {
	if (!ref || typeof ref !== "object" || !ref.attachmentId) return null;
	return {
		attachmentId: String(ref.attachmentId),
		mediaType: typeof ref.mediaType === "string" ? ref.mediaType : "image/jpeg",
		...(Number.isFinite(ref.width) ? { width: ref.width } : {}),
		...(Number.isFinite(ref.height) ? { height: ref.height } : {}),
		...(typeof ref.name === "string" && ref.name !== "" ? { name: ref.name } : {}),
	};
}

/** ContentBlock[] → 顶层图片元数据。 */
function imagesOf(blocks) {
	const out = [];
	for (const block of blocks ?? []) {
		const ref = block?.type === "image" ? block.attachment : undefined;
		const meta = imageMetaOf(ref);
		if (meta) out.push(meta);
	}
	return out;
}

/**
 * v3.0.0(版本二)：递归收集图片引用——内核 read_image 等工具结果的图片块**嵌套在
 * tool-result.content 内**（实测事件结构），PC 端 contentParts 对消息内容通用收集；
 * 此处与 PC 同构展开，assistant/message 与 tool/result 摘要即可带出嵌套图片。
 */
function imagesOfNested(blocks) {
	const out = [];
	const walk = (list) => {
		for (const block of list ?? []) {
			if (!block || typeof block !== "object") continue;
			if (block.type === "image") {
				const meta = imageMetaOf(block.attachment);
				if (meta) out.push(meta);
			} else if (block.type === "tool-result" && Array.isArray(block.content)) {
				walk(block.content);
			}
		}
	};
	walk(blocks);
	return out;
}

/** 文件结果引用 → 移动端可下载元数据（不携带文件字节）。 */
function fileMetaOf(ref) {
	if (!ref || typeof ref !== "object") return null;
	const mediaType = typeof ref.mediaType === "string" ? ref.mediaType : typeof ref.mimeType === "string" ? ref.mimeType : "";
	if (mediaType.startsWith("image/")) return null;
	const attachmentId = ref.attachmentId ?? ref.id;
	const path = ref.path ?? ref.filePath;
	if (attachmentId === undefined && path === undefined) return null;
	const name = typeof ref.name === "string" && ref.name !== "" ? ref.name : typeof path === "string" && path !== "" ? path.split(/[\\/]/).pop() : undefined;
	return {
		...(attachmentId !== undefined && attachmentId !== null && String(attachmentId) !== "" ? { attachmentId: String(attachmentId) } : {}),
		...(typeof path === "string" && path !== "" ? { path } : {}),
		...(name ? { name } : {}),
		...(mediaType ? { mediaType } : {}),
		...(Number.isFinite(ref.size) ? { size: ref.size } : {}),
	};
}

/** 递归收集工具结果中的文件引用，兼容 file/file-result 与 files 数组形态。 */
function filesOfNested(blocks, explicit = false) {
	const out = [];
	const seen = new Set();
	const visit = (value, isExplicit = explicit) => {
		if (Array.isArray(value)) {
			for (const entry of value) visit(entry, isExplicit);
			return;
		}
		if (!value || typeof value !== "object") return;
		const type = typeof value.type === "string" ? value.type : "";
		const candidate = value.file && typeof value.file === "object" ? value.file
			: value.attachment && typeof value.attachment === "object" ? value.attachment : value;
		const meta = type !== "image" && (isExplicit || type === "file" || type === "file-result" || type === "document") ? fileMetaOf(candidate) : null;
		const key = meta && (meta.attachmentId ?? meta.path);
		if (meta && key && !seen.has(key)) {
			seen.add(key);
			out.push(meta);
		}
		for (const keyName of ["files", "attachments", "content", "result", "message"]) {
			if (value[keyName] !== undefined) visit(value[keyName], keyName === "files" || keyName === "attachments");
		}
	};
	visit(blocks);
	return out;
}

/**
 * v3.0.0(热修 02)：按字节魔数嗅探图片真实类型（仅解码 base64 前 40 字符，开销可忽略）。
 * 返回真实 mediaType；无法识别返回 null（交给内核原样校验）。
 * 背景：App 按文件扩展名声明类型，微信/浏览器保存的 WebP 常带 .jpg/.png 名字，
 * 与真实字节不符时内核报 "Declared image type does not match its bytes" → /send 自动纠正。
 */
function sniffImageType(data) {
	if (typeof data !== "string" || data.length === 0) return null;
	const head = Buffer.from(data.slice(0, 40), "base64");
	if (head.length < 12) return null;
	const bytes = (i, n) => head.subarray(i, i + n).toString("hex");
	if (bytes(0, 8) === "89504e470d0a1a0a") return "image/png";
	if (bytes(0, 3) === "ffd8ff") return "image/jpeg";
	if (bytes(0, 4) === "47494638") return "image/gif";
	if (bytes(0, 4) === "52494646" && bytes(8, 4) === "57454250") return "image/webp";
	// HEIC/HEIF：`ftyp` 容器（品牌 heic/heix/hevc/mif1）——识别出 image/heic 后交内核裁决
	// （内核媒体白名单仅 png/jpeg/webp/gif，会以不支持类型拒绝并给出明确错误）
	const containerBrand = bytes(4, 4) === "66747970" ? bytes(8, 4) : "";
	if (["68656963", "68656978", "68657663", "6d696631"].includes(containerBrand)) return "image/heic";
	return null;
}

/** 把路径统一成 POSIX 斜杠文本（`display` 契约始终用 `/` 分隔，§6.21）。 */
const posixPathText = (value) => String(value ?? "").replaceAll("\\", "/");
/** 是否绝对路径（POSIX 根 / Windows 盘符）；`display` 派生只看文本，不依赖宿主平台。 */
const isAbsolutePathText = (value) => value.startsWith("/") || /^[A-Za-z]:\//.test(value);
/**
 * 记录内文件的**不泄路径稳定身份**（issue #60 round4-2 / R08）：
 * 路径 SHA-256 前 16 位十六进制。presented 与 changed 两条投影必须使用同一 helper，
 * App 才能把同一逻辑文件在两种来源下合并（不可逆、不含主机前缀）。
 * @param {unknown} path 记录内的路径（绝对或相对）。
 * @returns {string} 16 位 hex；path 非法时返回空串。
 */
export function recordFileId(path, cwd) {
	if (typeof path !== "string" || path === "") return "";
	// issue #60 round6-3（F2）：presented 记录 file.path、changed 记录 summary path，同一逻辑
	// 文件可能出现绝对/相对两种文本。哈希前统一归一到规范绝对路径（相对路径按所属会话/
	// 摘要 cwd 展开），保证同一文件两份投影得到相同 id；哈希不可逆且不下发路径。
	const text = normalizeServerPath(path);
	if (text === "") return "";
	let canonical = text;
	if (isAbsolute(text)) {
		canonical = resolve(text);
	} else if (typeof cwd === "string" && cwd !== "") {
		canonical = resolve(normalizeServerPath(cwd), text);
	}
	return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/** 不依赖宿主平台的 basename（`basename()` 在 Windows 路径上会保留反斜杠段）。 */
const posixBasenameOf = (value) => {
	const text = posixPathText(value).replace(/\/+$/, "");
	const index = text.lastIndexOf("/");
	const base = index >= 0 ? text.slice(index + 1) : text;
	return base === "" ? "file" : base;
};

/**
 * `deliverables/presented` 的 `display` 派生（issue #53 / §6.20）：
 * 工作目录内给相对路径，家目录下给 `~/…`，其余**只给 basename**——绝不把主机绝对
 * 路径交给客户端。`cwd` 未知（休眠会话/旧宿主）时退化为 basename。
 * @param {unknown} path 记录里的原始路径。
 * @param {unknown} cwd 会话工作目录（宿主侧事实，只用于派生，不下发）。
 * @returns {string} 可展示路径（永不包含可拼接的绝对路径）。
 */
export function mobileDisplayPath(path, cwd) {
	const text = posixPathText(path).trim();
	if (text === "") return "";
	if (!isAbsolutePathText(text)) return text.replace(/^\.\//, "");
	const cwdText = typeof cwd === "string" && cwd !== "" ? posixPathText(cwd).replace(/\/+$/, "") : "";
	if (cwdText !== "" && (text === cwdText || text.startsWith(`${cwdText}/`))) {
		const rel = text.slice(cwdText.length).replace(/^\/+/, "");
		return rel === "" ? posixBasenameOf(text) : rel;
	}
	const homeText = posixPathText(homedir()).replace(/\/+$/, "");
	if (homeText !== "" && text.startsWith(`${homeText}/`)) return `~/${text.slice(homeText.length + 1)}`;
	return posixBasenameOf(text);
}

/** 词法包含判定（与 `canonicalWorkspacePath` 内的 `within` 同式；issue #67 独立实现，不重构既有函数）。 */
const isWithinDir = (root, target) => {
	const rel = relative(root, target);
	return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
};

/**
 * issue #67（M3 Batch 2-B）：工具卡路径的**可预览目标**（§6.24）。
 *
 * 输入是工具原始参数里的 `file_path`/`filePath` 与**会话 cwd**，输出仅
 * `{ relative, previewable: true }` 或 `null`（两字段一起缺省）。语义是 fail-closed：
 * - **本函数的判定**全部词法校验先做、零 fs 调用；cwd 之外的绝对路径**绝不**触发
 *   realpath/stat（否则判定会变成对任意敏感目录的存在性探测器）；
 * - 只有词法已在 cwd 内的候选才做 realpath containment（拒绝符号链接逃逸）
 *   与 isFile / R_OK 验证；
 * - 输出恒为 cwd 相对 POSIX 路径（无前导 `/`、无盘符、无 `.`/`..`/空段，
 *   ≤300 字且**绝不截断**——截断会指向另一个文件）。
 * 边界（reviewer P1）：同一条 `tool/call` 摘要里的 `display`（`filePath` 等）由
 * `mobileDisplayPath` → `canonicalWorkspacePath`（issue #60 F2）派生，它会为合并
 * cwd 符号链接别名而对**已给出的绝对路径祖先**做 realpath；那是 #54/#60 既有行为，
 * 不属于 #67 新增的探测面，且本 issue 不修改它。即：**preview 判定零探测，整条摘要
 * 链路不承诺零探测**（绝对路径祖先的 realpath 由 display 派生承担）。
 * 只供摘要投影使用；不改变 `mobileDisplayPath`/`display` 语义，也不下发任何绝对路径。
 * @param {unknown} rawPath 工具原始参数里的路径。
 * @param {unknown} cwd 会话工作目录（宿主侧事实，不下发）。
 * @returns {{relative: string, previewable: true} | null}
 */
export function previewTargetOf(rawPath, cwd) {
	// A. 词法（零 fs 调用）
	if (typeof rawPath !== "string" || rawPath === "") return null;
	if (rawPath.length > 4096) return null;
	if (rawPath.includes("\0")) return null;
	// display 会 trim；保留首尾空白会让「显示的目标」与「跳转的目标」不一致，直接拒绝。
	if (rawPath !== rawPath.trim()) return null;
	// reviewer P2：POSIX 上 `\` 是合法文件名字符，不是分隔符。若把它归一成 `/`，
	// 字面文件 `dir\a` 与 `dir/a` 同时存在时摘要会指向**另一份文件**（点击打开错文件）。
	// 因此只有 cwd 呈 Windows 形态（那里 `\` 是分隔符、不存在字面反斜杠文件名）才保留
	// `\`→`/` 归一；检测必须用**原始 cwd 字符串**，不能用 posixPathText 归一后的值。
	const windowsCwd =
		typeof cwd === "string" &&
		(/^[A-Za-z]:[\\/]/.test(cwd) || (cwd.includes("\\") && !cwd.startsWith("/")));
	if (!windowsCwd && rawPath.includes("\\")) return null;
	const text = posixPathText(rawPath).replace(/^\.\//, "");
	if (text === "") return null;
	const absolute = isAbsolutePathText(text);
	let segments;
	if (absolute) {
		// 剥盘符前缀与一个前导 `/`；剥掉的前缀不参与输出（Windows 盘符绝对路径在 cwd 内时仍可换算）。
		let rest = text.replace(/^[A-Za-z]:/, "");
		if (rest.startsWith("/")) rest = rest.slice(1);
		segments = rest === "" ? [] : rest.split("/");
	} else {
		segments = text.split("/");
	}
	// 空段 / `.` / `..` / 含 `:` 段一律拒绝；只剥一次前导 `./`（与 display 同式）。
	if (segments.length === 0) return null;
	for (const segment of segments) {
		if (segment === "" || segment === "." || segment === ".." || segment.includes(":")) return null;
	}
	// B. cwd（fs 只碰 cwd 自身）
	if (typeof cwd !== "string" || cwd === "") return null;
	if (!isAbsolutePathText(posixPathText(cwd))) return null;
	const rootLex = resolve(normalizeServerPath(cwd));
	let rootReal;
	try { rootReal = realpathSync(rootLex); } catch { return null; }
	let rootStat;
	try { rootStat = statSync(rootReal); } catch { return null; }
	if (!rootStat.isDirectory()) return null;
	// C. 词法夹取（fs 之前完成）
	let targetAbs;
	if (absolute) {
		targetAbs = resolve(normalizeServerPath(text));
		// cwd 外的绝对路径在这里就返回：绝不 realpath/stat 候选。
		if (!isWithinDir(rootLex, targetAbs) && !isWithinDir(rootReal, targetAbs)) return null;
	} else {
		targetAbs = resolve(rootLex, ...segments);
	}
	// D. 相对文本（取用户路径的词法形状，realpath 只当闸门）
	const base = isWithinDir(rootLex, targetAbs) ? rootLex : rootReal;
	const rel = posixPathText(relative(base, targetAbs));
	if (rel === "" || isAbsolutePathText(rel)) return null;
	for (const segment of rel.split("/")) {
		if (segment === "" || segment === "." || segment === ".." || segment.includes(":")) return null;
	}
	if (rel.length > TOOL_CARD_PREVIEW_PATH_MAX) return null;
	// E. 目标验证（fs 只碰候选）
	let realTarget;
	try { realTarget = realpathSync(targetAbs); } catch { return null; }
	if (!isWithinDir(rootReal, realTarget)) return null; // 符号链接逃逸
	let targetStat;
	try { targetStat = statSync(realTarget); } catch { return null; }
	if (!targetStat.isFile()) return null; // 目录 / FIFO / socket / 设备
	try { accessSync(realTarget, constants.R_OK); } catch { return null; }
	return { relative: rel, previewable: true };
}

/**
 * 从会话事件折叠 `callId → tool/call.name`（issue #60 R14）：结果事件通常不带工具名，
 * 调用方用它在投影前解析"这次调用是什么工具"，避免无名字时从内容猜终止状态。
 * @param {any[]} events 会话原始事件。
 * @returns {Map<string, string>}
 */
export function toolNamesOf(events) {
	const names = new Map();
	for (const event of events ?? []) {
		if (event?.type !== "tool/call") continue;
		const callId = event?.data?.callId;
		const name = event?.data?.name;
		if (typeof callId === "string" && callId !== "" && typeof name === "string" && name !== "") {
			names.set(callId, name);
		}
	}
	return names;
}

/**
 * `tool/result` 的真实调用坐标（issue #60 recheck-4 / R14）：
 * 当前内核把 callId 放在 `message.source.callId`、`message.toolCallId` 或
 * `message.content[].toolCallId`，**不在** `event.data.callId`。统一从这些位置提取，
 * 供摘要 callId、toolNamesOf 关联（history/SSE）与 App 生命周期合并共用。
 * @param {any} event tool/result 事件。
 * @returns {string} callId；无法确定时为空串。
 */
export function toolResultCallIdOf(event) {
	const data = event?.data ?? {};
	const message = data.message;
	const content = Array.isArray(message?.content) ? message.content : [];
	const candidates = [
		data.callId,
		data.toolCallId,
		message?.toolCallId,
		message?.source?.callId,
	];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		candidates.push(block.toolCallId);
		if (Array.isArray(block.content)) {
			for (const inner of block.content) candidates.push(inner?.toolCallId);
		}
	}
	return candidates.find((value) => typeof value === "string" && value !== "") ?? "";
}

/** 工具参数解析（issue #54）：只接受 JSON 对象；非法/非对象一律 fail-open 返回 null。 */
function parseToolArguments(raw) {
	if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
	if (typeof raw !== "string" || raw.trim() === "") return null;
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** 折叠行/字段单行化（换行压成空格，避免破坏卡片布局）。 */
const singleLineText = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

/** 正整数参数（offset/limit）：非正/非整数忽略（fail-open）。 */
const positiveIntArg = (value) =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

/** 按行切分，同时忽略末尾换行产生的空哨兵（与桌面 diff 行数口径一致）。 */
function diffLinesOf(text) {
	if (typeof text !== "string" || text === "") return [];
	const lines = text.split("\n");
	if (text.endsWith("\n")) lines.pop();
	return lines;
}

/**
 * 统一 diff 体积上限保护（issue #54 note 1761）：≤8 KiB 原样返回，超出**整段缺省**并
 * 标记 diffTruncated（不截半段，避免 App 的 diff 解析错位）。
 * @returns {{diff?: string, diffTruncated?: true}}
 */
function boundedDiff(headerLines, bodyLines) {
	const text = `${[...headerLines, ...bodyLines].join("\n")}\n`;
	if (Buffer.byteLength(text, "utf8") > TOOL_CARD_DIFF_MAX_BYTES) return { diffTruncated: true };
	return { diff: text };
}

/** write 的「全新增」统一 diff（display 已派生，不含主机路径）。 */
function addedFileDiff(display, content) {
	const lines = diffLinesOf(content);
	if (lines.length === 0) return {};
	return boundedDiff(
		["--- /dev/null", `+++ b/${display}`, `@@ -0,0 +1,${lines.length} @@`],
		lines.map((line) => `+${line}`),
	);
}

/**
 * edit 的近似统一 diff（issue #54 note 1761 允许近似）：
 * 不做上下文/位置搜索，直接把 old_string 全部列为删除行、new_string 全部列为新增行；
 * `added`/`deleted` 也按行数近似（含省略末尾空行），仅用于折叠行统计。
 */
function editedFileDiff(display, oldText, newText) {
	const oldLines = diffLinesOf(oldText);
	const newLines = diffLinesOf(newText);
	const header = [
		oldLines.length === 0 ? "--- /dev/null" : `--- a/${display}`,
		newLines.length === 0 ? "+++ /dev/null" : `+++ b/${display}`,
		`@@ -1,${oldLines.length} +1,${newLines.length} @@`,
	];
	const body = [
		...oldLines.map((line) => `-${line}`),
		...newLines.map((line) => `+${line}`),
	];
	const bounded = boundedDiff(header, body);
	return {
		...bounded,
		added: newLines.length,
		deleted: oldLines.length,
	};
}

/**
 * `tool/call` 的结构化摘要（issue #54 §2）：从**原始** `data.arguments` 解析，先解析后
 * clamp；路径一律经 `mobileDisplayPath` 派生，**绝不下发绝对路径**。未知工具/非法参数
 * 返回 undefined 或只带 kind/tool 的最小摘要，绝不抛错（fail-open 到通用卡）。
 * @param {unknown} toolName 工具名。
 * @param {unknown} rawArguments 原始 arguments（JSON 字符串或对象）。
 * @param {unknown} cwd 会话工作目录（仅用于 display 派生，不下发）。
 * @returns {object|undefined}
 */
export function toolCallSummaryOf(toolName, rawArguments, cwd) {
	const tool = typeof toolName === "string" ? toolName : "";
	const kind = TOOL_CARD_KIND[tool];
	if (kind === undefined) return undefined;
	const summary = { kind, tool };
	const args = parseToolArguments(rawArguments);
	if (args === null) return summary;
	// 注意（reviewer P1）：`displayOf` 沿用既有 `mobileDisplayPath` → `canonicalWorkspacePath`
	// 派生，可能为对齐 cwd 符号链接别名而对**已给出的绝对路径祖先**做 realpath；那是
	// #54/#60 的 display 语义、语义未改，也不是 #67 新增的探测面。issue #67 的
	// `previewTargetOf` 判定本身对 cwd 外绝对路径零 fs 探测（见其头注释）。
	const displayOf = (value) => {
		if (typeof value !== "string" || value.trim() === "") return undefined;
		return clampText(mobileDisplayPath(value, cwd), 300);
	};
	const toolFilePath = displayOf(args.file_path ?? args.filePath);
	// issue #67：仅 read/write/edit/read_image 的原始路径参与可预览判定；两字段严格同现/同缺。
	// 其它工具即便参数里带了 file_path 也不做任何 fs 探测（grep/glob 的 path 不扩到本能力）。
	const preview = tool === "read" || tool === "write" || tool === "edit" || tool === "read_image"
		? previewTargetOf(args.file_path ?? args.filePath, cwd)
		: null;
	switch (tool) {
		case "bash":
		case "pwsh": {
			if (typeof args.command === "string" && args.command.trim() !== "") {
				summary.command = clampText(singleLineText(args.command), 200);
			}
			const workdir = displayOf(args.workdir);
			if (workdir !== undefined) summary.workdir = workdir;
			if (args.run_in_background === true) summary.background = true;
			if (typeof args.description === "string" && args.description.trim() !== "") {
				summary.description = clampText(singleLineText(args.description), 120);
			}
			break;
		}
		case "read": {
			if (toolFilePath !== undefined) summary.filePath = toolFilePath;
			if (preview !== null) Object.assign(summary, preview);
			const offset = positiveIntArg(args.offset);
			if (offset !== undefined) summary.offset = offset;
			const limit = positiveIntArg(args.limit);
			if (limit !== undefined) summary.limit = limit;
			break;
		}
		case "write": {
			if (toolFilePath !== undefined) summary.filePath = toolFilePath;
			if (preview !== null) Object.assign(summary, preview);
			if (typeof args.content === "string") {
				// 与桌面 `NKB` 同口径：UTF-16 code unit 长度 / 1024 向上取整。
				summary.sizeKb = Math.ceil(args.content.length / 1024);
				if (toolFilePath !== undefined) {
					Object.assign(summary, addedFileDiff(toolFilePath, args.content));
				}
			}
			break;
		}
		case "edit": {
			if (toolFilePath !== undefined) summary.filePath = toolFilePath;
			if (preview !== null) Object.assign(summary, preview);
			const oldText = typeof args.old_string === "string" ? args.old_string : typeof args.oldString === "string" ? args.oldString : "";
			const newText = typeof args.new_string === "string" ? args.new_string : typeof args.newString === "string" ? args.newString : "";
			summary.sizeKb = Math.ceil((oldText.length + newText.length) / 1024);
			if (toolFilePath !== undefined) {
				Object.assign(summary, editedFileDiff(toolFilePath, oldText, newText));
			} else {
				summary.added = diffLinesOf(newText).length;
				summary.deleted = diffLinesOf(oldText).length;
			}
			break;
		}
		case "grep":
		case "glob": {
			if (typeof args.pattern === "string" && args.pattern.trim() !== "") {
				summary.pattern = clampText(singleLineText(args.pattern), 200);
			}
			const searchPath = displayOf(args.path);
			if (searchPath !== undefined) summary.path = searchPath;
			if (tool === "grep" && typeof args.include === "string" && args.include.trim() !== "") {
				summary.include = clampText(singleLineText(args.include), 200);
			}
			break;
		}
		case "web_fetch": {
			if (typeof args.url === "string" && args.url.trim() !== "") summary.url = clampText(args.url.trim(), 500);
			break;
		}
		case "web_search": {
			const first = Array.isArray(args.queries) ? args.queries.find((value) => typeof value === "string" && value.trim() !== "") : undefined;
			if (typeof first === "string") summary.query = clampText(singleLineText(first), 200);
			break;
		}
		case "read_image": {
			if (toolFilePath !== undefined) summary.filePath = toolFilePath;
			if (preview !== null) Object.assign(summary, preview);
			break;
		}
		case "todo_write": {
			// issue #66（契约 §1.2）：`todos` 必须是数组；非数组不猜，只回 kind/tool（App 回退通用卡）。
			// 空数组是合法快照（可渲染 0 项）；status 不在宿主枚举内一律归 pending，
			// counts 恒带三键且由**归一后**的 items 统计（三项和 = items.length）。
			// R2（评审）：与 App 逐项降级口径一致——非对象 / content 非 string 的元素直接跳过
			// （App 会丢弃它们），counts 只统计保留下来的 items，避免折叠行「N 项任务」与展开
			// 清单的项数/完成数对不上（此前 map 会把 42/"x" 变成空 content 的伪 item）。
			if (!Array.isArray(args.todos)) break;
			const items = [];
			for (const todo of args.todos) {
				if (items.length >= TOOL_CARD_MAX_TODO_ITEMS) break;
				if (!todo || typeof todo !== "object" || typeof todo.content !== "string") continue;
				items.push({
					content: clampText(singleLineText(todo.content), TOOL_CARD_MAX_TODO_CONTENT),
					status: TOOL_CARD_TODO_STATUSES.includes(todo.status) ? todo.status : "pending",
				});
			}
			const counts = { pending: 0, inProgress: 0, completed: 0 };
			for (const item of items) {
				if (item.status === "in_progress") counts.inProgress++;
				else if (item.status === "completed") counts.completed++;
				else counts.pending++;
			}
			summary.items = items;
			summary.counts = counts;
			break;
		}
		case "ask_user_question": {
			// issue #66（契约 §1.2）：questions 非数组/无有效题 → 只回 kind/tool（不可渲染）。
			// `question` 是渲染必需字段，缺失/空白的题整题丢弃；`id` 是 App 关联"待答"的
			// 唯一依据，必须保留（只 clamp，不做单行化，保证与 tool/result 回放的 echo 一致）。
			if (!Array.isArray(args.questions)) break;
			const questions = [];
			for (const raw of args.questions) {
				if (questions.length >= TOOL_CARD_MAX_QUESTIONS) break;
				if (!raw || typeof raw !== "object") continue;
				// 契约要求 question 必须是字符串；非字符串/空白一律整题丢弃。
				const questionText = typeof raw.question === "string" ? singleLineText(raw.question) : "";
				if (questionText === "") continue;
				const entry = { question: clampText(questionText, TOOL_CARD_MAX_QUESTION_TEXT) };
				if (typeof raw.id === "string" && raw.id.trim() !== "") entry.id = clampText(raw.id, TOOL_CARD_MAX_QUESTION_ID);
				const header = typeof raw.header === "string" ? singleLineText(raw.header) : "";
				if (header !== "") entry.header = clampText(header, TOOL_CARD_MAX_QUESTION_HEADER);
				if (Array.isArray(raw.options)) {
					const options = [];
					for (const rawOption of raw.options) {
						if (options.length >= TOOL_CARD_MAX_QUESTION_OPTIONS) break;
						if (!rawOption || typeof rawOption !== "object") continue;
						const label = typeof rawOption.label === "string" ? singleLineText(rawOption.label) : "";
						if (label === "") continue; // 无 label 的 option 逐项丢弃
						const option = { label: clampText(label, TOOL_CARD_MAX_OPTION_LABEL) };
						const description = typeof rawOption.description === "string" ? singleLineText(rawOption.description) : "";
						if (description !== "") option.description = clampText(description, TOOL_CARD_MAX_OPTION_DESCRIPTION);
						options.push(option);
					}
					// 处理后为空 → 不下发该字段（契约 §1.2）。
					if (options.length > 0) entry.options = options;
				}
				// 宿主参数是 snake_case 的 multi_select；同时接受 camelCase（两种形状都只认 true）。
				if (raw.multi_select === true || raw.multiSelect === true) entry.multiSelect = true;
				questions.push(entry);
			}
			if (questions.length > 0) summary.questions = questions;
			break;
		}
		case "skill": {
			// issue #66（契约 §1.2）：只下发 skill 名；resourceBase/provider/content 等一律不带。
			if (typeof args.name === "string" && args.name.trim() !== "") {
				summary.name = clampText(args.name, TOOL_CARD_MAX_SKILL_NAME);
			}
			break;
		}
	}
	return summary;
}

/**
 * PTC 子调用事件类型（issue #68）：`run_code` 内被调度工具的执行前/落定事件。
 * 两个类型共用同一投影分支，App 以 `callId` 合并 start→result。
 */
const PTC_DISPATCH_EVENT_TYPES = Object.freeze(["tool/ptc-dispatch-start", "tool/ptc-dispatch"]);
/** 是否为 PTC 子调用事件（投影/接线共用判据，避免两处分叉）。 */
function isPtcDispatchEvent(event) {
	return event !== null && typeof event === "object" && PTC_DISPATCH_EVENT_TYPES.includes(event.type);
}

/** PTC 事件 id 防御：非空字符串且 ≤300 才接受；非法 → undefined（整条投影降级为无 data）。 */
function ptcIdOf(value) {
	return typeof value === "string" && value.length > 0 && value.length <= PTC_MAX_ID_LENGTH ? value : undefined;
}

/**
 * L2-2：PTC `text`/`error` 只接受安全码语法（`FS_NOT_FOUND`/`EACCES`/`FsError`/
 * `ToolArgsError` 等）；任意自由文本（路径/栈/注入字符）一律拒绝。
 */
// 注意：不用 `$`（JS 的 `$` 会放过末尾换行），用否定任意字符收尾；且**不 trim**——含
// 空格/换行/制表符的原串一律不是安全码（L2-8 严格验证）。
const PTC_SAFE_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}(?![\s\S])/;
function ptcSafeCodeOf(value) {
	return typeof value === "string" && PTC_SAFE_CODE_PATTERN.test(value)
		? value
		: undefined;
}

/** http(s) URL 在路径脱敏时先整体占位保护（URL 不是主机路径，不得被改写）。 */
const PTC_SCRUB_URL_PATTERN = /\bhttps?:\/\/[^\s"'`)\]]+/gi;

/**
 * 路径 token 的 basename：去掉尾部 `/`/`\`，取最后一个非空段（Windows/POSIX/file URL 通用）。
 */
function ptcBasenameOfPathToken(token) {
	const clean = String(token).replace(/[\\/]+$/, "");
	const segments = clean.split(/[\\/]+/).filter((segment) => segment !== "" && segment !== "file:");
	return segments[segments.length - 1];
}

/**
 * L2-1/L2-7：PTC summary 自由文本（command/description）的主机路径脱敏。
 * - 先保护 `http(s)://` URL（URL 不是主机路径，原样保留）；
 * - 已知根前缀（cwd / cwd realpath / homedir，先长后短）→ `.` / `~`；
 * - 引用段 `"..."`/`'...'`：内容为绝对路径（POSIX/Windows/file://）→ 整体 `…/<basename>`，
 *   保留引号；引用段内是 URL 或非路径内容则原样；
 * - 剩余绝对路径 token（含反斜杠转义空格，如 `/home/a\ b/c`）→ `…/<basename>`；
 * - 结构字段 filePath/workdir/path 已由 mobileDisplayPath 派生，不经此函数。
 */
function ptcScrubPathsOf(value, cwd) {
	if (typeof value !== "string" || value === "") return value;
	const urls = [];
	let text = value.replace(PTC_SCRUB_URL_PATTERN, (match) => {
		const token = `\u0000PTcurl${urls.length}\u0000`;
		urls.push(match);
		return token;
	});
	const home = homedir();
	const prefixes = [];
	for (const prefix of [cwd, ...(typeof cwd === "string" && cwd !== "" ? [(() => {
		try {
			return realpathSync(cwd);
		} catch {
			return undefined;
		}
	})()] : []), home]) {
		if (typeof prefix === "string" && prefix.length > 1 && prefix !== "/") prefixes.push(prefix);
	}
	prefixes.sort((a, b) => b.length - a.length);
	const seen = new Set();
	for (const prefix of prefixes) {
		if (seen.has(prefix)) continue;
		seen.add(prefix);
		const replacement = prefix === home ? "~" : ".";
		const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		// 仅替换作为路径起始出现的前缀（前一个字符不是路径字符），避免误伤子串。
		text = text.replace(
			new RegExp(`(^|[\\s"'\`(=,;:])${escaped}(?=$|[\\\\/\\s"'\`)\\]}])`, "g"),
			(_match, lead) => `${lead}${replacement}`,
		);
	}
	// L2-7：引用段整体处理（含空格的绝对路径不再被空格截断而残留层级）。
	text = text.replace(/(["'])((?:(?!\1)[\s\S])*)\1/g, (match, quote, inner) => {
		const trimmed = inner.trim();
		if (trimmed === "" || /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) return match; // URL/占位符/空串不动
		const absolute = /^(?:file:\/\/\/|[A-Za-z]:[\\/]|[\\/])/.test(trimmed);
		if (!absolute) return match;
		const base = ptcBasenameOfPathToken(trimmed);
		return base === undefined || base === "" ? match : `${quote}…/${base}${quote}`;
	});
	// 剩余绝对路径 token：允许反斜杠转义空格（`\ `），按整体取 basename，不保留主机层级。
	text = text.replace(
		/(?:file:\/\/\/(?:[^\s"'`)\],;\\]|\\.)+)|(?<![A-Za-z0-9_…])[A-Za-z]:[\\/](?:[^\s"'`)\],;\\]|\\.)+|(?<![\w.~…])[/](?:[^\s"'`)\],;\\]|\\.)+/g,
		(match) => {
			const base = ptcBasenameOfPathToken(match);
			return base === undefined || base === "" ? match : `…/${base}`;
		},
	);
	return text.replace(/\u0000PTcurl(\d+)\u0000/g, (_match, index) => urls[Number(index)]);
}

/**
 * 50 子调用预算（issue #68 契约 §1.6）：`/history` 每响应一个、SSE 每会话一个。
 * `roots` 按 rootCallId 分组（缺省根用空串），组内 `seen` 按 callId 去重计数。
 * 同一 callId 的 start/result 共享 1 个名额；预算不持久化，也不是新事实源。
 * @returns {{roots: Map<string, {seen: Set<string>, noticeSent: boolean}>}}
 */
export function createPtcBudget() {
	return { roots: new Map() };
}

/**
 * 50 上限 gate（issue #68 契约 §1.6）：`"full"` 正常投影；`"notice"` 超限时每个
 * 计数作用域只发一条最小截断信号；`"drop"` 其余超限事件只留 `{seq,type}`。
 * 无 budget（纯函数测试模式）永不截断。
 * @param {{roots: Map}|undefined} budget
 * @param {unknown} data 原始 PTC 事件 data。
 * @returns {"full" | "notice" | "drop"}
 */
export function ptcGateOf(budget, data) {
	if (!budget || !(budget.roots instanceof Map)) return "full";
	const callId = data?.subCallId;
	// 非法 id 在 ptcProjectionOf 已整条降级；这里不计数，避免坏数据污染预算。
	if (typeof callId !== "string" || callId === "") return "full";
	const rootKey = ptcIdOf(data?.rootCallId) ?? "";
	let state = budget.roots.get(rootKey);
	if (state === undefined) {
		state = { seen: new Set(), noticeSent: false };
		budget.roots.set(rootKey, state);
		// L2-5：有界 FIFO——按插入序逐出最旧 root，不做触碰刷新，仅作内存上界。
		if (budget.roots.size > 1000) budget.roots.delete(budget.roots.keys().next().value);
	}
	if (state.seen.has(callId)) return "full";
	if (state.seen.size < PTC_MAX_SUBCALLS) {
		state.seen.add(callId);
		return "full";
	}
	if (!state.noticeSent) {
		state.noticeSent = true;
		return "notice";
	}
	return "drop";
}

/**
 * PTC 子调用的折叠行摘要（issue #68 契约 §1.4）：复用 `toolCallSummaryOf` 的安全
 * display 摘要（路径已由 `mobileDisplayPath` 派生，绝不下发绝对路径），按 App
 * 折叠行白名单裁剪后限制 2KiB；超预算整份降级为 `{kind, tool}`，绝不抛错。
 * 明确丢弃仅为二级详情设计的 `diff`/`diffTruncated`/`relative`/`previewable`。
 */
function ptcSummaryOf(name, rawArguments, cwd) {
	const full = toolCallSummaryOf(name, rawArguments, cwd);
	if (full === undefined) return undefined;
	const compact = { kind: full.kind, tool: full.tool };
	const whitelist = {
		command: ["command", "workdir", "background", "description"],
		file: ["filePath", "offset", "limit", "sizeKb", "added", "deleted"],
		search: ["pattern", "path", "include"],
		web: ["url", "query"],
		image: ["filePath"],
		todo: ["items", "counts"],
		question: ["questions"],
		skill: ["name"],
	}[full.kind];
	for (const key of whitelist ?? []) {
		if (full[key] !== undefined) compact[key] = full[key];
	}
	// L2-1：command/description 是自由文本（可能夹带主机绝对路径），PTC 专属脱敏；
	// 结构字段 filePath/workdir/path 已由 mobileDisplayPath 派生，不在此重复处理。
	for (const key of ["command", "description"]) {
		if (typeof compact[key] === "string") compact[key] = ptcScrubPathsOf(compact[key], cwd);
	}
	let bytes;
	try {
		bytes = Buffer.byteLength(JSON.stringify(compact), "utf8");
	} catch {
		bytes = Number.POSITIVE_INFINITY;
	}
	return bytes <= PTC_MAX_SUMMARY_BYTES ? compact : { kind: full.kind, tool: full.tool };
}

/**
 * 失败子调用的安全 `text`（issue #68 契约 §1.5，lead 裁定 L1）：
 * **只**取安全错误码 —— `error.code` 优先、缺失时 `error.name`，各自 clamp ≤120；
 * **绝不**使用 `content`/`arguments`/`meta`/`error.reason`（真实夹具的失败 content
 * 含绝对工作目录路径）。两人都缺 → 省略 text。
 */
function ptcFailureTextOf(data) {
	const error = data?.error;
	const err = error !== null && typeof error === "object" && !Array.isArray(error) ? error : undefined;
	const raw = ptcSafeCodeOf(err?.code) ?? ptcSafeCodeOf(err?.name);
	return raw === undefined ? undefined : clampText(raw, 500);
}

/** PTC 失败事件的 error 白名单（issue #68 契约 §1.3/D5）：只下发 name+code，无 reason。 */
function ptcErrorOf(data) {
	const error = data?.error;
	const err = error !== null && typeof error === "object" && !Array.isArray(error) ? error : undefined;
	const name = ptcSafeCodeOf(err?.name);
	const code = ptcSafeCodeOf(err?.code);
	// L2-2：name 与 code 都必须合法才整对象下发；任一不合法（路径/注入字符）→ 省略。
	return name === undefined || code === undefined
		? undefined
		: { name: clampText(name, 120), code: clampText(code, 120) };
}

/**
 * PTC 事件的 turn/step 派生（issue #68 契约 §1.7）：内核 PTC data 不带位置，
 * 由原始会话事件（含被 timeline 过滤的 `step/start`）扫描到目标 seq 为止。
 * 派生不到就省略，**禁止用 0 伪造**；App 不依赖该字段排序。
 * @param {unknown} events 原始会话事件数组。
 * @param {unknown} seq 目标事件 seq。
 * @returns {{turn?: number, step?: number}}
 */
function ptcLocationOf(events, seq) {
	if (!Array.isArray(events) || !Number.isSafeInteger(seq)) return {};
	let turn;
	let step;
	for (const event of events) {
		if (Number.isSafeInteger(event?.seq) && event.seq > seq) break;
		if (event?.type === "turn/start" && Number.isSafeInteger(event?.data?.turn)) {
			turn = event.data.turn;
			step = undefined;
		} else if (event?.type === "step/start" && Number.isSafeInteger(event?.data?.step)) {
			step = event.data.step;
		}
	}
	return {
		...(turn === undefined || turn < 1 ? {} : { turn }),
		...(step === undefined || step < 0 ? {} : { step }),
	};
}

/**
 * PTC 子调用事件投影（issue #68 契约 §1.3）：start → `status:"running"`，
 * result → `status:"success"|"failed"` + `isError`；同一 `callId` 原地更新由 App 负责。
 * - `summary` 来自本事件自己的 `arguments`（安全 display，≤2KiB）；
 * - `text` **仅失败结果**、只含安全错误码（L1）；
 * - 永不下发 `arguments` 原文 / `meta` / `content` / `images` / `error.reason`；
 * - id 缺失/非法 → `{seq,type}`（事件仍在，无 data）；50 超限见 ptcGateOf。
 * @param {{seq:unknown, type:string, data:unknown}} event
 * @param {{cwd?:unknown, turn?:unknown, step?:unknown, ptcBudget?:unknown}} options
 * @returns {{seq: unknown, type: string, data?: object}}
 */
function ptcProjectionOf(event, options = {}) {
	const { seq, type } = event;
	const data = event.data;
	if (data === null || typeof data !== "object" || Array.isArray(data)) return { seq, type };
	const callId = ptcIdOf(data.subCallId);
	const parentCallId = ptcIdOf(data.parentCallId);
	if (callId === undefined || parentCallId === undefined) return { seq, type };
	const isStart = type === "tool/ptc-dispatch-start";
	const isError = isStart ? false : data.isError === true;
	const status = isStart ? "running" : isError ? "failed" : "success";
	const gate = ptcGateOf(options.ptcBudget, data);
	if (gate === "drop") return { seq, type };
	const rootCallId = ptcIdOf(data.rootCallId);
	const name = typeof data.name === "string" && data.name.trim() !== "" ? clampText(data.name, 120) : undefined;
	const turn = Number.isSafeInteger(options.turn) && options.turn >= 1 ? options.turn : undefined;
	const step = Number.isSafeInteger(options.step) && options.step >= 0 ? options.step : undefined;
	const base = {
		...(turn === undefined ? {} : { turn }),
		...(step === undefined ? {} : { step }),
		...(rootCallId === undefined ? {} : { rootCallId }),
		parentCallId,
		callId,
		...(name === undefined ? {} : { name }),
		status,
	};
	// L2-3：截断通知单独构造，**不展开**含 turn/step 的 base；
	// 只保留 rootCallId?/parentCallId/callId/name?/status + truncated。
	if (gate === "notice") {
		return {
			seq,
			type,
			data: {
				...(rootCallId === undefined ? {} : { rootCallId }),
				parentCallId,
				callId,
				...(name === undefined ? {} : { name }),
				status,
				truncated: true,
			},
		};
	}
	const summary = ptcSummaryOf(data.name, data.arguments, options.cwd);
	if (isStart) {
		return { seq, type, data: { ...base, ...(summary === undefined ? {} : { summary }) } };
	}
	const text = isError ? ptcFailureTextOf(data) : undefined;
	const error = isError ? ptcErrorOf(data) : undefined;
	return {
		seq,
		type,
		data: {
			...base,
			...(summary === undefined ? {} : { summary }),
			...(text === undefined || text === "" ? {} : { text }),
			isError,
			...(error === undefined ? {} : { error }),
		},
	};
}

/**
 * 宿主的命令终止 trailer：`[exit code: N]` / `[killed by signal: X]` / `[stopped: …]`。
 *
 * issue #60 R13：这些标记由 bash/pwsh 在结果**末尾**追加；stdout 正文可能碰巧包含同样的
 * 字符串。因此只接受**最后一条**且其后仅剩空白（换行）的标记；signal/stopped/exit 三者
 * 互斥，按宿主追加顺序取最后一条（signal 优先于 stopped，二者都优先于 exit）。
 * @param {string} text 未 clamp 的结果文本。
 * @returns {{kind: "exit", exitCode: number} | {kind: "signal", signal: string} | {kind: "stopped", stopped: string} | null}
 */
function terminalTrailerOf(text) {
	if (typeof text !== "string" || text === "") return null;
	const pattern = /\[(exit code: (-?\d+)|killed by signal: ([^\]\n]+)|stopped: ([^\]\n]+))\]/g;
	let last = null;
	let match;
	while ((match = pattern.exec(text)) !== null) last = match;
	if (last === null) return null;
	// marker 必须位于结果末尾（允许尾随空白/换行）；正文中间的类似文本一律不算。
	if (text.slice(last.index + last[0].length).trim() !== "") return null;
	if (matchPrefixSignal(last[3])) return { kind: "signal", signal: clampText(last[3].trim(), 40) };
	if (matchPrefixStopped(last[4])) return { kind: "stopped", stopped: clampText(last[4].trim(), 120) };
	return { kind: "exit", exitCode: Number(last[2]) };
}

const matchPrefixSignal = (value) => typeof value === "string" && value !== "";
const matchPrefixStopped = (value) => typeof value === "string" && value !== "";

/**
 * `tool/result` 的结构化摘要（issue #54 §3）：只从结果**文本标记**与宿主 `meta` 解析，
 * 解析不到就缺省（不猜）。exit/signal 标记只由 bash/pwsh 输出；grep/glob 的匹配总数优先
 * 取 `meta.total`（宿主 presentationMeta），缺失时按结果文本的稳定句式解析。
 * @param {unknown} toolName 工具名（可为空：结果事件常不带名字）。
 * @param {unknown} rawResultText 未 clamp 的结果文本。
 * @param {unknown} meta 宿主 tool/result 的 presentationMeta（不透传给 App）。
 * @returns {object|undefined}
 */
export function toolResultSummaryOf(toolName, rawResultText, meta) {
	const summary = {};
	const text = typeof rawResultText === "string" ? rawResultText : "";
	const tool = typeof toolName === "string" ? toolName : "";
	// issue #60 R14：终止状态只对**已确定是 bash/pwsh** 的结果下发；无工具名时不得从内容猜
	// （调用方应按 callId→tool/call.name 关联后再传 resolvedToolName）。
	if (tool === "bash" || tool === "pwsh") {
		// issue #60 R13：只认宿主在**结果末尾**追加的终止 trailer，且取最后一条；
		// stdout 里碰巧出现的 `[exit code: N]` 不得覆盖真实终止状态。
		const trailer = terminalTrailerOf(text);
		if (trailer?.kind === "exit") summary.exitCode = trailer.exitCode;
		else if (trailer?.kind === "signal") summary.signal = trailer.signal;
		else if (trailer?.kind === "stopped") summary.stopped = trailer.stopped;
	}
	// issue #66（契约 §1.3）：只有确定是 ask_user_question 才回放 answers；结果文本缺失/
	// 非 JSON/pending 形状一律缺省，绝不从文本猜（名字由调用方按 callId→name 解析后传入）。
	if (tool === "ask_user_question") {
		const answers = answerSummaryOf(text);
		if (answers !== undefined) summary.answers = answers;
	}
	const metaShape = meta && typeof meta === "object" ? meta.shape : undefined;
	const searchShaped = metaShape === "matches" || metaShape === "paths";
	const searchTool = tool === "grep" || tool === "glob";
	if (searchShaped || searchTool || tool === "") {
		const metaTotal = meta && typeof meta === "object" && Number.isSafeInteger(meta.total) ? meta.total : undefined;
		if (metaTotal !== undefined && metaTotal >= 0) {
			summary.resultCount = metaTotal;
		} else if (searchTool || searchShaped || tool === "") {
			const count = parseSearchResultCount(text, tool);
			if (count !== undefined) summary.resultCount = count;
		}
	}
	return Object.keys(summary).length > 0 ? summary : undefined;
}

/**
 * `ask_user_question` 结果文本 → `answers` 只读回放（issue #66 契约 §1.3）。
 *
 * 宿主 `render` 把结果 value 原样 `JSON.stringify`：成功批次是
 * `{answers:[{id,selected,custom?}]}`，超时 pending 是 `{pending:true,callId,message}`。
 * 只认 JSON 对象里的 `answers` 数组；无效 answer 项（缺/空 id）逐项丢弃，
 * 最终没有有效项或形状不符时返回 undefined（调用方缺省，不猜）。
 * @param {string} text 未 clamp 的结果文本。
 * @returns {{questionId: string, values: string[]}[]|undefined}
 */
function answerSummaryOf(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.answers)) return undefined;
	const answers = [];
	for (const raw of parsed.answers) {
		if (answers.length >= TOOL_CARD_MAX_ANSWER_ITEMS) break;
		if (!raw || typeof raw !== "object") continue;
		// questionId 是 App 关联「这道题答了什么」的唯一键；缺失/空白的项无法回放，丢弃。
		if (typeof raw.id !== "string" || raw.id.trim() === "") continue;
		const values = [];
		if (Array.isArray(raw.selected)) {
			for (const selected of raw.selected) {
				if (values.length >= TOOL_CARD_MAX_ANSWER_VALUES) break;
				if (typeof selected !== "string") continue;
				values.push(clampText(selected, TOOL_CARD_MAX_ANSWER_TEXT));
			}
		}
		// 自定义答案与选项 label 同列回放：追加在 values 末尾（自定义答案在语义上是最后一项）。
		if (values.length < TOOL_CARD_MAX_ANSWER_VALUES && typeof raw.custom === "string" && raw.custom.trim() !== "") {
			values.push(clampText(raw.custom, TOOL_CARD_MAX_ANSWER_TEXT));
		}
		answers.push({ questionId: clampText(raw.id, TOOL_CARD_MAX_QUESTION_ID), values });
	}
	return answers.length > 0 ? answers : undefined;
}

/** 从 grep/glob 的结果文本解析匹配总数；解析不到返回 undefined（不猜）。 */
function parseSearchResultCount(text, tool) {
	if (text === "") return undefined;
	const found = /(?:^|\n)Found (\d+)(?: of (\d+))? match(?:es)?(?:\n|$)/.exec(text);
	if (found) return Number(found[2] ?? found[1]);
	if (/^No matches found\b/.test(text)) return 0;
	const showing = /\(Showing \d+ of (\d+) paths/.exec(text);
	if (showing) return Number(showing[1]);
	if (/^No files found\b/.test(text)) return 0;
	// glob 在 cap 内直接输出路径列表（每行一条）；仅当工具名已知且没有分页/落盘提示时计数。
	if (tool === "glob" && !text.includes("(Showing") && !text.includes("Full sorted result")) {
		const count = text.split("\n").filter((line) => line.trim() !== "").length;
		return count > 0 ? count : undefined;
	}
	return undefined;
}

/**
 * 单轮轮末信号（`turn/end` 的 `tail`）；无任何产出物时返回 null（字段不出现）。
 * @param {any[]} events 会话原始事件（含被移动时间线过滤的 `workspace/changes`）。
 * @param {unknown} turn 轮号。
 * @returns {{changes: boolean, presented: boolean} | null}
 */
export function turnTailOf(events, turn) {
	if (!Number.isSafeInteger(turn) || turn < 1) return null;
	let changes = false;
	let presented = false;
	for (const event of events ?? []) {
		const eventTurn = event?.data?.turn;
		if (Number(eventTurn) !== turn) continue;
		if (event?.type === "workspace/changes") changes = true;
		else if (event?.type === "deliverables/presented" && Array.isArray(event?.data?.files) && event.data.files.length > 0) presented = true;
	}
	if (!changes && !presented) return null;
	return { changes, presented };
}

/**
 * `/history` 响应增量 `turnTails`（§6.20）：**单次遍历**已加载事件得出，不调用宿主服务；
 * 只包含有产出物的轮次。key 为轮号字符串。
 * @param {any[]} events 会话原始事件。
 * @returns {Record<string, {changes: boolean, presented: boolean}>}
 */
export function turnTailsOf(events) {
	const flags = new Map();
	for (const event of events ?? []) {
		const turn = event?.data?.turn;
		if (!Number.isSafeInteger(turn) || turn < 1) continue;
		if (event?.type === "workspace/changes") {
			const tail = flags.get(turn) ?? { changes: false, presented: false };
			tail.changes = true;
			flags.set(turn, tail);
		} else if (event?.type === "deliverables/presented" && Array.isArray(event?.data?.files) && event.data.files.length > 0) {
			const tail = flags.get(turn) ?? { changes: false, presented: false };
			tail.presented = true;
			flags.set(turn, tail);
		}
	}
	const out = {};
	for (const turn of [...flags.keys()].sort((a, b) => a - b)) out[String(turn)] = flags.get(turn);
	return out;
}

/**
 * 把宿主 `workspaceChanges.diff()` 的 hunks 渲染成统一 diff 文本（§6.22），供 App 的
 * `GitFileViewer` 差异模式直接消费。按**行边界**截断到体积上限，避免切断一行导致解析错位。
 * @param {any} diff 宿主返回的对比结果（text 形态）。
 * @returns {{text: string, truncated: boolean}}
 */
export function renderUnifiedDiffText(diff, displayOverride) {
	// issue #60 R05：展示值必须由调用方用 mobileDisplayPath 重派生后传入；未传时退回
	// 宿主 display/路径的 basename，绝不把可拼接的绝对路径写进 diff 标头。
	const display = typeof displayOverride === "string" && displayOverride !== ""
		? displayOverride
		: posixBasenameOf(diff?.path ?? diff?.display);
	const lines = [
		diff?.before === false ? "--- /dev/null" : `--- a/${display}`,
		diff?.after === false ? "+++ /dev/null" : `+++ b/${display}`,
	];
	for (const hunk of Array.isArray(diff?.hunks) ? diff.hunks : []) {
		if (!hunk) continue;
		const oldStart = Number.isSafeInteger(hunk.oldStart) ? hunk.oldStart : 0;
		const oldLines = Number.isSafeInteger(hunk.oldLines) ? hunk.oldLines : 0;
		const newStart = Number.isSafeInteger(hunk.newStart) ? hunk.newStart : 0;
		const newLines = Number.isSafeInteger(hunk.newLines) ? hunk.newLines : 0;
		lines.push(`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`);
		for (const line of Array.isArray(hunk.lines) ? hunk.lines : []) lines.push(String(line));
	}
	let text = `${lines.join("\n")}\n`;
	if (Buffer.byteLength(text, "utf8") <= TURN_TAIL_DIFF_MAX_BYTES) return { text, truncated: false };
	const kept = [];
	let used = 0;
	for (const line of lines) {
		const cost = Buffer.byteLength(line, "utf8") + 1;
		if (used + cost > TURN_TAIL_DIFF_MAX_BYTES) break;
		kept.push(line);
		used += cost;
	}
	return { text: kept.length ? `${kept.join("\n")}\n` : "", truncated: true };
}

/**
 * 事件时间戳（issue #52，docs/03-api.md §6.20）：只接受 SessionEvent.time 里
 * **有限非负数字**的 Unix 毫秒值，其余（缺失/字符串/NaN/负数）一律不下发——
 * App 不得用本地接收时间推算耗时，因此宁缺毋滥。
 */
function eventTimeOf(event) {
	const time = event?.time;
	return typeof time === "number" && Number.isSafeInteger(time) && time >= 0 ? time : undefined;
}

/**
 * 把 SessionEvent 转成移动端摘要（docs/03-api.md §3.6）。
 * 返回 { seq, type, time?, data?, detail? }；未识别类型保留 type/seq，详情按需读取。
 * v3.3（issue #52）：顶层 `time` 为所有时间线事件摘要的增量字段（只增不改），
 * 供 App 计算轮次/过程组用时；旧字段形状不变。
 */
function summarizeEventCore(event, options = {}) {
	const summary = summarizeEventCoreBody(event, options);
	const time = eventTimeOf(event);
	return time === undefined ? summary : { ...summary, time };
}

/** summarizeEventCore 的原有逐类型摘要实现（issue #52 起由上面的包装补顶层 time）。 */
function summarizeEventCoreBody(event, options = {}) {
	const { seq, type, data } = event;
	// review：内核实参可能缺 data（防御，避免 TypeError 打崩事件发射器）
	if (data === undefined) return { seq, type };
	switch (type) {
		case "user/message": {
			const message = data;
			const images = imagesOf(message.content);
			const files = [...filesOfNested(message.content), ...filesOfNested(data.files, true)];
			return {
				seq,
				type,
				data: {
					messageId: message.id,
					// v3.0.0(热修 07)：user 摘要文本不再掺「[图片]」占位——图片由 images[] 图卡渲染，
					// 客户端不再需要剥离占位（剥离会误删用户手打的 [图片]，见 Codex review）。
					text: clampText(blocksToText(message.content, { imagePlaceholder: false }), 2000),
					// v3.1.4（issue #12）：来源标记——内核 `createUserMessage({ source })` 区分
					// 真人发言（kind: "user"）与系统注入（plugin / agent-instructions / tool / …）。
					// App 据此把注入渲染成**可折叠块**，而不是当普通气泡铺满屏幕；
					// 旧内核无 source 时不下发该字段，App 退回关键词启发式。
					...(typeof message.source?.kind === "string" && message.source.kind !== ""
						? { sourceKind: message.source.kind }
						: {}),
					...(images.length ? { images } : {}),
					...(files.length ? { files } : {}),
				},
			};
		}
		case "assistant/message": {
			const message = data.message;
			// review：深层字段缺失守卫（message 缺失时返回空摘要而非 TypeError）
			if (!message || typeof message !== "object") return { seq, type };
			// v3.0.0(版本二)：嵌套收集——tool-result 内的图片块（read_image 等工具结果）也要带出
			const images = imagesOfNested(message.content);
			// 需求变更（issue #1）：assistant 产出文件的元数据不再下发——时间线不提供该下载入口。
			// 用户自己的附件仍走 user/message 分支的 files（保留）。
			// 思维链正文：下发给移动端做可折叠「思维链」块（空则不发送该字段）
			const reasoning = reasoningText(message.content);
			return {
				seq,
				type,
				data: {
					turn: data.turn,
					step: data.step,
					// messageId 供消息反馈（👍/👎，对齐 PC 端 messageFeedback 服务）
					messageId: message.id,
					text: clampText(blocksToText(message.content), 20000),
					reasoningChars: reasoningChars(message.content),
					...(reasoning === "" ? {} : { reasoning: clampText(reasoning, 20000) }),
					...(images.length ? { images } : {}),
					...(data.usage === void 0 ? {} : { usage: data.usage }),
				},
			};
		}
		case "assistant/chunk":
		case "assistant/live-chunk": {
			const chunk = data.chunk;
			if (!chunk || typeof chunk !== "object") return { seq, type };
			if (chunk.type === "text-delta") return { seq, type, data: { turn: data.turn, step: data.step, text: clampText(chunk.text, 4000) } };
			if (chunk.type === "reasoning-delta") return { seq, type, data: { turn: data.turn, step: data.step, reasoning: true, text: clampText(chunk.text, 4000) } };
			if (chunk.type === "tool-call-delta") return {
				seq,
				type,
				data: {
					turn: data.turn,
					step: data.step,
					callId: chunk.callId ?? chunk.toolCallId ?? chunk.id ?? data.callId,
					toolCall: chunk.name ?? "",
					argumentsDelta: clampText(String(chunk.argumentsDelta ?? ""), 2000),
				},
			};
			return { seq, type, data: null }; // block-start/block-end/usage/finish：前端忽略
		}
		case "tool/call": {
			let argumentsText = data.arguments;
			if (typeof argumentsText !== "string") {
				try { argumentsText = JSON.stringify(argumentsText ?? {}); } catch { argumentsText = String(argumentsText ?? ""); }
			}
			// issue #54：summary 从**原始** arguments 解析（先解析后 clamp）；解析失败只降级，
			// 绝不让摘要/历史/SSE 抛错。
			const summary = toolCallSummaryOf(data.name, data.arguments, options.cwd);
			return {
				seq,
				type,
				data: {
					turn: data.turn,
					step: data.step,
					callId: data.callId,
					name: data.name,
					arguments: clampText(argumentsText, 2000),
					...(summary === undefined ? {} : { summary }),
				},
			};
		}
		case "tool/result": {
			// v3.0.0(版本二)：对齐 PC contentParts 语义——content 为 tool-result 块数组，
			// 图片嵌套在其 content 内；文本跨全部块合并（此前仅取 content[0] 单块）
			const message = data.message;
			const blocks = Array.isArray(message?.content) ? message.content : [];
			// 兼容旧宿主/测试夹具直接提供的 { callId, name, text, isError } wire 形态。
			// issue #60 recheck-4：真实结果形状的 callId 在 message.source.callId /
			// message.toolCallId / content[].toolCallId，不在 event.data.callId。
			let callId = toolResultCallIdOf(event);
			let isError = data.error !== undefined || data.isError === true;
			let text = typeof data.text === "string" ? data.text : "";
			const images = Array.isArray(data.images)
				? data.images.map(imageMetaOf).filter(Boolean).slice(0, 20)
				: [];
			// 需求变更（issue #1）：工具产出文件的元数据不再下发（时间线不提供该下载入口）。
			for (const b of blocks) {
				if (!b || typeof b !== "object") continue;
				const inner = Array.isArray(b.content) ? b.content : [b];
				if (!callId && typeof b?.toolCallId === "string" && b.toolCallId !== "") callId = b.toolCallId;
				if (b?.isError === true) isError = true;
				text += blocksToText(inner);
				for (const im of imagesOfNested(inner)) images.push(im);
			}
			const errName = typeof data.error?.name === "string" && data.error?.name !== "" ? data.error.name : "";
			const directName = typeof data.name === "string" && data.name !== "" ? data.name : "";
			// v3.1.5 修复：结果事件缺工具名时**不再用 callId 兜底**。callId 是关联 id，
			// 不是工具名——历史回放里 App 的合并规则会让结果事件的名字覆盖 `tool/call`
			// 学到的真名，于是已结束的工具卡标题变成裸 `call_00_...`（进行中的那张正常）。
			// 名字未知就不下发该字段，由消费端自行兜底显示「工具」。
			const resultName = directName || errName;
			// issue #54：结果摘要从**未 clamp 的原始文本**与宿主 meta 解析（exit/signal 标记
			// 通常在输出末尾，clamp 后可能被截掉；meta 只用来取匹配总数，不透传）。
			// issue #60 R14：结果事件常不带工具名；调用方通过 callId→tool/call.name 解析出
			// resolvedToolName 后再传进来，只有确定是 bash/pwsh 时才下发命令终止状态。
			const resolvedToolName = typeof options.resolvedToolName === "string" ? options.resolvedToolName : resultName;
			const resultSummary = toolResultSummaryOf(resolvedToolName, text, data.meta);
			return {
				seq,
				type,
				data: {
					turn: data.turn,
					step: data.step,
					callId,
					...(resultName ? { name: resultName } : {}),
					isError,
					text: clampText(text, 2000),
					...(resultSummary === undefined ? {} : { summary: resultSummary }),
					...(images.length ? { images: images.slice(0, 20) } : {}),
				},
			};
		}
		case "tool/ptc-dispatch-start":
		case "tool/ptc-dispatch": {
			// issue #68（M3 Batch 2-C）：PTC 子调用结构化投影。start → running，
			// result → success/failed；`callId` 来自内核 `subCallId`，`arguments`
			// 原文/`meta`/`content`/`error.reason` 永不下发（安全见投影 helper）。
			return ptcProjectionOf(event, options);
		}
		case "todo/write": {
			// v3.1.4（issue #12 姊妹需求）：内核 dsh-tool-todo 每次调用写入**整份清单快照**
			// （{ todos: [{ content, status }] }，status ∈ pending / in_progress / completed）。
			// 投影语义：最新一份覆盖，`turn/start` 清空——App 任务面板按同一语义折叠。
			const list = Array.isArray(data.todos) ? data.todos : [];
			return {
				seq,
				type,
				data: {
					todos: list.slice(0, 50).map((todo) => ({
						content: clampText(String(todo?.content ?? ""), 200),
						status: ["pending", "in_progress", "completed"].includes(todo?.status) ? todo.status : "pending",
					})),
				},
			};
		}
		case "turn/start":
			return { seq, type, data: { turn: data.turn } };
		case "turn/end":
			return { seq, type, data: { turn: data.turn, reason: data.reason } };
		case "deliverables/presented": {
			// issue #53（§6.20）：交付文件声明只下发 name/display/description，**不下发主机
			// 绝对路径**；display 由本插件按会话工作目录派生（cwd 是宿主事实，随摘要上下文传入）。
			const files = Array.isArray(data.files) ? data.files : [];
			const cwd = options.cwd;
			const mapped = [];
			for (const file of files.slice(0, TURN_TAIL_MAX_FILES)) {
				const path = typeof file?.path === "string" ? file.path : "";
				if (path === "") continue;
				// issue #60 R08：服务端 display 是**脱敏后的展示值**，不同目录的同名文件会
				// 得到相同 display；再下发一个不泄路径的稳定身份（路径摘要）供 App 去重。
				// 该 id 不含可逆路径/主机前缀，只用于同一轮内跨 present 事件的同一文件合并。
				const identity = recordFileId(path, cwd);
				const entry = {
					id: identity,
					name: posixBasenameOf(path),
					display: mobileDisplayPath(path, cwd),
				};
				if (typeof file.description === "string" && file.description.trim() !== "") entry.description = clampText(file.description, 200);
				mapped.push(entry);
			}
			const turn = Number.isSafeInteger(data.turn) && data.turn >= 1 ? data.turn : undefined;
			const callId = typeof data.callId === "string" && data.callId !== "" ? data.callId : undefined;
			return {
				seq,
				type,
				data: {
					...(turn === undefined ? {} : { turn }),
					...(callId === undefined ? {} : { callId }),
					files: mapped,
				},
			};
		}
		default:
			return { seq, type };
	}
}

/**
 * 详情正文长度提示：仅 `assistant/message` 提供，值为**与摘要同一 `blocksToText`** 提取的
 * 正文长度（未截断、不含 reasoning/内部块）。客户端据此判断「详情是否真有正文增量」，
 * 从而只在有增量时才显示加载按钮（issue #1 需求变更）。
 */
function detailTextCharsHint(event) {
	if (event?.type !== "assistant/message") return {};
	const content = event?.data?.message?.content;
	if (!Array.isArray(content)) return {};
	return { textChars: blocksToText(content).length };
}

/**
 * 详情响应体：原始事件 + 规范化正文。
 *
 * `assistant/message` 额外附 `data.text`——用**与事件摘要同一个 `blocksToText`** 提取
 * （只拼 `text` 块，跳过 `reasoning` 与内部块）。客户端必须直接采用该字段，不得自行递归
 * 拼接 `message.content`（那会把 reasoning 并进正文，使思维链在折叠块之外重复出现——
 * issue #1 需求变更）。原始 `message` 块原样保留，无损详情语义不变。
 *
 * 导出为纯函数，供契约自检直接断言（tools/timeline-contract-check.mjs）。
 */
export function detailEventFor(event) {
	const detailEvent = { ...event };
	if (event?.data && typeof event.data === "object") {
		if (event.type === "assistant/message") {
			const content = event.data.message?.content;
			if (Array.isArray(content)) {
				detailEvent.data = {
					...event.data,
					text: blocksToText(content),
					// issue #126（可见内容对齐）：摘要里的 reasoning 会被 20k 截断；详情
					// 返回同一 canonical 口径的完整思维链，客户端只在用户“查看全文/展开”
					// 时采用，不在摘要路径自行递归拼接 content。
					reasoning: reasoningText(content),
				};
			}
		} else if (event.type === "user/message") {
			// user/message 的 data 就是 message 本身（assistant/message 才包在 data.message）。
			const content = Array.isArray(event.data.content)
				? event.data.content
				: event.data.message?.content;
			if (Array.isArray(content)) {
				detailEvent.data = {
					...event.data,
					text: blocksToText(content, { imagePlaceholder: false }),
				};
			}
		}
	}
	return detailEvent;
}

/**
 * issue #99：把 surface 投影 envelope 的只读字段透传给移动端。
 *
 * DSH 的真实 surface 形状是 union（以 session 22226918 实测与内核落盘为准）：
 * - `surfaceOp: "append"`（字符串，真实事件常见；可带 sourceEventSeqs）；
 * - `surfaceOp: { op: "replace"|"append", startSeq, endSeq }`（对象；replace 必带
 *   start/end，append 可省略 start/end）。
 * App 侧只有 **对象 replace** 触发 shadow；字符串/对象 append 只是投影元数据，
 * 不遮蔽 source 事件，且 sourceEventSeqs 不得丢弃。
 *
 * 输出形状（向后兼容、文档化）：
 * - 输入字符串 append → 输出保持字符串 `"append"`；
 * - 输入对象 → 输出规范化对象 `{op:"replace"|"append", (startSeq,endSeq)?}`；
 * - 非法/未知字符串或对象字段 → **整组 envelope 字段丢弃**，绝不猜测。
 *
 * 严格校验（复审 P2）：start/end 仅接受非负 safe integer（不做 Number() 强转）；
 * replace 要求 startSeq<=endSeq；sourceEventSeqs 每一项严格小于当前事件 seq、
 * 去重后正序、最多 64 项。任一非法 → 整个 envelope 无输出。
 */
const isSafeSeq = (value) =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** 规范化 surfaceOp；返回 undefined=非法/缺失（调用方整组丢弃）。 */
function normalizeSurfaceOp(raw) {
	if (typeof raw === "string") {
		return raw === "append" ? "append" : undefined;
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	if (raw.op !== "replace" && raw.op !== "append") return undefined;
	if (raw.op === "replace") {
		if (!isSafeSeq(raw.startSeq) || !isSafeSeq(raw.endSeq)) return undefined;
		if (raw.startSeq > raw.endSeq) return undefined;
		return { op: "replace", startSeq: raw.startSeq, endSeq: raw.endSeq };
	}
	// append：start/end 可整体省略；若出现则必须同时存在且合法有序。
	const hasStart = raw.startSeq !== undefined;
	const hasEnd = raw.endSeq !== undefined;
	if (!hasStart && !hasEnd) return { op: "append" };
	if (!hasStart || !hasEnd || !isSafeSeq(raw.startSeq) || !isSafeSeq(raw.endSeq)) {
		return undefined;
	}
	if (raw.startSeq > raw.endSeq) return undefined;
	return { op: "append", startSeq: raw.startSeq, endSeq: raw.endSeq };
}

export function surfaceWireFields(event) {
	const hasSurfaceOp = event?.surfaceOp !== undefined;
	const hasSources = event?.sourceEventSeqs !== undefined;
	if (!hasSurfaceOp && !hasSources) return {};
	const fields = {};
	if (hasSurfaceOp) {
		const surfaceOp = normalizeSurfaceOp(event.surfaceOp);
		if (surfaceOp === undefined) return {};
		fields.surfaceOp = surfaceOp;
	}
	if (hasSources) {
		const source = event.sourceEventSeqs;
		const currentSeq = event.seq;
		if (!Array.isArray(source) || source.length === 0 || source.length > 64) return {};
		if (!isSafeSeq(currentSeq)) return {};
		const unique = [];
		const seen = new Set();
		for (const value of source) {
			if (!isSafeSeq(value) || value >= currentSeq) return {};
			if (seen.has(value)) continue;
			seen.add(value);
			unique.push(value);
		}
		if (unique.length === 0 || unique.length > 64) return {};
		unique.sort((a, b) => a - b);
		fields.sourceEventSeqs = unique;
	}
	return fields;
}

export function summarizeEvent(event, options = {}) {
	const base = summarizeEventCore(event, options);
	const wire = surfaceWireFields(event);
	const summary = Object.keys(wire).length > 0 ? { ...base, ...wire } : base;
	if (event?.seq === undefined || event?.seq === null) return summary;
	// 只对详情端点真的能取回的事件声明指针：token delta / 内部记录会被 /event-detail
	// 拒绝（isTimelineRecord），未列入 allow-list 的类型同样会被拒（fail-closed）。
	// 声明 available 只会让 App 显示一个必然 404 的按钮，所以两重判据都要过。
	if (!isTimelineRecord(event) || !isDetailVisibleType(event.type)) return summary;
	return {
		...summary,
		detail: { available: true, seq: event.seq, ...detailTextCharsHint(event) },
	};
}

/**
 * ntfy 发布请求（v3.1.4，issue #14 Bug3）。
 *
 * ntfy 的 JSON 发布契约：`POST /`（或自托管服务器的 base path 根）**且 body 内带 `topic`**；
 * 把 JSON 发到主题地址（`POST /<topic>`）时服务端按**纯文本**处理整段 JSON ——
 * 实测返回体中无 `title` 字段、`message` 为 `{"title":…,"message":…}` 原文，
 * 于是手机通知没有标题、正文是一坨 JSON（用户 12 小时 ntfy 历史里按标题搜不到任何提醒）。
 *
 * 兼容自托管带 base path 的部署：`https://host/ntfy/topic` → POST `https://host/ntfy/`。
 *
 * @param {string} url - 配置里的通道地址（形如 `https://ntfy.sh/<topic>`）
 * @param {object} payload - 消息字段（title / message / priority …）
 * @returns {{url: string, body: string}} 发布地址与 JSON body（已含 topic）
 */
export function ntfyPublish(url, payload = {}) {
	const parsed = new URL(url);
	const segments = parsed.pathname.split("/").filter((segment) => segment !== "");
	const topic = segments.length > 0 ? segments[segments.length - 1] : parsed.hostname;
	const basePath = segments.slice(0, -1).join("/");
	return {
		url: `${parsed.origin}/${basePath}${basePath === "" ? "" : "/"}`,
		body: JSON.stringify({ ...payload, topic }),
	};
}

/** 与 PC 端设置页一致的凭据引用派生规则（v2.6）：路由 id 大写 → `<ID>_API_KEY`。 */
function deriveKeyRef(provider) {
	return `${String(provider).toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
}

async function resolveCredentialValue(ctx, ref) {
	let value;
	try {
		const credentials = ctx.get("credentials");
		if (credentials?.resolve) value = (await credentials.resolve(credentialRef(ref)))?.value;
	} catch {
		// 环境变量兜底；不把凭据服务异常暴露给手机端。
	}
	if ((!value || typeof value !== "string") && typeof process.env[ref] === "string") value = process.env[ref];
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

async function resolveOpenCodeCredential(ctx, profileRef) {
	const validRef = (value) => typeof value === "string"
		&& value !== "DEEPSEEK_API_KEY"
		&& /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
	if (validRef(profileRef)) {
		const explicit = await resolveCredentialValue(ctx, profileRef);
		if (explicit) return explicit;
	}
	try {
		const credentials = ctx?.get?.("credentials");
		const record = typeof credentials?.readRecord === "function"
			? await credentials.readRecord("llm-pi-ai/opencode-go")
			: undefined;
		if (record?.kind === "api-key" && typeof record.key === "string" && record.key.trim() !== "") return record.key;
	} catch {
		// 旧版 credentials 服务没有 readRecord 时继续走引用/环境变量回退。
	}
	for (const ref of ["OPENCODE_GO_API_KEY", "OPENCODE_API_KEY"]) {
		const fallback = await resolveCredentialValue(ctx, ref);
		if (fallback) return fallback;
	}
	return undefined;
}

async function loadCodexConnect() {
	let bareError;
	try {
		return await import("dsh-codex-connect");
	} catch (error) {
		bareError = error;
	}
	const dshHome = typeof process.env.DSH_HOME === "string" && process.env.DSH_HOME.trim() !== ""
		? process.env.DSH_HOME
		: join(homedir(), ".dsh");
	for (const profile of ["web", "desktop", "cli"]) {
		try {
			const profileRequire = createRequire(join(dshHome, "profiles", profile, "package.json"));
			const entry = profileRequire.resolve("dsh-codex-connect");
			return await import(pathToFileURL(entry).href);
		} catch {
			// 继续尝试其他 DSH profile；缺失时最终按“未安装”处理。
		}
	}
	throw bareError;
}

/**
 * 把网络/请求失败归类为**稳定错误码**（issue #21 评审 BLOCKING 1）。
 *
 * 为什么不回传异常原文：凭据里若含内嵌 CR/LF，原生 fetch 的 Headers 校验会抛出
 * `Headers.append: "Bearer sk-…\n…" is an invalid header value.` —— **消息里带完整密钥**，
 * 而 `redactPathText` 只脱敏主机路径、不脱敏凭据，所以"脱敏后回传异常消息"并不安全。
 * 移动端只需要知道失败**类别**；细节留在服务端日志（那里本就有权限边界）。
 */
export const classifyFetchFailure = (err) => {
	const name = typeof err?.name === "string" ? err.name : "";
	const code = typeof err?.code === "string" ? err.code : (typeof err?.cause?.code === "string" ? err.cause.code : "");
	if (name === "TimeoutError" || name === "AbortError") return "timeout";
	if (code === "UND_ERR_CONNECT_TIMEOUT") return "connect-timeout";
	if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "dns";
	if (code === "ECONNREFUSED") return "connection-refused";
	if (code === "ECONNRESET") return "connection-reset";
	if (code === "UND_ERR_SOCKET") return "socket-error";
	// issue #30 评审 WARNING 4：宿主模块已经给出**结构化**失败——拿到 HTTP 响应就**不是**网络不可达，
	// 归到 unreachable 会让用户排查错方向（限流/登录失效去查网络）。只接受 allow-list 的稳定 code
	// 与**校验过的数值** status，仍然不接收任何异常原文。
	if (code === "OPENAI_CODEX_REAUTH_REQUIRED") return "reauth-required";
	const status = Number.isInteger(err?.status)
		? err.status
		: (Number.isInteger(err?.cause?.status) ? err.cause.status : undefined);
	if (status !== undefined && status >= 400 && status <= 599) {
		return status === 429 ? "rate-limited" : "http-error";
	}
	// TypeError 覆盖 Headers/URL 的本地校验失败——**凭据形态问题会落在这里**，
	// 因此这一类绝不能附带原文。
	if (name === "TypeError") return "invalid-request";
	return "unreachable";
};

/** 错误码 → 固定摘要（allow-list，逐字写死，永不包含异常原文或凭据）。 */
const FAILURE_SUMMARY = {
	timeout: "请求超时",
	"connect-timeout": "连接超时",
	dns: "域名解析失败",
	"connection-refused": "连接被拒绝",
	"connection-reset": "连接被重置",
	"socket-error": "连接异常中断",
	"invalid-request": "请求构造被拒（可能是凭据或地址形态问题）",
	// 结构化失败（issue #30 评审 WARNING 4）：已收到 HTTP 响应 / 宿主明确要求重新登录
	"reauth-required": "需重新登录",
	"rate-limited": "请求被限流",
	"http-error": "服务端返回错误",
	unreachable: "网络不可达",
};

/** 供移动端展示的安全失败摘要：稳定错误码 + 固定文案，不含任何异常原文。 */
export const safeFailureReason = (err) => {
	const code = classifyFetchFailure(err);
	return `${code}（${FAILURE_SUMMARY[code] ?? FAILURE_SUMMARY.unreachable}）`;
};

/** #113: cache only by local selection, never store captured OAuth objects or keys. */
export async function accountUsageScope(ctx, deps = {}) {
	let mod;
	try {
		mod = await (deps.loadCodexConnect ?? loadCodexConnect)();
	} catch { /* Codex is optional. */ }
	try {
		let codex = null;
		if (typeof mod?.OpenAICodexCredentialStore === "function") {
			const store = new mod.OpenAICodexCredentialStore();
			if (typeof store.accounts === "function") {
				const list = await store.accounts();
				if (!Array.isArray(list)) return null;
				codex = list.map(({ accountKey, active, displayName, maskedEmail }) =>
					[accountKey, active, displayName, maskedEmail]);
			}
		}
		const settings = readOpenCodeSettingsStrict(ctx?.get?.("settings"));
		const parsed = settings.ok ? parseOpenCodeAccounts(settings.value) : null;
		const openCode = parsed?.multi ? parsed.accounts :
			[settings.reason, parsed?.error, openCodeLegacyRef(settings.value)];
		return createHash("sha256").update(JSON.stringify([codex, openCode])).digest("hex");
	} catch {
		// An unreadable selection cannot authorize reuse of any older snapshot.
		return null;
	}
}

/** 导出以便 GitHub #113 单测直接覆盖；deps.fetch 仅用于隔离测试注入。 */
export async function queryDeepSeekUsage(ctx, deps = {}) {
	const fetchImpl = deps.fetch ?? fetch;
	const key = await resolveCredentialValue(ctx, "DEEPSEEK_API_KEY");
	if (!key) return { configured: false };
	try {
		const response = await fetchImpl("https://api.deepseek.com/user/balance", {
			headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
			signal: AbortSignal.timeout(15_000),
		});
		if (!response.ok) {
			await response.body?.cancel();
			return { configured: true, failed: true, failedId: "deepseek", failedReason: `HTTP ${response.status}` };
		}
		const data = await response.json();
		const balance = normalizeDeepSeekBalance(data);
		return {
			configured: true,
			source: {
				id: "deepseek",
				title: "DeepSeek",
				kind: "balance",
				...balance,
			},
		};
	} catch (err) {
		return { configured: true, failed: true, failedId: "deepseek", failedReason: safeFailureReason(err) };
	}
}

/**
 * 读取 Codex 代理配置（导出以便单测：issue #21 的回归点正在这里）。
 *
 * 返回值三态，**必须区分**：
 * - `{ enabled: false }` —— 设置读得到，但用户没开代理（走直连是正确的）；
 * - `{ enabled: true, url }` —— 代理已启用且地址有效；
 * - `{ enabled: true, url: undefined, unreadable: true }` —— **读不到宿主设置**。
 *   这是插件与宿主的接口问题，不是用户的选择；原实现把它误判为"代理未启用"，
 *   于是静默改走直连、最终以"Codex 余额消失"的形式暴露，根因完全不可见。
 */
export function codexProxyUrl(ctx, mod) {
	const namespace = mod.OPENAI_CODEX_SETTINGS_NAMESPACE ?? "llm-openai-codex";
	let settingsSvc;
	try {
		settingsSvc = ctx?.get?.("settings");
	} catch {
		settingsSvc = undefined;
	}
	// issue #21：原实现用 `settings.get()` 读该命名空间，而宿主 0.2.0 **移除了该方法**
	// （同一处破坏在 issue #19 已修过另两个调用点，这一处因是可选链写法 `?.get?.(` 被漏掉）。
	// 更要紧的是**语义**：读不到配置 ≠ 代理未启用。原实现把前者当作后者 → 返回 enabled:false
	// → 插件静默改走直连 chatgpt.com → 连接超时 → 表现为"手机看不到 Codex 余额"，
	// 而配置本身（enableProxy:true + proxyUrl）一直好好的，用户完全看不出根因。
	//
	// 评审 WARNING 3 的补充：仅判断"读取方法存在"不够——`get()` 抛错、`describe()` 抛错、
	// 或 describe 返回形状不合法时，宽松读取会把它们一律折叠成 undefined，再由 `?? {}`
	// 伪装成"命名空间不存在"。故此处用**严格读取**，只有"读取成功且命名空间确实不存在"
	// 才允许判定为"用户没开代理"。
	const read = readSettingsSectionStrict(settingsSvc, namespace);
	if (!read.ok) return { enabled: true, url: undefined, unreadable: true, reason: read.reason };
	const settings = read.value ?? {};
	try {
		const resolved = typeof mod.resolveOpenAICodexSettings === "function"
			? mod.resolveOpenAICodexSettings(settings)
			: settings;
		const enabled = resolved?.enableProxy === true || settings?.enableProxy === true;
		// 命名空间确实不存在 ⇒ 用户没开代理，走直连是正确行为（区别于上面的"读不了"）
		if (!enabled) return { enabled: false, url: undefined };
		const url = typeof mod.resolveOpenAICodexProxyUrl === "function"
			? mod.resolveOpenAICodexProxyUrl(resolved)
			: resolved?.proxyUrl;
		return { enabled: true, url: typeof url === "string" && url.trim() !== "" ? url : undefined };
	} catch {
		return { enabled: true, url: undefined, unreadable: true, reason: "settings-resolve-threw" };
	}
}

/** 旧插件形状的顶层 account 标签（无合法 accountKey 时仍尽力保留 displayName/maskedEmail）。 */
function legacyCodexAccountLabel(entries) {
	if (!Array.isArray(entries)) return undefined;
	const active = entries.find((entry) => entry && typeof entry === "object" && entry.active === true);
	if (!active) return undefined;
	const displayName = typeof active.displayName === "string" && active.displayName.trim() !== ""
		? sanitizeAccountLabel(active.displayName, 0, 128)
		: undefined;
	const maskedEmail = sanitizeMaskedEmail(active.maskedEmail);
	if (!displayName && !maskedEmail) return undefined;
	return {
		...(displayName ? { displayName } : {}),
		...(maskedEmail ? { maskedEmail } : {}),
	};
}

/**
 * 读取 Codex 浏览器安全账号摘要（GitHub #113）。旧插件没有 captured.accounts() 或读取失败时
 * summaries 为 []，并返回 legacyAccount 供旧版分支保留顶层 account 标签；不虚构 accounts。
 */
async function readCodexAccountData(captured) {
	let list;
	try {
		list = typeof captured?.accounts === "function" ? await captured.accounts() : [];
	} catch {
		return { summaries: [], legacyAccount: undefined };
	}
	if (!Array.isArray(list)) return { summaries: [], legacyAccount: undefined };
	const seen = new Set();
	const summaries = [];
	for (const [index, entry] of list.entries()) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const rawKey = entry.accountKey;
		if (typeof rawKey !== "string" || rawKey.trim() === "" || rawKey.length > 256 || /[\u0000-\u001f\u007f]/.test(rawKey)) continue;
		if (seen.has(rawKey)) continue;
		seen.add(rawKey);
		const maskedEmail = sanitizeMaskedEmail(entry.maskedEmail);
		summaries.push({
			id: rawKey,
			label: sanitizeAccountLabel(entry.displayName, index, 128),
			...(maskedEmail ? { maskedEmail } : {}),
			active: entry.active === true,
		});
	}
	return { summaries, legacyAccount: legacyCodexAccountLabel(list) };
}

/**
 * Codex 用量查询（GitHub #113 多账号适配层）。
 *
 * - 账号可枚举（captured.accounts() 返回 ≥1 个合法摘要）：总是返回来源与 accounts[]；
 *   仅活动账号尝试读取额度，其余账号为 `unsupported-multi-account` 占位；
 *   活动账号失败退化为账号级 failure（不隐藏来源、不计 failedCount、仍进入 60s 快照缓存）。
 * - 旧插件 / 无 accounts() / 未登录 / 无账号：保持既有来源级语义（失败计入 failedCount、不返回来源）。
 * - 全程不调用 activate / 不改变宿主活动账号；不返回 token、完整邮箱、异常原文或路径。
 */
export async function queryCodexUsage(ctx, deps = {}) {
	const loadModule = deps.loadCodexConnect ?? loadCodexConnect;
	let mod;
	try {
		mod = await loadModule();
	} catch {
		return { configured: false };
	}
	if (typeof mod?.OpenAICodexCredentialStore !== "function"
		|| typeof mod?.openAICodexAuthStatus !== "function"
		|| typeof mod?.readOpenAICodexRateLimits !== "function") return { configured: false };
	let proxyManager;
	try {
		const store = new mod.OpenAICodexCredentialStore();
		// 新版返回同一账户快照；旧版没有该方法时仍可读取额度，但账户标签降级为可选。
		const captured = typeof store.captureActiveAccount === "function" ? await store.captureActiveAccount() : store;
		if (!captured) return { configured: false };
		const status = await mod.openAICodexAuthStatus(captured);
		if (status?.authenticated !== true) return { configured: false };

		const { summaries, legacyAccount } = await readCodexAccountData(captured);
		let activeIndex = summaries.findIndex((summary) => summary.active === true);
		if (activeIndex < 0 && summaries.length > 0) activeIndex = 0;
		if (summaries.length > 0) {
			for (let index = 0; index < summaries.length; index += 1) {
				summaries[index].active = index === activeIndex;
			}
		}

		let usage;
		let failureCode = ACCOUNT_FAILURE.providerUnavailable;
		let failureReason = "provider-unavailable（额度查询失败）";
		try {
			const proxy = codexProxyUrl(ctx, mod);
			if (proxy.enabled && (!proxy.url || typeof mod.OpenAICodexProxyManager !== "function")) {
				// v3.1.6(issue #21)：**必须区分**「读不到宿主配置」与「用户没开代理」。
				// 前者是插件与宿主的接口问题，后者是用户的选择；原实现把两者都归为 failed，
				// 于是 Codex 余额整块消失而原因无法归因（见 failedReason 的两种措辞）。
				// GitHub #113 复核 P3：宿主级代理配置错误保留来源级失败语义（多账号下也不降级为
				// 账号级 provider-unavailable，不计入 60s 缓存），具体 failedReason 文案保留。
				return {
					configured: true, failed: true, failedId: "codex",
					failedReason: proxy.unreadable
						? "读不到宿主设置（settings 服务没有可用的读取方法），无法判断 Codex 代理配置"
						: (proxy.url ? "宿主未提供代理管理器" : "代理已启用但未配置代理地址"),
				};
			}
			proxyManager = proxy.enabled ? new mod.OpenAICodexProxyManager() : undefined;
			const readUsage = () => mod.readOpenAICodexRateLimits(captured);
			usage = normalizeCodexUsage(proxyManager ? await proxyManager.run(proxy.url, readUsage) : await readUsage());
		} catch (err) {
			// 账号级失败只给稳定码；异常原文/凭据/路径绝不外传。
			failureCode = codexAccountFailureCode(err);
			failureReason = safeFailureReason(err);
		}

		if (summaries.length > 0) {
			const active = activeIndex >= 0 ? summaries[activeIndex] : undefined;
			const accounts = summaries.map((summary, index) => {
				const base = {
					id: summary.id,
					label: summary.label,
					...(summary.maskedEmail ? { maskedEmail: summary.maskedEmail } : {}),
					active: index === activeIndex,
				};
				if (index === activeIndex) {
					if (usage) return { ...base, available: true, ...usage };
					return { ...base, available: false, failure: failureCode };
				}
				return { ...base, available: false, failure: ACCOUNT_FAILURE.unsupportedMultiAccount };
			});
			const account = active ? {
				...(active.label ? { displayName: active.label } : {}),
				...(active.maskedEmail ? { maskedEmail: active.maskedEmail } : {}),
			} : undefined;
			return {
				configured: true,
				source: {
					id: "codex",
					title: "Codex",
					kind: "quota",
					...(usage ?? {}),
					...(account && (account.displayName || account.maskedEmail) ? { account } : {}),
					accounts,
				},
			};
		}

		// 旧版插件 / 无 accounts() / accounts() 为空：沿用既有来源级语义。
		if (!usage) return { configured: true, failed: true, failedId: "codex", failedReason: failureReason };
		return {
			configured: true,
			source: {
				id: "codex",
				title: "Codex",
				kind: "quota",
				...usage,
				...(legacyAccount ? { account: legacyAccount } : {}),
			},
		};
	} catch (err) {
		// v3.1.6(issue #21)：失败原因要能对上号（此前只记 failed，用户无从判断是网络、
		// 凭据还是插件读不到宿主配置）。detail 走脱敏。
		return { configured: true, failed: true, failedId: "codex", failedReason: safeFailureReason(err) };
	} finally {
		try {
			await proxyManager?.dispose?.();
		} catch {
			// 代理池释放失败不应掩盖已拿到的额度快照。
		}
	}
}

const OPENCODE_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const OPENCODE_ACCOUNT_CONCURRENCY = 4;
export const OPENCODE_ACCOUNT_TIMEOUT_MS = 15_000;
export const OPENCODE_MULTI_ACCOUNT_BUDGET_MS = 60_000;

/** 并发有界地执行逐账号查询，结果保持输入顺序（GitHub #113）。 */
async function mapWithConcurrency(items, limit, worker) {
	const results = new Array(items.length);
	let next = 0;
	const runners = Array.from({ length: Math.max(0, Math.min(limit, items.length)) }, async () => {
		for (;;) {
			const index = next;
			next += 1;
			if (index >= items.length) return;
			results[index] = await worker(items[index], index);
		}
	});
	await Promise.all(runners);
	return results;
}

function createOpenCodeBudget(budgetMs) {
	const deadline = Date.now() + budgetMs;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), budgetMs);
	return {
		signal: controller.signal,
		remaining: () => deadline - Date.now(),
		dispose: () => clearTimeout(timer),
	};
}

/** 单账号任务在 min(单账号超时, 整体剩余预算) 内收口；即使 fetch 忽略 abort 也按账号级 timeout 返回。 */
function settleOpenCodeAccount(task, timeoutMs, budget) {
	const remaining = budget.remaining();
	if (remaining <= 0) {
		Promise.resolve(task).then(() => {}, () => {});
		return Promise.resolve({ available: false, failure: ACCOUNT_FAILURE.timeout });
	}
	const waitMs = Math.max(1, Math.min(timeoutMs, remaining));
	return new Promise((resolve) => {
		let settled = false;
		let timer;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve(value);
		};
		timer = setTimeout(() => finish({ available: false, failure: ACCOUNT_FAILURE.timeout }), waitMs);
		Promise.resolve(task).then(
			(value) => finish(value ?? { available: false, failure: ACCOUNT_FAILURE.providerUnavailable }),
			() => finish({ available: false, failure: ACCOUNT_FAILURE.providerUnavailable }),
		);
	});
}

async function fetchOpenCodeAccountUsage(ctx, account, fetchImpl, timeoutMs, budget) {
	const key = await resolveCredentialValue(ctx, account.apiKeyEnv);
	if (!key) return { available: false, failure: ACCOUNT_FAILURE.missingCredential };
	const remaining = budget.remaining();
	if (remaining <= 0) return { available: false, failure: ACCOUNT_FAILURE.timeout };
	const effectiveTimeout = Math.max(1, Math.min(timeoutMs, remaining));
	const controller = new AbortController();
	const onBudgetAbort = () => controller.abort();
	if (budget.signal.aborted) controller.abort();
	else budget.signal.addEventListener("abort", onBudgetAbort, { once: true });
	const timer = setTimeout(() => controller.abort(), effectiveTimeout);
	timer.unref?.();
	try {
		// 固定官方 usage URL；绝不接受设置页可配置的 baseURL，密钥不进入响应或日志。
		const response = await fetchImpl(OPENCODE_USAGE_URL, {
			headers: { authorization: `Bearer ${key}`, accept: "application/json" },
			signal: controller.signal,
		});
		if (!response.ok) {
			await response.body?.cancel?.();
			return { available: false, failure: ACCOUNT_FAILURE.providerUnavailable };
		}
		const normalized = normalizeOpenCodeUsage(await response.json());
		return { available: true, ...normalized };
	} catch (err) {
		if (budget.remaining() <= 0) return { available: false, failure: ACCOUNT_FAILURE.timeout };
		return { available: false, failure: openCodeAccountFailureCode(err) };
	} finally {
		clearTimeout(timer);
		budget.signal.removeEventListener?.("abort", onBudgetAbort);
	}
}

// OpenCode Go 设置行命名空间（GitHub #113）：settings.describe() 以 profile 插件条目 id 为 ns，
// 实际设置行是 `opencode-go`（dsh-opencode-go 自身也以该 ns 读取）；`llm-opencode-go` 是 LLM
// provider 名/旧迁移 id，仅作为 `opencode-go` 行不存在时的兼容回退。
const OPENCODE_SETTINGS_NAMESPACE = "opencode-go";
const OPENCODE_LEGACY_SETTINGS_NAMESPACE = "llm-opencode-go";

/**
 * 读取 OpenCode Go 设置（GitHub #113）：
 * - 优先 `opencode-go` 行；该行存在（value !== undefined）时直接采用，不与其它行合并；
 * - 该行不存在（`{ok:true, value:undefined}`）时兼容回退读取 `llm-opencode-go`；
 * - 读取本身失败（抛错/形状漂移/缺读取方法）原样返回 ok:false，由调用方区分旧宿主与来源级失败。
 */
function readOpenCodeSettingsStrict(settingsSvc) {
	const primary = readSettingsSectionStrict(settingsSvc, OPENCODE_SETTINGS_NAMESPACE);
	if (primary.ok) {
		if (primary.value !== undefined) return primary;
		return readSettingsSectionStrict(settingsSvc, OPENCODE_LEGACY_SETTINGS_NAMESPACE);
	}
	return primary;
}

/** 单账号 legacy 路径的活动引用：有 OpenCode Go 设置行时尊重其 apiKeyEnv（默认 OPENCODE_API_KEY）。 */
function openCodeLegacyRef(settingsValue) {
	if (settingsValue === undefined || settingsValue === null) return undefined;
	if (typeof settingsValue !== "object" || Array.isArray(settingsValue)) return undefined;
	const raw = settingsValue.apiKeyEnv;
	if (raw === undefined || raw === null || raw === "") return "OPENCODE_API_KEY";
	if (typeof raw === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw) && raw !== "DEEPSEEK_API_KEY") return raw;
	return undefined;
}

/**
 * OpenCode Go 用量查询（GitHub #113 多账号只读查看；设置命名空间与 label 脱敏；
 * 对齐 dsh-opencode-go 0.7.3 账号契约：停用账号只读展示、不查询、活动语义镜像 previewRefOf）。
 *
 * - 设置行优先 `opencode-go`（缺失时回退 `llm-opencode-go`，不合并）；其 `accounts` 为有效非空数组时
 *   按 dsh-opencode-go 0.7.3 `accountsOf`/`previewRefOf` 语义保留设置顺序、不合成 legacy 账号：
 *   仅 `enabled !== false` 的启用账号进入查询队列（停用账号不调凭据/不 fetch/不耗预算，响应中
 *   `{active:false,disabled:true,available:false}` 且无 failure/配额字段）；活动账号 p 仅可能是启用账号，
 *   全停用时无 active、仍返回来源且无顶层配额；顶层配额仅复制 p 成功结果的 windows（不合计）；
 *   逐账号解析凭据并并行（≤4）读取额度；单账号失败隔离为账号级 failure
 *   （含缺凭据/超时/提供方不可用），不计 failedCount、不隐藏来源；
 *   整体查询预算 60 秒（OPENCODE_MULTI_ACCOUNT_BUDGET_MS）：到预算仍未完成的账号按
 *   账号级 `timeout` 收口，不拖死整源。
 * - accounts 缺失/空 / 旧宿主 / 无设置：回退既有单凭据路径（单账号 legacy 路径先尊重
 *   设置行 `apiKeyEnv`，再回退旧 `llm-pi-ai`/record/env 链）。
 * - 设置不可读或账号配置无法枚举：来源级失败（计入 failedCount，不返回 source）。
 */
export async function queryOpenCodeUsage(ctx, deps = {}) {
	const fetchImpl = deps.fetch ?? fetch;
	const timeoutMs = Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
		? deps.timeoutMs
		: OPENCODE_ACCOUNT_TIMEOUT_MS;
	const budgetMs = Number.isFinite(deps.budgetMs) && deps.budgetMs > 0
		? deps.budgetMs
		: OPENCODE_MULTI_ACCOUNT_BUDGET_MS;
	let settingsSvc;
	try {
		settingsSvc = ctx?.get?.("settings");
	} catch {
		settingsSvc = undefined;
	}
	const openCodeSettings = readOpenCodeSettingsStrict(settingsSvc);
	if (!openCodeSettings.ok) {
		const legacyHost = openCodeSettings.reason === "settings-service-missing"
			|| openCodeSettings.reason === "settings-has-no-read-method";
		if (!legacyHost) {
			return {
				configured: true, failed: true, failedId: "opencode-go",
				failedReason: "provider-unavailable（宿主设置读取失败）",
			};
		}
	}
	const parsed = openCodeSettings.ok ? parseOpenCodeAccounts(openCodeSettings.value) : { multi: false };
	if (parsed.error) {
		return {
			configured: true, failed: true, failedId: "opencode-go",
			failedReason: "provider-unavailable（账号配置无法读取）",
		};
	}
	if (parsed.multi) {
		// 仅启用账号进入凭据解析/并发/超时预算队列（在凭据与超时分支前过滤停用账号）；按原索引回填结果。
		const outcomes = new Array(parsed.accounts.length);
		const enabledEntries = parsed.accounts
			.map((account, index) => ({ account, index }))
			.filter((entry) => entry.account.enabled === true);
		if (enabledEntries.length > 0) {
			const budget = createOpenCodeBudget(budgetMs);
			try {
				await mapWithConcurrency(enabledEntries, OPENCODE_ACCOUNT_CONCURRENCY, async ({ account, index }) => {
					if (budget.remaining() <= 0) {
						outcomes[index] = { available: false, failure: ACCOUNT_FAILURE.timeout };
						return;
					}
					const task = fetchOpenCodeAccountUsage(ctx, account, fetchImpl, timeoutMs, budget);
					outcomes[index] = await settleOpenCodeAccount(task, timeoutMs, budget);
				});
			} finally {
				budget.dispose();
			}
		}
		const accounts = parsed.accounts.map((account, index) => {
			if (account.enabled !== true) {
				// 停用账号：不查询、非活动、无 failure/配额字段，顺序保持设置顺序。
				return { id: account.id, label: account.label, active: false, disabled: true, available: false };
			}
			const outcome = outcomes[index] ?? { available: false, failure: ACCOUNT_FAILURE.timeout };
			const base = { id: account.id, label: account.label, active: account.active === true };
			if (outcome.available) {
				return { ...base, available: true, ...(Array.isArray(outcome.windows) ? { windows: outcome.windows } : {}) };
			}
			return { ...base, available: false, failure: outcome.failure };
		});
		// parser 已按 previewRefOf 计算唯一 active（仅启用账号；全停用时无 active）。
		const activeIndex = parsed.accounts.findIndex((account) => account.active === true && account.enabled === true);
		const activeAccount = activeIndex >= 0 ? accounts[activeIndex] : undefined;
		return {
			configured: true,
			source: {
				id: "opencode-go",
				title: "OpenCode Go",
				kind: "quota",
				accounts,
				// top-level 只复制 active 账号成功结果的 windows（不合计）；失败/不存在/停用时省略。
				...(activeAccount?.available && Array.isArray(activeAccount.windows)
					? { windows: activeAccount.windows }
					: {}),
			},
		};
	}
	// legacy：accounts 缺失/空/旧宿主 → 与既有单凭据路径一致；有 OpenCode Go 设置行时先尊重其 apiKeyEnv。
	let profile;
	try {
		// issue #21：与 codexProxyUrl 同一种写法（可选链），同样受"0.2.0 移除 settings.get()"影响。
		// 此处目前**碰巧仍有数据**（额度走的是凭据解析路径，profile 只用于取 apiKeyEnv），
		// 但同一形式的读取必须一并改为跨代版本——否则换个宿主版本就会静默失效。
		const section = readSettingsSection(settingsSvc, "llm-pi-ai");
		profile = section?.providers?.["opencode-go"];
	} catch {
		profile = undefined;
	}
	let key;
	const preferredRef = openCodeSettings.ok ? openCodeLegacyRef(openCodeSettings.value) : undefined;
	if (preferredRef) key = await resolveCredentialValue(ctx, preferredRef);
	if (!key) key = await resolveOpenCodeCredential(ctx, profile?.apiKeyEnv);
	if (!key) return { configured: false };
	try {
		const response = await fetchImpl(OPENCODE_USAGE_URL, {
			headers: { authorization: `Bearer ${key}`, accept: "application/json" },
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!response.ok) {
			await response.body?.cancel();
			return { configured: true, failed: true, failedId: "opencode-go", failedReason: `HTTP ${response.status}` };
		}
		const source = normalizeOpenCodeUsage(await response.json());
		return { configured: true, source: { id: "opencode-go", title: "OpenCode Go", kind: "quota", ...source } };
	} catch (err) {
		return { configured: true, failed: true, failedId: "opencode-go", failedReason: safeFailureReason(err) };
	}
}

/** 导出以便 GitHub #113 单测；deps 仅用于隔离测试注入 fetch / 插件加载 / 超时。 */
export async function queryAccountUsage(ctx, deps = {}) {
	const results = await Promise.all([
		queryDeepSeekUsage(ctx, deps),
		queryCodexUsage(ctx, deps),
		queryOpenCodeUsage(ctx, deps),
	]);
	const sources = results.filter((result) => result?.source).map((result) => result.source);
	const failures = results.filter((result) => result?.configured === true && result?.failed === true);
	return {
		ok: true,
		fetchedAt: new Date().toISOString(),
		sources,
		availableCount: sources.length,
		failedCount: failures.length,
		// v3.1.6(issue #21)：此前只给 failedCount。用户看到的是「Codex 整块消失」，
		// 却无法判断是凭据没配、网络不通、还是插件读不到宿主配置——定位只能靠猜。
		// 现在把**哪个来源失败、为什么失败**一并给出（无失败时省略该字段，保持响应稳定）。
		...(failures.length > 0 ? {
			failures: failures.map((result) => ({
				id: result.failedId ?? "unknown",
				reason: result.failedReason ?? "未提供原因",
			})),
		} : {}),
	};
}

/**
 * 请求级取消：客户端断开（超时 / 关页面 / 切网络）时，停止服务端仍在进行的扫描。
 *
 * **为什么需要**（issue #20）：`/sessions` 的代价与历史语料规模成正比——实测单次请求
 * 72 秒、约 95 CPU-秒、读取 1.24 GB，而客户端通常三十秒就超时走人了。宿主**本来就支持
 * 取消**（`listSessions(signal?)`、`readTitleSnapshots(ids, signal?)`，持久化层还会
 * `signal.throwIfAborted()`），插件此前一处都没传，于是断开的请求照样跑完：
 * 实测**约 86% 的算力与 I/O 花在已经离开的客户端上**，并发重试时还会互相叠加。
 *
 * **为什么在 `res` 的 close 上判 `writableEnded`**：正常完成的响应同样会触发 close，
 * 不判就会把每一次成功响应都当成取消。
 *
 * 监听器刻意**不显式移除**：`res` 是每请求一个的对象，请求结束即随对象回收，不存在
 * 跨请求累积；而在响应之后再触发 abort 也没有任何等待者，是无害的空操作。
 */
export const requestAbort = (res) => {
	const ac = new AbortController();
	res.once("close", () => {
		if (!res.writableEnded) ac.abort();
	});
	return ac.signal;
};

/**
 * 首个 root agent（无 root 时退回任意 agent）。
 *
 * issue #112：DSH 0.2.2-rc.2 的 AgentRegistry 移除了 roots。旧实现直接
 * 调用 roots 属性会在 rc.2 下抛 TypeError，导致 /catalog 500、diagnostics
 * modelsRpc=false。这里按能力探测：roots 是函数才调用；空/抛错/缺失都退回 list；
 * 两者都不可用返回 undefined，绝不向上抛。
 */
export function firstAgent(agents) {
	if (!agents || (typeof agents !== "object" && typeof agents !== "function")) return undefined;
	// 属性读取（含 getter 抛错）也必须在 try 内：rc.2 宿主/代理对象可能在
	// agents["roots"] 的 getter 里直接抛异常，不能连 list fallback 都拿不到。
	try {
		const rootsOf = agents["roots"];
		if (typeof rootsOf === "function") {
			const roots = rootsOf.call(agents);
			if (Array.isArray(roots) && roots.length > 0) return roots[0];
		}
	} catch {
		// rc.2 / 旧宿主异常：继续走 list fallback
	}
	try {
		const listOf = agents.list;
		if (typeof listOf === "function") {
			const list = listOf.call(agents);
			if (Array.isArray(list) && list.length > 0) return list[0];
		}
	} catch {
		// 无可用 agent
	}
	return undefined;
}

/**
 * 插件使用的 Remote 端点 → **当前宿主端点名**（v3.1.5 起的改名表，与 `RPC_PAYLOAD_ADAPTER`
 * 同为内核 RPC 契约的适配层；网关按 `<namespace>/<method>` 严格查表）。
 *
 * 原先定义在 `apply` 内。`0.2.3-alpha.4` 起部分方法对应**多个代际名字**，探测逻辑需要
 * 「按序尝试」，因此把表上移到模块级并导出候选序列供离线端点契约用例读取。
 */
const RPC_ENDPOINT_RENAMES = Object.freeze({
	"session.models": "session/modelCatalog",
	"session.control": "session/control",
	"session.prompt": "session/prompt",
	"session.attachment": "session/attachment",
	"session.updateQueue": "session/updateQueue",
	"session.selectModel": "session/selectModel",
	"session.cancel": "session/cancel",
	"session.fork": "session/fork",
	"workspace.archiveSession": "workspace/archiveSession",
	"settings.update": "settings/update",
	"subagent.interrupt": "subagents/interruptByParent",
	"goal.create": "goals/create",
	"goal.pause": "goals/pause",
	"goal.resume": "goals/resume",
	"goal.complete": "goals/complete",
});

/**
 * ADR 0017：`0.2.3-alpha.4` 把 `session/modelCatalog` 改名为 `models/catalog`
 * （两代描述符参数都是 `[]`，结果字段 default/routableProviders/groups/failures 同形）。
 * 旧名在 alpha.4 下会被网关以 `gateway/invocation-unavailable` 拒绝；这类变更**不报错**，
 * 只会让 `/m/api/catalog` 返回 200 + 空列表（手机只显示"暂无模型"），所以只能靠
 * 「按序探测 + 只对端点不存在回退」发现（ADR 0017 的静默漂移形态）。
 *
 * 值是**候选序列**：首项恒为 `RPC_ENDPOINT_RENAMES` 里的当前名（即 `0.2.2-rc.5` /
 * `0.2.3-alpha.3` 等主流宿主的名字，零额外调用），其后是按代际新增的别名。
 * 单元素序列表示该方法没有别名。等 `0.2.3` 转 rc/stable 后把首项换成新名即可
 * （`test/host-compat-023-*` 同时钉住两种宿主形状，翻转不会漏测）。
 *
 * 导出供端点契约用例读取（`test/host-compat-023-endpoint-contract.test.mjs`）。
 */
const RPC_ENDPOINT_ALIASES = Object.freeze({
	"session.models": Object.freeze(["models/catalog"]),
	"subagent.interrupt": Object.freeze(["subagents/interruptByUser"]),
});
export const RPC_ENDPOINT_CANDIDATES = Object.freeze(Object.fromEntries(
	Object.entries(RPC_ENDPOINT_RENAMES).map(([method, endpoint]) => [
		method,
		Object.freeze([endpoint, ...(RPC_ENDPOINT_ALIASES[method] ?? [])]),
	]),
));

/**
 * 插件主体。
 * @param {object} ctx 插件上下文。
 * @param {object} config 插件配置。
 * @param {object} [runtime] 测试注入点（可选）：`voiceFetch` 用于替换云端 ASR 的 fetch；
 *   生产不传时使用 `globalThis.fetch`。两种调用方式行为一致，仅网络实现可替换。
 */
export function apply(ctx, config, runtime = {}) {
	const basePath = config.path;
	const consentTtlOverride = Number(ctx.get?.("workspaceImageConsentTtlMs"));
	const imageConsentStore = createWorkspaceImageConsentStore(
		Number.isFinite(consentTtlOverride) && consentTtlOverride > 0 ? { ttlMs: consentTtlOverride } : {},
	);
	const gitRead = createGitReadService(ctx, {
		onChanged: (repositoryId, changeKind = "refs") => broadcast({ type: "git/changed", repositoryId, changeKind }),
	});
	const authEnabled = config.authToken !== "";
	// ── LAN 桥（v2.9.0）配置归一（apply 作用域：bootstrap/qr-config/diagnostics 也要读） ──
	const lanEnabled = Boolean(config.lanBridge?.enabled);
	const lanPort = config.lanBridge?.port ?? 3080;
	const lanHost = config.lanBridge?.host ?? "0.0.0.0";
	// ── 真实来源 IP 的内部通道（v3.1.5 S9）────────────────────────────
	// 场景：桌面版 webserver 只听回环，LAN 请求全部经桥转发 → 上游看到的 socket 恒为 127.0.0.1，
	// 于是登录限流把"所有手机"记成同一个来源：攻击者失败 10 次即可把合法用户锁在 429 之外
	// （反向也一样，攻击流量永远记不到攻击者头上）。
	// 修法：桥把 LAN 侧真实来源 IP 放进一个**内部头**（覆盖客户端传入的同名头），上游仅在
	// 「连接确实来自回环」且「值里的随机 nonce 与本进程一致」时才采信——nonce 只存在于本进程
	// 内存、不出现在任何响应里，因此本机其它进程/浏览器页面也无法伪造它来刷掉限流桶。
	const CLIENT_IP_HEADER = "x-dsh-mobile-client-ip";
	const bridgeIpToken = randomUUID();
	let lanServer = null;
	// 实际监听成功才算可用（绑定失败时 QR/地址回退回环，不指向死端口）
	let lanBridgeListening = false;
	// 在网桥连接集（卸载时全部销毁，不留半开）
	const lanBridgeSockets = new Set();
	if (!authEnabled) {
		ctx.logger.warn(
			"mobile-remote: 未配置访问口令（authToken），移动 API 仅允许本机访问。远程连接请配置强口令（见 docs/04-security.md）"
		);
	} else if (config.authToken.length < 16) {
		// v2.9.0 review(B6)：弱口令告警(仅警告不阻断，避免既有用户升级即断)
		ctx.logger.warn("mobile-remote: authToken 短于 16 字符，建议更换为 ≥16 字符强随机口令");
	}

	// ── 移动端动作注册表服务（插件契约 v0.1，docs/03-api.md §6.8） ──
	const actionEntries = new Map();
	const mobileActions = {
		register(spec) {
			if (typeof spec?.id !== "string" || spec.id === "") throw new Error("mobile-actions: action id must be a non-empty string");
			if (actionEntries.has(spec.id)) throw new Error(`mobile-actions: duplicate action id "${spec.id}"`);
			if (typeof spec?.handler !== "function") throw new Error(`mobile-actions: action "${spec.id}" needs a handler`);
			actionEntries.set(spec.id, {
				id: spec.id,
				title: String(spec.title ?? spec.id),
				icon: String(spec.icon ?? "zap"),
				fields: Array.isArray(spec.fields) ? spec.fields : [],
				handler: spec.handler,
			});
		},
		unregister(id) {
			actionEntries.delete(id);
		},
		list() {
			return [...actionEntries.values()].map(({ id, title, icon, fields }) => ({ id, title, icon, fields }));
		},
	};
	ctx.provide("mobileActions", mobileActions);

	// ── 通知中心：事件流聚合 + 已读持久化（文件，不用 settings 服务——无 fiber 的 HTTP 回调里调 settings 会崩进程） ──
	let currentInstallation;
	const mobileHostId = () => currentInstallation ??= installationId();
	const READ_FILE = join(homedir(), ".dsh", "mobile-remote", "read-notifs.json");
	const notifStore = new Map(); // id -> { kind, sessionId, title, detail, time }
	const readIds = new Set();
	// issue #20：标题事实按 session persistence revision 持久化；旧宿主没有 stat 时
	// 保留 5 分钟进程内缓存作为兼容降级。缓存只存标题，不阻塞首次列表响应。
	const titleCache = new Map(); // sessionId -> { title: string|null, at: ms }，非支持后端降级
	const TITLE_CACHE_TTL = 5 * 60 * 1000;
	// 通用 Persistence API 只保证 revision 在同一 service instance 内可比较。
	// 当前 JSONL 0.2.0-rc.2 的实现使用稳定文件 stat 元组（V3 再加语料 SHA）；
	// 仅对这个已知 token 形状 + 固定 root/encoding 开启跨重启命中，未知 provider fail closed。
	// 若宿主改变 revision 构造，即使字段形状不变也必须 bump jsonl-stat-v1 scheme tag。
	const isKnownJsonlRevision = (revision) => {
		if (typeof revision !== "string") return false;
		const parts = revision.split(":");
		return (parts.length === 5 || parts.length === 6)
			&& parts.slice(0, 5).every((part) => /^-?\d+$/.test(part))
			&& (parts.length === 5 || /^[0-9a-f]{64}$/.test(parts[5]));
	};
	const persistentTitleCache = createTitleCache({
		file: join(homedir(), ".dsh", "mobile-remote", "session-titles.json"),
	});
	persistentTitleCache.load();
	// One cancellable revision-list snapshot per shared refresh pass. JSONL V3 stat(id)
	// recomputes a corpus hash per id; list() computes that hash once for the whole corpus.
	const titleRevisionLists = new WeakMap();
	const readTitleRevisionList = (persistence, signal) => {
		let pending = titleRevisionLists.get(signal);
		if (!pending) {
			pending = Promise.resolve()
				.then(() => persistence.list({ signal }))
				.then((snapshots) => new Map((Array.isArray(snapshots) ? snapshots : [])
					.map((snapshot) => [snapshot?.header?.id, snapshot])))
				.catch((error) => {
					if (signal.aborted) throw error;
					return new Map();
				});
			titleRevisionLists.set(signal, pending);
		}
		return pending;
	};
	let titleCacheFlushTimer = null;
	const flushTitleCache = () => {
		if (titleCacheFlushTimer) clearTimeout(titleCacheFlushTimer);
		titleCacheFlushTimer = null;
		persistentTitleCache.flush();
	};
	const scheduleTitleCacheFlush = () => {
		if (titleCacheFlushTimer) return;
		titleCacheFlushTimer = setTimeout(() => {
			titleCacheFlushTimer = null;
			persistentTitleCache.flush();
		}, 100);
		titleCacheFlushTimer.unref?.();
	};
	const titleRefresher = createSessionTitleRefresher({
		readRevision: async (id, signal) => {
			const persistence = ctx.get("sessionPersistence");
			const config = persistence?.config;
			const compression = config?.compression ?? "zstd";
			if (
				persistence?.name !== "session-persistence-jsonl"
				|| typeof config?.root !== "string"
				|| config.root === ""
				|| (compression !== "none" && compression !== "zstd")
				|| (typeof persistence.list !== "function" && typeof persistence.stat !== "function")
			) return null;
			const snapshot = typeof persistence.list === "function"
				? (await readTitleRevisionList(persistence, signal)).get(id)
				: await persistence.stat(id, { signal });
			if (!isKnownJsonlRevision(snapshot?.revision)) return null;
			// Root + encoding isolate persisted tokens from other stores; scheme tag invalidates
			// entries if the known JSONL stat-revision representation changes.
			return `jsonl-stat-v1:${JSON.stringify([resolve(config.root), compression, snapshot.revision])}`;
		},
		// issue #20 评审（note 904）：`readTitleSnapshots` **不是点读**——真实调用链是
		// readTitleSnapshots → SessionCorpus.projectMany → listPersisted → persistence.list()，
		// 每次调用都会枚举整个语料（逐文件读 header + stat，含历史代的语料 revision 哈希）。
		// 因此这里对**整轮 miss 只发一次**批量调用：枚举次数与 N 无关；该调用内部的读取
		// 并发由宿主自己的 `persistedReadConcurrency`（默认 4，projectMany 的有界 worker）约束，
		// 插件不再叠加任何 per-id 扇出。逐个 `readTitleSnapshot` 只作为旧宿主/整批故障的兜底，
		// 且用有界 worker（≤4）跑，避免把 N 个自带全量枚举的点读一次性并发出去。
		readTitles: async (ids, signal) => {
			const query = ctx.get("sessionQuery");
			if (typeof query?.readTitleSnapshots === "function") {
				try {
					const snapshots = await query.readTitleSnapshots(ids, signal);
					return new Map(ids.map((id, index) => {
						const result = snapshots?.[index];
						const rawTitle = result?.status === "fulfilled" ? result.value?.title?.title : undefined;
						return [id, result?.status === "fulfilled"
							? { ok: true, title: typeof rawTitle === "string" ? rawTitle : null }
							: { ok: false }];
					}));
				} catch (error) {
					if (signal.aborted) throw error;
					// 整批接口故障时保留旧宿主逐个兜底。
				}
			}
			if (typeof query?.readTitleSnapshot !== "function") return new Map();
			// 评审 note 908：派发前查取消——本轮已 abort 时不得再开新的读取（否则取消清理期间
			// 又叠加一路，与"≤4 读取宽度"和"取消即停"两条约定同时冲突）。
			if (signal?.aborted) throw signal.reason ?? new Error("session title refresh aborted");
			const results = await mapBounded(ids, TITLE_FALLBACK_READ_WIDTH, async (id) => {
				try {
					if (signal?.aborted) throw signal.reason ?? new Error("session title refresh aborted");
					const snapshot = await query.readTitleSnapshot(id, signal);
					return [id, { ok: true, title: typeof snapshot?.title?.title === "string" ? snapshot.title.title : null }];
				} catch (error) {
					if (signal.aborted) throw error;
					return [id, { ok: false }];
				}
			});
			return new Map(results);
		},
		getCachedTitle: (id, revision) => {
			if (revision !== null) return persistentTitleCache.get(id, revision);
			const cached = titleCache.get(id);
			return cached && Date.now() - cached.at < TITLE_CACHE_TTL
				? { hit: true, title: cached.title }
				: { hit: false };
		},
		setCachedTitle: (id, revision, title) => {
			if (revision !== null) persistentTitleCache.set(id, revision, title);
			titleCache.set(id, { title, at: Date.now() });
		},
		onCacheChange: scheduleTitleCacheFlush,
	});
	const resolveSessionTitles = (ids, signal, budgetMs = DEFAULT_TITLE_REFRESH_BUDGET_MS, options = {}) => titleRefresher.refresh(ids, {
		signal,
		budgetMs,
		...options,
	});
	const remainingTitleBudgetMs = (startedAt) => Math.max(
		0,
		DEFAULT_TITLE_REFRESH_BUDGET_MS - (performance.now() - startedAt),
	);
	// issue #27：枚举有自己的预算，与标题折叠预算**解耦**（见 Config.enumerationBudgetMs）。
	// 枚举是端点的核心数据；宿主刚重启时内核语料是冷的，枚举必然超过 1.5s 的标题预算，
	// 用标题预算掐枚举会让冷启动首次请求直接 504（而不是返回列表）。
	// 宿主传进来的是**原始** config（schema 默认值不在这里生效）→ 缺字段必须回落默认值，
	// 否则 `undefined - elapsed` 得到 NaN、`setTimeout(NaN)` 立即触发，冷启动会被误判成超时。
	const enumerationBudgetMs = Number.isFinite(config?.enumerationBudgetMs)
		? config.enumerationBudgetMs
		: DEFAULT_ENUMERATION_BUDGET_MS;
	// issue #28 复核 BLOCKING 1：**预热与 HTTP 共享同一次在途枚举**。
	// 之前预热与请求各自 new controller、各发一次 `listSessions`（评审实测 lists=2 / maxActive=2），
	// 违背「撞上预热不重复全量工作」。改为 owner 模型：
	//   - 在途枚举只有一份，后来者按 owner 加入同一个 promise；
	//   - 一个 owner 退出只移除自己，**全部** owner 都走了才中止底层 listSessions；
	//   - 失败/超时/完成都清空槽位——下一次请求重新枚举，列表保持新鲜（不缓存陈旧结果）。
	let sharedEnumeration = null;
	const runSharedEnumeration = (query) => {
		const controller = new AbortController();
		const shared = { controller, owners: new Set(), settled: false, promise: null };
		let timedOut = false;
		let timer;
		let abortHandler;
		if (enumerationBudgetMs === 0) {
			timedOut = true;
			controller.abort(new Error("session enumeration exceeded its budget"));
		} else {
			timer = setTimeout(() => {
				timedOut = true;
				controller.abort(new Error("session enumeration exceeded its budget"));
			}, enumerationBudgetMs);
		}
		shared.promise = (async () => {
			try {
				if (controller.signal.aborted) return { ok: false, timedOut };
				const aborted = new Promise((resolve) => {
					abortHandler = () => resolve({ kind: "aborted" });
					controller.signal.addEventListener("abort", abortHandler, { once: true });
					if (controller.signal.aborted) abortHandler();
				});
				const listed = Promise.resolve()
					.then(() => query.listSessions(controller.signal))
					.then((records) => ({ kind: "records", records }), () => ({ kind: "failed" }));
				const result = await Promise.race([listed, aborted]);
				if (result.kind !== "records" || controller.signal.aborted) return { ok: false, timedOut };
				return { ok: true, records: result.records };
			} finally {
				shared.settled = true;
				if (timer) clearTimeout(timer);
				if (abortHandler) controller.signal.removeEventListener("abort", abortHandler);
				if (sharedEnumeration === shared) sharedEnumeration = null;
			}
		})();
		sharedEnumeration = shared;
		return shared;
	};
	const enumerateSessionsShared = async (query, clientSignal) => {
		if (typeof query?.listSessions !== "function") return { ok: false, timedOut: false };
		let shared = sharedEnumeration;
		if (shared?.controller.signal.aborted) shared = null; // 已退休：重新开始
		if (!shared) shared = runSharedEnumeration(query);
		const owner = Symbol("session-enumeration-owner");
		shared.owners.add(owner);
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			shared.owners.delete(owner);
			// 只在**仍在途**时中止：正常完成之后不得把信号翻成 aborted（完成不是取消）
			if (shared.owners.size === 0 && !shared.settled && !shared.controller.signal.aborted) {
				// 全部 owner 都走了：中止底层枚举并退休，后来者重新开始
				shared.controller.abort(new Error("all session enumeration owners left"));
				if (sharedEnumeration === shared) sharedEnumeration = null;
			}
		};
		let abortHandler;
		const interrupted = new Promise((resolve) => {
			if (clientSignal) {
				abortHandler = () => resolve({ kind: "caller-aborted" });
				clientSignal.addEventListener("abort", abortHandler, { once: true });
				if (clientSignal.aborted) abortHandler();
			}
		});
		try {
			const outcome = await Promise.race([shared.promise, interrupted]);
			if (outcome?.kind === "caller-aborted") return { ok: false, timedOut: false };
			return outcome;
		} finally {
			if (clientSignal && abortHandler) clientSignal.removeEventListener("abort", abortHandler);
			release();
		}
	};
	// issue #28：宿主冷启动预热。冷路径会长时间占住事件循环（实测同一窗口内不碰语料的
	// `/m/api/bootstrap` 被推迟 8.48 秒），用户重启宿主后第一次 `/sessions` 可能要等 10–60 秒，
	// 远超 App 的 15 秒超时——而预算/定时器在这种阻塞下无法准时触发（#27 的 12 秒预算就因此没跑）。
	// 这里在初始化后主动跑一遍**与请求同一条**路径（枚举 → 标题折叠）：
	//   - 枚举走 `enumerateSessionsShared`：与请求**共享同一次在途枚举**（评审 BLOCKING 1），
	//     用户撞上预热时不会重复一次全量枚举；
	//   - 标题折叠用预热**自己的有限生命期**，且不允许提升为永久后台（评审 BLOCKING 2）——
	//     否则一次挂住的预热会让之后健康的请求一直 join 这个坏 run、只拿到短码。
	const WARM_UP_DELAY_MS = 1_000; // 给宿主自身启动留一点时间，又远早于人工打开 App
	const warmUpTitleBudgetMs = Number.isFinite(config?.warmUpTitleBudgetMs)
		? config.warmUpTitleBudgetMs
		: DEFAULT_WARM_UP_TITLE_BUDGET_MS;
	let warmUpTimer = null;
	let warmUpController = null;
	const warmUpSessionList = () => {
		warmUpTimer = null;
		if (disposed) return;
		const query = ctx.get("sessionQuery");
		if (typeof query?.listSessions !== "function") return;
		const controller = new AbortController();
		warmUpController = controller;
		void (async () => {
			try {
				const enumeration = await enumerateSessionsShared(query, controller.signal);
				if (disposed || !enumeration.ok) return;
				const ids = (enumeration.records ?? [])
					.map((record) => record?.header?.id)
					.filter((id) => typeof id === "string" && id !== "");
				if (ids.length === 0) return;
				// `runDeadlineMs` 是**源级**政策（评审复核 2）：它不因后来 HTTP 调用者把 run
				// 提升为永久后台而失效——到点即中止并退休坏 run，健康请求随后可重新读取。
				await resolveSessionTitles(ids, controller.signal, warmUpTitleBudgetMs, {
					backgroundOnBudget: false,
					runDeadlineMs: warmUpTitleBudgetMs,
				});
			} catch {
				// 预热失败不影响任何请求：真正的错误由请求路径自己上报
			} finally {
				if (warmUpController === controller) warmUpController = null;
			}
		})();
	};
	if (config?.warmUpOnStart !== false) {
		warmUpTimer = setTimeout(warmUpSessionList, WARM_UP_DELAY_MS);
		warmUpTimer.unref?.();
	}
	/**
	 * 审批/问询在手机在线时的保持时长默认值：1 小时。
	 *
	 * 原本是 120 秒——人工处理一个需要看代码的审批（尤其手机上）经常来不及，
	 * 超时后按 unavailable 结算，用户看到的是"莫名其妙失败了"。
	 * 可用 config.pendingTimeoutMs 覆盖。
	 */
	const DEFAULT_PENDING_TIMEOUT_MS = 60 * 60_000;
	/**
	 * 手机端待办等待上限能力位（bootstrap 与 SSE hello 同判据、同形状）。
	 *
	 * 离线不超时方案：手机离线时**不再按 `offlineHoldMs`（旧默认 5 分钟）超时**，
	 * 与「离线条目不按时间消失」一致——条目靠结算 / 另一端先答 / Context 释放 /
	 * 容量逐出清理。因此：
	 *   - `onlineMs` 仍是在线 fail-close 上限（默认 1 小时）；
	 *   - `offlineMs` 固定为 0：**0 表示「无时间上限」**，不是「立即取消」；
	 *   - `offlineNoTimeout: true` 是给 App 的显式语义位：读到它就不要展示
	 *     「离线 5 分钟后取消」类倒计时/提示。旧宿主没有该位 → App 保持旧行为。
	 *   - `offlineTakeover` 表示离线时手机侧是否仍建条目（`offlineHoldMs > 0`，
	 *     0 = 恢复 v3.2.0「离线一律交桌面 GUI」）。
	 */
	const holdCapabilityOf = () => ({
		version: 1,
		onlineMs: Math.max(0, Number(config.pendingTimeoutMs ?? DEFAULT_PENDING_TIMEOUT_MS) || 0),
		offlineMs: 0,
		offlineNoTimeout: true,
		offlineTakeover: Math.max(0, Number(config.offlineHoldMs ?? 300_000) || 0) > 0,
	});
	const NOTIF_MAX = 100;
	let catalogCache = null; // { at, body } 15 秒 TTL
	let balanceCache = null; // { at, body } 余额缓存 60 秒 TTL（官方 API 抖动时兜底）
	// 用量与额度查询快照：60 秒 TTL、2 秒强刷防连点、并发共享 in-flight；账号级失败仍缓存。
	const accountUsageCache = createAccountUsageCache({
		query: () => queryAccountUsage(ctx),
		accountScope: () => accountUsageScope(ctx),
	});

	// ── 移动端「排队」持存区（v3.0.0 review 落实 · 方案 A）──────────────────
	// 语义：运行中由移动端 followup 发送的消息**不交给内核 next-turn**（内核会在当前轮结束的
	// 瞬间自动认领执行——PC 端同款语义，用户在移动端不想要），而是先在插件侧暂存：
	// + agent 真正空闲（整个任务/目标结束）后按序自动释放（followup → 新轮次执行）；
	// + dock 行操作全部在插件侧完成：删除/编辑永远成功（无"已被认领"竞态）；插队=立即 steer
	//   注入当前运行（下一步边界执行，与 PC 端插队一致）。
	// 持久化到文件（与 read-notifs 同目录），插件重启不丢暂存消息。
	const HELD_FILE = join(homedir(), ".dsh", "mobile-remote", "held-queue.json");
	const heldQueue = new Map(); // sessionId -> [{ id, text, images?, at }]
	const heldOf = (sessionId) => heldQueue.get(sessionId) ?? [];
	const persistHeld = () => {
		try {
			mkdirSync(join(homedir(), ".dsh", "mobile-remote"), { recursive: true });
			const tmp = HELD_FILE + ".tmp";
			writeFileSync(tmp, JSON.stringify({ held: Object.fromEntries(heldQueue) }), "utf8");
			renameSync(tmp, HELD_FILE);
		} catch {
			// 写入失败仅影响暂存持久化
		}
	};
	const loadHeld = () => {
		try {
			const doc = JSON.parse(readFileSync(HELD_FILE, "utf8"));
			const held = doc?.held;
			if (held && typeof held === "object") {
				for (const [sid, list] of Object.entries(held)) {
					if (Array.isArray(list)) {
						heldQueue.set(sid, list
							// v3.0.0 图像链路：图片条目允许 text 为空（图像独占）；仅保留有内容(文本或图)的条目
							.filter((m) => typeof m?.id === "string" && m.id !== "" && (typeof m?.text === "string" || Array.isArray(m?.images) && m.images.length > 0))
							.map((m) => ({
								id: m.id,
								text: typeof m.text === "string" ? m.text : "",
								...(Array.isArray(m.images) && m.images.length > 0
									? { images: m.images.filter((im) => im && typeof im?.data === "string" && typeof im?.mediaType === "string") }
									: {}),
								at: Number(m.at) || 0,
							})));
					}
				}
			}
		} catch {
			// 文件不存在或损坏：保持内存态
		}
	};

	// ── v3.0.0(热修 05)：发送回执区（requestId 幂等）────────────────────────
	// 语义：客户端为每次发送生成 requestId；服务端在**投递之前**占位 in-progress，处理完成后
	// 记录结果快照（含 messageId/accepted/note/mode）。同一 sessionId+requestId 的重复请求
	// **直接返回第一次结果，不再投递**——这是「Connection reset by peer 后重试不产生重复消息」的根基。
	// 边界：单进程内 + TTL(15min) 幂等；进程重启后回执丢失，超期同 id 重试可能重复投递一次（已文档化）。
	const RECEIPT_FILE = join(homedir(), ".dsh", "mobile-remote", "send-receipts.json");
	const RECEIPT_TTL = 15 * 60 * 1000;
	const RECEIPT_MAX = 2000;
	const sendReceipts = new Map(); // key -> { status: "in-progress"|"done"|"error", result, at }
	const receiptKeyOf = (sessionId, targetId, requestId) => `${sessionId ?? `root:${targetId}`}:${requestId}`;
	const persistReceipts = () => {
		try {
			mkdirSync(join(homedir(), ".dsh", "mobile-remote"), { recursive: true });
			const tmp = RECEIPT_FILE + ".tmp";
			writeFileSync(tmp, JSON.stringify({ receipts: Object.fromEntries(sendReceipts) }), "utf8");
			renameSync(tmp, RECEIPT_FILE);
		} catch {
			// 写入失败仅影响回执持久化
		}
	};
	// v3.0.0(热修 08)：委托顶层纯函数（全量清理、返回是否有删除；供读取路径判断是否需要持久化）
	const pruneReceipts = () => pruneReceiptMap(sendReceipts, Date.now(), RECEIPT_TTL, RECEIPT_MAX);
	const loadReceipts = () => {
		try {
			const doc = JSON.parse(readFileSync(RECEIPT_FILE, "utf8"));
			const receipts = doc?.receipts;
			if (receipts && typeof receipts === "object") {
				const now = Date.now();
				for (const [k, v] of Object.entries(receipts)) {
					if (!v || typeof v !== "object") continue;
					if (typeof v.status !== "string" || !["done", "error"].includes(v.status)) continue;
					if (now - Number(v.at) > RECEIPT_TTL) continue;
					sendReceipts.set(k, { status: v.status, result: v.result ?? null, at: Number(v.at) || now });
				}
			}
		} catch {
			// 文件不存在或损坏：保持内存态
		}
	};
	// 测试钩子：DSH_MOBILE_REMOTE_DROP_RESPONSE=1 —— /send 处理后销毁连接不回包（模拟"响应回程被切断"）
	const DROP_RESPONSE_HOOK = process.env.DSH_MOBILE_REMOTE_DROP_RESPONSE === "1";
	/** 会话队列统一视图：内核 inbox 行 + 插件持存行（持存排最后=发送时序）。 */
	const queueRowsOf = (sessionId) => {
		const agents = ctx.get("agents");
		const agent = agents?.get(sessionId);
		const rows = [];
		if (agent?.inbox) {
			for (const msg of agent.inbox.nextTurn ?? []) rows.push({ id: msg.id, text: messageTextOf(msg), placement: "queued" });
			for (const msg of (agent.inbox.nextStep ?? []).filter((m) => m?.source?.kind !== "user")) rows.push({ id: msg.id, text: messageTextOf(msg), placement: "context" });
			for (const msg of (agent.inbox.nextStep ?? []).filter((m) => m?.source?.kind === "user")) rows.push({ id: msg.id, text: messageTextOf(msg), placement: "steering" });
		}
		for (const held of heldOf(sessionId)) {
			rows.push({
				id: held.id,
				// v3.0.0 图像链路：图片独占行预览「[图片] ×N」；文本+图则「文本 [图片] ×N」
				text: held.text && held.images?.length
					? `${held.text} [图片] ×${held.images.length}`
					: held.images?.length
						? `[图片] ×${held.images.length}`
						: held.text,
				placement: "queued",
			});
		}
		return rows;
	};
	const broadcastQueue = (sessionId) => {
		if (typeof sessionId !== "string" || sessionId === "") return;
		broadcast({ type: "mobile/queue", sessionId, rows: queueRowsOf(sessionId) });
	};
	/** 持存条目 → 内核 prompt content（文本+图 wire，与 PC 端同形状）。 */
	const heldContentOf = (h) => {
		const parts = [];
		if (h.text !== "") parts.push({ type: "text", text: h.text });
		for (const im of h.images ?? []) parts.push({ type: "image", mediaType: im.mediaType, data: im.data, ...(typeof im.name === "string" && im.name !== "" ? { name: im.name } : {}) });
		return parts;
	};
	/** 图片消息经内核 session.prompt 发送（与 PC 端同 wire；限额/降采样由内核负责）。 */
	const promptImage = (sessionId, mode, content) => apiRpc("session.prompt", { sessionId, mode, content }, 120_000);
	/** agent 空闲 → 释放持存消息（按发出时序 followup，新轮次执行；图片走 prompt）。
	 *  v3.1.5 S6：**逐条投递成功才移除**。此前是先把整队清空并落盘、再逐条投递——
	 *  followup 同步抛错或图片 prompt 异步失败时，消息既没发出去、也从持存队列里消失了
	 *  （静默丢消息）。现在失败条目保留待下次释放，异常只记日志、不冒进内核 emitter。 */
	const releaseHeld = (sessionId) => {
		const held = heldOf(sessionId);
		if (held.length === 0) return;
		const agents = ctx.get("agents");
		const agent = agents?.get(sessionId);
		if (!agent) return; // 会话不在内存：保留待下次
		const drop = (id) => {
			// 按 id 从**当前**队列里摘除：图片投递异步完成，不能拿循环开始时的快照覆盖
			heldQueue.set(sessionId, heldOf(sessionId).filter((row) => row.id !== id));
			persistHeld();
			broadcastQueue(sessionId);
		};
		let released = 0;
		let dispatching = 0;
		for (const h of held) {
			if (h.images?.length) {
				dispatching += 1;
				promptImage(agent.id, "queue", heldContentOf(h)).then(
					() => drop(h.id),
					(err) => {
						ctx.logger.warn(`mobile-remote: 释放图片消息失败，保留待下次(${sessionId}): ${err?.message ?? err}`);
					},
				);
			} else {
				try {
					const message = createUserMessage({ content: [{ type: "text", text: h.text }], source: { kind: "user" } });
					agent.followup(message);
				} catch (err) {
					ctx.logger.warn(`mobile-remote: 释放排队消息失败，保留待下次(${sessionId}): ${err?.message ?? err}`);
					continue;
				}
				drop(h.id);
				released += 1;
			}
		}
		ctx.logger.info?.(`mobile-remote: 任务结束，释放 ${released} 条排队消息${dispatching ? `（${dispatching} 条图片投递中，失败会保留）` : ""}（${sessionId}）`);
	};
	// 插件自身版本（package.json 读取缓存，bootstrap/诊断共用）
	let pluginVersionCache = null;
	const pluginVersion = () => {
		if (pluginVersionCache === null) {
			try {
				pluginVersionCache = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version ?? "unknown";
			} catch {
				pluginVersionCache = "unknown";
			}
		}
		return pluginVersionCache;
	};
	/**
	 * 当前 DSH 运行版本（供只读设置查看器显示"这台电脑的 DSH 版本"）。
	 *
	 * `profileContext` 只在由 dsh 启动的 profile 里存在（`dsh-app-boot` 的
	 * `ProfileContext.installAnchor` 指向该 profile 的安装锚点 package.json）。
	 * 取不到就返回空串——**不猜版本**：版本只用于展示，缺它不是错误。
	 */
	const readDshRuntimeVersion = () => {
		let anchor = "";
		try {
			const profileContext = ctx.get?.("profileContext");
			if (typeof profileContext?.installAnchor === "string") anchor = profileContext.installAnchor.trim();
		} catch { anchor = ""; }
		if (anchor === "") return "";
		try {
			const parsed = JSON.parse(readFileSync(anchor, "utf8"));
			const version = typeof parsed?.version === "string" ? parsed.version.trim() : "";
			return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version) ? version : "";
		} catch { return ""; }
	};
	// 运行形态判定（诊断 runtime.form）：
	// 桌面启动器并未给插件进程置 DSH_DESKTOP=1（真机验证发现恒显示 cli）——
	// 以 desktopBrowserAccess 服务（仅桌面版 v2.0.5+ 提供，LAN 桥转发同源判定）兜底。
	const runtimeForm = (ctx) => {
		if (process.env.DSH_DESKTOP === "1") return "desktop";
		try {
			return ctx.get("desktopBrowserAccess") !== undefined ? "desktop" : "cli";
		} catch {
			return "cli"; // 非桌面宿主（web profile / 纯 CLI）
		}
	};
	// 实时计数指标（/diagnostics runtime.metrics，v3.1.3，用户反馈）：
	// 手机在线数等真实数字，替代早期恒真的占位探测（sessionsList/notifications/actions ≥0
	// 恒 ✅，已随旧 era 项收敛不再输出）。App 诊断页按 label 直读；旧版 App 忽略未知字段。
	const runtimeMetrics = () => {
		let sessions = 0;
		let workspaces = 0;
		let agents = 0;
		try {
			sessions = ctx.get("sessions")?.list?.().length ?? 0;
		} catch {
			sessions = 0;
		}
		try {
			workspaces = ctx.get("workspaceRegistry")?.list?.().length ?? 0;
		} catch {
			workspaces = 0;
		}
		try {
			agents = ctx.get("agents")?.list?.().length ?? 0;
		} catch {
			agents = 0;
		}
		return {
			mobileOnline: connections.size, // SSE 在线手机连接数（0 = 手机离线）
			// issue #131：连接年龄/空闲/stalled 与满额驱逐/拒绝累计（排查 mobileOnline 占满）。
			...sseRuntimeMetrics(),
			agents, // 运行中 agent（会话运行时）数
			sessions, // 会话总数
			workspaces, // 工作区数
			pushChannels: config.pushUrls?.length ?? 0, // 已配置推送通道数
		};
	};
	let updateProfileIdentity = config.updates?.profileDirectory || process.cwd();
	try { updateProfileIdentity = config.updates?.profileDirectory || ctx.get("profileContext")?.dir || process.cwd(); } catch { /* Legacy host. */ }
	const releaseUpdater = new ReleaseUpdater({
		currentVersion: pluginVersion(),
		directory: join(homedir(), ".dsh", "mobile-remote", "release-updates",
			createHash("sha256").update(updateProfileIdentity).digest("hex").slice(0, 24)),
		config: config.updates ?? {}, form: () => runtimeForm(ctx),
		prepareInstall: preparePluginInstall,
	});
	const releaseUpdateCapability = () => {
		const candidate = releaseUpdater.status().candidate;
		return { version: 1, supported: true,
			app: candidate?.version === pluginVersion() ? {
				versionName: candidate.appVersionName, versionCode: candidate.appVersionCode,
			} : null };
	};
	const loadReadIds = () => {
		try {
			const raw = readFileSync(READ_FILE, "utf8");
			const doc = JSON.parse(raw);
			if (doc && Array.isArray(doc.readNotifs)) {
				readIds.clear();
				for (const id of doc.readNotifs) readIds.add(String(id));
			}
		} catch {
			// 文件不存在或损坏：保持内存态
		}
	};
	const persistReadIds = () => {
		try {
			mkdirSync(join(homedir(), ".dsh", "mobile-remote"), { recursive: true });
			const tmp = READ_FILE + ".tmp";
			writeFileSync(tmp, JSON.stringify({ readNotifs: [...readIds] }), "utf8");
			renameSync(tmp, READ_FILE);
		} catch {
			// 写入失败仅影响已读持久化，不影响其他功能
		}
	};
	// v2.9.0 review(M#8)：已读/删除标记去抖落盘（500ms 合并批量操作，避免每次请求同步全量写盘阻塞事件循环）
	let readPersistTimer = null;
	const scheduleReadPersist = () => {
		if (readPersistTimer) return;
		readPersistTimer = setTimeout(() => {
			readPersistTimer = null;
			persistReadIds();
		}, 500);
		readPersistTimer.unref?.();
	};

	// ── 会话活跃时间（插件本地持久化）；归档状态直接使用内核 workspaceRegistry（与 PC 端同一份） ──
	const ACTIVITY_FILE = join(homedir(), ".dsh", "mobile-remote", "session-activity.json");
	const activityMap = new Map(); // sessionId -> lastActivity(ms)
	// issue #124/#133：agent 所属主会话根缓存（agent/disposed 时仍能发合成 idle 帧）。
	const subagentRootCache = new Map(); // sessionId -> rootSessionId
	// issue #124/#133（复审 P2）：/sessions 用**完整语料**（sessionQuery，含 dormant root）
	// 建 parentById/knownIds 后缓存，SSE root 解析复用它——不能只用 sessions.list() 活跃子集。
	let subagentCorpusParentById = null;
	let subagentCorpusKnownSessionIds = null;
	const subagentParentMapNow = () => {
		// 以最近一次 /sessions 的完整语料为底；再合并当前活跃会话头，补上新出现的子代理。
		const parentById = new Map(subagentCorpusParentById ?? []);
		const knownSessionIds = new Set(subagentCorpusKnownSessionIds ?? []);
		const sessionsSvc = ctx.get("sessions");
		let rows = [];
		try {
			rows = sessionsSvc?.list?.() ?? [];
		} catch {
			rows = [];
		}
		for (const session of rows) {
			const id = session?.id ?? session?.header?.id;
			if (typeof id !== "string" || id === "") continue;
			knownSessionIds.add(id);
			if (session?.header?.origin === "subagent" && typeof session?.header?.parentSession === "string" && session.header.parentSession !== "") {
				parentById.set(id, session.header.parentSession);
			}
		}
		return { parentById, knownSessionIds };
	};
	// ── 最新消息时间（ADR 0013，会话列表排序依据）：只记 user/message 与 assistant/message ──
	// 与 activityMap 分开持久化：`lastActivity` 语义冻结给旧版 App，`lastMessageAt` 才是排序真源。
	const MESSAGE_TIME_FILE = join(homedir(), ".dsh", "mobile-remote", "session-message-time.json");
	const messageTimeMap = new Map(); // sessionId -> lastMessageAt(ms)
	let messageTimePersistTimer = null;
	// 回填状态：会话日志读取结果（含"确无消息"的 null）进程内缓存，避免列表刷新反复读日志。
	const messageTimeBackfill = new Map(); // sessionId -> { at: ms, ok: boolean }（ok=false 走短 TTL 重试）
	// v3.1.6（issue #14 复核）：**全局**回填队列——并发上限是进程级约束，不是每请求的。
	// 此前每个 /sessions 请求各建队列+4 worker，两次快速刷新即同时跑 8 个全量读日志。
	const backfillQueue = []; // 待回填的 sessionId（FIFO）
	const backfillQueued = new Set(); // 已在队列中（去重，同一会话只入队一次）
	const backfillInFlight = new Set(); // 正在执行的会话
	let backfillRunning = 0; // 当前在跑的回填任务数（全局，≤ MESSAGE_BACKFILL_CONCURRENCY）
	let disposed = false; // 插件已卸载：在飞回填不得再写表 / 再排持久化（热重载覆盖新实例数据的根因）
	const MESSAGE_BACKFILL_CONCURRENCY = 4; // ADR 0013：并发上限 4
	// 回填结果缓存 TTL。读**成功**（含"这个会话确实没有消息"）缓存久一点——否则一批冷会话
	// 每 60 秒就要重读一遍日志，正是 titleCache 用 5 分钟 TTL 规避的代价；
	// 读**失败**只缓存很短，让瞬时故障（存储抖动）能自愈，而不是让该会话永久失去排序键。
	const MESSAGE_BACKFILL_TTL = TITLE_CACHE_TTL;
	const MESSAGE_BACKFILL_RETRY_TTL = 60 * 1000;
	// v3.1.6（issue #14 复核）：按**会话存在性**剪枝，而不是按消息时间的新旧。
	// `messageTimeMap` 的值是「最近一条消息发生的时间」，不是记录的时效——一个 10 天
	// 没说话的会话依然存在，删掉它的排序键会让它回退 lastActivity 而莫名上浮，
	// 并触发反复回填。这里记录最近一次完整语料观测，只清理**确实已消失**的会话。
	// `corpusMisses` 实现「连续两次观测都缺失才删」：避免与新建会话落盘之间的竞态。
	const corpusIds = new Set(); // 最近一次完整语料（listSessions）观测到的会话 id
	const corpusMisses = new Set(); // 上一次观测缺失、待二次确认的 id
	let corpusObservedAt = 0; // 上述观测的时刻（ms）；过旧则不据此剪枝
	// 观测新鲜度上限：超过它说明最近没人拉过列表，corpusIds 可能落后于新建的会话，
	// 此时剪枝会误删。等下一次 /sessions 刷新后再剪即可（剪枝本就只是清垃圾）。
	const CORPUS_FRESH_MS = 30 * 60 * 1000;
	const contextWindowMap = new Map(); // sessionId -> 模型上下文窗口（request/context 事件，PC 圆环同源）
	let activityPersistTimer = null;
	// v3.1.6（issue #14）：消息时间表加载与持久化。只读数值，损坏即忽略（与活跃时间同策略）。
	const loadMessageTimes = () => {
		try {
			const doc = JSON.parse(readFileSync(MESSAGE_TIME_FILE, "utf8"));
			if (doc && typeof doc === "object") {
				messageTimeMap.clear();
				for (const [k, v] of Object.entries(doc)) {
					if (typeof v === "number" && Number.isFinite(v)) messageTimeMap.set(String(k), v);
				}
			}
		} catch {
			// 文件不存在或损坏：保持内存态
		}
	};
	const persistMessageTimesNow = () => {
		try {
			mkdirSync(join(homedir(), ".dsh", "mobile-remote"), { recursive: true });
			const tmp = MESSAGE_TIME_FILE + ".tmp";
			writeFileSync(tmp, JSON.stringify(Object.fromEntries(messageTimeMap)), "utf8");
			renameSync(tmp, MESSAGE_TIME_FILE);
		} catch {
			// 写入失败仅影响消息时间持久化（排序回退 lastActivity）
		}
	};
	const persistMessageTimesDebounced = () => {
		if (messageTimePersistTimer) return;
		messageTimePersistTimer = setTimeout(() => {
			messageTimePersistTimer = null;
			persistMessageTimesNow();
		}, 10000);
		messageTimePersistTimer.unref?.();
	};
	/** 记录最新消息时间：只升不降（乱序/回放事件不得把时间往回拉）。 */
	const touchMessageTime = (sessionId, time) => {
		if (typeof sessionId !== "string" || sessionId === "") return;
		if (typeof time !== "number" || !Number.isFinite(time)) return;
		const prev = messageTimeMap.get(sessionId);
		if (typeof prev === "number" && prev >= time) return;
		messageTimeMap.set(sessionId, time);
		persistMessageTimesDebounced();
	};
	const loadMetaFiles = () => {
		try {
			const doc = JSON.parse(readFileSync(ACTIVITY_FILE, "utf8"));
			if (doc && typeof doc === "object") {
				activityMap.clear();
				for (const [k, v] of Object.entries(doc)) {
					if (typeof v === "number" && Number.isFinite(v)) activityMap.set(String(k), v);
				}
			}
		} catch {
			// 文件不存在或损坏：保持内存态
		}
	};
	const persistActivityNow = () => {
		try {
			mkdirSync(join(homedir(), ".dsh", "mobile-remote"), { recursive: true });
			const tmp = ACTIVITY_FILE + ".tmp";
			writeFileSync(tmp, JSON.stringify(Object.fromEntries(activityMap)), "utf8");
			renameSync(tmp, ACTIVITY_FILE);
		} catch {
			// 写入失败仅影响活跃时间持久化
		}
	};
	/** 内核归档集合（与 PC 端共享的同一份状态）。 */
	const coreArchivedIds = () => {
		const registry = ctx.get("workspaceRegistry");
		const ids = registry?.archivedSessionIds;
		return new Set(Array.isArray(ids) ? ids.map(String) : []);
	};
	/** 恢复（取消归档）：直接改内核 workspace 状态（内核暂无公开 unarchive RPC）。
	 *  v3.1.6(issue #19)：`enqueueOperation` / `requireState` / `setState` 三者都是宿主
	 *  **TS-private** 成员，没有契约保证，且本处此前**未加任何守卫**。0.2.0 恰好仍在提供，
	 *  但缺任何一个都只会在深处抛 TypeError 并被上层吞成"取消归档没反应"。改为显式判定。 */
	const unarchiveCore = async (sessionId) => {
		const registry = ctx.get("workspaceRegistry");
		if (!registry) throw Object.assign(new Error("workspace registry unavailable"), { status: 503 });
		if (typeof registry.enqueueOperation !== "function"
			|| typeof registry.requireState !== "function"
			|| typeof registry.setState !== "function") {
			throw Object.assign(new Error("workspace state write is unavailable on this host"), { status: 503 });
		}
		await registry.enqueueOperation(async () => {
			const state = registry.requireState();
			await registry.setState({
				...state,
				archivedSessionIds: state.archivedSessionIds.filter((id) => id !== sessionId),
			});
		});
	};
	/** 记录会话活跃时间（去抖落盘：高频 chunk 只更新内存，静默 10 秒后写文件）。 */
	const touchActivity = (sessionId) => {
		if (typeof sessionId !== "string" || sessionId === "") return;
		activityMap.set(sessionId, Date.now());
		if (activityPersistTimer) return;
		activityPersistTimer = setTimeout(() => {
			activityPersistTimer = null;
			persistActivityNow();
		}, 10000);
		activityPersistTimer.unref?.();
	};
	/**
	 * 用会话日志**回填一次** `lastMessageAt`（ADR 0013）。
	 *
	 * 只在内存表没有该会话记录时调用；结果（含"确实没有消息"）写进
	 * `messageTimeBackfill` 进程内缓存并附 `ok` 标记，避免列表刷新反复读日志。
	 * 读取失败只缓存很短 TTL，让瞬时故障能自愈。
	 *
	 * **绝不阻塞列表响应**：调用方只负责 enqueue，真正的读日志由 [pumpBackfillQueue]
	 * 在响应之后驱动。
	 *
	 * v3.1.6（issue #14 复核）：卸载后不得再写。读日志是跨 await 的长操作，热重载时
	 * 旧实例的读可能在新实例已接管后才 resolve——若此时仍 `touchMessageTime`，
	 * 会在清理之后新建持久化定时器，用旧 map 覆盖新实例的文件。
	 */
	const backfillMessageTime = async (sessionId) => {
		if (disposed) return;
		const query = ctx.get("sessionQuery");
		if (!query) return;
		try {
			const loaded = await loadDormantSession(query, sessionId);
			if (disposed) return; // 等待期间插件已卸载：丢弃结果，不写表、不排持久化
			if (!loaded.ok) {
				// 会话不存在/损坏/读取失败：视为无记录（ADR 0013「回填失败即视为无记录」），
				// 但按**短 TTL** 缓存——会话可能只是暂时打不开，不该永久判定为"无消息"。
				messageTimeBackfill.set(sessionId, { at: Date.now(), ok: false });
				return;
			}
			const latest = latestMessageTimeOf(eventsOf(loaded.snapshot));
			if (latest !== null) touchMessageTime(sessionId, latest);
			messageTimeBackfill.set(sessionId, { at: Date.now(), ok: true });
		} catch (err) {
			if (disposed) return;
			// 读取抛错：同样按短 TTL 缓存（下个窗口重试），且不影响本次列表响应
			ctx.logger.warn?.(`mobile-remote: lastMessageAt 回填失败（${sessionId}）：${failureDetail(err)}`);
			messageTimeBackfill.set(sessionId, { at: Date.now(), ok: false });
		}
	};
	/** 该会话当前是否**仍需**回填（已有结果或缓存未过期则不需要）。
	 *  入队与出队两处都调用：入队时过滤，出队时复查——后者保证重叠刷新
	 *  不会重复读已由别的任务完成的会话。 */
	const needsMessageBackfill = (sessionId, now) => {
		if (messageTimeMap.has(sessionId)) return false;
		if (backfillInFlight.has(sessionId)) return false;
		const cached = messageTimeBackfill.get(sessionId);
		if (cached) {
			const ttl = cached.ok ? MESSAGE_BACKFILL_TTL : MESSAGE_BACKFILL_RETRY_TTL;
			if (now - cached.at < ttl) return false;
		}
		return true;
	};
	/**
	 * 从全局队列消费回填任务，直到队列空或已达并发上限。
	 *
	 * v3.1.6（issue #14 复核）：并发上限必须是**进程级全局**的。此前每个 `/sessions`
	 * 请求各建一个队列、各起 4 个 worker，两次快速刷新就会同时跑 8 个全量读日志，
	 * 突破 ADR/issue 明文的「并发上限 4」。现在所有请求共享这一个队列与
	 * `backfillRunning` 计数。
	 */
	const pumpBackfillQueue = () => {
		while (!disposed
			&& backfillRunning < MESSAGE_BACKFILL_CONCURRENCY
			&& backfillQueue.length > 0) {
			const id = backfillQueue.shift();
			backfillQueued.delete(id);
			// 出队复查：入队后可能已被别的任务完成，或缓存已新鲜——不重复读日志
			if (!needsMessageBackfill(id, Date.now())) continue;
			backfillRunning += 1;
			backfillInFlight.add(id);
			backfillMessageTime(id)
				.catch((err) => {
					// 浮动 promise 必须自行收口：宿主对 unhandled rejection 是 fail-loud（exit 1）
					ctx.logger.warn?.(`mobile-remote: lastMessageAt 回填任务异常：${failureDetail(err)}`);
				})
				.finally(() => {
					backfillRunning -= 1;
					backfillInFlight.delete(id);
					if (disposed) return;
					// 腾出并发额度后继续消费（队列可能在本任务执行期间又增长）
					pumpBackfillQueue();
				});
		}
	};
	/**
	 * 为缺少 `lastMessageAt` 的会话排入**全局**回填队列，**立即返回**。
	 * 列表响应先发出去，回填在后台完成后写内存表——下一次列表刷新即拿到真实时间。
	 */
	const scheduleMessageBackfill = (sessionIds) => {
		if (disposed) return;
		const now = Date.now();
		let added = false;
		for (const id of sessionIds) {
			// 已在队列里：不重复入队（同一会话只需读一次日志）
			if (backfillQueued.has(id)) continue;
			if (!needsMessageBackfill(id, now)) continue;
			backfillQueue.push(id);
			backfillQueued.add(id);
			added = true;
		}
		if (!added) return;
		pumpBackfillQueue(); // 有额度才真正开工；否则等既有任务腾出额度时自动续跑
	};
	/**
	 * issue #109：默认列表过滤前的**可见性**解析（不是时间解析）。
	 *
	 * - 判空用 `hasVisibleConversationMessage(events)`；time 只用于排序，缺失时间不影响可见；
	 * - 只把**本次请求成功读到的空会话**放进 `resolvedNowEmpty`；超预算/失败/在途一律不删；
	 * - 每次 readSession 都 race 一个 deadline（signal 不可中断时也不会无限挂住），
	 *   总预算 2.5s、并发 ≤4；避免与后台同会话读取重复（见 backfillInFlight）。
	 */
	const resolveVisibilityForFilter = async (sessionIds, signal) => {
		const resolvedNowEmpty = new Set();
		const query = ctx.get("sessionQuery");
		if (!query || typeof query.readSession !== "function") return resolvedNowEmpty;
		const pending = [...new Set(sessionIds)].filter((id) => typeof id === "string" && id !== "" && !messageTimeMap.has(id));
		if (pending.length === 0) return resolvedNowEmpty;
		const deadline = performance.now() + EMPTY_FILTER_BACKFILL_BUDGET_MS;
		let cursor = 0;
		const readWithinDeadline = async (id) => {
			const remaining = deadline - performance.now();
			if (remaining <= 0) return null;
			let timer;
			const timeout = new Promise((resolve) => {
				timer = setTimeout(() => resolve(null), remaining);
			});
			const aborted = new Promise((resolve) => {
				if (signal?.aborted) {
					resolve(null);
					return;
				}
				signal?.addEventListener("abort", () => resolve(null), { once: true });
			});
			try {
				return await Promise.race([
					Promise.resolve().then(() => query.readSession(id)),
					timeout,
					aborted,
				]);
			} catch {
				return null;
			} finally {
				clearTimeout(timer);
			}
		};
		const worker = async () => {
			while (cursor < pending.length) {
				if (signal?.aborted || performance.now() >= deadline) return;
				const id = pending[cursor];
				cursor += 1;
				if (messageTimeMap.has(id)) continue;
				// 已由后台回填在读：不在本请求重复读；本次不确认，保留可见。
				if (backfillInFlight.has(id)) continue;
				const snapshot = await readWithinDeadline(id);
				if (signal?.aborted) return;
				if (!snapshot || !Array.isArray(snapshot.events)) continue; // 超时/失败/坏形状 → 未确认
				if (isEmptyConversationSessionEvents(snapshot.events)) {
					resolvedNowEmpty.add(id);
					// 只缓存“成功读到且为空”，供后台/后续读取复用；但过滤绝不依赖旧缓存。
					messageTimeBackfill.set(id, { at: Date.now(), ok: true });
					continue;
				}
				const latest = latestMessageTimeOf(snapshot.events);
				if (latest !== null) touchMessageTime(id, latest);
				// 可见但 time 缺失：保留可见，不写 messageTimeMap（排序回退 lastActivity/createdAt）。
			}
		};
		await Promise.all(Array.from({ length: Math.min(4, pending.length) }, () => worker()));
		return resolvedNowEmpty;
	};

	/**
	 * issue #109 实机修复：用 `sessionPersistence.list()` 的廉价 metadata 判定空会话。
	 * 返回 Map<id, snapshot>；服务缺失/失败返回 null（调用方退回有界 readSession 兜底）。
	 */
	const loadPersistenceSnapshots = async (signal) => {
		try {
			const persistence = ctx.get("sessionPersistence");
			if (!persistence || typeof persistence.list !== "function") return null;
			let timer;
			const timeout = new Promise((resolve) => {
				timer = setTimeout(() => resolve(null), PERSISTENCE_SNAPSHOT_BUDGET_MS);
			});
			try {
				const snapshots = await Promise.race([
					Promise.resolve().then(() => persistence.list({ signal })),
					timeout,
				]);
				if (!Array.isArray(snapshots)) return null;
				const map = new Map();
				for (const snapshot of snapshots) {
					const id = snapshot?.header?.id;
					if (typeof id === "string" && id !== "") map.set(id, snapshot);
				}
				return map;
			} finally {
				clearTimeout(timer);
			}
		} catch {
			return null;
		}
	};
	/**
	 * metadata 判空三态：`empty` / `nonEmpty` / `unknown`（unknown 走有界 readSession）。
	 *
	 * 生产 JSONL backend 当前**没有 eventCount**，只有 sizeBytes；因此：
	 *  - size≤1024 才直接判空（实测空 329–704B、最小非空 40KB）；
	 *  - 1024<size≤2048 是灰区 → unknown（可能含小 tool-only/only-user，读日志确认）；
	 *  - size>2048 → nonEmpty；
	 *  - size 缺失 → unknown；eventCount 只在同时可用且≤8 时作辅助，不能单独判空。
	 */
	const metadataEmptyVerdict = (snapshot) => {
		if (!snapshot) return "unknown";
		const size = typeof snapshot.sizeBytes === "number" && Number.isFinite(snapshot.sizeBytes)
			? snapshot.sizeBytes
			: null;
		const eventCount = typeof snapshot.eventCount === "number" && Number.isFinite(snapshot.eventCount)
			? snapshot.eventCount
			: null;
		if (size === null) return "unknown";
		if (size <= EMPTY_SESSION_MAX_SAFE_BYTES) {
			if (eventCount !== null && eventCount > EMPTY_SESSION_MAX_EVENTS) return "nonEmpty";
			return "empty";
		}
		if (size <= EMPTY_SESSION_GREY_MAX_BYTES) return "unknown";
		return "nonEmpty";
	};

	// v3.1.2：0.1.2 的 Session 类改为 snapshotEvents()/eventAt()/seq（无 .events 数组）——
	// 统一取事件数组；休眠快照（readSession 返回值 {events}）与旧版会话保持兼容。
	const eventsOf = (session) => {
		if (!session) return [];
		const fn = session.snapshotEvents;
		if (typeof fn === "function") return fn.call(session) ?? [];
		return Array.isArray(session.events) ? session.events : [];
	};
	const eventBySeq = (session, seq) => {
		const n = Number(seq);
		if (!Number.isSafeInteger(n) || n < 0) return null;
		return eventsOf(session).find((event) => Number(event?.seq) === n) ?? null;
	};
	/** 会话工作目录（宿主事实）：live 会话在 header，休眠快照在 snapshot.session。 */
	const sessionCwdOf = (session) => {
		const cwd = session?.header?.cwd;
		return typeof cwd === "string" && cwd !== "" ? cwd : undefined;
	};
	/** 该轮**最新**一条 `workspace/changes` 事件（摘要与预览的 seq 坐标来源）。 */
	const latestWorkspaceChangesEvent = (session, turn) => {
		const events = eventsOf(session);
		for (let index = events.length - 1; index >= 0; index -= 1) {
			const event = events[index];
			if (event?.type === "workspace/changes" && Number(event?.data?.turn) === turn) return event;
		}
		return null;
	};
	/** 单个事件是否属于该会话的指定轮/类型（presented 坐标校验）。 */
	const presentedEventFilesOf = (event, index) => {
		if (!event || event.type !== "deliverables/presented") return null;
		const files = event?.data?.files;
		if (!Array.isArray(files) || index < 0 || index >= files.length) return null;
		const file = files[index];
		return typeof file?.path === "string" && file.path !== "" ? file : null;
	};
	/** 从记录里的路径解析出**只读目标**：相对路径按记录所属会话的工作目录展开。 */
	const resolveRecordedPath = (recordedPath, cwd) => {
		const text = normalizeServerPath(recordedPath);
		if (text === "") return null;
		if (isAbsolute(text)) return resolve(text);
		if (typeof cwd !== "string" || cwd === "") return null;
		return resolve(normalizeServerPath(cwd), text);
	};
	/** v3.1.2：从事件数组折叠会话配置（休眠会话读取用——0.1.2 模型选择事件为 model/selection）。 */
	const foldFromEvents = (events) => {
		const out = { model: undefined, provider: undefined, reasoningEffort: undefined, permissionPreset: undefined, agentPreset: undefined };
		for (const event of events) {
			if (event?.type === "model/selection") {
				if (event.data?.provider !== undefined) out.provider = event.data.provider;
				if (event.data?.model !== undefined) out.model = event.data.model;
				if (event.data?.reasoningEffort !== undefined) out.reasoningEffort = event.data.reasoningEffort;
			} else if (event?.type === "agent-preset/selected") {
				out.agentPreset = event.data?.agentPreset ?? out.agentPreset;
			} else if (event?.type === "permission/preset") {
				out.permissionPreset = event.data?.preset ?? out.permissionPreset;
			}
		}
		return out;
	};
	const sessionTitleOf = (session) => {
		// v2.7.2 review(S1)：session 可能为 undefined（会话刚销毁/不在 sessions 注册表），
		// 空守卫避免 TypeError 打崩审批帧桥/通知路径
		const all = eventsOf(session);
		for (let i = all.length - 1; i >= 0; i--) {
			const event = all[i];
			if (event.type === "session/title") {
				const title = event.data?.title;
				if (typeof title === "string" && title !== "") return title;
			}
		}
		return undefined;
	};
	const pushNotification = async (sessionId, kind, detail) => {
		const sessions = ctx.get("sessions");
		let session = sessions?.get(sessionId);
		let title = notifyTitle(sessionId, session);
		// v3.1.2(悬浮球反馈)：会话标题由 LLM 异步生成，常晚于「任务完成」通知几秒才落地——
		// 等一小段再读一次，避免通知显示会话短码而非名称。
		if (title === shortSessionId(sessionId)) {
			await new Promise((resolve) => setTimeout(resolve, 4000));
			session = sessions?.get(sessionId);
			title = notifyTitle(sessionId, session);
		}
		const now = Date.now();
		// v2.7.2：通知改由"真结束"判定驱动（见 armDone），每条通知独立成条、
		// 互不合并、不覆盖已读；id 带随机后缀防同毫秒碰撞（review）
		const id = `${sessionId}:${kind}:${now}:${Math.random().toString(36).slice(2, 8)}`;
		notifStore.set(id, { id, kind, sessionId, title, detail, time: now });
		if (notifStore.size > NOTIF_MAX) {
			const oldest = [...notifStore.keys()].sort((a, b) => notifStore.get(a).time - notifStore.get(b).time)[0];
			notifStore.delete(oldest);
			// v2.7.2 review(M4)：逐出通知时同步清理已读集合，避免 readIds 无界膨胀
			readIds.delete(oldest);
		}
		// 通知变化即时广播：移动端铃铛角标/通知页实时刷新（v2.7 修复：之前仅重连/下拉才拉取）
		broadcast({ type: "notifications/changed" });
		// v2.7.2：通知帧直推 SSE——悬浮球/App 渲染与通知中心同源（悬浮球不再自行按轮次弹）
		broadcast({ type: "mobile/notify", notification: { id, kind, sessionId, title, detail, time: now } });
	};

	// ── 推送桥：多通道（serverchan / ntfy / bark / generic） ──
	const pushCooldowns = new Map(); // `${sessionId}:${kind}` -> last push time
	// v3.1.4（issue #14 建议 6）：各通道最近一次投递结果（诊断页直读）——
	// 此前只能看服务端日志，用户排障时无法确认"到底发没发出去"。
	const pushStatus = new Map(); // channel name -> { ok, at, error? }
	// v2.6.0 推送脱敏：minimal（默认）只推事件类型 + 会话短码，核心内容不进第三方通道；
	// standard 恢复旧行为（会话标题 + 事件详情），仅信任通道时开启。
	const pushMinimal = config.pushContent !== "standard";
	const pushSend = async (kind, sessionId, title, detail) => {
		if (config.pushUrls.length === 0) return;
		const key = `${sessionId}:${kind}`;
		const now = Date.now();
		const last = pushCooldowns.get(key) ?? 0;
		if (now - last < config.pushCooldownMs) return; // 节流
		pushCooldowns.set(key, now);
		const kindLabel = { completed: "✅ 任务完成", "needs-answer": "⚠ 需要你回答", failed: "❌ 任务失败" }[kind] ?? kind;
		const shortId = shortSessionId(sessionId);
		const redactedTitle = pushMinimal ? shortId : title;
		// v3.1.5 S8：standard 模式也要脱敏——detail 常是内核错误原文（turn/end 失败原因，
		// 可达 120 字，含工作区绝对路径）。第三方通道（ntfy/Server酱/Bark/企微）是外送面，
		// 原文只留在服务端日志；minimal（默认）本来就不带 detail。
		const redactedDetail = pushMinimal ? "" : redactPathText(detail);
		for (const target of config.pushUrls) {
			const outcome = await pushTracked(target, kind, kindLabel, redactedTitle, redactedDetail, sessionId);
			if (!outcome.ok) ctx.logger.warn(`mobile-remote: push to "${target.name}" failed: ${outcome.error}`);
		}
	};
	// ── 真结束通知（v2.7.2）──────────────────────────────
	// 多轮大任务（goal 驱动/连续队列）每轮 turn/end 只暂存结果；agent 转 idle
	// 且稳定 doneGraceMs、无 active goal，才判定"对话真正结束"→ 通知一次。
	const pendingOutcomes = new Map(); // sessionId -> { kind, detail }
	const doneTimers = new Map(); // sessionId -> Timeout
	// review M2：needs-answer 时间窗去重——同一会话 10 秒内只发一条。
	// 场景：审批/提问帧桥（approval/question requested）与对应轮次 turn/end blocked
	// 走两条通道都会触发 needs-answer，避免通知中心出现同事件两条。
	const lastNeedsAnswerAt = new Map(); // sessionId -> last notify time
	const NEEDS_ANSWER_DEDUP_MS = 10_000;
	const notifyNeedsAnswer = (sessionId, detail) => {
		const now = Date.now();
		const last = lastNeedsAnswerAt.get(sessionId) ?? 0;
		if (now - last < NEEDS_ANSWER_DEDUP_MS) return false; // 已发过，跳过
		lastNeedsAnswerAt.set(sessionId, now);
		// v3.1.5 S4：pushNotification 是 async（内部会 await 4s 等标题落地）——不 await 就必须挂
		// catch：rejection 默认是 unhandledRejection，会把宿主进程打崩（服务端复核 F2）。
		void pushNotification(sessionId, "needs-answer", detail).catch((err) => {
			ctx.logger.warn(`mobile-remote: pushNotification 失败（${sessionId}）：${err?.message ?? err}`);
		});
		const sessions = ctx.get("sessions");
		const sess = sessions?.get(sessionId);
		void pushSend("needs-answer", sessionId, notifyTitle(sessionId, sess), detail).catch((err) => {
			// review：浮动 promise 兜底——失败只记日志，不冒泡
			ctx.logger.warn(`mobile-remote: pushSend 失败（${sessionId}）：${err?.message ?? err}`);
		});
		return true;
	};
	/**
	 * 带宽限的待答通知：宽限期内条目已被结算就整条跳过。
	 * @param isPending 该条目是否仍挂着（按 phoneId 查 pending 表）
	 * @param fire 真正发通知的动作（notifyAsk / notifyQuestion）
	 */
	const notifyAskDeferred = (sessionId, isPending, fire) => {
		if (APPROVAL_PUSH_GRACE_MS <= 0) return fire();
		const timer = setTimeout(() => {
			if (typeof isPending === "function" && !isPending()) {
				ctx.logger.info?.("mobile-remote: 待答已在 " + APPROVAL_PUSH_GRACE_MS + "ms 内结算，跳过通知（" + sessionId + "）");
				return;
			}
			fire();
		}, APPROVAL_PUSH_GRACE_MS);
		timer.unref?.();
		return true;
	};
	const pendingEpochs = new Map(); // sessionId -> 自增序号（review M1：取消/重 arm 后旧回调失效）
	const bumpEpoch = (sessionId) => {
		pendingEpochs.set(sessionId, (pendingEpochs.get(sessionId) ?? 0) + 1);
	};
	const cancelDone = (sessionId) => {
		const t = doneTimers.get(sessionId);
		if (t) clearTimeout(t);
		doneTimers.delete(sessionId);
		pendingOutcomes.delete(sessionId);
		bumpEpoch(sessionId); // 使已排队的回调在 await 之后也判定失效
	};
	const armDone = (sessionId, kind, detail) => {
		const epoch = (pendingEpochs.get(sessionId) ?? 0) + 1;
		pendingEpochs.set(sessionId, epoch);
		pendingOutcomes.set(sessionId, { kind, detail });
		const old = doneTimers.get(sessionId);
		if (old) clearTimeout(old);
		const handle = setTimeout(async () => {
			try {
				doneTimers.delete(sessionId);
				const pending = pendingOutcomes.get(sessionId);
				if (!pending) return;
				// review M1：期间被 cancel/重新 arm（新轮次开始）→ 放弃本次判定
				if (pendingEpochs.get(sessionId) !== epoch) return;
				const agents = ctx.get("agents");
				const agent = agents?.get(sessionId);
				// 又跑起来了（新轮次已开始）→ 放弃本次判定
				if (agent && agent.status !== "idle") {
					pendingOutcomes.delete(sessionId);
					return;
				}
				// 会话仍有 active goal → 大任务还在进行，继续等（到期复查）
				const goals = ctx.get("goals");
				if (goals && agent) {
					try {
						const goal = await goals.get(agent);
						// review M1：await 期间可能 turn/start → cancelDone → epoch 变化，必须复查
						if (pendingEpochs.get(sessionId) !== epoch) return;
						if (goal && goal.phase === "active") {
							// 用当前 pending（而非闭包参数）重 arm，避免旧轮次详情覆盖新值
							armDone(sessionId, pending.kind, pending.detail);
							return;
						}
					} catch {
						// 查询失败不阻塞通知
					}
				}
				// 通知前最后校验一次
				if (pendingEpochs.get(sessionId) !== epoch) return;
				pendingOutcomes.delete(sessionId);
				const sessions = ctx.get("sessions");
				const session = sessions?.get(sessionId);
				// v3.1.5 S4：同 notifyNeedsAnswer——async 不 await 必须挂 catch（否则 unhandledRejection 崩进程）
				void pushNotification(sessionId, pending.kind, pending.detail).catch((err) => {
					ctx.logger.warn(`mobile-remote: pushNotification 失败（${sessionId}）：${err?.message ?? err}`);
				});
				void pushSend(pending.kind, sessionId, notifyTitle(sessionId, session), pending.detail).catch((err) => {
					// review：浮动 promise 兜底——失败只记日志，不冒泡
					ctx.logger.warn(`mobile-remote: pushSend 失败（${sessionId}）：${err?.message ?? err}`);
				});
			} catch (err) {
				// v2.7.2 加固：定时器回调任何异常都不许外泄（async rejection 默认会让 Node 崩进程）
				ctx.logger.warn(`mobile-remote: done-timer failed for ${sessionId}: ${err?.message ?? err}`);
			}
		}, config.doneGraceMs);
		handle.unref?.();
		doneTimers.set(sessionId, handle);
	};
	const pushToChannel = async (target, kind, kindLabel, title, detail, sessionId) => {
		const desp = detail || "详情请在 DSH Remote App 中查看";
		let url = target.url;
		const headers = { "user-agent": "dsh-mobile-remote" };
		let init;
		if (target.format === "serverchan") {
			// Server酱³：POST form，title/desp
			const params = new URLSearchParams({ title: `${kindLabel} · ${title}`, desp });
			init = { method: "POST", headers: { ...headers, "content-type": "application/x-www-form-urlencoded" }, body: params.toString() };
		} else if (target.format === "ntfy") {
			// ntfy JSON 格式：标题走 body（x-title 头只接受 Latin-1，中文/emoji 会抛错）
			// v3.1.4（issue #14 Bug3）：必须 POST 根地址且 body 带 topic——发到主题地址时
			// ntfy 把整段 JSON 当纯文本消息，标题丢失（详见 ntfyPublish 注释与实测结论）。
			const publish = ntfyPublish(url, { title: `${kindLabel} · ${title}`, message: desp });
			url = publish.url;
			init = { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: publish.body };
		} else if (target.format === "bark") {
			init = { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ title: `${kindLabel} · ${title}`, body: desp }) };
		} else if (target.format === "wecom") {
			// 企业微信群机器人 Webhook（国内稳定、免登录态；约 20 条/分钟限额）
			init = { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ msgtype: "text", text: { content: `${kindLabel} · ${title}\n${desp}` } }) };
		} else {
			init = { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ kind, title, detail: desp, sessionId, time: Date.now() }) };
		}
		// v3.1.2：超时 10s→15s，并针对间歇性网络失败（DNS 抖动等）重试一次——
		// 只重试 fetch 传输失败（timeout/DNS/ECONNRESET），HTTP 4xx/5xx（配额/参数错）不重试
		const pushOnce = async () => {
			try {
				return await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
			} catch (err) {
				ctx.logger.info?.(`mobile-remote: push 首试失败（${target.name}）：${err?.message ?? err}，重试一次`);
				return await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
			}
		};
		const response = await pushOnce();
		if (!response.ok) {
			// v3.0.0：失败带上响应体（截断）——Server酱/Turbo 400 常带原因说明（额度/参数/转发），
			// 裸 "HTTP 400" 无法定位；空 body 则可能为网络中间层拦截
			const text = (await response.text().catch(() => "")).trim().slice(0, 300);
			throw new Error(`HTTP ${response.status}${text ? `: ${text}` : "（空响应体）"}`);
		}
	};
	/**
	 * 投递一个通道并记录最近结果（v3.1.4，issue #14 建议 6）。
	 * **所有**投递入口都要走这里（`pushSend` 的事件推送 + `/push-test` 的手动自检），
	 * 否则"发送测试通知"成功之后诊断页仍显示 idle，用户无法据此排障。
	 */
	const pushTracked = async (target, ...args) => {
		try {
			await pushToChannel(target, ...args);
			pushStatus.set(target.name, { ok: true, at: Date.now() });
			return { ok: true };
		} catch (err) {
			const error = String(err?.message ?? err);
			pushStatus.set(target.name, { ok: false, at: Date.now(), error });
			return { ok: false, error };
		}
	};

	/** 本机非 internal IPv4（含 Tailscale 100.x 段）。
	 *  过滤虚拟网卡：VMware/VMnet、Hyper-V vEthernet、代理虚拟网（198.18.0.0/15，Clash TUN 等），
	 *  以及链路本地地址（169.254.0.0/16，未登录的 Tailscale/断网网卡会产生，手机不可达），
	 *  避免把不可达地址（如 198.18.0.1、169.254.x.x）当成首选扫码地址。 */
	const ipv4Addresses = () =>
		Object.entries(networkInterfaces())
			.flatMap(([name, addrs]) => (addrs ?? []).map((iface) => ({ name, iface })))
			.filter(({ name, iface }) => {
				if (iface.family !== "IPv4" || iface.internal) return false;
				if (/vmnet|vethernet|virtualbox|vmware/i.test(name)) return false;
				const octets = iface.address.split(".").map(Number);
				if (octets.length === 4 && octets[0] === 198 && (octets[1] === 18 || octets[1] === 19)) return false;
				if (octets.length === 4 && octets[0] === 169 && octets[1] === 254) return false;
				return true;
			})
			.map(({ iface }) => iface.address);
	/** 地址排序（二维码首选/自动收集顺序）见 `orderQrAddresses`（issue #49）：
	 *  默认局域网私有地址优先；只有当机器上没有任何局域网私有地址时，才把
	 *  Tailscale CGNAT 提到最前，避免二维码首选到不可达地址。 */
	const privateFirst = (ips) => orderQrAddresses(ips);
	/** Host 校验白名单（与 dsh /api 信任围栏同思路，阻断 DNS 重绑定）。
	 *  = 回环（含 IPv6 ::1）+ 本机全部 internal IPv4（含 Tailscale/ZeroTier/WireGuard 虚拟网段）+ 显式配置的 `trustedHosts`（内网穿透中转）。 */
	const trustedHosts = () => new Set([
		"127.0.0.1", "localhost", "::1",
		...ipv4Addresses(),
		// v2.7.2 review：配置统一小写，避免大小写失配
		...config.trustedHosts.map((h) => String(h).toLowerCase()),
	]);

	// 常量时间比较：先 sha256 定长化再比较，消除"先比长度"的长度侧信道（v2.6.0）
	const tokenMatches = (given) => {
		const a = createHash("sha256").update(String(given ?? "")).digest();
		const b = createHash("sha256").update(config.authToken).digest();
		return timingSafeEqual(a, b);
	};
	const cookieToken = (req) => {
		const header = req.headers.cookie ?? "";
		for (const part of header.split(";")) {
			const eq = part.indexOf("=");
			if (eq === -1) continue;
			if (part.slice(0, eq).trim() === config.cookieName) return part.slice(eq + 1).trim();
		}
		return undefined;
	};
	const authorized = (req) => {
		if (!authEnabled) return true;
		if (tokenMatches(req.headers["x-mobile-token"])) return true;
		return tokenMatches(cookieToken(req));
	};
	/** Host 头 → 主机名（IPv6 字面量去括号、去端口），Host 校验与跨站校验共用。 */
	const hostnameOf = (hostHeader) => {
		const host = String(hostHeader ?? "").toLowerCase();
		if (host.startsWith("[")) {
			// IPv6 字面量 [::1]:3080
			const end = host.indexOf("]");
			return end === -1 ? host : host.slice(1, end);
		}
		return host.split(":")[0];
	};
	const hostAllowed = (req) => trustedHosts().has(hostnameOf(req.headers.host));
	/**
	 * 跨站写防护（v3.1.5 S3）。Host 白名单只能挡住"解析到本机地址的域名"，挡不住
	 * "用户在同机浏览器里打开了恶意页面"——那种请求 Host 就是 127.0.0.1，天然过白名单；
	 * 认证未启用（authToken 默认空）时，一个 `mode:"no-cors"` 的简单 POST 无需预检即可
	 * 驱动 agent（读被 CORS 挡住，写没有）。
	 *
	 * 判据（只作用于非 GET/HEAD）：
	 *   - `Sec-Fetch-Site: cross-site|same-site` → 拒（浏览器自动加，页面改不了；非浏览器不发）；
	 *   - 带 `Origin`/`Referer` 且其主机不在允许集（本机回环 + 本机网卡 IP + 请求自身 Host
	 *     + trustedHosts 配置）→ 拒；`Origin: null` 或解析失败 → 拒（fail-closed）。
	 * 兼容性：App（dart:io）、curl、桌面原生客户端都**不带** Origin/Referer/Sec-Fetch-Site，
	 * 一律放行；桌面 GUI 只走 /qr-config（在本校验作用域之外，另有 loopback 检查）。
	 */
	const crossSiteBlocked = (req) => {
		const site = String(req.headers["sec-fetch-site"] ?? "").trim().toLowerCase();
		if (site === "cross-site" || site === "same-site") return true;
		const source = String(req.headers.origin ?? req.headers.referer ?? "").trim();
		if (source === "") return false;
		if (source === "null") return true;
		let sourceHost;
		try {
			sourceHost = hostnameOf(new URL(source).hostname);
		} catch {
			return true;
		}
		const allowed = trustedHosts();
		allowed.add(hostnameOf(req.headers.host)); // 同源：浏览器从本机地址发起的页面请求
		return !allowed.has(sourceHost);
	};

	// ── 登录限流（v2.6.0）：按来源 IP 固定窗口计数，防弱口令爆破 ──
	// 正常用户一次成功即重置计数；frp 等中继场景所有外部请求同源（中继 IP），
	// 阈值 10 次/60s 对单用户足够宽裕（见 docs/04-security.md §2）。
	const rateLimitCfg = { maxFailures: 10, windowMs: 60_000, blockMs: 60_000, ...(config.rateLimit ?? {}) };
	const rateBuckets = new Map(); // ip -> { count, windowStart }
	const rateBlocked = (ip) => {
		const now = Date.now();
		const b = rateBuckets.get(ip);
		// v2.7.2 review(M6)：封锁时长按 blockMs 判定（此前被 windowMs 覆盖，blockMs 形同虚设）
		return b !== undefined && now - b.windowStart < rateLimitCfg.blockMs && b.count >= rateLimitCfg.maxFailures;
	};
	const rateFail = (ip) => {
		const now = Date.now();
		const b = rateBuckets.get(ip);
		if (!b || now - b.windowStart >= rateLimitCfg.windowMs) {
			rateBuckets.set(ip, { count: 1, windowStart: now });
		} else {
			b.count++;
		}
		// 防内存膨胀：超过 512 个来源时清掉最旧的一半
		if (rateBuckets.size > 512) {
			const oldest = [...rateBuckets.entries()]
				.sort((x, y) => x[1].windowStart - y[1].windowStart)
				.slice(0, 256)
				.map(([k]) => k);
			for (const k of oldest) rateBuckets.delete(k);
		}
	};
	const rateReset = (ip) => rateBuckets.delete(ip);

	const sendJson = (res, status, body, headers = {}) => {
		// v2.7.2 review(S2)：客户端中途断开后对已销毁响应 writeHead/end 会 emit 'error'，
		// 无监听时 Node 抛未捕获异常 → 崩进程；挂一次性 noop 监听兜底
		guardRes(res);
		const text = JSON.stringify(body);
		res.writeHead(status, {
			"content-type": "application/json; charset=utf-8",
			"cache-control": "no-store",
			// v3.0.0(热修 04)：响应即断（connection: close）——关闭 keep-alive 复用窗口：
			// 手机 dart:io 连接池 idle 15s 与服务端 keep-alive 5s 存在半关竞态，
			// 复用半关 socket 表现为「Connection reset by peer」：消息已送达却报失败。
			// 移动端 API 均为一问一答短请求，无 keep-alive 收益。
			"connection": "close",
			"content-length": Buffer.byteLength(text),
			...headers,
		});
		res.end(text);
	};
	const error = (res, status, err, detail) => sendJson(res, status, detail ? { error: err, detail } : { error: err });
	const readBody = (req, limit = 64 * 1024) =>
		new Promise((resolve, reject) => {
			let size = 0;
			const chunks = [];
			req.on("data", (chunk) => {
				size += chunk.length;
				if (size > limit) {
					reject(Object.assign(new Error("body too large"), { status: 413 }));
					// v3.0.0 修复：超限先停读并让 handler 回 413——此前先 req.destroy()
					// 会把连接直接掐断,客户端看到的是"连接意外关闭/连接重置"而非 413
					// (592KB 图片上传即此症状:上游看到连接被切断 → 桥回 502 bridge-unavailable)
					req.pause();
					return;
				}
				chunks.push(chunk);
			});
			req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
			req.on("error", reject);
			// review：客户端断开且不触发 error 时也要 settle，避免 handler 悬挂
			req.on("close", () => reject(Object.assign(new Error("request closed"), { status: 400 })));
		});
	// v2.7.2 review(M7)：请求体解析失败统一处理——超限透传 413，其余 400
	const bodyError = (err, res) => error(res, err?.status === 413 ? 413 : 400, err?.status === 413 ? "payload-too-large" : "bad-request");
	// Phase 1(S1)：读请求体并解析 JSON；失败已响应（bodyError），返回 undefined 供调用点提前 return。
	// v3.0.0：接受可选 limit 参数并透传 readBody——/send（图片 base64 大 body）传入 64MB，
	// 其余端点保持默认 64KB。此前该参数被静默丢弃，图片 >64KB 即触发 req.destroy()，
	// 手机端表现为 "Connection reset by peer"/桥 502 "upstream webserver unreachable"。
	const readJson = async (req, res, limit) => {
		try {
			return JSON.parse(await readBody(req, limit));
		} catch (err) {
			// v3.1.2 调试：POST 400 定位——记录读体失败的真实原因与请求状态
			ctx.logger.warn(
				`mobile-remote: readJson 失败 url=${req.url} msg=${err?.message ?? err} ` +
				`complete=${String(req.complete)} readable=${String(req.readable)} destroyed=${String(req.destroyed)} ` +
				`contentLength=${req.headers["content-length"] ?? "-"} method=${req.method}`
			);
			return bodyError(err, res);
		}
	};
	// Phase 1(S6)：方法检查收敛——不匹配时已响应 405 并返回 true，调用点 `if (requireGet(method, res)) return;`
	const requireGet = (method, res) => {
		if (method !== "GET" && method !== "HEAD") {
			error(res, 405, "method-not-allowed");
			return true;
		}
		return false;
	};
	const requirePost = (method, res) => {
		if (method !== "POST") {
			error(res, 405, "method-not-allowed");
			return true;
		}
		return false;
	};

	// ── SSE 事件桥 ──────────────────────────────────────────────
	const connections = new Set();
	/**
	 * 「手机在线」判据（3.3.0）。
	 *
	 * 旧实现是 `connections.size > 0`：半开连接（App 进程被杀 / 静默断网）在服务端
	 * 仍占一条记录，`res.write` 也不会报错，于是审批会按「手机在线」等满 1 小时才
	 * 回退到桌面。现在 SSE 建链时开启 TCP keepalive（30s 起探测），内核探活失败会
	 * 销毁 socket；这里只统计未销毁的 socket，把已死的连接排除在外。
	 */
	const livePhoneConnections = () => {
		let live = 0;
		for (const res of connections) {
			if (res.socket && !res.socket.destroyed) live += 1;
		}
		return live;
	};
	/**
	 * issue #131：每个在网 SSE 连接的元数据（id / 建立时刻 / 最后写帧 / 最后心跳 /
	 * 写失败数 / 背压状态 / 来源 IP 与 App 版本，clientId 可选）。
	 *
	 * 旧实现只有 `connections.size`，配额满直接 503：旧 App/被杀进程留下的半开连接
	 * 服务端侧 TCP 仍"活着"（`res.write` 不报错），配额会被永久占满，只能重启宿主。
	 * 元数据用于「满额时驱逐最旧且超过安全年龄的连接」、诊断指标与可归因日志。
	 */
	const connectionMeta = new Map();
	const sseEvictMinAgeMs = (() => {
		const raw = Number(config.sseEvictMinAgeMs ?? SSE_EVICT_MIN_AGE_MS);
		// 60s 是硬下限（架构顾问 #131 契约）：配置只能调高，不能把"新连接"变成候选。
		return Number.isFinite(raw) ? Math.max(SSE_EVICT_MIN_AGE_MS, raw) : SSE_EVICT_MIN_AGE_MS;
	})();
	let sseConnSeq = 0;
	let sseEvicted = 0;
	let sseRejected = 0;
	const sseRejectLog = { windowStart: Date.now(), count: 0 };
	const SSE_CLIENT_ID_HEADER = "x-mobile-client-id";
	/** 当前在网连接 + 元数据（策略/统计输入；res 只作不透明句柄）。 */
	const sseEntries = () => {
		const entries = [];
		for (const res of connections) {
			const meta = connectionMeta.get(res);
			if (meta) entries.push({ res, meta });
		}
		return entries;
	};
	const logSseClose = (meta, reason) => {
		const now = Date.now();
		ctx.logger.info(`mobile-remote: SSE close id=${meta.id} age=${formatDurationMs(now - meta.createdAt)} idle=${formatDurationMs(now - meta.lastWriteAt)} remote=${meta.clientIp || "-"} app=${meta.appVersion || "-"} reason=${reason}`);
	};
	/** close/error/驱逐/卸载共用的幂等清理：重复调用不会二次删除或重复打日志。 */
	const cleanupConnection = (res, reason) => {
		const meta = connectionMeta.get(res);
		connections.delete(res);
		connectionMeta.delete(res);
		if (meta) logSseClose(meta, reason);
		return meta;
	};
	/** 断开连接：先摘除配额与元数据，再销毁 socket（静默用于驱逐，避免 close/evict 双日志）。 */
	const dropConn = (res, reason = "drop", { silent = false } = {}) => {
		const meta = silent ? connectionMeta.get(res) ?? null : null;
		if (silent) {
			connections.delete(res);
			connectionMeta.delete(res);
		} else {
			cleanupConnection(res, reason);
		}
		try {
			res.destroy();
		} catch {
			// 已销毁
		}
		return meta;
	};
	const readSseClientId = (req) => {
		const raw = req?.headers?.[SSE_CLIENT_ID_HEADER];
		const value = Array.isArray(raw) ? raw[0] : raw;
		return typeof value === "string" ? value.trim().slice(0, 128) : "";
	};
	/**
	 * 所有 SSE `res.write` 的统一入口（issue #131）：成功即刷新 lastWriteAt；
	 * 写失败立即断开；背压超阈值标记并断开（防慢客户端无限堆积内存）。
	 */
	const safeWrite = (res, chunk) => {
		const meta = connectionMeta.get(res);
		try {
			res.write(chunk);
			if (meta) meta.lastWriteAt = Date.now();
			if (typeof res.writableLength === "number" && res.writableLength > SSE_BACKPRESSURE_BYTES) {
				if (meta) meta.backpressure = true;
				dropConn(res, "backpressure");
				return false;
			}
			return true;
		} catch {
			if (meta) meta.writeFailures += 1;
			dropConn(res, "write-error");
			return false;
		}
	};
	const noteHeartbeat = (res) => {
		const meta = connectionMeta.get(res);
		if (!meta) return;
		const now = Date.now();
		meta.lastWriteAt = now;
		meta.lastHeartbeatAt = now;
	};
	const evictForAdmission = (candidate) => {
		sseEvicted += 1;
		dropConn(candidate.res, "evict", { silent: true });
		ctx.logger.warn(`mobile-remote: SSE evict id=${candidate.meta.id} age=${formatDurationMs(candidate.ageMs)} idle=${formatDurationMs(candidate.idleMs)} remote=${candidate.meta.clientIp || "-"} app=${candidate.meta.appVersion || "-"} reason=${candidate.reason} stalled=${candidate.stalled === true}`);
	};
	/** 503 拒绝日志每 30s 汇总一次，避免 App 重试风暴刷屏。 */
	const noteSseRejection = (now, stats, reason) => {
		sseRejected += 1;
		sseRejectLog.count += 1;
		if (sseRejectLog.count > 1 && now - sseRejectLog.windowStart < SSE_REJECT_LOG_WINDOW_MS) return;
		ctx.logger.warn(`mobile-remote: SSE reject count=${sseRejectLog.count} window=${Math.round(SSE_REJECT_LOG_WINDOW_MS / 1000)}s oldestAge=${formatDurationMs(stats.oldestAgeMs)} oldestIdle=${formatDurationMs(stats.oldestIdleMs)} reason=${reason}`);
		sseRejectLog.windowStart = now;
		sseRejectLog.count = 0;
	};
	/** 诊断页一行字符串：App 对未知 checks key 按「ℹ key = value」直读，无需 App 改动。 */
	const sseConnectionSummary = () => {
		const stats = sseConnectionStats(sseEntries(), Date.now(), { minAgeMs: sseEvictMinAgeMs });
		const parts = [`${stats.total} / ${config.maxConnections}`];
		if (stats.total > 0) {
			parts.push(`最旧 ${formatDurationMs(stats.oldestAgeMs)}`);
			parts.push(`最久未写 ${formatDurationMs(stats.oldestIdleMs)}`);
			// 满龄候选 ≠ 陈旧连接：age 只是可驱逐门槛（Reviewer P3），不宣称"活跃/陈旧已区分"。
			parts.push(`满龄候选 ${stats.ageEligible}`);
			parts.push(`stalled ${stats.stalled}`);
		}
		parts.push(`安全年龄 ${formatDurationMs(sseEvictMinAgeMs)}`);
		parts.push(`累计驱逐 ${sseEvicted}`);
		parts.push(`累计拒绝 ${sseRejected}`);
		return parts.join(" · ");
	};
	/** runtime.metrics 增量（issue #131）：旧版 App 忽略未知字段；App 诊断页按 key 直读。 */
	const sseRuntimeMetrics = () => {
		const stats = sseConnectionStats(sseEntries(), Date.now(), { minAgeMs: sseEvictMinAgeMs });
		return {
			mobileOldestAgeMs: stats.oldestAgeMs,
			mobileOldestIdleMs: stats.oldestIdleMs,
			mobileStalled: stats.stalled,
			mobileEvicted: sseEvicted,
			mobileRejected: sseRejected,
		};
	};
	// **只观测，不改行为**。四类审批/问询帧在广播时记连接数与写失败数——
	// 「手机没连着 → 帧静默丢弃」是定位「提问卡不提示」时最大的盲区：日志里原本
	// 完全看不出「根本没人在听」和「发了但 App 没渲染」的区别。
	//
	// 性能：`broadcast` 是热路径，所以这四类之外的帧走原路径（一次 Set 查表即返回），
	// 不做任何字符串拼接。
	const OBSERVED_FRAME_TYPES = new Set([
		"question/requested",
		"question/resolved",
		"approval/requested",
		"approval/resolved",
	]);
	/**
	 * 给要广播的帧解析一个「业务标识」行（只含 id 与 type，**绝不含题干/选项/正文**）。
	 *
	 * @returns 观测标签；非四类帧返回 `null`（调用方据此完全跳过额外计算）。
	 */
	const observedFrameLabel = (frame) => {
		if (!frame || typeof frame !== "object") return null;
		// 审批/问询帧有两种投递形态：直接 `{type:"question/requested",...}`，
		// 或包在 `{type:"mobile/frame", frame:{...}}` 里（本插件走后者）。
		const inner = frame.type === "mobile/frame" && frame.frame && typeof frame.frame === "object"
			? frame.frame
			: frame;
		const type = typeof inner?.type === "string" ? inner.type : "";
		if (!OBSERVED_FRAME_TYPES.has(type)) return null;
		// 只取标识字段；不存在就留空（不拼接未知字段，避免把正文带出来）。
		// `question/resolved` 的关联 id 叫 `questionRpcId`（不是 `rpcId`），两种都要认，
		// 否则 resolved 行的 rpcId 会恒空、看不出结算的是哪一条。
		const rpcId = typeof inner.rpcId === "string"
			? inner.rpcId
			: typeof inner.questionRpcId === "string" ? inner.questionRpcId : "";
		const questionId = typeof inner.questionId === "string" ? inner.questionId : "";
		const sessionId = typeof inner.sessionId === "string" ? inner.sessionId : "";
		return { type, rpcId, questionId, sessionId };
	};
	const broadcast = (frame) => {
		const line = `data: ${JSON.stringify(frame)}\n\n`;
		const observed = observedFrameLabel(frame);
		// 非四类帧：与原实现完全等价（不做任何额外计数/拼接），热路径不退化。
		if (observed === null) {
			// 复制迭代：safeWrite 可能在背压/写失败时移除连接。
			for (const res of [...connections]) safeWrite(res, line);
			return;
		}
		// 连接数必须在**发送前**取：safeWrite 失败会 dropConn，循环后 size 已经变小，
		// 用循环后的值会把「3 个连接全写失败」误报成「0 个连接」。
		const connCount = connections.size;
		let written = 0;
		let failed = 0;
		for (const res of [...connections]) {
			if (safeWrite(res, line)) written += 1;
			else failed += 1;
		}
		// info 级（用户无需开 debug 就能看到）。`connCount === 0` 时
		// 醒目标注「帧仅入回放」——那正是"App 没弹卡"最可能的断点之一。
		ctx.logger.info?.(
			`mobile-remote: broadcast ${observed.type} rpcId=${observed.rpcId} ` +
			`questionId=${observed.questionId} session=${observed.sessionId} ` +
			`connections=${connCount} written=${written} failed=${failed}` +
			`${connCount === 0 ? " ⚠ 无手机连接，帧仅入回放" : ""}`,
		);
	};
	// ── v2.7 任务（jobs）视图：与 PC 端 GUI 同源（apiproxy 模式）──
	// 内核任务注册表（ctx.jobs）按会话（agent）隔离；任务视图随 session/jobs 帧下发。
	const jobViews = (list) =>
		(list ?? []).map((job) => ({
			id: job.id,
			kind: job.kind ?? "task",
			label: job.label ?? job.kind ?? job.id,
			status: job.status,
			...(job.startedAt === undefined ? {} : { startedAt: job.startedAt }),
			...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
		}));
	/**
	 * 会话任务清单视图（v3.1.4）：读内核 todo 投影（`dsh-tool-todo` 注册的 `todos`），
	 * 与 PC 端「任务」面板**同一数据源**——`todo/write` 整份覆盖、`turn/start` 清空。
	 * 投影不可用（旧内核 / 未装该工具 / 会话未激活）返回 null，App 退回历史事件折叠。
	 */
	const todosView = (session) => {
		try {
			const projections = ctx.get("sessionProjections");
			const list = projections?.stateOf?.(session, "todos");
			if (!Array.isArray(list)) return null;
			return list.slice(0, 50).map((todo) => ({
				content: clampText(String(todo?.content ?? ""), 200),
				status: ["pending", "in_progress", "completed"].includes(todo?.status) ? todo.status : "pending",
			}));
		} catch {
			return null;
		}
	};
	const sessionJobsFrames = () => {
		const agents = ctx.get("agents");
		const jobs = ctx.get("jobs");
		const sessions = ctx.get("sessions");
		if (!agents || !jobs || !sessions) return [];
		const out = [];
		for (const session of sessions.list?.() ?? []) {
			const agent = agents.get(session.id);
			if (!agent) continue;
			const views = jobViews(jobs.list(jobsCallerFor(jobs, agent, session.id)));
			if (views.length > 0) out.push({ type: "session/jobs", sessionId: session.id, jobs: views });
		}
		return out;
	};
	// ── 问询/审批桥（移动端弹窗）：rpcId → frame 待答清单，App 重连时补发 ──
	const pendingFrames = new Map(); // `q:${rpcId}` / `a:${approvalId}` -> { rpcId, at, ...frame }
	// v2.7.2 review(M3)：上限防"永不回答的审批/提问帧"永久残留并在每次重连全量回放。
	// 离线条目长期保留：**TTL 已移除**——回放层若按时间清帧，会重现「离开久了回来没卡」
	// 正是本次要修的问题（原本 24h TTL 还与回收层 70min 自相矛盾）。改由：
	//   - `PENDING_FRAMES_MAX` 容量上限（与 `PENDING_ENTRIES_MAX` 对齐，成对清理）；
	//   - 条目结算 / 另一端先答 / 插件卸载时的成对清理。
	const PENDING_FRAMES_MAX = 200;
	const pendingFrameSet = (key, frame) => {
		// review：先删再设，刷新插入序（超限逐出时不会误逐刚更新的帧）
		pendingFrames.delete(key);
		pendingFrames.set(key, { ...frame, at: Date.now() });
		if (pendingFrames.size > PENDING_FRAMES_MAX) {
			// Map 按插入序迭代：超限逐出最旧
			const oldest = pendingFrames.keys().next().value;
			pendingFrames.delete(oldest);
		}
	};
	// issue #68：PTC 50 子调用预算在 SSE 侧按会话维护（契约 §1.6/D8）；会话数上限 200，
	// L2-5：超限按插入序 FIFO 逐出最旧（不做触碰刷新）。/history 每个响应各建一个，
	// 两处共用同一投影分支与 gate。
	const ptcBudgets = new Map(); // sessionId -> createPtcBudget()
	const ptcBudgetFor = (sessionId) => {
		let budget = ptcBudgets.get(sessionId);
		if (budget === undefined) {
			budget = createPtcBudget();
			ptcBudgets.set(sessionId, budget);
			if (ptcBudgets.size > 200) ptcBudgets.delete(ptcBudgets.keys().next().value);
		}
		return budget;
	};
	const connect = (res, req) => {
		const now = Date.now();
		const incoming = {
			clientIp: typeof req?.socket?.remoteAddress === "string" ? req.socket.remoteAddress : "",
			clientId: readSseClientId(req),
		};
		const appVersion = readAppVersionHeader(req?.headers) ?? "";
		if (connections.size >= config.maxConnections) {
			// issue #131：不再"满额直接 503"。满池时按策略驱逐「最旧且超过安全年龄」的
			// 1 条陈旧连接再接受新连接；没有 60s 候选才 503。绝不调大 maxConnections 掩盖泄漏。
			const decision = decideConnectionAdmission({
				currentSize: connections.size,
				maxConnections: config.maxConnections,
				entries: sseEntries(),
				incoming,
				now,
				minAgeMs: sseEvictMinAgeMs,
			});
			if (decision.action !== "evict") {
				const stats = sseConnectionStats(sseEntries(), now, { minAgeMs: sseEvictMinAgeMs });
				noteSseRejection(now, stats, decision.reason ?? "no-eligible");
				// 3.3.0：与其它响应路径一致先挂 error 守卫——客户端可能在 503 写出前
				// 就断开（重试风暴 + 取消），此时 res 上的 error 没人接会变成未捕获异常。
				guardRes(res);
				res.writeHead(503, { "content-type": "application/json; charset=utf-8", "Retry-After": "5" });
				res.end(JSON.stringify({ error: "too-many-connections", mobileOnline: stats.total, maxConnections: config.maxConnections, oldestAgeMs: stats.oldestAgeMs, maxIdleMs: stats.oldestIdleMs, evictMinAgeMs: sseEvictMinAgeMs }));
				return;
			}
			evictForAdmission(decision.evict);
		}
		// review：先挂清理监听再写头/回放——握手瞬间客户端断开时不会留下滞留连接
		//（此前 close/error 监听在写完后才挂,握手即断的死连接靠 25s 心跳兜底）
		const meta = createSseConnectionMeta({ id: `c${++sseConnSeq}`, now, clientIp: incoming.clientIp, appVersion, clientId: incoming.clientId });
		connectionMeta.set(res, meta);
		res.on("close", () => cleanupConnection(res, "close"));
		// 半开连接：客户端进程被杀/断网后 close 可能迟迟不来，error 事件立即清理僵尸
		res.on("error", () => cleanupConnection(res, "error"));
		try {
			res.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache",
				"connection": "keep-alive",
			});
		} catch {
			dropConn(res, "write-error"); // 握手写头失败（连接已不可用）
			return;
		}
		// 3.3.0：SSE 是长连接，靠服务端 25s 心跳写并不能证明对端还活着（半开时写进
		// 内核缓冲照样"成功"）。这里开 TCP keepalive：30s 起探测，内核判定失效后
		// 触发 close/error → cleanupConnection，`livePhoneConnections()` 随之归零。
		try {
			res.socket?.setKeepAlive?.(true, 30_000);
			res.socket?.setNoDelay?.(true);
		} catch {
			// socket 已不可用：交给下面的写失败路径
		}
		if (!safeWrite(res, ": connected\n\n")) return;
		if (!safeWrite(res, `data: ${JSON.stringify({ type: "hello", hostId: mobileHostId(), serverTime: now, capabilities: { eventTimeline: EVENT_TIMELINE_CAPABILITIES, turnOutline: turnOutlineCapabilityOf(ctx), teamMode: teamModeCapabilityOf(ctx), fileRange: FILE_RANGE_CAPABILITIES, turnTail: turnTailCapabilityOf(ctx), toolCards: toolCardsCapabilityOf(), speech: speechCapabilityOf(ctx), voiceDiagnostics: { version: 1, supported: true }, hold: holdCapabilityOf() } })}\n\n`)) return;
		connections.add(res);
		ctx.logger.info(`mobile-remote: SSE open id=${meta.id} age=0s idle=0s remote=${meta.clientIp || "-"} app=${meta.appVersion || "-"} reason=open`);
		// 补发断线期间挂起的问询/审批（与 PC 端 GUI 连接时的 pending 回放一致；超 TTL 的僵尸帧先清掉）
		const replayed = [];
		// 离线条目长期保留：不再按时间丢弃过期帧（回放层无 TTL）。
		// 残留由 `PENDING_FRAMES_MAX` 容量上限与成对清理兜底。
		for (const [, f] of pendingFrames) {
			if (!safeWrite(res, `data: ${JSON.stringify({ type: "mobile/frame", frame: f })}\n\n`)) return;
			replayed.push(f);
		}
		ctx.logger.debug?.(`mobile-remote: SSE replay id=${meta.id} frames=${replayed.length} ` +
			`pendingQuestions=${pendingQuestions.size} pendingFrames=${pendingFrames.size} ` +
			`questions=${replayed.filter((f) => f.type === "question/requested").map((f) => `${f.rpcId}/${f.questionId ?? ""}/${f.sessionId ?? ""}`).join(",")}`);
		// 回放是「手机重连后能否看到卡」的关键一环，而上面那条是 debug 级
		// （用户默认看不到）。这里只在**确实有**待答帧被补发时补一条 info，信息与 debug
		// 版同源但不含题干；没有可回放帧时不打，避免每次重连刷屏。
		const replayedAsks = replayed.filter((f) => OBSERVED_FRAME_TYPES.has(f?.type));
		if (replayedAsks.length > 0) {
			ctx.logger.info?.(
				`mobile-remote: SSE replay asked id=${meta.id} frames=${replayedAsks.length} ` +
				`items=${replayedAsks.map((f) => `${f.type}:${f.rpcId ?? ""}/${f.sessionId ?? ""}`).join(",")}`,
			);
		}
		// v3.3（吸收上游 #64）：同一有序流上，回放后追加完整待办快照边界。
		// 客户端只据此撤销本宿主已不在 pending 中的业务通知（其它宿主/常驻通知不受影响）。
		if (!safeWrite(res, `data: ${JSON.stringify({ type: "attention/snapshot", version: 1,
			pending: [...pendingFrames.values()].flatMap((f) => {
				const kind = f.type === "approval/requested" ? "approval" : f.type === "question/requested" ? "question" : null;
				const identity = kind === "approval" ? f.approvalId || f.rpcId : f.rpcId;
				return kind && identity && f.sessionId ? [{ kind, identity, sessionId: f.sessionId }] : [];
			}) })}\n\n`)) return;
		// v2.7：连接回放各会话任务视图（与 PC 端 GUI 同源）
		for (const f of sessionJobsFrames()) {
			if (!safeWrite(res, `data: ${JSON.stringify(f)}\n\n`)) return;
		}
	};
	const onSessionEvent = (session, event) => {
		if (isLiveTimelineRecord(event)) {
			// issue #53：交付文件声明的 display 需要会话工作目录才能派生；turn/end 额外带
			// 轮末信号 `tail`（§6.20），供 App 决定是否渲染改动卡/交付卡。
			// issue #60 R14：实时 tool/result 同样按 callId→name 解析命令工具身份。
			const resolvedToolName = event.type === "tool/result"
				? toolNamesOf(eventsOf(session)).get(toolResultCallIdOf(event))
				: undefined;
			const summary = summarizeEvent(event, {
				cwd: sessionCwdOf(session),
				resolvedToolName,
				// issue #68：PTC 事件的 turn/step 由原始会话事件派生（派生不到省略），
				// 50 预算按会话复用；两处 options 与 /history 同构。
				...(isPtcDispatchEvent(event)
					? { ...ptcLocationOf(eventsOf(session), event.seq), ptcBudget: ptcBudgetFor(session.id) }
					: {}),
			});
			if (event.type === "turn/end") {
				const tail = turnTailOf(eventsOf(session), event.data?.turn);
				if (tail) summary.data = { ...(summary.data ?? {}), tail };
			}
			broadcast({ type: "session/event", sessionId: session.id, event: summary });
		}
		// 会话有动静 = 标题可能变化：使该会话的标题缓存失效（活跃会话本就实时取标题，
		// 休眠会话不受影响——它没有实时事件流）
		titleCache.delete(session.id);
		// v3.1.2(悬浮球反馈)：标题异步生成晚到——落地后回写刷新该会话既有通知的标题
		if (event.type === "session/title" && typeof event.data?.title === "string" && event.data.title !== "") {
			let changed = false;
			for (const n of notifStore.values()) {
				if (n.sessionId === session.id && n.title !== event.data.title) {
					n.title = event.data.title;
					changed = true;
				}
			}
			if (changed) broadcast({ type: "notifications/changed" });
		}
		// 任意会话事件都算活跃（旧版 App 的 lastActivity 排序依据），高频 chunk 只是内存更新
		touchActivity(session.id);
		// v3.1.6（issue #14 / ADR 0013）：最新消息时间——只认**用户可见的对话消息**，
		// 工具活动、生命周期、协议元数据、系统注入都不算。这是会话列表的新排序依据。
		if (isVisibleConversationMessage(event)) touchMessageTime(session.id, event.time);
		// 上下文窗口：request/context 事件携带模型上下文大小（PC 端圆环同源数据）
		if (event.type === "request/context" && Number.isInteger(event.data?.contextWindow)) {
			contextWindowMap.set(session.id, event.data.contextWindow);
			// 实时推送：移动端圆环随每轮请求即时更新，无需重进会话
			broadcast({ type: "session/context", sessionId: session.id, contextWindow: event.data.contextWindow });
		}
		// 通知聚合（v2.7.2）：
		// - needs-answer（blocked）→ 立即通知（交互式提问不能等）
		// - completed / failed → 先暂存，等"真结束"（agent idle + 宽限 + 无 active goal）再通知；
		//   真·子代理会话（header.origin === "subagent"，DSH 0.1.1-rc.2 内核标记）是父任务的
		//   一部分，一律不通知完成/失败；**fork 出的独立会话（仅 parentSession、无 origin）
		//   是用户自己的平行对话，照常通知**（v3.0.0 修正：此前按 parentSession 判定把 fork 也抑制了）
		if (event.type === "turn/end") {
			const reason = event.data?.reason;
			const kind = reason?.kind;
			const turn = event.data?.turn;
			let notifKind;
			let detail;
			if (kind === "completed" || kind === "max-tokens") {
				notifKind = "completed";
				detail = kind === "max-tokens"
					? `任务完成（轮次 ${turn}，max-tokens 截断）`
					: `任务完成（轮次 ${turn}）`;
			} else if (kind === "error" || kind === "interrupted" || kind === "aborted") {
				notifKind = "failed";
				detail = kind === "error" && typeof reason?.error?.message === "string"
					? `任务失败：${reason.error.message.slice(0, 120)}`
					: `任务${kind === "aborted" ? "已取消" : "失败"}（轮次 ${turn}）`;
			} else if (kind === "blocked") {
				notifKind = "needs-answer";
				detail = "agent 正在等待你的回答";
			}
			if (notifKind) {
				if (notifKind === "needs-answer") {
					// review M2：与审批/提问帧桥共用时间窗去重，同一事件不双发
					notifyNeedsAnswer(session.id, detail);
					// 等回答期间不应再发"完成/失败"：清掉该会话待定结果
					cancelDone(session.id);
				} else if (session.header?.origin === "subagent") {
					// 真·子代理会话：不通知（它是父任务的一部分，父任务结束才通知）；
					// fork 会话无 origin 标记 → 走正常通知（v3.0.0 修正）
					cancelDone(session.id);
				} else {
					armDone(session.id, notifKind, detail);
				}
			}
		} else if (event.type === "turn/start") {
			// 新一轮开始 = 上一轮结果作废（宽限判定一并取消）
			cancelDone(session.id);
		}
	};
	const onAgentStatus = (payload) => {
		// v2.7.2：帧补 sessionId（去 "session:" 前缀）与 child 标志，供悬浮球渲染/过滤
		const agentSession = payload.agent?.session;
		const sessionId = agentSessionId(payload.agent);
		// issue #124/#133：帧携带 rootSessionId + 递归 running 子代理数（0 也发），
		// 让 App 在根 idle 时仍能显示运行指示；子代理 root 解析失败则省略、不猜。
		const { parentById, knownSessionIds } = subagentParentMapNow();
		if (
			agentSession?.header?.origin === "subagent" &&
			typeof agentSession?.header?.parentSession === "string" &&
			agentSession.header.parentSession !== ""
		) {
			parentById.set(sessionId, agentSession.header.parentSession);
		}
		let agentsList = [];
		try {
			agentsList = ctx.get("agents")?.list?.() ?? [];
		} catch {
			agentsList = [];
		}
		const statusPayload = subagentStatusPayload({
			sessionId,
			agentId: payload.agent?.id ?? "", // review：payload.agent 可能缺失（防御）
			status: payload.status,
			agentsList,
			parentById,
			rootHint: subagentRootCache.get(sessionId),
			knownSessionIds,
		});
		if (typeof statusPayload.rootSessionId === "string") {
			subagentRootCache.set(sessionId, statusPayload.rootSessionId);
		} else {
			subagentRootCache.delete(sessionId);
		}
		broadcast(statusPayload);
		// 恢复运行 = 宽限判定作废（防御：正常情况下 turn/start 已处理）
		if (payload.status === "running" && sessionId) cancelDone(sessionId);
		// v3.0.0（方案 A）：agent 真正空闲（整个任务/目标结束）→ 释放持存的排队消息
		if (payload.status === "idle" && sessionId) releaseHeld(sessionId);
	};

	// ── HTTP 处理器 ─────────────────────────────────────────────
	const serveQr = async (req, res, url) => {
		if (requireGet(req.method, res)) return;
		// v2.6.0：与 qr-config 同策略——仅电脑本机可访问（桌面设置页本就要求 loopback 才能拉到数据）
		if (!hostAllowed(req)) {
			error(res, 403, "host-not-allowed");
			return;
		}
		const remote = String(req.socket.remoteAddress ?? "");
		const loopback = isLoopback(remote);
		if (!loopback) {
			error(res, 403, "loopback-only", "仅电脑本机可访问");
			return;
		}
		const text = url.searchParams.get("text");
		if (!text) {
			error(res, 400, "bad-request", "missing ?text=");
			return;
		}
		try {
			// v2.7.2 review：serveQr 直写路径也挂 error noop（异步生成期间客户端断开 →
			// 对已销毁响应 writeHead/end emit 'error' 无监听会崩进程，与 sendJson 同款守卫）
			guardRes(res);
			const buffer = await QRCode.toBuffer(text, { width: 512, margin: 1, errorCorrectionLevel: "M" });
			res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store", "connection": "close" });
			res.end(buffer);
		} catch {
			error(res, 400, "bad-request", "qr encode failed");
		}
	};

	// ── 移动端 v2 公共 helper ─────────────────────────────────────
	// v3.1.2(适配 DSH 0.1.2-rc.1)——内核 RPC 契约变化：
	// ① 端点命名 namespace.method → namespace/method（session.models → session/modelCatalog、
	//    session.history → session/control、goal.create → goals/create、subagent.* → subagents.*）；
	// ② 载荷按新参数形态适配（单 request 包装 / 多参数平铺 / 零参数，见网关 typert 定义）；
	// ③ 桌面 2.0.5 起 /api HTTP 通道被浏览器访问门禁+会话 Cookie 鉴权关闭（插件 fetch 必 403），
	//    统一改走进程内 ctx.typertGateway.invokeRpc（@Remote 网关，与宿主同域直通服务层）。
	//    旧宿主（无网关 / 接口未迁移）保留原 HTTP /api 降级路径（载荷保持旧契约不适配）。
	// v3.1.5（PR #11 P0）：goal/subagent 的命名空间在内核注册表里是**复数**且参数是命名 wire 字段。
	// 网关按 `<namespace>/<method>` 严格查表并在 assertExactArguments 里逐字段比对
	// （@deepseek-ai/dsh-api-gateway/lib/index.js:738-762、1040-1051：endpoint 缺失报
	// gateway/invocation-unavailable、字段不符报 gateway/arguments-invalid），
	// 旧值 "subagent/list"、"subagent/interrupt"（单数命名空间 + 错方法名）与 goal/* 必然失败 →
	// 手机「子代理」「目标」面板恒报错。注册表事实（dsh-api-remotes/lib/client.js）：
	// 旧宿主 interruptByParent(childSessionId,parentSessionId,mode)，新宿主 interruptByUser(childSessionId)，
	// goals/create(agentId,request{objective,maxGoalRounds?})、goals/{pause,resume,complete}(agentId,ref{id,revision})。
	// mode 在内核里是 z.literal("continuable")，故缺省即该唯一合法值。
	const goalRefArgs = (p) => ({ agentId: p.sessionId, ref: p.ref });
	// ADR 0017（0.2.3-alpha.4 端点迁移）：候选表在模块级 `RPC_ENDPOINT_CANDIDATES` 定义（导出供契约用例），
	// 这里只保留**本实例**的探测缓存与判据。
	// 只有「端点不存在」类错误才允许回退。alpha.4 网关里该码专用于
	// "no active Remote method exports this endpoint"（dsh-api-gateway-0.2.3-alpha.4 的
	// resolveSrcDescriptor）。`gateway/arguments-invalid`/`gateway/result-invalid`/超时/
	// `session/not-found` 一律**不**回退——否则会用别名掩盖真实错误（例如载荷形状漂移）。
	const ENDPOINT_ABSENT_CODES = new Set(["gateway/invocation-unavailable"]);
	// 每个方法只缓存**正解**（进程内，随插件重载失效；不持久化）。不缓存负解：宿主升级/修复后
	// 下一次调用照常从首项重新探测。放在 apply 内 = 每个插件实例一份，测试之间互不污染。
	const rpcEndpointChoice = new Map();
	// 最近一次探测结论（`{endpoint, state, code}`），供 /diagnostics 归因；同样只在内存。
	const rpcEndpointState = new Map();
	/** 该方法的候选端点序列（未登记的方法按旧约定 `namespace/method`）。 */
	const rpcEndpointCandidates = (method) => RPC_ENDPOINT_CANDIDATES[method] ?? [method.replace(".", "/")];
	/** 模型目录端点候选（供诊断在**不发起调用**时也能报出候选集与已选结论）。 */
	const MODELS_ENDPOINT_CANDIDATES = RPC_ENDPOINT_CANDIDATES["session.models"];
	const RPC_PAYLOAD_ADAPTER = {
		"session.prompt": (p) => ({ request: { requestId: randomUUID(), sessionId: p.sessionId, mode: p.mode, content: p.content } }),
		"session.attachment": (p) => ({ request: p }),
		"session.updateQueue": (p) => ({ request: p }),
		"session.selectModel": (p) => ({ request: p }),
		"session.cancel": (p) => ({ request: p }),
		"session.fork": (p) => ({ request: p }),
		"session.models": () => ({}),
		"session.control": () => ({}),
		"workspace.archiveSession": (p) => ({ request: p }),
		"settings.update": (p) => ({ ns: p.ns, patch: p.patch, ...(p.expectedRevision === undefined ? {} : { expectedRevision: p.expectedRevision }) }),
		"subagent.interrupt": (p) => ({ childSessionId: p.childSessionId, parentSessionId: p.parentSessionId, mode: p.mode ?? "continuable" }),
		"goal.create": (p) => ({ agentId: p.sessionId, request: { objective: p.objective, ...(p.maxGoalRounds === undefined ? {} : { maxGoalRounds: p.maxGoalRounds }) } }),
		"goal.pause": goalRefArgs,
		"goal.resume": goalRefArgs,
		"goal.complete": goalRefArgs,
	};
	// 流式端点：只取首帧（如 session/control 基线流），unary invoke 会被网关拒绝
	const RPC_STREAM_METHODS = new Set(["session.control"]);
	/** v3.1.2：session/control（baseline）中取某会话的投影值（modelSelection/imageLimits 等）。 */
	const projectionOf = (control, sessionId) =>
		control?.type === "baseline" ? control.value?.projections?.[sessionId]?.values : undefined;
	/**
	 * 0.2.x（实测 0.2.1-rc.2）把 typertGateway 入口从"对象选项"改成位置参数：
	 *   invokeRpc(endpoint, payload, signal, peer)
	 *   dispatchRpc(endpoint, payload, signal, peer)
	 *   openWireStream(endpoint, payload, uplink, peer, signal, control, uplinkWindow)
	 * 并且 0.2.1 起每次调用都要带一个 **活着的** Peer 身份（内部读 `peer.signal` / `peer.principal`）：
	 * 网关注册的进程内入口是 `connection.createPeer({ principal, interactions })`。
	 * 0.2.0 仍由网关 `operatorPeer` 兜底，0.1.x 是两参形态，两代都不消费本插件持有的 Peer。
	 */
	let cachedOwnerPeer = null;
	/**
	 * 取本次调用使用的 Peer（**插件级单例**）。0.2.1-alpha.3 起网关不再有隐式 operator 兜底，
	 * 而 $events/result 必须由**打开 $events 的同一个 Peer** 应答（宿主按对象身份匹配），
	 * 所以这里按"存活"缓存，不能每次新建。没有 createPeer 的宿主（0.2.0 及更早）返回
	 * undefined，交给网关自己的兜底——**不伪造 Peer**：身份不匹配会让结算被静默拒绝。
	 */
	const gatewayPeer = () => {
		let connection;
		try {
			connection = ctx.get("connection");
		} catch {
			connection = void 0;
		}
		if (typeof connection?.createPeer !== "function") return undefined;
		const live = cachedOwnerPeer !== null
			&& !(cachedOwnerPeer.signal instanceof AbortSignal && cachedOwnerPeer.signal.aborted);
		if (live) return cachedOwnerPeer;
		try {
			cachedOwnerPeer = connection.createPeer({ principal: { kind: "owner" }, interactions: "answer" });
			return cachedOwnerPeer;
		} catch (err) {
			cachedOwnerPeer = null;
			ctx.logger.warn?.(`mobile-remote: connection.createPeer 失败（${err?.message ?? err}）——0.2.1+ 的网关调用会失败；诊断 gateway.eventsPeer 可归因`);
			return undefined;
		}
	};
	// 0.2.2 Web 冷启动可能先暴露移动路由，再注册 connection。首批 RPC 共享
	// 一次短等待，且仅在提交前等待。不能重放已经提交的写操作。
	let connectionReady;
	const peerForRpc = async (gateway) => {
		const peer = gatewayPeer();
		if (peer || typeof gateway.operatorPeer === "function" || !wireStreamTakesControl(gateway)) return peer;
		connectionReady ??= (async () => {
			const deadline = performance.now() + 2000;
			while (!disposed && performance.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 40));
				if (disposed) break;
				try {
					if (typeof ctx.get("connection")?.createPeer === "function") break;
				} catch { /* 宿主还未注册 connection */ }
			}
		})();
		await connectionReady;
		if (disposed) throw Object.assign(new Error("插件已卸载"), { status: 503, code: "plugin-disposed" });
		return gatewayPeer();
	};
	// 卸载时释放 Peer scope，避免随重连/重载累积
	ctx.effect(() => () => {
		const peer = cachedOwnerPeer;
		cachedOwnerPeer = null;
		try {
			Promise.resolve(peer?.dispose?.()).catch(() => {});
		} catch { /* 卸载期忽略 */ }
	});
	// 新接口不再携带父会话。每次从宿主核验归属，不复用上一次中断的授权结果。
	const isDirectChild = async (parentId, childId) => {
		if (parentId === childId) return false;
		try {
			const header = ctx.get("sessions")?.get?.(childId)?.header;
			if (header?.parentSession !== undefined) {
				return header.origin === "subagent" && header.parentSession === parentId;
			}
			const rows = await ctx.get("subagents")?.listChildren?.(parentId);
			return Array.isArray(rows) && rows.some((row) => row?.id === childId);
		} catch {
			return false;
		}
	};
	/** 通过 /api 桥调用 PC 端 Remote（与浏览器 GUI 同一 HTTP 协议，loopback 在信任围栏内）。 */
	const apiRpc = async (method, payload, timeoutMs = 15000) => {
		// 进程内 @Remote 网关优先：0.1.2-rc.1 起桌面版对 /api HTTP 通道加了
		// 浏览器访问门禁 + 会话 Cookie 鉴权（插件 fetch 必 403，见 desktop-browser-access）；
		// 网关与插件同宿主 ctx，invokeRpc 直通服务层，无传输层鉴权问题。
		let gateway;
		try {
			gateway = ctx.get("typertGateway");
		} catch {
			gateway = void 0;
		}
		if (gateway && typeof gateway.invokeRpc === "function") {
			// 0.2.x 位置参数形态形参 ≥3；0.1.x 是 (endpoint, options) 两参
			const modernGateway = gateway.invokeRpc.length >= 3;
			const peer = modernGateway ? await peerForRpc(gateway) : void 0;
			const candidates = rpcEndpointCandidates(method);
			// 载荷适配器与端点候选**解耦**：`session.models` 的载荷恒为 `{}`（见 RPC_PAYLOAD_ADAPTER）。
			// 关键：`models/catalog` 是零参数端点，网关 assertExactArguments 会拒绝多余字段——
			// 透传 `{sessionId}` 会 400 `gateway/arguments-invalid`，所以改名不能顺带改载荷。
			const adapted = RPC_PAYLOAD_ADAPTER[method]?.(payload) ?? { request: payload };
			if (RPC_STREAM_METHODS.has(method)) {
				// 基线流（session/control 等）：首帧即基线快照，取完即断
				const [namespace, name] = candidates[0].split("/");
				const abort = new AbortController();
				const request = { namespace, method: name, args: adapted, signal: abort.signal };
				const stream = await gateway.stream(modernGateway ? { ...request, peer } : request);
				const iter = stream[Symbol.asyncIterator]();
				const first = await iter.next();
				abort.abort();
				return first?.value;
			}
			/** 调用单个端点；网关的 `{ok:false}` 包装转成带内核 code 的 Error（与旧行为一致）。 */
			const invokeEndpoint = async (endpoint) => {
				let args = adapted;
				if (endpoint === "subagents/interruptByUser") {
					if (!await isDirectChild(payload.parentSessionId, payload.childSessionId)) {
						throw Object.assign(new Error("无法确认子会话归属"), { status: 404, code: "subagent-not-found" });
					}
					args = { childSessionId: payload.childSessionId };
				}
				const full = modernGateway
					? await gateway.invokeRpc(endpoint, { args }, peer?.signal, peer)
					: await gateway.invokeRpc(endpoint, { args });
				if (full?.ok === true) return full.value;
				const e = new Error(full?.error?.message ?? `${method} failed`);
				e.status = 400;
				e.code = full?.error?.code;
				throw e;
			};
			// 命中缓存只试缓存端点（不再探测）；未命中按候选序尝试，
			// **仅**「端点不存在」类错误换下一个，其它错误原样抛出。首个成功端点写入进程内缓存。
			const cached = rpcEndpointChoice.get(method);
			const order = cached === undefined ? candidates : [cached];
			let lastError;
			for (const endpoint of order) {
				try {
					const value = await invokeEndpoint(endpoint);
					rpcEndpointChoice.set(method, endpoint);
					rpcEndpointState.set(method, { endpoint, state: "ok" });
					return value;
				} catch (err) {
					lastError = err;
					const absent = ENDPOINT_ABSENT_CODES.has(err?.code);
					rpcEndpointState.set(method, {
						endpoint,
						state: absent ? "missing" : "drift",
						...(typeof err?.code === "string" ? { code: err.code } : {}),
					});
					// 已确定过的端点、或非「端点不存在」错误：不回退，如实抛出。
					if (cached !== undefined || !absent) throw err;
				}
			}
			throw lastError;
		}
		const port = ctx.webServer.port;
		const response = await fetch(`http://127.0.0.1:${port}/api/${method}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ type: "client-request", rpcId: randomUUID(), method, payload }),
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!response.ok) throw Object.assign(new Error(`rpc transport failed: HTTP ${response.status}`), { status: 502 });
		const full = await response.json();
		if (!full?.result?.ok) {
			// v2.7.2：错误带上内核 code（如 queue-item-not-found / steer-unavailable），供客户端区分处理
			const e = new Error(full?.result?.error?.message ?? `${method} failed`);
			e.status = 400;
			e.code = full?.result?.error?.code;
			throw e;
		}
		return full.result.value;
	};
	// Phase 1(S3)：apiRpc 失败统一映射——传输层 502、超时/中止 504、内核错误透传 status（默认 400），
	// 错误码兜底 fallbackCode。返回 [status, code, message] 元组，展开进 error()：
	//   error(res, ...rpcError(err, "xxx-failed")) → { error: code, detail: message }
	// v2.8.2 修复：调用展开 f(...obj) 走迭代器协议，要求 obj 为 iterable——普通对象字面量与
	// Object.create(null) 均非 iterable，会抛 "Spread syntax requires ...iterable[Symbol.iterator]"：
	// 2.8.1 起全部 11 处 API 错误路径因此退化为 HTTP 500 { error: "internal" }，真实 status/code/detail
	// 全部丢失（该 TypeError 上抛到 handleApi 外层 catch）。数组是唯一同时满足展开与三元组表达的形态。
	// code 仅接受非空 string：内核自定义错误码是文档字符串（queue-item-not-found 等），
	// DOMException.code 等数字码不在契约内 → 落 fallbackCode（行为收窄，见 docs 契约）。
	const rpcError = (err, fallbackCode) => {
		const rawCode = typeof err?.code === "string" && err.code !== "" ? err.code : fallbackCode;
		const code = rawCode === "session/not-found" ? "session-not-found" : rawCode;
		const status = code === "session-not-found"
			? 404
			: err?.status === 502
				? 502
				: err?.name === "TimeoutError" || err?.name === "AbortError"
					? 504
					: err?.status ?? 400;
		// v3.1.5 S7：内核错误原文只进日志；回客户端的 detail 一律脱敏（宿主 message 常带
		// 会话/工作区/设置文件绝对路径）。这里覆盖全部 rpcError 调用点。
		let message;
		try {
			message = redactPathText(err?.message ?? String(err));
		} catch {
			message = String(fallbackCode);
		}
		return [status, code, message];
	};
	/** 用户消息 content blocks → 预览文本（队列视图显示用；对齐 PC 端 previewOf 语义）。 */
	const messageTextOf = (msg) => {
		const blocks = msg?.content;
		if (!Array.isArray(blocks)) return "";
		return blocks
			.map((b) => (b && typeof b === "object" && b.type === "text" && typeof b.text === "string" ? b.text : ""))
			.filter((t) => t !== "")
			.join(" ")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 200);
	};
	// ── Phase 0 收敛 helper（统一散落各处的重复写法） ──
	/** 会话/agent id 归一（去 "session:" 前缀）。 */
	const agentSessionId = (agent) => agentSessionIdOf(agent);
	/** 回环地址判定。 */
	const isLoopback = (remote) => remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
	/** 限流/本机判定的**有效来源 IP**（v3.1.5 S9）：回环连接优先采信桥写入的内部头
	 *  （nonce 校验见 CLIENT_IP_HEADER）；其余一律用 socket 来源。
	 *  注意用它替代裸 `req.socket.remoteAddress` 做"是否本机"判定时，桥后的 LAN 请求
	 *  会被正确识别为非本机（socket 是回环，但真实来源在头里）。 */
	const clientIpOf = (req) => {
		const remote = String(req.socket?.remoteAddress ?? "");
		if (!isLoopback(remote)) return remote;
		const raw = req.headers?.[CLIENT_IP_HEADER];
		const value = Array.isArray(raw) ? raw[0] : raw;
		if (typeof value !== "string" || value === "") return remote;
		const sep = value.indexOf("|");
		if (sep <= 0 || value.slice(0, sep) !== bridgeIpToken) return remote; // nonce 不符：本机伪造，忽略
		const forwarded = value.slice(sep + 1).trim();
		return forwarded === "" ? remote : forwarded;
	};
	/** 会话短码（统一格式：前 8 + … + 后 4；短 id 原样）。 */
	const shortSessionId = (id) => (id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id);
	/** 通知标题：会话标题兜底短码。 */
	const notifyTitle = (sessionId, session) => sessionTitleOf(session) ?? shortSessionId(sessionId);
	/** 响应防崩守卫（写已销毁响应时 error 事件有监听）。 */
	const guardRes = (res) => {
		if (!res.__dshErrGuarded) {
			res.__dshErrGuarded = true;
			res.on("error", () => {});
		}
	};
	/**
	 * 枚举**休眠/归档**父会话的子代理会话（v3.1.6 / issue #14 US35）。
	 *
	 * 内核 `subagent.list` RPC 要求父 agent 活跃；而父会话归档或休眠时它在内存里没有
	 * agent 实例，于是入口会整体消失。但「父 agent 不活跃」不等于「会话不存在」——
	 * 这里直接按**直接父会话关系**从持久化语料里枚举，不依赖任何活跃 agent。
	 *
	 * 判定只认 `origin === "subagent"`：用户主动 fork 的会话只有 `parentSession`
	 * 而没有 `origin`，它不是子代理会话（ADR 0013）。嵌套子代理天然成立——
	 * 子代理自己的 `parentSession` 指向它的直接父会话。
	 *
	 * @returns `{ parentExists, entries }`；持久化语料不可读时返回 `null`（调用方保持 404，不假报存在）。
	 */
	const listPersistedSubagents = async (parentSessionId, signal) => {
		// 同一个 startedAt 服务两个预算：枚举用枚举预算、标题折叠用标题预算（issue #27）。
		const budgetStartedAt = performance.now();
		const query = ctx.get("sessionQuery");
		if (!query?.listSessions) return null;
		const enumeration = await enumerateSessionsShared(query, signal);
		if (!enumeration.ok) {
			// 取消与"读不到"由调用方保持既有处理；超时则明确报错，不能伪装成 404。
			if (signal?.aborted) return null;
			return enumeration.timedOut ? { timedOut: true } : null;
		}
		const records = enumeration.records;
		if (!Array.isArray(records)) return null;
		const headerOf = (r) => (ctx.get("sessions")?.get(r?.header?.id)?.header ?? r?.header);
		const parentExists = records.some((r) => r?.header?.id === parentSessionId);
		const children = records.filter((r) => {
			const h = headerOf(r);
			return h?.origin === "subagent" && h?.parentSession === parentSessionId;
		});
		// 与 /sessions 共用 revision 缓存、请求预算和 single-flight；预算外的工作仅在
		// 请求仍连接时转为后台预热，不让休眠子代理标题阻塞面板响应。
		const needTitle = children.filter((r) => r?.header?.id);
		// 进程内 TTL 兜底缓存的时间基准：上游 #17 版映射用它做兜底（标题本身走共享 refresher，
		// 两者并存不冲突——refresher 命中 revision 缓存时 titleMap 已有值，此处只在缺值时兜底）。
		const now = Date.now();
		const titleMap = await resolveSessionTitles(
			needTitle.map((r) => r.header.id),
			signal,
			remainingTitleBudgetMs(budgetStartedAt),
		);
		if (signal?.aborted) return null;
		return {
			parentExists,
			// 与活跃分支保持同一顺序：createdAt 降序（最新派生在最上），等值按 id 升序。
			// query.listSessions() 的内核排序是降序，但不能依赖它——显式排序才能与
			// 活跃分支的显式 sort 保持一致（issue #17 修正两分支顺序相反的缺陷）。
			entries: children.map((r) => {
				const id = r.header.id;
				const title = titleMap.get(id) ?? shortSessionId(id);
				// createdAt 用于客户端排序（issue #17）；缺失时交由客户端回退。
				const createdAt = typeof r?.header?.createdAt === "number" ? r.header.createdAt : undefined;
				return { id, kind: "child", status: "inactive", title, ...(createdAt === undefined ? {} : { createdAt }) };
			}).sort((a, b) => {
				const ta = typeof a.createdAt === "number" ? a.createdAt : Number.NEGATIVE_INFINITY;
				const tb = typeof b.createdAt === "number" ? b.createdAt : Number.NEGATIVE_INFINITY;
				if (ta !== tb) return tb - ta;
				return String(a.id).localeCompare(String(b.id));
			}),
		};
	};
	/** 折叠会话事件的 agent 预设（agent-preset/selected，无则 undefined）。 */
	const foldAgentPreset = (session) => {
		const all = eventsOf(session);
		for (let i = all.length - 1; i >= 0; i--) {
			const event = all[i];
			if (event.type === "agent-preset/selected") return event.data?.agentPreset;
		}
		return undefined;
	};
	/** 应用权限预设（workspace-write / danger-full-access 走 preset 服务，read-only 走 sandbox 事件）。 */
	const applyPermissionPreset = (session, preset) => {
		const permissionPresets = ctx.get("permissionPresets");
		const agents = ctx.get("agents");
		const agent = agents?.get(session.id);
		if (preset === "read-only") {
			setSandboxMode(session, "read-only");
			return;
		}
		if (!permissionPresets) throw Object.assign(new Error("permission service unavailable"), { status: 503 });
		// v3.1.6(issue #19)：names / apply 是宿主**未公开**（TS-private）的成员，没有契约保证。
		// 缺失时显式报 503，而不是让 TypeError 在调用栈某处被 try/catch 吞成"按了没反应"。
		if (!Array.isArray(permissionPresets.names)) {
			throw Object.assign(new Error("permission presets unavailable on this host"), { status: 503 });
		}
		if (!permissionPresets.names.includes(preset)) throw Object.assign(new Error(`unknown permission preset "${preset}"`), { status: 400 });
		if (typeof permissionPresets.apply !== "function") {
			throw Object.assign(new Error("applying a permission preset is unavailable on this host"), { status: 503 });
		}
		const approval = ctx.get("approval");
		permissionPresets.apply(session, preset, (policy) => {
			if (approval && agent) approval.setPolicy(agent, policy);
		});
	};
	// 休眠会话读取分类与降级（v3.1.5 加固，设计取舍见 GitLab issue 7）：
	// 不再把任意读取异常吞成「404 session-not-found」——会话不存在才 404；
	// 存储损坏返回 500 session-corrupt；其它回放/读取失败返回 500 session-read-failed。
	// 已知核心缺陷降级：DSH 0.1.5-rc.x 的 SessionQueryEngine.readSession() 用
	// Session.create（新建种子路径）校验完整持久化 seeded 日志，必定抛
	// "seeded session constructor seed must equal its inherited prefix"（会话存在但
	// 打开即 404）。仅对该精确错误且 readSurface 可用时，降级读 current surface
	// 打开会话；响应必须显式标记 degraded/current-surface，不得冒充完整历史。
	// 精确错误串见模块级 SEEDED_PREFIX_ERROR_MESSAGE（唯一定义，此处不再重复字面量）。
	/** 错误文本脱敏（v3.1.5 S7）：宿主错误 message 可能带工作区路径，
	 *  日志与 HTTP 响应统一走模块级 redactPathText，避免同一件事两套实现。 */
	const failureDetail = (err) => redactPathText(err?.message ?? String(err ?? "unknown"));
	const loadDormantSession = async (query, sessionId) => {
		try {
			const snapshot = await query.readSession(sessionId);
			return { ok: true, snapshot };
		} catch (err) {
			const code = err?.code;
			if (code === "SESSION_QUERY_SESSION_NOT_FOUND") return { notFound: true };
			// #20: DSH can wrap the inherited-prefix mismatch as corrupt.
			// Only the specific marker in the cause chain qualifies for a partial read.
			const seeded = classifyTurnOutlineReadError(err).seeded === true;
			if (!seeded && code === "SESSION_QUERY_CORRUPT_SESSION") return { corrupt: true, error: err };
			if (seeded && typeof query.readSurface === "function") {
				try {
					const surface = await query.readSurface(sessionId);
					// 注意：readSurface 返回 current surface；若会话历史全为 log-only 类型，
					// events 可能是空数组——降级响应会带 degraded+空时间线，属预期（会话有
					// 状态但不可还原渲染），不冒充完整历史。
					return { ok: true, snapshot: surface, degraded: true };
				} catch (surfaceErr) {
					return { failed: true, error: surfaceErr };
				}
			}
			return { failed: true, error: err };
		}
	};
	/** 配置折叠关心的事件类型（model/selection、permission/preset、agent-preset/selected）。 */
	const CONFIG_EVENT_TYPES = new Set(["model/selection", "permission/preset", "agent-preset/selected"]);
	/** 读取休眠会话用于折叠配置的事件：
	 *  - 正常路径：一次 readSession() 返回完整日志；
	 *  - 已知 seeded 核心缺陷（readSession 抛前缀校验错）：改用宿主 listEvents+readEvent
	 *    按类型取最新配置事件（不依赖任何新 HTTP 路由），保留原模型/权限/Agent preset；
	 *  - 宿主无 listEvents/readEvent：返回 { degraded: true }，由调用方回退默认配置并显式标记；
	 *  - 其它错误：原样抛出，由调用方分类处理。 */
	const readDormantConfigEvents = async (query, sessionId) => {
		try {
			const snapshot = await query.readSession(sessionId);
			return { events: snapshot?.events ?? [], degraded: false };
		} catch (err) {
			if (err?.code === "SESSION_QUERY_SESSION_NOT_FOUND"
				|| !classifyTurnOutlineReadError(err).seeded) throw err;
			if (typeof query.listEvents !== "function" || typeof query.readEvent !== "function") {
				return { events: [], degraded: true };
			}
			try {
				const records = await query.listEvents(sessionId);
				const latestByType = new Map();
				for (const record of records ?? []) {
					if (CONFIG_EVENT_TYPES.has(record?.type)) latestByType.set(record.type, record.seq);
				}
				const windows = await Promise.all(
					[...latestByType.values()].map((seq) => query.readEvent({ sessionId, seq, before: 0, after: 0 })),
				);
				const events = windows.map((window) => window?.target).filter(Boolean).sort((a, b) => a.seq - b.seq);
				return { events, degraded: false };
			} catch (restoreErr) {
				ctx.logger.warn?.(`mobile-remote: 休眠配置事件恢复失败（${sessionId}）：${failureDetail(restoreErr)}`);
				return { events: [], degraded: true };
			}
		}
	};
	/**
	 * 把休眠（未挂载）会话恢复成 live agent——`/send`、`/commands`(GET/POST) 共用同一条路径。
	 *
	 * v3.2.0（issue #25 真机验收）：此前只有 `/send` 会恢复休眠会话，命令端点直接
	 * `agents.get()` → 未命中就 404。用户在旧会话（App 会列出全部持久化会话）里点命令，
	 * 只会看到「命令列表加载失败：session not found: …」，表现为"命令不能用"。
	 *
	 * 为什么必须带折叠出来的模型：`agents.resume` 会**真的挂载** agent；若用默认模型挂载，
	 * 后续 `/send` 因 `target` 已存在而跳过折叠，会把该会话的模型静默降级。
	 *
	 * @returns {Promise<{agent: any, configDegraded: boolean}|null>} 恢复失败返回 null（调用方落 404）
	 */
	const resumeDormantAgent = async (sessionId) => {
		const agents = ctx.get("agents");
		const presets = ctx.get("agentPresets");
		const query = ctx.get("sessionQuery");
		let folded = {};
		let configDegraded = false;
		if (query?.readSession) {
			try {
				const result = await readDormantConfigEvents(query, sessionId);
				folded = foldFromEvents(result?.events ?? []);
				configDegraded = result?.degraded === true;
			} catch (err) {
				configDegraded = true;
				ctx.logger.warn?.(`mobile-remote: 休眠配置折叠失败（${sessionId}）：${err?.code ?? failureDetail(err)}，使用默认配置继续恢复`);
			}
		}
		try {
			const preset = folded.agentPreset ?? presets?.defaultId ?? "standard";
			let setup;
			if (presets && typeof presets.mount === "function") {
				const composed = await presets.resolve(preset);
				setup = async (agentCtx) => { await presets.mount(agentCtx, composed.id); };
			}
			const handle = await agents.resume({
				resumeSessionId: sessionId,
				...(folded.model ? { agentOptions: { provider: folded.provider ?? "deepseek-official", model: folded.model, ...(folded.reasoningEffort ? { reasoningEffort: folded.reasoningEffort } : {}) } } : {}),
				...(setup ? { setup } : {}),
			});
			const agent = handle?.agent ?? agents.get(sessionId);
			return agent ? { agent, configDegraded } : null;
		} catch (err) {
			ctx.logger.warn?.(`mobile-remote: 休眠会话恢复失败（${sessionId}）：${err?.message ?? err}`);
			return null;
		}
	};
	/** 读取一个会话的当前配置（模型/推理/权限/预设），失败字段降级为 undefined。 */
	const readSessionConfig = async (sessionId) => {
		const config = { model: undefined, provider: undefined, reasoningEffort: undefined, permissionPreset: undefined, agentPreset: undefined, teamMode: null };
		const sessions = ctx.get("sessions");
		const session = sessions?.get(sessionId);
		// 团队模式：读写两侧能力都在才下发 `teamMode`，否则保持 null（App 隐藏开关）。
		const teamCapability = teamModeCapabilityOf(ctx);
		try {
			const control = await apiRpc("session.control", {});
			// next 是内核给下一次请求的权威选择；lastUsed 可能是切换模型前的一轮。
			const next = projectionOf(control, sessionId)?.modelSelection?.next;
			config.model = next?.model;
			config.provider = next?.provider;
			config.reasoningEffort = next?.reasoningEffort;
		} catch (err) {
			ctx.logger.warn(`mobile-remote: session.control RPC failed: ${err?.message ?? err}`);
		}
		if (session) {
			const permissionPresets = ctx.get("permissionPresets");
			try {
				// v3.1.2：0.1.2 起 current() 接收 session 对象（遍历 snapshotEvents），不再接受事件数组
				config.permissionPreset = permissionPresets?.current(session);
			} catch {
				// 保持 undefined
			}
			config.agentPreset = foldAgentPreset(session);
			// 子代理会话不拥有团队选择（选择挂在根会话上），内核 `setEnabled` 也会拒绝；
			// 这里直接不下发，App 侧再按会话 origin 二次校验（休眠会话走到那里）。
			if (teamCapability.supported && session.header?.origin !== "subagent") {
				try {
					const view = teamModeViewOf(ctx.get("sessionProjections")?.stateOf?.(session, "agentTeam"));
					// 投影还没算出（刚挂载/事件未回放完）时保持 null，不冒充"已关闭"。
					if (view) config.teamMode = { supported: true, ...view, source: "projection" };
				} catch (err) {
					ctx.logger.warn?.(`mobile-remote: agentTeam 投影读取失败（${sessionId}）：${failureDetail(err)}`);
				}
			}
		} else {
			// v3.1.2：休眠会话（持久化未激活）——从日志折叠配置，修复重启后
			// 聊天页"模型/权限"标签为空的问题；seeded 核心缺陷时用
			// listEvents/readEvent 恢复配置事件（readDormantConfigEvents）
			try {
				const query = ctx.get("sessionQuery");
				if (query?.readSession) {
					const { events } = await readDormantConfigEvents(query, sessionId);
					Object.assign(config, foldFromEvents(events ?? []));
					// 休眠会话没有 agentTeam 投影可读：用同一份事件折叠（不额外读一次日志）。
					if (teamCapability.supported) {
						const folded = foldTeamModeFromEvents(events ?? []);
						config.teamMode = {
							supported: true,
							enabled: folded.enabled,
							tasks: folded.tasks,
							source: folded.explicit ? "event" : "task-board",
						};
					}
				}
			} catch (err) {
				// 折叠配置失败保持 undefined（聊天页用默认配置展示），但记录诊断，
				// 不再完全静默（区分不存在/损坏/读取失败见 loadDormantSession）
				ctx.logger.warn?.(`mobile-remote: 休眠会话配置折叠失败（${sessionId}）：${err?.code ?? failureDetail(err)}`);
			}
		}
		return config;
	};

	// issue #25 性能前置实测（2026-10-09）：3 路并发冷折叠 wall 3.3 s / 三者之和 4.5 s、
	// RSS 峰值 831 MB——代价近似叠加且吃内存。故端点侧把冷折叠**串行化（并发 1）**：
	// 打开会话的 App 一次只问一个 sessionId，排队代价可忽略，换来宿主内存与延迟可控。
	// 队列有界 + 截止时间从请求到达时算起（issue #25 评审 P1）：见 createTurnOutlineQueue。
	const turnOutlineQueue = createTurnOutlineQueue();

	// /attachment 每次请求从会话原始事件解析完整 ref；同一张图会被缩略图/查看器/重试
	// 重复拉取，用进程内小 LRU 缓存已校验 ref（解析失败不缓存）。
	const attachmentRefCache = new Map();
	const ATTACHMENT_REF_CACHE_LIMIT = 64;
	const rememberAttachmentRef = (key, ref) => {
		attachmentRefCache.delete(key);
		attachmentRefCache.set(key, ref);
		while (attachmentRefCache.size > ATTACHMENT_REF_CACHE_LIMIT) {
			const oldest = attachmentRefCache.keys().next().value;
			attachmentRefCache.delete(oldest);
		}
	};
	/** live 会话走 snapshotEvents；休眠会话走 readSession。 */
	const attachmentEventsOf = async (sessionId) => {
		const sessions = ctx.get("sessions");
		let live;
		try { live = sessions?.get?.(sessionId); } catch { live = undefined; }
		if (live) {
			const events = eventsOf(live);
			if (events.length > 0) return events;
		}
		const query = ctx.get("sessionQuery");
		if (!query || typeof query.readSession !== "function") return null;
		const loaded = await loadDormantSession(query, sessionId);
		return loaded?.ok ? eventsOf(loaded.snapshot) : null;
	};
	const resolveAttachmentRef = async (sessionId, attachmentId) => {
		const key = `${sessionId}\u0000${attachmentId}`;
		const cached = attachmentRefCache.get(key);
		if (cached) return { ref: cached, cached: true, key };
		let events = null;
		try { events = await attachmentEventsOf(sessionId); } catch { events = null; }
		const ref = extractAttachmentRef(events ?? [], attachmentId);
		if (!ref) return null;
		rememberAttachmentRef(key, ref);
		return { ref, cached: false, key };
	};
	// ── 语音输入：语音端点 adapter + DeepSeek 云端 provider ─────────────────
	// 凭据与 /balance 同源：电脑端 credentials → DEEPSEEK_API_KEY → 环境变量。
	// Key 只进 Authorization 头（provider 内部）与存在性探测；不写日志/响应/info。
	const resolveVoiceKey = async () => {
		try {
			const credentials = ctx.get("credentials");
			if (credentials?.resolve) {
				const resolved = await credentials.resolve(credentialRef("DEEPSEEK_API_KEY"));
				if (typeof resolved?.value === "string" && resolved.value !== "") return resolved.value;
			}
		} catch {
			// 回退环境变量（与 /balance 同策略）
		}
		const envKey = process.env.DEEPSEEK_API_KEY;
		return typeof envKey === "string" && envKey !== "" ? envKey : undefined;
	};
	// 诊断上报限流状态（进程内；只存时间与计数，不存任何诊断内容）。
	const voiceDiagnosticRate = { windowStart: 0, count: 0, lastAt: 0 };
	// 云端 provider 与 speechToText 解耦——先**无条件构造**（无语音服务时由 adapter 直连调用），
	// 有服务时再注册进宿主注册表。构造失败不阻断插件。
	let voiceCloudProvider;
	try {
		voiceCloudProvider = createDeepSeekSpeechProvider({
			resolveKey: resolveVoiceKey,
			// 测试可经 runtime.voiceFetch 注入假 fetch；生产读全局 fetch。
			fetchImpl: typeof runtime.voiceFetch === "function" ? runtime.voiceFetch : globalThis.fetch,
			getLimits: () => {
				try {
					const view = ctx.get("speechController")?.catalog?.();
					return view && typeof view === "object" ? view : {};
				} catch {
					return {};
				}
			},
			logger: ctx.logger,
		});
	} catch {
		voiceCloudProvider = undefined;
		ctx.logger.warn?.("mobile-remote: deepseek-cloud provider 构造失败");
	}
	// 无 speechToText 时 catalog 仍要投影的静态 provider（只含云端；host-local 显式不可用
	// 由 voice-capabilities 补齐，绝不伪造可用）。
	const staticVoiceProviders = voiceCloudProvider
		? [{ ...voiceCloudProvider.info, preparation: { phase: "ready" } }]
		: [];
	// 仅当语音服务缺失时，host-local 的不可用原因才需要细分：
	//   - profile 的 dsh.profile.bundles 未声明 bundle → voice-input-bundle-disabled；
	//   - 已声明但 speechToText 不存在 → voice-input-bundle-pending-restart；
	//   - 读不到/形状异常 → speech-service-missing（fail-closed）。
	// 只读当前活跃 profileContext 指向的 package.json：不写 profile、不加载 bundle、
	// 不读凭据；任何异常都不把路径/错误原文带进响应或日志。
	const resolveHostLocalReason = () => {
		try {
			const profileContext = ctx.get?.("profileContext");
			const profileDir = typeof profileContext?.dir === "string" ? profileContext.dir : "";
			return resolveHostLocalUnavailableReason({ profileDir });
		} catch {
			return VOICE_REASONS.SERVICE_MISSING;
		}
	};
	const voiceAdapter = createVoiceAdapter({
		getService: () => {
			try { return ctx.get("speechToText"); } catch { return undefined; }
		},
		getController: () => {
			try { return ctx.get("speechController"); } catch { return undefined; }
		},
		getStaticProviders: () => staticVoiceProviders,
		getHostLocalUnavailableReason: resolveHostLocalReason,
		getDirectProvider: (providerId) => (voiceCloudProvider
			&& providerId === voiceCloudProvider.info.id ? voiceCloudProvider : undefined),
		resolveKey: resolveVoiceKey,
		logger: ctx.logger,
	});
	// 宿主卸载时中止在飞转写（只释放宿主资源；手机侧取消不依赖它）。
	const voiceLifetime = new AbortController();
	ctx.effect(() => () => { voiceLifetime.abort(); });
	// 云端 provider 注册：可选注入（不加入静态 inject 数组，避免变成硬依赖）。宿主启用
	// 语音服务时挂进注册表；没有服务时云端走 adapter 直连，行为不变。
	try {
		ctx.inject(["speechToText"], (speechCtx) => {
			speechCtx.effect(() => {
				const service = (() => {
					try { return speechCtx.get("speechToText"); } catch { return undefined; }
				})();
				if (!voiceCloudProvider) return () => {};
				const dispose = registerSpeechProvider(service, voiceCloudProvider, { logger: ctx.logger });
				return () => { void dispose(); };
			});
		});
	} catch {
		ctx.logger.warn?.("mobile-remote: 宿主上下文不支持可选注入，deepseek-cloud 仅以直连方式可用");
	}
	/** 语音端点统一错误出口：只回稳定码，绝不带 provider/上游原始 message。 */
	const sendVoiceError = (res, err) => {
		const code = err instanceof VoiceError ? err.code : VOICE_REASONS.TRANSCRIPTION_FAILED;
		if (res.writableEnded || res.destroyed) return;
		error(res, voiceErrorStatus(code), code);
	};

	const handleApi = async (req, res, url, rest) => {
		if (!hostAllowed(req)) {
			error(res, 403, "host-not-allowed");
			return;
		}
		// 命名路由由插件鉴权，即使宿主监听所有网卡，未配置口令时也只对本机开放。
		if (!authEnabled && !isLoopback(clientIpOf(req))) return error(res, 403, "loopback-only");
		const method = req.method;
		if (rest === "/release-update/health") {
			if (!isLoopback(req.socket?.remoteAddress)) return error(res, 403, "loopback-only");
			if (requireGet(method, res)) return;
			return sendJson(res, 200, { ok: true, plugin: { version: pluginVersion() } });
		}
		// qr-config 供桌面 GUI（loopback）拉取二维码数据，豁免统一鉴权；其余端点统一鉴权。
		// v2.6.0：口令启用时叠加登录限流——失败按来源 IP 计数，成功即重置。
		if (rest !== "/qr-config") {
			// v3.1.5 S3：非 GET/HEAD 的跨站请求直接拒。Host 白名单只能挡"域名解析到本机"，
			// 挡不住"用户在同机浏览器打开恶意页面"（那种请求 Host 就是 127.0.0.1）；认证未启用
			// （authToken 默认空）时，这条是唯一现实入口。详见 crossSiteBlocked。
			if (method !== "GET" && method !== "HEAD" && crossSiteBlocked(req)) {
				error(res, 403, "cross-site-blocked", "跨站请求被拒绝：请从 App 或桌面端发起");
				return;
			}
			if (authEnabled) {
				// v3.1.5 S9：经 LAN 桥转发的请求，socket 恒为回环——必须用有效来源 IP 计数，
				// 否则所有手机共用一个限流桶（他人失败 10 次就能把合法用户锁在 429 之外）。
				const ip = clientIpOf(req);
				if (rateBlocked(ip)) {
					sendJson(
						res,
						429,
						{ error: "rate-limited", detail: "尝试次数过多，请稍后再试" },
						{ "retry-after": String(Math.ceil(rateLimitCfg.blockMs / 1000)) }
					);
					return;
				}
				if (!authorized(req)) {
					rateFail(ip);
					error(res, 401, "auth-required", "访问口令未通过验证");
					return;
				}
				rateReset(ip);
			}
		}

		if (rest === "/bootstrap") {
			if (requireGet(method, res)) return;
			const agents = ctx.get("agents");
			const sessions = ctx.get("sessions");
			// 附标题（sessionTitleOf，空则兜底短码），供悬浮球/客户端"运行中会话"直接展示标题而非 session id
			const agentList = agents
				? agents.list().map((agent) => {
					// agentId 与 sessionId 不是同一标识（session: 前缀/子代理场景），
					// App 端按 session 维护页面状态：bootstrap 必须一并下发映射，
					// 否则冷启动/重连后只能等 agent/status 变化帧才知道会话在跑。
					const sid = agentSessionId(agent);
					const s = sessions?.get(sid);
					return {
						id: agent.id,
						sessionId: sid,
						status: agent.status,
						hasPending: agent.inbox?.hasPending ?? false,
						title: sessionTitleOf(s) ?? shortSessionId(sid),
					};
				})
				: [];
			const sessionList = sessions
				? sessions.list().map((session) => ({ id: session.id, createdAt: session.header.createdAt, cwd: session.header.cwd, title: sessionTitleOf(session) ?? shortSessionId(session.id) }))
				: [];
			// v2.9.0：LAN 桥**实际监听成功**时首选地址 = 桥地址（手机可达），回环地址仅本机自连兜底；
			// 绑定失败（EADDRINUSE/端口非法）→ 回退 webserver 地址，扫码不指向死端口
			const urls = lanBridgeListening
				? [...privateFirst(ipv4Addresses()).map((ip) => `http://${ip}:${lanPort}`), `http://127.0.0.1:${ctx.webServer.port}`]
				: [...privateFirst(ipv4Addresses()), "127.0.0.1"].map((ip) => `http://${ip}:${ctx.webServer.port}`);
			sendJson(res, 200, {
				ok: true,
				auth: { enabled: authEnabled },
				server: { port: ctx.webServer.port, urls, path: basePath },
				plugin: { name: "dsh-mobile-remote", version: pluginVersion(), hostId: mobileHostId() },
				capabilities: {
					eventTimeline: EVENT_TIMELINE_CAPABILITIES,
					// 宿主是否**真的**挂了 `turnOutline` 投影单元、且观察接口可用，决定声明是
					// "支持"还是"能力缺失"——App 先读声明再决定是否渲染未加载刻度（不按宿主版本推断）。
					turnOutline: turnOutlineCapabilityOf(ctx),
					teamMode: teamModeCapabilityOf(ctx),
					// v3.3（issue #53）：轮末产出物能力位；`changed/changesDiff` 只按宿主是否真的
					// 注册 `workspaceChanges` 判定（ADR 0017），SSE hello 同判据同形状。
					turnTail: turnTailCapabilityOf(ctx),
					// v3.4（issue #54）：工具卡结构化投影能力位（按本插件实际投影的工具集合声明）。
					toolCards: toolCardsCapabilityOf(),
					// 语音输入：语音能力（只读投影、fail-closed；系统方式由手机侧独立判定）。
					speech: speechCapabilityOf(ctx),
					// 语音诊断：系统识别失败诊断上报（只写宿主日志；旧宿主不声明 → App 不上报）。
					voiceDiagnostics: { version: 1, supported: true },
					// v3.2.3：普通文件下载支持 Range/HEAD/ETag（大文件续传 + 前缀预览）。
					fileRange: FILE_RANGE_CAPABILITIES,
					releaseUpdates: releaseUpdateCapability(),
					// v3.2.4（issue #55）：手机端待办等待上限（仅供显示剩余时间，结算仍以服务端为准）。
					// 离线不超时：离线不设超时，新增 offlineNoTimeout；与 SSE hello 同判据、同形状。
					hold: holdCapabilityOf(),
				},
				agents: agentList,
				sessions: sessionList,
			});
			return;
		}

		// task-28 / re-review P1-1：/git/graph 独立分派，允许 GET/HEAD/POST；其余 Git 只读
		// 端点单独分支保持 GET/HEAD（POST 405）。endpoint-registry 按真实方法登记。
		if (rest === "/git/graph") {
			if (method !== "GET" && method !== "HEAD" && method !== "POST") return error(res, 405, "method-not-allowed");
			// HEAD = 能力探测：200 无 body，且不创建 snapshot。
			if (method === "HEAD") {
				res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
				res.end();
				return;
			}
			const GRAPH_POST_BODY_LIMIT = 256 * 1024;
			const GRAPH_TIP_NAME_LIMIT = 1024;
			// focus 只接受分支 ref 或完整 commit oid；字符串长度有界，避免日志/扫描放大。
			const sourceFocusInvalid = (value) => value !== undefined
				&& (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > GRAPH_TIP_NAME_LIMIT);
			let postBody = null;
			if (method === "POST") {
				const declared = Number(req.headers?.["content-length"]);
				if (Number.isFinite(declared) && declared > GRAPH_POST_BODY_LIMIT) return error(res, 413, "payload-too-large");
				let text;
				try { text = await readBody(req, GRAPH_POST_BODY_LIMIT); }
				catch (err) { return bodyError(err, res); }
				try { postBody = text ? JSON.parse(text) : {}; }
				catch { return error(res, 400, "bad-request", "body must be JSON"); }
				if (!postBody || typeof postBody !== "object" || Array.isArray(postBody)) return error(res, 400, "bad-request");
				const tips = postBody.tips;
				if (tips !== undefined) {
					if (!Array.isArray(tips)) return error(res, 400, "bad-request", "tips must be an array");
					for (const tip of tips) {
						const name = tip?.name;
						if (typeof name !== "string" || Buffer.byteLength(name, "utf8") > GRAPH_TIP_NAME_LIMIT) {
							return error(res, 413, "payload-too-large");
						}
					}
				}
				const allMode = postBody.all === true;
				if (allMode) {
					// issue #93：all 模式忽略/不接受 tips 选择集；focus 可选（分支 ref）。
					if (tips !== undefined && (!Array.isArray(tips) || tips.length > 0)) {
						return error(res, 400, "bad-request", "tips must be omitted in all mode");
					}
					if (sourceFocusInvalid(postBody.focus)) return error(res, 400, "bad-request", "focus must be a ref or oid");
				} else if (postBody.snapshotId === undefined && postBody.cursor === undefined && !Array.isArray(tips)) {
					return error(res, 400, "bad-request", "tips is required");
				}
			}
			const source = postBody ?? {};
			const allMode = method === "POST" && source.all === true;
			if (method === "GET" && (url.searchParams.get("all") === "true" || url.searchParams.get("all") === "1")) {
				return error(res, 400, "bad-request", "all mode requires POST");
			}
			const sessionId = (method === "POST" ? source.sessionId : null) ?? url.searchParams.get("sessionId") ?? "";
			if (!sessionId) return error(res, 400, "bad-request", "sessionId is required");
			const repositoryId = (method === "POST" ? source.repositoryId : null) ?? url.searchParams.get("repositoryId") ?? "";
			if (!repositoryId) return error(res, 400, "bad-request", "repositoryId is required");
			try {
				let value;
				if (method === "POST") {
					value = await gitRead.graph(sessionId, repositoryId, {
						tips: source.tips,
						snapshotId: source.snapshotId,
						cursor: source.cursor,
						limit: source.limit,
						maxTips: 128,
						all: allMode,
						focus: allMode ? (typeof source.focus === "string" ? source.focus : undefined) : undefined,
					});
				} else {
					let tips;
					const rawTips = url.searchParams.get("tips");
					if (rawTips !== null) {
						try { tips = JSON.parse(rawTips); } catch { return error(res, 400, "bad-request", "tips must be JSON"); }
					}
					value = await gitRead.graph(sessionId, repositoryId, {
						tips,
						snapshotId: url.searchParams.get("snapshotId") ?? undefined,
						cursor: url.searchParams.get("cursor") ?? undefined,
						limit: url.searchParams.get("limit") ?? undefined,
						maxTips: 32,
					});
				}
				sendJson(res, 200, { ok: true, ...value });
			} catch (err) {
				const known = new Set(["session-not-found", "workspace-not-allowed", "not-git-repository", "git-provider-unavailable", "repository-not-authorized", "graph-stale", "graph-tip-invalid", "graph-too-many-tips", "graph-too-many-refs", "graph-focus-invalid", "graph-focus-not-found", "graph-timeout", "invalid-oid", "git-command-failed", "git-output-too-large", "provider-incompatible"]);
				const code = known.has(err?.code) ? err.code : "git-provider-unavailable";
				const status = Number(err?.status);
				ctx.logger.warn?.(`mobile-remote: Git graph failed (${code}): ${err?.message ?? err}`);
				return error(res, Number.isInteger(status) && status >= 400 && status <= 599 ? status : 503, code);
			}
			return;
		}

		if (new Set(["/git/capabilities", "/git/repository", "/git/branches", "/git/tags", "/git/commit", "/git/worktree", "/git/preview", "/git/files", "/git/file-history"]).has(rest)) {
			// 只读 Git 端点：GET/HEAD；POST 等一律 405（与登记表 GET/HEAD 一致）。
			if (method !== "GET" && method !== "HEAD") return error(res, 405, "method-not-allowed");
			const sessionId = url.searchParams.get("sessionId") ?? "";
			if (!sessionId) return error(res, 400, "bad-request", "sessionId is required");
			try {
				let value;
				if (rest === "/git/capabilities") value = { git: await gitRead.capabilitiesForSession(sessionId) };
				else if (rest === "/git/repository") value = await gitRead.repositoryForSession(sessionId);
				else {
					const repositoryId = url.searchParams.get("repositoryId") ?? "";
					if (!repositoryId) return error(res, 400, "bad-request", "repositoryId is required");
					if (rest === "/git/branches") value = await gitRead.branches(sessionId, repositoryId);
					else if (rest === "/git/tags") value = await gitRead.tags(sessionId, repositoryId);
					else if (rest === "/git/worktree") value = await gitRead.worktree(sessionId, repositoryId);
					else if (rest === "/git/preview") value = await gitRead.preview(sessionId, repositoryId, { kind: url.searchParams.get("kind"), snapshotId: url.searchParams.get("snapshotId"), path: url.searchParams.get("path"), oid: url.searchParams.get("oid") });
					else if (rest === "/git/files") value = await gitRead.files(sessionId, repositoryId, { q: url.searchParams.get("q") ?? undefined, limit: url.searchParams.get("limit") ?? undefined });
					else if (rest === "/git/file-history") {
						const path = url.searchParams.get("path");
						if (path === null || path === "") return error(res, 400, "bad-request", "path is required");
						value = await gitRead.fileHistory(sessionId, repositoryId, { path, cursor: url.searchParams.get("cursor") ?? undefined, limit: url.searchParams.get("limit") ?? undefined });
					} else if (rest === "/git/commit") value = await gitRead.commit(sessionId, repositoryId, url.searchParams.get("oid") ?? "", { filesCursor: url.searchParams.get("filesCursor") ?? undefined, filesLimit: url.searchParams.get("filesLimit") ?? undefined });
					else return error(res, 404, "not-found");
				}
				sendJson(res, 200, { ok: true, ...value });
			} catch (err) {
				const known = new Set(["session-not-found", "workspace-not-allowed", "not-git-repository", "git-provider-unavailable", "repository-not-authorized", "invalid-oid", "invalid-files-cursor", "invalid-history-cursor", "path-invalid", "git-command-failed", "git-output-too-large", "provider-incompatible", "preview-invalid", "preview-file-not-found"]);
				const code = known.has(err?.code) ? err.code : "git-provider-unavailable";
				const status = Number(err?.status);
				ctx.logger.warn?.(`mobile-remote: Git read failed (${code}): ${err?.message ?? err}`);
				return error(res, Number.isInteger(status) && status >= 400 && status <= 599 ? status : 503, code);
			}
			return;
		}

		if (rest === "/qr-config") {
			// 桌面 GUI（dsh 设置页客户端模块）拉取"连接移动端设备"二维码数据。
			// 仅允许电脑本机（TCP 层 socket 来源，无法伪造）；二维码内容含访问口令，
			// 必须确保它只在桌面屏幕上展示。
			if (requireGet(method, res)) return;
			const remote = String(req.socket.remoteAddress ?? "");
			const loopback = isLoopback(remote);
			if (!loopback) return error(res, 403, "loopback-only", "仅电脑本机可访问");
			// v2.9.0：LAN 桥实际监听成功 → 二维码首要地址 = 桥地址（手机扫码直连；本机回环地址对
			// 手机不可达，不再展示）；绑定失败 → 回退 webserver 地址（不会指向死端口）
			const qrUrls = lanBridgeListening
				? [...privateFirst(ipv4Addresses())].map((ip) => `http://${ip}:${lanPort}${basePath}`)
				: [...privateFirst(ipv4Addresses()), "127.0.0.1"].map((ip) => `http://${ip}:${ctx.webServer.port}${basePath}`);
			sendJson(res, 200, {
				ok: true,
				urls: qrUrls,
				token: config.authToken,
				path: basePath,
			});
			return;
		}

		if (rest.startsWith("/release-update/")) {
			try {
				if (rest === "/release-update/status") {
					if (requireGet(method, res)) return;
					return sendJson(res, 200, { ok: true, ...await releaseUpdater.refresh() });
				}
				if (rest === "/release-update/app") {
					if (requireGet(method, res)) return;
					const artifact = await releaseUpdater.appArtifact();
					res.writeHead(200, { "content-type": "application/vnd.android.package-archive",
						"content-length": artifact.spec.size, "x-artifact-sha256": artifact.spec.sha256,
						"content-disposition": `attachment; filename="${artifact.spec.fileName}"` });
					const stream = createReadStream(artifact.path);
					res.on("close", () => stream.destroy());
					stream.on("error", () => res.destroy()).pipe(res);
					return;
				}
				if (rest === "/release-update/app-info") {
					if (requireGet(method, res)) return;
					const artifact = await releaseUpdater.appArtifact();
					return sendJson(res, 200, { ok: true, ...artifact.spec, pluginVersion: artifact.manifest.version });
				}
				if (requirePost(method, res)) return;
				const body = await readJson(req, res);
				if (!body) return;
				let value;
				if (rest === "/release-update/check") value = await releaseUpdater.check();
				else if (rest === "/release-update/stage") {
					if (body.confirmed !== true) return error(res, 400, "update-confirmation-required");
					value = await releaseUpdater.stage(body.digest);
				} else if (rest === "/release-update/install") {
					value = await releaseUpdater.install({ ...body,
						hasRunning: [...(ctx.get("agents")?.values?.() ?? [])].some(a => a.status === "running") });
				} else return error(res, 404, "not-found");
				return sendJson(res, 200, { ok: true, ...value });
			} catch (failure) {
				const code = /^[a-z][a-z0-9-]{0,80}$/.test(failure?.message ?? "") ? failure.message : "update-operation-failed";
				return error(res, 409, code);
			}
		}
		// ── 语音输入：4 个 /voice/* 端点（catalog/prepare/prepare-cancel/transcribe；全部走全局鉴权门）
		// 逐条精确分派；不提供 configure/send/附件/会话事件；音频只走内存（base64 JSON）。
		if (rest === "/voice/catalog") {
			if (requireGet(method, res)) return;
			try {
				sendJson(res, 200, await voiceAdapter.catalog());
			} catch (err) {
				sendVoiceError(res, err);
			}
			return;
		}

		if (rest === "/voice/prepare") {
			if (method !== "POST") return error(res, 405, "method-not-allowed");
			const body = await readJson(req, res);
			if (body === undefined) return;
			try {
				sendJson(res, 200, await voiceAdapter.prepare(body));
			} catch (err) {
				sendVoiceError(res, err);
			}
			return;
		}

		if (rest === "/voice/prepare/cancel") {
			if (method !== "POST") return error(res, 405, "method-not-allowed");
			const body = await readJson(req, res);
			if (body === undefined) return;
			try {
				sendJson(res, 200, await voiceAdapter.cancel(body));
			} catch (err) {
				sendVoiceError(res, err);
			}
			return;
		}

		if (rest === "/voice/transcribe") {
			if (method !== "POST") return error(res, 405, "method-not-allowed");
			// 声明式 content-length 预检；体限由契约纯函数给出，无 content-length 时仍由 readJson 兜底。
			let voiceLimits;
			try {
				voiceLimits = voiceAdapter.limits();
			} catch (err) {
				sendVoiceError(res, err);
				return;
			}
			const voiceLimit = voiceBodyLimit(voiceLimits.maxAudioBytes);
			const declaredVoiceLength = Number(req.headers["content-length"]);
			if (Number.isFinite(declaredVoiceLength) && declaredVoiceLength > voiceLimit) {
				return error(res, 413, VOICE_REASONS.AUDIO_TOO_LARGE);
			}
			const body = await readJson(req, res, voiceLimit);
			if (body === undefined) return;
			// 客户端断开/宿主卸载 → abort（只用于释放宿主资源；手机侧取消不依赖它）。
			// 监听 res 的 close 而非 req 的 close：Node 在请求体读完后即触发 req 'close'，
			// 用它会在转写开始前就 abort。
			const clientAbort = new AbortController();
			const onResponseClose = () => {
				if (!res.writableEnded) clientAbort.abort();
			};
			res.on("close", onResponseClose);
			try {
				const signal = AbortSignal.any([clientAbort.signal, voiceLifetime.signal]);
				const result = await voiceAdapter.transcribe(body, { signal });
				if (!res.writableEnded) sendJson(res, 200, result);
			} catch (err) {
				if (!(err instanceof VoiceCancelled)) sendVoiceError(res, err);
			} finally {
				res.removeListener("close", onResponseClose);
			}
			return;
		}

		// 语音诊断：App→宿主只读失败摘要（系统识别失败）。
		// 只写宿主日志一行；不接受音频/转写文本/凭据/路径，未知键整条拒绝。
		if (rest === "/voice/diagnostics") {
			if (method !== "POST") return error(res, 405, "method-not-allowed");
			const declared = Number(req.headers["content-length"]);
			if (Number.isFinite(declared) && declared > VOICE_DIAGNOSTIC_BODY_LIMIT) {
				return error(res, 413, "payload-too-large");
			}
			let body;
			try {
				const text = await readBody(req, VOICE_DIAGNOSTIC_BODY_LIMIT);
				body = text ? JSON.parse(text) : null;
			} catch (err) {
				// 无 content-length/chunked 的请求由读取器按上限拦截：保持 413 payload-too-large；
				// 其余解析失败才是 400 invalid-diagnostic。两者都不打印请求体。
				if (err?.status === 413) return error(res, 413, "payload-too-large");
				return error(res, 400, "invalid-diagnostic");
			}
			const checked = validateVoiceDiagnostic(body);
			if (!checked.ok) return error(res, 400, "invalid-diagnostic");
			const decision = voiceDiagnosticRateDecision(voiceDiagnosticRate, Date.now());
			if (!decision.allowed) {
				return sendJson(
					res,
					429,
					{ error: "diagnostic-rate-limited" },
					{ "retry-after": String(decision.retryAfterSeconds) },
				);
			}
			try {
				ctx.logger.warn?.(`mobile-remote: voice-diagnostic ${formatVoiceDiagnostic(checked.value)}`);
			} catch {
				return error(res, 503, "diagnostic-unavailable");
			}
			return sendJson(res, 200, { ok: true, logged: true });
		}

		if (rest === "/send") {
			if (requirePost(method, res)) return;
			// v3.0.0（图像链路）：图片走 base64 wire（与 PC 端同款），请求体上限放宽到 64MB（默认 64KB）。
			// v3.0.0：声明式 content-length 预检——超限直接回 413 JSON（桥可透传），避免 readBody
			// 中途 destroy 导致客户端只看到 RST/502 而拿不到原因；无 content-length 时仍由 readBody 兜底。
			const declaredLength = Number(req.headers["content-length"]);
			if (Number.isFinite(declaredLength) && declaredLength > 64 * 1024 * 1024) {
				return error(res, 413, "payload-too-large", "request body exceeds 64MB limit");
			}
			const body = await readJson(req, res, 64 * 1024 * 1024);
			if (body === undefined) return;
			const text = typeof body?.text === "string" ? body.text : "";
			// v3.0.0：图片附件 [{ mediaType, data(base64), name? }]——PC 端 wire 同形状。
			// v3.0.0(热修 02)：按字节魔数核对声明类型——App 按扩展名判定（微信等保存的 WebP 常以
			// .jpg/.png 命名），与真实字节不符时内核报 "Declared image type does not match its bytes"；
			// 此处自动纠正为真实类型并以 warn 记录，未识别（含 HEIC）则原样交给内核裁决。
			const images = Array.isArray(body?.images)
				? body.images.slice(0, 20)
					.filter((im) => im && typeof im?.data === "string" && im.data !== "" && typeof im?.mediaType === "string")
					.map((im) => {
						const real = sniffImageType(im.data);
						if (real && real !== im.mediaType) {
							ctx.logger.warn?.(`mobile-remote: /send 图片类型纠正 ${im.mediaType} → ${real}（声明与字节不符，按字节纠正）`);
							return { ...im, mediaType: real };
						}
						return im;
					})
				: [];
			if (text.trim() === "" && images.length === 0) return error(res, 400, "empty-text");
			// v3.0.0(热修 05)：requestId 幂等回执——查重/占位必须在**投递之前**，保证 at-most-once。
			const requestId = typeof body?.requestId === "string" && body.requestId !== "" ? body.requestId : undefined;
			if (requestId !== undefined && !/^[A-Za-z0-9-]{8,64}$/.test(requestId)) {
				return error(res, 400, "bad-request", "invalid requestId");
			}
			// v2.7.2：mode=steer 插队发送（插到 agent 下一步执行，team/子会话向主会话插队场景）；
			// 默认 followup 排队。agent 空闲时插队无意义 → 降级排队并在响应中标注。
			// v3.0.0（方案 A）：**运行中**的 followup 不再交给内核 next-turn（内核会在当前轮结束
			// 瞬间自动认领执行，移动端用户不想要）——改为插件侧持存：dock 行可删除/编辑/插队，
			// agent 真正空闲（整个任务结束）后按序自动释放。空闲/无 agent 时仍走内核 followup。
			const steer = body?.mode === "steer";
			const agents = ctx.get("agents");
			if (!agents) return error(res, 503, "agents-unavailable");
			const sessionId = typeof body?.sessionId === "string" && body.sessionId ? body.sessionId : undefined;
			let target = sessionId ? agents.get(sessionId) : firstAgent(agents);
			// v3.1.5：休眠配置折叠回退默认时置位，finalize 在所有响应上附带 configDegraded
			let configDegraded = false;
			if (!target && sessionId) {
				// v3.1.2：休眠会话（桌面重启后）→ 恢复成 live agent；失败落 404，与旧行为一致。
				// v3.2.0（真机验收）：恢复逻辑抽成 resumeDormantAgent，命令通路复用同一条路径。
				const resumed = await resumeDormantAgent(sessionId);
				if (resumed) {
					target = resumed.agent;
					configDegraded = configDegraded || resumed.configDegraded;
				}
			}
			if (!target) return error(res, sessionId ? 404 : 503, sessionId ? "session-not-found" : "no-live-agent");
			const receiptKey = requestId ? receiptKeyOf(sessionId, target.id, requestId) : null;
			if (receiptKey) {
				// v3.0.0(热修 08)：读取路径全量清理——未访问的旧回执同样清除并持久化（TTL 语义一致化）
				if (pruneReceipts()) persistReceipts();
				let existing = sendReceipts.get(receiptKey);
				if (existing && receiptExpired(existing.at, Date.now(), RECEIPT_TTL)) {
					// v3.0.0(热修 07)：查重前清理过期回执并持久化——TTL 在读取时真正生效，
					// 否则服务闲置 15 分钟后旧回执仍会被命中（与文档不符，见 Codex review）。
					sendReceipts.delete(receiptKey);
					persistReceipts();
					existing = undefined;
				}
				if (existing) {
					if (existing.status === "done" || existing.status === "error") {
						// 幂等：重复请求直接回第一次的结果，绝不二次投递
						return sendJson(res, 200, existing.result ?? { ok: true });
					}
					return error(res, 409, "receipt-pending", "同一请求正在处理中");
				}
				sendReceipts.set(receiptKey, { status: "in-progress", result: null, at: Date.now() });
				persistReceipts();
			}
			// v3.0.0(热修 05)：统一收口——回执落盘后回包；DROP_RESPONSE_HOOK 时销毁连接（模拟回程断开，用于测试/真机验证）。
			// v3.1.5：休眠会话配置折叠回退默认时（seeded 缺陷且配置事件不可恢复），
			// 在所有成功/失败响应上显式附带 configDegraded，由 App 提示"配置已回退默认"。
			const finalize = (res, status, resultBody) => {
				if (receiptKey) {
					sendReceipts.delete(receiptKey);
					sendReceipts.set(receiptKey, { status: status >= 400 ? "error" : "done", result: resultBody, at: Date.now() });
					pruneReceipts();
					persistReceipts();
				}
				if (DROP_RESPONSE_HOOK) {
					guardRes(res);
					res.destroy();
					return;
				}
				sendJson(res, status, configDegraded ? { ...resultBody, configDegraded: true } : resultBody);
			};
			// v3.0.0 图像链路：与 PC 端完全同 wire——{type:'image', mediaType, data, name?}
			// 送给内核 session.prompt（内核做限额/降采样/附件落盘）；纯文本仍走 followup（零回归）。
			const content = text.trim() !== ""
				? [{ type: "text", text }, ...images.map((im) => ({ type: "image", mediaType: im.mediaType, data: im.data, ...(typeof im.name === "string" && im.name !== "" ? { name: im.name } : {}) }))]
				: images.map((im) => ({ type: "image", mediaType: im.mediaType, data: im.data, ...(typeof im.name === "string" && im.name !== "" ? { name: im.name } : {}) }));
			const hasImages = images.length > 0;
			// v3.0.0 排障仪表：记录 /send 收到的实际载荷形态（文本长度/图片数/分支）
			ctx.logger.info?.(`mobile-remote: /send hit → ${target.id} text=${text.length}B imgs=${images.length} steer=${steer} status=${target.status}`);
			const prompt = (mode) => promptImage(target.id, mode, content);
			const message = createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } });
			// v2.9.0 review(LOW #13)：followup/steer 同步抛错不裸奔——显式捕获映射，避免落 500 internal
			try {
				if (steer && target.status !== "idle" && typeof target.steer === "function") {
					if (hasImages) {
						await prompt("steer");
						// v3.0.0(热修 02)：图片路径补 accepted:true——此前缺失，App 端 r['accepted']==null
						// → 误弹「发送未被接受」（实际图片已发出，误导用户重复发送）
						finalize(res, 200, { ok: true, accepted: true, agentId: target.id, mode: "steer", note: "image-prompt" });
					} else {
						target.steer(message);
						finalize(res, 200, { ok: true, agentId: target.id, messageId: message.id, mode: "steer" });
					}
				} else if (target.status === "running") {
					// 运行中 + 排队（或空闲降级前的插队）：持存，任务结束才释放
					const heldEntry = hasImages
						? { id: message.id, text, images, at: Date.now() }
						: { id: message.id, text, at: Date.now() };
					heldQueue.set(target.id, [...heldOf(target.id), heldEntry]);
					persistHeld();
					broadcastQueue(target.id);
					finalize(res, 200, {
						ok: true,
						// 热修 02：图片排队也须 accepted:true（App 图片路径只认该字段）
						...(hasImages ? { accepted: true } : {}),
						agentId: target.id,
						messageId: message.id,
						mode: "queued",
						note: steer ? "steer-degraded-held" : "held-until-idle",
					});
				} else {
					if (steer && target.status === "idle") {
						// 空闲降级：返回 note 供客户端提示
						if (hasImages) {
							await prompt("queue");
							finalize(res, 200, { ok: true, accepted: true, agentId: target.id, mode: "followup", note: "image-prompt" });
						} else {
							target.followup(message);
							finalize(res, 200, { ok: true, agentId: target.id, messageId: message.id, mode: "followup", note: "agent-idle-followup" });
						}
						return;
					}
					if (hasImages) {
						await prompt("queue");
						finalize(res, 200, { ok: true, accepted: true, agentId: target.id, mode: "followup", note: "image-prompt" });
					} else {
						target.followup(message);
						finalize(res, 200, { ok: true, agentId: target.id, messageId: message.id, mode: "followup" });
					}
				}
			} catch (err) {
				ctx.logger.warn(`mobile-remote: send 失败：${err?.message ?? err}`);
				// v3.1.5 S7：HTTP 详情脱敏（原文已进日志）——宿主错误常带工作区绝对路径
				const failure = { error: "send-failed", detail: failureDetail(err) };
				return finalize(res, 500, failure);
			}
			return;
		}

		// v3.0.0(热修 05)：发送回执查询——客户端在网络层错误（reset/超时）后据此判断是否已送达。
		if (rest === "/send-receipt") {
			if (requireGet(method, res)) return;
			const sessionId = url.searchParams.get("sessionId") ?? undefined;
			const requestId = url.searchParams.get("requestId");
			if (!requestId || !/^[A-Za-z0-9-]{8,64}$/.test(requestId)) return error(res, 400, "bad-request", "invalid requestId");
			const rootId = firstAgent(ctx.get("agents"))?.id;
			const key = receiptKeyOf(sessionId, rootId, requestId);
			// v3.0.0(热修 08)：读取路径全量清理——未访问的旧回执同样清除并持久化（TTL 语义一致化）
			if (pruneReceipts()) persistReceipts();
			let entry = sendReceipts.get(key);
			if (entry && receiptExpired(entry.at, Date.now(), RECEIPT_TTL)) {
				// v3.0.0(热修 07)：查询前清理过期回执并持久化
				sendReceipts.delete(key);
				persistReceipts();
				entry = undefined;
			}
			if (!entry) return error(res, 404, "receipt-not-found", "该回执不存在或已过期");
			if (entry.status === "in-progress") return sendJson(res, 200, { ok: true, receipt: { status: "in-progress", result: null } });
			return sendJson(res, 200, { ok: true, receipt: { status: entry.status, result: entry.result ?? null } });
		}

		// v3.0.0 图像链路：读取已入会话的图片（渲染用）——透传内核 session.attachment
		if (rest === "/attachment") {
			if (requireGet(method, res)) return;
			const sessionId = url.searchParams.get("sessionId");
			const attachmentId = url.searchParams.get("attachmentId");
			if (!sessionId || !attachmentId) return error(res, 400, "bad-request", "sessionId/attachmentId required");
			// 非法 id 直接 404：不扫事件、不把客户端字段当 ref。
			if (!attachmentIdValid(attachmentId)) return error(res, 404, "attachment-not-found");
			let resolved = await resolveAttachmentRef(sessionId, attachmentId);
			if (!resolved) return error(res, 404, "attachment-not-found");
			try {
				let value;
				try {
					// 新 DSH schema：{sessionId, attachment:{attachmentId,mediaType,bytes,width,height,name?}}
					value = await apiRpc("session.attachment", { sessionId, attachment: resolved.ref }, 30_000);
				} catch (err) {
					// 缓存可能过期/宿主侧引用已变化：清缓存重扫一次，仍失败才按原错误返回。
					if (!resolved.cached) throw err;
					attachmentRefCache.delete(resolved.key);
					resolved = await resolveAttachmentRef(sessionId, attachmentId);
					if (!resolved) return error(res, 404, "attachment-not-found");
					value = await apiRpc("session.attachment", { sessionId, attachment: resolved.ref }, 30_000);
				}
				const ref = value?.attachment && typeof value.attachment === "object" ? value.attachment : resolved.ref;
				if (typeof value?.data !== "string" || value.data === "") return error(res, 404, "attachment-not-found");
				const buf = Buffer.from(value.data, "base64");
				if (buf.length === 0) return error(res, 404, "attachment-not-found");
				const contentType = ATTACHMENT_MEDIA_TYPES.includes(ref.mediaType) ? ref.mediaType : resolved.ref.mediaType;
				guardRes(res);
				res.writeHead(200, {
					"content-type": contentType,
					"content-length": buf.length,
					"cache-control": "private, max-age=3600",
					// v3.0.0(热修 04)：与 sendJson 同策略——图片取完即断，不留下可被复用的半关连接
					"connection": "close",
					"x-attachment-meta": JSON.stringify({
						width: Number.isFinite(ref.width) ? ref.width : 0,
						height: Number.isFinite(ref.height) ? ref.height : 0,
						bytes: Number.isFinite(ref.bytes) ? ref.bytes : buf.length,
						name: typeof ref.name === "string" ? ref.name : null,
					}),
				});
				res.end(buf);
			} catch (err) {
				// ref 已严格校验；宿主仍报 attachment-invalid 基本是对象已不存在 → 404。
				if (err?.code === "session/attachment-invalid") return error(res, 404, "attachment-not-found");
				return error(res, ...rpcError(err, "attachment-failed"));
			}
			return;
		}

		// v2.7.2：排队消息视图（对齐 PC 端 Queue Dock）——读 agent.inbox 的 next-turn/next-step 队列
		// v3.0.0（方案 A）：视图 = 内核 inbox 行 + 插件持存行（运行中移动端排队的消息在插件侧暂存）
		if (rest === "/queue") {
			if (requireGet(method, res)) return;
			const sessionId = url.searchParams.get("sessionId");
			if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
			const sessions = ctx.get("sessions");
			const agents = ctx.get("agents");
			const agent = agents ? agents.get(sessionId) : undefined;
			if (!agent && !sessions?.get(sessionId)) return error(res, 404, "session-not-found");
			// 会话存在但无 agent（休眠）：仍可看到插件持存行（移动端排队消息不丢）
			sendJson(res, 200, { ok: true, queue: queueRowsOf(sessionId) });
			return;
		}

		// v2.7.2：对排队中消息的操作（对齐 PC 端 session.updateQueue）：edit / remove / steer
		// v3.0.0（方案 A）：插件持存行优先在插件侧处理（删除/编辑永远成功；插队=立即 steer 注入当前运行）
		if (rest === "/messages") {
			if (requirePost(method, res)) return;
			const body = await readJson(req, res);
			if (body === undefined) return;
			const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
			const itemId = typeof body?.itemId === "string" ? body.itemId : "";
			const action = body?.action;
			if (!sessionId || !itemId) return error(res, 400, "bad-request", "sessionId/itemId required");
			if (!action || !["edit", "remove", "steer"].includes(action.kind)) {
				return error(res, 400, "bad-request", "action.kind must be edit | remove | steer");
			}
			if (action.kind === "edit") {
				// review：edit 需非空且至少一个 text block（空 content 会让消息变空且无法再操作）
				if (!Array.isArray(action.content) || action.content.length === 0) {
					return error(res, 400, "bad-request", "edit requires non-empty content");
				}
				if (!action.content.some((b) => b?.type === "text" && typeof b.text === "string")) {
					return error(res, 400, "bad-request", "edit requires at least one text block");
				}
			}
			// ── 插件持存行分支 ──
			const held = [...heldOf(sessionId)];
			const heldIdx = held.findIndex((m) => m.id === itemId);
			if (heldIdx !== -1) {
				const agents = ctx.get("agents");
				const agent = agents?.get(sessionId);
				try {
					if (action.kind === "edit") {
						const newText = action.content.filter((b) => b?.type === "text").map((b) => b.text).join("");
						held[heldIdx] = { ...held[heldIdx], text: newText, at: Date.now() };
					} else if (action.kind === "remove") {
						held.splice(heldIdx, 1);
					} else {
						// steer：立即注入当前运行（下一步边界执行）；agent 刚好空闲则降级 followup。
						// v3.1.5 S5：**没有 live agent 时不得出队**——此前会 splice + 落盘 + 回 200，
						// 但下面两个分支都要求 agent 存在（图片分支虽走内核 queue，语义仍是"插队"），
						// 结果是消息既没注入、也从持存队列里消失（静默丢消息）。改为显式 409 并
						// 保留队列行：客户端可重试，或等 agent 回来由 releaseHeld 自动释放。
						if (!agent) {
							return error(res, 409, "steer-unavailable", "会话当前不在内存中，无法插队（消息仍在排队，稍后会自动释放）");
						}
						const item = held.splice(heldIdx, 1)[0];
						if (item.images?.length) {
							// v3.0.0 图像链路：持存图片条目的插队 → 内核 prompt（运行中 steer/空闲 queue）
							const running = agent.status !== "idle" && typeof agent.steer === "function";
							await promptImage(sessionId, running ? "steer" : "queue", heldContentOf(item));
						} else {
							const message = createUserMessage({ content: [{ type: "text", text: item.text }], source: { kind: "user" } });
							if (agent.status !== "idle" && typeof agent.steer === "function") {
								agent.steer(message);
							} else {
								agent.followup(message);
							}
						}
					}
					heldQueue.set(sessionId, held);
					persistHeld();
					broadcastQueue(sessionId);
					sendJson(res, 200, { ok: true, accepted: true });
				} catch (err) {
					return error(res, 500, "queue-hold-failed", failureDetail(err)); // v3.1.5 S7：详情脱敏
				}
				return;
			}
			try {
				const value = await apiRpc("session.updateQueue", { sessionId, itemId, action });
				sendJson(res, 200, { ok: true, ...(value ?? {}) });
			} catch (err) {
				ctx.logger.warn(`mobile-remote: updateQueue failed: ${err?.message ?? err}`);
				return error(res, ...rpcError(err, "update-queue-failed"));
			}
			return;
		}

		if (rest === "/sessions" && method === "POST") {
			// 新建会话（移动端 v2）
			const body = await readJson(req, res);
			if (body === undefined) return;
			const agents = ctx.get("agents");
			if (!agents) return error(res, 503, "agents-unavailable");
			// 工作目录：对齐 PC 端 session.create 优先级
			// 请求参数 cwd → 当前 workspace 根 → 活跃会话工作目录 → 进程目录
			let cwd;
			try {
				// v3.1.1(issue #5)：cwd 同样归一化——旧版 App 在 WSL 上把工作区路径拼成 `\home\user`，
				// 直接进 agents.create 会在 Linux 上取到不存在的目录（建会话失败或 cwd 变脏）。
				if (typeof body.cwd === "string" && body.cwd !== "") cwd = normalizeServerPath(body.cwd);
				if (!cwd) {
					const registry = ctx.get("workspaceRegistry");
					const workspaces = registry?.list?.();
					if (workspaces && workspaces.length > 0) cwd = workspaces[0].path;
				}
				if (!cwd) {
					for (const agent of agents.list()) {
						if (agent.session?.header?.cwd) { cwd = agent.session.header.cwd; break; }
					}
				}
				if (!cwd) cwd = process.cwd();
			} catch {
				cwd = process.cwd();
			}
			const agentPresets = ctx.get("agentPresets");
			let preset = typeof body.preset === "string" && body.preset !== "" ? body.preset : undefined;
			if (preset === undefined && agentPresets) preset = agentPresets.defaultId;
			if (preset === undefined) return error(res, 400, "invalid-preset", "no preset available");
			// v3.1.0 修复：对齐 PC 端 session.create 契约（dsh-host-apiproxy composeAgent）——
			// 预设组装必须经 setup 挂载（presets.mount 装配工具视图/系统提示等），
			// 否则插件建出的会话缺 skill 工具 → dsh-tool-skill 技能目录永不发布。
			// P1-3：resolve 失败是硬错误（服务存在但解析异常 = 环境异常），直接拒绝创建；
			// 仅当服务整体缺失或 mount 不可用（旧版 DSH）时才保留无 setup 的兼容降级。
			let setup;
			if (agentPresets) {
				let composed;
				try {
					composed = await agentPresets.resolve(preset);
				} catch (err) {
					return error(res, 500, "preset-resolve-failed", err?.message ?? String(err));
				}
				if (typeof composed?.id === "string" && composed.id !== "") preset = composed.id;
				if (typeof agentPresets.mount === "function") {
					setup = async (agentCtx) => { await agentPresets.mount(agentCtx, composed.id); };
				} else {
					ctx.logger.warn("mobile-remote: agentPresets.mount 不可用（旧版 DSH），会话将以无预设组装方式创建");
				}
			}
			// 未指定模型时使用内核部署默认；显式选择必须携带完整模型身份。
			const explicitModel = body.model !== undefined || body.provider !== undefined;
			if (explicitModel && (typeof body.provider !== "string" || !body.provider || typeof body.model !== "string" || !body.model)) {
				return error(res, 400, "bad-request", "provider and model required together");
			}
			if (body.reasoningEffort !== undefined && (typeof body.reasoningEffort !== "string" || !body.reasoningEffort)) {
				return error(res, 400, "bad-request", "invalid reasoningEffort");
			}
			let selected = explicitModel ? { provider: body.provider, model: body.model } : undefined;
			if (!selected) {
				try {
					selected = (await apiRpc("session.models", {}))?.default;
				} catch (err) {
					return error(res, ...rpcError(err, "model-catalog-unavailable"));
				}
			}
			if (!selected?.provider || !selected?.model) return error(res, 400, "no-model-available", "当前部署未配置默认模型，无法创建会话");
			// v3.2.3（issue #50）：建会话前先确认 cwd 有归属工作区。
			// 内核工作区实体（WorkspaceEntity.attachSession）要求会话 header.cwd 与工作区根**完全相等**，
			// 而 App 的目录选择器可以选到任意目录（含新建文件夹）。cwd 不属于任何已注册工作区时，
			// 该会话就成了"孤儿"：本次 attach 静默失败，下次 dsh 启动 bootstrap 再 attach 会抛错
			// → 整个进程 fatal load failure（实测可让 web/SSH/IM 全部入口一起下线，反代侧 502）。
			// 因此：已注册则复用，未注册则注册成新工作区，并把 cwd 归一为工作区规范路径。
			let sessionWorkspace = null;
			const workspaceRegistry = ctx.get("workspaceRegistry");
			if (workspaceRegistry && cwd) {
				let exact = null;
				try {
					exact = (await workspaceRegistry.resolveByPath?.(cwd)) ?? null;
				} catch {
					exact = null; // 路径不可解析（不存在/非目录）→ 交给下面的 create 给出明确错误
				}
				if (!exact && typeof workspaceRegistry.create === "function") {
					try {
						exact = await workspaceRegistry.create(cwd);
					} catch {
						return error(res, 400, "cwd-not-a-directory", `工作目录不可用：${cwd}`);
					}
				}
				if (exact?.path) {
					// realpath 归一后的工作区路径才是 attach 能匹配的 cwd（符号链接/大小写差异会再次失配）
					sessionWorkspace = exact;
					cwd = exact.path;
				} else if (typeof workspaceRegistry.create !== "function") {
					// 旧宿主未暴露 create：保留原「逐级向上找最近已注册工作区」的尽力而为路径
					// （不改写 cwd，attach 仍可能被内核拒绝，但至少不阻断建会话）
					const sepChar = cwd.includes("\\") ? "\\" : "/";
					let p = cwd;
					while (p.includes(sepChar)) {
						p = p.slice(0, p.lastIndexOf(sepChar));
						if (!p || p.length <= 2) break; // 到盘符根为止
						try {
							sessionWorkspace = (await workspaceRegistry.resolveByPath?.(p)) ?? null;
							if (sessionWorkspace) break;
						} catch {
							break;
						}
					}
				}
			}
			const sessionId = randomUUID();
			// v2.7.2 review：danger-full-access 确认校验必须在建会话之前（否则失败留下孤儿会话）
			if (typeof body.permissionPreset === "string" && body.permissionPreset === "danger-full-access" && body.confirmDanger !== true) {
				return error(res, 400, "risk-confirmation-required", "选择完全访问需显式确认风险");
			}
			try {
				const handle = await agents.create({
					sessionId,
					meta: { cwd, agentPreset: preset },
					agentOptions: { provider: selected.provider, model: selected.model },
					...(setup !== undefined ? { setup } : {}),
				});
				try {
					const effort = body.reasoningEffort ?? (explicitModel ? undefined : selected.reasoningEffort);
					await apiRpc("session.selectModel", {
						sessionId, provider: selected.provider, model: selected.model,
						...(effort === undefined ? {} : { reasoningEffort: effort }),
					});
					if (typeof body.permissionPreset === "string") applyPermissionPreset(handle.agent.session, body.permissionPreset);
				} catch (err) {
					try { await handle?.dispose?.(); } catch { /* 保留原始配置错误 */ }
					return error(res, ...rpcError(err, "session-configuration-failed"));
				}
				// 归属工作区：建会话前已解析/注册（见上方 v3.2.3 说明），这里只做 attach。
				// v3.2.3（issue #50）：原实现是 `workspace?.attachSession(sessionId)` 且未 await——
				// 未注册 cwd 走到"向上找祖先工作区"分支时必然抛错，既逃过 try/catch 又留下孤儿会话。
				if (sessionWorkspace) {
					try {
						await sessionWorkspace.attachSession(sessionId);
					} catch (err) {
						ctx.logger.warn?.(`mobile-remote: 会话 ${sessionId} 未能附着到工作区 ${sessionWorkspace.path}：${err?.message ?? err}`);
					}
				}
				sendJson(res, 200, { ok: true, sessionId, agentId: handle.agent.id, preset });
			} catch (err) {
				return error(res, 500, "session-create-failed", failureDetail(err)); // v3.1.5 S7：详情脱敏
			}
			return;
		}

		if (rest === "/sessions") {
			if (requireGet(method, res)) return;
			// issue #109：只有显式 includeEmpty=1 才返回零可见消息会话；非法值按 false。
			const includeEmpty = url.searchParams.get("includeEmpty") === "1";
			const sessions = ctx.get("sessions");
			if (!sessions) return error(res, 503, "sessions-unavailable");
			// v3.1.6(issue #20)：客户端断开即停止**本请求**的扫描（宿主支持取消，此前一处没传）。
			// 只覆盖本请求自己的枚举与标题折叠；消息时间回填不在其列——它是给后续请求复用的
			// 后台工作，发起者离开并不会让它白做。
			const signal = requestAbort(res);
			// 同一个 startedAt 服务两个预算：枚举用枚举预算、标题折叠用标题预算（issue #27）。
			const budgetStartedAt = performance.now();
			// 优先用 sessionQuery 列完整语料（含 PC 端新建但未激活 agent 的休眠会话）；
			// 回退 sessions.list()（仅活动会话）。
			const query = ctx.get("sessionQuery");
			let records = null;
			if (query?.listSessions) {
				const enumeration = await enumerateSessionsShared(query, signal);
				if (!enumeration.ok) {
					// 取消不是失败；服务器预算耗尽则明确失败，不能悄悄退化成活动会话子集。
					if (signal.aborted) return;
					if (enumeration.timedOut) return error(res, 504, "sessions-timeout");
				} else records = enumeration.records;
			}
			let list = [];
			const archived = coreArchivedIds();
			if (records) {
				// v3.1.6（issue #14 复核）：这是**完整语料**观测——记下来供剪枝按会话存在性
				// 清理（而不是按消息时间新旧）。仅在此分支记录：回退分支只有活动会话，
				// 拿它当"全量"会误删休眠会话的排序键。二次确认（corpusMisses）由剪枝定时器维护。
				corpusIds.clear();
				for (const r of records) if (r?.header?.id) corpusIds.add(r.header.id);
				corpusObservedAt = Date.now();
				// 标题折叠只在预算内等待；未完成者用短码先返回，并在后台有界预热。
				const dormant = records.filter((r) => !sessions.get(r.header.id));
				const titleMap = await resolveSessionTitles(
					dormant.map((r) => r?.header?.id).filter((id) => typeof id === "string" && id !== ""),
					signal,
					remainingTitleBudgetMs(budgetStartedAt),
				);
				if (signal.aborted) return;
				for (const r of records) {
					const live = sessions.get(r.header.id);
					// Phase 0(S8)：标题统一收敛——live 用会话标题、归档用快照标题，均兜底短码
					const title = (live ? sessionTitleOf(live) : titleMap.get(r.header.id)) ?? shortSessionId(r.header.id);
					// v3.1.6（issue #14 / ADR 0013）：子代理来源与派生父会话由内核会话头透出。
					// 只认 origin === "subagent" 判子代理；parentSession 仅为将来折叠预留
					// （用户主动 fork 的会话只有 parentSession 而没有 origin，拿它判定会误伤）。
					const header = live?.header ?? r.header;
					list.push({
						id: r.header.id,
						createdAt: r.header.createdAt,
						cwd: r.header.cwd,
						live: r.live,
						title,
						archived: archived.has(r.header.id),
						lastActivity: activityMap.get(r.header.id) ?? null,
						lastMessageAt: messageTimeMap.get(r.header.id) ?? null,
						...(header?.origin === "subagent" ? { origin: "subagent" } : {}),
						...(typeof header?.parentSession === "string" && header.parentSession !== ""
							? { parentSession: header.parentSession }
							: {}),
					});
				}
			} else {
				for (const session of sessions.list()) {
					// review：header 契约保证存在,但异常记录时不因缺字段打崩整个列表
					const h = session?.header;
					list.push({
						id: session?.id ?? "",
						createdAt: h?.createdAt,
						cwd: h?.cwd,
						live: true,
						// Phase 0(S8)：与 records 分支同款兜底短码，标题永不裸 null
						title: sessionTitleOf(session) ?? shortSessionId(session?.id ?? ""),
						archived: archived.has(session?.id),
						lastActivity: activityMap.get(session?.id) ?? null,
						lastMessageAt: messageTimeMap.get(session?.id) ?? null,
						...(h?.origin === "subagent" ? { origin: "subagent" } : {}),
						...(typeof h?.parentSession === "string" && h.parentSession !== ""
							? { parentSession: h.parentSession }
							: {}),
					});
				}
			}
			// issue #124/#133：主会话行需要聚合**递归**子代理的运行状态（根 idle + 子 running
			// 时列表仍显示运行指示）。用**空会话过滤前**的原始行（含空子会话）建 parentById，
			// 一次 `agents.list()` 反向计数到根；不逐会话调用 /subagents 或 listDescendants。
			const subagentParentById = buildSubagentParentById(list);
			const knownSessionIds = new Set(list.map((row) => row.id));
			const subagentRunningCounts = (() => {
				const agentsSvc = ctx.get("agents");
				if (typeof agentsSvc?.list !== "function") return new Map();
				try {
					return computeSubagentRunningCounts(
						agentsSvc.list() ?? [],
						subagentParentById,
						knownSessionIds,
					);
				} catch {
					return new Map(); // 宿主 agents 读失败：退化为 0，不阻塞会话列表
				}
			})();
			for (const row of list) {
				// 契约：始终下发 int（0 表示无运行子代理），客户端据此优先于本地树 fallback。
				row.subagentsRunning = subagentRunningCounts.get(row.id) ?? 0;
			}
			// issue #124/#133（复审 P2）：把同一份**完整语料**映射留给 SSE root 解析，
			// 保证 dormant root / 被空会话过滤的子代理也能正确上溯，而不是退化成活跃子集。
			subagentCorpusParentById = subagentParentById;
			subagentCorpusKnownSessionIds = knownSessionIds;
			// issue #109：默认过滤要在 title/message 回填后做；判空用**事件可见性**，
			// 不用 latestMessageTimeOf/time（可见消息可能没有 time，不能因此误删）。
			if (!includeEmpty) {
				// 1) 活跃会话的 snapshotEvents 是同步权威来源。
				const liveKnownEmpty = new Set();
				for (const row of list) {
					const live = sessions.get(row.id);
					if (!live) continue;
					try {
						const events = eventsOf(live);
						if (isEmptyConversationSessionEvents(events)) {
							if (row.lastMessageAt === null) liveKnownEmpty.add(row.id);
							continue;
						}
						if (row.lastMessageAt === null) {
							const latest = latestMessageTimeOf(events);
							if (latest !== null) {
								touchMessageTime(row.id, latest);
								row.lastMessageAt = latest;
							}
							// 可见但没有 time：保留可见，排序回退 lastActivity/createdAt。
						}
					} catch {
						// 读取失败视为未知，保留可见
					}
				}
				// 2) 休眠/归档：先用 sessionPersistence.list() 的 eventCount/sizeBytes 廉价判定；
				//    只有 metadata 不足以判定（服务缺失/条目缺失）时才退回有界 readSession。
				//    324 个休眠空会话在实机上逐个 readSession 不可行（2.5s 只能读极少）。
				const metadataSnapshots = await loadPersistenceSnapshots(signal);
				if (signal.aborted) return;
				const metadataKnownEmpty = new Set();
				const needReadFallback = [];
				for (const row of list) {
					if (row.lastMessageAt !== null || liveKnownEmpty.has(row.id)) continue;
					const snapshot = metadataSnapshots?.get(row.id);
					if (snapshot) {
						const verdict = metadataEmptyVerdict(snapshot);
						if (verdict === "empty") metadataKnownEmpty.add(row.id);
						else if (verdict === "unknown") needReadFallback.push(row.id);
						continue;
					}
					needReadFallback.push(row.id);
				}
				const resolvedNowEmpty = needReadFallback.length > 0
					? await resolveVisibilityForFilter(needReadFallback, signal)
					: new Set();
				if (signal.aborted) return;
				for (const row of list) {
					if (row.lastMessageAt === null) row.lastMessageAt = messageTimeMap.get(row.id) ?? null;
				}
				list = list.filter((row) => {
					if (liveKnownEmpty.has(row.id)) return false;
					if (metadataKnownEmpty.has(row.id)) return false;
					if (resolvedNowEmpty.has(row.id)) return false;
					return true;
				});
			}
			// v3.1.6（issue #14 / ADR 0013）：按最新消息时间倒序（缺失回退 lastActivity，
			// 再回退 createdAt），等值以 id 为次级键。旧版 App 仍读 lastActivity，语义未变。
			list.sort(compareSessionsForList);
			// 客户端在扫描期间已经走了：不再回填（回填是给后续请求用的后台工作，但此刻
			// 连响应都写不出去，没必要再排）也不再写响应。
			if (signal.aborted) return;
			// 缺少 lastMessageAt 的会话排入异步回填（并发 ≤4，不阻塞本次响应）
			scheduleMessageBackfill(list.filter((row) => row.lastMessageAt === null).map((row) => row.id));
			sendJson(res, 200, { ok: true, sessions: list });
			return;
		}

		if (rest === "/sessions/touch") {
			// 标记会话被打开（移动端记录"最近打开"，与 SSE 事件活跃共同决定排序）
			if (requirePost(method, res)) return;
			const body = await readJson(req, res);
			if (body === undefined) return;
			if (typeof body?.sessionId !== "string" || body.sessionId === "") return error(res, 400, "missing-sessionId");
			// v2.9.0 review(M#8)：touchActivity 已含 10s 去抖落盘，此处不再同步强写（原来每请求一次全量写盘）
			touchActivity(body.sessionId);
			sendJson(res, 200, { ok: true, lastActivity: activityMap.get(body.sessionId) });
			return;
		}

		if (rest === "/sessions/archive" || rest === "/sessions/unarchive") {
			// 归档/恢复会话：直接读写内核 workspaceRegistry 的归档状态（与 PC 端同一份）。
			// 归档后仍在列表返回中（archived: true），由客户端过滤展示。
			if (requirePost(method, res)) return;
			const archive = rest === "/sessions/archive";
			const body = await readJson(req, res);
			if (body === undefined) return;
			if (typeof body?.sessionId !== "string" || body.sessionId === "") return error(res, 400, "missing-sessionId");
			try {
				if (archive) {
					await apiRpc("workspace.archiveSession", { sessionId: body.sessionId });
				} else {
					await unarchiveCore(body.sessionId);
				}
			} catch (err) {
				return error(res, ...rpcError(err, "archive-failed"));
			}
			sendJson(res, 200, { ok: true, archived: archive });
			return;
		}

		if (rest === "/sessions/fork") {
			// 在新对话中分支：映射内核 session.fork（atSeq 锚定已完成轮次的切点）
			if (requirePost(method, res)) return;
			const body = await readJson(req, res);
			if (body === undefined) return;
			if (typeof body?.sessionId !== "string" || body.sessionId === "") return error(res, 400, "missing-sessionId");
			try {
				const child = await apiRpc("session.fork", {
					sessionId: body.sessionId,
					...(typeof body.atSeq === "number" && Number.isFinite(body.atSeq) ? { atSeq: body.atSeq } : {}),
				});
				sendJson(res, 200, { ok: true, sessionId: child.sessionId });
			} catch (err) {
				return error(res, ...rpcError(err, "fork-failed"));
			}
			return;
		}

		if (rest === "/feedback") {
			// 消息反馈（👍/👎）：直接调用内核 messageFeedback 服务（与 PC 端同一份数据）
			if (method === "GET" || method === "HEAD") {
				const sessionId = url.searchParams.get("sessionId");
				if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
				const service = ctx.get("messageFeedback");
				if (!service?.list) return error(res, 503, "feedback-unavailable");
				try {
					const result = await service.list({ sessionId });
					if (!result?.ok) return error(res, 404, "session-not-found", result?.error?.message);
					sendJson(res, 200, { ok: true, items: result.value.items });
				} catch (err) {
					return error(res, 500, "feedback-failed", err?.message ?? "feedback failed");
				}
				return;
			}
			if (method === "POST") {
				const body = await readJson(req, res);
				if (body === undefined) return;
				if (typeof body?.sessionId !== "string" || body.sessionId === "") return error(res, 400, "missing-sessionId");
				if (typeof body?.messageId !== "string" || body.messageId === "") return error(res, 400, "missing-messageId");
				if (body?.rating !== "positive" && body?.rating !== "negative" && body?.rating !== "none") {
					return error(res, 400, "invalid-rating");
				}
				const service = ctx.get("messageFeedback");
				if (!service?.put) return error(res, 503, "feedback-unavailable");
				try {
					// v2.7.2 review(M1)：内核 put 要求 ifVersion 与现有版本精确匹配（undefined 恒 version-conflict，
					// 此前 👍/👎 100% 失败）——客户端不传时先 list 读取该消息当前版本再写
					let ifVersion = typeof body.ifVersion === "string" ? body.ifVersion : undefined;
					if (ifVersion === undefined && typeof service.list === "function") {
						try {
							const listed = await service.list({ sessionId: body.sessionId });
							if (listed?.ok) {
								const existing = (listed.value?.items ?? []).find((i) => i.messageId === body.messageId);
								ifVersion = existing?.version ?? null;
							}
						} catch {
							ifVersion = null; // list 失败按新建处理
						}
					}
					// v2.8.0：rating=none = 取消反馈（toggle），删除该消息的反馈记录（与 PC 端取消一致）
					if (body.rating === "none") {
						if (typeof service.delete !== "function") return error(res, 503, "feedback-unavailable");
						const del = await service.delete({
							sessionId: body.sessionId,
							messageId: body.messageId,
							ifVersion,
						});
						if (!del?.ok) {
							const code = del?.error?.code;
							// v2.8.0 review：session-not-found 与 GET/put 分支一致映射 404
							const status = code === "version-conflict" ? 409 : code === "session-not-found" ? 404 : 400;
							return error(res, status, code ?? "feedback-failed", del?.error?.message ?? "feedback remove failed");
						}
						// v2.8.0 review：absent=true 表示本就不存在（toggle 幂等），removed 精确反映是否真正删除
						sendJson(res, 200, { ok: true, removed: del?.value?.absent !== true });
						return;
					}
					const result = await service.put({
						sessionId: body.sessionId,
						messageId: body.messageId,
						rating: body.rating,
						ifVersion,
					});
					if (!result?.ok) {
						const code = result?.error?.code;
						return error(res, code === "target-not-found" ? 404 : 409, code ?? "feedback-failed", result?.error?.message ?? "feedback failed");
					}
					sendJson(res, 200, { ok: true, item: result.value });
				} catch (err) {
					return error(res, 500, "feedback-failed", err?.message ?? "feedback failed");
				}
				return;
			}
			return error(res, 405, "method-not-allowed");
		}

		if (rest === "/sessions/stop") {
			// 停止（取消）会话当前运行：对齐 PC 端"停止"按钮，映射 session.cancel
			if (requirePost(method, res)) return;
			const body = await readJson(req, res);
			if (body === undefined) return;
			if (typeof body?.sessionId !== "string" || body.sessionId === "") return error(res, 400, "missing-sessionId");
			try {
				await apiRpc("session.cancel", { sessionId: body.sessionId });
			} catch (err) {
				return error(res, ...rpcError(err, "cancel-failed"));
			}
			sendJson(res, 200, { ok: true, accepted: true });
			return;
		}

		if (rest === "/event-detail") {
			if (requireGet(method, res)) return;
			const sessionId = url.searchParams.get("sessionId");
			const seq = url.searchParams.get("seq");
			const seqNumber = Number(seq);
			if (!sessionId || seq === null || seq.trim() === "") return error(res, 400, "bad-request", "missing sessionId or seq");
			if (!Number.isSafeInteger(seqNumber) || seqNumber < 0 || Object.is(seqNumber, -0)) return error(res, 400, "bad-request", "seq must be a non-negative integer");
			const sessions = ctx.get("sessions");
			if (!sessions) return error(res, 503, "sessions-unavailable");
			let session = sessions.get(sessionId);
			const query = ctx.get("sessionQuery");
			let event = null;
			let degraded = false;
			// 新版 session-query 提供按 seq 的有界读取；优先使用，避免为一个详情把整份日志载入内存。
			if (query?.readEvent) {
				try {
					const read = await query.readEvent({ sessionId, seq: seqNumber });
					const candidate = read?.target ?? read?.event ?? read?.value ?? read;
					const candidateSession = read?.session ?? read?.header;
					const candidateSessionId = candidate?.sessionId ?? read?.sessionId ?? candidateSession?.id ?? candidateSession?.sessionId;
					const candidateIdentityMatches = candidate?.sessionId === undefined || candidate.sessionId === sessionId;
					const sourceIdentityMatches = candidateSession === undefined || candidateSessionId === sessionId;
					if (candidate?.type) {
						if (Number(candidate.seq) === seqNumber && candidateIdentityMatches && sourceIdentityMatches && isTimelineRecord(candidate) && isDetailVisibleType(candidate.type)) event = candidate;
						else return error(res, 404, "event-not-found");
					}
				} catch (err) {
					// 仅当活动快照确实含有目标 Visible event 时允许回退；其它异常必须保留为读取失败。
					ctx.logger.warn(`mobile-remote: event-detail readEvent failed (${sessionId}/${seqNumber}): ${err?.message ?? err}`);
					const classified = classifyEventDetailReadError(err);
					const snapshotEvent = session ? eventBySeq(session, seqNumber) : null;
					if (snapshotEvent) {
						event = snapshotEvent;
					} else if (!session && classified.seeded && typeof query.readSurface === "function") {
						try {
							const surface = await query.readSurface(sessionId);
							session = { events: surface?.events ?? [] };
							degraded = true;
						} catch (surfaceErr) {
							ctx.logger.warn(`mobile-remote: event-detail readSurface failed (${sessionId}/${seqNumber}): ${surfaceErr?.message ?? surfaceErr}`);
							return error(res, 500, "event-read-failed", "事件详情读取失败");
						}
					} else {
						return error(res, classified.status ?? 500, classified.code ?? "event-read-failed", classified.detail ?? "事件详情读取失败");
					}
				}
			}
			if (!session && !event && query?.readSession) {
				try {
					const snapshot = await query.readSession(sessionId);
					session = { events: snapshot?.events ?? [] };
				} catch (err) {
					ctx.logger.warn(`mobile-remote: event-detail readSession failed (${sessionId}/${seqNumber}): ${err?.message ?? err}`);
					const classified = classifyEventDetailReadError(err);
					if (classified.seeded && typeof query.readSurface === "function") {
						try {
							const surface = await query.readSurface(sessionId);
							session = { events: surface?.events ?? [] };
							degraded = true;
						} catch (surfaceErr) {
							ctx.logger.warn(`mobile-remote: event-detail readSurface failed (${sessionId}/${seqNumber}): ${surfaceErr?.message ?? surfaceErr}`);
							return error(res, 500, "event-read-failed", "事件详情读取失败");
						}
					} else {
						return error(res, classified.status ?? 500, classified.code ?? "event-read-failed", classified.detail ?? "事件详情读取失败");
					}
				}
			}
			if (!session && !event) return error(res, 404, "session-not-found");
			event ??= eventBySeq(session, seqNumber);
			// fail-closed：黑名单之外还要在 DETAIL_VISIBLE_TYPES 之内，否则不返回原始 data
			// （含未知/未命名类型——它们只有 type/seq 摘要，App 不消费其 payload）。
			if (event && (!isTimelineRecord(event) || !isDetailVisibleType(event.type))) event = null;
			if (!event) return error(res, 404, "event-not-found");
			// 详情端点只返回单个可见事件，避免把其它历史/敏感事件意外暴露给调用方；
			// 保留所有未来的顶层 lineage 元数据，但限制单次响应，避免 raw JSON 拖垮移动端。
			// detailEventFor：原始事件 + assistant/message 的规范化正文（issue #1 需求变更）。
			const detailEvent = detailEventFor(event);
			if (Buffer.byteLength(JSON.stringify(detailEvent), "utf8") > EVENT_DETAIL_MAX_BYTES) {
				return error(res, 413, "event-detail-too-large", "event detail exceeds 8 MiB");
			}
			sendJson(res, 200, {
				ok: true,
				sessionId,
				event: detailEvent,
				...(degraded ? { degraded: true, detailMode: "current-surface" } : {}),
			});
			return;
		}

		if (rest === "/history") {
			if (requireGet(method, res)) return;
			const sessionId = url.searchParams.get("sessionId");
			if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
			const sessions = ctx.get("sessions");
			if (!sessions) return error(res, 503, "sessions-unavailable");
			let session = sessions.get(sessionId);
			let degraded = false;
			// 休眠会话（持久化但未激活）：用 sessionQuery.readSession 读完整日志，不激活。
			// 读取错误按 loadDormantSession 分类：不存在才 404；损坏/读取失败返回
			// 明确 500；已知核心缺陷（seeded 前缀校验）降级 readSurface 打开并标记。
			if (!session) {
				const query = ctx.get("sessionQuery");
				if (query?.readSession) {
					const loaded = await loadDormantSession(query, sessionId);
					if (loaded.notFound) return error(res, 404, "session-not-found");
					if (loaded.corrupt) {
						ctx.logger.warn?.(`mobile-remote: 休眠会话损坏（${sessionId}）：${failureDetail(loaded.error)}`);
						return error(res, 500, "session-corrupt", "存储的会话存在但回放校验失败");
					}
					if (loaded.failed) {
						ctx.logger.warn?.(`mobile-remote: 休眠会话读取失败（${sessionId}）：${failureDetail(loaded.error)}（${loaded.error?.code ?? "unknown"}）`);
						return error(res, 500, "session-read-failed", "会话存在但历史读取失败");
					}
					if (loaded.ok) {
						// issue #53：保留会话头（工作目录）——交付文件 display 派生与
						// turn-file 的相对路径解析都需要它；事件本身仍走同一过滤。
						session = { events: loaded.snapshot.events, header: loaded.snapshot.session ?? loaded.snapshot.header };
						degraded = loaded.degraded === true;
					}
				}
			}
			if (!session) return error(res, 404, "session-not-found");
			const afterParam = url.searchParams.get("after");
			const beforeParam = url.searchParams.get("before");
			const parseCursor = (raw, label) => {
				if (raw === null) return null;
				const value = Number(raw);
				if (raw.trim() === "" || !Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) {
					throw Object.assign(new Error(`${label} must be a non-negative integer`), { status: 400, code: "bad-request" });
				}
				return value;
			};
			let after;
			let before;
			try {
				after = parseCursor(afterParam, "after");
				before = parseCursor(beforeParam, "before");
			} catch (e) {
				return error(res, e.status ?? 400, e.code ?? "bad-request", e.message);
			}
			const limitRaw = url.searchParams.get("limit");
			const limitValue = limitRaw === null ? 500 : Number(limitRaw);
			if (!Number.isSafeInteger(limitValue) || limitValue < 1) return error(res, 400, "bad-request", "limit must be a positive integer");
			const limit = Math.min(limitValue, 1000);
			// 表面事件过滤统一走 isTimelineRecord（黑名单）：token 级 assistant/chunk、
			// request/header|context、compaction/重建元数据等内部记录不下发；其余未知可见
			// 事件必须保留，不能因为 App 尚未认识就静默丢弃（timeline 契约要求，
			// todo/write、turn/start|end 等同样照常随历史下发）。
			// 降级（degraded）会话的分页语义：session.events 为 current surface 投影，
			// seq 不连续（非完整日志），before/after 分页只在 surface 范围内有效——
			// 上翻到被 surface 替换的 log-only 历史区域时可能返回空页，属预期；
			// 客户端应结合 historyMode="current-surface" 提示"部分历史不可上翻"。
			const rawEvents = eventsOf(session);
			const surface = rawEvents.filter(isTimelineRecord);
			// issue #53（§6.20）：轮末信号 `turnTails` 由**一次遍历原始事件**得出（会话日志
			// 仍含被过滤的 `workspace/changes`），不额外调用宿主服务；只含有产出物的轮次。
			const turnTails = turnTailsOf(eventsOf(session));
			const cwd = sessionCwdOf(session);
			// issue #60 R14：结果事件通常无工具名，用 callId→name 关联后再解析终止状态。
			const toolNames = toolNamesOf(eventsOf(session));
			let events;
			let hasMore = false;
			if (afterParam !== null) {
				// 增量补漏：seq > after（SSE 重连后使用）
				const candidates = surface.filter((event) => event.seq > after);
				hasMore = candidates.length > limit;
				events = candidates.slice(0, limit);
			} else if (beforeParam !== null) {
				// 上翻分页：seq < before 的最近 limit 条（对话内往上翻加载更早）
				// v2.9.0 review(LOW #18)：before=0 语义为"更早的 0 条"（空），
				// 不能再用 || 兜底成 MAX_SAFE_INTEGER（会把分页上翻误判为初始加载）
				const candidates = surface.filter((event) => event.seq < before);
				hasMore = candidates.length > limit;
				events = candidates.slice(-limit);
			} else {
				// 初始加载：取最近 limit 条（尾部），避免从 seq 0 只拿到对话开头
				hasMore = surface.length > limit;
				events = surface.slice(-limit);
			}
			// issue #68（M3 Batch 2-C）：PTC 子调用投影与 SSE 共用同一 summarizeEvent
			// 分支；50 预算按**本响应**新建（契约 §1.6/D8），turn/step 从原始事件
			// （不是过滤后的 surface，否则拿不到 step/start）派生，派生不到就省略。
			const ptcBudget = createPtcBudget();
			const summarizeForMobile = (event) => summarizeEvent(event, {
				cwd,
				resolvedToolName: event?.type === "tool/result" ? toolNames.get(toolResultCallIdOf(event)) : undefined,
				...(isPtcDispatchEvent(event) ? { ...ptcLocationOf(rawEvents, event.seq), ptcBudget } : {}),
			});
			sendJson(res, 200, {
				ok: true,
				sessionId,
				// 已知核心缺陷降级（seeded 会话前缀校验失败 → readSurface）：会话可打开，
				// 但时间线可能只含 current surface、缺 log-only 历史，客户端应据此展示
				...(degraded ? { degraded: true, historyMode: "current-surface" } : {}),
				after: events.length ? events[events.length - 1].seq : 0,
				hasMore,
				turnTails,
				events: events.map(summarizeForMobile),
			});
			return;
		}

		// issue #25 二期：宿主轮次大纲（`turnOutline` 投影）透出为移动端只读契约。
		// 只读、不改既有路由语义；折叠语义**只有一个来源**（宿主的投影单元），插件不自己折日志。
		if (rest === "/turn-outline") {
			if (requireGet(method, res)) return;
			const sessionId = url.searchParams.get("sessionId");
			if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
			// 请求级取消 = 有界截止 ∪ **客户端断开**（第二轮评审 P2）：
			// 正常 GET 完成时 res 'close' 也会触发，所以只有"还没 end 就 close"才算断开；
			// 不使用 req 'close'（正常请求完成时它也会发）。断开后**一律不再写响应**
			// （第三轮评审 P2：此前三种断开场景仍各写一次 writeHead/end）。
			const requestAbort = new AbortController();
			const onClientGone = () => {
				if (!requestAbort.signal.aborted) {
					requestAbort.abort(Object.assign(new Error("client disconnected"), { name: "AbortError" }));
				}
			};
			const onResClose = () => {
				if (res.writableEnded !== true) onClientGone();
			};
			res.on?.("close", onResClose);
			req.on?.("aborted", onClientGone);
			/** 客户端是否已经走了（断开信号、旧 req.aborted、响应已销毁三者任一）。 */
			const clientGone = () =>
				requestAbort.signal.aborted === true || req.aborted === true || res.destroyed === true;
			/** 只向**仍然活着**的连接写响应；真正的工作不受影响。 */
			const respondJson = (body) => {
				if (clientGone()) return;
				sendJson(res, 200, body);
			};
			const respondError = (status, code, detail) => {
				if (clientGone()) return;
				error(res, status, code, detail);
			};
			const query = ctx.get("sessionQuery");
			if (!query || typeof query.observeSession !== "function") {
				// 旧宿主没有投影感知观察面：显式说"能力缺失"，不能伪装成"这个会话没有轮次"。
				return respondJson({ ok: true, sessionId, state: "capability-missing", turns: [] });
			}
			const envelope = { ok: true, sessionId, state: "capability-missing", turns: [] };
			let failure = null;
			try {
				const timeoutMs = config.turnOutlineTimeoutMs ?? TURN_OUTLINE_TIMEOUT_MS;
				const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), requestAbort.signal]);
				const disposeQuietly = (lease) => {
					try {
						lease?.[Symbol.dispose]?.();
					} catch {
						/* 释放失败不影响已读到的快照 */
					}
				};
				// 响应与真正工作分离：截止/断开时立即回降级结果，但**不取消**底层观察——
				// 它继续占住执行槽直到真正 settle，迟到 lease 由 onLate 释放，绝不回写成功。
				const outcome = await raceWithDeadline(
					turnOutlineQueue.run(
						() => query.observeSession(sessionId, { projectionMode: "all", signal }),
						{ signal },
					),
					{ deadlineMs: timeoutMs, signal, onLate: disposeQuietly },
				);
				if (outcome.status === "timedOut") {
					// 超时是明确的**结果**而不是静默：App 用已加载轮次降级并说明原因。
					// 但若断开的是客户端，`respondJson` 会跳过写入（不向已销毁的响应写）。
					return respondJson({ ok: true, sessionId, state: "read-failed", code: "turn-outline-timeout", degraded: true, turns: [] });
				}
				if (outcome.status === "failed") {
					failure = outcome.error;
				} else {
					const lease = outcome.value;
					try {
						const mapped = turnOutlineStateOf(lease?.projections);
						Object.assign(envelope, mapped);
					} finally {
						disposeQuietly(lease);
					}
				}
			} catch (err) {
				failure = err;
			}
			if (failure !== null) {
				ctx.logger.warn?.(`mobile-remote: turn-outline 读取失败（${sessionId}）：${redactPathText(failure?.message ?? failure)}`);
				if (failure?.code === "TURN_OUTLINE_BUSY") {
					// 队列已满：立刻给出明确降级，不把请求无限追加在队列里。
					return respondJson({ ok: true, sessionId, state: "read-failed", code: "turn-outline-busy", degraded: true, turns: [] });
				}
				const classified = classifyTurnOutlineReadError(failure);
				if (classified.timeout === true) {
					// 超时是明确的**结果**而不是静默：App 用已加载轮次降级并说明原因。
					return respondJson({ ok: true, sessionId, state: "read-failed", code: "turn-outline-timeout", degraded: true, turns: [] });
				}
				if (classified.seeded) {
					// seeded 前缀校验缺陷（宿主 0.1.5-rc.x 已知核心缺陷）：观察面无法回放完整日志，
					// 与 /history 同款降级——App 退回一期"只用已加载轮次"。真实宿主会把它包进
					// SESSION_QUERY_CORRUPT_SESSION，所以这里用专用分类器（先判 cause 链里的 seeded）。
					return respondJson({ ok: true, sessionId, state: "read-failed", code: "turn-outline-unavailable", degraded: true, turns: [] });
				}
				return respondError(classified.status ?? 500, classified.code ?? "turn-outline-read-failed", classified.detail ?? "轮次大纲读取失败");
			}
			respondJson(envelope);
			return;
		}

		if (rest === "/events") {
			// review：HEAD 会悬挂 SSE 连接（Node 对 HEAD 丢弃 body 但连接保持打开）——
			// 必须严格 GET-only，不能走 requireGet（其放行 HEAD）
			if (method !== "GET") return error(res, 405, "method-not-allowed");
			connect(res, req);
			return;
		}

		// ── 移动端 v2：目录 / 配置 / 新建会话 / 通知 / 动作 ──
		if (rest === "/catalog") {
			if (requireGet(method, res)) return;
			// 目录缓存（15 秒）：避免每次打开页面都重新探测模型/预设
			const now = Date.now();
			if (url.searchParams.get("refresh") !== "1" && catalogCache && now - catalogCache.at < 15000) {
				sendJson(res, 200, catalogCache.body);
				return;
			}
			const agents = ctx.get("agents");
			const sessions = ctx.get("sessions");
			const first = firstAgent(agents);
			const models = [];
			// 旧字段仍下发供旧客户端读取；新界面严禁据此显示当前模型的可选强度。
			const reasoningEfforts = new Set();
			let deploymentDefault;
			const pushModels = async (provider, list) => {
				for (const model of list ?? []) {
					models.push({
						provider,
						id: model.id,
						name: model.name ?? model.id,
						...(model.description === void 0 ? {} : { description: model.description }),
						...(model.contextWindow === void 0 ? {} : { contextWindow: model.contextWindow }),
						...(model.reasoning === undefined ? {} : { reasoning: {
							efforts: (model.reasoning.efforts ?? []).map(({ id, name, description }) => ({ id, name, ...(description === undefined ? {} : { description }) })),
							...(model.reasoning.defaultEffort === undefined ? {} : { defaultEffort: model.reasoning.defaultEffort }),
						} }),
						// v3.0.0 图像链路：模型图片能力标注（inputModalities 含 "image"）
						...(llmRef ? { imageSupported: await imageSupportedOf(provider, model.id) } : {}),
					});
					for (const effort of model.reasoning?.efforts ?? []) reasoningEfforts.add(effort.id);
				}
			};
			const llmRef = ctx.get("llm");
			// v3.0.0 图像链路：模型图片能力（llm.resolveModelInfo → inputModalities），会话级缓存
			const imageSupportedCache = new Map();
			const imageSupportedOf = async (provider, modelId) => {
				const key = `${provider}/${modelId}`;
				if (imageSupportedCache.has(key)) return imageSupportedCache.get(key);
				let ok = false;
				try {
					const info = await llmRef.resolveModelInfo(provider, modelId);
					ok = Array.isArray(info?.inputModalities) && info.inputModalities.includes("image");
				} catch {
					ok = false;
				}
				imageSupportedCache.set(key, ok);
				return ok;
			};
			// v3.0.0 图像链路：限额从内核 session.history projections 取（与 PC 端同一组数字），取不到用内核默认。
			// v3.0.0(热修 02)：maxMessageImageBytes 兜底修正为 200MB——内核默认
			// DEFAULT_MAX_MESSAGE_IMAGE_BYTES = 200*1024*1024，此前误写 20MB，projection 缺失时
			// App 端总大小会被错误限制在 20MB（单张限额两者一致，均为 20MB）。
			const imageLimitsDefaults = {
				maxImageBytes: 20 * 1024 * 1024,
				maxImagesPerMessage: 20,
				maxMessageImageBytes: 200 * 1024 * 1024,
				maxImagePixels: 64e6,
				maxImageDimension: 8192,
				mediaTypes: ["image/png", "image/jpeg", "image/webp", "image/gif"],
			};
			let imageLimitsCache = { at: 0, value: null };
			const imageLimitsOf = async (sessionId) => {
				if (imageLimitsCache.value && Date.now() - imageLimitsCache.at < 5 * 60 * 1000) return imageLimitsCache.value;
				try {
					const value = await apiRpc("session.control", {}, 15000);
					const limits = projectionOf(value, sessionId)?.imageLimits ?? null;
					if (limits && typeof limits === "object") {
						imageLimitsCache = { at: Date.now(), value: { ...imageLimitsDefaults, ...limits } };
						return imageLimitsCache.value;
					}
				} catch {
					// 拿不到：兜底默认
				}
				return imageLimitsDefaults;
			};
			let providers = [];
			// 模型目录失败**不再彻底无声**：0.2.3-alpha.4 下旧端点缺失会被下面的
			// catch 吞掉，客户端只看到 200 + 空列表（"暂无模型"），用户误判"没配模型"。
			// 这里给**纯增量**字段 modelsUnavailable{code, endpoint}（旧 App 忽略），并留一条脱敏 warn。
			let modelsUnavailable;
			const noteModelsFailure = (err) => {
				const endpoint = rpcEndpointState.get("session.models")?.endpoint;
				modelsUnavailable = {
					code: typeof err?.code === "string" ? err.code : "model-catalog-failed",
					endpoint: typeof endpoint === "string" ? endpoint : "untried",
				};
				ctx.logger.warn?.(`mobile-remote: 模型目录不可用（${modelsUnavailable.code}，端点 ${modelsUnavailable.endpoint}）——手机端会显示"暂无模型"；看 /m/api/diagnostics 的 hostCapabilities["models.catalog"] 与 hostGeneration.modelsEndpoint 归因`);
			};
			try {
				const llm = ctx.get("llm");
				if (first) {
					try {
						const directory = await apiRpc("session.models", {});
						deploymentDefault = directory?.default;
						for (const group of directory?.groups ?? []) await pushModels(group.id, group.models);
					} catch (err) {
						noteModelsFailure(err);
						throw err;
					}
				} else if (llm) {
					// 无运行中 agent 时目录仍可提供部署默认及每模型能力。
					try {
						const directory = await apiRpc("session.models", {});
						deploymentDefault = directory?.default;
						for (const group of directory?.groups ?? []) await pushModels(group.id, group.models);
					} catch (err) {
						noteModelsFailure(err);
						for (const p of await llm.listProviders()) {
							await pushModels(p.id, await llm.listModels(p.id));
						}
					}
				}
				if (llm) {
					// 提供商元信息（显示名 + dormant 状态），供移动端分组显示
					let registered = [];
					let configurable = [];
					try {
						registered = await llm.listProviders();
						configurable = await llm.listConfigurableProviders();
					} catch {
						// 服务不可用：元信息留空（模型仍可显示）
					}
					const dormantIds = new Set(
						configurable.filter((c) => !registered.some((r) => r.id === c.provider)).map((c) => c.provider)
					);
					providers = [
						...registered.map((p) => ({ id: p.id, name: p.name, dormant: false })),
						...configurable
							.filter((c) => dormantIds.has(c.provider))
							.map((c) => ({ id: c.provider, name: c.displayName, dormant: true })),
					];
				}
			} catch {
				// 目录不可用时返回空列表，客户端显示"暂无模型"
			}
			const permissionPresets = ctx.get("permissionPresets");
			// v3.1.6(issue #19)：presets 是宿主 TS-private 成员；缺失时退化为"只列内置 read-only"，
			// 而不是抛 TypeError 让整个目录端点失败（该端点还承载模型目录，不应互相拖累）。
			const presetSpecs = permissionPresets?.presets;
			const presetEntries = presetSpecs && typeof presetSpecs === "object"
				? Object.entries(presetSpecs).map(([id, spec]) => ({ id, name: spec?.name ?? id, description: spec?.description }))
				: [];
			const permissionList = [
				{ id: "read-only", name: "Read Only", description: "只读 · 拒绝一切写入操作" },
				...presetEntries.filter((entry) => entry.id !== "read-only"),
			];
			const agentPresets = [];
			try {
				const presets = ctx.get("agentPresets");
				if (presets) {
					for (const preset of await presets.list()) {
						agentPresets.push({ id: preset.id, name: preset.name ?? preset.id, description: preset.description ?? "" });
					}
				}
			} catch {
				// 预设目录不可用时返回空列表
			}
			const defaults = {
				provider: deploymentDefault?.provider,
				model: deploymentDefault?.model,
				reasoningEffort: deploymentDefault?.reasoningEffort,
				permissionPreset: permissionPresets?.defaultSettings?.()?.defaultPreset,
				agentPreset: ctx.get("agentPresets")?.defaultId,
			};
			// v3.0.0 图像链路：图片限额下发（App 端发送前同 PC 端限制提示）
			const imageLimits = first ? await imageLimitsOf(first.id) : imageLimitsDefaults;
			catalogCache = { at: now, body: {
				ok: true,
				models,
				providers,
				reasoningEfforts: [...reasoningEfforts],
				permissionPresets: permissionList,
				agentPresets,
				defaults,
				imageLimits,
				rechargeUrl: config.rechargeUrl,
				// 仅在模型目录失败时出现（纯增量；旧 App 忽略）。
				...(modelsUnavailable === undefined ? {} : { modelsUnavailable }),
			} };
			sendJson(res, 200, catalogCache.body);
			return;
		}

		// ── v2.6：模型提供商（与 PC 端 设置→模型 同一配置通道） ──
		if (rest === "/llm-providers") {
			const llm = ctx.get("llm");
			if (!llm) return error(res, 503, "llm-unavailable");
			const settings = ctx.get("settings");
			const credentials = ctx.get("credentials");
			if (method === "GET" || method === "HEAD") {
				let registered = [];
				let configurable = [];
				try {
					registered = await llm.listProviders();
					configurable = await llm.listConfigurableProviders();
				} catch {
					// 服务不可用：空列表
				}
				const rows = [];
				const seen = new Set();
				for (const p of registered) {
					rows.push({ id: p.id, name: p.name, dormant: false, settingsNs: null, settingsPath: [], baseURL: null, apiKeyRef: null, keyConfigured: false, keyWritable: false, catalogModels: null });
					seen.add(p.id);
				}
				for (const c of configurable) {
					const row = rows.find((r) => r.id === c.provider);
					const entry = row ?? { id: c.provider, name: c.displayName, dormant: true, settingsNs: c.settingsNs, settingsPath: c.settingsPath ?? [], baseURL: null, apiKeyRef: null, keyConfigured: false, keyWritable: false, catalogModels: null };
					entry.settingsNs = c.settingsNs;
					entry.settingsPath = c.settingsPath ?? [];
					if (settings && entry.settingsNs) {
						try {
							// v3.1.6(issue #19)：0.2.0 移除了 settings.get(ns)，改由 describe() 提供；
							// 跨代读取由 readSettingsSection 收敛（取不到即视为"无此配置"）。
							const section = readSettingsSection(settings, entry.settingsNs);
							let prof = section;
							for (const k of entry.settingsPath) prof = prof?.[k];
							if (prof && typeof prof === "object") {
								entry.baseURL = typeof prof.baseURL === "string" ? prof.baseURL : null;
								entry.apiKeyRef = typeof prof.apiKeyEnv === "string" && prof.apiKeyEnv !== "" ? prof.apiKeyEnv : null;
								entry.catalogModels = Array.isArray(prof.models)
									? prof.models.map((m) => ({ id: m.id, name: m.name ?? m.id }))
									: null;
							}
						} catch {
							// 命名空间未注册/不可读：保持空配置
						}
					}
					if (credentials && entry.apiKeyRef) {
						try {
							const info = await credentials.describe(credentialRef(entry.apiKeyRef));
							entry.keyConfigured = info?.configured ?? false;
							entry.keyWritable = info?.writable ?? false;
						} catch {
							// 凭据服务不可用：标记未配置
						}
					}
					if (row) Object.assign(row, entry);
					else rows.push(entry);
				}
				sendJson(res, 200, { ok: true, providers: rows });
				return;
			}
			if (method === "POST") {
				const body = await readJson(req, res);
				if (body === undefined) return;
				const provider = typeof body.provider === "string" ? body.provider : "";
				const ns = typeof body.settingsNs === "string" ? body.settingsNs : "";
				const baseURL = typeof body.baseURL === "string" ? body.baseURL.trim() : "";
				const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
				// 安全：只允许写入配置目录中声明的命名空间（防止任意 settings 写入）
				let configurable = [];
				try {
					configurable = await llm.listConfigurableProviders();
				} catch {
					// 目录不可用
				}
				const dir = configurable.find((c) => c.provider === provider && c.settingsNs === ns);
				if (!dir) return error(res, 400, "unknown-provider", "提供商不在可配置目录中");
				if (!settings) return error(res, 503, "settings-unavailable");
				if (baseURL === "") return error(res, 400, "baseURL-required");
				const path = dir.settingsPath ?? [];
				// 密钥引用：profile 已记录则沿用（与 PC 端一致），否则按 deriveKeyRef 派生
				let ref = null;
				let existingProfile = null;
				try {
					// v3.1.6(issue #19)：跨代读取（0.1.x 走 get，0.2.x 走 describe）。
					const section = readSettingsSection(settings, ns);
					let prof = section;
					for (const k of path) prof = prof?.[k];
					if (prof && typeof prof === "object") {
						existingProfile = prof;
						if (typeof prof.apiKeyEnv === "string" && prof.apiKeyEnv !== "") ref = prof.apiKeyEnv;
					}
				} catch {}
				// 模型归一化：接受 [{id, name?}] 或字符串数组
				const normalizeModels = (list) =>
					list
						.map((m) =>
							typeof m === "string"
								? { id: m }
								: { id: String(m?.id ?? ""), ...(typeof m?.name === "string" && m.name !== "" ? { name: m.name } : {}) }
						)
						.filter((m) => m.id !== "");
				const models = Array.isArray(body.models) && body.models.length > 0 ? normalizeModels(body.models) : null;
				let ops;
				// v2.9.0 review(M#12)：settings.mutate/credentials.set 在 HTTP 回调直调（无 fiber），
				// 失败不能裸抛（会沿 handleApi 外层 catch 落 500 internal）——显式捕获映射 4xx+ 日志
				try {
				if (path.length === 0) {
					// deepseek 风格（整节即 profile）：字段级补丁，保留其他配置
					ops = [{ op: "set", path: ["baseURL"], value: baseURL }];
					if (models) ops.push({ op: "set", path: ["models"], value: models });
					if (apiKey !== "" || body.removeKey === true) {
						if (!credentials) return error(res, 503, "credentials-unavailable");
						ref = ref ?? deriveKeyRef(provider);
						ops.push({ op: "set", path: ["apiKeyEnv"], value: ref });
						if (apiKey !== "") await credentials.set(credentialRef(ref), apiKey);
						else await credentials.unset(credentialRef(ref)).catch(() => {});
					}
				} else {
					// pi-ai 风格（providers.<route>）：整体 profile（与 PC 端 CustomProviderCard 同款形状）
					if (apiKey !== "" || body.removeKey === true) {
						if (!credentials) return error(res, 503, "credentials-unavailable");
						ref = ref ?? deriveKeyRef(provider);
						if (apiKey !== "") await credentials.set(credentialRef(ref), apiKey);
						else await credentials.unset(credentialRef(ref)).catch(() => {});
					}
					const profile = {
						...(existingProfile && typeof existingProfile === "object" ? existingProfile : {}),
						...(typeof body.displayName === "string" && body.displayName !== "" ? { displayName: body.displayName } : {}),
						...(typeof body.api === "string" && body.api !== "" ? { api: body.api } : {}),
						baseURL,
						...(models ? { models } : {}),
					};
					if (apiKey !== "" || body.removeKey === true) {
						if (apiKey !== "") profile.apiKeyEnv = ref;
						else delete profile.apiKeyEnv;
					}
					ops = [{ op: "set", path, value: profile }];
				}
				await settings.mutate(ns, ops);
				} catch (err) {
					ctx.logger.warn(`mobile-remote: llm-providers 写入失败：${err?.message ?? err}`);
					return error(res, err?.status ?? 400, "provider-write-failed", failureDetail(err)); // v3.1.5 S7：详情脱敏
				}
				sendJson(res, 200, { ok: true, provider, apiKeyRef: ref, keyConfigured: apiKey !== "" });
				return;
			}
			return error(res, 405, "method-not-allowed");
		}

		if (rest === "/llm-providers/probe") {
			if (requirePost(method, res)) return;
			const llm = ctx.get("llm");
			if (!llm) return error(res, 503, "llm-unavailable");
			const body = await readJson(req, res);
			if (body === undefined) return;
			const ns = typeof body.settingsNs === "string" ? body.settingsNs : "";
			const baseURL = typeof body.baseURL === "string" ? body.baseURL.trim() : "";
			const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
			if (ns === "" || baseURL === "") return error(res, 400, "bad-request", "settingsNs 与 baseURL 必填");
			// 安全：仅允许探测配置目录声明的命名空间
			let configurable = [];
			try {
				configurable = await llm.listConfigurableProviders();
			} catch {
				// 目录不可用
			}
			if (!configurable.some((c) => c.settingsNs === ns)) return error(res, 400, "unknown-namespace");
			try {
				let discovered = null;
				let usedFallback = false;
				try {
					discovered = await llm.discoverModels(ns, {
						baseURL,
						...(typeof body.protocol === "string" && body.protocol !== "" ? { protocol: body.protocol } : {}),
						...(apiKey !== "" ? { credential: apiKey } : {}),
					});
				} catch (err) {
					// 内核适配器未注册模型探测（rc.5 deepseek 适配器即如此）：
					// 回退 OpenAI 兼容 `GET {baseURL}/models` 探测（dormant 提供商均为 chat-completions 协议）
					if (String(err?.message ?? err).includes("no model discovery")) {
						usedFallback = true;
						const headers = { accept: "application/json", ...(apiKey !== "" ? { authorization: `Bearer ${apiKey}` } : {}) };
						const resp = await fetch(`${baseURL.replace(/\/+$/, "")}/models`, { headers, signal: AbortSignal.timeout(10_000) });
						if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
						const j = await resp.json();
						discovered = (Array.isArray(j?.data) ? j.data : []).map((m) => ({
							id: typeof m.id === "string" ? m.id : String(m.id ?? ""),
							...(typeof m.name === "string" ? { name: m.name } : {}),
							...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}),
						}));
					} else {
						throw err;
					}
				}
				sendJson(res, 200, { ok: true, models: discovered ?? [], fallback: usedFallback });
			} catch (err) {
				const raw = String(err?.message ?? err);
				// v3.1.0：探测报错可操作化——适配器的机械原文映射为中文修复建议（原始错误保留供排查）
				const friendly =
					/(^|\s)(401|403)\b|answered 401|answered 403|HTTP 401|HTTP 403/.test(raw)
						? "API Key 无效或未填写：请在该条目填入有效的 API Key 后重试（探测不会携带已保存的密钥）；DeepSeek 官方模型内置可用，无需探测"
						: /could not reach|fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ERR_CONNECTION|ERR_SOCKET|ETIMEDOUT|timed out|timeout/i.test(raw)
							? "无法连接该端点：请检查网络与 baseURL（需以 http:// 或 https:// 开头并含主机名，如 https://api.deepseek.com）"
							: /404|not found/i.test(raw)
								? "该端点没有 /models 接口（HTTP 404）：请确认 baseURL 为该服务的 API 根地址，或改用手动输入模型"
								: null;
				// v3.1.5 S7：探测错误里的原始异常可能带本机路径 → 脱敏后再回客户端
				return error(res, 400, "probe-failed", redactPathText(friendly ? `${friendly}（原始错误：${raw}）` : raw));
			}
			return;
		}

		if (rest === "/session-config") {
			let sessionId = url.searchParams.get("sessionId");
			let body;
			if (method === "POST") {
				body = await readJson(req, res);
				if (body === undefined) return;
				if (typeof body?.sessionId === "string") sessionId = body.sessionId;
			}
			if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
			if (method === "GET" || method === "HEAD") {
				const config = await readSessionConfig(sessionId);
				sendJson(res, 200, { ok: true, sessionId, config });
				return;
			}
			if (method === "POST") {
				const sessions = ctx.get("sessions");
				const session = sessions?.get(sessionId);
				const modelConfigPatch = body.model !== undefined || body.provider !== undefined || body.reasoningEffort !== undefined || body.resetReasoningEffort !== undefined;
				// v3.4：团队模式可先恢复休眠会话再切换（与 /send、/commands 同一条路径），
				// 因此不要求本地已有 Session 对象；权限预设仍必须有。
				const teamConfigPatch = body.teamEnabled !== undefined;
				// 模型选择由 session.selectModel 解析/恢复持久会话；sessions map 只含当前挂载会话。
				// 权限预设仍依赖本地 Session 对象，不能在缺失时应用。
				if (!session && body.permissionPreset !== undefined) return error(res, 404, "session-not-found");
				if (!session && !modelConfigPatch && !teamConfigPatch) return error(res, 404, "session-not-found");
				if (modelConfigPatch) {
					if (body.resetReasoningEffort !== undefined && body.resetReasoningEffort !== true) return error(res, 400, "bad-request", "invalid resetReasoningEffort");
					if (body.resetReasoningEffort === true && body.reasoningEffort !== undefined) return error(res, 400, "bad-request", "choose effort or reset, not both");
					const explicitModel = body.model !== undefined || body.provider !== undefined;
					if (explicitModel && (typeof body.provider !== "string" || !body.provider || typeof body.model !== "string" || !body.model)) {
						return error(res, 400, "bad-request", "provider and model required together");
					}
					if (body.reasoningEffort !== undefined && (typeof body.reasoningEffort !== "string" || !body.reasoningEffort)) {
						return error(res, 400, "bad-request", "invalid reasoningEffort");
					}
					// 不带模型只改强度：严格复用待生效选择，绝不拿 lastUsed 或 DeepSeek 兜底。
					const current = explicitModel ? undefined : await readSessionConfig(sessionId);
					const provider = explicitModel ? body.provider : current?.provider;
					const model = explicitModel ? body.model : current?.model;
					if (!provider || !model) return error(res, 409, "model-selection-unavailable", "无法确认待生效模型，请重新选择模型");
					try {
						await apiRpc("session.selectModel", {
							sessionId, provider, model,
							// 新模型与“跟随默认”都省略 effort，由内核按该模型目录决定。
							...(body.reasoningEffort === undefined ? {} : { reasoningEffort: body.reasoningEffort }),
						});
					} catch (err) {
						return error(res, ...rpcError(err, "model-select-failed"));
					}
				}
				if (body.permissionPreset !== undefined) {
					if (body.permissionPreset === "danger-full-access" && body.confirmDanger !== true) {
						return error(res, 400, "risk-confirmation-required", "选择完全访问需显式确认风险");
					}
					try {
						applyPermissionPreset(session, body.permissionPreset);
					} catch (err) {
						return error(res, err.status ?? 400, "permission-apply-failed", err.message);
					}
				}
				if (body.teamEnabled !== undefined) {
					if (typeof body.teamEnabled !== "boolean") return error(res, 400, "bad-request", "invalid teamEnabled");
					const teamCapability = teamModeCapabilityOf(ctx);
					if (!teamCapability.supported) {
						return error(res, 422, "team-mode-unsupported", "当前 Harness 未启用智能体团队（agent-team 插件缺失）");
					}
					// 内核要求活着的根 Agent；休眠会话先走与 /send 相同的恢复路径，否则开关点了没反应。
					let agent;
					try {
						agent = ctx.get("agents")?.get(sessionId);
					} catch {
						agent = void 0;
					}
					if (!agent) {
						const resumed = await resumeDormantAgent(sessionId);
						agent = resumed?.agent;
					}
					if (!agent) {
						return error(res, 409, "session-not-live", "会话未激活：先发送一条消息把它唤醒，再切换团队模式");
					}
					try {
						await ctx.get("agentTeams").setEnabled(agent, body.teamEnabled);
					} catch (err) {
						return error(res, ...rpcError(err, "team-mode-failed"));
					}
				}
				const config = await readSessionConfig(sessionId);
				sendJson(res, 200, { ok: true, sessionId, config });
				return;
			}
			return error(res, 405, "method-not-allowed");
		}

		if (rest === "/notifications") {
			if (requireGet(method, res)) return;
			const items = [...notifStore.values()]
				.sort((a, b) => b.time - a.time)
				.map((n) => ({ ...n, unread: !readIds.has(n.id) }));
			sendJson(res, 200, { ok: true, unread: items.filter((n) => n.unread).length, items: items.slice(0, NOTIF_MAX) });
			return;
		}

		if (rest === "/notifications/read") {
			if (requirePost(method, res)) return;
			const body = await readJson(req, res);
			if (body === undefined) return;
			if (body?.all === true) {
				for (const id of notifStore.keys()) readIds.add(id);
			} else if (Array.isArray(body?.ids)) {
				// v2.7.2 review：只接受存在于 notifStore 的 id 并限数量，
				// 防任意 id 注入导致 readIds 无界膨胀 + 每次同步写盘阻塞事件循环
				for (const id of body.ids.slice(0, 500)) {
					const s = String(id);
					if (notifStore.has(s)) readIds.add(s);
				}
			} else {
				return error(res, 400, "bad-request", "expected { ids } or { all: true }");
			}
			scheduleReadPersist();
			sendJson(res, 200, { ok: true });
			return;
		}

		if (rest === "/notifications/delete") {
			if (requirePost(method, res)) return;
			const body = await readJson(req, res);
			if (body === undefined) return;
			// 删除通知记录（移动端通知镜像；不影响 PC 端自己的通知中心）。
			// 仅移除记录本身：后续新事件仍会正常生成新通知（不设墓碑、不静音会话）。
			if (body?.all === true) {
				for (const id of notifStore.keys()) readIds.delete(id);
				notifStore.clear();
			} else if (Array.isArray(body?.ids)) {
				// v2.9.0 review(M#10)：与 /read 对齐的 500 上限，防超大批量请求
				for (const id of body.ids.slice(0, 500)) {
					notifStore.delete(String(id));
					readIds.delete(String(id));
				}
			} else {
				return error(res, 400, "bad-request", "expected { ids } or { all: true }");
			}
			scheduleReadPersist();
			broadcast({ type: "notifications/changed" });
			sendJson(res, 200, { ok: true });
			return;
		}

		if (rest === "/push-test") {
			// v3.1.2：推送通道自检——逐个通道发测试通知（绕过节流），配置后一键验证
			// v3.1.4：改走 pushTracked → 自检结果同时落到诊断的 checks.push:<通道>（issue #14 建议 6）
			if (requirePost(method, res)) return;
			const results = [];
			for (const target of config.pushUrls) {
				const outcome = await pushTracked(target, "test", "🔔 测试通知", "配置验证", "收到即说明该通道配置正确（来自 DSH Remote）", "");
				results.push({ name: target.name, format: target.format, ok: outcome.ok, ...(outcome.ok ? {} : { error: outcome.error }) });
			}
			sendJson(res, 200, { ok: true, channels: results.length, results });
			return;
		}

		if (rest === "/respond") {
			// 移动端回答内核问询/审批。
			// v3.1.2：结算本地 answerer 瀑布（0.1.2 机制）。
			// v3.1.6(issue #19)：旧代 apiProxy.respond 降级通道已删除（该服务自 0.1.2-rc.1 起
			// 不存在）；未命中本地清单时返回 404 说明真实原因，不再归咎于"内核过旧"。
			// v3.1.3（issue #9）：①结算统一走 finishApproval/finishQuestion——结算即广播
			// resolved 帧，超时/取消/对端先答时其它手机端卡片同步收起（v3.1.2 不广播，
			// 超时后手机卡片残留）；②question/approval 条目支持按 rpcId 兜底匹配——
			// 修复 v3.1.2 的 question 应答（App 端只回传 rpcId 不回传 questionId，
			// 原查找必 miss，问询只能在桌面端答）；
			// ③kind=cancel 结算本地条目（v3.1.2 只能等 120s 超时）。
			// v3.1.5（PR #11 P1）：④归属与结构校验——sessionId/questionId/rpcId 三方一致性 +
			// answers 结构矩阵（validateQuestionAnswers），非法一律 400 且 pending 保留可重试；
			// ⑤取消/超时的问询改走 rejection（见 postEventsRejection：value:null 会让内核抛
			// TypeError）；⑥未知 approval outcome 显式 400，不再静默折叠成 unavailable。
			if (requirePost(method, res)) return;
			const body = await readJson(req, res);
			if (body === undefined) return;
			const rpcId = typeof body?.rpcId === "string" ? body.rpcId : "";
			// 归属校验的**兼容策略**：App 3.1.3+21 起才随帧回传 sessionId，旧版回空串。
			// 非空且不匹配 → 400（防止把 A 会话的答案结算到 B 会话）；缺失/空串 → 放行并记日志，
			// 否则升级服务端就会让旧 App 的问询/审批直接不可用。
			const claimedSessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
			const sessionOwns = (entry) => {
				if (claimedSessionId === "") {
					ctx.logger.warn?.(`mobile-remote: /respond 缺少 sessionId（宽容接受，请升级 App）：kind=${body?.kind} rpcId=${rpcId}`);
					return true;
				}
				return claimedSessionId === entry.sessionId;
			};
			if (body?.kind === "question") {
				const qPhoneId = typeof body?.questionId === "string" ? body.questionId : "";
				const qById = qPhoneId === "" ? undefined : pendingQuestions.get(qPhoneId);
				const qByRpc = rpcId === "" ? undefined : [...pendingQuestions.values()].find((e) => e.rpcId === rpcId);
				// questionId 与 rpcId 指向不同条目 = 客户端状态错乱，拒绝而不是任挑一个结算
				if (qById && qByRpc && qById !== qByRpc) return error(res, 400, "interaction-mismatch", "questionId 与 rpcId 指向不同问询");
				const qEntry = qById ?? qByRpc;
				if (qEntry) {
					if (!sessionOwns(qEntry)) return error(res, 400, "session-mismatch", "问询不属于该会话");
					if (!Array.isArray(body?.answers)) return error(res, 400, "bad-request", "question respond expects answers[]");
					if (!Array.isArray(qEntry.questions) || qEntry.questions.length === 0) {
						// 理论不可达：两个建条目入口都从内核请求取 questions。
						// 真发生说明帧形态变了——记日志，否则用户只看到"待办永远无法应答"
						ctx.logger.warn?.(`mobile-remote: /respond 待办条目缺少 questions（${qEntry.phoneId}），answer 无法校验`);
					}
					const validation = validateQuestionAnswers(qEntry.questions, body.answers);
					if (!validation.ok) return error(res, 400, validation.code, validation.detail);
					finishQuestion(qEntry, { answers: body.answers });
					sendJson(res, 200, { ok: true, accepted: true });
					return;
				}
				if (!Array.isArray(body?.answers)) return error(res, 400, "bad-request", "question respond expects answers[]");
			} else if (body?.kind === "approval") {
				const outcome = typeof body?.outcome === "string" ? body.outcome : "";
				const aPhoneId = typeof body?.approvalId === "string" ? body.approvalId : "";
				const aById = aPhoneId === "" ? undefined : pendingApprovals.get(aPhoneId);
				const aByRpc = rpcId === "" ? undefined : [...pendingApprovals.values()].find((e) => e.rpcId === rpcId);
				if (aById && aByRpc && aById !== aByRpc) return error(res, 400, "interaction-mismatch", "approvalId 与 rpcId 指向不同审批");
				const aEntry = aById ?? aByRpc;
				if (aEntry) {
					if (!sessionOwns(aEntry)) return error(res, 400, "session-mismatch", "审批不属于该会话");
					// outcome 只接受内核 OUTCOMES 里的交互取值（cancelled/unavailable 由插件内部
					// 超时/取消路径产生，手机端要"取消"应发 kind=cancel）：
					// 未知取值 → 400，而不是悄悄按 unavailable 结算掉。
					if (outcome !== "allowed-once" && outcome !== "rejected") {
						return error(res, 400, "approval-outcome-invalid", "outcome 必须是 allowed-once | rejected");
					}
					finishApproval(aEntry, outcome);
					sendJson(res, 200, { ok: true, accepted: true });
					return;
				}
			} else if (body?.kind === "cancel") {
				// v3.1.3：取消 = 结算本地条目——审批 → cancelled、
				// 问询 → 取消（UserQuestionError/ASK_CANCELLED，v3.1.5 前是 null，内核会 TypeError）。
				// 未命中（对端已先答）落到下方的 respond-not-pending。
				const cancelEntry = [...pendingApprovals.values()].find((e) => e.rpcId === rpcId)
					?? [...pendingQuestions.values()].find((e) => e.rpcId === rpcId);
				if (cancelEntry) {
					if (!sessionOwns(cancelEntry)) return error(res, 400, "session-mismatch", "待办不属于该会话");
					if (pendingApprovals.has(cancelEntry.phoneId)) finishApproval(cancelEntry, "cancelled");
					else finishQuestion(cancelEntry, questionCancelledError(), { reject: true });
					sendJson(res, 200, { ok: true, accepted: true });
					return;
				}
			}
			// v3.1.6(issue #19)：旧代的 apiProxy 帧桥自 0.1.2-rc.1 起已从内核移除，故此降级通道整块删除。
			// 此前它恒为 null，只会给出"内核 apiProxy 不可用（请升级 dsh）"这种**误导性**原因——
			// 真正的情况往往是"对端已先答"或"该 rpc 已超时"，与内核版本无关。
			return error(res, 404, "respond-not-pending", "该待办不在本地清单中（可能已由另一端先答，或已超时）");
		}

		if (rest === "/actions") {
			if (requireGet(method, res)) return;
			sendJson(res, 200, { ok: true, actions: mobileActions.list() });
			return;
		}

		// ── 用量与额度（DeepSeek / Codex / OpenCode Go，凭据只在电脑端使用） ──
		if (rest === "/account-usage") {
			if (requireGet(method, res)) return;
			const forceRefresh = url.searchParams.get("refresh") === "1";
			try {
				sendJson(res, 200, await accountUsageCache.get(forceRefresh));
			} catch {
				// 单个来源失败已在 queryAccountUsage 内收敛；此处只防止意外的整体失败泄露细节。
				return error(res, 502, "account-usage-failed");
			}
			return;
		}

		// ── 余额查询（DeepSeek 官方 /user/balance，key 不经过移动端） ──
		if (rest === "/balance") {
			if (requireGet(method, res)) return;
			const now = Date.now();
			// 缓存兜底：官方 API 慢/抖动（国内常见）时，60 秒内直接返回最近一次成功结果
			if (balanceCache && now - balanceCache.at < 60000) {
				sendJson(res, 200, balanceCache.body);
				return;
			}
			let key;
			try {
				const credentials = ctx.get("credentials");
				if (credentials?.resolve) {
					const resolved = await credentials.resolve(credentialRef("DEEPSEEK_API_KEY"));
					key = resolved?.value;
				}
			} catch {
				// 回退到环境变量
			}
			if (!key) key = process.env.DEEPSEEK_API_KEY;
			if (!key) return error(res, 400, "no-api-key", "未配置 DEEPSEEK_API_KEY（电脑端 设置 → 模型 里填写）");
			try {
				const response = await fetch("https://api.deepseek.com/user/balance", {
					headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
					signal: AbortSignal.timeout(15_000),
				});
				if (!response.ok) {
					if (balanceCache) {
						balanceCache.body.stale = true;
						sendJson(res, 200, balanceCache.body);
						return;
					}
					return error(res, 502, "balance-failed", `DeepSeek API HTTP ${response.status}`);
				}
				const data = await response.json();
				balanceCache = { at: now, body: { ok: true, balance: data } };
				sendJson(res, 200, balanceCache.body);
			} catch (err) {
				if (balanceCache) {
					balanceCache.body.stale = true;
					sendJson(res, 200, balanceCache.body);
					return;
				}
				return error(res, 502, "balance-failed", err.message);
			}
			return;
		}

		// ── 会话 token 统计（聚合 assistant/message 的 usage） ──
		if (rest === "/usage") {
			if (requireGet(method, res)) return;
			const sessionId = url.searchParams.get("sessionId");
			if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
			const sessions = ctx.get("sessions");
			const session = sessions?.get(sessionId);
			if (!session) return error(res, 404, "session-not-found");
			const total = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, messages: 0 };
			let lastUsage = null; // 最近一次请求的用量样本（圆环同 PC 端口径：只取最新一轮，不用累计总量）
			const usageEvents = eventsOf(session);
			for (const event of usageEvents) {
				if (event.type !== "assistant/message" || event.data?.usage === void 0) continue;
				const u = event.data.usage;
				total.inputTokens += u.inputTokens ?? 0;
				total.outputTokens += u.outputTokens ?? 0;
				total.cacheReadTokens += u.cacheReadTokens ?? 0;
				total.cacheWriteTokens += u.cacheWriteTokens ?? 0;
				total.reasoningTokens += u.reasoningTokens ?? 0;
				total.messages += 1;
				lastUsage = u;
			}
			const billed = total.inputTokens + total.cacheReadTokens + total.cacheWriteTokens;
			total.cacheHitRate = billed > 0 ? total.cacheReadTokens / billed : 0;
			// 上下文压力（圆环用）：最近一次请求的 prompt 侧 token，与 PC 端 contextPressure 同口径
			if (lastUsage) {
				total.pressureTokens = (lastUsage.inputTokens ?? 0) + (lastUsage.cacheReadTokens ?? 0) + (lastUsage.cacheWriteTokens ?? 0);
			}
			// 上下文窗口（PC 端圆环同源数据）：优先实时捕获值，回退扫描会话事件
			let contextWindow = contextWindowMap.get(sessionId);
			if (contextWindow === undefined) {
				for (let i = usageEvents.length - 1; i >= 0; i--) {
					const event = usageEvents[i];
					if (event.type === "request/context" && Number.isInteger(event.data?.contextWindow)) {
						contextWindow = event.data.contextWindow;
						break;
					}
				}
			}
			sendJson(res, 200, {
				ok: true,
				sessionId,
				usage: total,
				...(contextWindow === undefined ? {} : { contextWindow }),
			});
			return;
		}

		if (rest === "/context-stats") {
			if (requireGet(method, res)) return;
			const sessionId = url.searchParams.get("sessionId");
			if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
			const sessions = ctx.get("sessions");
			const session = sessions?.get(sessionId);
			if (!session) return error(res, 404, "session-not-found");
			// 只读 **wire view**（客户端可见投影），不读 raw state：
			// raw `tokenUsage` 是 {totals,last}、raw `contextBreakdown` 是 {breakdown,...}，
			// 且 raw `contextPressure` 没有 projectedTokens（只由 unit 的 wire.view 计算）。
			// snapshot 是同一 log cut 的一致快照，并带 asOfSeq；values 已过 viewSchema。
			const projections = ctx.get("sessionProjections");
			// 每块单独读一次 wire snapshot 并单独 try/catch：任一 unit 的 viewSchema 抛错
			// 只降级该块，不能连坐健康的 pressure/tokenUsage/timing。各块 cut 分别记录，
			// 只有全部读到同一切时才给全局 asOfSeq；否则用 asOfSeqByBlock 如实标注。
			const readBlock = (key) => {
				try {
					const part = projections?.snapshot?.(session, [key]);
					const value = part?.values?.[key];
					const cut =
						Number.isSafeInteger(part?.asOfSeq) && part.asOfSeq >= 0
							? part.asOfSeq
							: null;
					return {
						ok: true,
						value: value && typeof value === "object" ? value : null,
						cut,
					};
				} catch {
					return { ok: false, value: null, cut: null };
				}
			};
			const pressureRead = readBlock("contextPressure");
			const breakdownRead = readBlock("contextBreakdown");
			const tokenUsageRead = readBlock("tokenUsage");
			const statsRead = readBlock("sessionStats");
			const finiteAtLeast = (value, minimum = 0) => typeof value === "number" && Number.isFinite(value) && value >= minimum;
			const body = { ok: true, sessionId };
			const pressure = pressureRead.value;
			if (pressure) {
				const out = {};
				if (finiteAtLeast(pressure.pressureTokens)) out.pressureTokens = pressure.pressureTokens;
				if (finiteAtLeast(pressure.projectedTokens)) out.projectedTokens = pressure.projectedTokens;
				// 与 fork v3.3.1 / develop 保持一致：窗口用 finiteAtLeast(...,1) 判定，
				// 且只有 used > 0 才给 percent；0 占用按 fork 既有语义视为未知（不给 percent）。
				// 这是 #185 上游化必须原样保留的用户可见行为，勿在此改成“0%”。
				if (finiteAtLeast(pressure.contextWindow, 1)) out.contextWindow = pressure.contextWindow;
				const used = out.projectedTokens ?? out.pressureTokens;
				if (out.contextWindow !== undefined && used !== undefined && used > 0) {
					out.percent = Math.min(100, Math.max(0, Math.round((used / out.contextWindow) * 100)));
				}
				if (Object.keys(out).length > 0) body.pressure = out;
			}
			const breakdown = breakdownRead.value;
			if (breakdown && ["systemTokens", "toolsTokens", "messageTokens"].every((key) => finiteAtLeast(breakdown[key]))) {
				body.breakdown = {
					systemTokens: breakdown.systemTokens,
					toolsTokens: breakdown.toolsTokens,
					messageTokens: breakdown.messageTokens,
					estimated: true,
				};
			}
			const tokenUsage = tokenUsageRead.value;
			if (tokenUsage && ["uncachedInputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"].every((key) => finiteAtLeast(tokenUsage[key]))) {
				const billed = tokenUsage.uncachedInputTokens + tokenUsage.cacheReadTokens + tokenUsage.cacheWriteTokens;
				body.tokenUsage = {
					uncachedInput: tokenUsage.uncachedInputTokens,
					output: tokenUsage.outputTokens,
					cacheRead: tokenUsage.cacheReadTokens,
					cacheWrite: tokenUsage.cacheWriteTokens,
					...(billed > 0 ? { cacheHitRate: tokenUsage.cacheReadTokens / billed } : {}),
				};
			}
			const stats = statsRead.value;
			if (stats && ["turns", "steps", "llmMs", "toolMs", "ttftMs", "ttftSteps", "decodeMs", "decodeTokens"].every((key) => finiteAtLeast(stats[key]))) {
				body.timing = {
					turns: stats.turns,
					steps: stats.steps,
					llmMs: stats.llmMs,
					toolMs: stats.toolMs,
					ttftMs: stats.ttftMs,
					decodeMs: stats.decodeMs,
					...(stats.ttftSteps > 0 ? { avgTtftMs: stats.ttftMs / stats.ttftSteps } : {}),
					...(stats.decodeMs > 0 ? { tps: stats.decodeTokens / (stats.decodeMs / 1000) } : {}),
				};
			}
			if (body.pressure || body.breakdown || body.tokenUsage || body.timing) {
				body.sources = {};
				if (body.pressure) body.sources.pressure = "provider";
				if (body.breakdown) body.sources.breakdown = "heuristic";
				if (body.tokenUsage) body.sources.tokenUsage = "provider";
				if (body.timing) body.sources.timing = "session-stats";
			}
			// cut 如实标注：只有四块都成功且 cut 相同才给全局 asOfSeq；
			// 任一块失败或 cut 不一致时，按块给出 asOfSeqByBlock（不伪造统一原子 cut）。
			const reads = {
				pressure: pressureRead,
				breakdown: breakdownRead,
				tokenUsage: tokenUsageRead,
				timing: statsRead,
			};
			const successfulCuts = Object.fromEntries(
				Object.entries(reads)
					.filter(([, read]) => read.ok && Number.isSafeInteger(read.cut))
					.map(([key, read]) => [key, read.cut]),
			);
			const allOk = Object.values(reads).every((read) => read.ok);
			const distinctCuts = new Set(Object.values(successfulCuts));
			if (allOk && distinctCuts.size === 1 && Object.keys(successfulCuts).length === 4) {
				body.asOfSeq = [...distinctCuts][0];
			} else if (Object.keys(successfulCuts).length > 0) {
				body.asOfSeqByBlock = successfulCuts;
			}
			sendJson(res, 200, body);
			return;
		}

		// 修改默认配置（Agent 预设 / 权限预设）——走 /api 桥 settings.update，
		// 与 PC 端设置页同一写入通道；不在 HTTP 回调里直接调 settings 服务（无 fiber 会崩进程）。
		if (rest === "/defaults") {
			if (requirePost(method, res)) return;
			const body = await readJson(req, res);
			if (body === undefined) return;
			// v3.1.5 S1：默认权限预设与会话级两条路径（/sessions 创建、/session-config）同款判据——
			// 否则手机端可绕过"选择完全访问需显式确认风险"的契约，静默把**全局**默认改成
			// danger-full-access（之后所有新建会话，含桌面端新建，都无沙箱）。preset 名同样先过
			// 内核声明的清单（与 applyPermissionPreset 的白名单同源），未知值不再转发给内核。
			if (typeof body.permissionPreset === "string" && body.permissionPreset !== "") {
				if (body.permissionPreset === "danger-full-access" && body.confirmDanger !== true) {
					return error(res, 400, "risk-confirmation-required", "选择完全访问需显式确认风险");
				}
				const permissionPresets = ctx.get("permissionPresets");
				if (!permissionPresets) return error(res, 503, "permission-service-unavailable", "权限服务不可用");
				if (!Array.isArray(permissionPresets.names) || !permissionPresets.names.includes(body.permissionPreset)) {
					return error(res, 400, "unknown-permission-preset", `unknown permission preset "${body.permissionPreset}"`);
				}
			}
			try {
				if (typeof body.agentPreset === "string" && body.agentPreset !== "") {
					await apiRpc("settings.update", { ns: "agent-presets", patch: { default: body.agentPreset } });
				}
				if (typeof body.permissionPreset === "string" && body.permissionPreset !== "") {
					await apiRpc("settings.update", { ns: "permission", patch: { defaultPreset: body.permissionPreset } });
				}
				sendJson(res, 200, { ok: true });
			} catch (e) {
				error(res, ...rpcError(e, "update-failed"));
			}
			return;
		}

		// ── 环境诊断（能力探测，让个性化差异可见） ──
		if (rest === "/diagnostics") {
			if (requireGet(method, res)) return;
			// 服务探测（兼容性诊断）：每个内核服务缺失时的降级行为见 docs/09-compatibility.md
			const probe = (name) => {
				try {
					return ctx.get(name) !== undefined;
				} catch {
					return false;
				}
			};
			const services = {
				webServer: !!(ctx.webServer && typeof ctx.webServer.register === "function"),
				agents: probe("agents"),
				sessions: probe("sessions"),
				llm: probe("llm"),
				permissionPresets: probe("permissionPresets"),
				agentPresets: probe("agentPresets"),
				workspaceRegistry: probe("workspaceRegistry"),
				approval: probe("approval"),
				credentials: probe("credentials"),
				messageFeedback: probe("messageFeedback"),
				userQuestions: probe("userQuestions"),
			};
			const checks = { modelsRpc: false, sessionsList: false, directories: false, workspaces: false, notifications: false, actions: false };
			// 模型目录是**零参数**端点（载荷恒为 `{}`，会话 id 由 RPC_PAYLOAD_ADAPTER 丢弃），
			// 因此不必"有活动会话"才能探测——否则 fresh host（无 agent）下端点代际无法判定，
			// 端点改名就只能等用户去点模型选择器才发现（正是 ADR 0017 要消灭的静默漂移）。
			// 旧宿主（无进程内网关）仍只在有会话时走 HTTP 降级路径，避免 15s 超时拖慢诊断。
			let gatewaySvc;
			try {
				gatewaySvc = ctx.get("typertGateway");
			} catch {
				gatewaySvc = undefined;
			}
			try {
				const agents = ctx.get("agents");
				// v2.8.0 review：与 /catalog 同款 firstAgent 语义（roots 优先，无 root 退回 list 首项）
				const sid = firstAgent(agents)?.id;
				if (gatewaySvc !== undefined || sid) {
					// 载荷恒为 `{}`：`models/catalog` 与 `session/modelCatalog` 都是零参数端点。
					const directory = await apiRpc("session.models", {});
					checks.modelsRpc = Array.isArray(directory?.groups) && directory.groups.length > 0;
				}
			} catch { /* false */ }
			try {
				checks.sessionsList = (ctx.get("sessions")?.list?.().length ?? 0) >= 0;
			} catch { /* false */ }
			try {
				const entries = await readdir(process.cwd(), { withFileTypes: true });
				checks.directories = entries.some((entry) => entry.isDirectory());
			} catch { /* false */ }
			try {
				checks.workspaces = (ctx.get("workspaceRegistry")?.list?.().length ?? 0) > 0;
			} catch { /* false */ }
			checks.notifications = notifStore.size >= 0;
			checks.actions = actionEntries.size >= 0;
			// v3.1.4（issue #14）：待答回放数与待答条目数**无条件输出**——
			// 此前挂在旧 apiProxy 分支内，现代内核下诊断页看不到，用户无法自查
			// "手机离线时审批帧有没有被记下来"（这正是 #14 Bug2 的排查现场）。
			// 语义：pendingFrames > 0 = 有离线期间挂起、手机重连会补发的待答帧；
			// pendingApprovals / pendingQuestions = 当前内存中的待答条目（手机可 /respond 结算）。
			checks.pendingFrames = pendingFrames.size;
			checks.pendingApprovals = pendingApprovals.size;
			checks.pendingQuestions = pendingQuestions.size;
			// v3.1.4（issue #14 建议 6）：各推送通道最近一次成功/失败（含错误摘要与时刻）。
			// App 诊断页对字符串值渲染为「ℹ key = value」，无需 App 侧改动即可直读。
			for (const target of config.pushUrls) {
				const status = pushStatus.get(target.name);
				checks[`push:${target.name}`] = status
					? `${status.ok ? "ok" : "fail"} ${new Date(status.at).toLocaleTimeString("zh-CN", { hour12: false })}${status.ok ? "" : ` · ${status.error}`}`
					: "idle（尚未投递）";
			}
			// v3.1.3（issue #9）：审批/问询呈现策略与通道（approvalMode 见 schema；
			// remoteEvents=true 表示瀑布已放行内核 $events 转发 → 桌面 GUI 与手机双端同卡）
			checks.approvalMode = approvalMode;
			checks.remoteEvents = eventsCapable();
			// issue #131：SSE 连接年龄/空闲摘要——帮诊断页判断"是否有满龄/stalled 候选"；
			// age 只是可驱逐门槛，不代表连接已死（活跃设备也可能连接很久），见 docs/03-api.md §3.6。
			checks.sseConnections = sseConnectionSummary();
			// ── v3.1.6(issue #19)：宿主能力三态报告（ADR 0017）────────────────────────
			// 插件**不设宿主版本门禁**，其成立前提就是"能力状态必须如实报出"。只报 services 的
			// 布尔存在性不够——本次四处不兼容全部是"服务在、调用不报错、语义已变"（能力语义漂移），
			// 两分法看不见它们，用户只会看到"某个功能没反应"。
			// 只列**本插件实际依赖且可能漂移**的接口，不做通用能力协商（宿主不提供契约版本）。
			const jobsSvc = ctx.get("jobs");
			const settingsSvc = ctx.get("settings");
			// gatewaySvc 已在模型目录探测前取出（见上），此处复用，避免取两次。
			const presetsSvc = ctx.get("permissionPresets");
			const workspaceSvc = ctx.get("workspaceRegistry");
			// issue #34：0.2.1 的进程内 peer 来源（`connection.createPeer`）；旧代靠网关 operator 兜底
			let connectionSvc;
			try {
				connectionSvc = ctx.get("connection");
			} catch {
				connectionSvc = undefined;
			}
			const peerSource = hostPeerSource(gatewaySvc, connectionSvc);
			// 真实探测，而不是只看工厂存在：`createPeer` 存在但抛错/返回空时，网关调用同样必失败，
			// 只探成员会把这种"假绿灯"留在面板上（正是本项要消灭的形态）。
			// 旧代 3 参开流不需要 peer；0.2.0 由网关 operatorPeer 兜底 —— 两者都不消费本插件持有的 Peer。
			const eventsPeerProbe = (() => {
				if (!gatewaySvc) return { state: "missing" };
				if (!wireStreamTakesControl(gatewaySvc)) return { state: "ok" };
				if (peerSource === "operatorPeer") return { state: "ok" };
				if (peerSource === "createPeer") {
					// 必须真的造出来才算 ok：createPeer 抛错时网关调用同样必失败
					const peer = gatewayPeer();
					return peer && peer === cachedOwnerPeer
						? { state: "ok" }
						: { state: "drift", reason: "gateway-peer-source-missing" };
				}
				return { state: "drift", reason: "gateway-peer-source-missing" };
			})();
			// issue #30 评审 WARNING 3：`settings.read` **不能只看方法是否存在**。严格读取器已经能识别
			// "get()/describe() 抛错、describe 返回非数组、已认识命名空间的描述符缺 value"，真实读取会
			// 据此判为读不到；诊断必须共享同一判定，否则用户遇到 Codex/配置读取失败时，本次新增的三态
			// 诊断反而是绿的——正是 #19 要消灭的"语义漂移不可见"。
			// 探针命名空间取插件**真实读取**的那些：静态两处 + 运行中 llm 提供的可配置 provider。
			const settingsProbeNamespaces = new Set(["llm-openai-codex", "llm-pi-ai"]);
			try {
				for (const provider of ctx.get("llm")?.listConfigurableProviders?.() ?? []) {
					if (typeof provider?.settingsNs === "string" && provider.settingsNs !== "") {
						settingsProbeNamespaces.add(provider.settingsNs);
					}
				}
			} catch {
				// 取 provider 清单失败不影响其它能力项探测
			}
			const settingsReadProbe = (() => {
				if (!settingsSvc) return { state: "missing" };
				for (const ns of settingsProbeNamespaces) {
					const result = readSettingsSectionStrict(settingsSvc, ns);
					// "命名空间不存在"是合法状态（ok + value undefined），只有读不到才算漂移
					if (!result.ok) return { state: "drift", reason: result.reason };
				}
				return { state: "ok" };
			})();
			// 模型目录端点代际（0.2.3-alpha.4 把 session/modelCatalog 改名为 models/catalog）。
			// 结论来自**真实调用**的探测记录（apiRpc 的 rpcEndpointState）：
			//   命中候选 = ok；候选全被判「端点不存在」= missing；参数/结果/其它网关错误 = drift。
			// 没有可用网关也没有活动会话时无从调用 → 该能力本身不可用（missing），并给出原因码。
			const modelsProbe = rpcEndpointState.get("session.models");
			const modelsCatalogProbe = (() => {
				if (modelsProbe === undefined) return { state: "missing", reason: "models-endpoint-untried", endpoint: "untried" };
				if (modelsProbe.state === "ok") return { state: "ok", endpoint: modelsProbe.endpoint };
				if (modelsProbe.state === "missing") {
					return { state: "missing", reason: "models-endpoint-missing", endpoint: "none" };
				}
				return {
					state: "drift",
					reason: modelsProbe.code === "gateway/arguments-invalid"
						? "models-arguments-invalid"
						: modelsProbe.code === "gateway/result-invalid"
							? "models-result-invalid"
							: "models-rpc-unavailable",
					endpoint: modelsProbe.endpoint ?? "unknown",
				};
			})();
			const hostCapabilities = {
				"jobs.callerShape": capabilityState(jobsSvc, (s) => typeof s.list === "function" && typeof s.kill === "function"),
				"jobs.eventsApi": capabilityState(jobsSvc, (s) => typeof s.events?.subscribe === "function" || typeof s.onJobsChanged === "function"),
				"settings.read": settingsReadProbe.state,
				"models.catalog": modelsCatalogProbe.state,
				"gateway.wireStream": capabilityState(gatewaySvc, (s) => typeof s.openWireStream === "function"),
				"permissionPresets.apply": capabilityState(presetsSvc, (s) => Array.isArray(s.names) && typeof s.apply === "function"),
				// 评审 WARNING 5：目录读取实际依赖的是私有 `presets`（见 /catalog 的 presetSpecs），
				// 与上面的 names/apply 是**不同**的成员。只探 names/apply 会出现：presets 缺失 →
				// 目录静默退化成"只有内置 read-only"，而诊断六项全绿、用户无法归因。
				// 故按**目录读取同一判据**单独探一项，把该降级显式报出。
				"permissionPresets.catalog": capabilityState(presetsSvc, (s) => s.presets !== null && typeof s.presets === "object"),
				"workspaceRegistry.stateWrite": capabilityState(workspaceSvc, (s) => typeof s.enqueueOperation === "function" && typeof s.requireState === "function" && typeof s.setState === "function"),
				// issue #34：上一项只探"开流方法在不在"。0.2.1 方法都在，但进程内调用还必须有活 Peer
				// （网关不再兜底）——只探存在性会把「开流必失败」报成绿灯，正是 ADR 0017 要防的
				// "服务在、成员在、语义已变"。旧代 3 参开流不需要 peer，按 ok 处理。
				"gateway.eventsPeer": eventsPeerProbe.state,
			};
			checks.hostCapabilities = hostCapabilities;
			// 已探测到的代际选择：便于人工核对插件实际走了哪条路径（排查"为什么这个功能表现不同"）
			checks.hostGeneration = {
				jobsCaller: jobsSvc ? (jobsNeedsSessionId(jobsSvc) ? "sessionId" : "agent") : "unknown",
				settingsRead: settingsSvc ? (typeof settingsSvc.get === "function" ? "get" : typeof settingsSvc.describe === "function" ? "describe" : "unknown") : "unknown",
				wireStreamArgs: gatewaySvc ? (wireStreamTakesControl(gatewaySvc) ? "controlArg" : "legacyArg") : "unknown",
				// issue #34：实际走的 peer 路径（createPeer=0.2.1+ / operatorPeer=0.2.0 兜底 / legacy=旧代不需要）
				eventsPeer: !gatewaySvc
					? "unknown"
					: !wireStreamTakesControl(gatewaySvc)
						? "legacy"
						: eventsPeerProbe.state === "ok"
							? peerSource
							: "none",
				// ADR 0017（0.2.3-alpha.4 端点迁移）：实际生效的模型目录端点（无别名时即该端点本身）。
				// `untried`=本进程还没调用过（无法判断代际）；`none`=候选全被判「端点不存在」。
				modelsEndpoint: modelsCatalogProbe.endpoint ?? "untried",
				// 候选集也一并报出：人工核对"插件到底在找哪些名字"，避免再出现无提示的静默漂移。
				modelsEndpointCandidates: [...MODELS_ENDPOINT_CANDIDATES],
			};
			// 任一项非 ok 都必须给出可执行的原因，而不只是状态值
			const degradedCaps = Object.entries(hostCapabilities).filter(([, state]) => state !== "ok");
			// 需要归因的项（目前只有 settings.read 带 allow-list 原因码）：只报状态值查不出是哪一步坏了
			const hostCapabilityReasons = {};
			if (settingsReadProbe.reason) hostCapabilityReasons["settings.read"] = settingsReadProbe.reason;
			// 模型目录端点缺失/漂移的原因码（models-endpoint-missing /
			// models-arguments-invalid / models-result-invalid / models-rpc-unavailable）
			if (modelsCatalogProbe.reason) hostCapabilityReasons["models.catalog"] = modelsCatalogProbe.reason;
			// issue #34：网关入口在、但拿不到可用 Peer —— 调用必失败，必须给出固定原因码
			if (eventsPeerProbe.reason) hostCapabilityReasons["gateway.eventsPeer"] = eventsPeerProbe.reason;
			if (Object.keys(hostCapabilityReasons).length > 0) checks.hostCapabilityReasons = hostCapabilityReasons;
			const capabilityNote = degradedCaps.length === 0
				? ""
				: `宿主能力非全绿：${degradedCaps.map(([name, state]) => `${name}=${state}${hostCapabilityReasons[name] ? `（${hostCapabilityReasons[name]}）` : ""}`).join("、")}——对应功能会明确报错或跳过，不会静默伪装成功（ADR 0017）`;
			const approvalNote = approvalMode === "both" && eventsCapable()
				? "approvalMode=both：桌面 GUI 与手机同卡、先答生效（$events 双端呈现，v3.1.3）"
				: approvalMode === "both"
					? "approvalMode=both 但 $events 通道不可用 → 按 mobile 语义降级（手机在线独占，桌面不弹）；看 checks.hostCapabilities.gateway.eventsPeer 与运行日志（0.2.1+ 的进程内开流需要活 Peer；该通道本身要求宿主 0.1.2-rc.1+ / 桌面 v2.0.5+）"
					: approvalMode === "desktop"
						? "approvalMode=desktop：审批/问询只走桌面 GUI，手机不弹卡"
						: "approvalMode=mobile：手机在线独占审批/问询（v3.1.2 行为），离线交桌面 GUI";
			sendJson(res, 200, {
				ok: true,
				plugin: { name: "dsh-mobile-remote", version: pluginVersion() },
				runtime: {
					// v3.1.3（真机验证发现）：DSH_DESKTOP 环境变量在桌面版插件加载链中并未置 1
					// （桌面启动器未传给插件进程）→ 桌面版恒显示 cli，误导诊断；改以
					// desktopBrowserAccess 服务探测（仅桌面版 2.0.5+ 提供，LAN 桥同源判定）兜底
					form: runtimeForm(ctx),
					dshVersion: readDshRuntimeVersion(),
					host: ctx.webServer.host,
					port: ctx.webServer.port,
					cwd: process.cwd(),
					authEnabled,
					// v2.9.0：LAN 桥状态（enabled/配置端口 vs listening=实际监听成功；绑定失败时 QR/地址已回退）
					lanBridge: { enabled: lanEnabled, host: lanHost, port: lanPort, listening: lanBridgeListening },
					// v3.1.3：实时计数指标（手机在线/会话/工作区/推送通道等，见 runtimeMetrics）
					metrics: runtimeMetrics(),
				},
				services,
				checks,
				notes: [
					approvalNote,
					// v3.1.0：建会话已对齐 PC 端 session.create 契约（setup 挂载预设组装）
					// ——skill 工具随预设装配，技能目录恢复注入；此前"移动端不注入技能目录"
					// 是插件缺 setup（经内核 composeAgent 对照确认），非内核缺陷。
					"skill-catalog: 移动端新建会话已随预设装配注入技能目录（v3.1.0 起）；若目录缺失请重启插件并查看本诊断",
					// v3.1.6(issue #19)：能力非全绿时才出现（常态不产生噪音）
					...(capabilityNote ? [capabilityNote] : []),
				],
			});
			return;
		}

		// ── DSH 设置只读查看器（固定白名单 + 三层脱敏，宿主 fail-closed） ──
		// 手机端只看**宿主白名单投影**过的项：App 不保存白名单副本、不拼路径、不猜 schema；
		// 响应里没有的项就是不可见。本端点永不写设置（`writable:false` 恒为 false），
		// 非 GET/HEAD 一律 405；不写日志、不回显原始值/路径/凭据。
		if (rest === "/host-settings") {
			if (method !== "GET" && method !== "HEAD") return error(res, 405, "method-not-allowed");
			let view;
			try {
				view = buildHostSettingsView({
					settings: ctx.get("settings"),
					readSection: readSettingsSectionStrict,
					hostVersion: readDshRuntimeVersion,
					pluginVersion,
				});
			} catch {
				// 投影自身抛错也 fail-closed：整页降级，不返回半份数据。
				view = {
					ok: true, supported: false, complete: false, reason: "projection-failed",
					writable: false, whitelistVersion: HOST_SETTINGS_WHITELIST_VERSION,
					generatedAt: new Date().toISOString(),
					host: { dshVersion: "", pluginVersion: pluginVersion() },
					groups: [], namespaces: [],
				};
			}
			if (method === "HEAD") {
				res.writeHead(200, { "cache-control": "no-store" });
				res.end();
				return;
			}
			return sendJson(res, 200, view);
		}

		// ── 工作区与目录浏览（移动端新建会话选工作目录） ──
		if (rest === "/workspaces") {
			if (requireGet(method, res)) return;
			const registry = ctx.get("workspaceRegistry");
			const workspaces = registry?.list?.() ?? [];
			sendJson(res, 200, {
				ok: true,
				// sessionIds = 内核工作区成员关系（与 PC 端分组一致；会话列表据此过滤）
				workspaces: workspaces.map((w) => ({
					id: w.id,
					path: w.path,
					title: w.title,
					sessionIds: [...(w.sessionIds ?? [])],
				})),
			});
			return;
		}

		if (rest === "/directories") {
			if (method === "POST") {
				// 新建文件夹（移动端目录选择器内创建）
				const body = await readJson(req, res);
				if (body === undefined) return;
				const parent = typeof body.path === "string" && body.path !== "" ? normalizeServerPath(body.path) : undefined;
				const name = typeof body.name === "string" ? body.name.trim() : "";
				if (name === "" || name === "." || name === ".." || /[\\/:*?"<>|]/.test(name)) return error(res, 400, "invalid-name", "文件夹名不合法");
				try {
					const target = parent ? join(parent, name) : name;
					mkdirSync(target, { recursive: false });
					sendJson(res, 200, { ok: true, path: target });
				} catch (err) {
					return error(res, 400, "mkdir-failed", err.message);
				}
				return;
			}
			if (requireGet(method, res)) return;
			const path = url.searchParams.get("path");
			// 空 path = 根目录视图：Windows 枚举盘符，其他平台返回 /
			if (!path || path === "") {
				let roots = [];
				if (process.platform === "win32") {
					for (let letter = 65; letter <= 90; letter++) {
						const drive = String.fromCharCode(letter) + ":\\";
						if (existsSync(drive)) roots.push(drive);
					}
				} else {
					roots = ["/"];
				}
				// v3.1.1(issue #5)：sep = 服务端真实路径分隔符（App 据此拼接子目录）；纯增量字段
				sendJson(res, 200, { ok: true, path: "", dirs: roots, sep });
				return;
			}
			// v3.1.1(issue #5)：兜底兼容旧版 App 的 `\` 拼接（WSL 上 `/\home` 归一为 `/home`）
			const base = normalizeServerPath(path);
			// issue #45：`includeHidden=1` 时显示点开头条目；默认（含旧客户端不传参）
			// 保持旧行为，全部隐藏。无论开关如何，名称恰为 `.git` 的条目永不出现。
			const includeHidden = url.searchParams.get("includeHidden") === "1";
			try {
				const entries = await readdir(base, { withFileTypes: true });
				const dirs = entries
					.filter((entry) => entry.isDirectory() && directoryEntryVisible(entry.name, includeHidden))
					.map((entry) => entry.name)
					.sort((a, b) => a.localeCompare(b, "zh-CN"));
				// v3.1.2：文件列表（文件选择器用；纯增量字段，旧版 App 忽略）
				const files = entries
					.filter((entry) => entry.isFile() && directoryEntryVisible(entry.name, includeHidden))
					.map((entry) => entry.name)
					.sort((a, b) => a.localeCompare(b, "zh-CN"));
				// v3.2.3：文件元数据（大小/修改时间/MIME）；files 保持纯字符串以兼容旧 App。
				const fileEntries = entries
					.filter((entry) => entry.isFile() && directoryEntryVisible(entry.name, includeHidden))
					.map((entry) => {
						let size = null;
						let mtimeMs = null;
						try {
							const st = statSync(join(base, entry.name));
							size = st.size;
							mtimeMs = st.mtimeMs;
						} catch {
							// 读不到 stat 时保留 null，不影响列表本身
						}
						return { name: entry.name, size, mtimeMs, mime: fileMimeOf(entry.name) };
					})
					.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
				sendJson(res, 200, { ok: true, path: base, dirs, files, fileEntries });
			} catch (err) {
				return error(res, 400, "directory-unreadable", failureDetail(err)); // v3.1.5 S7：不再回主机绝对路径
			}
			return;
		}

		// ── 文件传输（v3.1.2：B站 csborbbnc 反馈「下载上传」） ──
		// 与目录选择器同信任模型（口令鉴权 + 现有限流；路径由手机显式指定），
		// 上传默认落到目标会话的工作目录，下载任意可读文件路径。
		/**
		 * 解析 `Range: bytes=...`（v3.2.3）。
		 *
		 * 只支持单区间（多区间用不上，还容易被拿来放大响应）；越界/格式错返回
		 * `{ invalid: true }`，调用方回 416 并带 `Content-Range: bytes * /size`。
		 */
		const parseByteRange = (value, size) => {
			const text = String(value ?? "").trim();
			if (text === "") return null;
			const match = /^bytes=(\d*)-(\d*)$/.exec(text);
			if (!match) return { invalid: true };
			const [, startText, endText] = match;
			if (startText === "" && endText === "") return { invalid: true };
			if (startText === "") {
				const suffix = Number(endText);
				if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
				return { start: Math.max(0, size - suffix), end: size - 1 };
			}
			const start = Number(startText);
			if (!Number.isSafeInteger(start) || start >= size) return { invalid: true };
			const end = endText === "" ? size - 1 : Number(endText);
			if (!Number.isSafeInteger(end) || end < start) return { invalid: true };
			return { start, end: Math.min(end, size - 1) };
		};
		/** `If-None-Match` 是否命中当前 ETag（支持 `*` 与逗号列表）。 */
		const ifNoneMatch = (req, etag) => {
			if (!etag) return false;
			const raw = requestHeaderText(req, "if-none-match");
			if (raw === "") return false;
			return raw
				.split(",")
				.map((part) => part.trim())
				.some((part) => part === "*" || part === etag);
		};

		/**
		 * 文件字节响应（v3.2.3 语义）：Range/HEAD/ETag/If-None-Match/304/416 +
		 * `connection: close`。`/files` 与 `/turn-file` 共用同一实现，避免头部语义漂移。
		 * 文件不可读时抛错，由调用方映射成各自的稳定错误码。
		 * @returns {true} 已写出响应（调用方仍应 return）。
		 */
		const serveFileBytes = (req, res, target, { method }) => {
			const st = statSync(target);
			if (!st.isFile()) throw Object.assign(new Error("not-a-file"), { code: "not-a-file" });
			const name = basename(target);
			// 保留时间精度并纳入 ctime，避免同大小改写且恢复 mtime 后沿用旧断点。
			const etag = `"${st.size.toString(16)}-${st.mtimeMs.toString(16)}-${st.ctimeMs.toString(16)}"`;
			const lastModified = new Date(st.mtimeMs).toUTCString();
			guardRes(res);
			if (ifNoneMatch(req, etag)) {
				res.writeHead(304, { etag, "cache-control": "no-store", connection: "close" });
				res.end();
				return true;
			}
			// 断点属于旧文件时从头返回，不能把旧前缀和新后缀拼在一起。
			// 只认可当前强 ETag；旧标记/弱 ETag/日期统一退回完整响应。
			const ifRange = requestHeaderText(req, "if-range").trim();
			const range = parseByteRange(ifRange && ifRange !== etag ? "" : requestHeaderText(req, "range"), st.size);
			if (range && range.invalid) {
				res.writeHead(416, {
					"accept-ranges": "bytes",
					"content-range": `bytes */${st.size}`,
					"content-length": "0",
					etag,
					"cache-control": "no-store",
					connection: "close",
				});
				res.end();
				return true;
			}
			const start = range ? range.start : 0;
			const end = range ? range.end : st.size - 1;
			const length = st.size === 0 ? 0 : end - start + 1;
			const headers = {
				"content-type": fileMimeOf(name),
				"content-length": String(length),
				"content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
				"cache-control": "no-store",
				"accept-ranges": "bytes",
				etag,
				"last-modified": lastModified,
				// v3.1.5+39：取完即断（半关连接复用会让手机侧等满超时）
				connection: "close",
				...(range ? { "content-range": `bytes ${start}-${end}/${st.size}` } : {}),
			};
			res.writeHead(range ? 206 : 200, headers);
			if (method === "HEAD" || st.size === 0) {
				res.end();
				return true;
			}
			const source = createReadStream(target, { start, end });
			// 客户端取消/断开时销毁文件流，避免 fd 泄漏。
			res.on("close", () => {
				try {
					source.destroy();
				} catch {
					// 已销毁
				}
			});
			source.on("error", () => {
				try {
					res.destroy();
				} catch {
					// 已销毁
				}
			});
			source.pipe(res);
			return true;
		};
		/** 非负整数查询参数；缺失/非法都返回 null（调用方按 400 处理）。 */
		const nonNegativeIntParam = (raw) => {
			if (raw === null) return null;
			if (raw.trim() === "") return null;
			const value = Number(raw);
			if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) return null;
			return value;
		};

		// ── v3.3（issue #53）：轮末产出物（改动摘要 / 单文件对比 / 按坐标取文件） ──
		if (rest === "/changes/summary") {
			if (requireGet(method, res)) return;
			const sessionId = url.searchParams.get("sessionId");
			const turn = nonNegativeIntParam(url.searchParams.get("turn"));
			if (!sessionId) return error(res, 400, "bad-request", "missing sessionId or turn");
			if (turn === null) return error(res, 400, "bad-request", "turn must be a non-negative integer");
			const sessions = ctx.get("sessions");
			if (!sessions) return error(res, 503, "sessions-unavailable");
			// 服务不可用/会话休眠/摘要失效统一按 state 返回（不 5xx），App 统一降级不占位。
			const unavailable = { ok: true, state: "unavailable", turn, files: [], total: 0, added: 0, deleted: 0, truncated: false };
			const workspaceChanges = ctx.get("workspaceChanges");
			if (!workspaceChanges || typeof workspaceChanges.summary !== "function") return sendJson(res, 200, unavailable);
			const session = sessions.get(sessionId);
			if (!session) return sendJson(res, 200, unavailable);
			const source = latestWorkspaceChangesEvent(session, turn);
			if (!source) return sendJson(res, 200, { ...unavailable, state: "absent" });
			let summary;
			try {
				summary = workspaceChanges.summary(sessionId, source.seq);
			} catch (err) {
				ctx.logger.warn?.(`mobile-remote: changes.summary 读取失败（${sessionId}/${turn}）：${failureDetail(err)}`);
				return sendJson(res, 200, unavailable);
			}
			if (!summary || !Array.isArray(summary.files)) return sendJson(res, 200, unavailable);
			const allFiles = summary.files;
			const files = allFiles.slice(0, TURN_TAIL_MAX_FILES).map((file, index) => {
				const recordedPath = typeof file?.path === "string" ? file.path : "";
				// issue #60 R05：宿主 display 可能是 cwd/home 外的**绝对路径**（合法宿主形状）；
				// 一律从记录路径 + 会话 cwd 重新派生安全 display，绝不直通宿主 display。
				const displaySource = recordedPath !== "" ? recordedPath : (typeof file?.display === "string" ? file.display : "");
				const display = mobileDisplayPath(displaySource, summary.cwd) || posixBasenameOf(displaySource);
				return {
					seq: source.seq,
					index,
					// round4-2：与 presented 共用同一路径摘要，供 App 按逻辑身份合并
					// delivered/changed；不含可拼路径。
					id: recordFileId(recordedPath, summary.cwd),
					display,
					name: posixBasenameOf(recordedPath || display),
					added: Number.isFinite(file?.added) ? Math.max(0, Math.trunc(file.added)) : 0,
					deleted: Number.isFinite(file?.deleted) ? Math.max(0, Math.trunc(file.deleted)) : 0,
					binary: file?.binary === true,
					oversized: file?.oversized === true,
				};
			});
			return sendJson(res, 200, {
				ok: true,
				state: "available",
				turn,
				files,
				total: Number.isFinite(summary.total) ? Math.max(0, Math.trunc(summary.total)) : allFiles.length,
				added: Number.isFinite(summary.added) ? Math.max(0, Math.trunc(summary.added)) : 0,
				deleted: Number.isFinite(summary.deleted) ? Math.max(0, Math.trunc(summary.deleted)) : 0,
				// 宿主 maxFiles 或移动端 200 上限任一截断都显式标记；total 仍是全量计数。
				truncated: allFiles.length > TURN_TAIL_MAX_FILES || (Number.isFinite(summary.total) && summary.total > allFiles.length),
			});
		}
		if (rest === "/changes/diff") {
			if (requireGet(method, res)) return;
			const sessionId = url.searchParams.get("sessionId");
			const turn = nonNegativeIntParam(url.searchParams.get("turn"));
			const index = nonNegativeIntParam(url.searchParams.get("index"));
			if (!sessionId) return error(res, 400, "bad-request", "missing sessionId, turn or index");
			if (turn === null || index === null) return error(res, 400, "bad-request", "turn/index must be non-negative integers");
			const sessions = ctx.get("sessions");
			if (!sessions) return error(res, 503, "changes-unavailable");
			const workspaceChanges = ctx.get("workspaceChanges");
			if (!workspaceChanges || typeof workspaceChanges.diff !== "function") return error(res, 503, "changes-unavailable");
			// 摘要只随 live 会话存在：休眠/重启后没有可对比内容（§6.22）。
			const session = sessions.get(sessionId);
			const source = session ? latestWorkspaceChangesEvent(session, turn) : null;
			if (!source) return error(res, 404, "diff-not-found");
			let diff;
			try {
				diff = await workspaceChanges.diff(sessionId, source.seq, index, requestAbort(res));
			} catch (err) {
				if (res.destroyed || res.writableEnded) return;
				ctx.logger.warn?.(`mobile-remote: changes.diff 读取失败（${sessionId}/${turn}/${index}）：${failureDetail(err)}`);
				return error(res, 503, "changes-unavailable");
			}
			if (!diff) return error(res, 404, "diff-not-found");
			// issue #60 R05：diff 的 display 同样不得直通宿主（可能是绝对路径）；从 diff.path
			// 与会话 cwd 重新派生，并让统一 diff 的 ---/+++ 标头使用同一安全值。
			const diffPathSource = typeof diff.path === "string" && diff.path !== "" ? diff.path : (typeof diff.display === "string" ? diff.display : "");
			const safeDisplay = mobileDisplayPath(diffPathSource, sessionCwdOf(session)) || posixBasenameOf(diffPathSource);
			if (diff.kind === "binary" || diff.kind === "oversized") {
				return sendJson(res, 200, {
					ok: true,
					state: "available",
					diff: { kind: diff.kind, display: safeDisplay },
				});
			}
			const rendered = renderUnifiedDiffText(diff, safeDisplay);
			return sendJson(res, 200, {
				ok: true,
				state: "available",
				diff: {
					kind: "text",
					display: safeDisplay,
					before: diff.before !== false,
					after: diff.after !== false,
					coarse: diff.coarse === true,
					diff: rendered.text,
					truncated: rendered.truncated,
				},
			});
		}
		if (rest === "/turn-file" && (method === "GET" || method === "HEAD")) {
			const sessionId = url.searchParams.get("sessionId");
			const kind = url.searchParams.get("kind");
			const seq = nonNegativeIntParam(url.searchParams.get("seq"));
			const index = nonNegativeIntParam(url.searchParams.get("index"));
			if (!sessionId || (kind !== "presented" && kind !== "changed")) return error(res, 400, "bad-request", "missing sessionId or invalid kind");
			if (seq === null || index === null) return error(res, 400, "bad-request", "seq/index must be non-negative integers");
			const sessions = ctx.get("sessions");
			if (!sessions) return error(res, 503, "sessions-unavailable");
			let target = null;
			if (kind === "presented") {
				// 路径只从会话记录里解析：客户端只给坐标，不能指定路径（GitLab #16 收紧方向）。
				const query = ctx.get("sessionQuery");
				let event = null;
				let cwd;
				if (typeof query?.readEvent === "function") {
					try {
						const read = await query.readEvent({ sessionId, seq });
						event = read?.target ?? read?.event ?? read?.value ?? null;
						cwd = read?.session?.cwd ?? read?.header?.cwd;
					} catch {
						event = null;
					}
				}
				const liveSession = sessions.get(sessionId);
				if (!event && liveSession) {
					event = eventBySeq(liveSession, seq);
					cwd ??= sessionCwdOf(liveSession);
				}
				if (!event && typeof query?.readSession === "function") {
					try {
						const snapshot = await query.readSession(sessionId);
						event = (snapshot?.events ?? []).find((candidate) => Number(candidate?.seq) === seq) ?? null;
						cwd ??= snapshot?.session?.cwd ?? snapshot?.header?.cwd;
					} catch {
						event = null;
					}
				}
				const file = presentedEventFilesOf(event, index);
				if (!file) return error(res, 404, "record-not-found");
				cwd ??= sessionCwdOf(liveSession);
				target = resolveRecordedPath(file.path, cwd);
				if (!target) return error(res, 404, "record-not-found");
			} else {
				const workspaceChanges = ctx.get("workspaceChanges");
				if (!workspaceChanges || typeof workspaceChanges.summary !== "function") return error(res, 503, "changes-unavailable");
				const session = sessions.get(sessionId);
				// 改动摘要只随 live 会话存在：休眠/重启后没有可解析的路径（§6.23）。
				if (!session) return error(res, 503, "changes-unavailable");
				let summary;
				try {
					summary = workspaceChanges.summary(sessionId, seq);
				} catch {
					summary = undefined;
				}
				if (!summary || !Array.isArray(summary.files)) return error(res, 503, "changes-unavailable");
				const file = summary.files[index];
				if (!file || typeof file?.path !== "string" || file.path === "") return error(res, 404, "record-not-found");
				target = resolveRecordedPath(file.path, summary.cwd);
				if (!target) return error(res, 404, "record-not-found");
			}
			try {
				serveFileBytes(req, res, target, { method });
			} catch {
				// 记录里的文件已被删除/不可读：不泄露主机路径。
				return error(res, 404, "file-not-found");
			}
			return;
		}
		// issue #98：工作区外图片的会话授权（once / session-directory）。
		if (rest === "/workspace-image/consent") {
			if (method !== "POST") return error(res, 405, "method-not-allowed");
			let body;
			try {
				const text = await readBody(req, 16 * 1024);
				body = text ? JSON.parse(text) : {};
			} catch {
				return error(res, 400, "bad-request", "body must be JSON");
			}
			const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
			const rawPath = typeof body?.path === "string" ? body.path : "";
			const scope = body?.scope === "session-directory" ? "session-directory" : body?.scope === "once" ? "once" : "";
			if (sessionId === "" || rawPath === "" || rawPath.includes("\0") || scope === "") {
				return error(res, 400, "bad-request", "sessionId/path/scope required");
			}
			const agents = ctx.get("agents");
			const sessions = ctx.get("sessions");
			const liveSession = agents?.get?.(sessionId)?.session;
			const session = liveSession ?? sessions?.get?.(sessionId);
			if (!session) return error(res, 404, "session-not-found");
			const cwd = sessionCwdOf(session);
			if (typeof cwd !== "string" || cwd === "") return error(res, 404, "workspace-not-found");
			const cwdLex = resolve(normalizeServerPath(cwd));
			let candidateLex;
			try {
				const normalized = normalizeServerPath(rawPath);
				candidateLex = isAbsolute(normalized) ? resolve(normalized) : resolve(cwdLex, normalized);
			} catch {
				return error(res, 400, "bad-request", "invalid path");
			}
			const regexExtension = extname(candidateLex).toLowerCase();
			const expectedType = IMAGE_EXTENSIONS.get(regexExtension);
			if (!expectedType) return error(res, 415, "unsupported-image-type");
			// 前置：会话 cwd 必须属于登记工作区（授权不改变工作区前置）。
			const registry = ctx.get("workspaceRegistry");
			const listed = registry?.list?.();
			const workspaces = Array.isArray(listed) ? listed : [];
			let realCwd;
			let cwdInWorkspace = false;
			let workspaceRoots = [];
			try { realCwd = realpathSync.native(cwdLex); } catch { return error(res, 404, "workspace-not-found"); }
			for (const entry of workspaces) {
				const root = entry?.path;
				if (typeof root !== "string" || root === "") continue;
				try {
					const realRoot = realpathSync.native(root);
					workspaceRoots.push(realRoot);
					if (relative(realRoot, realCwd) === "" || (!relative(realRoot, realCwd).startsWith("..") && !isAbsolute(relative(realRoot, realCwd)))) {
						cwdInWorkspace = true;
					}
				} catch {}
			}
			if (!cwdInWorkspace) return error(res, 403, "workspace-not-authorized");
			// issue #98 P3：GET 用 O_NOFOLLOW，末级 symlink 永远无法通过 fd 校验；
			// consent 端点提前拒绝，避免“授权后仍 403”的死循环。
			try {
				if (lstatSync(candidateLex).isSymbolicLink()) {
					return error(res, 415, "unsupported-image-symlink");
				}
			} catch {
				return error(res, 404, "image-not-found");
			}
			let realTarget;
			try { realTarget = realpathSync.native(candidateLex); } catch { return error(res, 404, "image-not-found"); }
			const verified = openVerifiedWorkspaceImage({
				candidateLex, cwdReal: realCwd, workspaceRoots,
				expectedType: IMAGE_EXTENSIONS.get(regexExtension),
				consent: { scope: "once", realPath: realTarget },
			});
			if (!verified.ok) return error(res, verified.status, verified.code);
			const head = verified.bytes;
			const headType = resolveSupportedImageType(regexExtension, head);
			if (!headType) return error(res, 415, "unsupported-image-type");
			const dims = imageDimensions(head);
			if (!dims) return error(res, 415, "unsupported-image-type");
			if (dims.width <= 0 || dims.height <= 0 ||
				dims.width > IMAGE_MAX_DIMENSION || dims.height > IMAGE_MAX_DIMENSION ||
				dims.width * dims.height > IMAGE_MAX_PIXELS) return error(res, 413, "image-too-large");
			let record = { sessionId, scope, realPath: realTarget, realDir: null };
			if (scope === "session-directory") {
				const realDir = dirname(realTarget);
				if (dirname(realDir) === realDir || realDir === realpathSync.native(homedir()) ||
					workspaceRoots.some((root) => realDir === root)) {
					return error(res, 403, "consent-root-not-allowed");
				}
				record = { ...record, realDir };
			}
			let issued;
			try { issued = imageConsentStore.issue(record); }
			catch { return error(res, 400, "bad-request", "invalid consent scope"); }
			return sendJson(res, 200, { ok: true, ...issued });
		}
		if (rest === "/workspace-image") {
			if (method !== "GET" && method !== "HEAD") return error(res, 405, "method-not-allowed");
			// issue #94/#98：工作区内图片无需授权；工作区外必须携带有效 consentId。
			// fd/O_NOFOLLOW/proc containment、图片类型/大小/像素限制始终执行。
			const sessionId = url.searchParams.get("sessionId") ?? "";
			if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
			const rawPath = url.searchParams.get("path");
			if (!rawPath || rawPath.includes("\0")) return error(res, 400, "bad-request", "missing path");
			const agents = ctx.get("agents");
			const sessions = ctx.get("sessions");
			const liveSession = agents?.get?.(sessionId)?.session;
			const session = liveSession ?? sessions?.get?.(sessionId);
			if (!session) return error(res, 404, "session-not-found");
			const cwd = sessionCwdOf(session);
			if (typeof cwd !== "string" || cwd === "") return error(res, 404, "workspace-not-found");
			const cwdLex = resolve(normalizeServerPath(cwd));
			let candidateLex;
			try {
				const normalized = normalizeServerPath(rawPath);
				candidateLex = isAbsolute(normalized) ? resolve(normalized) : resolve(cwdLex, normalized);
			} catch {
				return error(res, 400, "bad-request", "invalid path");
			}
			const inside = (parent, child) => {
				const rel = relative(parent, child);
				return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
			};
			const insideCwd = inside(cwdLex, candidateLex);
			const extension = extname(candidateLex).toLowerCase();
			const expectedType = IMAGE_EXTENSIONS.get(extension);
			if (!expectedType) return error(res, 415, "unsupported-image-type");
			let realCwd;
			try { realCwd = realpathSync.native(cwdLex); } catch { return error(res, 404, "workspace-not-found"); }
			const registry = ctx.get("workspaceRegistry");
			const listed = registry?.list?.();
			const workspaces = Array.isArray(listed) ? listed : [];
			const workspaceRoots = [];
			let cwdInWorkspace = false;
			for (const entry of workspaces) {
				const root = entry?.path;
				if (typeof root !== "string" || root === "") continue;
				try {
					const realRoot = realpathSync.native(root);
					workspaceRoots.push(realRoot);
					if (inside(realRoot, realCwd)) cwdInWorkspace = true;
				} catch {}
			}
			if (!cwdInWorkspace) return error(res, 403, "workspace-not-authorized");
			const consentId = url.searchParams.get("consentId") ?? "";
			let consent = null;
			if (!insideCwd) {
				if (consentId === "") return error(res, 403, "consent-required");
				consent = imageConsentStore.lookup(consentId, sessionId);
				if (!consent) return error(res, 403, "consent-invalid");
			}
			const opened = openVerifiedWorkspaceImage({
				candidateLex,
				cwdReal: realCwd,
				workspaceRoots,
				expectedType,
				consent,
			});
			if (!opened.ok) return error(res, opened.status, opened.code);
			const bytes = opened.bytes;
			if (bytes.length === 0) return error(res, 404, "image-not-found");
			if (bytes.length > IMAGE_MAX_BYTES) return error(res, 413, "image-too-large");
			const resolvedType = resolveSupportedImageType(extension, bytes);
			if (!resolvedType) return error(res, 415, "unsupported-image-type");
			const sniffed = resolvedType.contentType;
			const dims = imageDimensions(bytes);
			if (!dims) return error(res, 415, "unsupported-image-type");
			if (dims.width <= 0 || dims.height <= 0 ||
				dims.width > IMAGE_MAX_DIMENSION || dims.height > IMAGE_MAX_DIMENSION ||
				dims.width * dims.height > IMAGE_MAX_PIXELS) {
				return error(res, 413, "image-too-large");
			}
			const etag = `"${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}"`;
			const headers = {
				"content-type": sniffed,
				"content-length": String(bytes.length),
				"cache-control": "private, max-age=86400",
				etag,
				"x-content-type-options": "nosniff",
				// 扩展名推定类型与实际内容不一致时的排查标记（内容嗅探为准，不泄露路径）。
				...(resolvedType.mismatch ? { "x-image-type-mismatch": "true" } : {}),
				connection: "close",
			};
			if (String(req.headers?.["if-none-match"] ?? "") === etag) {
				res.writeHead(304, { etag, "cache-control": headers["cache-control"], connection: "close" });
				res.end();
				return;
			}
			res.writeHead(200, headers);
			if (method === "HEAD") {
				res.end();
				return;
			}
			res.end(bytes);
			return;
		}
		if (rest === "/files" && (method === "GET" || method === "HEAD")) {
			const path = url.searchParams.get("path");
			if (!path || path === "") return error(res, 400, "bad-request", "missing path");
			const target = resolve(normalizeServerPath(path));
			try {
				serveFileBytes(req, res, target, { method });
			} catch (err) {
				if (err?.code === "not-a-file") return error(res, 400, "not-a-file", "path is not a file");
				return error(res, 404, "file-not-found", failureDetail(err)); // v3.1.5 S7：不再回主机绝对路径（含进程 cwd）
			}
			return;
		}
		if (rest === "/files/upload" && method === "POST") {
			// { sessionId?, name, data(base64) } → 写入目标会话工作目录（无 sessionId 时写工作区根）
			const body = await readJson(req, res, 64 * 1024 * 1024);
			if (body === undefined) return;
			const name = typeof body?.name === "string" ? body.name.trim() : "";
			// v3.1.5（PR #11 P2）：黑名单补 NUL（\0 可截断下游按 C 字符串处理的路径）
			if (name === "" || name === "." || name === ".." || /[\\/:*?"<>|\0]/.test(name) || name.length > 255) {
				return error(res, 400, "invalid-name", "文件名不合法");
			}
			if (typeof body?.data !== "string" || body.data === "") return error(res, 400, "bad-request", "missing data(base64)");
			let dir;
			const sessionId = typeof body?.sessionId === "string" && body.sessionId !== "" ? body.sessionId : undefined;
			if (sessionId) {
				// v3.1.5（PR #11 P2）：指定了会话就必须解析到该会话的工作目录。
				// 旧行为在会话不在（休眠/已归档/ID 打错）时静默回退到"首个工作区根"，
				// 会把文件写进用户根本没指定的工作区，且响应里的 path 看不出异常。
				const agent = ctx.get("agents")?.get(sessionId);
				if (!agent) return error(res, 404, "session-not-found");
				dir = agent.session?.header?.cwd;
				if (typeof dir !== "string" || dir === "") return error(res, 404, "workspace-not-found", "会话没有可用工作区");
			} else {
				const registry = ctx.get("workspaceRegistry");
				dir = registry?.list?.()?.[0]?.path;
			}
			if (typeof dir !== "string" || dir === "") return error(res, 503, "no-workspace", "无法确定目标目录（无工作区）");
			const target = join(resolve(normalizeServerPath(dir)), name);
			try {
				const buf = Buffer.from(body.data, "base64");
				if (buf.length === 0) return error(res, 400, "bad-request", "empty payload");
				writeFileSync(target, buf);
				sendJson(res, 200, { ok: true, path: target, bytes: buf.length });
			} catch (err) {
				return error(res, 400, "write-failed", err?.message ?? String(err));
			}
			return;
		}

		const actionMatch = /^\/actions\/([^/]+)\/invoke$/.exec(rest);		if (actionMatch && method === "POST") {
			let id;
			try {
				// review：非法百分号编码（%zz）会让 decodeURIComponent 抛 URIError → 应 400 而非 500
				id = decodeURIComponent(actionMatch[1]);
			} catch (err) {
				return bodyError(err, res);
			}
			const entry = actionEntries.get(id);
			if (!entry) return error(res, 404, "action-not-found");
			const body = await readJson(req, res);
			if (body === undefined) return;
			try {
				await entry.handler(body?.args ?? {});
			} catch (err) {
				return error(res, 500, "action-failed", err.message);
			}
			sendJson(res, 200, { ok: true, accepted: true });
			return;
		}

		// ── v2.7：任务（jobs）/ 子代理 / 目标 ──
		if (rest === "/jobs") {
			if (requireGet(method, res)) return;
			const jobs = ctx.get("jobs");
			if (!jobs) return error(res, 503, "jobs-unavailable");
			const sessionId = url.searchParams.get("sessionId");
			const agents = ctx.get("agents");
			const agent = sessionId && agents ? agents.get(sessionId) : undefined;
			if (sessionId && !agent) return error(res, 404, "session-not-found");
			const views = jobViews(jobs.list(jobsCallerFor(jobs, agent, sessionId ?? undefined)));
			sendJson(res, 200, { ok: true, sessionId: sessionId ?? null, jobs: views });
			return;
		}
		// ── v3.1.4：会话任务清单（App「任务」面板；内核 todo 投影同源，issue #12 姊妹需求）──
		if (rest === "/todos") {
			if (requireGet(method, res)) return;
			const sessionId = url.searchParams.get("sessionId");
			if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
			const agents = ctx.get("agents");
			const session = agents?.get?.(sessionId)?.session;
			// 未激活会话（休眠/归档/无 agents 服务）→ todos: null，App 退回历史事件折叠，不报错
			const todos = session ? todosView(session) : null;
			sendJson(res, 200, { ok: true, sessionId, todos });
			return;
		}
		if (rest === "/jobs/kill") {
			if (requirePost(method, res)) return;
			const body = await readJson(req, res);
			if (body === undefined) return;
			const jobs = ctx.get("jobs");
			if (!jobs) return error(res, 503, "jobs-unavailable");
			const jobId = typeof body.jobId === "string" ? body.jobId : "";
			const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
			if (!jobId) return error(res, 400, "jobId-required");
			const agents = ctx.get("agents");
			const agent = sessionId && agents ? agents.get(sessionId) : undefined;
			try {
				await jobs.kill(jobId, jobsCallerFor(jobs, agent, sessionId), "mobile-remote: user cancelled");
				sendJson(res, 200, { ok: true });
			} catch (err) {
				return error(res, 400, "job-kill-failed", err?.message ?? String(err));
			}
			return;
		}
		if (rest === "/subagents") {
			if (requireGet(method, res)) return;
			const parentSessionId = url.searchParams.get("parentSessionId");
			if (!parentSessionId) return error(res, 400, "parentSessionId-required");
			const agents = ctx.get("agents");
			const sessions = ctx.get("sessions");
			const subagentsSvc = ctx.get("subagents");
			const agent = agents?.get(parentSessionId);
			// v3.1.6(issue #20)：与 /sessions 同一条全量枚举路径，取消一并接上。
			const signal = requestAbort(res);
			const parent = sessions?.get?.(parentSessionId);
			const hasCatalog = typeof subagentsSvc?.listChildren === "function";
			// v3.1.6(issue #21)：原实现走 `subagents/list` Remote 端点，而宿主 0.2.0 **已删除该端点**
			// （0.1.5 有 4 处声明，0.2.0 为 0），于是报 "no active Remote method exports this endpoint"。
			//
			// 目录来源按优先级取——**两边能力都要保留**（上游 issue #14/#17 与本分支 #21 的合并语义）：
			//   ① 宿主持久子代理目录 `ctx.subagents.listChildren(parentSessionId)`：两代都提供
			//      （注册名即 `subagents`），**不要求父会话有活跃 Agent**，且**包含已释放的子代理**——
			//      `sessions.list()` 只有 live/驻留会话，continuable 子代理结束并释放 handle 后会从该
			//      注册表移除，只用它会在父会话还活着时"成功却显示暂无子代理"，丢掉查看已完成结果的入口
			//      （评审 BLOCKING 2）。条目形状 `{ id, createdAt, mode, label? }`。
			//   ② 持久化枚举 `listPersistedSubagents`：上游 issue #14 的既有能力，负责"父会话休眠/归档时
			//      入口不消失"，并保留 `parentAvailable: false` 的语义。
			//   ③ 会话注册表派生：**不完整**，由 catalogDegraded 显式标注，不冒充完整目录。
			// 状态另有一层：目录条目本身**不带状态**，故取活 agent 的 `status`
			// （内核 AgentStatus = 'idle' | 'running'）映射到移动端既有词汇。
			let catalogRows = null;
			let catalogDegraded = false;
			if (hasCatalog) {
				try {
					const rows = await subagentsSvc.listChildren(parentSessionId);
					if (Array.isArray(rows)) catalogRows = rows;
				} catch {
					catalogRows = null; // 目录读取失败 → 落到 ②
				}
			}
			if (catalogRows === null) {
				const persisted = await listPersistedSubagents(parentSessionId, signal);
				// 先判取消：此时 persisted 为 null 是"客户端走了"，不是"会话不存在"，
				// 报 404 会往一个已经关闭的 socket 写响应。
				if (signal.aborted) return;
				if (persisted?.timedOut) return error(res, 504, "subagents-timeout");
				if (persisted === null) {
					// 持久层不可读（宿主无 sessionQuery）→ 留给 ③ 兜底
				} else if (!persisted.parentExists) {
					return error(res, 404, "session-not-found"); // 会话确实不存在
				} else {
					// 刻意**不取**其 `status`：那条路径写死 "inactive"，会盖掉活注册表的真实状态；
					// 标题由 ② 带出（title），在下方映射里优先于继承来的父标题。
					catalogRows = persisted.entries.map((entry) => ({
						id: entry.id,
						title: entry.title,
						createdAt: entry.createdAt,
					}));
					catalogDegraded = true;
				}
			}
			if (catalogRows === null && (agent || parent)) {
				catalogRows = (sessions?.list?.() ?? [])
					.map((session) => ({ session, header: session?.header ?? {} }))
					.filter(({ header }) => header.origin === "subagent" && header.parentSession === parentSessionId)
					.map(({ session, header }) => ({ id: session?.id ?? header.id, createdAt: header.createdAt }));
				catalogDegraded = true;
			}
			if (catalogRows === null) return error(res, 404, "session-not-found");
			// 排序与 issue #17 对齐：createdAt 降序（最新派生在最上），等值按 id 升序。
			const rows = catalogRows.map((row) => {
				const id = typeof row?.id === "string" && row.id !== "" ? row.id : "";
				const live = agents?.get?.(id);
				const session = sessions?.get?.(id);
				const createdAt = typeof row?.createdAt === "number"
					? row.createdAt
					: (typeof session?.header?.createdAt === "number" ? session.header.createdAt : undefined);
				// 标题优先级（评审 WARNING 4）：**目录的 label 优先**。fork provider 会复制父会话
				// 已完成轮次的事件前缀（含父的 `session/title`），而 sessionTitleOf 从整个快照反查
				// 标题、不区分继承事件与子代理自身事件——直接用它会让多个不同委派标签的 fork
				// 全部显示父标题，丢掉任务辨识信息。
				const label = typeof row?.label === "string" && row.label !== "" ? row.label : undefined;
				const rowTitle = typeof row?.title === "string" && row.title !== "" ? row.title : undefined;
				const liveTitle = sessionTitleOf(session);
				return { id, live, createdAt, label, rowTitle, liveTitle, mode: row?.mode };
			}).filter((row) => row.id !== "");
			// issue #30 评审 WARNING 1：目录条目的 `label` 可省略，而**已释放**的子代理不在 live
			// 注册表里（拿不到会话快照标题）。三个来源都拿不到时必须按需**补读持久标题**，
			// 否则会退化成短 ID——而基线在父会话不活跃时一直走持久枚举、是能拿到标题的，属新回归。
			// 只对需要的条目批量读一次（复用 5 分钟缓存）。
			const needPersistedTitle = rows.filter((row) => !row.label && !row.rowTitle && !row.liveTitle).map((row) => row.id);
			const persistedTitleMap = needPersistedTitle.length > 0
				? await resolveSessionTitles(needPersistedTitle, signal)
				: new Map();
			if (signal.aborted) return;
			const entries = rows
				.map((row) => ({
					id: row.id,
					// issue #30 评审 WARNING 2：目录的 `mode: "unknown"` 是宿主明确判定的**不受支持
					// 的历史条目**（宿主 `listDescendants` 映射为 diagnostic/unsupported），不能伪装成
					// 普通闲置子代理——否则消费者无法区分"不受支持"与"正常闲置"，等于删掉 RPC 时
					// 顺带静默删掉既有诊断语义（docs/03-api 承诺 `status` 可为 diagnostic reason）。
					kind: row.mode === "unknown" ? "diagnostic" : "child",
					// 状态取自活 agent；已结束/已释放的子代理回落 inactive（与既有语义一致）
					status: row.mode === "unknown"
						? "unsupported"
						: (typeof row.live?.status === "string" && row.live.status !== ""
							? (row.live.status === "running" ? "running" : "inactive") // AgentStatus = 'idle' | 'running'
							: "inactive"),
					title: row.label ?? row.rowTitle ?? row.liveTitle ?? persistedTitleMap.get(row.id) ?? shortSessionId(row.id),
					...(row.createdAt === undefined ? {} : { createdAt: row.createdAt }),
				}))
				.sort((a, b) => {
					const ta = typeof a.createdAt === "number" ? a.createdAt : Number.NEGATIVE_INFINITY;
					const tb = typeof b.createdAt === "number" ? b.createdAt : Number.NEGATIVE_INFINITY;
					if (ta !== tb) return tb - ta;
					return String(a.id).localeCompare(String(b.id));
				});
			sendJson(res, 200, {
				ok: true,
				parentAvailable: !!agent,
				// 目录来源不可用时不谎称完整：客户端/诊断可据此区分"确实没有子代理"与"目录读不到"
				...(catalogDegraded ? { catalogDegraded: true } : {}),
				subagents: entries,
			});
			return;
		}
		if (rest === "/subagents/interrupt") {
			if (requirePost(method, res)) return;
			const body = await readJson(req, res);
			if (body === undefined) return;
			const parentSessionId = typeof body.parentSessionId === "string" ? body.parentSessionId : "";
			const childSessionId = typeof body.childSessionId === "string" ? body.childSessionId : "";
			if (!parentSessionId || !childSessionId) return error(res, 400, "parentSessionId-and-childSessionId-required");
			try {
				await apiRpc("subagent.interrupt", { parentSessionId, childSessionId, mode: "continuable" });
				sendJson(res, 200, { ok: true });
			} catch (err) {
				return error(res, ...rpcError(err, "subagent-interrupt-failed"));
			}
			return;
		}
		if (rest === "/skills") {
			// 只读技能目录（DSH ctx.skills.list 的透传），供 App 斜杠菜单的“技能”分组使用。
			// 仅下发 name/description/whenToUse/modelInvocable；不暴露 path/正文/资源。
			// 目录缺失/失败一律 200 + unavailable（不 5xx、不阻塞命令菜单）。
			// 保持已验收 fork 的目录语义：同会话 header.cwd、scope 注册表优先。
			if (method !== "GET" && method !== "HEAD") return error(res, 405, "method-not-allowed");
			const sessionId = url.searchParams.get("sessionId") ?? "";
			if (!sessionId) return error(res, 400, "bad-request", "sessionId-required");
			const unavailable = () => sendJson(res, 200, { ok: true, skills: [], unavailable: true });
			const agents = ctx.get("agents");
			const presets = ctx.get("agentPresets");
			const sessions = ctx.get("sessions");
			const skillRegistryOf = (agent) => {
				try {
					const scoped = presets?.serviceFor?.(agent, "skills");
					if (scoped) return scoped;
				} catch {}
				return ctx.get("skills");
			};
			const listSkills = async (agent) => {
				const registry = skillRegistryOf(agent);
				if (!registry || typeof registry.list !== "function") return null;
				const cwd = agent?.session?.header?.cwd
					?? sessions?.get?.(sessionId)?.header?.cwd
					?? process.cwd();
				const list = await registry.list({ cwd, scope: agent });
				return (Array.isArray(list) ? list : [])
					.filter((skill) => skill?.invocation?.userInvocable === true)
					.map((skill) => ({
						name: String(skill.name),
						description: String(skill.description ?? ""),
						...(skill.whenToUse ? { whenToUse: String(skill.whenToUse) } : {}),
						modelInvocable: skill.invocation?.modelInvocable === true,
					}));
			};
			try {
				let agent = agents?.get?.(sessionId);
				if (!agent) {
					// 休眠会话复用 /commands 的恢复路径，避免“旧会话打开后技能菜单为空”。
					try { agent = (await resumeDormantAgent(sessionId))?.agent; } catch {}
				}
				// 会话确实不存在：明确 404（与 /commands 一致）；技能目录本身缺失不会走到这里。
				if (!agent) return error(res, 404, "session-not-found", `session not found: ${sessionId}`);
				const skills = await listSkills(agent);
				if (skills === null) return unavailable();
				// App 只依赖 ok/skills/unavailable 三个字段；不额外下发 cwdSource/reason，
				// 保持与已验收 fork 的响应形状一致。
				sendJson(res, 200, { ok: true, skills });
			} catch {
				// 延用 fork 的静默降级：错误详情可能含工作目录/技能路径，绝不写入日志。
				ctx.logger.warn?.("mobile-remote: skills list unavailable");
				unavailable();
			}
			return;
		}
		if (rest === "/commands") {
			// v2.8.0：斜杠命令目录（对齐 PC 端 ctx.commands）——GET 列出、POST 执行
			// v2.8.2 适配：commands 服务可能未注册（desktop profile / 旧 DSH 无 dsh-commands host 服务）——
			// 优雅返回空列表 + unavailable 标记，不硬 503（App 端点击命令入口时弹"无可用命令"提示）
			const agents = ctx.get("agents");
			const commands = ctx.get("commands");
			if (method === "GET" || method === "HEAD") {
				const sessionId = url.searchParams.get("sessionId");
				if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
				let agent = agents ? agents.get(sessionId) : undefined;
				if (!commands) {
					// 兼容：commands 服务未注册（desktop profile / 旧 DSH 无 dsh-commands host 服务）——
					// 返回空列表 + unavailable 标记，不硬 503（App 端点击命令入口时弹"无可用命令"提示）
					sendJson(res, 200, { ok: true, commands: [], unavailable: true });
					return;
				}
				// v3.2.0（真机验收）：休眠会话先按 /send 同一条路径恢复——此前未挂载会话直接 404，
				// 用户在旧会话里点命令只看到「命令列表加载失败：session not found」，表现为"命令不能用"。
				if (!agent) agent = (await resumeDormantAgent(sessionId))?.agent;
				// 服务在而会话确实不存在（如 DSH 升级后旧会话被迁移丢弃）：显式 404，不掩盖真实原因
				if (!agent) return error(res, 404, "session-not-found", `session not found: ${sessionId}`);
				try {
					const list = commands.list(agent);
					sendJson(res, 200, {
						ok: true,
						commands: (list ?? []).map((c) => ({
							name: c.name,
							description: c.description,
							...(c.input ? { input: c.input } : {}),
						})),
					});
				} catch (err) {
					return error(res, 400, "commands-list-failed", err?.message ?? String(err));
				}
				return;
			}
			if (method === "POST") {
				const body = await readJson(req, res);
				if (body === undefined) return;
				const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
				const line = typeof body.line === "string" ? body.line : "";
				if (!sessionId) return error(res, 400, "missing-sessionId");
				if (!line || !line.startsWith("/")) return error(res, 400, "bad-request", "line must start with /");
				let agent = sessionId && agents ? agents.get(sessionId) : undefined;
				if (!commands) return error(res, 503, "commands-unavailable", "commands service not available in this DSH");
				// v3.2.0（真机验收）：与 GET 一致，休眠会话先恢复再执行（此前未挂载会话直接 404）
				if (!agent) agent = (await resumeDormantAgent(sessionId))?.agent;
				// 服务在而会话不存在：显式 404（与 GET 拆分语义一致，不再与 503 混报）
				if (!agent) return error(res, 404, "session-not-found", `session not found: ${sessionId}`);
				try {
					// v2.8.2 适配 0.1.1-rc.2：内核签名 (agent, line, images, signal)，images 为空数组（图片附件暂不支持）
					// issue #25：这个 signal 是**整条命令**的上限。原 15s 会把 `/compact` 掐死——它要等内核
					// 跑完一次完整的 LLM 摘要，大会话上远不止 15s，于是移动端唯一的上下文管理命令实际不可用。
					// 放宽到 180s（仍保留中止能力，避免内核卡死时请求永久悬挂）；客户端 runCommand 用
					// 200s 超时，保证先由服务端收敛、客户端不会抢跑成"本地失败"。
					const result = await commands.execute(agent, line, [], AbortSignal.timeout(180000));
					// v2.8.0 review：内核 execute 对未知/畸形命令返回 undefined 而非抛错——
					// 必须显式 404，否则客户端误判"执行成功"（对齐 PC 端 unknown command 提示）
					if (result === undefined) {
						return error(res, 404, "command-not-found", `unknown or malformed command: ${line}`);
					}
					sendJson(res, 200, { ok: true, result });
				} catch (err) {
					return error(res, ...rpcError(err, "commands-execute-failed"));
				}
				return;
			}
			return error(res, 405, "method-not-allowed");
		}
		if (rest === "/goal") {
			const agents = ctx.get("agents");
			if (method === "GET" || method === "HEAD") {
				const sessionId = url.searchParams.get("sessionId");
				// review：缺 sessionId 语义是 400（此前误报 503 goal-unavailable）
				if (!sessionId) return error(res, 400, "bad-request", "missing sessionId");
				const agent = agents ? agents.get(sessionId) : undefined;
				const goals = ctx.get("goals");
				if (!goals || !agent) return error(res, 503, "goal-unavailable");
				try {
					const current = await goals.get(agent);
					sendJson(res, 200, { ok: true, goal: current ?? null });
				} catch (err) {
					return error(res, 400, "goal-get-failed", err?.message ?? String(err));
				}
				return;
			}
			if (method === "POST") {
				const body = await readJson(req, res);
				if (body === undefined) return;
				const action = typeof body.action === "string" ? body.action : "";
				const goals = ctx.get("goals");
				const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
				const agent = sessionId && agents ? agents.get(sessionId) : undefined;
				if (!sessionId || !agent) return error(res, 400, "sessionId-required");
				if (!goals) return error(res, 503, "goal-unavailable");
				try {
					// 变更类操作需要当前目标 ref（与 PC 端 goal RPC 契约一致：sessionId + ref）
					const current = await goals.get(agent);
					switch (action) {
						case "create": {
							const objective = typeof body.objective === "string" ? body.objective : "";
							if (!objective) return error(res, 400, "objective-required");
							// v2.9.0 review(LOW #17)：maxGoalRounds 校验（1-10000 整数），非法值显式 400 而非转发内核
							const rounds = body.maxGoalRounds;
							if (rounds !== undefined && (!Number.isInteger(rounds) || rounds < 1 || rounds > 10000)) {
								return error(res, 400, "maxGoalRounds-invalid", "maxGoalRounds must be an integer 1-10000");
							}
							await apiRpc("goal.create", {
								sessionId,
								objective,
								...(rounds === undefined ? {} : { maxGoalRounds: rounds }),
							});
							break;
						}
						case "pause":
						case "resume":
						case "complete": {
							if (!current) return error(res, 400, "no-active-goal");
							await apiRpc(`goal.${action}`, {
								sessionId,
								ref: { id: current.id, revision: current.revision },
							});
							break;
						}
						default:
							return error(res, 400, "bad-action");
					}
					sendJson(res, 200, { ok: true });
				} catch (err) {
					return error(res, ...rpcError(err, "goal-failed"));
				}
				return;
			}
			return error(res, 405, "method-not-allowed");
		}

		// ── 合成审批测试端点（v3.1.2 调试）─────────────────────────
		// 与内核完全相同的 Agent 作用域审批瀑布（scopeTarget(agent, agent) + approval/request），
		// 绕过 turn-enclosed 校验（approval.request 要求开轮次），仅为验证
		// 「手机接卡 → 批准/拒绝 → /respond 结算 → 瀑布返回」整条链路，不依赖模型行为。
		if (rest === "/dev/approval-test") {
			if (requirePost(method, res)) return;
			// v3.1.5 S10：合成审批只服务本机验证脚本（保持可用，不加需要用户配置的开关）。
			// 它会把一条伪造的「write 需要审批」推进 live agent 的审批瀑布——对远端客户端
			// 没有任何只读用途，只剩钓鱼/骚扰面。判据用 clientIpOf 而不是裸 socket：
			// 经 LAN 桥进来的请求 socket 也是回环，只有有效来源 IP 才能区分"本机"与"桥后 LAN 设备"。
			if (!isLoopback(clientIpOf(req))) return error(res, 403, "loopback-only", "仅电脑本机可访问");
			const body = await readJson(req, res);
			if (body === undefined) return;
			const agents = ctx.get("agents");
			if (!agents) return error(res, 503, "agents-unavailable");
			const sessionId = typeof body?.sessionId === "string" && body.sessionId !== "" ? body.sessionId : undefined;
			const agent = (sessionId ? agents.get(sessionId) : undefined) ?? firstAgent(agents);
			if (!agent) return error(res, 404, "no-live-agent");
			const synthetic = {
				agent,
				toolName: "write",
				callId: `dev-${Date.now().toString(36)}`,
				reason: "合成测试：验证手机审批卡链路（等待手机批准/拒绝）",
			};
			const outcome = await ctx.waterfall(
				scopeTarget(agent, agent),
				"approval/request",
				synthetic,
				() => Promise.resolve("unavailable"),
			);
			sendJson(res, 200, { ok: true, synthetic: true, outcome });
			return;
		}

		error(res, 404, "not-found");
	};

	// ── 问询/审批 answerer（v3.1.2 → v3.1.3：issue #9 双端呈现 + 可配置策略）────────
	// 0.1.2 移除了 apiProxy（旧帧桥在桌面 2.0.5 下静默失效，手机永远收不到审批卡）；
	// 内核改为 Agent 作用域 Cordis 瀑布：approval/request、user-questions/request
	// 均可由监听方应答（无应答 → unavailable，fail-close）。
	//
	// issue #9（手机 App 在线时桌面端不再弹审批/问询）：v3.1.2 的 answerer 以
	// { prepend: true, global: true } 排在内核"转发桌面 GUI"的监听之前，手机在线即接管
	// 且不调用 next() → 下游转发监听不执行 → PC 端永远不弹，手机独占与桌面呈现互斥。
	// Cordis 瀑布是单链单返回值，一个"监听内联完成"的 answerer 无法两端同显；但 0.1.2
	// 内核的桌面弹卡并不在瀑布监听内联完成：dsh-api-remotes 把瀑布继续转成 typertGateway
	// 的 $events 远程事件——每个 $events 客户端（桌面 GUI 是其一）都收到同一事件副本，
	// 任一客户端先回 $events/result 即结算，其余客户端收 cancel 帧自动收卡
	// （@deepseek-ai/dsh-api-gateway：startRemoteEvent → deliverRemoteEvent →
	// receiveRemoteEventResult/settleRemoteEvent → finishRemoteEvent）。因此瀑布监听者只要
	// 不抢先消费（next() 放行），审批/问询就会广播给桌面 GUI 与本插件各自的 $events
	// 客户端——本插件在 both 模式下再挂一个进程内客户端，即可恢复 v3.1.1 帧桥
	// "两端同显、任一端先答即生效"（另一端的卡由结算 cancel 帧自动收起）。
	//
	// config.approvalMode（schema 见上，配置于 cordis.patch.yml）：
	//   both（默认）—— 桌面 GUI 与手机同时收到待办，先答生效（需网关 $events 通道，
	//     旧宿主自动降级 mobile 并记录日志）；手机在场时超时 fail-close（120s）。
	//   mobile —— v3.1.2 行为：手机在线即由手机独占应答，离线 next() 交桌面 GUI。
	//   desktop —— 一律 next() 交桌面 GUI（手机不弹审批/问询卡），适合常驻电脑前。
	const approvalMode = config.approvalMode ?? "both";
	/** 手机待办超时 fail-close（默认沿用 120s；v3.2.4 / issue #55 起可配）。 */
	const PENDING_TIMEOUT_MS = Math.max(0, Number(config.pendingTimeoutMs ?? DEFAULT_PENDING_TIMEOUT_MS) || 0);
	/**
	 * 手机离线时是否仍由手机侧接管审批/问询（离线不超时方案）。
	 *
	 * `offlineHoldMs > 0` 启用离线接管；0 保留 v3.2.0「离线一律交桌面 GUI」行为。
	 * **启用后不设超时**：`offlineHoldMs` 的数值不再作为等待上限，条目保留到
	 * 结算 / 另一端先答 / Context 释放 / 容量逐出（与 $events 路径一致）。
	 */
	const OFFLINE_TAKEOVER = Math.max(0, Number(config.offlineHoldMs ?? 300_000) || 0) > 0;
	/** 审批/问询推送的宽限期（0 = 立即推）。 */
	const APPROVAL_PUSH_GRACE_MS = Math.max(0, Number(config.pushApprovalGraceMs ?? 5_000) || 0);
	/** 手机离线时是否同时放行桌面 GUI（双端呈现，先答者生效）。 */
	const offlineAlsoDesktop = config.offlineAlsoDesktop !== false;
	const pendingApprovals = new Map(); // phoneApprovalId -> { phoneId, sessionId, rpcId, timer, settle(outcome) }
	const pendingQuestions = new Map(); // phoneQuestionId -> { phoneId, sessionId, rpcId, timer, settle(value) }
	/**
	 * 待答条目的**容量**兜底（离线条目长期保留）。
	 *
	 * 历史：v3.1.4（issue #14）曾用「离线 70 分钟 TTL」在手机离线时到期
	 * **成对删除条目 + 回放帧**（不结算、不通知）。该设计比 DSH 本体激进得多，且
	 * 与本文件回放层当时的 24 小时 TTL 自相矛盾——用户实测「离线 2 小时后
	 * 重连无卡」正是被它清掉的。
	 *
	 * 现语义（跟随本体）：
	 *   - 网关 `pendingRemoteEvents` **无 TTL**（只在 settle/cancel/Context 释放时删）；
	 *   - 内核 `ask_user_question` 超时只是"先返回 pending 结果给模型"，**提问仍有效**；
	 *   - 故本插件也不再设离线 TTL：条目一直保留，直到结算 / 另一端先答 /
	 *     Context 释放 / 插件卸载 / 容量逐出。
	 *
	 * 代价是内存可能长期增长，因此用**容量上限**兜底：超限按插入序逐出最旧，
	 * 且**成对清理条目与回放帧**（issue #14 的教训：只删一个会留下幽灵卡）。
	 */
	const PENDING_ENTRIES_MAX = 200;
	/**
	 * 待答帧的回放存储读写（v3.1.4，issue #14 Bug2）。
	 * 键以 phoneId 为主（与 /respond 结算同源），并兼容 rpcId 形态的旧键；
	 * 写入与清理必须**成对**（报告人提醒：只修写入会出现反复回放的"幽灵审批卡"）。
	 */
	const askReplayKeys = (prefix, entry) =>
		[`${prefix}:${entry.phoneId}`, `${prefix}:${entry.rpcId}`].filter((key) => !key.endsWith(":"));
	const putAskReplay = (prefix, entry, frame) => {
		pendingFrameSet(`${prefix}:${entry.phoneId}`, frame);
		ctx.logger.debug?.(`mobile-remote: ask replay stored kind=${prefix} rpcId=${entry.rpcId} ` +
			`questionId=${frame.questionId ?? ""} sessionId=${entry.sessionId} ` +
			// 补 `connections` ——「存回放那一刻有没有手机连着」是区分
			// 「本就没人在听（等回放）」与「有人在听却没渲染」的关键。
			`connections=${connections.size} pendingFrames=${pendingFrames.size}`);
	};
	const dropAskReplay = (prefix, entry) => {
		for (const key of askReplayKeys(prefix, entry)) pendingFrames.delete(key);
	};
	/**
	 * 容量逐出 / dispose 共用的待答条目收尾策略（评审修正 复检）。
	 *
	 * 两条清理路径必须在「不悬挂本地 waterfall」与「不误结算 `$events` 条目」之间
	 * 保持同一语义，因此收敛到这一个入口：
	 *   - **本地接管条目**（`localTakeover: true`）→ `finishApproval("rejected")` /
	 *     `finishQuestion(UserQuestionError, {reject:true})`：delete / 清回放帧 /
	 *     清 timer / 广播 resolved / settle（agent 能收到终态）；
	 *   - **`$events` 条目** → 结算权属于网关（桌面端仍可能先答）：只 delete +
	 *     清回放帧 + 清 timer + 广播 resolved **撤卡帧**，**绝不调用**
	 *     `entry.settle/reject`（否则会替网关提前终结请求，违反「不改 `$events`
	 *     路径」）。
	 *
	 * @param kind  `"approval"` / `"question"`
	 * @param entry 待收尾条目
	 * @param questionReason 本地问询被拒绝时的 message
	 * @param mapKey Map 键（默认 entry.phoneId；容量逐出传迭代键，防御身份不一致）
	 * @returns 是否已处理（本地 finish* 未命中条目时返回 false，由调用方兜底前进）
	 */
	const retirePendingEntry = (kind, entry, questionReason, mapKey = entry.phoneId) => {
		if (entry.localTakeover === true) {
			return kind === "approval"
				? finishApproval(entry, "rejected")
				: finishQuestion(entry, questionCancelledError(questionReason), { reject: true });
		}
		const map = kind === "approval" ? pendingApprovals : pendingQuestions;
		const prefix = kind === "approval" ? "a" : "q";
		map.delete(mapKey);
		dropAskReplay(prefix, entry);
		if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
		// 手机撤卡帧：形状与 finish* 的 resolved 广播一致；`outcome: "cancelled"`
		// 只影响手机侧展示，不写回网关。
		if (kind === "approval") {
			broadcast({
				type: "mobile/frame",
				frame: { type: "approval/resolved", approvalId: entry.phoneId, rpcId: entry.rpcId, sessionId: entry.sessionId, outcome: "cancelled" },
			});
		} else {
			broadcast({
				type: "mobile/frame",
				frame: { type: "question/resolved", questionRpcId: entry.rpcId, questionId: entry.phoneId, sessionId: entry.sessionId },
			});
		}
		ctx.logger.info?.(
			`mobile-remote: 外部（$events）待答条目撤卡（kind=${kind} key=${mapKey}）：` +
			`不结算，结算权保留给网关`,
		);
		return true;
	};

	/**
	 * 离线条目长期保留：待答条目的**容量**兜底（替代已移除的离线 TTL）。
	 *
	 * 条目不再按时间过期（跟随 DSH 本体：网关 pendingRemoteEvents 无 TTL、
	 * 内核超时后提问仍有效），因此必须有容量上限防止内存无限增长。
	 *
	 * 逐出规则：`Map` 按插入序迭代，超限即删**最旧**的一条；并且
	 * **成对清理条目 + 回放帧**——issue #14 的教训是"只删一个 → 幽灵卡"
	 * （条目没了、帧还在 → 手机每次重连都被回放一张点不动的卡）。
	 *
	 * 收尾语义按来源区分（`retirePendingEntry`）：本地条目原子结算（避免 waterfall
	 * 永久悬挂），`$events` 条目只撤卡、不结算（结算权归网关）。容量上限是长期
	 * 离线条目的**唯一时间外收尾路径**，不能静默丢条目，也不能替网关做决定。
	 *
	 * **所有插入点都要调用**（在线与离线、瀑布与 `$events` 四条路径）：否则在线
	 * 路径在高频审批时仍会无限增长。
	 *
	 * @param kind  `"approval"` / `"question"`，决定清哪张 Map 与回放前缀
	 */
	const evictOldestIfOverCapacity = (kind) => {
		const map = kind === "approval" ? pendingApprovals : pendingQuestions;
		while (map.size > PENDING_ENTRIES_MAX) {
			const oldestKey = map.keys().next().value;
			const entry = map.get(oldestKey);
			ctx.logger.warn?.(
				`mobile-remote: 待答条目超容量逐出（kind=${kind} key=${oldestKey} ` +
				`max=${PENDING_ENTRIES_MAX}）→ 本地条目结算、$events 条目仅撤卡`,
			);
			const handled = retirePendingEntry(
				kind,
				entry,
				"ask_user_question was dropped because too many pending questions",
				oldestKey,
			);
			if (handled) continue;
			// 防御（理论上不可达）：条目身份与 Map 键不一致时 finish* 找不到条目，
			// 结算未发生。此时只能退化为原清理路径，但必须继续前进以避免死循环。
			map.delete(oldestKey);
			if (entry !== undefined) {
				dropAskReplay(kind === "approval" ? "a" : "q", entry);
				if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
			}
			ctx.logger.error?.(
				`mobile-remote: 待答条目逐出结算失败（kind=${kind} key=${oldestKey}），仅清理条目`,
			);
		}
	};
	/** $events 进程内客户端就绪态（both 双端呈现的传输前提；事件按发生时刻实时判定）。 */
	const eventsState = { ready: false, clientId: "", peer: null };
	let eventsAbort = null; // AbortController：插件卸载时断开 $events 流
	const eventsCapable = () => eventsState.ready && eventsAbort !== null && !eventsAbort.signal.aborted;
	/**
	 * v3.1.5（PR #11 P0）：问询取消/超时的稳定 rejection（内核按 UserQuestionError 还原）。
	 * 形状必须能被内核两道解析认下：网关 `parseRemoteEventRejection`
	 * （@deepseek-ai/dsh-api-gateway/lib/index.js:158-166：只允许 name/message + 可选 code/details）
	 * 与 `restoreUserQuestionError`（@deepseek-ai/dsh-user-questions/lib/index.js:26-29：
	 * name === "UserQuestionError" + string message/code）。本地接管路径直接把该 Error 抛给瀑布，
	 * 内核同样按 record 形态还原。
	 */
	const questionCancelledError = (message = "the user cancelled ask_user_question", code = "ASK_CANCELLED") => {
		const error = new Error(message);
		error.name = "UserQuestionError";
		error.code = code;
		return error;
	};
	/** 结算回执：与浏览器 GUI 完全相同的 $events/result 通道（网关 dispatchRpc 拦截解析）。 */
	const postEventsValue = async (eventId, value) => {
		try {
			const gateway = ctx.get("typertGateway");
			if (!gateway || typeof gateway.dispatchRpc !== "function" || !eventsState.clientId) return false;
			const args = { clientId: eventsState.clientId, eventId, outcome: { kind: "result", value } };
			const full = gateway.dispatchRpc.length >= 3
				? await gateway.dispatchRpc("$events/result", { args }, void 0, eventsState.peer)
				: await gateway.dispatchRpc("$events/result", { args });
			if (full?.ok !== true) {
				ctx.logger.warn?.(`mobile-remote: $events/result 结算失败（${eventId} → ${full?.error?.code ?? "unknown"}）`);
				return false;
			}
			return true;
		} catch (err) {
			ctx.logger.warn?.(`mobile-remote: $events/result 结算异常（${eventId}）：${err?.message ?? err}`);
			return false;
		}
	};
	/**
	 * v3.1.5（PR #11 P0）：问询的"取消/超时/对端已答"必须走 rejection，**不能**再送
	 * `{ kind: "result", value: null }`。网关 `parseRemoteEventResult` 接受 null
	 * （@deepseek-ai/dsh-api-gateway/lib/index.js:33-40），此值会原样成为
	 * `ctx.userQuestions.ask()` 的返回值（api-remotes forwardWaterfall 的 result 分支，
	 * 见 lib/index.js:189-195），而 `dsh-user-questions` 对返回值零校验、内核
	 * `dsh-tool-ask-user` 紧接着读 `.answers`（lib/index.js:107）→ 抛 TypeError。
	 * rejected 则由网关还原成 UserQuestionError（ASK_CANCELLED），是内核识别的干净语义。
	 */
	const postEventsRejection = async (eventId, reason) => {
		const name = typeof reason?.name === "string" && reason.name !== "" ? reason.name : "UserQuestionError";
		const message = typeof reason?.message === "string" && reason.message !== ""
			? reason.message
			: "the user cancelled ask_user_question";
		const code = typeof reason?.code === "string" && reason.code !== "" ? reason.code : "ASK_CANCELLED";
		try {
			const gateway = ctx.get("typertGateway");
			if (!gateway || typeof gateway.dispatchRpc !== "function" || !eventsState.clientId) return false;
			const args = { clientId: eventsState.clientId, eventId, outcome: { kind: "rejected", error: { name, message, code } } };
			const full = gateway.dispatchRpc.length >= 3
				? await gateway.dispatchRpc("$events/result", { args }, void 0, eventsState.peer)
				: await gateway.dispatchRpc("$events/result", { args });
			if (full?.ok !== true) {
				ctx.logger.warn?.(`mobile-remote: $events/result 拒绝回执失败（${eventId} → ${full?.error?.code ?? "unknown"}）`);
				return false;
			}
			return true;
		} catch (err) {
			ctx.logger.warn?.(`mobile-remote: $events/result 拒绝回执异常（${eventId}）：${err?.message ?? err}`);
			return false;
		}
	};
	// 结算 = 广播 resolved 帧（其它手机端收卡，v3.1.2 只结算不广播、超时后卡片残留）
	// + 瀑布落值/网关回执。所有路径先删条目再结算 → 幂等（先答/超时/取消/对端结算并发安全）。
	// v3.1.4（issue #14）：**回放存储与条目成对清理**——此前清理只写在旧 apiProxy 通道里，
	// 现代内核下一个都不执行（该通道是死代码）→ 手机重连时会把早已结算的请求当待办回放。
	const finishApproval = (entry, outcome) => {
		if (!pendingApprovals.has(entry.phoneId)) return false;
		pendingApprovals.delete(entry.phoneId);
		dropAskReplay("a", entry);
		if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
		ctx.logger.info?.(`mobile-remote: approval/request 结算（${entry.phoneId} → ${outcome}）`);
		broadcast({ type: "mobile/frame", frame: { type: "approval/resolved", approvalId: entry.phoneId, rpcId: entry.rpcId, sessionId: entry.sessionId, outcome } });
		entry.settle(outcome);
		return true;
	};
	/**
	 * 问询条目结算。`{ reject: true }` 走拒绝路径：远端条目把 reason 发成
	 * `$events/result` 的 `{ kind: "rejected", error }`，本地接管条目直接 reject 瀑布 promise。
	 */
	const finishQuestion = (entry, value, { reject = false } = {}) => {
		if (!pendingQuestions.has(entry.phoneId)) return false;
		pendingQuestions.delete(entry.phoneId);
		dropAskReplay("q", entry);
		if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
		ctx.logger.info?.(`mobile-remote: user-questions/request 结算（${entry.phoneId}${reject ? "，拒绝" : ""}）`);
		broadcast({ type: "mobile/frame", frame: { type: "question/resolved", questionRpcId: entry.rpcId, questionId: entry.phoneId, sessionId: entry.sessionId } });
		if (reject) {
			// 本地接管条目一定有 reject（见 holdQuestion）；远端条目由 postEventsRejection 兜底
			if (typeof entry.reject === "function") entry.reject(value);
			else void postEventsRejection(entry.rpcId, value);
		} else {
			entry.settle(value);
		}
		return true;
	};
	const armTimeout = (entry, onFire) => {
		const timer = setTimeout(onFire, entry.holdMs ?? PENDING_TIMEOUT_MS);
		timer.unref?.();
		entry.timer = timer;
	};
	// 离线条目长期保留：**已移除** `armOfflineReap`（原 70 分钟离线回收定时器）。
	// 见 `PENDING_ENTRIES_MAX` 处的说明：离线条目改为跟随 DSH 本体语义长期保留，
	// 由容量上限兜底；在线分支仍用 `armTimeout`（不结算的"只清理"语义已不再需要）。
	const notifyAsk = (sessionId, req) =>
		notifyNeedsAnswer(sessionId, `审批请求：${typeof req?.toolName === "string" && req.toolName ? req.toolName : "工具"} 需要授权`);
	const notifyQuestion = (sessionId) => notifyNeedsAnswer(sessionId, "agent 正在等待你的回答");

	// 手机独占接管（mobile 模式 / both 无网关降级）：挂起瀑布，手机 /respond 结算，
	// 超时 fail-close。
	// v3.1.5（PR #11 P0）：rpcId 由空串改为 phoneKey。App 端只会回传帧里的 rpcId
	// （dsh-mobile-app/lib/api.dart 的 respond 契约只有 rpcId/approvalId/sessionId），
	// 旧值空串让服务端只能靠 `find(e => e.rpcId === "")` 命中"第一个"条目——
	// 多会话并发接管时会张冠李戴。
	const holdApproval = (req, sessionId) => {
		// R16：审批身份必须标识**这一次审批请求**，callId 只作关联。同一工具在
		// pre-execute 与工具体内 sandbox escalation 会复用 callId；若用 sessionId:callId
		// 作身份，App 会把第二次新审批误当成已解决请求重放而永久静默。
		// 因此每次实际请求生成唯一 approvalId；断线重连回放同一 entry 时 id 不变。
		const callRef = typeof req?.callId === "string" && req.callId !== ""
			? req.callId
			: Date.now().toString(36);
		const phoneKey = `${sessionId}:${callRef}:${randomUUID()}`;
		const phoneOnline = livePhoneConnections() > 0;
		// 离线不超时方案：离线接管**不挂超时**（与 $events 路径一致）。
		const holdMs = phoneOnline ? PENDING_TIMEOUT_MS : null;
		ctx.logger.info?.(`mobile-remote: approval/request 手机接管（${sessionId} tool=${req?.toolName}${phoneOnline ? "" : "，离线：不设超时，等待结算/容量逐出"}）`);
		// v3.3.0：改为先建 Promise 再建条目，便于双端竞速时由调用方拿到 entry 收卡
		let resolveHeld;
		const held = new Promise((resolve) => { resolveHeld = resolve; });
		const entry = {
			phoneId: phoneKey, sessionId, rpcId: phoneKey, timer: null, holdMs, settle: resolveHeld,
			// 评审修正：显式标记**本地接管**条目——dispose 只结算这一类；
			// `$events` 条目结算权属于网关，不能在插件卸载时误 rejected。
			localTakeover: true,
			// 跨路径去重的内容判据（见 `findTwinApproval`）。
			// `reason` 参与比对是刻意的：R16 里同一 callId 的第二次 sandbox escalation
			// 只因 `reason` 不同就必须算作**两次不同审批**，不能被去重吞掉。
			toolName: req?.toolName, callId: req?.callId, reason: req?.reason,
		};
		pendingApprovals.set(phoneKey, entry);
		// 离线条目长期保留：所有插入点都做容量兜底（不只在离线分支）。
		evictOldestIfOverCapacity("approval");
		if (phoneOnline) {
			armTimeout(entry, () => {
				// 手机超时未应答：按「超时自动拒绝」结算（rejected），而非 unavailable——前者用户看得到「被拒绝」，后者只显示「没有答复」
				ctx.logger.warn?.(`mobile-remote: approval/request 手机超时未应答 → rejected（超时自动拒绝）（${phoneKey}）`);
				finishApproval(entry, "rejected");
			});
		}
		const requested = {
			type: "approval/requested", rpcId: entry.rpcId, sessionId, approvalId: phoneKey,
			toolName: req?.toolName, callId: req?.callId, reason: req?.reason,
		};
		// v3.1.4（issue #14）：接管期间手机断线重连也能拿回卡片（与 $events 路径同一契约）
		putAskReplay("a", entry, requested);
		broadcast({ type: "mobile/frame", frame: requested });
		notifyAskDeferred(sessionId, () => pendingApprovals.has(phoneKey), () => notifyAsk(sessionId, req));
		return { held, entry };
	};
	const holdQuestion = (req, sessionId) => {
		// 评审修正：必须带随机后缀。同一 session 的两条**不同内容**问询在同一毫秒
		// 进入时，仅用时间戳会让第二个 `map.set` 覆盖第一个条目与回放帧；第一个 held
		// Promise 失去索引（离线又无 timer），容量逐出/dispose 都找不到它 → 永久悬挂。
		// 与 holdApproval 的 `randomUUID()` 身份策略保持一致。
		const phoneKey = `${sessionId}:${Date.now().toString(36)}:${randomUUID()}`;
		const phoneOnline = livePhoneConnections() > 0;
		// 离线不超时方案：离线接管**不挂超时**（不 arm 任何定时器）。
		const holdMs = phoneOnline ? PENDING_TIMEOUT_MS : null;
		ctx.logger.info?.(`mobile-remote: user-questions/request 手机接管（${sessionId}${phoneOnline ? "" : "，离线：不设超时，等待结算/容量逐出"}）`);
		ctx.logger.debug?.(`mobile-remote: question requested source=mobile-takeover sessionId=${sessionId} ` +
			`phoneOnline=${phoneOnline} pendingQuestions=${pendingQuestions.size} pendingFrames=${pendingFrames.size}`);
		// v3.1.5（PR #11 P0）：rpcId = phoneKey（见 holdApproval 同名说明）；
		// 同时补 reject —— 取消/超时走 UserQuestionError 拒绝，不再 resolve(null)
		// （null 会让内核 dsh-tool-ask-user 读 .answers 抛 TypeError）。
		let resolveHeld;
		let rejectHeld;
		const held = new Promise((resolve, reject) => { resolveHeld = resolve; rejectHeld = reject; });
		const entry = {
			phoneId: phoneKey, sessionId, rpcId: phoneKey, timer: null, holdMs,
			// questions 必须随条目保存：/respond 的答案校验（validateQuestionAnswers）
			// 要拿原始提问核对选项/单选多选，缺失会让所有应答被判非法 400
			questions: Array.isArray(req?.questions) ? req.questions : [],
			settle: (value) => { resolveHeld(value); return true; },
			reject: (reason) => { rejectHeld(reason); return true; },
			// 评审修正：同上，dispose 只结算本地接管条目。
			localTakeover: true,
		};
		pendingQuestions.set(phoneKey, entry);
		// 离线条目长期保留：所有插入点都做容量兜底（不只在离线分支）。
		evictOldestIfOverCapacity("question");
		if (phoneOnline) {
			armTimeout(entry, () => {
				ctx.logger.warn?.(`mobile-remote: user-questions/request 手机超时未应答 → 取消（${phoneKey}）`);
				finishQuestion(entry, questionCancelledError("ask_user_question timed out before the user answered"), { reject: true });
			});
		}
		const requested = {
			type: "question/requested", rpcId: entry.rpcId, sessionId, questionId: phoneKey,
			// 内核瀑布值为顶层 questions（userQuestions.ask 传 {questions, agent, signal}，
			// GUI 端 $on 同样读 request.questions）；v3.1.2 误用 req.request.questions
			// → 手机端广播空问题列表（手机问询不可用的遗留根因之一，真机验证发现）
			questions: req?.questions ?? [],
		};
		putAskReplay("q", entry, requested); // v3.1.4：同上，断线重连可回放
		broadcast({ type: "mobile/frame", frame: requested });
		notifyAskDeferred(sessionId, () => pendingQuestions.has(phoneKey), () => notifyQuestion(sessionId));
		return { held, entry };
	};

	// ── 两条建卡路径的**跨路径去重** ──────────────────────────────
	//
	// 本插件接管一次提问有两条路径，且它们的条目身份**形态不同**：
	//   ① 瀑布路径 `holdQuestion`：`${sessionId}:${Date.now().toString(36)}`（每次接管新键）
	//   ② `$events` 路径 `onEventsWaterfall`：`${sessionId}:${eventId}`（eventId 稳定）
	//
	// 两条路径**互不去重**，而同一次逻辑提问可能被两条路径各命中一次。可达路径
	// （不是假想，见 `dsh-api-gateway/lib/index.js`）：
	//   - 提问发生在 `$events` 尚未就绪时 → ① 接管并（both 下）`next()` 放行
	//     → 网关 `startRemoteEvent()` 把该请求挂进 `pendingRemoteEvents`；
	//   - 稍后插件的 `$events` 客户端注册成功 → 网关在**新客户端注册时重推所有 pending**
	//     （同文件 `:1045`）→ ② 又建一个条目。
	//   - 结果：手机收到两张卡、宿主有两个条目；`/respond` 只结算其中一个 → 另一张成幽灵卡。
	//
	// 修法：**只针对“同一次逻辑请求”做跨路径去重**，不是“同 session 只留一个”。
	//
	// 关键约束（评审 R16，`test/host-compat-021.test.mjs` / `offline-approval-dual.test.mjs`
	// 明确钉住）：同一个 `callId` 上的**两次不同审批**（如 pre-execute 与工具体内
	// sandbox escalation）必须各自建条目、各自有独立身份；同一 `eventId` 的重放才去重。
	// 因此**不能**用“同 session 已有待答就跳过”去做仲裁——那会把 R16 的真实第二条审批吞掉。
	//
	// 同一路网关事件只按 eventId 去重。缺少共同 ID 的本地瀑布请求才按内容比对：
	//   - 问询：同 session 且 `questions` 结构相同（JSON 相等）的未结算条目 = 同一次逻辑提问；
	//   - 审批：同 session 且 `toolName` + `callId` + `reason` 都相同的未结算条目。
	//     注意 R16 的第二条审批 `reason` 不同（"sandbox escalation"），所以不会被误并。
	// 只有“两条路径都看到同一次请求”才会命中；两次真实的新请求仍各建一张卡。
	//
	// 该判据保守、可解释，且不依赖 `Date.now()` 那种不可复现的身份。
	// 命中时按 `跨路径去重` 记 info 日志，便于现场取证。
	const sameJson = (a, b) => {
		try { return JSON.stringify(a ?? null) === JSON.stringify(b ?? null); } catch { return false; }
	};

	/**
	 * 找“同一次逻辑问询”的跨路径孪生条目。
	 *
	 * `$events` 路径已在上面按 `sessionId:eventId` 精确去重；这里额外处理
	 * **瀑布路径先建、`$events` 后到**（以及反向）时两条路径身份形态不同导致的重复。
	 */
	const findTwinQuestion = (sessionId, questions, fromEvents = false) => {
		for (const entry of pendingQuestions.values()) {
			if (fromEvents && entry.fromEvents) continue;
			if (entry.sessionId !== sessionId) continue;
			if (!sameJson(entry.questions, questions)) continue;
			return entry;
		}
		return null;
	};

	/** 找“同一次逻辑审批”的跨路径孪生条目（`reason` 不同即视为不同审批，见 R16）。 */
	const findTwinApproval = (sessionId, request, fromEvents = false) => {
		for (const entry of pendingApprovals.values()) {
			if (fromEvents && entry.fromEvents) continue;
			if (entry.sessionId !== sessionId) continue;
			if (entry.toolName !== request?.toolName) continue;
			if (entry.callId !== request?.callId) continue;
			if (entry.reason !== request?.reason) continue;
			return entry;
		}
		return null;
	};

	// $events 事件处理：瀑布经内核转发到达网关后才投给本客户端。
	// v3.1.4（issue #14 Bug1+Bug2）：**不再因手机离线而早退**——旧行为
	// `if (connections.size === 0) return;` 同时造成两件事：
	//   ① needs-answer 推送挂在本函数上 → App 关闭/被杀时永远收不到"需要你回答"
	//      （报告人 12 小时 ntfy 历史 0 条即此，而不是他推测的"推送挂在 apiProxy 上"）；
	//   ② 待答条目与回放帧都不建 → 手机事后打开既没有卡可显示、/respond 也无条目可结算。
	// 现在：无论手机是否在线都建条目 + 写回放存储；**只在手机在线时** arm fail-close 超时
	// （离线时由桌面端独自处理，不能被手机侧 120s 超时误杀）。离线条目**不设 TTL**
	// （离线条目长期保留：跟随本体语义，等手机回来补答），仅受 `PENDING_ENTRIES_MAX` 容量兜底。
	const onEventsWaterfall = (frame) => {
		const phoneOnline = livePhoneConnections() > 0;
		// `$events` 帧只带 agentId 字符串，而 agentId 与 sessionId 不是同一标识
		// （`session:` 前缀 / 子代理场景）。这里与 agentSessionId() 同规则去掉前缀：
		// 否则手机端按 session 过滤时整帧丢失，跨路径去重也匹配不上瀑布路径的
		// `req.agent.session.id`。没有前缀时行为不变。
		const rawAgentId = typeof frame.agentId === "string" ? frame.agentId : "";
		const sessionId = rawAgentId.replace(/^session:/, "");
		const eventId = typeof frame.eventId === "string" && frame.eventId !== "" ? frame.eventId : "";
		if (!sessionId || !eventId) return;
		const request = frame.request ?? {};
		if (frame.event === "approval/request") {
			// R16：$events 路径的身份必须标识**这一次实际审批请求**，callId 只作
			// 关联（同一工具 pre-execute 与 sandbox escalation 会复用同一个 callId）。
			// eventId 每次实际请求唯一，且宿主断线重放同一事件时保持不变——既不会让第二次
			// 新审批被第一次的 resolved 身份拦截，又保留重放去重（下面的 has()）。
			const phoneKey = `${sessionId}:${eventId}`;
			if (pendingApprovals.has(phoneKey)) return;
			// 跨路径去重。**只**合并“同一次逻辑审批”（toolName+callId+reason 全同），
			// 不能按 session 一刀切——R16 要求同一 callId 的第二次 escalation 单独建卡。
			const twinApproval = findTwinApproval(sessionId, request, true);
			if (twinApproval !== null) {
				ctx.logger.info?.(`mobile-remote: approval/request 跨路径去重：session=${sessionId} ` +
					`eventId=${eventId} 与已有待答 ${twinApproval.phoneId} 是同一次审批 → 不重复建卡`);
				return;
			}
			ctx.logger.info?.(`mobile-remote: approval/request 双端呈现（${sessionId} tool=${request?.toolName}${phoneOnline ? "" : "，手机离线→记账待回放"}）`);
			const entry = {
				phoneId: phoneKey, sessionId, rpcId: eventId, timer: null, fromEvents: true,
				settle: (outcome) => void postEventsValue(eventId, outcome),
				// 与瀑布路径条目同形的内容判据，供反向去重（`findTwinApproval`）比对。
				toolName: request?.toolName, callId: request?.callId, reason: request?.reason,
			};
			pendingApprovals.set(phoneKey, entry);
			// 离线条目长期保留：所有插入点都做容量兜底。
			evictOldestIfOverCapacity("approval");
			const requested = {
				type: "approval/requested", rpcId: eventId, sessionId, approvalId: phoneKey,
				toolName: request?.toolName, callId: request?.callId, reason: request?.reason,
			};
			putAskReplay("a", entry, requested); // 离线期间挂起 → 手机重连时由 connect() 回放
			if (phoneOnline) {
				armTimeout(entry, () => {
					// 手机在场但两端均未应答：fail-close（与 mobile 接管语义一致；另一端
					// 超时前先答则本端已由 cancel 帧收卡，此回调因条目删除而失效）
					ctx.logger.warn?.(`mobile-remote: approval/request 双端待办超时 → rejected（超时自动拒绝）（${phoneKey}）`);
					finishApproval(entry, "rejected");
				});
			}
			// 离线条目长期保留：离线不再 arm 回收定时器（条目长期保留，等手机回来补答）。
			// 容量兜底已在插入点统一处理，这里无需额外动作。
			broadcast({ type: "mobile/frame", frame: requested });
			// 推送与手机是否在线无关：App 关闭时这是**唯一**的提醒通道（issue #14 Bug1）。
			// 宽限期：桌面先答/自动批准时不该再响一次。
			notifyAskDeferred(sessionId, () => pendingApprovals.has(phoneKey), () => notifyAsk(sessionId, request));
			return;
		}
		if (frame.event === "user-questions/request") {
			// 评审 WARNING 2：身份必须**稳定**（用 eventId，它同时是本条的 rpcId），
			// 不能用时间戳——宿主在新连接建立时会重放尚未结算的事件，时间戳身份会让
			// 同一次回放生成第二个待办；下面的 has() 守卫原本就存在，却因 key 每次都变
			// 而永不触发。稳定身份同时保证定时器与回放帧被复用，而不是各来一份。
			const phoneKey = `${sessionId}:${eventId}`;
			if (pendingQuestions.has(phoneKey)) return;
			// 跨路径去重。**只**合并 `questions` 结构相同的条目（= 同一次提问）。
			// 典型来源：本插件瀑布路径刚接管过同一次提问，随后网关在新客户端注册时把该
			// pending 重推过来。这里保留**已有**条目：它 bound 到内核瀑布 promise、
			// 有自己的超时与回放帧，替换会让那条 promise 失去结算通路。
			const twin = findTwinQuestion(sessionId, request?.questions, true);
			if (twin !== null) {
				ctx.logger.info?.(`mobile-remote: user-questions/request 跨路径去重：session=${sessionId} ` +
					`eventId=${eventId} 与已有待答 ${twin.phoneId} 是同一次提问 → 不重复建卡`);
				return;
			}
			ctx.logger.info?.(`mobile-remote: user-questions/request 双端呈现（${sessionId}${phoneOnline ? "" : "，手机离线→记账待回放"}）`);
			const entry = {
				phoneId: phoneKey, sessionId, rpcId: eventId, timer: null, fromEvents: true,
				// questions 随条目保存（/respond 校验用；网关投影后的 request 为顶层 questions）
				questions: Array.isArray(request?.questions) ? request.questions : [],
				settle: (value) => void postEventsValue(eventId, value),
				// v3.1.5（PR #11 P0）：取消/超时走 rejection（value:null 会让内核 TypeError）
				reject: (reason) => void postEventsRejection(eventId, reason),
			};
			pendingQuestions.set(phoneKey, entry);
			// 离线条目长期保留：所有插入点都做容量兜底。
			evictOldestIfOverCapacity("question");
			const requested = {
				type: "question/requested", rpcId: eventId, sessionId, questionId: phoneKey,
				// 网关投影后的 request 为顶层 questions（projectRemoteEventRequest 只剥
				// agent/signal；GUI $on 亦读 request.questions）
				questions: request?.questions ?? [],
			};
			putAskReplay("q", entry, requested);
			if (phoneOnline) {
				armTimeout(entry, () => {
					ctx.logger.warn?.(`mobile-remote: user-questions/request 双端待办超时 → 取消（${phoneKey}）`);
					finishQuestion(entry, questionCancelledError("ask_user_question timed out before the user answered"), { reject: true });
				});
			}
			// 离线条目长期保留：同上，离线不设 TTL（跟随本体语义），容量兜底在插入点统一处理。
			broadcast({ type: "mobile/frame", frame: requested });
			notifyAskDeferred(sessionId, () => pendingQuestions.has(phoneKey), () => notifyQuestion(sessionId));
			return;
		}
	};
	const onEventsCancel = (frame) => {
		// 另一客户端（桌面 GUI 等）已先答 / 请求被中止：结算网关会广播 cancel 帧 →
		// 本端条目收卡（手机端同步消失）。settle 的 $events/result 回执落在已结算的
		// 事件上会被网关忽略（pending 已移除），无副作用。
		const eventId = typeof frame.eventId === "string" ? frame.eventId : "";
		if (!eventId) return;
		for (const entry of pendingApprovals.values()) {
			if (entry.rpcId === eventId) {
				ctx.logger.info?.(`mobile-remote: approval/request 已被另一端处理（${entry.phoneId}）→ 手机收卡`);
				finishApproval(entry, "cancelled");
			}
		}
		for (const entry of pendingQuestions.values()) {
			if (entry.rpcId === eventId) {
				ctx.logger.info?.(`mobile-remote: user-questions/request 已被另一端处理（${entry.phoneId}）→ 手机收卡`);
				// v3.1.5（PR #11 P0）：对端已结算时本端只是收卡，但同样**不送 value:null**
				// ——统一走 rejection（落在已结算事件上会被网关忽略，无副作用）
				finishQuestion(entry, questionCancelledError(), { reject: true });
			}
		}
	};

	ctx.effect(() => {
		// both 模式：挂进程内 $events 客户端（异步就绪；就绪前瀑布按 mobile 语义工作，
		// 就绪后自动切换双端呈现——监听者按事件发生时刻的 eventsCapable() 实时判定）。
		if (approvalMode === "both") {
			const controller = new AbortController();
			eventsAbort = controller;
			(async () => {
				let gateway;
				try {
					gateway = ctx.get("typertGateway");
				} catch {
					gateway = void 0;
				}
				if (!gateway || typeof gateway.openWireStream !== "function") {
					ctx.logger.info?.("mobile-remote: approvalMode=both 但宿主无 typertGateway → 按 mobile 语义降级");
					return;
				}
				// 内核 dsh-api-remotes 可能晚于本插件注册 $events 事件源（插件加载序不定）——
				// 就绪前的打开失败做有界重试（≈15s）。
				// v3.1.6(issue #19)：**就绪后断开改为退避重连**。原实现"就绪后一旦断开即永久放弃"，
				// 使 approvalMode=both 在首次断流后永久退化为手机独占，直到重启宿主——而桌面 GUI
				// 每次开关浏览器都会断流，实践中等于"该模式只在宿主刚启动的那段时间有效"。
				// 现语义：就绪前失败 = 事件源尚未注册（有界重试）；就绪后断开 = 瞬时断开（无限退避重连，
				// 只有插件卸载才停止）。退避与重试计数在**重新就绪后复位**。
				const READY_RETRY_MAX = 6;
				const RECONNECT_BASE_MS = 3000;
				const RECONNECT_MAX_MS = 60_000;
				// 退避等待：可被卸载中止，且**完成与取消两条路径都清理**定时器与监听器。
				// 只挂 `{ once: true }` 不够——定时器自然结束时监听器不会被移除，反复重连会
				// 持续泄漏监听器与闭包，且修复为无限重连后这种累积没有上界（评审 WARNING 4）。
				const sleepAbortable = (ms) => new Promise((resolve) => {
					const signal = controller.signal;
					if (signal.aborted) return resolve();
					let settled = false;
					const finish = () => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						signal.removeEventListener("abort", finish);
						resolve();
					};
					const timer = setTimeout(finish, ms);
					signal.addEventListener("abort", finish);
				});
				let lastErr;
				let notReadyAttempts = 0;
				let reconnectDelay = RECONNECT_BASE_MS;
				// 「当前连接是否就绪」与「是否曾经就绪」必须分开记录（评审 BLOCKING 1）。
				// 若沿用每轮开始前的快照判断：首轮连接在循环内部收到 ready 后即断流时，
				// 快照仍为 false → 被误判为「从未就绪」走有界重试，最终耗尽次数退出，
				// 于是「就绪后无限退避重连」根本无法兑现。everReady 单向置位：
				// 一旦就绪过，之后**任何**断流都只走退避重连，直到插件卸载。
				let everReady = false;
				while (!controller.signal.aborted) {
					try {
						// 0.2.x：openWireStream(endpoint, payload, uplink, peer, signal, control, uplinkWindow)
						// 旧宿主只有 (endpoint, payload, signal)。uplink 必须是异步迭代器
						// （宿主会对它调用 return()），$events 分支里只被释放、不被消费。
						const peer = gatewayPeer();
						const emptyUplink = (async function* emptyUplink() {})();
						const stream = gateway.openWireStream.length >= 6
							? await gateway.openWireStream("$events", { args: {} }, emptyUplink, peer, controller.signal, new AbortController())
							: await gateway.openWireStream("$events", { args: {} }, controller.signal);
						eventsState.peer = peer;
						for await (const frame of stream) {
							try {
								if (frame?.type === "ready" && typeof frame.clientId === "string" && frame.clientId !== "") {
									eventsState.clientId = frame.clientId;
									if (!eventsState.ready) {
										eventsState.ready = true;
										everReady = true; // 单向置位：此后再断流不会退回有界重试
										// 重新就绪 → 退避与重试计数复位（长连接断开后不该从 60s 起步）
										reconnectDelay = RECONNECT_BASE_MS;
										notReadyAttempts = 0;
										ctx.logger.info?.("mobile-remote: approvalMode=both → $events 双端呈现就绪（桌面 GUI 与手机同卡，先答生效）");
									}
								} else if (frame?.type === "waterfall" && eventsState.ready) {
									onEventsWaterfall(frame);
								} else if (frame?.type === "cancel" && eventsState.ready) {
									onEventsCancel(frame);
								}
							} catch (err) {
								ctx.logger.warn?.(`mobile-remote: $events 帧处理失败（${frame?.type ?? "?"}）：${err?.message ?? err}`);
							}
						}
						// 流正常结束（宿主/网关主动关闭）：与抛错同等对待，落到下方重连分支
						if (!controller.signal.aborted) lastErr = new Error("event stream ended by host");
					} catch (err) {
						lastErr = err;
					}
					if (controller.signal.aborted) return;
					// 任何断流都**立即**清空当前就绪态：断开期间瀑布要按 mobile 语义工作，
					// 诊断的 remoteEvents 也不得继续报告「通道可用」（评审 BLOCKING 1 后半句）。
					eventsState.ready = false;
					eventsState.clientId = "";
					if (everReady) {
						// 曾经就绪过 → 无限退避重连，只有插件卸载才停止
						ctx.logger.warn?.(`mobile-remote: $events 流断开（${lastErr?.message ?? lastErr}）→ ${Math.round(reconnectDelay / 1000)}s 后重连`);
						await sleepAbortable(reconnectDelay);
						reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
						continue;
					}
					// 从未就绪 → 有界启动重试（宿主事件源可能晚于本插件注册）
					notReadyAttempts += 1;
					if (notReadyAttempts >= READY_RETRY_MAX) break;
					await sleepAbortable(1000 * notReadyAttempts); // 1s/2s/3s/4s/5s
				}
				ctx.logger.info?.(`mobile-remote: approvalMode=both 但 $events 通道不可用（${lastErr?.message ?? lastErr}）→ 按 mobile 语义降级`);
			})();
		}
		// global:true —— 审批瀑布从 user-approval 服务自身 fiber 分发且带 agent 作用域过滤器
		// （cordis dispatch: hook.global || filter.call(agent, hook.ctx)）；非 global 的根监听不会入选
		// （这正是"两端都没弹卡、请求悬挂"的根因）。prepend:true 排在内核转发监听之前——
		// 是否抢先消费即 issue #9 的开关点：mobile（含 both 降级）手机在线即接管；
		// both 就绪 / desktop 一律 next() 放行内核转发（桌面弹卡），手机卡由 $events 补发。
		// 双端策略：approvalMode=both → 始终两端同显、先答生效（$events 不可用时用 hold+next 竞速复现）；
		// mobile → 手机在线即独占；离线时按 offlineAlsoDesktop 决定是否带桌面兜底。
		const dualRoute = (hold, next, onDownstream) => {
			const downstream = Promise.resolve().then(() => next());
			return Promise.race([hold, downstream]).then(
				(winner) => {
					// 下游抢答但结果是 `unavailable`（没有任何桌面 $events 客户端 / 转发通道超时）：
					// **不能**当成先答——手机侧卡片已经建好，用户可能正要作答。保留条目，
					// 等手机 /respond 或 hold 自己的 fail-close 超时给出最终结果
					// （真机验收 issue #46 时发现）。
					if (winner === "unavailable") return hold;
					// 真答复（桌面先答）/ 手机先答 / 取消：按先答生效，另一端收卡
					onDownstream();
					return winner;
				},
				(err) => {
					onDownstream();
					throw err;
				},
			);
		};
		const offApproval = ctx.on("approval/request", (req, next) => {
			const phoneOnline = livePhoneConnections() > 0;
			const mobileHold = approvalMode !== "desktop" && !eventsCapable() && (phoneOnline || OFFLINE_TAKEOVER);
			const sessionId = mobileHold ? (req?.agent?.session?.id ?? "") : "";
			if (!mobileHold || !sessionId) {
				ctx.logger.info?.("mobile-remote: approval/request 放行内核转发（桌面 GUI 弹卡）");
				return next();
			}
			// 跨路径去重的另一半。`$events` 路径已先为**同一次审批**建卡时不再建第二个。
			const twinApprovalHold = findTwinApproval(sessionId, req);
			if (twinApprovalHold !== null) {
				ctx.logger.info?.(`mobile-remote: approval/request 跨路径去重：session=${sessionId} ` +
					`与已有待答 ${twinApprovalHold.phoneId} 是同一次审批 → 不重复建卡（放行内核）`);
				return next();
			}
			const { held, entry } = holdApproval(req, sessionId);
			// both 的语义就是「两端同显、先答生效」。$events 不可用时用 hold + next 竞速在本地复现；
			// mobile 保持手机独占；离线场景由 offlineAlsoDesktop 决定是否带上桌面。
			const wantDual = approvalMode === "both" || (!phoneOnline && offlineAlsoDesktop);
			if (!wantDual) return held;
			ctx.logger.info?.(`mobile-remote: approval/request 双端呈现（${phoneOnline ? "手机在线" : "手机离线，桌面兜底"}），先答生效`);
			return dualRoute(held, next, () => finishApproval(entry, "cancelled"));
		}, { prepend: true, global: true });
		const offQuestion = ctx.on("user-questions/request", (req, next) => {
			const phoneOnline = livePhoneConnections() > 0;
			const mobileHold = approvalMode !== "desktop" && !eventsCapable() && (phoneOnline || OFFLINE_TAKEOVER);
			const sessionId = mobileHold ? (req?.agent?.session?.id ?? "") : "";
			if (!mobileHold || !sessionId) {
				ctx.logger.info?.("mobile-remote: user-questions/request 放行内核转发（桌面 GUI 弹卡）");
				return next();
			}
			// 跨路径去重的另一半。同 session 已有未结算问询（典型：`$events` 路径先建了
			// 卡片，随后断流 → ready 翻 false → 同一提问再次走到瀑布路径）→ 不再建第二个条目。
			// 直接返回已有条目对应的 hold promise 不可能（它属于另一条路径的闭包），
			// 因此这里**只放行内核**：桌面照常弹卡，手机侧沿用既有条目，不会多出一张。
			const twin = findTwinQuestion(sessionId, req?.questions);
			if (twin !== null) {
				ctx.logger.info?.(`mobile-remote: user-questions/request 跨路径去重：session=${sessionId} ` +
					`与已有待答 ${twin.phoneId} 是同一次提问 → 不重复建卡（放行内核）`);
				return next();
			}
			const { held, entry } = holdQuestion(req, sessionId);
			const wantDual = approvalMode === "both" || (!phoneOnline && offlineAlsoDesktop);
			if (!wantDual) return held;
			ctx.logger.info?.(`mobile-remote: user-questions/request 双端呈现（${phoneOnline ? "手机在线" : "手机离线，桌面兜底"}），先答生效`);
			// 桌面先答时 held 会被 reject：挂一个空 catch，避免"未处理的 rejection"
			held.catch(() => void 0);
			return dualRoute(held, next, () => finishQuestion(entry, questionCancelledError("another client answered the question"), { reject: true }));
		}, { prepend: true, global: true });
		return () => {
			offApproval?.();
			offQuestion?.();
			eventsAbort?.abort();
			eventsAbort = null;
			eventsState.ready = false;
			eventsState.clientId = "";
			eventsState.peer = null;
			// 评审修正：dispose 必须**结算本地接管的 waterfall promise**，否则插件
			// 禁用/重载而宿主进程仍在时 agent 永久悬挂（手机侧也已无卡可答）。
			// 与容量逐出共用 `retirePendingEntry`：本地条目结算、`$events` 条目只撤卡
			// （结算权在网关，误 rejected 会把仍可由桌面处理的请求提前终结）。
			const disposeQuestionReason = "ask_user_question was cancelled because the mobile-remote plugin was unloaded";
			for (const [key, entry] of [...pendingApprovals.entries()]) {
				retirePendingEntry("approval", entry, disposeQuestionReason, key);
			}
			for (const [key, entry] of [...pendingQuestions.entries()]) {
				retirePendingEntry("question", entry, disposeQuestionReason, key);
			}
			pendingApprovals.clear();
			pendingQuestions.clear();
		};
	});

	// ── 挂载与清理 ──────────────────────────────────────────────
	ctx.effect(() => {
		gitRead.start();
		// 已读集合：文件持久化（不再注册 settings 命名空间）
		loadReadIds();
		// 会话活跃时间 + 归档清单
		loadMetaFiles();
		// v3.1.6（issue #14）：最新消息时间表（会话列表排序真源）
		loadMessageTimes();
		// v3.0.0（方案 A）：移动端持存排队消息（插件重启不丢，agent 空闲后释放）
		loadHeld();
		loadReceipts();
		// ── v3.1.6(issue #19)：旧代 apiProxy 帧桥整块删除 ──────────────────────
		// 该服务自 0.1.2-rc.1 起已从内核移除（0.1.5 与 0.2.0 内核树内均 0 命中，
		// 本仓 CHANGELOG 亦有记载）。保留它只有一个效果：让读者以为存在一条可用的
		// 旧代降级通道。问询/审批的现行路径是 approval/request 与 user-questions/request
		// 两个**瀑布**（见下方 waterfall 注册），与 apiProxy 无关。
		// ── LAN 桥（v2.9.0）━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
		// 桌面版（dsh-plugin-desktop）强制 webserver 只听 127.0.0.1（DesktopWebServer 构造器
		// 对非回环 host 直接 throw，用户 patch 也覆盖不了），手机无法直连 → 插件在 DSH 进程内
		// 自建 HTTP 监听，把 `${basePath}` 前缀请求**流式**转发到回环 webserver（SSE 长连可透传）。
		// 安全边界：①只转发移动端面；②`/api` 网关（桌面 GUI 内部 RPC）、`qr-config`、`qr.png`
		// （含 token / 仅本机语义）一律不转发；③未配置 authToken 拒绝启动（LAN 暴露必须强口令）；
		// ④Host 头重写为回环信任值 → 下游 hostAllowed 自然放行，真实鉴权仍由 token 把关。
		if (lanEnabled) {
			if (!authEnabled) {
				ctx.logger.warn(
					"mobile-remote: lanBridge 已启用但未配置 authToken —— 拒绝启动（LAN 暴露必须强口令，见 docs/04-security.md）"
				);
			} else if (config.authToken.length < 16) {
				// v2.9.0 review(B6)：LAN 暴露必须 ≥16 字符强口令（与 docs/04-security §2.1 承诺一致）；
				// 不做 schema min() 以免破坏既有用户加载——仅桥路径强制
				ctx.logger.warn(
					"mobile-remote: lanBridge 已启用但 authToken 短于 16 字符 —— 拒绝启动（LAN 暴露必须 ≥16 字符强随机口令）"
				);
			} else {
				try {
					lanServer = createHttpServer((req, res) => {
						lanBridgeSockets.add(req.socket);
						res.on("close", () => lanBridgeSockets.delete(req.socket));
						// v3.1.5 S2：解析请求目标，只用 pathname+search 构造上游请求。
						// 此前是把 `req.url` 原样拼进 `http://127.0.0.1:<port>`——absolute-form 请求目标
						// （`GET http://evil/m/api/x HTTP/1.1`，代理场景的合法写法）会拼出非法 URL，
						// httpRequest 同步抛 ERR_INVALID_URL，而抛点在 request listener 内 = uncaughtException
						// → 未鉴权一条请求即可打崩宿主进程。现在在 **鉴权之前**就把这类目标拒掉。
						let target;
						try {
							target = new URL(req.url ?? "/", "http://placeholder");
						} catch {
							target = null;
						}
						if (!target || target.origin !== "http://placeholder") {
							ctx.logger.warn?.(`mobile-remote: lanBridge 拒绝非 origin-form 请求目标（${String(req.url ?? "").slice(0, 80)}）`);
							res.writeHead(400, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
							res.end(JSON.stringify({ error: "bridge-bad-request", detail: "request target must be origin-form" }));
							return;
						}
						const pathname = target.pathname;
						const upstreamPath = `${pathname}${target.search}`;
						// 只转发移动端 API 面（/m/api*）；任何编码/双斜杠/大小写变体到最后都会因
						// 上游 handleApi 的 rest 字面切片 ≠ 已知路由而 404；
						// **qr-config 必须显式排除**（唯一回传 authToken 的端点，LAN 不可达为硬性要求，
						// 见 docs/04-security §3b）；qr.png（不以 /m/api 开头天然排除）、
						// 桌面 /api RPC 网关、/m 下其它面一律 404。
						if (!pathname.startsWith(`${basePath}/api`) || pathname === `${basePath}/api/qr-config`) {
							res.writeHead(404);
							res.end();
							return;
						}
						const upstreamHeaders = { ...req.headers };
						delete upstreamHeaders.host;
						delete upstreamHeaders.connection;
						delete upstreamHeaders["x-forwarded-for"];
						delete upstreamHeaders["x-forwarded-host"];
						delete upstreamHeaders["x-forwarded-proto"];
						delete upstreamHeaders.via;
						// v3.1.5 S9：写入内部真实来源 IP（**先删客户端同名头再写**，客户端无法指定）。
						// 上游只在"连接来自回环 + nonce 匹配"时采信，用于把登录限流记到真正的来源头上。
						delete upstreamHeaders[CLIENT_IP_HEADER];
						upstreamHeaders[CLIENT_IP_HEADER] = `${bridgeIpToken}|${String(req.socket?.remoteAddress ?? "")}`;
						// v3.1.2(DSH Desktop 2.0.5+ / harness 0.1.2-rc.1)：桌面版 WebServer 给每个路由包了
						// desktop-browser-access 门禁——默认只放行带 x-dsh-desktop-renderer 能力头的
						// Electron 渲染器请求，手机（经 LAN 桥）与普通 HTTP 客户端一律 403 forbidden
						// （实测：桥后带正确 x-mobile-token 仍 403，根因在宿主门禁而非插件鉴权）。
						// 桌面启动器把 rendererHeader 经 ctx.desktopBrowserAccess 提供给同上下文插件，
						// 桥转发时补上该头即可通过门禁；桥的 LAN 面仍由插件 authToken（≥16 位）把关，
						// 不依赖/不开放桌面「允许浏览器打开」设置。web profile / 旧版桌面无此服务时自动跳过。
						const desktopAccess = ctx.get("desktopBrowserAccess");
						if (desktopAccess?.rendererHeader?.name && desktopAccess?.rendererHeader?.value) {
							upstreamHeaders[desktopAccess.rendererHeader.name] = desktopAccess.rendererHeader.value;
						}
						upstreamHeaders.host = `127.0.0.1:${ctx.webServer.port}`;
						// v3.1.5 S2：改用 {host,port,path} 传参（不再做 URL 字符串拼接），并加 try/catch——
						// 任何同步异常都收敛成 400 响应，绝不冒泡成 uncaughtException 打崩宿主。
						let upstream;
						try {
							upstream = httpRequest({
								host: "127.0.0.1",
								port: ctx.webServer.port,
								method: req.method,
								path: upstreamPath,
								headers: upstreamHeaders,
								// v3.0.0(热修 04)：禁用连接池（agent: false = 每请求新建、响应后即断）——
								// 桥复用被内层 5s keep-alive 关掉的半死上游 socket 时同样表现为
								// 手机侧 reset / 502 静默抖动；本地回环新建连接代价可忽略。
								agent: false,
							});
						} catch (err) {
							ctx.logger.warn(`mobile-remote: lanBridge 转发构造失败（${pathname}）：${err?.message ?? err}`);
							if (!res.headersSent) {
								res.writeHead(400, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
								res.end(JSON.stringify({ error: "bridge-bad-request", detail: "cannot build upstream request" }));
							} else {
								res.destroy();
							}
							return;
						}
						// 上游 15s 无响应（含慢 body）→ 断开，防 LAN 未鉴权请求挂起耗尽 socket。
						// **SSE 长连例外（v3.0.0 收窄）**：插件心跳 25s 间隔 > 15s 空闲会被误杀
						// （手机端表现为每条长连 15 秒即断、重连风暴）——events 路径超时放大到 60s：
						// 心跳/帧流每 25s 必然有一次 socket 活动，60s 不会被误杀；
						// 也不像"完全不设超时"那样让静默死链的上游 socket 成为僵尸（无回收、占满配额）。
						// v3.0.0(图像链路)：普通请求 15s→180s——手机上传 20MB 级 base64 图片经桥转发
						// 超过 15s 空闲即被销毁("Connection reset by peer"/"upstream webserver unreachable"),
						// 180s 覆盖大 body 上传+内核处理时延,僵尸防护由桥层 headersTimeout 15s 兜底。
						const isSse = pathname === `${basePath}/api/events`;
						upstream.setTimeout(isSse ? 60_000 : 180_000, () => upstream.destroy());
						guardRes(res);
						res.on("close", () => upstream.destroy());
						upstream.on("response", (upRes) => {
							// v3.0.0(热修 04)：响应头强制 connection: close（SSE 长连除外）——
							// 手机 dart:io 连接池不再复用本连接，消除 5s/15s 半关复用竞态；
							// SSE 维持 keep-alive 语义不变（流式至自然结束）。
							res.writeHead(upRes.statusCode ?? 502, {
								...upRes.headers,
								connection: isSse ? "keep-alive" : "close",
							});
							upRes.pipe(res);
							upRes.on("error", (err) => {
								// v3.0.0(热修 04)：此前该路径完全静默——响应回程被切断时
								// 服务端日志一片空白，手机端只见 reset，无法定位。补日志。
								ctx.logger.warn(`mobile-remote: lanBridge 上游响应流错误（${req.url ?? "/"}）：${err?.message ?? err}`);
								res.destroy();
							});
						});
						upstream.on("error", (err) => {
							ctx.logger.warn(`mobile-remote: lanBridge 上游连接错误（${req.url ?? "/"}）：${err?.message ?? err}`);
							if (res.headersSent) {
								res.destroy();
								return;
							}
							res.writeHead(502, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
							res.end(JSON.stringify({ error: "bridge-unavailable", detail: "upstream webserver unreachable" }));
						});
						req.pipe(upstream);
					});
					// v2.9.0 review：LAN 面防资源耗尽——连接上限、慢速头/体超时（SSE 不受影响：
					// 请求头已收齐即视为超时窗口结束，长连只受 upstream/SSE 心跳与背压控制）
					// v3.0.0(图像链路)：requestTimeout 60s→180s——20MB 级 base64 图片上传经桥
					// 转发可能超过 60s(手机热点上行慢);慢头仍由 headersTimeout 15s 拦截
					lanServer.maxConnections = 128;
					lanServer.headersTimeout = 15_000;
					lanServer.requestTimeout = 180_000;
					lanServer.on("error", (err) => {
						lanBridgeListening = false;
						ctx.logger.warn(`mobile-remote: lanBridge 监听错误：${err?.message ?? err}`);
					});
					lanServer.on("close", () => {
						lanBridgeListening = false;
					});
					lanServer.listen(lanPort, lanHost, () => {
						lanBridgeListening = true;
						ctx.logger.info?.(`mobile-remote: lanBridge 已监听 ${lanHost}:${lanPort} → 127.0.0.1:${ctx.webServer.port}${basePath}/api`);
					});
				} catch (err) {
					lanBridgeListening = false;
					ctx.logger.warn(`mobile-remote: lanBridge 启动失败：${err?.message ?? err}`);
				}
			}
		}
		// webServer 守卫：纯 headless 形态（无 web 服务）下插件保持无操作，不崩进程。
		// 路由准入：DSH 0.2.3 起 `webServer.register()` 的命名路由默认门槛是 `required`
		// （`dsh-host-webserver` 的 `authPolicy(auth) => auth ?? "required"`）——手机端没有浏览器
		// Cookie/Peer，缺省会被宿主在进到 handler 之前拦成 401（纯文本 `unauthorized`），
		// 插件自己的 JSON 401 都来不及发。移动端两条路由因此显式声明 `anonymous`：准入交回
		// 插件自己（Host 白名单 / 访问口令 / 跨站校验 / 限流 / 回环围栏都不变）。
		// 旧宿主（0.2.2-rc.5 的 `register()` 只做 Map.set）忽略该字段，故对旧宿主无影响。
		const web = ctx.webServer && typeof ctx.webServer.register === "function" ? ctx.webServer : null;
		const disposers = web ? [
			web.register({
				kind: "prefix",
				path: `${basePath}/api`,
				// 手机 App 不走浏览器 Cookie，DSH ≥0.2.3 的默认 `required` 会直接 401；
				// 本插件在 handleApi 内自行做 Host 白名单 / 口令 / 跨站 / 限流校验。
				auth: "anonymous",
				handler: (req, res) => {
					let url;
					try {
						url = new URL(req.url ?? "/", "http://x");
					} catch (err) {
						return bodyError(err, res);
					}
					const rest = url.pathname.slice(basePath.length + "/api".length);
					handleApi(req, res, url, rest).catch((err) => {
						// v2.7.2 review(S2)：catch 内再抛会变成 unhandled rejection 崩进程，
						// 记录日志并 try/catch 包裹兜底响应
						ctx.logger.warn(`mobile-remote: api handler error: ${err?.message ?? err}`);
						try {
							if (!res.headersSent) error(res, 500, "internal");
							else res.destroy();
						} catch {
							res.destroy?.();
						}
					});
				},
			}),
			web.register({
				kind: "exact",
				path: `${basePath}/qr.png`,
				// 同上：二维码只给电脑本机（serveQr 自带 loopback + Host 白名单门禁），
				// 但仍需绕过 DSH 层的 `required` 默认，否则桌面端也拿不到图。
				auth: "anonymous",
				handler: (req, res) => {
					let url;
					try {
						url = new URL(req.url ?? "/", "http://x");
					} catch (err) {
						return bodyError(err, res);
					}
					serveQr(req, res, url).catch(() => {
						if (!res.headersSent) error(res, 500, "internal");
						else res.destroy();
					});
				},
			}),
		] : [];
		const unsubscribeSession = ctx.on("session/event", onSessionEvent);
		const unsubscribeStatus = ctx.on("agent/status", onAgentStatus);
		// v2.7.2 review(M3/M4)：会话销毁 → 清理该会话全部跟踪状态（通知判定/活跃度/上下文/挂起帧）
		const unsubscribeDisposed = ctx.on("agent/disposed", ({ agent }) => {
			const sid = agentSessionId(agent);
			if (!sid) return;
			cancelDone(sid);
			activityMap.delete(sid);
			contextWindowMap.delete(sid);
			titleCache.delete(sid);
			lastNeedsAnswerAt.delete(sid);
			pendingEpochs.delete(sid);
			// v3.0.0（方案 A）：会话销毁 → 持存排队消息一并清理（已被认领/丢弃语义，PC 端同理）
			if (heldQueue.has(sid)) {
				heldQueue.delete(sid);
				persistHeld();
			}
			// 会话销毁：会话销毁时**先结算该 session 的待答条目**。
			//  去掉离线定时器后，条目只会在结算 / 另一端先答 / 容量逐出 / 插件卸载
			// 时收尾；而回放帧已在本处按 session 删除 → 手机既无卡可答，本地 waterfall
			// 又永久悬挂（agent 一直等）。收尾语义与 dispose / 容量逐出共用
			// `retirePendingEntry`：本地接管条目结算（审批 rejected、提问 UserQuestionError），
			// `$events` 条目只撤卡（结算权在网关，误结算会提前终结桌面仍可处理的请求）。
			const disposedQuestionReason = "ask_user_question was cancelled because the agent was disposed";
			// $events 路径的 `frame.agentId` 可能带 `session:` 前缀（上游语义），而
			// `agentSessionId()` 统一去前缀；两条路径都要认，才能清到该会话的全部条目。
			const sessionMatches = (value) => value === sid || value === `session:${sid}`;
			const retireSessionEntries = (kind, map) => {
				const prefix = kind === "approval" ? "a" : "q";
				for (const [key, entry] of [...map.entries()]) {
					if (!sessionMatches(entry?.sessionId)) continue;
					const handled = retirePendingEntry(kind, entry, disposedQuestionReason, key);
					if (handled) continue;
					// 防御（理论上不可达）：条目身份与 Map 键不一致时 finish* 未命中，
					// 退化为原清理路径，避免已销毁会话的条目继续滞留。
					map.delete(key);
					if (entry !== undefined) {
						dropAskReplay(prefix, entry);
						if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
					}
				}
			};
			retireSessionEntries("approval", pendingApprovals);
			retireSessionEntries("question", pendingQuestions);
			for (const [key, f] of pendingFrames) {
				if (sessionMatches(f.sessionId)) pendingFrames.delete(key);
			}
			// issue #124/#133：agent 被销毁时可能没有 idle 帧——补一条**合成 idle**，
			// 携带 rootSessionId + 重新计算的 subagentsRunning；root 未知则不猜。
			const knownRoot = subagentRootCache.get(sid);
			subagentRootCache.delete(sid);
			let agentsList = [];
			try {
				agentsList = ctx.get("agents")?.list?.() ?? [];
			} catch {
				agentsList = [];
			}
			const disposedParents = subagentParentMapNow();
			const statusPayload = subagentStatusPayload({
				sessionId: sid,
				agentId: agent?.id ?? "",
				status: "idle",
				agentsList,
				parentById: disposedParents.parentById,
				rootHint: knownRoot,
				knownSessionIds: disposedParents.knownSessionIds,
			});
			if (typeof statusPayload.rootSessionId === "string") {
				broadcast(statusPayload);
			}
		});
		// v2.7.2 review(M4)：定期剪枝无界 Map（每 10 分钟）
		const pruneTimer = setInterval(() => {
			const now = Date.now();
			const HOUR = 3600 * 1000;
			for (const [k, t] of pushCooldowns) if (typeof t === "number" && now - t > 24 * HOUR) pushCooldowns.delete(k);
			for (const [k, t] of lastNeedsAnswerAt) if (typeof t === "number" && now - t > 10 * 60 * 1000) lastNeedsAnswerAt.delete(k);
			for (const [k, v] of titleCache) if (typeof v?.at === "number" && now - v.at > TITLE_CACHE_TTL) titleCache.delete(k);
			for (const [k, t] of activityMap) if (typeof t === "number" && now - t > 7 * 24 * HOUR) activityMap.delete(k);
			// v3.1.6（issue #14 复核）：消息时间表按**会话存在性**剪枝，不按消息时间新旧。
			// 判定收敛在纯函数 planMessageTimePrune（可单测），这里只做副作用。
			{
				const plan = planMessageTimePrune({
					messageTimeIds: [...messageTimeMap.keys()],
					corpusIds,
					corpusObservedAt,
					misses: corpusMisses,
					now,
				});
				for (const k of plan.remove) {
					messageTimeMap.delete(k);
					messageTimeBackfill.delete(k);
				}
				corpusMisses.clear();
				for (const k of plan.misses) corpusMisses.add(k);
			}
			// 回填缓存本身只是读取结果缓存：过期即失效，与会话存在性无关
			for (const [k, v] of messageTimeBackfill) {
				if (!corpusIds.has(k) && now - v.at > 7 * 24 * HOUR) messageTimeBackfill.delete(k);
			}
		}, 10 * 60 * 1000);
		pruneTimer.unref?.();
		// v3.0.0（方案 A）：持存消息释放守卫——agent/status idle 与 restart 恢复之外的兜底：
		// 每 30s 检查会话是否存在且空闲（插件重启后 agent 重载可能不再触发 idle 事件）
		const heldSweepTimer = setInterval(() => {
			const agents = ctx.get("agents");
			for (const sid of heldQueue.keys()) {
				const agent = agents?.get(sid);
				if (agent && agent.status === "idle") releaseHeld(sid);
			}
		}, 30_000);
		heldSweepTimer.unref?.();
		// v2.7：任务视图变化 → 重发全部 session/jobs 帧（任务量少，全量最稳）
		// v3.1.6(issue #19)：0.2.0 移除了 onJobsChanged/onJobDone，改为统一的 events.subscribe。
		// 两个旧回调的行为完全一致（都是全量重发），故新代一个 { owners: "all" } 订阅即可覆盖
		// 生命周期事件（registered/progress/stopping/removed/settled）。旧代分支原样保留。
		// 注意旧代用的是 optional 调用：宿主若两者皆无，退化为"只在请求时推送"而非崩溃。
		const jobsRegistry = ctx.get("jobs");
		const rebroadcastSessionJobs = () => {
			// 没有移动端连接时，扫描的唯一目的（广播）不存在，直接跳过。
			if (connections.size === 0) return;
			for (const f of sessionJobsFrames()) broadcast(f);
		};
		let unsubscribeJobsEvents = null;
		let unsubscribeJobsChanged = null;
		let unsubscribeJobDone = null;
		if (jobsNeedsSessionId(jobsRegistry)) {
			// 评审 WARNING 3：统一事件流里含**高频 `output`** 事件（每次有效输出追加都发一次），
			// 而移动端的任务投影只有身份/标签/状态/起止时间，**不含输出内容**——output 触发的
			// 全量重发通常没有任何可见变化，却要为每个事件遍历全部会话并调 jobs.list。
			// 实测：40 会话 × 50 次 output = 2000 次 jobs.list（且零连接时也照跑）。
			// 故只处理真正影响投影的生命周期事件。
			unsubscribeJobsEvents = jobsRegistry?.events?.subscribe?.({ owners: "all" }, (event) => {
				if (event?.type === "output") return;
				rebroadcastSessionJobs();
			}) ?? null;
		} else {
			unsubscribeJobsChanged = jobsRegistry?.onJobsChanged?.(rebroadcastSessionJobs);
			unsubscribeJobDone = jobsRegistry?.onJobDone?.(rebroadcastSessionJobs);
		}
		const heartbeat = setInterval(() => {
			for (const res of [...connections]) {
				// 3.3.0：socket 已被内核关闭（keepalive 探活失败 / 对端 RST）时心跳写仍可能
				// "成功"，必须显式摘掉，否则僵尸连接会一直占配额并让「手机在线」判据失真。
				const socket = res.socket;
				if (!socket || socket.destroyed) {
					dropConn(res, "dead-socket");
					continue;
				}
				if (!safeWrite(res, ": ping\n\n")) continue;
				noteHeartbeat(res);
			}
		}, SSE_HEARTBEAT_MS);
		heartbeat.unref();
		return () => {
			// v3.1.6（issue #14 复核）：先置卸载位并清空回填队列，再冲刷落盘。
			// 在飞的回填 await 期间会自行检查 disposed 并丢弃结果（否则热重载后
			// 会用旧实例的 map 覆盖新实例的 session-message-time.json）。
			disposed = true;
			// issue #28：卸载时停掉预热（未触发的 timer + 在飞的枚举/折叠）
			if (warmUpTimer) {
				clearTimeout(warmUpTimer);
				warmUpTimer = null;
			}
			warmUpController?.abort(new Error("mobile-remote: warm-up cancelled on dispose"));
			titleRefresher.dispose();
			flushTitleCache();
			backfillQueue.length = 0;
			backfillQueued.clear();
			// PR #31：Git 只读服务的轮询/缓存也要在卸载时停掉（两侧改动都需要，故合并保留）
			gitRead.stop();
			// v2.9.0 review(M#8)：卸载前冲刷未落盘的已读/活跃时间（去抖数据不丢）
			if (readPersistTimer) {
				clearTimeout(readPersistTimer);
				persistReadIds();
			}
			if (activityPersistTimer) {
				clearTimeout(activityPersistTimer);
				persistActivityNow();
			}
			// v3.1.6（issue #14）：消息时间表同样冲刷未落盘的写入
			if (messageTimePersistTimer) {
				clearTimeout(messageTimePersistTimer);
				persistMessageTimesNow();
			}
			for (const dispose of disposers) dispose();
			// v2.9.0：LAN 桥随插件卸载关闭（含在网连接，不留半开）
			try {
				lanServer?.close();
			} catch {}
			for (const socket of lanBridgeSockets) {
				try {
					socket.destroy();
				} catch {}
			}
			lanBridgeSockets.clear();
			lanServer = null;
			lanBridgeListening = false;
			unsubscribeSession();
			unsubscribeStatus();
			unsubscribeDisposed?.();
			clearInterval(pruneTimer);
			clearInterval(heldSweepTimer);
			persistHeld(); // 卸载前冲刷持存排队消息
			// v2.7.2 review：卸载时清理全部定时器与跟踪状态（避免对已 dispose 的 ctx 触发回调）
			for (const t of doneTimers.values()) clearTimeout(t);
			doneTimers.clear();
			pendingOutcomes.clear();
			pendingEpochs.clear();
			lastNeedsAnswerAt.clear();
			unsubscribeJobsEvents?.();
			unsubscribeJobsChanged?.();
			unsubscribeJobDone?.();
			pendingFrames.clear();
			clearInterval(heartbeat);
			for (const res of connections) res.destroy();
			connections.clear();
			connectionMeta.clear();
		};
	}, "mobile-remote: /m routes and event bridge");
}
