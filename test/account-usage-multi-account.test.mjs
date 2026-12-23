// GitHub #113：用量查看适配多账号（服务端契约回归）。
//
// 覆盖：
// - Codex 多账号占位 + 活动账号额度、活动失败保留来源、旧插件无 accounts() 降级；
// - OpenCode Go 多账号（活动识别、逐账号额度、失败隔离、缺凭据、活动失败保留来源、
//   并发有界、legacy 单凭据回退、来源级失败）；
// - 失败码 allow-list 与响应无敏感字段（token/key/凭据 ref/完整邮箱/原始异常/路径）；
// - DeepSeek 单凭据来源保持现状；
// - 每个含 accounts[] 的来源有且仅有一个 active；
// - 缓存 60s / refresh=1 / 2s 防连点 / 账号失败仍缓存 / 来源级失败不缓存 / in-flight 共享。
//
// 全部使用 fake 插件模块 / 设置 / 凭据 / fetch，不访问真实宿主或网络。

import test from "node:test";
import assert from "node:assert/strict";
import {
	ACCOUNT_FAILURE,
	codexAccountFailureCode,
	maskEmailsInLabel,
	openCodeAccountFailureCode,
	parseOpenCodeAccounts,
	sanitizeAccountLabel,
	sanitizeMaskedEmail,
} from "../lib/account-usage.js";
import {
	OPENCODE_ACCOUNT_TIMEOUT_MS,
	OPENCODE_MULTI_ACCOUNT_BUDGET_MS,
	queryAccountUsage,
	accountUsageScope,
	queryCodexUsage,
	queryDeepSeekUsage,
	queryOpenCodeUsage,
} from "../lib/index.js";
import { createAccountUsageCache } from "../lib/account-usage-cache.js";

const SECRET_A = "sk-synthetic-secret-A\nvalue";
const SECRET_B = "sk-synthetic-secret-B";
const SECRET_C = "sk-synthetic-secret-C";

function makeCtx({ settings, credentials } = {}) {
	const services = new Map();
	if (settings !== undefined) services.set("settings", settings);
	if (credentials !== undefined) services.set("credentials", credentials);
	return { get: (name) => services.get(name) };
}

function modernSettings(rows = []) {
	return { describe: () => rows };
}

function settingsWithRows(rows) {
	return modernSettings(rows.map(([ns, value]) => ({ ns, value })));
}

function credentialsFor(map) {
	return {
		async resolve(ref) {
			return map.has(ref) ? { value: map.get(ref) } : undefined;
		},
		async readRecord() {
			return undefined;
		},
	};
}

function jsonResponse(body, { ok = true, status = 200 } = {}) {
	return {
		ok,
		status,
		body: { cancel: async () => {} },
		async json() {
			return body;
		},
	};
}

function openCodeUsage(rolling, weekly, monthly) {
	return {
		usage: {
			rolling: { status: "ok", percent: rolling, resetsAt: "2030-01-01T00:00:00Z" },
			weekly: { status: "ok", percent: weekly },
			monthly: { status: "ok", percent: monthly },
		},
	};
}

function assertSingleActive(source) {
	if (!Array.isArray(source?.accounts)) return;
	const active = source.accounts.filter((account) => account.active === true);
	assert.equal(active.length, 1, `${source.id} 有且仅有一个 active`);
	for (const account of source.accounts) {
		assert.equal(typeof account.id, "string");
		assert.ok(account.id.length > 0);
		assert.equal(typeof account.label, "string");
		assert.ok(account.label.trim().length > 0);
		if (account.failure !== undefined) {
			assert.equal(account.available, false);
			assert.ok(Object.values(ACCOUNT_FAILURE).includes(account.failure), `未知失败码 ${account.failure}`);
			assert.equal(account.windows, undefined, "失败账号不带配额字段");
		}
	}
}

// ───────────────────── 纯函数与解析 ─────────────────────

test("#113 失败码映射：超时/重新登录/未知错误只落 allow-list", () => {
	assert.equal(codexAccountFailureCode({ code: "OPENAI_CODEX_REAUTH_REQUIRED" }), "needs-relogin");
	assert.equal(codexAccountFailureCode({ name: "TimeoutError" }), "timeout");
	assert.equal(codexAccountFailureCode({ name: "AbortError" }), "timeout");
	assert.equal(codexAccountFailureCode({ code: "ETIMEDOUT" }), "timeout");
	assert.equal(codexAccountFailureCode({ status: 500, message: "secret" }), "provider-unavailable");
	assert.equal(openCodeAccountFailureCode({ name: "TimeoutError" }), "timeout");
	assert.equal(openCodeAccountFailureCode({ code: "ECONNRESET" }), "provider-unavailable");
	assert.equal(openCodeAccountFailureCode(undefined), "provider-unavailable");
});

test("#113 sanitizeMaskedEmail：保留已脱敏投影，兜底遮罩完整邮箱，拒绝无掩码邮箱", () => {
	assert.equal(sanitizeMaskedEmail("p***@example.com"), "p***@example.com");
	assert.equal(sanitizeMaskedEmail("p••@example.com"), "p••@example.com");
	assert.equal(sanitizeMaskedEmail("user@example.com"), "us••@example.com");
	assert.equal(sanitizeMaskedEmail("••••"), "••••");
	assert.equal(sanitizeMaskedEmail("not-an-email"), undefined);
	assert.equal(sanitizeMaskedEmail(""), undefined);
	assert.equal(sanitizeMaskedEmail("a\nb@example.com"), "ab••@example.com");
});

test("#113 parseOpenCodeAccounts 0.7.3：保留设置顺序/不合成 legacy/活动 previewRefOf/宽容旧字段/严格拒绝", () => {
	assert.deepEqual(parseOpenCodeAccounts(undefined), { multi: false });
	assert.deepEqual(parseOpenCodeAccounts(null), { multi: false });
	assert.deepEqual(parseOpenCodeAccounts({ apiKeyEnv: "OPENCODE_API_KEY" }), { multi: false });
	assert.deepEqual(parseOpenCodeAccounts({ apiKeyEnv: "OPENCODE_API_KEY", accounts: null }), { multi: false });
	assert.deepEqual(parseOpenCodeAccounts({ apiKeyEnv: "OPENCODE_API_KEY", accounts: [] }), { multi: false });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: "bad" }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts("bad"), { error: true });
	// 顶层 ref 非空非法 / 非法条目 ref / 非法 id / name / enabled / 重复 / >20 仍来源级失败。
	assert.deepEqual(parseOpenCodeAccounts({ apiKeyEnv: "bad-ref", accounts: [{ id: "a", name: "A", apiKeyEnv: "X_KEY" }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({ apiKeyEnv: "DEEPSEEK_API_KEY", accounts: [{ id: "a", name: "A", apiKeyEnv: "X_KEY" }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({ apiKeyEnv: 42, accounts: [{ id: "a", name: "A", apiKeyEnv: "X_KEY" }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: [{ id: "a", name: "A", apiKeyEnv: "DEEPSEEK_API_KEY" }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: [{ id: "a", name: "A", apiKeyEnv: "bad ref" }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({
		accounts: [
			{ id: "a", name: "A", apiKeyEnv: "X_KEY" },
			{ id: "a", name: "B", apiKeyEnv: "Y_KEY" },
		],
	}), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({
		accounts: [
			{ id: "a", name: "A", apiKeyEnv: "X_KEY" },
			{ id: "b", name: "B", apiKeyEnv: "X_KEY" },
		],
	}), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: [{ id: "", name: "A", apiKeyEnv: "X_KEY" }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: [{ id: "  ", name: "A", apiKeyEnv: "X_KEY" }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: [{ id: "a\u0000b", name: "A", apiKeyEnv: "X_KEY" }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: [{ id: "x".repeat(129), name: "A", apiKeyEnv: "X_KEY" }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: [{ id: "a", name: "  ", apiKeyEnv: "X_KEY" }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: [{ id: "a", name: 42, apiKeyEnv: "X_KEY" }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: [{ id: "a", name: "n".repeat(81), apiKeyEnv: "X_KEY" }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: [{ id: "a", name: "A", apiKeyEnv: "X_KEY", enabled: "yes" }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: [{ id: "a", name: "A", apiKeyEnv: "X_KEY", enabled: null }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({ accounts: [{ id: "legacy:OTHER_KEY", name: "", apiKeyEnv: "X_KEY" }] }), { error: true });
	assert.deepEqual(parseOpenCodeAccounts({
		accounts: Array.from({ length: 21 }, (_, i) => ({ id: `acc-${i}`, name: `A${i}`, apiKeyEnv: `X_KEY_${i}` })),
	}), { error: true });

	// 宽容旧字段：plan / participateInSubagentPool 等异常值也接受且不透传；保留设置顺序。
	const tolerant = parseOpenCodeAccounts({
		accounts: [
			{ id: "acc-a", name: "Work Main", apiKeyEnv: "A_KEY", plan: "invalid-plan", participateInSubagentPool: "yes", extra: "ignored" },
			{ id: "acc-b", name: "Legacy Mail", apiKeyEnv: "B_KEY", enabled: true },
		],
	});
	assert.equal(tolerant.multi, true);
	assert.deepEqual(tolerant.accounts.map((a) => a.id), ["acc-a", "acc-b"]);
	assert.deepEqual(tolerant.accounts.map((a) => a.label), ["Work Main", "Legacy Mail"]);
	assert.deepEqual(tolerant.accounts.map((a) => a.enabled), [true, true]);
	assert.equal(Object.prototype.hasOwnProperty.call(tolerant.accounts[0], "plan"), false);
	// 恰好 20 项且 activeRef 未命中：0.7.3 不再合成 legacy，合法且无 active 回退（a=A[0] 启用 → active A[0]）。
	const max20 = parseOpenCodeAccounts({
		apiKeyEnv: "OPENCODE_API_KEY",
		accounts: Array.from({ length: 20 }, (_, i) => ({ id: `acc-${i}`, name: `A${i}`, apiKeyEnv: `X_KEY_${i}` })),
	});
	assert.equal(max20.multi, true);
	assert.equal(max20.accounts.length, 20, "0.7.3 不合成 legacy 活跃账号");
	assert.equal(max20.accounts[0].active, true, "未命中时活动回退 accounts[0]");
	assert.equal(max20.accounts.filter((a) => a.active).length, 1);

	// 合法历史 legacy:<自身ref> 条目（空 name 允许）沿用稳定哈希 id；不合成新 legacy 账号。
	const legacyRef = "OPENCODE_API_KEY";
	const legacy = parseOpenCodeAccounts({
		apiKeyEnv: legacyRef,
		accounts: [
			{ id: `legacy:${legacyRef}`, name: "", apiKeyEnv: legacyRef },
			{ id: "acc-work", name: "work-main", apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_WORK" },
		],
	});
	assert.equal(legacy.multi, true);
	assert.equal(legacy.accounts.length, 2);
	assert.match(legacy.accounts[0].id, /^legacy-[0-9a-f]{32}$/);
	assert.equal(legacy.accounts[0].id.includes(legacyRef), false);
	assert.equal(legacy.accounts[0].label, "Account 1");
	assert.equal(legacy.accounts[0].active, true, "命中 active ref 的启用 legacy 账号可为 active");
	assert.equal(legacy.accounts[1].id, "acc-work");
	assert.equal(legacy.accounts[1].active, false);
	const safeLegacyLabel = parseOpenCodeAccounts({
		apiKeyEnv: legacyRef,
		accounts: [{ id: `legacy:${legacyRef}`, name: legacyRef, apiKeyEnv: legacyRef }],
	});
	assert.equal(safeLegacyLabel.accounts[0].label, "Account 1");
	assert.equal(safeLegacyLabel.accounts[0].id.includes(legacyRef), false);

	// 0.7.3 活动公式 previewRefOf：保留设置顺序不移动；命中项 active；未命中回退 A[0]。
	const parsed = parseOpenCodeAccounts({
		apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_B",
		accounts: [
			{ id: "acc-a", name: "work-main", apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_A" },
			{ id: "acc-b", name: "personal-lab", apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_B" },
			{ id: "acc-c", name: "team-shared", apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_C" },
		],
	});
	assert.equal(parsed.multi, true);
	assert.equal(parsed.activeRef, "DSH_OPENCODE_GO_ACCOUNT_B");
	assert.deepEqual(parsed.accounts.map((a) => a.id), ["acc-a", "acc-b", "acc-c"], "保留设置顺序，不移动");
	assert.deepEqual(parsed.accounts.map((a) => a.active), [false, true, false]);
	const unmatched = parseOpenCodeAccounts({
		apiKeyEnv: "UNUSED_TOP_REF",
		accounts: [
			{ id: "acc-a", name: "one", apiKeyEnv: "A_KEY" },
			{ id: "acc-b", name: "two", apiKeyEnv: "B_KEY" },
		],
	});
	assert.equal(unmatched.multi, true, "apiKeyEnv 未命中回退 accounts[0]（不合成 legacy）");
	assert.equal(unmatched.accounts.length, 2);
	assert.deepEqual(unmatched.accounts.map((a) => a.active), [true, false]);
	const defaultRefParsed = parseOpenCodeAccounts({
		accounts: [{ id: "acc-a", name: "one", apiKeyEnv: "OPENCODE_API_KEY" }],
	});
	assert.deepEqual(defaultRefParsed.accounts.map((a) => a.active), [true], "省略顶层 ref 默认 OPENCODE_API_KEY");
});

test("#113 parseOpenCodeAccounts 安全投影：危险 id 不透明化、危险 label 兜底、邮箱遮罩回归、全量 ref 不泄露", () => {
	const parsed = parseOpenCodeAccounts({
		apiKeyEnv: "UNUSED_TOP_SECRET_REF",
		accounts: [
			{ id: "OPENCODE_API_KEY", name: "OPENCODE_API_KEY", apiKeyEnv: "OPENCODE_API_KEY" },
			{ id: "acct-DSH_OPENCODE_GO_ACCOUNT_MAIN-1", name: "acct DSH_OPENCODE_GO_ACCOUNT_MAIN", apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_MAIN" },
			{ id: "user@example.com", name: "ops@example.com", apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_MAIL" },
			{ id: "C:\\Users\\mark\\secret", name: "C:\\Users\\mark\\secret", apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_PATH" },
			{ id: "sk-live-secret-token", name: "sk-live-secret-token", apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_TOKEN" },
			{ id: "safe-id", name: "ahu.marktrue@qq.com", apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_SAFE" },
			{ id: "path-label-only", name: "/home/mark/private", apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_PLABEL" },
		],
	});
	assert.equal(parsed.multi, true);
	assert.equal(parsed.accounts.length, 7);
	assert.equal(new Set(parsed.accounts.map((a) => a.id)).size, 7, "投影 id 保持唯一");
	for (const index of [0, 1, 2, 3, 4]) {
		assert.match(parsed.accounts[index].id, /^account-[0-9a-f]{32}$/, `危险 id #${index} 应稳定不透明化`);
	}
	assert.equal(parsed.accounts[5].id, "safe-id");
	assert.equal(parsed.accounts[6].id, "path-label-only");
	assert.equal(parsed.accounts[0].label, "Account 1");
	assert.equal(parsed.accounts[1].label, "Account 2");
	assert.equal(parsed.accounts[2].label, "op••@example.com", "完整邮箱 label 保留 #113 遮罩而非原样");
	assert.equal(parsed.accounts[3].label, "Account 4");
	assert.equal(parsed.accounts[4].label, "Account 5");
	assert.equal(parsed.accounts[5].label, "ah••@qq.com");
	assert.equal(parsed.accounts[6].label, "Account 7");
	// 仅检查对外投影字段（id/label）；apiKeyEnv 是供查询层内部解析凭据的字段，不进入响应。
	const projection = JSON.stringify(parsed.accounts.map(({ id, label }) => ({ id, label })));
	for (const sentinel of [
		"OPENCODE_API_KEY", "DSH_OPENCODE_GO_ACCOUNT_", "UNUSED_TOP_SECRET_REF",
		"user@example.com", "ops@example.com", "ahu.marktrue@qq.com", "ahu.marktrue",
		"C:\\Users\\mark\\secret", "/home/mark/private", "sk-live-secret-token", "legacy:",
	]) {
		assert.equal(projection.includes(JSON.stringify(sentinel).slice(1, -1)), false, `投影不得包含 ${sentinel}`);
	}
	// 危险 id 映射稳定：重复解析得到同一不透明 id（且不依赖其它账号/顶层 ref 集合变化）。
	const again = parseOpenCodeAccounts({
		apiKeyEnv: "UNUSED_TOP_SECRET_REF",
		accounts: [{ id: "user@example.com", name: "ops@example.com", apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_MAIL" }],
	});
	assert.equal(again.accounts[0].id, parsed.accounts[2].id, "危险 id 映射稳定");
});

// ───────────────────── Codex 多账号适配层 ─────────────────────

function fakeCodexModule({
	accounts,
	usage,
	readError,
	authenticated = true,
	activations = [],
} = {}) {
	return {
		OpenAICodexCredentialStore: class {
			async captureActiveAccount() {
				return {
					...(accounts === undefined ? {} : {
						accounts: async () => (typeof accounts === "function" ? accounts() : accounts),
					}),
				};
			}
			async activate(key) {
				activations.push(key);
			}
		},
		async openAICodexAuthStatus() {
			return { authenticated };
		},
		async readOpenAICodexRateLimits() {
			if (readError) throw readError;
			return usage ?? {
				rateLimits: [
					{ id: "codex", windows: [{ windowSeconds: 18_000, remainingPercent: 72, resetAt: 1_800_000_000 }] },
				],
				credits: { unlimited: false, balance: "8.00" },
				individualLimit: { limit: "100", used: "28", remaining: "72", remainingPercent: 72 },
			};
		},
	};
}

const CODEX_SUMMARIES = [
	{ accountKey: "acct_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", displayName: "Personal", maskedEmail: "p***@example.com", active: true },
	{ accountKey: "acct_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", displayName: "Work", maskedEmail: "w***@example.com", active: false },
	{ accountKey: "acct_CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC", displayName: "Studio", active: false },
];

test("#113 Codex：多账号列出全部账号，仅活动账号有额度，其余为 unsupported-multi-account 占位", async () => {
	const activations = [];
	const mod = fakeCodexModule({ accounts: CODEX_SUMMARIES, activations });
	const ctx = makeCtx({ settings: modernSettings() });
	const result = await queryCodexUsage(ctx, { loadCodexConnect: async () => mod });
	assert.equal(result.configured, true);
	assert.equal(result.failed, undefined);
	const source = result.source;
	assert.equal(source.id, "codex");
	assert.equal(source.title, "Codex");
	assert.equal(source.accounts.length, 3);
	assertSingleActive(source);
	assert.deepEqual(source.accounts.map((a) => a.id), CODEX_SUMMARIES.map((s) => s.accountKey));
	assert.deepEqual(source.accounts.map((a) => a.label), ["Personal", "Work", "Studio"]);
	assert.deepEqual(source.accounts.map((a) => a.active), [true, false, false]);
	assert.equal(source.accounts[0].maskedEmail, "p***@example.com");
	assert.equal(source.accounts[0].available, true);
	assert.equal(source.accounts[0].windows.length, 1);
	assert.equal(source.accounts[0].windows[0].remainingPercent, 72);
	assert.equal(source.accounts[0].credits.balance, "8.00");
	assert.equal(source.accounts[0].failure, undefined);
	assert.equal(source.accounts[1].available, false);
	assert.equal(source.accounts[1].failure, "unsupported-multi-account");
	assert.equal(source.accounts[2].available, false);
	assert.equal(source.accounts[2].failure, "unsupported-multi-account");
	assert.equal(source.windows.length, 1);
	assert.deepEqual(source.account, { displayName: "Personal", maskedEmail: "p***@example.com" });
	assert.equal(activations.length, 0, "不得调用 activate 改变宿主活动账号");
	assert.equal(JSON.stringify(result).includes("acct_AAAA"), true, "id 使用插件 accountKey");
});

test("#113 Codex：活动账号失败保留来源与账号列表（reauth/timeout/其它），不计来源级失败", async () => {
	const cases = [
		{ error: Object.assign(new Error(`reauth ${SECRET_A}`), { code: "OPENAI_CODEX_REAUTH_REQUIRED" }), code: "needs-relogin" },
		{ error: Object.assign(new Error(`timed out ${SECRET_B}`), { name: "TimeoutError" }), code: "timeout" },
		{ error: Object.assign(new Error(`HTTP 503 with ${SECRET_C}`), { status: 503 }), code: "provider-unavailable" },
	];
	for (const { error, code } of cases) {
		const mod = fakeCodexModule({ accounts: CODEX_SUMMARIES, readError: error });
		const ctx = makeCtx({ settings: modernSettings() });
		const result = await queryCodexUsage(ctx, { loadCodexConnect: async () => mod });
		assert.equal(result.configured, true, code);
		assert.equal(result.failed, undefined, `${code} 不得计入来源级失败`);
		const source = result.source;
		assertSingleActive(source);
		assert.equal(source.accounts.length, 3);
		assert.equal(source.accounts[0].active, true);
		const active = source.accounts[0];
		assert.equal(active.available, false);
		assert.equal(active.failure, code);
		assert.equal(active.windows, undefined);
		for (const other of source.accounts.slice(1)) {
			assert.equal(other.available, false);
			assert.equal(other.failure, "unsupported-multi-account");
		}
		assert.equal(source.windows, undefined, "活动失败时 top-level 配额字段省略");
		assert.deepEqual(source.account, { displayName: "Personal", maskedEmail: "p***@example.com" });
		const text = JSON.stringify(result);
		assert.equal(text.includes("sk-synthetic-secret"), false);
		assert.equal(text.includes("HTTP 503"), false);
		assert.equal(text.includes("reauth"), false);
		assert.equal(text.includes("timed out"), false);
	}
});

test("#113 Codex：单账号仍返回 accounts[]（UI 隐藏选择器）", async () => {
	const mod = fakeCodexModule({ accounts: [CODEX_SUMMARIES[0]] });
	const ctx = makeCtx({ settings: modernSettings() });
	const result = await queryCodexUsage(ctx, { loadCodexConnect: async () => mod });
	assert.equal(result.source.accounts.length, 1);
	assertSingleActive(result.source);
	assert.equal(result.source.accounts[0].active, true);
	assert.equal(result.source.accounts[0].available, true);
	assert.equal(result.source.windows.length, 1);
});

test("#113 Codex：旧插件无 accounts() 退化为现有来源级语义（不虚构 accounts）", async () => {
	const okMod = fakeCodexModule({ accounts: undefined });
	const ctx = makeCtx({ settings: modernSettings() });
	const ok = await queryCodexUsage(ctx, { loadCodexConnect: async () => okMod });
	assert.equal(ok.configured, true);
	assert.equal(ok.source.id, "codex");
	assert.equal(ok.source.accounts, undefined, "旧插件不得虚构 accounts[]");
	assert.equal(ok.source.windows.length, 1);

	const failMod = fakeCodexModule({
		accounts: undefined,
		readError: Object.assign(new Error(`secret ${SECRET_A}`), { name: "TimeoutError" }),
	});
	const failed = await queryCodexUsage(ctx, { loadCodexConnect: async () => failMod });
	assert.equal(failed.configured, true);
	assert.equal(failed.failed, true);
	assert.equal(failed.failedId, "codex");
	assert.equal(failed.source, undefined, "旧插件失败保持来源级隐藏");
	assert.match(failed.failedReason, /^[a-z-]+（.+）$/);
	assert.equal(JSON.stringify(failed).includes("secret"), false);
});

test("#113 Codex：accounts() 为空退化为无 accounts 来源；未登录/插件缺失按未配置处理", async () => {
	const ctx = makeCtx({ settings: modernSettings() });
	const empty = await queryCodexUsage(ctx, { loadCodexConnect: async () => fakeCodexModule({ accounts: [] }) });
	assert.equal(empty.configured, true);
	assert.equal(empty.source.id, "codex");
	assert.equal(empty.source.accounts, undefined);

	const signedOut = await queryCodexUsage(ctx, { loadCodexConnect: async () => fakeCodexModule({ accounts: CODEX_SUMMARIES, authenticated: false }) });
	// fakeCodexModule 的 authStatus 恒为 authenticated 参数；未登录必须 configured:false。
	assert.equal(signedOut.configured, false);

	const missing = await queryCodexUsage(ctx, { loadCodexConnect: async () => { throw new Error("not installed"); } });
	assert.equal(missing.configured, false);
	const missingExports = await queryCodexUsage(ctx, { loadCodexConnect: async () => ({}) });
	assert.equal(missingExports.configured, false);
});

test("#113 Codex：active 缺失/重复时仍保证唯一 active；完整邮箱不泄露", async () => {
	const summaries = [
		{ accountKey: "acct_one", displayName: "A", maskedEmail: "alice@example.com", active: false },
		{ accountKey: "acct_two", displayName: "", active: true },
		{ accountKey: "acct_three", displayName: "C", active: true },
	];
	const mod = fakeCodexModule({ accounts: summaries });
	const ctx = makeCtx({ settings: modernSettings() });
	const result = await queryCodexUsage(ctx, { loadCodexConnect: async () => mod });
	const source = result.source;
	assertSingleActive(source);
	assert.equal(source.accounts[0].maskedEmail, "al••@example.com");
	assert.equal(JSON.stringify(result).includes("alice@example.com"), false, "完整邮箱不得泄露");
	assert.equal(source.accounts[1].label, "Account 2");
	assert.deepEqual(source.accounts.map((a) => a.active), [false, true, false]);

	const noneActive = [
		{ accountKey: "acct_one", displayName: "A", active: false },
		{ accountKey: "acct_two", displayName: "B", active: false },
	];
	const result2 = await queryCodexUsage(ctx, { loadCodexConnect: async () => fakeCodexModule({ accounts: noneActive }) });
	assertSingleActive(result2.source);
	assert.equal(result2.source.accounts[0].active, true);
	assert.equal(result2.source.accounts[0].available, true);
});

test("#113 Codex：来源级失败仍支持 proxy 语义与旧插件错误脱敏", async () => {
	const settings = settingsWithRows([["llm-openai-codex", { enableProxy: true, proxyUrl: "http://127.0.0.1:7890" }]]);
	const oldMod = { ...fakeCodexModule({ accounts: undefined }), OpenAICodexCredentialStore: class { async captureActiveAccount() { return {}; } } };
	const ctx = makeCtx({ settings });
	const result = await queryCodexUsage(ctx, { loadCodexConnect: async () => oldMod });
	assert.equal(result.configured, true);
	assert.equal(result.failed, true);
	assert.equal(result.failedId, "codex");
	assert.match(result.failedReason, /宿主未提供代理管理器/);
});

test("#113 Codex P3：多账号 + 宿主级代理配置错误保持来源级失败（不计缓存），账号级网络失败仍为账号级码", async () => {
	const settings = settingsWithRows([["llm-openai-codex", { enableProxy: true, proxyUrl: "http://127.0.0.1:7890" }]]);
	const ctx = makeCtx({ settings });
	// 多账号可枚举，但宿主未提供 OpenAICodexProxyManager：来源级失败，不返回 accounts。
	const noManager = fakeCodexModule({ accounts: CODEX_SUMMARIES });
	const result = await queryCodexUsage(ctx, { loadCodexConnect: async () => noManager });
	assert.equal(result.configured, true);
	assert.equal(result.failed, true);
	assert.equal(result.failedId, "codex");
	assert.equal(result.source, undefined);
	assert.match(result.failedReason, /宿主未提供代理管理器/);
	const body = await queryAccountUsage(ctx, {
		loadCodexConnect: async () => noManager,
		fetch: async () => { throw new Error("unexpected fetch"); },
	});
	assert.equal(body.failedCount, 1, "代理配置错误计入 failedCount（来源级失败，不缓存）");
	assert.equal(body.availableCount, 0);
	assert.equal(body.failures[0].id, "codex");
	assert.match(body.failures[0].reason, /宿主未提供代理管理器/);
	// 来源级失败（failedCount>0）不进入 60s 缓存：连续两次都重新查询。
	let proxyQueryCalls = 0;
	const cache = createAccountUsageCache({
		query: async () => {
			proxyQueryCalls += 1;
			return queryAccountUsage(ctx, {
				loadCodexConnect: async () => noManager,
				fetch: async () => { throw new Error("unexpected fetch"); },
			});
		},
	});
	await cache.get(false);
	await cache.get(false);
	assert.equal(proxyQueryCalls, 2, "来源级 proxy 失败不得缓存");

	// 代理已启用但地址缺失：同样是来源级失败。
	const noUrlSettings = settingsWithRows([["llm-openai-codex", { enableProxy: true }]]);
	const noUrl = await queryCodexUsage(makeCtx({ settings: noUrlSettings }), { loadCodexConnect: async () => noManager });
	assert.equal(noUrl.failed, true);
	assert.match(noUrl.failedReason, /代理已启用但未配置代理地址/);
	assert.equal(noUrl.source, undefined);

	// 设置读取异常 → 代理配置 unreadable：来源级失败且保留具体原因。
	const unreadableCtx = makeCtx({ settings: { describe: () => { throw new Error("boom"); } } });
	const unreadable = await queryCodexUsage(unreadableCtx, { loadCodexConnect: async () => noManager });
	assert.equal(unreadable.failed, true);
	assert.match(unreadable.failedReason, /读不到宿主设置/);
	assert.equal(unreadable.source, undefined);

	// 对照：无代理配置时活动账号额度读取失败仍是账号级 provider-unavailable（保留来源、不计 failedCount）。
	const normalMod = fakeCodexModule({
		accounts: CODEX_SUMMARIES,
		readError: Object.assign(new Error("HTTP 503"), { status: 503 }),
	});
	const normal = await queryCodexUsage(makeCtx({ settings: modernSettings() }), { loadCodexConnect: async () => normalMod });
	assert.equal(normal.failed, undefined);
	assert.equal(normal.source.accounts[0].failure, "provider-unavailable");
});

test("#113 Codex P3：旧插件形状 accounts()（无合法 accountKey）在 legacy 分支保留顶层 account 标签", async () => {
	const ctx = makeCtx({ settings: modernSettings() });
	const legacyShape = fakeCodexModule({
		accounts: [{ displayName: "Old Planner", maskedEmail: "o***@example.com", active: true }],
	});
	const result = await queryCodexUsage(ctx, { loadCodexConnect: async () => legacyShape });
	assert.equal(result.configured, true);
	assert.equal(result.source.accounts, undefined);
	assert.equal(result.source.windows.length, 1);
	assert.deepEqual(result.source.account, { displayName: "Old Planner", maskedEmail: "o***@example.com" });

	const fullEmailShape = fakeCodexModule({
		accounts: [{ displayName: "Old Planner", maskedEmail: "planner@example.com", active: true }],
	});
	const masked = await queryCodexUsage(ctx, { loadCodexConnect: async () => fullEmailShape });
	assert.equal(masked.source.account.maskedEmail, "pl••@example.com");
	assert.equal(JSON.stringify(masked).includes("planner@example.com"), false, "完整邮箱不得泄露");

	// 非 active 条目或无 displayName/maskedEmail 时不附加空标签。
	const noActiveShape = fakeCodexModule({
		accounts: [{ displayName: "Old Planner", maskedEmail: "o***@example.com", active: false }],
	});
	const noLabel = await queryCodexUsage(ctx, { loadCodexConnect: async () => noActiveShape });
	assert.equal(noLabel.source.account, undefined);
});

// ───────────────────── OpenCode Go 多账号 ─────────────────────

const GO_REFS = {
	a: "DSH_OPENCODE_GO_ACCOUNT_TEST_A",
	b: "DSH_OPENCODE_GO_ACCOUNT_TEST_B",
	c: "DSH_OPENCODE_GO_ACCOUNT_TEST_C",
};

function goSettings(accounts, activeRef = GO_REFS.b) {
	return settingsWithRows([[
		"opencode-go",
		{
			apiKeyEnv: activeRef,
			accounts: accounts ?? [
				{ id: "acc-a", name: "work-main", apiKeyEnv: GO_REFS.a, plan: "go" },
				{ id: "acc-b", name: "personal-lab", apiKeyEnv: GO_REFS.b, plan: "go" },
				{ id: "acc-c", name: "team-shared", apiKeyEnv: GO_REFS.c, plan: "go" },
			],
		},
	]]);
}

function goCredentials({ b = SECRET_B } = {}) {
	return credentialsFor(new Map([
		[GO_REFS.a, SECRET_A],
		[GO_REFS.b, b],
		[GO_REFS.c, SECRET_C],
	]));
}

test("#113 OpenCode Go：多账号逐账号额度、活动识别、失败隔离、无敏感字段泄露", async () => {
	const seenAuth = [];
	const fetchImpl = async (url, init) => {
		assert.equal(url, "https://opencode.ai/zen/go/v1/usage", "只允许固定官方 usage URL");
		const auth = init.headers.authorization;
		seenAuth.push(auth);
		if (auth === `Bearer ${SECRET_A}`) return jsonResponse(openCodeUsage(12, 40, 50));
		if (auth === `Bearer ${SECRET_B}`) return jsonResponse(openCodeUsage(62, 38, 12));
		if (auth === `Bearer ${SECRET_C}`) return jsonResponse({ error: "upstream down" }, { ok: false, status: 503 });
		throw new Error("unexpected credential");
	};
	const ctx = makeCtx({ settings: goSettings(), credentials: goCredentials() });
	const result = await queryOpenCodeUsage(ctx, { fetch: fetchImpl, timeoutMs: 1000 });
	assert.equal(result.configured, true);
	assert.equal(result.failed, undefined);
	const source = result.source;
	assert.equal(source.id, "opencode-go");
	assert.equal(source.title, "OpenCode Go");
	assert.equal(source.kind, "quota");
	assert.equal(source.accounts.length, 3);
	assertSingleActive(source);
	// 0.7.3：保留设置顺序（不移动 active）；启用账号省略 disabled 字段。
	assert.deepEqual(source.accounts.map((a) => a.id), ["acc-a", "acc-b", "acc-c"]);
	assert.deepEqual(source.accounts.map((a) => a.label), ["work-main", "personal-lab", "team-shared"]);
	assert.deepEqual(source.accounts.map((a) => a.active), [false, true, false]);
	for (const account of source.accounts) {
		assert.equal(Object.prototype.hasOwnProperty.call(account, "disabled"), false, "启用账号省略 disabled 字段");
	}
	assert.equal(source.accounts[0].available, true);
	assert.equal(source.accounts[0].windows[0].remainingPercent, 88);
	assert.equal(source.accounts[1].available, true);
	assert.equal(source.accounts[1].windows[0].remainingPercent, 38);
	assert.equal(source.accounts[2].available, false);
	assert.equal(source.accounts[2].failure, "provider-unavailable");
	assert.equal(source.accounts[2].windows, undefined);
	assert.deepEqual(source.windows.map((w) => w.remainingPercent), [38, 62, 88], "top-level 为活动账号窗口");
	assert.equal(seenAuth.length, 3);
	const text = JSON.stringify(result);
	for (const secret of [SECRET_A, SECRET_B, SECRET_C, GO_REFS.a, GO_REFS.b, GO_REFS.c, "DSH_OPENCODE_GO_ACCOUNT_"]) {
		assert.equal(text.includes(secret), false, `响应不得包含 ${secret}`);
	}
	assert.equal(text.includes("upstream down"), false, "不返回上游错误原文");
});

test("#113 OpenCode Go：缺凭据账号隔离为 missing-credential，其余账号不受影响", async () => {
	const credentials = credentialsFor(new Map([
		[GO_REFS.a, SECRET_A],
		[GO_REFS.c, SECRET_C],
	]));
	const fetched = [];
	const fetchImpl = async (_url, init) => {
		fetched.push(init.headers.authorization);
		if (init.headers.authorization === `Bearer ${SECRET_A}`) return jsonResponse(openCodeUsage(20, 20, 20));
		return jsonResponse(openCodeUsage(50, 50, 50));
	};
	const ctx = makeCtx({ settings: goSettings(), credentials });
	const result = await queryOpenCodeUsage(ctx, { fetch: fetchImpl });
	const source = result.source;
	assertSingleActive(source);
	// 保留设置顺序 A、B、C；活动账号为 settings.apiKeyEnv 对应的 B。
	assert.equal(source.accounts[0].id, "acc-a");
	assert.equal(source.accounts[0].available, true);
	assert.equal(source.accounts[0].windows[0].remainingPercent, 80);
	assert.equal(source.accounts[1].id, "acc-b");
	assert.equal(source.accounts[1].active, true, "活动账号为 settings.apiKeyEnv 对应账号");
	assert.equal(source.accounts[1].available, false);
	assert.equal(source.accounts[1].failure, "missing-credential");
	assert.equal(source.accounts[2].id, "acc-c");
	assert.equal(source.accounts[2].available, true);
	assert.equal(source.accounts[2].windows[0].remainingPercent, 50);
	assert.equal(fetched.length, 2, "缺凭据账号不发起请求");
	assert.equal(source.windows, undefined, "活动账号失败时 top-level 配额字段省略");
	assert.equal(JSON.stringify(result).includes(SECRET_A), false);
});

test("#113 OpenCode Go：活动账号失败但其它可用仍保留来源，不触发 partial", async () => {
	const fetchImpl = async (_url, init) => {
		if (init.headers.authorization === `Bearer ${SECRET_B}`) {
			throw Object.assign(new Error(`boom ${SECRET_B}`), { name: "TimeoutError" });
		}
		if (init.headers.authorization === `Bearer ${SECRET_A}`) return jsonResponse(openCodeUsage(10, 10, 10));
		return jsonResponse(openCodeUsage(30, 30, 30));
	};
	const ctx = makeCtx({ settings: goSettings(), credentials: goCredentials() });
	const result = await queryOpenCodeUsage(ctx, { fetch: fetchImpl });
	const source = result.source;
	assert.equal(result.configured, true);
	assert.equal(result.failed, undefined);
	assertSingleActive(source);
	assert.equal(source.accounts[0].available, true);
	assert.equal(source.accounts[1].active, true);
	assert.equal(source.accounts[1].available, false);
	assert.equal(source.accounts[1].failure, "timeout");
	assert.equal(source.accounts[2].available, true);
	assert.equal(source.windows, undefined);
	assert.equal(JSON.stringify(result).includes("boom"), false);
});

test("#113 OpenCode Go P1-A：已存 legacy 条目被接受并参与全量账号查询（整来源不失败）", async () => {
	const legacyRef = "OPENCODE_API_KEY";
	const workRef = "DSH_OPENCODE_GO_ACCOUNT_WORK";
	const settings = settingsWithRows([[
		"opencode-go",
		{
			apiKeyEnv: legacyRef,
			accounts: [
				{ id: `legacy:${legacyRef}`, name: "", apiKeyEnv: legacyRef },
				{ id: "0123456789abcdef0123456789abcdef", name: "work-main", apiKeyEnv: workRef, plan: "go" },
			],
		},
	]]);
	const credentials = credentialsFor(new Map([[legacyRef, SECRET_A], [workRef, SECRET_B]]));
	const seenAuth = [];
	const fetchImpl = async (url, init) => {
		assert.equal(url, "https://opencode.ai/zen/go/v1/usage");
		const auth = init.headers.authorization;
		seenAuth.push(auth);
		if (auth === `Bearer ${SECRET_A}`) return jsonResponse(openCodeUsage(10, 20, 30));
		if (auth === `Bearer ${SECRET_B}`) return jsonResponse(openCodeUsage(40, 50, 60));
		throw new Error("unexpected credential");
	};
	const ctx = makeCtx({ settings, credentials });
	const result = await queryOpenCodeUsage(ctx, { fetch: fetchImpl });
	assert.equal(result.configured, true);
	assert.equal(result.failed, undefined, "合法 legacy 条目不得导致来源级失败");
	const source = result.source;
	assert.equal(source.accounts.length, 2);
	assertSingleActive(source);
	assert.equal(source.accounts[0].active, true);
	assert.match(source.accounts[0].id, /^legacy-[0-9a-f]{32}$/);
	assert.equal(source.accounts[0].id.includes(legacyRef), false);
	assert.equal(source.accounts[0].id.includes("legacy:"), false);
	assert.equal(source.accounts[0].label, "Account 1");
	assert.equal(source.accounts[0].available, true);
	assert.equal(source.accounts[0].windows[0].remainingPercent, 90);
	assert.equal(source.accounts[1].id, "0123456789abcdef0123456789abcdef");
	assert.equal(source.accounts[1].label, "work-main");
	assert.equal(source.accounts[1].available, true);
	assert.equal(source.accounts[1].windows[0].remainingPercent, 60);
	assert.deepEqual(source.windows.map((w) => w.remainingPercent), [90, 80, 70], "top-level 为 legacy 活动账号摘要");
	assert.equal(seenAuth.length, 2, "legacy 与普通账号都按各自 apiKeyEnv 解析凭据并查询");
	const text = JSON.stringify(result);
	for (const secret of [SECRET_A, SECRET_B, legacyRef, workRef, "DSH_OPENCODE_GO_ACCOUNT_", "legacy:"]) {
		assert.equal(text.includes(secret), false, `响应不得包含 ${secret}`);
	}
	assert.equal(seenAuth.includes(`Bearer ${SECRET_A}`), true);
	assert.equal(seenAuth.includes(`Bearer ${SECRET_B}`), true);
});

test("#113 activeRef 未命中 accounts 时回退 accounts[0]（0.7.3 不合成 legacy 活跃账号）", async () => {
	const legacyRef = "OPENCODE_API_KEY";
	const workRef = "DSH_OPENCODE_GO_ACCOUNT_WORK";
	const settings = settingsWithRows([[
		"opencode-go",
		{
			apiKeyEnv: legacyRef,
			accounts: [
				{ id: "work-main-id", name: "work-main", apiKeyEnv: workRef, plan: "go" },
			],
		},
	]]);
	const seenAuth = [];
	const fetchImpl = async (_url, init) => {
		seenAuth.push(init.headers.authorization);
		return jsonResponse(openCodeUsage(40, 50, 60));
	};
	const ctx = makeCtx({ settings, credentials: credentialsFor(new Map([[legacyRef, SECRET_A], [workRef, SECRET_B]])) });
	const result = await queryOpenCodeUsage(ctx, { fetch: fetchImpl });
	assert.equal(result.configured, true);
	assert.equal(result.failed, undefined);
	const source = result.source;
	assert.equal(source.accounts.length, 1, "不合成 legacy 活跃账号");
	assert.deepEqual(source.accounts.map((a) => a.id), ["work-main-id"]);
	assert.equal(source.accounts[0].active, true, "activeRef 未命中时活动回退 accounts[0]");
	assert.equal(source.accounts[0].available, true);
	assert.deepEqual(source.windows.map((w) => w.remainingPercent), [60, 50, 40]);
	assert.deepEqual(seenAuth, [`Bearer ${SECRET_B}`], "未命中的顶层 ref 不解析凭据/不查询");
	const text = JSON.stringify(result);
	for (const secret of [legacyRef, workRef, "DSH_OPENCODE_GO_ACCOUNT_"]) {
		assert.equal(text.includes(secret), false, `响应不得包含 ${secret}`);
	}
});

test("#113 OpenCode Go：单账号 legacy 路径先尊重设置行 apiKeyEnv（opencode-go 优先、兼容回退 llm-opencode-go），再回退旧 llm-pi-ai/record/env 链", async () => {
	const newRef = "DSH_OPENCODE_GO_ACCOUNT_LEGACY_SINGLE";
	const oldRef = "OPENCODE_GO_LEGACY_TEST_KEY";
	let authSeen;
	const fetchImpl = async (_url, init) => {
		authSeen = init.headers.authorization;
		return jsonResponse(openCodeUsage(10, 20, 30));
	};
	// 主命名空间 opencode-go（profile 插件条目 id）的 legacy 路径。
	const primarySettings = settingsWithRows([
		["opencode-go", { apiKeyEnv: newRef, accounts: [] }],
		["llm-pi-ai", { providers: { "opencode-go": { apiKeyEnv: oldRef } } }],
	]);
	// 两个 ref 都有凭据时优先用 opencode-go.apiKeyEnv。
	const both = await queryOpenCodeUsage(makeCtx({
		settings: primarySettings,
		credentials: credentialsFor(new Map([[newRef, SECRET_A], [oldRef, SECRET_B]])),
	}), { fetch: fetchImpl });
	assert.equal(both.configured, true);
	assert.equal(both.source.accounts, undefined);
	assert.equal(authSeen, `Bearer ${SECRET_A}`);
	assert.deepEqual(both.source.windows.map((w) => w.remainingPercent), [90, 80, 70]);

	// 首选 ref 缺凭据时回退旧 llm-pi-ai 链。
	const fallback = await queryOpenCodeUsage(makeCtx({
		settings: primarySettings,
		credentials: credentialsFor(new Map([[oldRef, SECRET_B]])),
	}), { fetch: fetchImpl });
	assert.equal(fallback.configured, true);
	assert.equal(fallback.source.accounts, undefined);
	assert.equal(authSeen, `Bearer ${SECRET_B}`, "首选 ref 不可用时回退旧链");

	// opencode-go 行存在但省略 apiKeyEnv：按插件 accountRefOf 默认 OPENCODE_API_KEY。
	const defaultSettings = settingsWithRows([["opencode-go", { accounts: null }]]);
	const defaultRef = await queryOpenCodeUsage(makeCtx({
		settings: defaultSettings,
		credentials: credentialsFor(new Map([["OPENCODE_API_KEY", SECRET_C]])),
	}), { fetch: fetchImpl });
	assert.equal(defaultRef.source.accounts, undefined);
	assert.equal(authSeen, `Bearer ${SECRET_C}`);

	// 无 opencode-go 行但存在旧迁移 id llm-opencode-go：兼容回退并尊重其 apiKeyEnv。
	const legacyRowSettings = settingsWithRows([
		["llm-opencode-go", { apiKeyEnv: newRef, accounts: [] }],
		["llm-pi-ai", { providers: { "opencode-go": { apiKeyEnv: oldRef } } }],
	]);
	const legacyRow = await queryOpenCodeUsage(makeCtx({
		settings: legacyRowSettings,
		credentials: credentialsFor(new Map([[newRef, SECRET_A], [oldRef, SECRET_B]])),
	}), { fetch: fetchImpl });
	assert.equal(legacyRow.configured, true);
	assert.equal(legacyRow.source.accounts, undefined);
	assert.equal(authSeen, `Bearer ${SECRET_A}`, "旧迁移 id 回退仍尊重该行 apiKeyEnv");
	const legacyRowFallback = await queryOpenCodeUsage(makeCtx({
		settings: legacyRowSettings,
		credentials: credentialsFor(new Map([[oldRef, SECRET_B]])),
	}), { fetch: fetchImpl });
	assert.equal(legacyRowFallback.configured, true);
	assert.equal(authSeen, `Bearer ${SECRET_B}`);

	// 仅靠旧链（无任何 OpenCode Go 设置行）时仍兼容旧行为。
	const oldOnlySettings = settingsWithRows([[
		"llm-pi-ai",
		{ providers: { "opencode-go": { apiKeyEnv: oldRef } } },
	]]);
	const oldOnly = await queryOpenCodeUsage(makeCtx({
		settings: oldOnlySettings,
		credentials: credentialsFor(new Map([[oldRef, SECRET_B]])),
	}), { fetch: fetchImpl });
	assert.equal(oldOnly.source.accounts, undefined);
	assert.equal(authSeen, `Bearer ${SECRET_B}`);
});

test("#113 OpenCode Go P2：整体预算可配置，超预算未完成账号按账号级 timeout 收口且不拖死整源", async () => {
	assert.equal(OPENCODE_ACCOUNT_TIMEOUT_MS, 15_000);
	assert.equal(OPENCODE_MULTI_ACCOUNT_BUDGET_MS, 60_000);
	const settings = goSettings();
	const credentials = goCredentials();
	// 活动账号 B 与 team-shared C 挂起且忽略 abort；A 立即成功。
	const fetchImpl = async (_url, init) => {
		if (init.headers.authorization === `Bearer ${SECRET_A}`) return jsonResponse(openCodeUsage(10, 20, 30));
		return new Promise(() => {});
	};
	const started = Date.now();
	const result = await queryOpenCodeUsage(makeCtx({ settings, credentials }), {
		fetch: fetchImpl,
		budgetMs: 60,
		timeoutMs: 5_000,
	});
	const elapsed = Date.now() - started;
	assert.ok(elapsed < 1_000, `到预算应及时收口（实际 ${elapsed}ms）`);
	assert.equal(result.configured, true);
	assert.equal(result.failed, undefined, "账号级 timeout 不计来源级失败");
	assertSingleActive(result.source);
	// 保留设置顺序 A、B、C；活动账号 B（索引 1）timeout，A 可用，C timeout。
	assert.deepEqual(result.source.accounts.map((a) => a.id), ["acc-a", "acc-b", "acc-c"]);
	assert.equal(result.source.accounts[0].available, true);
	assert.equal(result.source.accounts[0].windows[0].remainingPercent, 90);
	assert.equal(result.source.accounts[1].active, true);
	assert.equal(result.source.accounts[1].available, false);
	assert.equal(result.source.accounts[1].failure, "timeout");
	assert.equal(result.source.accounts[2].available, false);
	assert.equal(result.source.accounts[2].failure, "timeout");
	assert.equal(result.source.windows, undefined, "活动账号失败时 top-level 配额字段省略");
	const body = await queryAccountUsage(makeCtx({ settings, credentials }), {
		fetch: fetchImpl,
		budgetMs: 60,
		timeoutMs: 5_000,
		loadCodexConnect: async () => { throw new Error("missing"); },
	});
	assert.equal(body.failedCount, 0, "预算超时属于账号级失败：来源保留、可缓存");
	assert.equal(body.availableCount, 1);

	// 单账号超时独立于整体预算：6 个账号、并发 4，前 4 个挂起；预算 80ms 内排队账号也按 timeout 收口。
	const accounts = Array.from({ length: 6 }, (_, i) => ({
		id: `acc-hang-${i}`,
		name: `hang-${i}`,
		apiKeyEnv: `DSH_OPENCODE_GO_ACCOUNT_HANG${i}`,
	}));
	const hangMap = new Map(accounts.map((a, i) => [a.apiKeyEnv, `secret-hang-${i}`]));
	const allHang = async () => new Promise(() => {});
	const startedAll = Date.now();
	const allResult = await queryOpenCodeUsage(makeCtx({
		settings: goSettings(accounts, "DSH_OPENCODE_GO_ACCOUNT_HANG0"),
		credentials: credentialsFor(hangMap),
	}), { fetch: allHang, budgetMs: 80, timeoutMs: 5_000 });
	const allElapsed = Date.now() - startedAll;
	assert.ok(allElapsed < 1_000, `排队账号也应被预算收口（实际 ${allElapsed}ms）`);
	assert.equal(allResult.configured, true);
	assert.equal(allResult.failed, undefined);
	assertSingleActive(allResult.source);
	assert.equal(allResult.source.accounts.length, 6);
	for (const account of allResult.source.accounts) {
		assert.equal(account.available, false);
		assert.equal(account.failure, "timeout");
	}
});

test("#113 OpenCode Go：并发有界（≤4）且保持设置顺序", async () => {
	const accounts = Array.from({ length: 6 }, (_, index) => ({
		id: `acc-${index}`,
		name: `account-${index}`,
		apiKeyEnv: `DSH_OPENCODE_GO_ACCOUNT_CONC${index}`,
	}));
	const map = new Map(accounts.map((account, index) => [account.apiKeyEnv, `secret-conc-${index}`]));
	let active = 0;
	let maxActive = 0;
	const fetchImpl = async (_url, init) => {
		active += 1;
		maxActive = Math.max(maxActive, active);
		await new Promise((resolve) => setTimeout(resolve, 5));
		active -= 1;
		const index = Number(init.headers.authorization.split("-").pop());
		return jsonResponse(openCodeUsage(index, index, index));
	};
	const ctx = makeCtx({
		settings: goSettings(accounts, "DSH_OPENCODE_GO_ACCOUNT_CONC0"),
		credentials: credentialsFor(map),
	});
	const result = await queryOpenCodeUsage(ctx, { fetch: fetchImpl });
	assert.equal(maxActive, 4, "并发上限为 4");
	assert.deepEqual(result.source.accounts.map((a) => a.id), accounts.map((a) => a.id));
	assertSingleActive(result.source);
});

test("#113 OpenCode Go：legacy 单凭据回退（无多账号能力时行为不变）", async () => {
	const settings = settingsWithRows([[
		"llm-pi-ai",
		{ providers: { "opencode-go": { apiKeyEnv: "OPENCODE_GO_LEGACY_TEST_KEY" } } },
	]]);
	const credentials = credentialsFor(new Map([["OPENCODE_GO_LEGACY_TEST_KEY", SECRET_A]]));
	const ctx = makeCtx({ settings, credentials });
	const urls = [];
	const okFetch = async (url) => {
		urls.push(url);
		return jsonResponse(openCodeUsage(12, 40, 50));
	};
	const ok = await queryOpenCodeUsage(ctx, { fetch: okFetch });
	assert.equal(ok.configured, true);
	assert.equal(ok.source.id, "opencode-go");
	assert.equal(ok.source.accounts, undefined, "legacy 不返回 accounts[]");
	assert.deepEqual(ok.source.windows.map((w) => w.remainingPercent), [88, 60, 50]);
	assert.deepEqual(urls, ["https://opencode.ai/zen/go/v1/usage"]);

	const failFetch = async () => jsonResponse({ error: "secret body" }, { ok: false, status: 503 });
	const failed = await queryOpenCodeUsage(ctx, { fetch: failFetch });
	assert.equal(failed.configured, true);
	assert.equal(failed.failed, true);
	assert.equal(failed.failedId, "opencode-go");
	assert.equal(failed.failedReason, "HTTP 503");
	assert.equal(failed.source, undefined);

	const timeoutFetch = async () => {
		throw Object.assign(new Error(`timeout ${SECRET_A}`), { name: "TimeoutError" });
	};
	const timedOut = await queryOpenCodeUsage(ctx, { fetch: timeoutFetch });
	assert.equal(timedOut.failed, true);
	assert.match(timedOut.failedReason, /^timeout（.+）$/);
	assert.equal(JSON.stringify(timedOut).includes("sk-synthetic-secret"), false);

	const noKeyCtx = makeCtx({ settings, credentials: credentialsFor(new Map()) });
	const missing = await queryOpenCodeUsage(noKeyCtx, { fetch: okFetch });
	assert.equal(missing.configured, false);
});

test("#113 OpenCode Go：accounts 为空/缺失时退化 legacy；来源级失败计入 failedCount", async () => {
	const legacySettings = settingsWithRows([[
		"llm-pi-ai",
		{ providers: { "opencode-go": { apiKeyEnv: "OPENCODE_GO_LEGACY_TEST_KEY" } } },
	]]);
	const credentials = credentialsFor(new Map([["OPENCODE_GO_LEGACY_TEST_KEY", SECRET_A]]));
	const fetchImpl = async () => jsonResponse(openCodeUsage(10, 20, 30));
	for (const value of [
		{ apiKeyEnv: "OPENCODE_API_KEY", accounts: [] },
		{ apiKeyEnv: "OPENCODE_API_KEY" },
		{ apiKeyEnv: "OPENCODE_API_KEY", accounts: null },
	]) {
		const settings = {
			describe: () => [
				{ ns: "opencode-go", value },
				{ ns: "llm-pi-ai", value: { providers: { "opencode-go": { apiKeyEnv: "OPENCODE_GO_LEGACY_TEST_KEY" } } } },
			],
		};
		const result = await queryOpenCodeUsage(makeCtx({ settings, credentials }), { fetch: fetchImpl });
		assert.equal(result.source.accounts, undefined);
		assert.equal(result.source.windows.length, 3);
	}

	// 设置读取抛错 → 来源级失败（不返回 source、不发 fetch）
	let fetchCalls = 0;
	const throwingCtx = makeCtx({
		settings: { describe: () => { throw new Error("settings boom"); } },
		credentials,
	});
	const failed = await queryOpenCodeUsage(throwingCtx, { fetch: async () => { fetchCalls += 1; return fetchImpl(); } });
	assert.equal(failed.configured, true);
	assert.equal(failed.failed, true);
	assert.equal(failed.failedId, "opencode-go");
	assert.equal(failed.source, undefined);
	assert.equal(fetchCalls, 0);
	assert.equal(JSON.stringify(failed).includes("settings boom"), false);

	// 账号配置非法（如重复 id / 非数组）→ 来源级失败
	for (const value of [
		{ accounts: [{ id: "dup", name: "A", apiKeyEnv: "K_A" }, { id: "dup", name: "B", apiKeyEnv: "K_B" }] },
		{ accounts: "bad" },
		{ accounts: [{ id: "bad", name: "  ", apiKeyEnv: "K_A" }] },
		{ accounts: [{ id: "bad", name: "A", apiKeyEnv: "K_A", enabled: "yes" }] },
	]) {
		const ctx = makeCtx({
			settings: settingsWithRows([
				["opencode-go", value],
				["llm-pi-ai", { providers: { "opencode-go": { apiKeyEnv: "OPENCODE_GO_LEGACY_TEST_KEY" } } }],
			]),
			credentials: credentialsFor(new Map([["OPENCODE_GO_LEGACY_TEST_KEY", SECRET_A]])),
		});
		const bad = await queryOpenCodeUsage(ctx, { fetch: fetchImpl });
		assert.equal(bad.configured, true);
		assert.equal(bad.failed, true);
		assert.equal(bad.failedId, "opencode-go");
		assert.equal(bad.source, undefined);
		assert.equal(JSON.stringify(bad).includes("OPENCODE_GO_LEGACY_TEST_KEY"), false);
	}
	// 来源级失败不应被当作 legacy 成功（旧设置仍被读取时也不能降级吞错）
	const mixed = await queryOpenCodeUsage(makeCtx({
		settings: settingsWithRows([
			["opencode-go", { accounts: [{ id: "bad", name: "", apiKeyEnv: "K_A" }] }],
			["llm-pi-ai", { providers: { "opencode-go": { apiKeyEnv: "OPENCODE_GO_LEGACY_TEST_KEY" } } }],
		]),
		credentials,
	}), { fetch: fetchImpl });
	assert.equal(mixed.failed, true);
	assert.equal(mixed.source, undefined);
});

test("#113 OpenCode Go：旧宿主无 settings 服务时仍走 legacy 凭据解析", async () => {
	const ctx = {
		get: (name) => (name === "credentials" ? {
			async resolve(ref) {
				return ref === "OPENCODE_GO_API_KEY" ? { value: SECRET_A } : undefined;
			},
			async readRecord() { return undefined; },
		} : undefined),
	};
	const result = await queryOpenCodeUsage(ctx, {
		fetch: async () => jsonResponse(openCodeUsage(10, 20, 30)),
	});
	assert.equal(result.configured, true);
	assert.equal(result.source.accounts, undefined);
	assert.equal(result.source.windows.length, 3);
});

// ───────────────────── GitHub #113：设置命名空间（opencode-go）与 label 邮箱脱敏 ─────────────────────

test("#113 真实 profile 形态：ns=opencode-go 两账号 + active apiKeyEnv 返回 accounts[]（邮箱 label 脱敏）", async () => {
	const activeRef = "DSH_OPENCODE_GO_ACCOUNT_28EEB7E8743F953CBFE81EF62A333613";
	const otherRef = "DSH_OPENCODE_GO_ACCOUNT_HOME_PC";
	const settings = settingsWithRows([[
		"opencode-go",
		{
			apiKeyEnv: activeRef,
			accounts: [
				{ id: "acc-homepc", name: "Opencode-HomePC", apiKeyEnv: otherRef, plan: "go" },
				{ id: "acc-email", name: "ahu.marktrue@qq.com", apiKeyEnv: activeRef, plan: "go" },
			],
		},
	]]);
	const credentials = credentialsFor(new Map([[activeRef, SECRET_A], [otherRef, SECRET_B]]));
	const seenAuth = [];
	const fetchImpl = async (_url, init) => {
		const auth = init.headers.authorization;
		seenAuth.push(auth);
		if (auth === `Bearer ${SECRET_A}`) return jsonResponse(openCodeUsage(10, 20, 30));
		if (auth === `Bearer ${SECRET_B}`) return jsonResponse(openCodeUsage(40, 50, 60));
		throw new Error("unexpected credential");
	};
	const result = await queryOpenCodeUsage(makeCtx({ settings, credentials }), { fetch: fetchImpl });
	assert.equal(result.configured, true);
	assert.equal(result.failed, undefined);
	const source = result.source;
	assert.ok(Array.isArray(source.accounts), "真实 profile 的 opencode-go 设置行必须产出 accounts[]");
	assert.equal(source.accounts.length, 2);
	assertSingleActive(source);
	assert.deepEqual(source.accounts.map((a) => a.id), ["acc-homepc", "acc-email"], "0.7.3 保留设置顺序，不移动 active");
	assert.deepEqual(source.accounts.map((a) => a.active), [false, true]);
	assert.equal(source.accounts[0].label, "Opencode-HomePC");
	assert.equal(source.accounts[1].label, "ah••@qq.com");
	assert.equal(source.accounts[0].available, true);
	assert.equal(source.accounts[0].windows[0].remainingPercent, 60);
	assert.equal(source.accounts[1].available, true);
	assert.equal(source.accounts[1].windows[0].remainingPercent, 90);
	assert.deepEqual(source.windows.map((w) => w.remainingPercent), [90, 80, 70], "top-level 为活动账号窗口");
	assert.deepEqual(seenAuth.sort(), [`Bearer ${SECRET_A}`, `Bearer ${SECRET_B}`].sort());
	const text = JSON.stringify(result);
	for (const secret of [SECRET_A, SECRET_B, activeRef, otherRef, "DSH_OPENCODE_GO_ACCOUNT_", "ahu.marktrue@qq.com", "ahu.marktrue", "apiKeyEnv"]) {
		assert.equal(text.includes(secret), false, `响应不得包含 ${secret}`);
	}
});

test("#113 设置命名空间：opencode-go 优先；缺失才回退 llm-opencode-go；两行并存不合并/不因旧行更完整而误用", async () => {
	const primaryRef = "DSH_OPENCODE_GO_ACCOUNT_PRIMARY";
	const fallbackRef = "DSH_OPENCODE_GO_ACCOUNT_FALLBACK";
	const fallbackRef2 = "DSH_OPENCODE_GO_ACCOUNT_FALLBACK2";
	const credentials = credentialsFor(new Map([
		[primaryRef, SECRET_A],
		[fallbackRef, SECRET_B],
		[fallbackRef2, SECRET_C],
	]));
	const seenAuth = [];
	const fetchImpl = async (_url, init) => {
		seenAuth.push(init.headers.authorization);
		if (init.headers.authorization === `Bearer ${SECRET_A}`) return jsonResponse(openCodeUsage(10, 20, 30));
		return jsonResponse(openCodeUsage(40, 50, 60));
	};
	const fallbackAccounts = [
		{ id: "fallback-one", name: "Fallback One", apiKeyEnv: fallbackRef },
		{ id: "fallback-two", name: "Fallback Two", apiKeyEnv: fallbackRef2 },
	];
	// 两行都存在：opencode-go 只有 1 个账号；llm-opencode-go “更完整”（2 账号）但不得被合并/错用。
	const bothRows = settingsWithRows([
		["opencode-go", { apiKeyEnv: primaryRef, accounts: [{ id: "primary-only", name: "Primary Only", apiKeyEnv: primaryRef }] }],
		["llm-opencode-go", { apiKeyEnv: fallbackRef, accounts: fallbackAccounts }],
	]);
	const primaryResult = await queryOpenCodeUsage(makeCtx({ settings: bothRows, credentials }), { fetch: fetchImpl });
	assert.equal(primaryResult.configured, true);
	assert.equal(primaryResult.failed, undefined);
	assert.deepEqual(primaryResult.source.accounts.map((a) => a.id), ["primary-only"]);
	assert.equal(primaryResult.source.accounts[0].label, "Primary Only");
	assert.deepEqual(seenAuth, [`Bearer ${SECRET_A}`], "只查询 opencode-go 行账号，不合并旧迁移行");

	// 仅 llm-opencode-go 存在：兼容回退，读取它的 accounts。
	seenAuth.length = 0;
	const legacyOnly = settingsWithRows([
		["llm-opencode-go", { apiKeyEnv: fallbackRef, accounts: fallbackAccounts }],
	]);
	const legacyResult = await queryOpenCodeUsage(makeCtx({ settings: legacyOnly, credentials }), { fetch: fetchImpl });
	assert.equal(legacyResult.configured, true);
	assert.equal(legacyResult.failed, undefined);
	assert.equal(legacyResult.source.accounts.length, 2);
	assert.deepEqual(legacyResult.source.accounts.map((a) => a.id), ["fallback-one", "fallback-two"]);
	assert.deepEqual(legacyResult.source.accounts.map((a) => a.active), [true, false]);
	assert.deepEqual(seenAuth.sort(), [`Bearer ${SECRET_B}`, `Bearer ${SECRET_C}`].sort());
});

test("#113 设置命名空间：opencode-go 行存在但 accounts 缺失/空/null 时走 legacy 且只用该行 apiKeyEnv（不回退旧行）", async () => {
	const primaryRef = "DSH_OPENCODE_GO_ACCOUNT_PRIMARY_SINGLE";
	const fallbackRef = "DSH_OPENCODE_GO_ACCOUNT_FALLBACK_SINGLE";
	let authSeen;
	const fetchImpl = async (_url, init) => {
		authSeen = init.headers.authorization;
		return jsonResponse(openCodeUsage(10, 20, 30));
	};
	for (const primaryAccounts of [undefined, null, []]) {
		const primaryValue = { apiKeyEnv: primaryRef };
		if (primaryAccounts !== undefined) primaryValue.accounts = primaryAccounts;
		const settings = settingsWithRows([
			["opencode-go", primaryValue],
			["llm-opencode-go", {
				apiKeyEnv: fallbackRef,
				accounts: [
					{ id: "fallback-one", name: "Fallback One", apiKeyEnv: fallbackRef },
					{ id: "fallback-two", name: "Fallback Two", apiKeyEnv: fallbackRef },
				],
			}],
		]);
		const result = await queryOpenCodeUsage(makeCtx({
			settings,
			credentials: credentialsFor(new Map([[primaryRef, SECRET_A], [fallbackRef, SECRET_B]])),
		}), { fetch: fetchImpl });
		assert.equal(result.configured, true);
		assert.equal(result.source.accounts, undefined, "opencode-go 行存在时不得回退合并旧行 accounts");
		assert.equal(authSeen, `Bearer ${SECRET_A}`, "legacy 路径只使用 opencode-go 行 apiKeyEnv");
	}
});

test("#113 设置读取错误：主行/回退行读取抛错均来源级失败（不 fetch、不泄露原文），非法配置不被旧行合法掩盖", async () => {
	let fetchCalls = 0;
	const countingFetch = async () => {
		fetchCalls += 1;
		return jsonResponse(openCodeUsage(10, 20, 30));
	};
	// 主行读取抛错（describe throws）
	const primaryThrow = await queryOpenCodeUsage(makeCtx({
		settings: { describe: () => { throw new Error("primary-boom-secret"); } },
		credentials: credentialsFor(new Map([["OPENCODE_API_KEY", SECRET_A]])),
	}), { fetch: countingFetch });
	assert.equal(primaryThrow.configured, true);
	assert.equal(primaryThrow.failed, true);
	assert.equal(primaryThrow.failedId, "opencode-go");
	assert.equal(primaryThrow.source, undefined);
	assert.equal(fetchCalls, 0);
	assert.equal(JSON.stringify(primaryThrow).includes("primary-boom-secret"), false);

	// 主行不存在、回退行读取抛错（get 对 opencode-go 返回 undefined，对 llm-opencode-go 抛错）
	const fallbackThrow = await queryOpenCodeUsage(makeCtx({
		settings: {
			get: (ns) => {
				if (ns === "opencode-go") return undefined;
				throw new Error("fallback-boom-secret");
			},
		},
		credentials: credentialsFor(new Map([["OPENCODE_API_KEY", SECRET_A]])),
	}), { fetch: countingFetch });
	assert.equal(fallbackThrow.configured, true);
	assert.equal(fallbackThrow.failed, true);
	assert.equal(fallbackThrow.failedId, "opencode-go");
	assert.equal(fallbackThrow.source, undefined);
	assert.equal(fetchCalls, 0);
	assert.equal(JSON.stringify(fallbackThrow).includes("fallback-boom-secret"), false);

	// 主行读取成功但账号配置非法（新 ns）→ 来源级失败；不因旧行合法而掩盖。
	const invalidPrimary = await queryOpenCodeUsage(makeCtx({
		settings: settingsWithRows([
			["opencode-go", { accounts: "bad" }],
			["llm-opencode-go", { accounts: [{ id: "ok", name: "OK", apiKeyEnv: "OPENCODE_API_KEY" }] }],
		]),
		credentials: credentialsFor(new Map([["OPENCODE_API_KEY", SECRET_A]])),
	}), { fetch: countingFetch });
	assert.equal(invalidPrimary.configured, true);
	assert.equal(invalidPrimary.failed, true);
	assert.equal(invalidPrimary.failedId, "opencode-go");
	assert.equal(invalidPrimary.source, undefined);
	assert.equal(fetchCalls, 0);
});

test("#113 label 邮箱脱敏：完整邮箱就地遮罩、非邮箱名不变、不泄露完整本地部分（含截断前脱敏）", () => {
	assert.equal(sanitizeAccountLabel("ahu.marktrue@qq.com", 0), "ah••@qq.com");
	assert.equal(sanitizeAccountLabel("Opencode-HomePC", 0), "Opencode-HomePC");
	assert.equal(sanitizeAccountLabel("Work (a.b@Example.COM)", 0), "Work (a••@Example.COM)");
	assert.equal(sanitizeAccountLabel("ab@qq.com", 0), "a••@qq.com");
	assert.equal(sanitizeAccountLabel("a@qq.com", 0), "••@qq.com");
	assert.equal(sanitizeAccountLabel("p***@example.com", 0), "p***@example.com");
	assert.equal(sanitizeAccountLabel("  ", 2), "Account 3");
	assert.equal(maskEmailsInLabel("user@example.com"), "us••@example.com");
	// 先脱敏再截断：即使 maxLength 很短也不会留下完整本地部分。
	assert.equal(sanitizeAccountLabel("averylongemail@longdomain.example", 0, 12), "av••@longdo…");

	// parse 层：两个同前缀邮箱均脱敏且 id 仍唯一；非邮箱名保持。
	const parsed = parseOpenCodeAccounts({
		apiKeyEnv: "OPENCODE_API_KEY",
		accounts: [
			{ id: "mail-a", name: "ahu.marktrue@qq.com", apiKeyEnv: "OPENCODE_API_KEY" },
			{ id: "mail-b", name: "ahu.other@qq.com", apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_B" },
			{ id: "plain", name: "Opencode-HomePC", apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_C" },
		],
	});
	assert.equal(parsed.multi, true);
	assert.equal(parsed.accounts[0].label, "ah••@qq.com");
	assert.equal(parsed.accounts[1].label, "ah••@qq.com");
	assert.equal(parsed.accounts[2].label, "Opencode-HomePC");
	assert.notEqual(parsed.accounts[0].id, parsed.accounts[1].id);
	const parsedText = JSON.stringify(parsed);
	assert.equal(parsedText.includes("ahu.marktrue"), false);
	assert.equal(parsedText.includes("ahu.other"), false);
});

test("#113 共享 label 脱敏同样覆盖 Codex displayName 中的完整邮箱，不破坏既有 maskedEmail 逻辑", async () => {
	const mod = fakeCodexModule({
		accounts: [{
			accountKey: "acct_owner",
			displayName: "owner@example.com",
			maskedEmail: "owner@example.com",
			active: true,
		}],
	});
	const result = await queryCodexUsage(makeCtx({ settings: modernSettings() }), { loadCodexConnect: async () => mod });
	assert.equal(result.configured, true);
	assert.equal(result.source.accounts[0].label, "ow••@example.com");
	assert.equal(result.source.accounts[0].maskedEmail, "ow••@example.com");
	assert.equal(result.source.account.displayName, "ow••@example.com");
	assert.equal(JSON.stringify(result).includes("owner@example.com"), false);
});

// ───────────────────── GitHub #113：dsh-opencode-go 0.7.3 停用账号与活动语义 ─────────────────────

function spyCredentials(map) {
	const resolved = [];
	return {
		resolved,
		service: {
			async resolve(ref) {
				resolved.push(ref);
				return map.has(ref) ? { value: map.get(ref) } : undefined;
			},
			async readRecord() { return undefined; },
		},
	};
}

test("#113 活动账号公式 previewRefOf：命中非首项/未命中回退首项/首项停用/命中停用/全停用无 active", async () => {
	const refs = {
		a: "DSH_OPENCODE_GO_ACCOUNT_ACT_A",
		b: "DSH_OPENCODE_GO_ACCOUNT_ACT_B",
		c: "DSH_OPENCODE_GO_ACCOUNT_ACT_C",
	};
	const baseAccounts = [
		{ id: "act-a", name: "Account A", apiKeyEnv: refs.a },
		{ id: "act-b", name: "Account B", apiKeyEnv: refs.b },
		{ id: "act-c", name: "Account C", apiKeyEnv: refs.c },
	];
	const creds = credentialsFor(new Map([[refs.a, SECRET_A], [refs.b, SECRET_B], [refs.c, SECRET_C]]));
	const fetchImpl = async (_url, init) => {
		const auth = init.headers.authorization;
		if (auth === `Bearer ${SECRET_A}`) return jsonResponse(openCodeUsage(10, 20, 30));
		if (auth === `Bearer ${SECRET_B}`) return jsonResponse(openCodeUsage(40, 50, 60));
		return jsonResponse(openCodeUsage(70, 80, 90));
	};
	const run = async (accounts, activeRef) => {
		const value = { accounts };
		if (activeRef !== undefined) value.apiKeyEnv = activeRef;
		const settings = settingsWithRows([["opencode-go", value]]);
		return queryOpenCodeUsage(makeCtx({ settings, credentials: creds }), { fetch: fetchImpl });
	};

	// 1) apiKeyEnv 命中非首项：保持顺序，仅 B active。
	const hit = await run(baseAccounts, refs.b);
	assert.equal(hit.configured, true);
	assert.deepEqual(hit.source.accounts.map((a) => a.id), ["act-a", "act-b", "act-c"]);
	assert.deepEqual(hit.source.accounts.map((a) => a.active), [false, true, false]);
	assert.deepEqual(hit.source.windows.map((w) => w.remainingPercent), [60, 50, 40]);

	// 2) apiKeyEnv 未命中：回退 accounts[0]（A active），不合成 legacy。
	const unmatched = await run(baseAccounts, "UNMATCHED_REF");
	assert.equal(unmatched.source.accounts.length, 3);
	assert.deepEqual(unmatched.source.accounts.map((a) => a.active), [true, false, false]);
	assert.deepEqual(unmatched.source.windows.map((w) => w.remainingPercent), [90, 80, 70]);

	// 3) accounts[0] 停用、顶层 ref 未命中：活动为下一启用账号（B）。
	const firstDisabled = await run([
		{ ...baseAccounts[0], enabled: false },
		baseAccounts[1],
		baseAccounts[2],
	], "UNMATCHED_REF");
	assert.deepEqual(firstDisabled.source.accounts.map((a) => a.active), [false, true, false]);
	assert.equal(firstDisabled.source.accounts[0].disabled, true);
	assert.deepEqual(firstDisabled.source.windows.map((w) => w.remainingPercent), [60, 50, 40]);

	// 4) 命中的地址是停用账号：E.find 未命中 → E[0]（首个启用账号 B）active；停用账号永不 active。
	const matchedDisabled = await run([
		baseAccounts[0],
		{ ...baseAccounts[1], enabled: false },
		baseAccounts[2],
	], refs.b);
	assert.deepEqual(matchedDisabled.source.accounts.map((a) => a.active), [true, false, false]);
	assert.deepEqual(matchedDisabled.source.accounts.map((a) => a.disabled === true), [false, true, false]);
	assert.deepEqual(matchedDisabled.source.windows.map((w) => w.remainingPercent), [90, 80, 70]);

	// 5) 全停用：无任何 active、无顶层配额，仍返回来源。
	const allDisabled = await run([
		{ ...baseAccounts[0], enabled: false },
		{ ...baseAccounts[1], enabled: false },
		{ ...baseAccounts[2], enabled: false },
	], refs.a);
	assert.equal(allDisabled.configured, true);
	assert.equal(allDisabled.failed, undefined);
	assert.equal(allDisabled.source.accounts.length, 3);
	assert.equal(allDisabled.source.accounts.every((a) => a.active === false), true);
	assert.equal(allDisabled.source.accounts.every((a) => a.disabled === true && a.available === false), true);
	assert.equal(allDisabled.source.windows, undefined);
	assert.equal(Object.prototype.hasOwnProperty.call(allDisabled.source, "available"), false, "不设置 source.available=false");
});

test("#113 停用账号：零凭据/零 fetch/零预算；accounts[] 字段与 source/top-level/failedCount；单停用/全停用/启用失败混用", async () => {
	const creds = spyCredentials(new Map([
		[GO_REFS.a, SECRET_A],
		[GO_REFS.b, SECRET_B],
		[GO_REFS.c, SECRET_C],
	]));
	const seenAuth = [];
	const fetchImpl = async (_url, init) => {
		seenAuth.push(init.headers.authorization);
		if (init.headers.authorization === `Bearer ${SECRET_B}`) {
			throw Object.assign(new Error(`fail ${SECRET_B}`), { name: "TimeoutError" });
		}
		return jsonResponse(openCodeUsage(10, 20, 30));
	};

	// 混用：A 启用 active；B 停用（原 activeRef 指向它，命中停用回退首个启用 A）；C 启用。
	const mixedAccounts = [
		{ id: "acc-a", name: "work-main", apiKeyEnv: GO_REFS.a },
		{ id: "acc-b", name: "personal-lab", apiKeyEnv: GO_REFS.b, enabled: false },
		{ id: "acc-c", name: "team-shared", apiKeyEnv: GO_REFS.c },
	];
	const mixedSettings = settingsWithRows([["opencode-go", { apiKeyEnv: GO_REFS.b, accounts: mixedAccounts }]]);
	const mixed = await queryOpenCodeUsage(makeCtx({ settings: mixedSettings, credentials: creds.service }), { fetch: fetchImpl });
	assert.equal(mixed.configured, true);
	assert.equal(mixed.failed, undefined);
	const source = mixed.source;
	assert.equal(source.accounts.length, 3);
	assertSingleActive(source);
	assert.deepEqual(source.accounts.map((a) => a.id), ["acc-a", "acc-b", "acc-c"]);
	assert.deepEqual(source.accounts.map((a) => a.active), [true, false, false]);
	assert.deepEqual(source.accounts.map((a) => a.disabled === true), [false, true, false]);
	assert.deepEqual(source.windows.map((w) => w.remainingPercent), [90, 80, 70], "top-level 复制 active A 的 windows");
	// 停用项固定形状：无 failure/windows/credits/individualLimit；启用项省略 disabled 字段。
	assert.deepEqual(Object.keys(source.accounts[1]).sort(), ["active", "available", "disabled", "id", "label"]);
	assert.equal(source.accounts[1].disabled, true);
	assert.equal(source.accounts[1].available, false);
	assert.equal(source.accounts[1].active, false);
	assert.equal(source.accounts[0].disabled, undefined);
	assert.equal(source.accounts[2].disabled, undefined);
	for (const key of ["failure", "windows", "credits", "individualLimit"]) {
		assert.equal(Object.prototype.hasOwnProperty.call(source.accounts[1], key), false, `停用账号不得有 ${key}`);
	}
	// 零访问：停用账号的 ref 从未解析凭据；fetch 只发生给启用账号 A、C。
	assert.equal(creds.resolved.includes(GO_REFS.b), false, "停用账号不调用 credentials.resolve");
	assert.deepEqual(creds.resolved.sort(), [GO_REFS.a, GO_REFS.c].sort());
	assert.deepEqual(seenAuth.sort(), [`Bearer ${SECRET_A}`, `Bearer ${SECRET_C}`].sort());
	const text = JSON.stringify(mixed);
	for (const secret of [SECRET_A, SECRET_B, SECRET_C, GO_REFS.a, GO_REFS.b, GO_REFS.c, "enabled"]) {
		assert.equal(text.includes(secret), false, `响应不得包含 ${secret}`);
	}

	// 停用不耗预算/凭据：19 个停用账号 + 1 个启用账号（共 20 上限），预算 30ms，启用账号快速成功。
	const manyAccounts = [
		...Array.from({ length: 19 }, (_, i) => ({ id: `off-${i}`, name: `Off ${i}`, apiKeyEnv: `DSH_OPENCODE_GO_ACCOUNT_OFF${i}`, enabled: false })),
		{ id: "on-one", name: "Only Enabled", apiKeyEnv: GO_REFS.a },
	];
	const manyResolved = [];
	const manyFetch = [];
	const manyCreds = {
		async resolve(ref) { manyResolved.push(ref); return ref === GO_REFS.a ? { value: SECRET_A } : undefined; },
		async readRecord() { return undefined; },
	};
	const many = await queryOpenCodeUsage(makeCtx({
		settings: settingsWithRows([["opencode-go", { accounts: manyAccounts }]]),
		credentials: manyCreds,
	}), {
		fetch: async (_url, init) => { manyFetch.push(init.headers.authorization); return jsonResponse(openCodeUsage(10, 20, 30)); },
		budgetMs: 30,
		timeoutMs: 5_000,
	});
	assert.equal(many.configured, true);
	assert.equal(many.source.accounts.length, 20);
	assert.equal(many.source.accounts.filter((a) => a.disabled === true).length, 19);
	assert.deepEqual(many.source.accounts.map((a) => a.active), [...Array(19).fill(false), true]);
	assert.deepEqual(manyResolved, [GO_REFS.a], "20 项中只解析唯一启用账号的凭据");
	assert.deepEqual(manyFetch, [`Bearer ${SECRET_A}`], "只查询唯一启用账号；停用不占预算/并发槽");
	assert.equal(many.source.windows.length, 3);

	// 单停用：仍返回来源、有 accounts[]、无 active/顶层配额、零凭据零 fetch。
	const singleResolved = [];
	const singleFetch = [];
	const singleCreds = {
		async resolve(ref) { singleResolved.push(ref); return { value: SECRET_A }; },
		async readRecord() { return undefined; },
	};
	const single = await queryOpenCodeUsage(makeCtx({
		settings: settingsWithRows([["opencode-go", {
			apiKeyEnv: GO_REFS.a,
			accounts: [{ id: "only-off", name: "Single Disabled", apiKeyEnv: GO_REFS.a, enabled: false }],
		}]]),
		credentials: singleCreds,
	}), { fetch: async (...args) => { singleFetch.push(args); return jsonResponse(openCodeUsage(10, 20, 30)); } });
	assert.equal(single.configured, true);
	assert.equal(single.failed, undefined);
	assert.equal(single.source.accounts.length, 1);
	assert.deepEqual(single.source.accounts[0], { id: "only-off", label: "Single Disabled", active: false, disabled: true, available: false });
	assert.equal(single.source.windows, undefined);
	assert.equal(singleResolved.length, 0);
	assert.equal(singleFetch.length, 0);

	// 启用账号失败 + 停用账号：活动启用账号仍 active 且 failure；停用项无 failure；不计 failedCount。
	const failSeen = [];
	const failedMixed = await queryOpenCodeUsage(makeCtx({
		settings: settingsWithRows([["opencode-go", { apiKeyEnv: GO_REFS.a, accounts: [
			{ id: "acc-a", name: "work-main", apiKeyEnv: GO_REFS.a },
			{ id: "acc-b", name: "personal-lab", apiKeyEnv: GO_REFS.b, enabled: false },
			{ id: "acc-c", name: "team-shared", apiKeyEnv: GO_REFS.c },
		] }]]),
		credentials: credentialsFor(new Map([[GO_REFS.a, SECRET_A], [GO_REFS.c, SECRET_C]])),
	}), {
		fetch: async (_url, init) => {
			failSeen.push(init.headers.authorization);
			if (init.headers.authorization === `Bearer ${SECRET_A}`) throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
			return jsonResponse(openCodeUsage(30, 30, 30));
		},
	});
	const fm = failedMixed.source;
	assert.equal(failedMixed.configured, true);
	assert.equal(failedMixed.failed, undefined);
	assert.equal(fm.accounts[0].active, true);
	assert.equal(fm.accounts[0].available, false);
	assert.equal(fm.accounts[0].failure, "timeout");
	assert.equal(fm.accounts[1].disabled, true);
	assert.equal(Object.prototype.hasOwnProperty.call(fm.accounts[1], "failure"), false);
	assert.equal(fm.accounts[2].available, true);
	assert.equal(fm.windows, undefined, "active 失败时省略 top-level windows");
	assert.deepEqual(failSeen.sort(), [`Bearer ${SECRET_A}`, `Bearer ${SECRET_C}`].sort());
	const body = await queryAccountUsage(makeCtx({ settings: mixedSettings, credentials: creds.service }), {
		fetch: fetchImpl,
		loadCodexConnect: async () => { throw new Error("missing"); },
	});
	assert.equal(body.failedCount, 0, "停用与账号级失败不计 failedCount");
	assert.equal(body.failures, undefined);
	assert.equal(body.availableCount, 1, "混用/停用仍计为可用来源");
});

test("#113 缓存/refresh：停用账号快照仍缓存；refresh=1 重读设置并只查启用项（旧缓存到期前可能展示上次结果）", async () => {
	let settingsValue = {
		apiKeyEnv: GO_REFS.b,
		accounts: [
			{ id: "acc-a", name: "work-main", apiKeyEnv: GO_REFS.a },
			{ id: "acc-b", name: "personal-lab", apiKeyEnv: GO_REFS.b },
			{ id: "acc-c", name: "team-shared", apiKeyEnv: GO_REFS.c, enabled: false },
		],
	};
	const creds = spyCredentials(new Map([
		[GO_REFS.a, SECRET_A],
		[GO_REFS.b, SECRET_B],
		[GO_REFS.c, SECRET_C],
	]));
	const ctx = makeCtx({
		settings: { describe: () => [{ ns: "opencode-go", value: settingsValue }] },
		credentials: creds.service,
	});
	const fetchedAuth = [];
	const fetchImpl = async (_url, init) => {
		fetchedAuth.push(init.headers.authorization);
		if (init.headers.authorization === `Bearer ${SECRET_A}`) return jsonResponse(openCodeUsage(10, 20, 30));
		return jsonResponse(openCodeUsage(40, 50, 60));
	};
	let queryCalls = 0;
	const cache = createAccountUsageCache({
		query: async () => {
			queryCalls += 1;
			return queryAccountUsage(ctx, {
				fetch: fetchImpl,
				loadCodexConnect: async () => { throw new Error("missing"); },
			});
		},
	});
	const first = await cache.get(false);
	assert.equal(queryCalls, 1);
	assert.equal(first.failedCount, 0);
	const firstSource = first.sources.find((s) => s.id === "opencode-go");
	assert.deepEqual(firstSource.accounts.map((a) => a.active), [false, true, false]);
	assert.deepEqual(firstSource.accounts.map((a) => a.disabled === true), [false, false, true]);
	assert.deepEqual(firstSource.windows.map((w) => w.remainingPercent), [60, 50, 40]);
	assert.deepEqual(fetchedAuth.sort(), [`Bearer ${SECRET_A}`, `Bearer ${SECRET_B}`].sort(), "停用 C 不查询");
	assert.equal(creds.resolved.includes(GO_REFS.c), false);

	// 设置改为全停用；60s 快照内普通请求仍展示上次结果（不重读设置）。
	settingsValue = {
		apiKeyEnv: GO_REFS.a,
		accounts: [
			{ id: "acc-a", name: "work-main", apiKeyEnv: GO_REFS.a, enabled: false },
			{ id: "acc-b", name: "personal-lab", apiKeyEnv: GO_REFS.b, enabled: false },
		],
	};
	const stale = await cache.get(false);
	assert.equal(queryCalls, 1, "缓存未过期不重查");
	assert.deepEqual(stale.sources.find((s) => s.id === "opencode-go").accounts.map((a) => a.active), [false, true, false]);
	assert.equal(fetchedAuth.length, 2);

	// refresh=1：重读设置、仅查启用项（此处全停用 → OpenCode 零凭据零 fetch），新快照（failedCount=0）仍缓存。
	const goResolvedBefore = creds.resolved.filter((ref) => ref.startsWith("DSH_OPENCODE_GO_ACCOUNT_")).length;
	const fetchedBefore = fetchedAuth.length;
	const refreshed = await cache.get(true);
	assert.equal(queryCalls, 2);
	const refreshedSource = refreshed.sources.find((s) => s.id === "opencode-go");
	assert.equal(refreshed.failedCount, 0);
	assert.equal(refreshedSource.accounts.length, 2);
	assert.equal(refreshedSource.accounts.every((a) => a.disabled === true && a.active === false && a.available === false), true);
	assert.equal(refreshedSource.windows, undefined);
	assert.equal(
		creds.resolved.filter((ref) => ref.startsWith("DSH_OPENCODE_GO_ACCOUNT_")).length,
		goResolvedBefore,
		"全停用刷新不解析任何 OpenCode 账号凭据",
	);
	assert.equal(fetchedAuth.length, fetchedBefore, "全停用刷新不发起 fetch");
	const cachedAgain = await cache.get(false);
	assert.equal(queryCalls, 2, "全停用成功快照仍进入 60s 缓存");
	assert.equal(cachedAgain, refreshed);
});

test("#113 安全：响应/日志哨兵（ref/完整邮箱/token/路径/禁用凭据）不外泄；危险 id/label 投影", async () => {
	const topRef = "UNUSED_TOP_REF_235";
	const refs = {
		a: "DSH_OPENCODE_GO_ACCOUNT_SAFE_A",
		b: "DSH_OPENCODE_GO_ACCOUNT_SAFE_B",
		d: "DSH_OPENCODE_GO_ACCOUNT_SAFE_D",
	};
	const creds = spyCredentials(new Map([[refs.a, SECRET_A], [refs.b, SECRET_B], [refs.d, SECRET_C]]));
	const logs = [];
	const ctx = {
		get: (name) => name === "settings"
			? { describe: () => [{ ns: "opencode-go", value: {
				apiKeyEnv: topRef,
				accounts: [
					{ id: "OPENCODE_API_KEY", name: "OPENCODE_API_KEY", apiKeyEnv: "OPENCODE_API_KEY" },
					{ id: "id-with-" + refs.a, name: "mail ahu.marktrue@qq.com", apiKeyEnv: refs.a },
					{ id: "C:\\Users\\mark\\secret", name: "C:\\Users\\mark\\secret", apiKeyEnv: refs.b, enabled: false },
					{ id: "token-id", name: "Bearer sk-live-sentinel-token", apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_SAFE_C", enabled: false },
					{ id: "safe-4", name: "safe name", apiKeyEnv: refs.d },
				],
			} }] }
			: name === "credentials" ? creds.service : undefined,
		logger: { warn: (...a) => logs.push(a), info: (...a) => logs.push(a) },
	};
	const fetchImpl = async (_url, init) => {
		if (init.headers.authorization === `Bearer ${SECRET_B}`) throw new Error(`unexpected ${SECRET_B}`);
		return jsonResponse(openCodeUsage(10, 20, 30));
	};
	const result = await queryOpenCodeUsage(ctx, { fetch: fetchImpl });
	assert.equal(result.configured, true);
	assert.equal(result.failed, undefined);
	const source = result.source;
	assert.equal(source.accounts.length, 5);
	assertSingleActive(source);
	for (const [index, account] of source.accounts.entries()) {
		for (const ref of [...Object.values(refs), topRef, "OPENCODE_API_KEY"]) {
			assert.equal(account.id.includes(ref), false, `id #${index} 不得含 ref ${ref}`);
			assert.equal(account.label.includes(ref), false, `label #${index} 不得含 ref ${ref}`);
		}
	}
	assert.match(source.accounts[0].id, /^account-[0-9a-f]{32}$/);
	assert.equal(source.accounts[0].label, "Account 1");
	assert.match(source.accounts[1].id, /^account-[0-9a-f]{32}$/);
	assert.equal(source.accounts[1].label, "mail ah••@qq.com");
	assert.match(source.accounts[2].id, /^account-[0-9a-f]{32}$/);
	assert.equal(source.accounts[2].label, "Account 3");
	assert.equal(source.accounts[2].disabled, true);
	assert.equal(source.accounts[3].label, "Account 4");
	assert.equal(source.accounts[3].disabled, true);
	assert.equal(source.accounts[4].id, "safe-4");
	assert.equal(source.accounts[4].label, "safe name");
	// 仅启用账号（OPENCODE_API_KEY 对应与 refs.a 对应，且 topRef 未命中→a=accounts[0]）被解析/查询；
	// 停用账号的 refs.b 与未使用的 refs.c/DEEPSEEK 不解析、不 fetch。
	assert.equal(creds.resolved.includes(refs.b), false, "停用账号凭据不解析");
	assert.equal(creds.resolved.includes("DSH_OPENCODE_GO_ACCOUNT_SAFE_C"), false, "停用账号凭据不解析");
	assert.equal(creds.resolved.includes(refs.d), true, "启用账号凭据正常解析");
	assert.equal(creds.resolved.includes(topRef), false, "未命中顶层 ref 不解析");
	const text = JSON.stringify(result);
	for (const sentinel of [
		"OPENCODE_API_KEY", refs.a, refs.b, refs.d, topRef, "DSH_OPENCODE_GO_ACCOUNT_SAFE_",
		SECRET_A, SECRET_B, "ahu.marktrue@qq.com", "ahu.marktrue", "C:\\Users\\mark\\secret",
		"sk-live-sentinel-token", "Bearer ", "apiKeyEnv", "enabled",
	]) {
		assert.equal(text.includes(JSON.stringify(sentinel).slice(1, -1)), false, `响应不得包含 ${sentinel}`);
	}
	assert.equal(logs.length, 0, "日志不得包含设置/凭据/原始异常");
});

// ───────────────────── 汇总：[确保 active 唯一、DeepSeek 不变、失败计数隔离] ─────────────────────

test("#113 queryAccountUsage：DeepSeek 保持现状；账号级失败不计 failedCount；响应无敏感字段", async () => {
	const deepseekCalls = [];
	const fetchImpl = async (url, init) => {
		if (url === "https://api.deepseek.com/user/balance") {
			deepseekCalls.push(init.headers.authorization);
			return jsonResponse({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "12.50" }] });
		}
		if (url === "https://opencode.ai/zen/go/v1/usage") {
			if (init.headers.authorization === `Bearer ${SECRET_A}`) return jsonResponse(openCodeUsage(12, 40, 50));
			if (init.headers.authorization === `Bearer ${SECRET_B}`) {
				throw Object.assign(new Error(`timeout ${SECRET_B}`), { name: "TimeoutError" });
			}
			return jsonResponse({ error: "down" }, { ok: false, status: 503 });
		}
		throw new Error(`unexpected url ${url}`);
	};
	const ctx = makeCtx({
		settings: goSettings(),
		credentials: {
			async resolve(ref) {
				if (ref === "DEEPSEEK_API_KEY") return { value: "sk-deepseek-secret-key" };
				if (ref === GO_REFS.a) return { value: SECRET_A };
				if (ref === GO_REFS.b) return { value: SECRET_B };
				if (ref === GO_REFS.c) return { value: SECRET_C };
				return undefined;
			},
			async readRecord() { return undefined; },
		},
	});
	const body = await queryAccountUsage(ctx, {
		fetch: fetchImpl,
		loadCodexConnect: async () => fakeCodexModule({ accounts: CODEX_SUMMARIES, readError: { code: "OPENAI_CODEX_REAUTH_REQUIRED" } }),
	});
	assert.equal(body.ok, true);
	assert.equal(body.failedCount, 0, "账号级失败不计来源级 failedCount");
	assert.equal(body.availableCount, 3);
	assert.equal(body.failures, undefined);
	const byId = new Map(body.sources.map((source) => [source.id, source]));
	assert.deepEqual([...byId.keys()], ["deepseek", "codex", "opencode-go"]);
	const deepseek = byId.get("deepseek");
	assert.equal(deepseek.amount, "12.50");
	assert.equal(deepseek.currency, "CNY");
	assert.equal(deepseek.available, true);
	assert.equal(deepseek.accounts, undefined, "DeepSeek 不返回 accounts[]");
	assert.equal(deepseekCalls.length, 1);

	const codex = byId.get("codex");
	assertSingleActive(codex);
	assert.equal(codex.accounts[0].failure, "needs-relogin");
	const go = byId.get("opencode-go");
	assertSingleActive(go);
	assert.equal(go.accounts[0].available, true);
	assert.equal(go.accounts[1].active, true);
	assert.equal(go.accounts[1].failure, "timeout");
	assert.equal(go.accounts[2].failure, "provider-unavailable");

	const text = JSON.stringify(body);
	for (const secret of [
		"sk-deepseek-secret-key", SECRET_A, SECRET_B, SECRET_C,
		"DSH_OPENCODE_GO_ACCOUNT_TEST", "OPENCODE_GO_ACCOUNT", "Bearer ",
	]) {
		assert.equal(text.includes(secret), false, `响应不得包含 ${secret}`);
	}
	assert.equal(text.includes("sk-synthetic-secret"), false);
});

test("#113 queryAccountUsage：来源级失败计入 failedCount/failures（DeepSeek 失败同理）", async () => {
	const ctx = makeCtx({
		credentials: credentialsFor(new Map([["DEEPSEEK_API_KEY", "sk-deepseek-secret-key"]])),
	});
	const fetchImpl = async () => {
		throw Object.assign(new Error(`fail ${SECRET_A}`), { name: "TimeoutError" });
	};
	const body = await queryAccountUsage(ctx, {
		fetch: fetchImpl,
		loadCodexConnect: async () => { throw new Error("missing"); },
	});
	assert.equal(body.failedCount, 1);
	assert.equal(body.availableCount, 0);
	assert.equal(body.failures.length, 1);
	assert.equal(body.failures[0].id, "deepseek");
	assert.match(body.failures[0].reason, /^timeout（.+）$/);
	assert.equal(JSON.stringify(body).includes("sk-synthetic-secret"), false);
});

test("#113 queryDeepSeekUsage：单凭据来源保持现有投影", async () => {
	const ctx = makeCtx({ credentials: credentialsFor(new Map([["DEEPSEEK_API_KEY", "sk-deepseek-secret-key"]])) });
	const result = await queryDeepSeekUsage(ctx, {
		fetch: async () => jsonResponse({
			is_available: true,
			balance_infos: [
				{ currency: "USD", total_balance: "3.00" },
				{ currency: "CNY", total_balance: "12.50" },
			],
		}),
	});
	assert.equal(result.configured, true);
	assert.deepEqual(result.source, {
		id: "deepseek",
		title: "DeepSeek",
		kind: "balance",
		amount: "12.50",
		currency: "CNY",
		available: true,
	});
});

// ───────────────────── 缓存与刷新语义 ─────────────────────

test("#113 缓存：60 秒 TTL、refresh=1 强刷与 2 秒防连点、账号级失败仍缓存、来源级失败不缓存", async () => {
	let current = 1_000_000_000_000;
	const now = () => current;
	let calls = 0;
	let nextBody = { ok: true, failedCount: 0, sources: [{ id: "opencode-go", accounts: [{ id: "a", active: true, available: false, failure: "timeout" }] }] };
	const cache = createAccountUsageCache({
		query: async () => {
			calls += 1;
			return nextBody;
		},
		now,
	});

	// 首次查询 → 账号级失败（failedCount 0）仍缓存
	const first = await cache.get(false);
	assert.equal(calls, 1);
	assert.equal(first.sources[0].accounts[0].failure, "timeout");
	assert.equal(await cache.get(false), first);
	assert.equal(calls, 1, "60s 内复用快照");
	current += 59_999;
	await cache.get(false);
	assert.equal(calls, 1, "59.999s 仍在 TTL 内");
	current += 1;
	const afterTtl = await cache.get(false);
	assert.equal(calls, 2, "60s 后重新查询");
	assert.deepEqual(afterTtl, first);

	// refresh=1 绕过缓存；2 秒内再次 refresh 复用
	current += 1_000;
	await cache.get(true);
	assert.equal(calls, 3, "refresh=1 绕过 60s 快照");
	current += 1_500; // 距上次强刷 1.5s < 2s
	await cache.get(true);
	assert.equal(calls, 3, "2 秒内连点强刷复用快照");
	current += 600; // 距上次强刷 2.1s
	await cache.get(true);
	assert.equal(calls, 4, "超过 2 秒后 refresh=1 再次强刷");

	// 来源级失败（failedCount > 0）不缓存且清掉旧快照
	nextBody = { ok: true, failedCount: 1, sources: [], failures: [{ id: "codex", reason: "timeout（请求超时）" }] };
	current += 2_000;
	await cache.get(true);
	assert.equal(calls, 5);
	const failedAgain = await cache.get(false);
	assert.equal(calls, 6, "来源级失败不缓存");
	assert.equal(failedAgain.failedCount, 1);

	// 恢复成功后重新缓存
	nextBody = { ok: true, failedCount: 0, sources: [{ id: "codex", accounts: [] }] };
	await cache.get(false);
	assert.equal(calls, 7);
	await cache.get(false);
	assert.equal(calls, 7, "成功快照重新进入缓存");
});

test("#113 缓存：并发请求共享 in-flight；异常不缓存；强刷期间 TTL 不被旧快照污染", async () => {
	let current = 1_000_000_000_000;
	const now = () => current;
	let calls = 0;
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const cache = createAccountUsageCache({
		query: async () => {
			calls += 1;
			if (calls === 1) {
				await gate;
				return { ok: true, failedCount: 0, sources: [{ id: "deepseek" }] };
			}
			throw new Error("boom");
		},
		now,
	});
	const [a, b, c] = await Promise.all([
		cache.get(false),
		(async () => {
			const pending = cache.get(false);
			release();
			return pending;
		})(),
		cache.get(true),
	]);
	assert.equal(calls, 1, "并发请求共享 in-flight");
	assert.equal(a, b);
	assert.equal(b, c);
	// 强制刷新（新查询）抛错：请求失败且不留缓存
	current += 61_000;
	await assert.rejects(() => cache.get(false), /boom/);
	assert.equal(calls, 2);
	await assert.rejects(() => cache.get(true), /boom/);
	assert.equal(calls, 3, "异常不缓存，下次重试");
});

test("#113 Codex 切换、登出和 OpenCode 停用立即失效，缓存不保留凭据或账号原文", async () => {
	let selected = "A";
	let enabled = true;
	let calls = 0;
	const deps = {
		loadCodexConnect: async () => ({
			OpenAICodexCredentialStore: class {
				async accounts() {
					if (selected === "offline") throw new Error("unreadable");
					return selected ? ["A", "B"].map(accountKey => ({
						accountKey, active: accountKey === selected, displayName: SECRET_A,
					})) : [];
				}
			},
		}),
	};
	const scope = () => accountUsageScope(makeCtx({ settings: settingsWithRows([
		["opencode-go", { accounts: [{ id: "a", name: "a", apiKeyEnv: "OPENCODE_A", enabled }] }],
	]) }), deps);
	const cache = createAccountUsageCache({
		accountScope: scope,
		query: async () => ({ failedCount: 0, selected, calls: ++calls }),
	});
	assert.match(await scope(), /^[0-9a-f]{64}$/);
	assert.equal((await cache.get(true)).calls, 1);
	assert.equal((await cache.get()).calls, 1);
	selected = "B";
	assert.equal((await cache.get(true)).selected, "B");
	selected = "";
	assert.equal((await cache.get()).selected, "");
	enabled = false;
	assert.equal((await cache.get()).calls, 4);
	selected = "offline";
	assert.equal((await cache.get()).calls, 5);
	assert.equal((await cache.get()).calls, 6);
});

test("#113 旧账号的慢响应不能改写新账号快照或清空新请求", async () => {
	let active = "A";
	const entered = Promise.withResolvers();
	const slow = Promise.withResolvers();
	let calls = 0;
	const cache = createAccountUsageCache({
		accountScope: async () => active,
		query: async () => {
			calls++;
			if (active === "A") {
				entered.resolve();
				await slow.promise;
				return { failedCount: 0, id: "A" };
			}
			return { failedCount: 0, id: "B" };
		},
	});
	const first = cache.get();
	await entered.promise;
	active = "B";
	assert.equal((await cache.get()).id, "B");
	slow.resolve();
	assert.equal((await first).id, "A");
	assert.equal((await cache.get()).id, "B");
	assert.equal(calls, 2);
});
