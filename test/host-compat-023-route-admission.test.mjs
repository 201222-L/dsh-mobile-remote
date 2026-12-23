/**
 * 移动端路由准入契约（DSH 0.2.3+）。
 *
 * `dsh-host-webserver` 自 0.2.3 起给命名路由加了准入门槛，默认值是 `required`：
 *
 *     authPolicy(auth, request) { return typeof auth === "function" ? auth(request) : auth ?? "required" }
 *
 * 手机 App 不带浏览器 Cookie/Peer，若路由不声明 `auth`，宿主会在**进到插件 handler 之前**
 * 就回 401（纯文本 `unauthorized`）——插件自己的 JSON 401、Host 白名单、口令、限流、回环
 * 围栏全都来不及生效。所以 `/m/api`（前缀）与 `/m/qr.png`（精确）必须显式声明
 * `auth: "anonymous"`，把准入交回插件。
 *
 * 旧宿主（0.2.2-rc.5 的 `register()` 只做 `Map.set`）忽略该字段，所以这不是破坏性声明。
 * 本用例只捕获 `register()` 入参、不发真实请求：它钉住的正是唯一能让真宿主放行的字段。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

/** 移动端必须自己声明准入的两条路由（路径 → 期望 kind）。 */
const MOBILE_ROUTES = [
	["/m/api", "prefix"],
	["/m/qr.png", "exact"],
];

let apply;
let testHome;

/** 插件会写 `~/.dsh/mobile-remote`，测试必须隔离进程级持久化文件。 */
test.before(async () => {
	testHome = await mkdtemp(join(tmpdir(), "dsh-mobile-route-auth-"));
	process.env.HOME = testHome;
	({ apply } = await import("../lib/index.js"));
});

test.after(async () => {
	await rm(testHome, { recursive: true, force: true });
});

function createCtx() {
	const provided = new Map([
		["agents", { get: () => undefined, list: () => [], roots: () => [] }],
		["sessions", { get: () => undefined, list: () => [] }],
	]);
	const registered = [];
	const ctx = {
		webServer: {
			host: "127.0.0.1",
			port: 43122,
			register(spec) {
				registered.push(spec);
				return () => {};
			},
		},
		logger: { info() {}, warn() {}, error() {} },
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
	return { registered, dispose };
}

/** 准入断言本体：抽出来是为了让反向用例能直接喂一个坏路由，证明它真的会红。 */
function assertAnonymousAdmission(path, route, kind) {
	assert.ok(route, `${path} 未注册`);
	assert.equal(route.kind, kind, `${path} 的注册形态应为 ${kind}`);
	assert.equal(
		Object.hasOwn(route, "auth"),
		true,
		`${path} 缺 auth 字段：DSH ≥0.2.3 的默认门槛是 required，手机端会在宿主层被 401（纯文本 unauthorized）`,
	);
	assert.equal(
		route.auth,
		"anonymous",
		`${path} 必须显式 auth: "anonymous"；插件自身的 Host 白名单 / 口令 / 跨站校验 / 限流 / 回环围栏保持不变`,
	);
	assert.equal(typeof route.handler, "function", `${path} 必须有 handler`);
}

test("两条移动端路由都声明 auth: anonymous（DSH ≥0.2.3 默认 required 会 401 手机端）", () => {
	const { registered, dispose } = createCtx();
	try {
		// 只应注册这两条：多注册一条未声明准入的路由同样是 P0（会被宿主拦成 401）
		assert.equal(registered.length, MOBILE_ROUTES.length, `注册路由数变化：${JSON.stringify(registered.map((route) => route.path))}`);
		const byPath = new Map(registered.map((route) => [route.path, route]));
		for (const [path, kind] of MOBILE_ROUTES) assertAnonymousAdmission(path, byPath.get(path), kind);
	} finally {
		dispose?.();
	}
});

test("反向用例：没有 auth 的路由会被契约判红（用例不是恒绿）", () => {
	const route = { kind: "prefix", path: "/m/api", handler: () => {} };
	assert.throws(() => assertAnonymousAdmission("/m/api", route, "prefix"), /缺 auth 字段/);
	assert.throws(() => assertAnonymousAdmission("/m/api", { ...route, auth: "required" }, "prefix"), /auth: "anonymous"/);
	assert.doesNotThrow(() => assertAnonymousAdmission("/m/api", { ...route, auth: "anonymous" }, "prefix"));
});
