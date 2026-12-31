/**
 * DSH 0.2.3-alpha.4 的模型目录端点迁移（`session/modelCatalog` → `models/catalog`）。
 *
 * 背景：alpha.4 删除了旧端点，而本插件有 4 处调用点；`/m/api/catalog` 的失败会被外层
 * catch 吞成「200 + 空列表」，用户只看到「暂无模型」。方案（ADR 0017，不做版本门禁）是
 * **候选序列 + 探测回退**：旧名优先，只有 `gateway/invocation-unavailable` 才换下一个，
 * 进程内只缓存正解，载荷恒为 `{}`（零参数端点，透传 sessionId 会 400）。
 *
 * 本文件用 test/lib/fake-gateway.mjs 的**白名单假网关**（未知端点一律回
 * `gateway/invocation-unavailable`）。这正是旧夹具做不到的事：它们对未知端点回 `{ok:true}`，
 * 所以端点改名永远不会红。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeGateway } from "./lib/fake-gateway.mjs";

const hostEndpoints = JSON.parse(await readFile(new URL("./fixtures/host-endpoints.json", import.meta.url), "utf8"));

const CONFIG = {
	path: "/m",
	authToken: "1234567890123456",
	cookieName: "dsh_mobile_token",
	trustedHosts: [],
	sessionTtlMs: 60_000,
	rechargeUrl: "https://example.test/top-up",
	maxConnections: 4,
	warmUpOnStart: false,
	pushUrls: [],
	pushCooldownMs: 1,
	doneGraceMs: 1,
	pushContent: "minimal",
	rateLimit: {},
	lanBridge: { enabled: false, port: 3080, host: "127.0.0.1" },
	approvalMode: "mobile",
};

let apply;
let testHome;

/** 进程级持久化文件必须隔离，否则会读写开发者本机的 ~/.dsh/mobile-remote。 */
test.before(async () => {
	testHome = await mkdtemp(join(tmpdir(), "dsh-mobile-endpoints-"));
	process.env.HOME = testHome;
	({ apply } = await import("../lib/index.js"));
});

test.after(async () => {
	await rm(testHome, { recursive: true, force: true });
});

class FakeResponse extends EventEmitter {
	constructor() {
		super();
		this.headersSent = false;
		this.chunks = [];
	}
	writeHead(statusCode) {
		this.statusCode = statusCode;
		this.headersSent = true;
	}
	write(chunk) {
		this.chunks.push(String(chunk));
		return true;
	}
	end(chunk = "") {
		this.chunks.push(String(chunk));
		this.emit("finish");
	}
	destroy() {
		this.emit("close");
	}
}

function request(route, path, { method = "GET", body = null } = {}) {
	const req = new EventEmitter();
	req.url = path;
	req.method = method;
	req.headers = { host: "127.0.0.1", "x-mobile-token": CONFIG.authToken };
	if (body !== null) {
		req.headers["content-type"] = "application/json";
		req.headers["content-length"] = String(Buffer.byteLength(body));
	}
	req.socket = { remoteAddress: "127.0.0.1" };
	const res = new FakeResponse();
	const done = new Promise((resolve) => res.once("finish", resolve));
	route(req, res);
	if (body !== null) queueMicrotask(() => {
		req.emit("data", Buffer.from(body));
		req.emit("end");
	});
	return done.then(() => ({
		status: res.statusCode,
		body: JSON.parse(res.chunks.join("") || "{}"),
	}));
}

/** 一个真实形状的模型目录（`models/*` 与 `session/modelCatalog` 两代同形）。 */
const catalogValue = {
	groups: [
		{
			id: "deepseek",
			models: [
				{ id: "deepseek-flash", name: "DeepSeek Flash", reasoning: { efforts: [{ id: "low", name: "Low" }, { id: "high", name: "High" }], defaultEffort: "low" } },
			],
		},
	],
	default: { provider: "deepseek", model: "deepseek-flash", reasoningEffort: "low" },
};

const modelsDir = (overrides = {}) => ({ ...catalogValue, ...overrides });

/**
 * 假宿主：只装模型目录/建会话/诊断路径需要的服务。
 * `endpoints` 交给白名单假网关——未声明的端点一律 `gateway/invocation-unavailable`。
 */
function harness({ endpoints = {}, withAgent = true, installAnchor } = {}) {
	const routes = [];
	const provided = new Map();
	if (installAnchor) provided.set("profileContext", { installAnchor });
	const warnings = [];
	const { gateway, calls, countOf, endpointsCalled } = createFakeGateway({ endpoints });
	const agent = {
		id: "session-existing",
		status: "idle",
		session: { id: "session-existing", header: { cwd: "/tmp/dsh-endpoints" }, snapshotEvents: () => [] },
	};
	const created = [];
	provided.set("agents", {
		get: (id) => (withAgent && id === agent.id ? agent : undefined),
		list: () => (withAgent ? [agent] : []),
		roots: () => (withAgent ? [agent] : []),
		create: async ({ sessionId, agentOptions }) => {
			created.push({ sessionId, agentOptions });
			return { agent: { id: sessionId, session: { id: sessionId, header: { cwd: "/tmp/dsh-endpoints" } } }, dispose: async () => {} };
		},
	});
	provided.set("sessions", { get: () => undefined, list: () => [] });
	provided.set("llm", {
		listProviders: async () => [{ id: "deepseek", name: "DeepSeek" }],
		listConfigurableProviders: async () => [],
		listModels: async () => [{ id: "deepseek-flash", name: "DeepSeek Flash" }],
		resolveModelInfo: async () => ({ inputModalities: [] }),
	});
	provided.set("agentPresets", { defaultId: "standard", resolve: async (id) => ({ id }), mount: async () => {} });
	provided.set("typertGateway", gateway);
	const ctx = {
		webServer: {
			host: "127.0.0.1",
			port: 43121,
			register(spec) {
				routes.push(spec);
				return () => {};
			},
		},
		logger: {
			warn(...args) {
				warnings.push(args.join(" "));
			},
			info() {},
			error() {},
		},
		get: (name) => provided.get(name),
		provide(name, value) {
			provided.set(name, value);
		},
		on: () => () => {},
		effect(callback) {
			const disposer = callback?.();
			return typeof disposer === "function" ? disposer : () => {};
		},
		inject() {},
		waterfall: async () => "unavailable",
	};
	const dispose = apply(ctx, CONFIG);
	const route = routes.find((entry) => entry.path === "/m/api").handler;
	return {
		route,
		calls,
		countOf,
		endpointsCalled,
		created,
		warnings,
		catalog: (query = "?refresh=1") => request(route, `/m/api/catalog${query}`),
		diagnostics: () => request(route, "/m/api/diagnostics"),
		createSession: () => request(route, "/m/api/sessions", { method: "POST", body: "{}" }),
		dispose,
	};
}

// 0.4.0-rc.1：移除 session/page，并把 session/search 换为 session/searchStream。
// 插件不引用这些端点；用该版本完整端点表作白名单，验证列会话与模型目录不依赖旧端点。
test("0.4.0-rc.1 形状：无 session/page、session/search 时列会话与模型目录仍成功", async () => {
	const endpoints = Object.fromEntries(hostEndpoints["0.4.0-rc.1"].map((name) => [name, {}]));
	endpoints["models/catalog"] = modelsDir();
	const h = harness({ endpoints });
	try {
		const sessions = await request(h.route, "/m/api/sessions");
		assert.equal(sessions.status, 200, JSON.stringify(sessions.body));
		const catalog = await h.catalog();
		assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
		assert.equal(catalog.body.models.some((model) => model.id === "deepseek-flash"), true, JSON.stringify(catalog.body));
		assert.equal(h.countOf("session/page"), 0);
		assert.equal(h.countOf("session/search"), 0);
	} finally {
		h.dispose?.();
	}
});

// ── 案例 1：alpha.4 形状（只有新名 models/catalog）───────────────────────────
test("alpha.4 形状：只导出 models/catalog 时目录/建会话/诊断全部走新名", async () => {
	const h = harness({ endpoints: { "models/catalog": modelsDir(), "session/selectModel": {} } });
	try {
		const catalog = await h.catalog();
		assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
		assert.equal(catalog.body.models.some((model) => model.id === "deepseek-flash"), true, JSON.stringify(catalog.body));
		assert.equal(catalog.body.defaults.provider, "deepseek");
		assert.equal(catalog.body.defaults.model, "deepseek-flash");
		assert.equal(catalog.body.modelsUnavailable, undefined, "成功时不下发 modelsUnavailable");

		// 建会话（不带 model）依赖部署默认 → 必须能用新名取到
		const created = await h.createSession();
		assert.equal(created.status, 200, JSON.stringify(created.body));
		assert.equal(created.body.ok, true);
		assert.equal(h.created.length, 1);
		assert.deepEqual(h.created[0].agentOptions, { provider: "deepseek", model: "deepseek-flash" });

		const diagnostics = await h.diagnostics();
		assert.equal(diagnostics.status, 200);
		assert.equal(diagnostics.body.checks.modelsRpc, true);
		assert.equal(diagnostics.body.checks.hostCapabilities["models.catalog"], "ok");
		assert.equal(diagnostics.body.checks.hostGeneration.modelsEndpoint, "models/catalog");
		assert.deepEqual(diagnostics.body.checks.hostGeneration.modelsEndpointCandidates, ["session/modelCatalog", "models/catalog"]);
		assert.equal(diagnostics.body.checks.hostCapabilityReasons?.["models.catalog"], undefined);
	} finally {
		h.dispose?.();
	}
});

// ── 案例 2：rc.5 / alpha.3 形状（只有旧名 session/modelCatalog）──────────────
test("rc.5 形状：只导出 session/modelCatalog 时零额外调用，绝不碰新名", async () => {
	const h = harness({ endpoints: { "session/modelCatalog": modelsDir(), "session/selectModel": {} } });
	try {
		const catalog = await h.catalog();
		assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
		assert.equal(catalog.body.models.some((model) => model.id === "deepseek-flash"), true);
		const created = await h.createSession();
		assert.equal(created.status, 200, JSON.stringify(created.body));
		const diagnostics = await h.diagnostics();
		assert.equal(diagnostics.body.checks.modelsRpc, true);
		assert.equal(diagnostics.body.checks.hostCapabilities["models.catalog"], "ok");
		assert.equal(diagnostics.body.checks.hostGeneration.modelsEndpoint, "session/modelCatalog");
		// 旧名优先：当前主流宿主上行为逐字节不变（不产生任何对新名的调用）
		assert.equal(h.countOf("models/catalog"), 0, h.endpointsCalled().join(","));
	} finally {
		h.dispose?.();
	}
});

// ── 案例 3：两者都在 → 只用旧名（不产生额外调用）────────────────────────────
test("两者都在：只用旧名，探测一次后不产生额外调用", async () => {
	const h = harness({
		endpoints: { "session/modelCatalog": modelsDir(), "models/catalog": modelsDir(), "session/selectModel": {} },
	});
	try {
		for (let i = 0; i < 2; i += 1) {
			const catalog = await h.catalog();
			assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
			assert.equal(catalog.body.models.some((model) => model.id === "deepseek-flash"), true);
		}
		const diagnostics = await h.diagnostics();
		assert.equal(diagnostics.body.checks.hostGeneration.modelsEndpoint, "session/modelCatalog");
		assert.equal(h.countOf("session/modelCatalog"), 3, h.endpointsCalled().join(","));
		assert.equal(h.countOf("models/catalog"), 0, "旧名可用时不得调用新名");
	} finally {
		h.dispose?.();
	}
});

// ── 案例 4：两端点都缺 → 不再静默（modelsUnavailable + 400 透传 + missing）──
test("两端点都缺：目录 200+空列表给出 modelsUnavailable，建会话 400 原样透传内核码", async () => {
	const h = harness({ endpoints: { "session/selectModel": {} } });
	try {
		const catalog = await h.catalog();
		assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
		assert.deepEqual(catalog.body.models, []);
		assert.equal(catalog.body.modelsUnavailable?.code, "gateway/invocation-unavailable");
		assert.equal(catalog.body.modelsUnavailable?.endpoint, "models/catalog");
		assert.equal(h.warnings.some((line) => line.includes("模型目录不可用")), true, "必须留下可归因的 warn");

		const created = await h.createSession();
		assert.equal(created.status, 400, JSON.stringify(created.body));
		assert.equal(created.body.error, "gateway/invocation-unavailable");
		assert.equal(h.created.length, 0, "取不到默认模型时不得留下半个会话");

		const diagnostics = await h.diagnostics();
		assert.equal(diagnostics.body.checks.modelsRpc, false);
		assert.equal(diagnostics.body.checks.hostCapabilities["models.catalog"], "missing");
		assert.equal(diagnostics.body.checks.hostCapabilityReasons["models.catalog"], "models-endpoint-missing");
		assert.equal(diagnostics.body.checks.hostGeneration.modelsEndpoint, "none");
	} finally {
		h.dispose?.();
	}
});

// ── 案例 5：载荷形状（两代端点都是零参数）──────────────────────────────────
test("载荷：候选端点收到的 args 恒为 {}（透传 sessionId 会 400 arguments-invalid）", async () => {
	const h = harness({ endpoints: { "models/catalog": modelsDir(), "session/selectModel": {} } });
	try {
		await h.catalog();
		await h.createSession();
		const modelsCalls = h.calls.filter((call) => ["session/modelCatalog", "models/catalog"].includes(call.endpoint));
		assert.ok(modelsCalls.length >= 2);
		for (const call of modelsCalls) assert.deepEqual(call.args, {}, `${call.endpoint} 的载荷必须是 {}`);
		// 其它端点仍按各自适配器（selectModel 走 request 包装）
		const selectCall = h.calls.find((call) => call.endpoint === "session/selectModel");
		assert.equal(typeof selectCall?.args?.request, "object");
	} finally {
		h.dispose?.();
	}
});

// ── 案例 6：正解缓存（失败候选只探测一次；之后只试正解）─────────────────────
test("探测缓存：正解只写一次，失败候选不会被反复调用", async () => {
	const h = harness({ endpoints: { "models/catalog": modelsDir(), "session/selectModel": {} } });
	try {
		for (let i = 0; i < 3; i += 1) {
			const catalog = await h.catalog();
			assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
		}
		assert.equal(h.countOf("session/modelCatalog"), 1, h.endpointsCalled().join(","));
		assert.equal(h.countOf("models/catalog"), 3, h.endpointsCalled().join(","));
	} finally {
		h.dispose?.();
	}
});

// ── 案例 7：不误回退（arguments-invalid 不是「端点不存在」）─────────────────
test("不误回退：候选报 arguments-invalid 时不得试下一个，错误原样抛出", async () => {
	const h = harness({
		endpoints: {
			"session/modelCatalog": { error: { code: "gateway/arguments-invalid", message: "arguments do not match" } },
			"models/catalog": modelsDir(),
			"session/selectModel": {},
		},
	});
	try {
		const catalog = await h.catalog();
		assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
		assert.deepEqual(catalog.body.models, []);
		assert.equal(catalog.body.modelsUnavailable?.code, "gateway/arguments-invalid");
		assert.equal(h.countOf("models/catalog"), 0, "参数不合法不得用别名掩盖");
		const diagnostics = await h.diagnostics();
		assert.equal(diagnostics.body.checks.hostCapabilities["models.catalog"], "drift");
		assert.equal(diagnostics.body.checks.hostCapabilityReasons["models.catalog"], "models-arguments-invalid");
		assert.equal(diagnostics.body.checks.hostGeneration.modelsEndpoint, "session/modelCatalog");
	} finally {
		h.dispose?.();
	}
});

// ── 案例 8：drift 归类（result-invalid）─────────────────────────────────────
test("drift 归类：result-invalid → 能力位 drift + models-result-invalid", async () => {
	const h = harness({
		endpoints: {
			"session/modelCatalog": { error: { code: "gateway/result-invalid", message: "result shape drifted" } },
			"models/catalog": modelsDir(),
		},
	});
	try {
		await h.catalog();
		const diagnostics = await h.diagnostics();
		assert.equal(diagnostics.body.checks.hostCapabilities["models.catalog"], "drift");
		assert.equal(diagnostics.body.checks.hostCapabilityReasons["models.catalog"], "models-result-invalid");
		assert.equal(diagnostics.body.checks.modelsRpc, false);
		assert.equal(h.countOf("models/catalog"), 0);
	} finally {
		h.dispose?.();
	}
});

// ── 案例 9：无活动会话的 fresh host 也能判定端点代际 ────────────────────────
test("fresh host：没有 agent 也能探测到 models/catalog（诊断不再依赖会话）", async () => {
	const h = harness({ withAgent: false, endpoints: { "models/catalog": modelsDir() } });
	try {
		const diagnostics = await h.diagnostics();
		assert.equal(diagnostics.status, 200);
		assert.equal(diagnostics.body.checks.hostCapabilities["models.catalog"], "ok");
		assert.equal(diagnostics.body.checks.hostGeneration.modelsEndpoint, "models/catalog");
		assert.equal(diagnostics.body.checks.modelsRpc, true);
	} finally {
		h.dispose?.();
	}
});

test("诊断只报告宿主安装清单版本，不从插件依赖猜测版本", async () => {
	const installAnchor = join(testHome, "package.json");
	const h = harness({ installAnchor });
	try {
		assert.equal((await h.diagnostics()).body.runtime.dshVersion, "");
		await writeFile(installAnchor, JSON.stringify({ version: "0.3.0-rc.4" }));
		assert.equal((await h.diagnostics()).body.runtime.dshVersion, "0.3.0-rc.4");
		await writeFile(installAnchor, JSON.stringify({ version: "/private/path" }));
		assert.equal((await h.diagnostics()).body.runtime.dshVersion, "");
	} finally { h.dispose?.(); }
});
