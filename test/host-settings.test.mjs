// issue #106：DSH 设置只读查看器的宿主侧契约（白名单 + 三层脱敏）。
//
// 覆盖（安全契约逐条对应）：
//   1. 白名单外字段不返回（含 llm-pi-ai.baseURL / apiKeyEnv / headers、agent-loop.agents[].cwd）；
//   2. 嵌套 secret 全链剔除：任意祖先/后代、数组/映射内，value/base/user **三层**都脱敏；
//   3. "默认值旁路"负例：secret 只出现在 schema 默认值 / base 层时也不得回显；
//   4. 凭据与路径擦除：绝对路径、URL（含 userinfo）、token、连接串一律 fail-closed；
//   5. supported:false 降级（无 settings / 无 describe / describe 抛错或形状漂移 / 白名单空）；
//   6. 只读：非 GET/HEAD → 405（端点级）；响应恒 writable:false。
//
// 夹具形状取自 DSH 0.2.2-rc.5 的实测 `settings.describe({redactSecrets:true})`：
//   schema 是 schemastery `toJSON()` 信封 `{uid, refs}`，`refs` 内用 uid 数字互引用；
//   只有 volatile 字段会出现在信封里（`describe()` 先过 `volatileForm()`）。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import Schemastery from "@deepseek-ai/schemastery";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let apply;
let buildHostSettingsView;
let scrubScalar;
let testHome;

test.before(async () => {
	testHome = await mkdtemp(join(tmpdir(), "dsh-mobile-host-settings-"));
	process.env.HOME = testHome;
	({ apply } = await import("../lib/index.js"));
	({ buildHostSettingsView, scrubScalar } = await import("../lib/host-settings.js"));
});
test.after(async () => { await rm(testHome, { recursive: true, force: true }); });

// ── schema 信封构造器（照抄 schemastery toJSON 的真实形状） ──────────────────
// buildEnvelope(rootUid, refsObject) → { uid, refs }
const envelope = (refs, rootUid) => ({ uid: rootUid, refs });

/**
 * 一个「模型与路由」命名空间夹具：
 *   providers.<route>.displayName / apiKey（secret）/ baseURL / apiKeyEnv（credential-ref）
 *   providers.<route>.headers（dict<string>）
 *   fallback（schema 默认值里藏 secret 的旁路负例）
 */
const modelSchema = () => envelope({
	// .displayName
	1: { type: "string", meta: {} },
	// .apiKey（secret）
	2: { type: "string", meta: { role: "secret" } },
	// .baseURL
	3: { type: "string", meta: {} },
	// .apiKeyEnv（credential-ref：引用名，同样按 secret 对待）
	4: { type: "string", meta: { role: "credential-ref" } },
	// .headers（键名黑名单 dict）
	5: { type: "string", meta: {} },
	6: { type: "dict", meta: {}, inner: 5 },
	// 每个 route profile
	// 真实 llm-pi-ai profile 含 defaultContextWindow（白名单第 2 项）；
	// 夹具必须声明它，否则新校验会（正确地）判 path-not-declared。
	10: { type: "number", meta: {} },
	7: {
		type: "object",
		meta: {},
		dict: {
			displayName: 1,
			apiKey: 2,
			baseURL: 3,
			apiKeyEnv: 4,
			headers: 6,
			defaultContextWindow: 10,
		},
	},
	// providers（volatile dict）
	8: { type: "dict", meta: {}, inner: 7 },
	// 顶层对象
	9: { type: "object", meta: {}, dict: { providers: 8 } },
}, 9);

/** 单命名空间夹具：settings.describe({redactSecrets:true}) 的一行。 */
const row = ({
	ns = "llm-pi-ai",
	schema = modelSchema(),
	value = {},
	base = {},
	user = {},
	secrets = [],
	revision = 3,
	omitLayers = false,
} = {}) => {
	const out = { ns, schema, revision, applies: "live", value, secrets };
	if (!omitLayers) {
		out.base = base;
		out.user = user;
	}
	return out;
};

/** 假 settings 服务：describe 返回给定行。 */
const fakeSettings = (rows, { onDescribe } = {}) => ({
	describe(options) {
		onDescribe?.(options);
		return rows;
	},
});

/** 严格读取器替身：说"读到了"，值与行里的 value 一致（生产用既有 readSettingsSectionStrict）。
 *
 * 注意：**生产读取器会让 describe() 再被调一次**（它自己不带参数地读一遍做存在性判断）；
 * 夹具通过闭包拿 rows，不重复触发 onDescribe，避免把"读取器那次"误当成"投影那次"。
 */
const readSectionOk = (_settings, ns, rows) => {
	const source = rows ?? _settings.describe();
	const found = source.find((r) => r.ns === ns);
	return found ? { ok: true, value: found.value } : { ok: true, value: undefined };
};
const readSectionThrows = () => { throw new Error("boom"); };
const readSectionUnreadable = () => ({ ok: false, reason: "settings-describe-threw" });

const view = (rows, overrides = {}) => buildHostSettingsView({
	settings: fakeSettings(rows, overrides.fakeOptions),
	// 夹具固定用闭包里的 rows，避免读取器自己那次 describe() 影响 onDescribe 计数。
	readSection: overrides.readSection ?? ((_settings, ns) => readSectionOk(_settings, ns, rows)),
	hostVersion: () => "0.2.2-rc.5",
	pluginVersion: () => "3.3.1-alpha.2",
	now: () => "2026-11-23T00:00:00.000Z",
});

const findNs = (body, ns) => body.namespaces.find((n) => n.ns === ns);
const fieldOf = (body, ns, keyPath) => findNs(body, ns)?.fields.find((f) => f.keyPath === keyPath);

// ── 1. 白名单外不返回 ───────────────────────────────────────────────────────

test("白名单外字段不返回：llm-pi-ai 的 baseURL / apiKeyEnv / headers 一律不出现", () => {
	const body = view([row({
		value: {
			providers: {
				"opencode-go": {
					displayName: "Opencode-HomePC",
					apiKey: "sk-live-SECRET-abcdef123456",
					baseURL: "https://user:pw@gateway.internal:8443/v1",
					apiKeyEnv: "DSH_OPENCODE_GO_ACCOUNT_28EEB7E8",
					headers: { authorization: "Bearer tok_abcdef" },
				},
			},
		},
	})]);
	assert.equal(body.ok, true);
	assert.equal(body.supported, true);
	assert.equal(body.writable, false, "只读端点恒 writable:false");
	const ns = findNs(body, "llm-pi-ai");
	assert.ok(ns, "白名单内的命名空间应出现");
	assert.equal(ns.complete, true, `命名空间应完整：${ns.reason}`);
	const keys = ns.fields.map((f) => f.keyPath).sort();
	assert.deepEqual(keys, ["providers.opencode-go.defaultContextWindow", "providers.opencode-go.displayName"].filter((k) => keys.includes(k)));
	// 白名单项只有 displayName / defaultContextWindow；后者在 value 里不存在，故只剩 displayName。
	assert.deepEqual(keys, ["providers.opencode-go.displayName"]);
	assert.equal(fieldOf(body, "llm-pi-ai", "providers.opencode-go.displayName").valueText, "Opencode-HomePC");
	// 原始响应里不得出现任何被排除的值
	const raw = JSON.stringify(body);
	for (const forbidden of [
		"sk-live-SECRET",
		"gateway.internal",
		"user:pw",
		"DSH_OPENCODE_GO_ACCOUNT",
		"Bearer tok_abcdef",
		"apiKeyEnv",
		"baseURL",
		"headers",
	]) {
		assert.equal(raw.includes(forbidden), false, `响应不得包含 ${forbidden}`);
	}
});

test("白名单外命名空间整段不返回（agent-default-model 之外的自由配置不出现）", () => {
	const body = view([
		row({
			ns: "llm-openai-codex",
			schema: envelope({ 1: { type: "object", meta: {}, dict: {} } }, 1),
			value: { proxyUrl: "http://192.168.50.33:1088", models: ["gpt-6-astra"] },
		}),
	]);
	assert.equal(findNs(body, "llm-openai-codex"), undefined, "不在白名单的命名空间不得出现");
	assert.equal(body.namespaces.length, 0, "没有可投影的命名空间时不伪造");
	assert.equal(body.supported, true);
	assert.equal(body.complete, true);
});

// ── 2. 嵌套 secret 全链剔除（含数组/映射，三层） ─────────────────────────────

test("嵌套 secret：数组内对象字段也是 secret 时，整个命名空间不得泄漏该值", () => {
	// providers.models[] 里带 secret：白名单没有列它，但祖先/后代判定必须能识别。
	const schema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "string", meta: { role: "secret" } },
		3: { type: "object", meta: {}, dict: { id: 1, token: 2 } },
		4: { type: "array", meta: {}, inner: 3 },
		5: { type: "object", meta: {}, dict: { models: 4 } },
	}, 5);
	const body = view([row({
		ns: "llm-pi-ai",
		schema,
		value: { models: [{ id: "gpt-6", token: "sk-array-secret-999999" }] },
		base: { models: [{ id: "gpt-6", token: "sk-base-secret-888888" }] },
		user: { models: [{ id: "gpt-6", token: "sk-user-secret-777777" }] },
		secrets: [{ path: ["models", "0", "token"], set: true }],
	})]);
	const raw = JSON.stringify(body);
	for (const forbidden of ["sk-array-secret", "sk-base-secret", "sk-user-secret"]) {
		assert.equal(raw.includes(forbidden), false, `数组内 secret 不得出现：${forbidden}`);
	}
});

test("secret 字段只显示 set 状态，永不带值/长度/前缀", () => {
	const body = view([row({
		ns: "web-search-deepseek",
		schema: envelope({
			1: { type: "string", meta: { role: "secret" } },
			2: { type: "string", meta: {} },
			3: { type: "number", meta: { step: 1 } },
			4: { type: "object", meta: {}, dict: { apiKey: 1, model: 2, maxUses: 3, maxTokens: 5 } },
			5: { type: "number", meta: { step: 1 } },
		}, 4),
		value: { model: "deepseek-v4-flash", maxUses: 5 },
		secrets: [{ path: ["apiKey"], set: true }],
	})]);
	const secret = fieldOf(body, "web-search-deepseek", "apiKey");
	assert.ok(secret, "secret 槽位应作为一行的形式出现");
	assert.equal(secret.kind, "secret");
	assert.equal(secret.secretSet, true);
	assert.equal(secret.valueText, undefined, "secret 不得有 valueText");
	assert.equal(secret.defaultText, null, "secret 不得有默认值");
	assert.equal(fieldOf(body, "web-search-deepseek", "model").valueText, "deepseek-v4-flash");
	assert.equal(fieldOf(body, "web-search-deepseek", "maxUses").valueText, "5");
	const raw = JSON.stringify(secret);
	assert.equal(/secret-set|已设置/.test(raw), false, "响应只给布尔 set 状态，不给展示文案");
});

test("secret 未设置：set:false 如实给出（不得渲染成「关闭」以外的值）", () => {
	const body = view([row({
		ns: "web-search-deepseek",
		schema: envelope({
			1: { type: "string", meta: { role: "secret" } },
			2: { type: "object", meta: {}, dict: { apiKey: 1, model: 3, maxUses: 4, maxTokens: 5 } },
			3: { type: "string", meta: {} },
			4: { type: "number", meta: {} },
			5: { type: "number", meta: {} },
		}, 2),
		value: {},
		secrets: [{ path: ["apiKey"], set: false }],
	})]);
	assert.equal(fieldOf(body, "web-search-deepseek", "apiKey").secretSet, false);
});

test("secret 槽位缺失（宿主形状漂移）→ 整个命名空间 fail-closed，不把「不知道」当「未设置」", () => {
	const body = view([row({
		ns: "web-search-deepseek",
		schema: envelope({
			1: { type: "string", meta: { role: "secret" } },
			2: { type: "object", meta: {}, dict: { apiKey: 1 } },
		}, 2),
		value: {},
		secrets: [], // 槽位丢了
	})]);
	const ns = findNs(body, "web-search-deepseek");
	assert.equal(ns.complete, false);
	assert.equal(ns.reason, "secret-slot-missing");
	assert.deepEqual(ns.fields, [], "fail-closed 时不返回任何字段（不给半份）");
	assert.equal(body.complete, false);
});

// ── 3. 「默认值旁路」负例 ───────────────────────────────────────────────────

test("默认值旁路：secret 只出现在 schema 默认值时也不得回显", () => {
	// schema 里 non-secret 字段的默认值本身是路径/URL —— 必须在 defaultText 前就被擦除。
	const schema = envelope({
		1: { type: "string", meta: { default: "/home/mark/.ssh/id_ed25519" } },
		2: { type: "string", meta: { default: "https://admin:hunter2@nas.local/api" } },
		3: { type: "object", meta: {}, dict: { a: 1, b: 2 } },
	}, 3);
	const body = view([row({
		ns: "web-search-deepseek",
		schema: {
			...schema,
			refs: { ...schema.refs, 3: { type: "object", meta: {}, dict: { model: 1, base: 2 } } },
		},
		value: { model: "deepseek-v4-flash", base: "deepseek" },
	})]);
	const ns = findNs(body, "web-search-deepseek");
	assert.equal(ns.complete, false, "默认值含路径/凭据时必须整段 fail-closed");
	assert.equal(ns.reason, "value-with-absolute-path");
	assert.deepEqual(ns.fields, []);
	const raw = JSON.stringify(body);
	for (const forbidden of ["id_ed25519", "hunter2", "nas.local", "/home/mark"]) {
		assert.equal(raw.includes(forbidden), false, `默认值旁路不得回显：${forbidden}`);
	}
});

test("base 层旁路：secret 只在 base（组合默认）层有值时也不得回显", () => {
	const body = view([row({
		ns: "web-search-deepseek",
		schema: envelope({
			1: { type: "string", meta: {} },
			2: { type: "string", meta: { role: "secret" } },
			3: { type: "object", meta: {}, dict: { model: 1, apiKey: 2 } },
		}, 3),
		value: { model: "deepseek-v4-flash" },
		base: { model: "deepseek-v4-flash", apiKey: "sk-base-layer-leak-111111" },
		user: {},
		secrets: [{ path: ["apiKey"], set: true }],
	})]);
	const raw = JSON.stringify(body);
	assert.equal(raw.includes("sk-base-layer-leak"), false, "base 层 secret 不得回显");
	assert.equal(fieldOf(body, "web-search-deepseek", "apiKey").kind, "secret");
});

test("user 层旁路：user 覆盖里的 secret 同样被剥掉，来源仍判为用户覆盖", () => {
	const body = view([row({
		ns: "web-search-deepseek",
		schema: envelope({
			1: { type: "string", meta: {} },
			2: { type: "string", meta: { role: "secret" } },
			3: { type: "object", meta: {}, dict: { model: 1, apiKey: 2 } },
		}, 3),
		value: { model: "deepseek-v4-pro" },
		base: { model: "deepseek-v4-flash" },
		user: { model: "deepseek-v4-pro", apiKey: "sk-user-layer-leak-222222" },
		secrets: [{ path: ["apiKey"], set: true }],
	})]);
	assert.equal(JSON.stringify(body).includes("sk-user-layer-leak"), false);
	const model = fieldOf(body, "web-search-deepseek", "model");
	assert.equal(model.source, "user", "user 层含该路径 → 用户覆盖");
	assert.equal(model.valueText, "deepseek-v4-pro");
});

test("白名单字段与 secret 互为祖先/后代 → 命名空间 fail-closed（不展开 secret 子树）", () => {
	// 白名单若把整棵 providers 当字段，会连带 apiKey；这里直接验证祖先/后代判定。
	const schema = envelope({
		1: { type: "string", meta: { role: "secret" } },
		2: { type: "object", meta: {}, dict: { apiKey: 1 } },
		3: { type: "dict", meta: {}, inner: 2 },
		4: { type: "object", meta: {}, dict: { providers: 3 } },
	}, 4);
	const body = view([row({
		ns: "llm-pi-ai",
		schema,
		value: { providers: { r: { apiKey: "sk-never-show-333333" } } },
		secrets: [{ path: ["providers", "r", "apiKey"], set: true }],
	})]);
	assert.equal(JSON.stringify(body).includes("sk-never-show"), false);
	// displayName/defaultContextWindow 在 value 里不存在 → 无字段；命名空间仍 complete。
	const ns = findNs(body, "llm-pi-ai");
	assert.equal(ns.complete, true);
	assert.deepEqual(ns.fields, []);
});

// ── 4. 路径 / 凭据擦除（负例逐个打） ────────────────────────────────────────

const scalarNamespace = (path, title = "值") => ({
	schema: envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict: { v: 1 } } }, 2),
	entry: { path: [path], title },
});

// ── P1（task-44）：schema 不可证明安全时必须 fail-closed ────────────────────

test("P1：schema 引用缺失（refs[999] 不存在）→ 命名空间 fail-closed，不输出任何值", () => {
	// reviewer 的合成探针：dict 里引用了一个不存在的 uid。
	const schema = envelope({
		1: { type: "string", meta: {} },
		2: { type: "object", meta: {}, dict: { provider: 1, broken: 999 } },
	}, 2);
	const body = view([row({
		ns: "agent-default-model",
		schema,
		value: { provider: "workbuddy" },
		base: { provider: "workbuddy" },
		user: {},
	})]);
	const ns = findNs(body, "agent-default-model");
	assert.equal(ns.complete, false, "引用缺失必须不可证明 → fail-closed");
	assert.equal(ns.reason, "schema-unprovable");
	assert.deepEqual(ns.fields, [], "不得输出任何白名单值");
	assert.equal(JSON.stringify(body).includes("workbuddy"), false, "provider 值不得泄漏");
	assert.equal(body.complete, false);
});

test("P1：未知 schema 节点形态 → fail-closed（不猜它是不是 secret）", () => {
	const cases = [
		["未知 type", envelope({ 1: { type: "brand-new-node", meta: {} }, 2: { type: "object", meta: {}, dict: { v: 1 } } }, 2)],
		["缺 type", envelope({ 1: { meta: {} }, 2: { type: "object", meta: {}, dict: { v: 1 } } }, 2)],
		["object 缺 dict", envelope({ 2: { type: "object", meta: {} } }, 2)],
		["dict 缺 inner", envelope({ 2: { type: "dict", meta: {} } }, 2)],
		["空 union", envelope({ 2: { type: "union", meta: {}, list: [] } }, 2)],
		["未知 type 却带 dict", envelope({ 1: { type: "mystery", meta: {}, dict: { a: 2 } }, 2: { type: "object", meta: {}, dict: { v: 1 } } }, 2)],
	];
	for (const [name, schema] of cases) {
		const body = view([row({
			ns: "agent-default-model",
			schema,
			value: { provider: "workbuddy", v: "x" },
		})]);
		const ns = findNs(body, "agent-default-model");
		assert.equal(ns.complete, false, `${name} 必须 fail-closed`);
		assert.deepEqual(ns.fields, [], `${name} 不得输出字段`);
	}
});

test("P1：遍历深度超限 → fail-closed（不因超深而静默跳过）", () => {
	// 构造 40 层嵌套 object，超过 MAX_DEPTH(24)。
	const refs = {};
	const depth = 40;
	for (let i = 0; i < depth; i += 1) {
		refs[i + 1] = { type: "object", meta: {}, dict: { n: i + 2 } };
	}
	refs[depth + 1] = { type: "string", meta: {} };
	const body = view([row({
		ns: "agent-default-model",
		schema: envelope(refs, 1),
		value: { n: { n: "x" } },
	})]);
	const ns = findNs(body, "agent-default-model");
	assert.equal(ns.complete, false, "超深 schema 不可证明 → fail-closed");
	assert.deepEqual(ns.fields, []);
});

test("P1：secret 在深层祖先时，整棵子树（含后代）都不返回", () => {
	const schema = envelope({
		1: { type: "string", meta: { role: "secret" } },
		2: { type: "object", meta: {}, dict: { inner: 1 } },
		3: { type: "object", meta: {}, dict: { nested: 2 } },
		4: { type: "object", meta: {}, dict: { providers: 3 } },
		5: { type: "dict", meta: {}, inner: 4 },
		6: { type: "object", meta: {}, dict: { routes: 5 } },
	}, 6);
	const body = view([row({
		ns: "llm-pi-ai",
		schema,
		value: { routes: { r: { nested: { inner: "sk-deep-ancestor" } } } },
		base: { routes: { r: { nested: { inner: "sk-deep-base" } } } },
		secrets: [{ path: ["routes", "r", "nested", "inner"], set: true }],
	})]);
	assert.equal(JSON.stringify(body).includes("sk-deep-ancestor"), false);
	assert.equal(JSON.stringify(body).includes("sk-deep-base"), false);
});

// ── P1（task-44）：自由文本嵌入泄漏（三层 + 字典键）────────────────────────

test("P1：自由文本**嵌入** URL / 绝对路径 / 连接串（非开头）→ 三层都 fail-closed", () => {
	const embeddedCases = [
		["gateway https://user:pw@internal:8443/v1", "value-with-url"],
		["see https://internal.example/api for details", "value-with-url"],
		["模型 /home/mark/.dsh/secrets", "value-with-absolute-path"],
		["读取 ~/.ssh/id_rsa 内容", "value-with-absolute-path"],
		["路径 C:\\Users\\mark\\token", "value-with-absolute-path"],
		["共享 \\\\fileserver\\share\\conf", "value-with-absolute-path"],
		["conn Server=db;User=sa;Password=hunter2", "value-with-connection-string"],
		["Server=db;User=sa;Password=hunter2", "value-with-connection-string"],
	];
	for (const [text, reason] of embeddedCases) {
		// value 层
		const v = view([row({
			ns: "agent-default-model",
			schema: envelope({
				1: { type: "string", meta: {} },
				2: { type: "object", meta: {}, dict: { provider: 1 } },
			}, 2),
			value: { provider: text },
		})]);
		assert.equal(findNs(v, "agent-default-model").complete, false, `value 层应 fail-closed：${text}`);
		assert.equal(findNs(v, "agent-default-model").reason, reason, `原因码：${text}`);
		assert.equal(JSON.stringify(v).includes(text), false, `不得回显：${text}`);

		// base 层（组合默认）
		const b = view([row({
			ns: "agent-default-model",
			schema: envelope({
				1: { type: "string", meta: {} },
				2: { type: "object", meta: {}, dict: { provider: 1 } },
			}, 2),
			value: { provider: "workbuddy" },
			base: { provider: text },
		})]);
		assert.equal(findNs(b, "agent-default-model").complete, false, `base 层应 fail-closed：${text}`);
		assert.equal(JSON.stringify(b).includes(text), false, `base 层不得回显：${text}`);

		// schema 默认值层
		const d = view([row({
			ns: "agent-default-model",
			schema: envelope({
				1: { type: "string", meta: { default: text } },
				2: { type: "object", meta: {}, dict: { provider: 1 } },
			}, 2),
			value: { provider: "workbuddy" },
		})]);
		assert.equal(findNs(d, "agent-default-model").complete, false, `默认值层应 fail-closed：${text}`);
		assert.equal(JSON.stringify(d).includes(text), false, `默认值层不得回显：${text}`);
	}
});

test("P1：字典键本身是 URL / 路径 / 连接串 → fail-closed（键也过擦除器）", () => {
	const keyCases = [
		"https://evil.internal/v1",
		"/home/mark/.ssh",
		"Server=db;User=sa",
	];
	for (const key of keyCases) {
		const body = view([row({
			ns: "llm-pi-ai",
			schema: envelope({
				1: { type: "string", meta: {} },
				2: { type: "object", meta: {}, dict: { displayName: 1 } },
				3: { type: "dict", meta: {}, inner: 2 },
				4: { type: "object", meta: {}, dict: { providers: 3 } },
			}, 4),
			value: { providers: { [key]: { displayName: "X" } } },
		})]);
		const ns = findNs(body, "llm-pi-ai");
		assert.equal(ns.complete, false, `键 ${key} 必须 fail-closed`);
		assert.equal(JSON.stringify(body).includes(key), false, `键 ${key} 不得回显`);
	}
});

test("P1 正例：合法普通模型名 / 路由名 / 预设名不被误伤", () => {
	const legit = [
		"deepseek-v4-flash", "deepseek-v4.1-flash", "gpt-6-astra", "gpt-5.6-luna",
		"opencode-go", "workbuddy", "workspace-write", "danger-full-access",
		"read-only", "max", "standard", "cordis",
	];
	for (const name of legit) {
		const r = scrubScalar(name);
		assert.equal(r.ok, true, `合法标识不应被拒：${name}（${r.reason ?? ""}）`);
		assert.equal(r.text, name);
	}
	// 相对路径形态 `a/b`（非绝对）也不应被误判。
	assert.equal(scrubScalar("provider/model").ok, true);
});

test("绝对路径 / URL / 连接串 / 凭据值 → 该命名空间 fail-closed 且不回显原文", () => {
	const cases = [
		["/home/mark/.dsh/auth-token", "value-with-absolute-path"],
		["~/projects/secret.txt", "value-with-absolute-path"],
		["C:\\\\Users\\\\mark\\\\AppData\\\\token", "value-with-absolute-path"],
		["\\\\fileserver\\share\\conf", "value-with-absolute-path"],
		["http://10.0.0.5:8080/admin", "value-with-url"],
		["https://user:pass@host/v1", "value-with-url"],
		["Server=db;User=sa;Password=hunter2", "value-with-connection-string"],
		["sk-proj-abcdefghijklmnopqrstuvwxyz", "value-with-credential"],
		["ghp_abcdefghijklmnopqrstuvwxyz012345", "value-with-credential"],
		["Bearer abcdefghijklmnop", "value-with-credential"],
		["deadbeefdeadbeefdeadbeefdeadbeef", "value-with-credential"],
	];
	for (const [text, reason] of cases) {
		// 用 web-search-deepseek 的 model 槽位承载任意值：只关心擦除结果。
		const body = view([row({
			ns: "web-search-deepseek",
			schema: envelope({
				1: { type: "string", meta: {} },
				2: { type: "object", meta: {}, dict: { model: 1 } },
			}, 2),
			value: { model: text },
		})]);
		const ns = findNs(body, "web-search-deepseek");
		assert.equal(ns.complete, false, `应 fail-closed：${text}`);
		assert.equal(ns.reason, reason, `原因码不符：${text}`);
		assert.deepEqual(ns.fields, [], `fail-closed 时不返回字段：${text}`);
		const raw = JSON.stringify(body);
		assert.equal(raw.includes(text), false, `响应不得回显原文：${text}`);
	}
});

test("正常标识串 / 数字 / 布尔不受擦除器误伤", () => {
	const body = view([
		row({
			ns: "agent-default-model",
			schema: envelope({
				1: { type: "string", meta: {} },
				2: { type: "string", meta: {} },
				3: { type: "string", meta: {} },
				4: { type: "object", meta: {}, dict: { provider: 1, model: 2, reasoningEffort: 3 } },
			}, 4),
			value: { provider: "opencode-go", model: "deepseek-v4.1-flash", reasoningEffort: "max" },
		}),
		row({
			ns: "subagent",
			schema: envelope({
				1: { type: "number", meta: { step: 1, default: 1 } },
				2: { type: "number", meta: { step: 1, default: 8 } },
				3: { type: "object", meta: {}, dict: { maxDepth: 1, maxActiveSubagents: 2 } },
			}, 3),
			value: { maxDepth: 2, maxActiveSubagents: 8 },
		}),
	]);
	const model = findNs(body, "agent-default-model");
	assert.equal(model.complete, true);
	assert.equal(fieldOf(body, "agent-default-model", "model").valueText, "deepseek-v4.1-flash");
	assert.equal(fieldOf(body, "agent-default-model", "provider").valueText, "opencode-go");
	const sub = findNs(body, "subagent");
	assert.equal(sub.complete, true);
	assert.equal(fieldOf(body, "subagent", "maxDepth").valueText, "2");
	assert.equal(fieldOf(body, "subagent", "maxDepth").valueKind, "number");
	assert.equal(fieldOf(body, "subagent", "maxActiveSubagents").valueText, "8");
});

test("dict 键被写成路径/凭据时 fail-closed（键名同样过擦除器）", () => {
	const body = view([row({
		ns: "llm-pi-ai",
		schema: envelope({
			1: { type: "string", meta: {} },
			2: { type: "object", meta: {}, dict: { displayName: 1 } },
			3: { type: "dict", meta: {}, inner: 2 },
			4: { type: "object", meta: {}, dict: { providers: 3 } },
		}, 4),
		value: { providers: { "/etc/passwd": { displayName: "x" } } },
	})]);
	const ns = findNs(body, "llm-pi-ai");
	assert.equal(ns.complete, false);
	assert.equal(ns.reason, "value-with-unsafe-key");
	assert.equal(JSON.stringify(body).includes("/etc/passwd"), false);
});

// ── 5. 来源判定 ────────────────────────────────────────────────────────────

test("来源四态：用户覆盖 / 组合默认 / 默认值 / 未知（旧宿主缺 base+user 层）", () => {
	const schema = envelope({
		1: { type: "string", meta: { default: "flash" } },
		2: { type: "object", meta: {}, dict: { model: 1 } },
	}, 2);
	const userOverride = view([row({
		ns: "web-search-deepseek", schema,
		value: { model: "pro" }, base: { model: "flash" }, user: { model: "pro" },
	})]);
	assert.equal(fieldOf(userOverride, "web-search-deepseek", "model").source, "user");

	const composed = view([row({
		ns: "web-search-deepseek", schema,
		value: { model: "batch" }, base: { model: "batch" }, user: {},
	})]);
	assert.equal(fieldOf(composed, "web-search-deepseek", "model").source, "base");

	const fromDefault = view([row({
		ns: "web-search-deepseek", schema,
		value: { model: "flash" }, base: { model: "flash" }, user: {},
	})]);
	assert.equal(fieldOf(fromDefault, "web-search-deepseek", "model").source, "default");

	const oldHost = view([row({
		ns: "web-search-deepseek", schema, value: { model: "flash" }, omitLayers: true,
	})]);
	assert.equal(fieldOf(oldHost, "web-search-deepseek", "model").source, "unknown", "缺层时不得猜来源");
});

test("来源判定不被展示字符串污染：数字/布尔型 base 与 schema 默认相等时判 default（回归）", () => {
	// 回归：曾用"擦除后的字符串"与 schema 默认原值比较，`"5" !== 5` 使
	// 「与默认值相同」被误判成「组合默认」。用户会在手机上看到虚假的默认差异。
	// 用白名单里真实存在的字段承载断言：subagent.maxDepth / maxActiveSubagents。
	// 两者 base 都与 schema 默认一致 → 都应判 default。
	const body = view([row({
		ns: "subagent",
		schema: envelope({
			1: { type: "number", meta: { step: 1, default: 5 } },
			2: { type: "number", meta: { step: 1, default: 8 } },
			3: { type: "object", meta: {}, dict: { maxDepth: 1, maxActiveSubagents: 2 } },
		}, 3),
		value: { maxDepth: 5, maxActiveSubagents: 8 },
		base: { maxDepth: 5, maxActiveSubagents: 8 },
		user: {},
	})]);
	assert.equal(fieldOf(body, "subagent", "maxDepth").source, "default",
		"数值 5 与 schema 默认 5 相等，应为默认值而非组合默认");
	assert.equal(fieldOf(body, "subagent", "maxActiveSubagents").source, "default",
		"数值 8 与 schema 默认 8 相等，应为默认值");
});

test("默认值展示：base 与 schema 默认都过擦除器；默认值只在已知时给出", () => {
	const body = view([row({
		ns: "subagent",
		schema: envelope({
			1: { type: "number", meta: { step: 1, default: 1 } },
			2: { type: "number", meta: { step: 1 } },
			3: { type: "object", meta: {}, dict: { maxDepth: 1, maxActiveSubagents: 2 } },
		}, 3),
		value: { maxDepth: 2, maxActiveSubagents: 8 },
		base: { maxDepth: 2, maxActiveSubagents: 8 },
		user: {},
	})]);
	const maxDepth = fieldOf(body, "subagent", "maxDepth");
	assert.equal(maxDepth.defaultText, "1", "schema 默认值应给出");
	assert.equal(maxDepth.hasDefault, true);
	const active = fieldOf(body, "subagent", "maxActiveSubagents");
	assert.equal(active.defaultText, null, "schema 无默认值时不得编造");
	assert.equal(active.hasDefault, false);
});

// ── 6. 降级形状（supported:false 等） ───────────────────────────────────────

test("无 settings 服务 → supported:false + settings-service-missing", () => {
	const body = buildHostSettingsView({ settings: undefined, readSection: readSectionOk });
	assert.equal(body.ok, true, "仍返回 200 形状，不当网络失败");
	assert.equal(body.supported, false);
	assert.equal(body.complete, false);
	assert.equal(body.reason, "settings-service-missing");
	assert.equal(body.writable, false);
	assert.deepEqual(body.namespaces, []);
});

test("旧宿主只有 get(ns)（0.1.x）→ supported:false + settings-describe-unavailable", () => {
	const body = buildHostSettingsView({
		settings: { get: () => ({}) },
		readSection: readSectionOk,
	});
	assert.equal(body.supported, false);
	assert.equal(body.reason, "settings-describe-unavailable");
});

test("describe 抛错 / 返回非数组 / 严格读取器抛错 → 各自稳定 reason", () => {
	const throwing = buildHostSettingsView({
		settings: { describe() { throw new Error("host blew up with /secret/path"); } },
		readSection: readSectionOk,
	});
	assert.equal(throwing.supported, false);
	assert.equal(throwing.reason, "settings-describe-threw");
	assert.equal(JSON.stringify(throwing).includes("/secret/path"), false);

	const notArray = buildHostSettingsView({
		settings: { describe: () => ({ namespaces: [] }) },
		readSection: readSectionOk,
	});
	assert.equal(notArray.supported, false);
	assert.equal(notArray.reason, "settings-describe-shape-invalid");
});

test("目标域快照不可证明 → 该命名空间 fail-closed，其它命名空间不受连坐", () => {
	// 新契约：不再二次调用 readSection；fail-closed 由首次 redacted describe 的
	// detached 快照决定。reader 抛错/失败不应再被触发（真实链路避免 getter/二次 describe）。
	let readerCalls = 0;
	const body = view([
		row({
			ns: "web-search-deepseek",
			schema: envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict: { model: 1 } } }, 2),
			value: { model: "deepseek-v4-flash" },
		}),
		row({
			ns: "agent-default-model",
			schema: envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict: { provider: 1 } } }, 2),
			value: { provider: "ok-provider" },
		}),
	], { readSection: (settings, ns) => { readerCalls += 1; return readSectionOk(settings, ns); } });
	assert.equal(readerCalls, 0, "不得二次调用 readSection（可能触发未脱敏 describe/getter）");
	const good = findNs(body, "agent-default-model");
	assert.equal(good.complete, true, "无关目标域不受连坐");
	assert.equal(fieldOf(body, "agent-default-model", "provider").valueText, "ok-provider");
});

test("命名空间在本宿主不存在 → 整段省略（不是错误，也不是「关闭」）", () => {
	const body = view([]);
	assert.equal(body.supported, true);
	assert.equal(body.complete, true);
	assert.deepEqual(body.namespaces, [], "不存在的命名空间不返回空壳");
});

test("schema 不可解析 → fail-closed（不猜 schema）", () => {
	const body = view([row({ ns: "web-search-deepseek", schema: { uid: "nope" }, value: {} })]);
	const ns = findNs(body, "web-search-deepseek");
	assert.equal(ns.complete, false);
	assert.equal(ns.reason, "schema-unparsable");
});

test("describe 必须以 redactSecrets:true 调用（不依赖宿主默认值）", () => {
	// 严格读取器自身会**不带参数**再调一次 describe()（拿未脱敏的 value 做存在性判断）；
	// 这里只断言"我们自己那次投影读取"带了 redactSecrets:true。
	const calls = [];
	view([row({ ns: "web-search-deepseek", schema: envelope({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict: { model: 1 } } }, 2), value: { model: "x" } })], {
		fakeOptions: { onDescribe: (options) => { calls.push(options); } },
	});
	assert.ok(calls.length >= 1);
	assert.equal(calls[0]?.redactSecrets, true, "首次投影读取必须显式要求脱敏");
});

// ── 7. 端点级：只读（非 GET/HEAD → 405）与形状 ─────────────────────────────

const CONFIG = {
	path: "/m", authToken: "1234567890123456", cookieName: "dsh_mobile_token", trustedHosts: [],
	sessionTtlMs: 60_000, rechargeUrl: "https://example.test/top-up", maxConnections: 4,
	warmUpOnStart: false, pushUrls: [], pushCooldownMs: 1, doneGraceMs: 1, pushContent: "minimal",
	rateLimit: {}, lanBridge: { enabled: false, port: 3080, host: "127.0.0.1" }, approvalMode: "mobile",
};

class FakeResponse extends EventEmitter {
	constructor() { super(); this.headersSent = false; this.chunks = []; }
	writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; this.headersSent = true; }
	write(chunk) { this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)); return true; }
	end(chunk = "") { if (chunk !== "") this.chunks.push(String(chunk)); this.writableEnded = true; this.emit("finish"); }
	destroy() { this.destroyed = true; this.emit("close"); }
}
class FakeRequest extends EventEmitter {
	constructor(url, method = "GET") {
		super(); this.url = url; this.method = method;
		this.headers = { host: "127.0.0.1", "x-mobile-token": CONFIG.authToken };
		this.socket = { remoteAddress: "127.0.0.1" }; this.complete = true; this.readable = true; this.destroyed = false;
	}
	on() { return this; } pause() {}
}

/** 端点级夹具：settings 服务挂给定行。 */
function createHarness(rows) {
	const routes = [];
	const settings = fakeSettings(rows);
	const provided = new Map([["settings", settings]]);
	const ctx = {
		webServer: { host: "127.0.0.1", port: 43130, register(spec) { routes.push(spec); return () => {}; } },
		logger: { warn() {}, info() {}, debug() {} },
		get(name) { return provided.get(name); },
		provide(name, value) { provided.set(name, value); },
		on() { return () => {}; },
		effect(callback) { const d = callback?.(); return typeof d === "function" ? d : () => {}; },
		inject() {},
	};
	const dispose = apply(ctx, CONFIG, {});
	return { route: routes.find((r) => r.path === "/m/api").handler, clean() { dispose?.(); }, settings };
}

async function call(route, url = "/m/api/host-settings", method = "GET") {
	const req = new FakeRequest(url, method);
	const res = new FakeResponse();
	const finished = new Promise((resolve) => res.once("finish", resolve));
	route(req, res);
	await finished;
	const raw = res.chunks.join("");
	let body;
	try { body = JSON.parse(raw); } catch { body = raw; }
	return { status: res.statusCode, body, raw };
}

test("端点：GET 返回白名单投影 + writable:false + 版本段", async () => {
	const h = createHarness([row({
		ns: "agent-default-model",
		schema: envelope({
			1: { type: "string", meta: {} },
			2: { type: "string", meta: {} },
			3: { type: "string", meta: {} },
			4: { type: "object", meta: {}, dict: { provider: 1, model: 2, reasoningEffort: 3 } },
		}, 4),
		value: { provider: "workbuddy", model: "deepseek-v4.1-flash", reasoningEffort: "max" },
		base: { provider: "workbuddy", model: "deepseek-v4.1-flash" },
		user: {},
	})]);
	const { status, body } = await call(h.route);
	h.clean();
	assert.equal(status, 200);
	assert.equal(body.ok, true);
	assert.equal(body.supported, true);
	assert.equal(body.writable, false);
	assert.equal(body.whitelistVersion, 1);
	assert.equal(typeof body.generatedAt, "string");
	assert.ok(Array.isArray(body.groups) && body.groups.length > 0);
	const ns = body.namespaces.find((n) => n.ns === "agent-default-model");
	assert.ok(ns, "端点应返回默认模型命名空间");
	assert.equal(ns.fields.find((f) => f.keyPath === "model").valueText, "deepseek-v4.1-flash");
});

test("端点只读：POST/PUT/DELETE/PATCH 一律 405 method-not-allowed", async () => {
	const h = createHarness([]);
	for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
		const { status, body } = await call(h.route, "/m/api/host-settings", method);
		assert.equal(status, 405, `${method} 必须 405`);
		assert.equal(body.error, "method-not-allowed");
	}
	h.clean();
});

test("端点：HEAD 返回 200 且无 body", async () => {
	const h = createHarness([]);
	const { status, raw } = await call(h.route, "/m/api/host-settings", "HEAD");
	h.clean();
	assert.equal(status, 200);
	assert.equal(raw, "");
});

test("端点：没有 settings 服务 → 200 + supported:false（旧宿主明确降级）", async () => {
	const routes = [];
	const ctx = {
		webServer: { host: "127.0.0.1", port: 43130, register(spec) { routes.push(spec); return () => {}; } },
		logger: { warn() {}, info() {}, debug() {} },
		get() { return undefined; },
		provide() {},
		on() { return () => {}; },
		effect(callback) { const d = callback?.(); return typeof d === "function" ? d : () => {}; },
		inject() {},
	};
	const dispose = apply(ctx, CONFIG, {});
	const route = routes.find((r) => r.path === "/m/api").handler;
	const { status, body } = await call(route);
	dispose?.();
	assert.equal(status, 200, "旧宿主不是 404/500");
	assert.equal(body.supported, false);
	assert.equal(body.reason, "settings-service-missing");
	assert.equal(body.writable, false);
});

test("端点：真正的 settings.describe{redactSecrets} 实测形状（volatileForm 过滤后）可投影", async () => {
	// 这一条用 schemastery 真造 schema，验证我们对 toJSON 信封的解析与真实形状一致。
	const z = (await import("@deepseek-ai/schemastery")).default;
	const schema = z.object({
		provider: z.string().required().volatile(),
		model: z.string().required().volatile(),
		reasoningEffort: z.string().volatile(),
		apiKey: z.string().role("secret").volatile(),
	});
	const serialized = schema.toJSON();
	const h = createHarness([row({
		ns: "agent-default-model",
		schema: serialized,
		value: { provider: "workbuddy", model: "deepseek-v4.1-flash", reasoningEffort: "max" },
		base: { provider: "workbuddy", model: "deepseek-v4.1-flash" },
		user: {},
		secrets: [{ path: ["apiKey"], set: false }],
	})]);
	const { status, body } = await call(h.route);
	h.clean();
	assert.equal(status, 200);
	const ns = body.namespaces.find((n) => n.ns === "agent-default-model");
	assert.equal(ns.complete, true, `真实 schema 应可投影：${ns.reason}`);
	assert.equal(ns.fields.find((f) => f.keyPath === "model").valueText, "deepseek-v4.1-flash");
});

test("端点：不写日志、不回显原始行（值里带路径时 fail-closed 且无原文）", async () => {
	const h = createHarness([row({
		ns: "agent-default-model",
		schema: envelope({
			1: { type: "string", meta: {} },
			2: { type: "object", meta: {}, dict: { provider: 1 } },
		}, 2),
		value: { provider: "/home/mark/.dsh/mobile-remote/auth-token" },
	})]);
	const { status, body, raw } = await call(h.route);
	h.clean();
	assert.equal(status, 200);
	assert.equal(body.complete, false);
	assert.equal(raw.includes("auth-token"), false, "绝对路径不得进入响应");
	assert.equal(raw.includes("/home/mark"), false);
});

// ── task-46 rev5 P0：schema 图遍历与 secret 并集 ────────────────────────────

const env = (refs, root) => ({ uid: root, refs });

test("P0-1/2：union 与 intersect 的 secret 分支（两种顺序）都不得明文", () => {
	const orders = { "先普通后secret": [1, 2], "先secret后普通": [2, 1] };
	for (const kind of ["union", "intersect"]) {
		for (const [label, list] of Object.entries(orders)) {
			const schema = env({
				1: { type: "string", meta: {} },
				2: { type: "string", meta: { role: "secret" } },
				3: { type: kind, meta: {}, list },
				4: { type: "object", meta: {}, dict: { provider: 3 } },
			}, 4);
			const body = view([row({
				ns: "agent-default-model",
				schema,
				value: { provider: "hunter2-plaintext" },
				secrets: [{ path: ["provider"], set: true }],
			})]);
			const ns = findNs(body, "agent-default-model");
			assert.equal(
				JSON.stringify(body).includes("hunter2-plaintext"), false,
				`${kind} ${label} 不得明文`,
			);
			if (ns.complete) {
				const f = ns.fields.find((x) => x.keyPath === "provider");
				assert.ok(f === undefined || f.kind === "secret", `${kind} ${label} 不得是普通值`);
			}
		}
	}
});

test("P0-3/4：环（含纯自环）必须 schema-unprovable，不静默跳过", () => {
	const selfCycle = env({
		1: { type: "object", meta: {}, dict: { provider: 2 } },
		2: { type: "lazy", meta: {}, inner: 1 },
	}, 1);
	const b1 = view([row({ ns: "agent-default-model", schema: selfCycle, value: { provider: "x" } })]);
	assert.equal(findNs(b1, "agent-default-model").complete, false, "纯自环必须不可证明");
	assert.equal(findNs(b1, "agent-default-model").reason, "schema-unprovable");

	const cycleViaUnion = env({
		1: { type: "union", meta: {}, list: [2, 3] },
		2: { type: "lazy", meta: {}, inner: 1 },
		3: { type: "string", meta: { role: "secret" } },
		4: { type: "object", meta: {}, dict: { provider: 1 } },
	}, 4);
	const b2 = view([row({
		ns: "agent-default-model",
		schema: cycleViaUnion,
		value: { provider: "hunter2-cycle" },
		secrets: [{ path: ["provider"], set: true }],
	})]);
	assert.equal(JSON.stringify(b2).includes("hunter2-cycle"), false, "环场景不得明文");
});

test("P0-5：同路径两个内联对象 union 分支不得碰撞", () => {
	const schema = env({
		4: {
			type: "object", meta: {},
			dict: {
				provider: {
					type: "union", meta: {},
					list: [
						{ type: "string", meta: {} },
						{ type: "string", meta: { role: "secret" } },
					],
				},
			},
		},
	}, 4);
	const body = view([row({
		ns: "agent-default-model",
		schema,
		value: { provider: "hunter2-inline" },
		secrets: [{ path: ["provider"], set: true }],
	})]);
	assert.equal(JSON.stringify(body).includes("hunter2-inline"), false,
		"内联 union 的 secret 分支不得被跳过");
});

test("P0-6/7：合法 envelope + 空 dict（含通配）不得投影未声明字段", () => {
	const emptyObject = env({ 0: { type: "object", meta: { default: {} }, dict: {} } }, 0);
	const b1 = view([row({
		ns: "agent-default-model", schema: emptyObject, value: { provider: "Zx9Qw8Er7Ty6" },
	})]);
	assert.equal(b1.namespaces[0].complete, true, "空 schema 本身可解析");
	assert.deepEqual(b1.namespaces[0].fields, [], "未声明路径不得投影");
	assert.equal(JSON.stringify(b1).includes("Zx9Qw8Er7Ty6"), false, "不得明文");

	const emptyInner = env({
		1: { type: "object", meta: {}, dict: {} },
		2: { type: "dict", meta: {}, inner: 1 },
		3: { type: "object", meta: {}, dict: { providers: 2 } },
	}, 3);
	const b2 = view([row({
		ns: "llm-pi-ai", schema: emptyInner,
		value: { providers: { r1: { displayName: "S3cr3tName" } } },
	})]);
	assert.equal(JSON.stringify(b2).includes("S3cr3tName"), false, "通配内层未声明不得明文");
});

test("P0-8：值里含 schema 未声明的 key → 该 key 不投影", () => {
	const schema = env({
		1: { type: "string", meta: {} },
		2: { type: "object", meta: {}, dict: { model: 1 } },
	}, 2);
	const body = view([row({
		ns: "web-search-deepseek", schema,
		value: { model: "deepseek-v4-flash", maxTokens: 4096 },
	})]);
	assert.deepEqual(body.namespaces[0].fields.map((f) => f.keyPath), ["model"],
		"只投影 schema 声明的路径");
	assert.equal(JSON.stringify(body).includes("4096"), false);
});

test("P0-15：同一 ref 既在祖先链又在 union 分支（菱形）→ 不可证明", () => {
	const schema = env({
		1: { type: "union", meta: {}, list: [2, 3] },
		2: { type: "object", meta: {}, dict: { provider: 1 } },
		3: { type: "string", meta: {} },
		4: { type: "object", meta: {}, dict: { v: 1 } },
	}, 4);
	const body = view([row({ ns: "agent-default-model", schema, value: { v: "x" } })]);
	assert.equal(findNs(body, "agent-default-model").complete, false, "菱形环必须不可证明");
});

test("P1-B：三层（value/base/default）与字典键中的嵌入凭据一律不原样响应", () => {
	const embedded = ["route-sk-live-abc123", "x sk-abcdefgh", "prefix ghp_abcdefgh", "a AKIAIOSFODNN7"];
	const mk = () => env({
		1: { type: "string", meta: {} },
		2: { type: "object", meta: {}, dict: { provider: 1 } },
	}, 2);
	for (const text of embedded) {
		for (const layer of ["value", "base"]) {
			const r = layer === "value"
				? row({ ns: "agent-default-model", schema: mk(), value: { provider: text } })
				: row({ ns: "agent-default-model", schema: mk(), value: { provider: "ok" }, base: { provider: text } });
			assert.equal(JSON.stringify(view([r])).includes(text), false, `${layer} 层不得回显 ${text}`);
		}
		const d = view([row({
			ns: "agent-default-model",
			schema: env({ 1: { type: "string", meta: { default: text } }, 2: { type: "object", meta: {}, dict: { provider: 1 } } }, 2),
			value: { provider: "ok" },
		})]);
		assert.equal(JSON.stringify(d).includes(text), false, `默认值层不得回显 ${text}`);

		const k = view([row({
			ns: "llm-pi-ai",
			schema: env({ 1: { type: "string", meta: {} }, 2: { type: "object", meta: {}, dict: { displayName: 1 } }, 3: { type: "dict", meta: {}, inner: 2 }, 4: { type: "object", meta: {}, dict: { providers: 3 } } }, 4),
			value: { providers: { [text]: { displayName: "X" } } },
		})]);
		assert.equal(JSON.stringify(k).includes(text), false, `字典键不得回显 ${text}`);
	}
});

// ── 真实 schemastery.toJSON() 正反例（不是手写合成 envelope） ────────────────

test("真实 toJSON：union 含 secret 分支 → kind=secret，绝不回显", () => {
	const schema = Schemastery.object({
		provider: Schemastery.union([
			Schemastery.string(),
			Schemastery.string().role("secret"),
		]),
	}).toJSON();
	const marker = "HUNTER2-REAL-UNION";
	const body = view([row({
		ns: "agent-default-model",
		schema,
		value: { provider: marker },
		secrets: [{ path: ["provider"], set: true }],
	})]);
	assert.equal(JSON.stringify(body).includes(marker), false, "真实 union secret 分支不得明文");
	const field = findNs(body, "agent-default-model").fields.find((f) => f.keyPath === "provider");
	assert.ok(field, "真实 toJSON 声明的 provider 必须可投影");
	assert.equal(field.kind, "secret");
});

test("真实 toJSON：普通模型对象仍可投影（不能因 fail-closed 全隐藏）", () => {
	const schema = Schemastery.object({
		model: Schemastery.string(),
		maxTokens: Schemastery.number(),
		apiKey: Schemastery.string().role("secret"),
	}).toJSON();
	const body = view([row({
		ns: "web-search-deepseek",
		schema,
		value: { model: "deepseek-v4-flash", maxTokens: 4096 },
		secrets: [{ path: ["apiKey"], set: true }],
	})]);
	const ns = findNs(body, "web-search-deepseek");
	assert.equal(ns.complete, true);
	// apiKey 是白名单内的 secret 槽位：只给 set 状态，不给值。
	assert.deepEqual(ns.fields.map((f) => f.keyPath), ["model", "maxTokens", "apiKey"]);
	const apiKey = ns.fields.find((f) => f.keyPath === "apiKey");
	assert.equal(apiKey.kind, "secret");
	assert.equal(apiKey.secretSet, true);
	assert.equal(JSON.stringify(body).includes("HUNTER2"), false);
});

test("真实 toJSON：纯 lazy 自环 → schema-unprovable，不静默跳过", () => {
	let recursive;
	recursive = Schemastery.lazy(() => recursive);
	const body = view([row({
		ns: "agent-default-model",
		schema: recursive.toJSON(),
		value: { provider: "x" },
	})]);
	assert.equal(findNs(body, "agent-default-model").complete, false);
	assert.equal(findNs(body, "agent-default-model").reason, "schema-unprovable");
});

// ── reviewer/task-52：真实共享 ref 与 lazy 多路径 P1 回归 ────────────────────

test("P1 共享 ref：unlisted 与 provider 指向同一 union secret 节点，两种字段顺序都不得明文", () => {
	const marker = "SYNTH-SHARED-SECRET";
	for (const order of ["unlisted-first", "provider-first"]) {
		const shared = Schemastery.union([
			Schemastery.string(),
			Schemastery.string().role("secret"),
		]);
		const dict = order === "unlisted-first"
			? { unlisted: shared, provider: shared }
			: { provider: shared, unlisted: shared };
		const schema = Schemastery.object(dict).toJSON();
		// 夹具自检：两条路径必须是同一数字 ref（真正共享节点）。
		const root = schema.refs[schema.uid];
		assert.equal(typeof root.dict.unlisted, "number");
		assert.equal(root.dict.unlisted, root.dict.provider, "夹具必须共享同一 ref");
		const body = view([row({
			ns: "agent-default-model",
			schema,
			value: { unlisted: marker, provider: marker },
			secrets: [{ path: ["provider"], set: true }],
		})]);
		assert.equal(JSON.stringify(body).includes(marker), false, `${order} 不得明文`);
	}
});

test("P1 lazy 多路径：providers=dict(lazy(object{displayName secret})) 不得明文（含 round-trip）", () => {
	const marker = "SYNTH-LAZY-SECRET";
	const profile = Schemastery.object({
		displayName: Schemastery.string().role("secret"),
		defaultContextWindow: Schemastery.number(),
	}).default(undefined);
	const schema = JSON.parse(JSON.stringify(Schemastery.object({
		providers: Schemastery.dict(Schemastery.lazy(() => profile)),
	}).toJSON()));
	const body = view([row({
		ns: "llm-pi-ai",
		schema,
		value: { providers: { "custom-route": { displayName: marker, defaultContextWindow: 8000 } } },
		// 动态键名由白名单 fixtures 固定为 providers.*，这里的 custom-route 仅合成。
		secrets: [{ path: ["providers", "*", "displayName"], set: true }],
	})]);
	assert.equal(JSON.stringify(body).includes(marker), false, "lazy 内层 secret 不得明文");
});

test("P1 预算：共享 DAG 指数展开时原子 fail-closed（不挂死、不回显）", () => {
	const marker = "SYNTH-DAG-SECRET";
	const refs = {};
	for (let i = 0; i < 25; i += 1) {
		refs[i] = i === 24
			? { type: "string", meta: {} }
			: { type: "union", meta: {}, list: [i + 1, i + 1] };
	}
	const started = Date.now();
	const body = view([row({
		ns: "agent-default-model",
		schema: { uid: 0, refs },
		value: { provider: marker },
	})]);
	const ns = findNs(body, "agent-default-model");
	assert.equal(JSON.stringify(body).includes(marker), false, "超预算不得回显");
	assert.equal(ns.complete, false);
	assert.match(ns.reason, /schema-budget-exceeded|schema-unprovable/);
	assert.ok(Date.now() - started < 5000, "预算必须在有限时间内拦截指数 DAG");
});

test("行为兼容：secret 状态非布尔（''/null）不得冒充未设置", () => {
	const schema = Schemastery.object({ apiKey: Schemastery.string().role("secret") }).toJSON();
	for (const set of ["", null, 1]) {
		const body = view([row({
			ns: "web-search-deepseek",
			schema,
			value: {},
			secrets: [{ path: ["apiKey"], set }],
		})]);
		const ns = findNs(body, "web-search-deepseek");
		const f = fieldOf(body, "web-search-deepseek", "apiKey");
		assert.ok(f === undefined || ns.complete === false, `set=${String(set)} 不得输出可信未设置状态`);
	}
});

test("行为兼容：重复 namespace 的 schema/值源不一致时整域拒绝，不泄露", () => {
	const marker = "SYNTH-DUP-SECRET";
	const mk = (max) => envelope({
		1: { type: "number", meta: { min: 0, max } },
		2: { type: "object", meta: {}, dict: { maxTokens: 1 } },
	}, 2);
	const rows = [
		row({ ns: "web-search-deepseek", schema: mk(10), value: { maxTokens: 5 } }),
		row({ ns: "web-search-deepseek", schema: mk(20), value: { maxTokens: marker } }),
	];
	const body = view(rows);
	assert.equal(JSON.stringify(body).includes(marker), false);
	const ns = findNs(body, "web-search-deepseek");
	assert.equal(ns.complete, false);
	assert.equal(ns.reason, "duplicate-namespace-inconsistent");
});

// ── reviewer-2 task-44 rev16 P2：重复 namespace 的 secrets/base/user 冲突 ─────

const secretSchema = () => Schemastery.object({
	apiKey: Schemastery.string().role("secret"),
}).toJSON();
const secretRow = (set, extra = {}) => row({
	ns: "web-search-deepseek",
	schema: secretSchema(),
	value: {},
	secrets: [{ path: ["apiKey"], set }],
	...extra,
});

test("重复 ns secrets=true/false 冲突：两种行序都整域拒绝，状态不随行序翻转", () => {
	for (const rows of [
		[secretRow(true), secretRow(false)],
		[secretRow(false), secretRow(true)],
	]) {
		const body = view(rows);
		const ns = findNs(body, "web-search-deepseek");
		assert.equal(ns.complete, false, "冲突输入不得给 complete=true");
		assert.equal(ns.reason, "duplicate-namespace-inconsistent");
		assert.equal(ns.fields.length, 0, "不得输出任何密钥状态");
	}
});

test("重复 ns base/user 冲突：两种行序都整域拒绝", () => {
	const baseA = secretRow(true, { base: { apiKey: "A" } });
	const baseB = secretRow(true, { base: { apiKey: "B" } });
	const userA = secretRow(true, { user: { apiKey: "A" } });
	const userB = secretRow(true, { user: { apiKey: "B" } });
	for (const rows of [[baseA, baseB], [baseB, baseA], [userA, userB], [userB, userA]]) {
		const body = view(rows);
		const ns = findNs(body, "web-search-deepseek");
		assert.equal(ns.complete, false);
		assert.equal(ns.reason, "duplicate-namespace-inconsistent");
	}
});

test("重复 ns 完全一致（含 secrets/base/user）：保持 fork 原样取首行，正常展示", () => {
	// 真实 describe 的重复行共享同一 schema 对象/namespace 配置；这里固定同一 schema。
	const schema = secretSchema();
	const mkRow = () => row({
		ns: "web-search-deepseek",
		schema,
		value: {},
		base: {},
		user: {},
		secrets: [{ path: ["apiKey"], set: true }],
	});
	const body = view([mkRow(), mkRow()]);
	const ns = findNs(body, "web-search-deepseek");
	assert.equal(ns.complete, true, "完全一致的同名行不应影响正常展示");
	const f = fieldOf(body, "web-search-deepseek", "apiKey");
	assert.ok(f, "正常密钥状态字段仍应存在");
	assert.equal(f.kind, "secret");
	assert.equal(f.secretSet, true);
});

// ── task-53/54：结构精确比较（无拼接碰撞、UTF-8 预算、顺序敏感、缺项不掩盖） ───

const dupSchema = () => Schemastery.object({ provider: Schemastery.string() }).toJSON();
const dupRow = (base, schema) => row({
	ns: "agent-default-model",
	schema,
	value: { provider: "A" },
	base,
	user: {},
	secrets: [],
});

test("task-54 RED 转绿：base 分隔符碰撞两种行序都拒绝，显示不随行序翻转", () => {
	const schema = dupSchema();
	const a = dupRow({ provider: "A,s:z:s:B" }, schema);
	const b = dupRow({ provider: "A", z: "B" }, schema);
	for (const rows of [[a, b], [b, a]]) {
		const body = view(rows);
		const ns = findNs(body, "agent-default-model");
		assert.equal(ns.complete, false, "不同 base 不得判定一致");
		assert.equal(ns.reason, "duplicate-namespace-inconsistent");
		assert.equal(ns.fields.length, 0);
	}
});

test("task-53 顺序敏感：同内容不同 key 插入序按保守冲突拒绝", () => {
	const schema = dupSchema();
	const a = dupRow({ provider: "A", z: "B" }, schema);
	const b = dupRow({ z: "B", provider: "A" }, schema);
	const ns = findNs(view([a, b]), "agent-default-model");
	assert.equal(ns.complete, false);
	assert.equal(ns.reason, "duplicate-namespace-inconsistent");
});

test("task-54 RED 转绿：超长 key 的 null 不被吞，重复行仍拒绝", () => {
	const schema = dupSchema();
	const k1 = "a".repeat(65537), k2 = "b".repeat(65537);
	const ns = findNs(view([dupRow({ [k1]: "X" }, schema), dupRow({ [k2]: "X" }, schema)]), "agent-default-model");
	assert.equal(ns.complete, false);
	assert.ok(["duplicate-namespace-inconsistent", "settings-descriptor-invalid"].includes(ns.reason));
});

test("task-54 RED 转绿：非 ASCII 按 UTF-8 字节预算（24000 汉字 > 65536 字节）拒绝", () => {
	const schema = dupSchema();
	const wide = "漢".repeat(24000); // UTF-8 = 72000 bytes, UTF-16 length = 24000
	const ns = findNs(view([dupRow({ provider: wide }, schema), dupRow({ provider: wide }, schema)]), "agent-default-model");
	assert.equal(ns.complete, false);
	assert.ok(["duplicate-namespace-inconsistent", "settings-descriptor-invalid"].includes(ns.reason));
});

test("task-53：重复冲突 + strictRead 缺项不得被 continue 掩盖", () => {
	const schema = dupSchema();
	const rows = [dupRow({ provider: "A" }, schema), dupRow({ provider: "B" }, schema)];
	const body = view(rows, {
		readSection: () => ({ ok: true, value: undefined }),
	});
	const ns = findNs(body, "agent-default-model");
	assert.equal(ns.complete, false, "冲突域即使 reader 缺项也必须失败");
	assert.equal(ns.reason, "duplicate-namespace-inconsistent");
});

test("task-53 正常对照：同序一致重复行与正常单行保持 fork 展示", () => {
	const schema = dupSchema();
	const dup = findNs(view([dupRow({ provider: "A" }, schema), dupRow({ provider: "A" }, schema)]), "agent-default-model");
	assert.equal(dup.complete, true);
	assert.ok(fieldOf(view([dupRow({ provider: "A" }, schema), dupRow({ provider: "A" }, schema)]), "agent-default-model", "provider"));
	const single = findNs(view([dupRow({ provider: "A" }, schema)]), "agent-default-model");
	assert.equal(single.complete, true);
	assert.equal(fieldOf(view([dupRow({ provider: "A" }, schema)]), "agent-default-model", "provider").valueText, "A");
});

// ── task-56 / task-44 rev24：detached snapshot（getter/Proxy 不执行、TOCTOU、深度、双侧预算） ─────
// 该 helper 的 readSection 不遍历 rows，避免把夹具自身读取计入生产 getter 计数。
const viewDetached = (rows, readSection) => {
	const valueByNs = new Map();
	for (const r of rows) {
		const d = Object.getOwnPropertyDescriptor(r, "ns");
		if (d && "value" in d && typeof d.value === "string" && !valueByNs.has(d.value)) {
			valueByNs.set(d.value, r.value);
		}
	}
	return buildHostSettingsView({
		settings: { describe: () => rows },
		readSection: readSection ?? ((_s, ns) => ({ ok: true, value: valueByNs.get(ns) })),
		hostVersion: () => "", pluginVersion: () => "", now: () => "x",
	});
};
// 固定同一个真实 toJSON schema：避免每次 fresh schema 的 UID 差异导致比较阶段假绿。
const SECRET_SCHEMA_56 = secretSchema();
const secretRow56 = (extra = {}) => row({
	ns: "web-search-deepseek",
	schema: SECRET_SCHEMA_56,
	value: {},
	base: {},
	user: {},
	secrets: [{ path: ["apiKey"], set: true }],
	...extra,
});

test("task-56：secrets 数组 index getter 不被执行（比较与投影同 snapshot）", () => {
	let reads = 0;
	const r = secretRow56();
	const arr = [{ path: ["apiKey"], set: true }];
	Object.defineProperty(arr, 0, {
		enumerable: true,
		configurable: true,
		get() {
			reads += 1;
			return { path: ["apiKey"], set: reads === 1 ? true : false };
		},
	});
	r.secrets = arr;
	const body = viewDetached([r, secretRow56()]);
	const ns = findNs(body, "web-search-deepseek");
	assert.equal(reads, 0, "getter 不得被调用");
	assert.equal(ns.complete, false, "accessor 容器必须安全降级");
	assert.equal(JSON.stringify(body).includes("SYNTH"), false);
});

test("task-56：secrets 数组 Proxy / 顶层 revision accessor / row.ns accessor 的 trap 均不执行", () => {
	{
		let traps = 0;
		const r = secretRow56();
		r.secrets = new Proxy([{ path: ["apiKey"], set: true }], {
			get(t, k) { traps += 1; return Reflect.get(t, k); },
			ownKeys(t) { traps += 1; return Reflect.ownKeys(t); },
			getOwnPropertyDescriptor(t, k) { traps += 1; return Reflect.getOwnPropertyDescriptor(t, k); },
		});
		const ns = findNs(viewDetached([r, secretRow56()]), "web-search-deepseek");
		assert.equal(traps, 0, "数组 Proxy trap 不得执行");
		assert.equal(ns.complete, false);
	}
	{
		let reads = 0;
		const r = secretRow56();
		Object.defineProperty(r, "revision", { enumerable: true, configurable: true, get() { reads += 1; return 1; } });
		const ns = findNs(viewDetached([r, secretRow56()]), "web-search-deepseek");
		assert.equal(reads, 0, "顶层 accessor 不得执行");
		assert.equal(ns.complete, false);
	}
	{
		let reads = 0;
		const r = secretRow56();
		Object.defineProperty(r, "ns", { enumerable: true, configurable: true, get() { reads += 1; return "web-search-deepseek"; } });
		const ns = findNs(viewDetached([r, secretRow56()]), "web-search-deepseek");
		assert.equal(reads, 0, "row.ns getter 不得执行");
		assert.equal(ns.complete, false);
	}
});

test("task-56：深度 40 层放在 applies（参与重复比较）→ 超深安全拒绝", () => {
	const deep = (levels) => {
		let o = { leaf: "x" };
		for (let i = 0; i < levels; i += 1) o = { next: o };
		return o;
	};
	const schema = secretSchema();
	const mk = () => ({ ns: "web-search-deepseek", namespaceTitle: "t", namespaceTitleEn: "t", group: "model-routing",
		revision: 1, applies: deep(40), schema, value: {}, base: {}, user: {}, secrets: [{ path: ["apiKey"], set: true }] });
	const ns = findNs(viewDetached([mk(), mk()]), "web-search-deepseek");
	assert.equal(ns.complete, false, "40 层必须被深度预算拒绝");
	assert.ok(ns.reason === "settings-descriptor-invalid" || ns.reason === "duplicate-namespace-inconsistent");
});

test("task-56：两侧各 20000 汉字（UTF-8 合计 120000 字节）→ 双预算拒绝", () => {
	const wide = "漢".repeat(20000);
	const schema = secretSchema();
	const mk = () => ({ ns: "web-search-deepseek", namespaceTitle: "t", namespaceTitleEn: "t", group: "model-routing",
		revision: 1, applies: wide, schema, value: {}, base: {}, user: {}, secrets: [{ path: ["apiKey"], set: true }] });
	const ns = findNs(viewDetached([mk(), mk()]), "web-search-deepseek");
	assert.equal(ns.complete, false, "两侧累计字节超预算必须拒绝");
});

test("task-56：数组附加字符串属性 → 安全拒绝", () => {
	const r = secretRow56();
	r.secrets = [{ path: ["apiKey"], set: true }];
	r.secrets.extra = "x";
	const ns = findNs(viewDetached([r, secretRow56()]), "web-search-deepseek");
	assert.equal(ns.complete, false);
});

test("task-56：两侧 own undefined 与 null/缺失区分，相同 own undefined 正常通过", () => {
	const schema = secretSchema();
	const mk = (base, has) => {
		const r = row({ ns: "web-search-deepseek", schema, value: {}, user: {},
			secrets: [{ path: ["apiKey"], set: true }] });
		if (has) Object.defineProperty(r, "base", { value: base, enumerable: true, configurable: true, writable: true });
		else delete r.base;
		return r;
	};
	const ok = findNs(viewDetached([mk(undefined, true), mk(undefined, true)]), "web-search-deepseek");
	assert.equal(ok.complete, true, "两侧 own undefined 应相等");
	const conflict = findNs(viewDetached([mk(undefined, true), mk(null, true)]), "web-search-deepseek");
	assert.equal(conflict.complete, false, "undefined vs null 必须不同");
	const missing = findNs(viewDetached([mk(undefined, true), mk(undefined, false)]), "web-search-deepseek");
	assert.equal(missing.complete, false, "own undefined vs 缺失必须不同");
});

test("task-56：共享 schema 双行 getter 多次读误报被消除，受保护二次 redacted 不触发 accessor（强断言）", () => {
	// 两行共享同一真实 schema，先断言除目标外完全一致（排除 schema UID 假绿）。
	const r1 = secretRow56();
	const r2 = secretRow56();
	assert.equal(r1.schema, r2.schema, "两行必须共享同一 schema 对象");
	assert.deepEqual(Object.keys(r1).sort(), Object.keys(r2).sort(), "除目标外结构一致");
	// secrets[0].set 用 data descriptor 的 getter 模拟“比较读一次 true、后续读 false”。
	// detached snapshot 只读一次 → true；若去掉 snapshot 在投影时再读 → false（变异红对照）。
	let reads = 0;
	const arr = [{ path: ["apiKey"], set: true }];
	Object.defineProperty(arr, 0, {
		enumerable: true,
		configurable: true,
		get() {
			reads += 1;
			return { path: ["apiKey"], set: reads === 1 ? true : false };
		},
	});
	r1.secrets = arr;
	let rawDescribeCalls = 0;
	const body = buildHostSettingsView({
		settings: { describe(opts) { if (opts?.redactSecrets !== true) rawDescribeCalls += 1; return [r1, r2]; } },
		readSection: () => { throw new Error("readSection must not be called"); },
		hostVersion: () => "", pluginVersion: () => "", now: () => "",
	});
	assert.equal(rawDescribeCalls, 0, "不得发起无参/未脱敏 describe；受保护复核只用 redacted");
	const ns = findNs(body, "web-search-deepseek");
	assert.equal(ns.complete, false, "accessor 容器不可证明 → 安全拒绝，不能展示误报状态");
	assert.equal(ns.fields.length, 0, "不得输出任何密钥状态");
});

test("task-56 正常值不退化：自定义 provider/model/route 与 secret 状态保持 fork 展示", () => {
	const modelSchema = Schemastery.object({
		provider: Schemastery.string(),
		model: Schemastery.string(),
	}).toJSON();
	const r = row({ ns: "agent-default-model", schema: modelSchema,
		value: { provider: "custom-provider", model: "custom-model-2026" }, base: {}, user: {}, secrets: [] });
	const body = viewDetached([r]);
	const ns = findNs(body, "agent-default-model");
	assert.equal(ns.complete, true);
	assert.equal(fieldOf(body, "agent-default-model", "provider").valueText, "custom-provider");
	assert.equal(fieldOf(body, "agent-default-model", "model").valueText, "custom-model-2026");
});

// ── 队长差分回归：无关插件大行不得连坐白名单域；异常定位隔离 ──────────────────

const unrelatedRow = (payloadBytes = 70000) => row({
	ns: "synthetic-unrelated-plugin",
	schema: envelope({ 3: { type: "object", meta: {}, dict: {} } }, 3),
	value: { description: "x".repeat(payloadBytes) },
	base: {}, user: {}, secrets: [],
});

test("回归：无关大插件行不消耗白名单预算，正常 provider 仍显示（fork 行为）", () => {
	const schema = Schemastery.object({ provider: Schemastery.string() }).toJSON();
	const normal = row({ ns: "agent-default-model", schema,
		value: { provider: "synthetic-provider" }, base: {}, user: {}, secrets: [] });
	const body = viewDetached([normal, unrelatedRow(70000)]);
	const ns = findNs(body, "agent-default-model");
	assert.equal(ns.complete, true);
	assert.equal(fieldOf(body, "agent-default-model", "provider").valueText, "synthetic-provider");
});

test("回归：多个无关正常插件行不连坐目标域", () => {
	const schema = Schemastery.object({ provider: Schemastery.string() }).toJSON();
	const normal = row({ ns: "agent-default-model", schema,
		value: { provider: "custom-provider" }, base: {}, user: {}, secrets: [] });
	const others = [
		unrelatedRow(60000),
		row({ ns: "other-plugin-a", schema: envelope({ 1: { type: "string", meta: {} } }, 1), value: { a: "z".repeat(60000) }, base: {}, user: {}, secrets: [] }),
		row({ ns: "other-plugin-b", schema: envelope({ 1: { type: "string", meta: {} } }, 1), value: { b: "q".repeat(60000) }, base: {}, user: {}, secrets: [] }),
	];
	const ns = findNs(viewDetached([normal, ...others]), "agent-default-model");
	assert.equal(ns.complete, true);
	assert.equal(fieldOf(viewDetached([normal, ...others]), "agent-default-model", "provider").valueText, "custom-provider");
});

test("回归：已定位白名单域的快照异常只影响该域，不连坐其它正常域", () => {
	const schema = Schemastery.object({ provider: Schemastery.string() }).toJSON();
	const good = row({ ns: "agent-default-model", schema,
		value: { provider: "ok-provider" }, base: {}, user: {}, secrets: [] });
	const bad = row({ ns: "web-search-deepseek", schema: secretSchema(),
		value: {}, base: { provider: "漢".repeat(30000) }, user: {}, secrets: [] });
	const body = viewDetached([good, bad]);
	const goodNs = findNs(body, "agent-default-model");
	const badNs = findNs(body, "web-search-deepseek");
	assert.equal(goodNs.complete, true, "无关目标域异常不得影响正常域");
	assert.equal(fieldOf(body, "agent-default-model", "provider").valueText, "ok-provider");
	assert.equal(badNs.complete, false, "异常目标域自身必须失败");
});

test("回归：无法安全读取 ns 的行固定失败，不执行 getter", () => {
	let reads = 0;
	const schema = secretSchema();
	const bad = row({ ns: "web-search-deepseek", schema, value: {}, base: {}, user: {}, secrets: [] });
	Object.defineProperty(bad, "ns", { enumerable: true, configurable: true, get() { reads += 1; return "web-search-deepseek"; } });
	const body = viewDetached([bad, secretRow56()]);
	assert.equal(reads, 0, "ns getter 不得被调用");
	assert.equal(body.complete, false);
});

test("回归：revoked array Proxy 被固定拒绝，不抛未捕获异常", () => {
	const { proxy, revoke } = Proxy.revocable([], {});
	revoke();
	const body = buildHostSettingsView({
		settings: { describe: () => proxy },
		readSection: () => ({ ok: true, value: {} }),
		hostVersion: () => "", pluginVersion: () => "", now: () => "x",
	});
	assert.equal(body.complete, false);
	assert.equal(body.reason, "settings-describe-shape-invalid");
});

test("回归：巨长稀疏 rows 尽早限长失败，不逐个空洞循环", () => {
	const sparse = [];
	sparse.length = 1_000_000; // 全部为空洞
	const started = Date.now();
	const body = buildHostSettingsView({
		settings: { describe: () => sparse },
		readSection: () => ({ ok: true, value: {} }),
		hostVersion: () => "", pluginVersion: () => "", now: () => "x",
	});
	assert.equal(body.complete, false);
	assert.equal(body.reason, "settings-describe-shape-invalid");
	assert.ok(Date.now() - started < 2000, "限长应立即生效，不遍历百万空洞");
});

// ── task-44 rev58：已声明 sKey 槽的引用必须可解析（正式仓库回归） ──────────────
// 这些用例直接调用生产 buildHostSettingsView，首次/二次 describe 返回不同 UID 分配，
// 确保命中 compareSchemaSemantic 的 sKey 引用槽分支（外部脚本红绿不算门禁）。
const sKeySchema = (rootId, innerId, sKey) => ({
	uid: rootId,
	refs: {
		[innerId]: { type: "string", meta: {} },
		[rootId]: { type: "dict", meta: {}, inner: innerId, ...(sKey === undefined ? {} : { sKey }) },
	},
});
const sKeyView = (makeSchema, extraRows = []) => {
	let n = 0;
	return buildHostSettingsView({
		settings: {
			describe(opts) {
				assert.equal(opts?.redactSecrets, true, "不得发起未脱敏 describe");
				n += 1;
				return [row({ ns: "agent-default-model", schema: makeSchema(n), value: { provider: "A" } }), ...extraRows];
			},
		},
		readSection: () => ({ ok: true, value: {} }),
		hostVersion: () => "", pluginVersion: () => "", now: () => "x",
	});
};

test("sKey 已声明但两侧 refs 均缺该 ID → settings-snapshot-changed", () => {
	const body = sKeyView((n) => sKeySchema(n === 1 ? 2 : 3, n === 1 ? 1 : 4, n === 1 ? 998 : 999));
	const ns = findNs(body, "agent-default-model");
	assert.equal(ns.complete, false);
	assert.equal(ns.reason, "settings-snapshot-changed");
	assert.equal(ns.fields.length, 0);
});

test("sKey 两侧声明不同缺 ID 且 inner 不同 → 安全失败", () => {
	const body = sKeyView((n) => sKeySchema(n === 1 ? 2 : 5, n === 1 ? 1 : 4, n === 1 ? 998 : 997));
	const ns = findNs(body, "agent-default-model");
	assert.equal(ns.complete, false);
	assert.equal(ns.reason, "settings-snapshot-changed");
});

test("sKey 仅一侧声明且该 ref 缺失 → 安全失败", () => {
	const body = sKeyView((n) => n === 1
		? sKeySchema(2, 1, undefined)
		: sKeySchema(3, 4, 999));
	const ns = findNs(body, "agent-default-model");
	assert.equal(ns.complete, false);
	assert.equal(ns.reason, "settings-snapshot-changed");
});

test("双方均未声明可选 sKey（不同 UID 分配）→ 正常展示", () => {
	const body = sKeyView((n) => ({
		uid: n === 1 ? 2 : 5,
		refs: {
			[n === 1 ? 1 : 4]: { type: "string", meta: {} },
			[n === 1 ? 2 : 5]: { type: "object", meta: {}, dict: { provider: n === 1 ? 1 : 4 } },
		},
	}));
	const ns = findNs(body, "agent-default-model");
	assert.equal(ns.complete, true);
	assert.equal(fieldOf(body, "agent-default-model", "provider").valueText, "A");
});

test("sKey 冲突只影响目标域，无关 namespace 仍展示", () => {
	const other = row({
		ns: "web-search-deepseek",
		schema: secretSchema(),
		value: {},
		base: {},
		user: {},
		secrets: [{ path: ["apiKey"], set: true }],
	});
	const body = sKeyView((n) => sKeySchema(n === 1 ? 2 : 3, n === 1 ? 1 : 4, n === 1 ? 998 : 999), [other]);
	const target = findNs(body, "agent-default-model");
	const unrelated = findNs(body, "web-search-deepseek");
	assert.equal(target.complete, false, "目标域 sKey 冲突必须失败");
	assert.equal(unrelated.complete, true, "无关域不得连坐");
	assert.ok(fieldOf(body, "web-search-deepseek", "apiKey"));
});

test("同一行 secrets 内重复 sidecar 路径冲突：整域拒绝，不静默择一", () => {
	const r = row({
		ns: "web-search-deepseek",
		schema: secretSchema(),
		value: {},
		secrets: [
			{ path: ["apiKey"], set: true },
			{ path: ["apiKey"], set: false },
		],
	});
	const body = view([r]);
	const ns = findNs(body, "web-search-deepseek");
	assert.equal(ns.complete, false);
	assert.equal(ns.reason, "duplicate-secret-path-conflict");
	assert.equal(ns.fields.length, 0, "重复冲突的 secret 路径不得输出任一状态");
});
