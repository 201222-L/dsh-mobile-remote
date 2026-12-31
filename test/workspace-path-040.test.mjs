// DSH 0.4 workspaceRegistry 无 path 的统一派生与消费者回归。
//
// 0.4 的 Workspace 只有 id/defaultEnvironmentId/title/sessionIds；路径必须经
// environments.mainDirectory(defaultEnvironmentId) 读取。这里同时覆盖 0.4 形状、
// 旧 path 形状、失败 fail-closed，以及宿主各消费者（workspaces/session/upload/
// workspace-image/consent/git）仍保持原有授权边界。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeGateway } from "./lib/fake-gateway.mjs";
import { workspaceListOf, workspacePathOf, workspaceRootsOf, workspacesOf } from "../lib/workspace/workspace-path.js";
import { createGitReadService } from "../lib/git-read-service.js";
import { createBundledGitReadProvider } from "../lib/git-read-bundled-provider.js";

const CONFIG = {
	path: "/m", authToken: "1234567890123456", cookieName: "dsh_mobile_token",
	trustedHosts: [], sessionTtlMs: 60_000, rechargeUrl: "https://example.test/top-up",
	maxConnections: 4, warmUpOnStart: false, pushUrls: [], pushCooldownMs: 1, doneGraceMs: 1,
	pushContent: "minimal", rateLimit: {}, lanBridge: { enabled: false, port: 3080, host: "127.0.0.1" },
	approvalMode: "mobile",
};

const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAF9Z2ZkAAAAASUVORK5CYII=",
	"base64",
);

let apply;
let normalizeServerPath;
let testHome;
const cleanups = [];

function addCleanup(fn) {
	cleanups.push(fn);
}

test.before(async () => {
	testHome = await mkdtemp(join(tmpdir(), "dsh-mobile-workspace-path-"));
	process.env.HOME = testHome;
	({ apply, normalizeServerPath } = await import("../lib/index.js"));
});

test.after(async () => {
	for (const fn of cleanups.splice(0)) {
		try { fn(); } catch {}
	}
	await rm(testHome, { recursive: true, force: true });
});

const native = (p) => normalizeServerPath(p);

class FakeResponse extends EventEmitter {
	constructor() {
		super();
		this.headersSent = false;
		this.statusCode = 0;
		this.headers = {};
		this.chunks = [];
	}
	writeHead(statusCode, headers = {}) {
		this.statusCode = statusCode;
		this.headers = headers;
		this.headersSent = true;
	}
	write(chunk) {
		this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
		return true;
	}
	end(chunk = "") {
		if (chunk !== "") this.write(chunk);
		this.writableEnded = true;
		this.emit("finish");
	}
	destroy() {
		this.destroyed = true;
		this.emit("close");
	}
}

class FakeRequest extends EventEmitter {
	constructor(url, method = "GET", body, headers = {}) {
		super();
		this.url = url;
		this.method = method;
		this._body = body;
		this.headers = {
			host: "127.0.0.1",
			"x-mobile-token": CONFIG.authToken,
			...(body === undefined ? {} : {
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(JSON.stringify(body))),
			}),
			...headers,
		};
		this.socket = { remoteAddress: "127.0.0.1" };
		this.complete = true;
		this.readable = true;
		this.destroyed = false;
	}
	on(event, handler) {
		if (event === "data" && this._body !== undefined) {
			setImmediate(() => handler(Buffer.from(JSON.stringify(this._body))));
			return this;
		}
		if (event === "end") {
			setImmediate(() => handler());
			return this;
		}
		return super.on(event, handler);
	}
	pause() {}
}

async function request(route, url, { method = "GET", body, headers = {} } = {}) {
	const req = new FakeRequest(url, method, body, headers);
	const res = new FakeResponse();
	const finished = new Promise((done) => res.once("finish", done));
	route(req, res);
	await finished;
	const raw = Buffer.concat(res.chunks);
	let json = null;
	try { json = JSON.parse(raw.toString("utf8")); } catch {}
	return { status: res.statusCode, headers: res.headers, raw, json };
}

function makeAgents() {
	const created = [];
	return {
		created,
		list: () => [],
		async create(args) {
			created.push(args);
			return { agent: { id: "agent-1", session: {} }, dispose: async () => {} };
		},
	};
}

function makeHarness({ registry, sessions = new Map(), agents } = {}) {
	const routes = [];
	const provided = new Map();
	if (registry !== undefined) provided.set("workspaceRegistry", registry);
	provided.set("sessions", { get: (id) => sessions.get(id) });
	if (agents) provided.set("agents", agents);
	provided.set("agentPresets", {
		defaultId: "standard",
		resolve: async (id) => ({ id }),
		mount: async () => {},
	});
	const { gateway } = createFakeGateway({
		endpoints: {
			"session/modelCatalog": { default: { provider: "deepseek", model: "deepseek-flash" } },
			"models/catalog": { default: { provider: "deepseek", model: "deepseek-flash" } },
			"session/selectModel": {},
		},
	});
	provided.set("typertGateway", gateway);
	const ctx = {
		webServer: {
			host: "127.0.0.1",
			port: 43140,
			register(spec) { routes.push(spec); return () => {}; },
		},
		logger: { warn() {}, info() {} },
		get(name) { return provided.get(name); },
		provide(name, value) { provided.set(name, value); },
		on() { return () => {}; },
		effect(callback) {
			const disposer = callback?.();
			return typeof disposer === "function" ? disposer : () => {};
		},
		inject() {},
		waterfall: async () => "unavailable",
	};
	const dispose = apply(ctx, CONFIG);
	return {
		route: routes.find((entry) => entry.path === "/m/api").handler,
		clean() { dispose?.(); },
	};
}

function sessionFor(id, cwd) {
	return { id, header: { cwd } };
}

/** 0.4 形状 registry：Workspace 不带 path，由 environments.mainDirectory 派生；可记录 attach。 */
function registry04({ entries, mainDirectories, throwEnvs = [], attach = [], resolvePaths = false }) {
	const workspaces = entries.map((entry) => ({
		id: entry.id,
		title: entry.title,
		sessionIds: entry.sessionIds ?? [],
		defaultEnvironmentId: entry.env,
		...(entry.path === undefined ? {} : { path: entry.path }),
		async attachSession(sessionId) {
			attach.push({ workspace: entry.id, sessionId });
		},
	}));
	const registry = {
		list: () => workspaces,
		environments: {
			mainDirectory(id) {
				if (throwEnvs.includes(id) || !Object.hasOwn(mainDirectories, id)) {
					throw new Error(`ENVIRONMENT_UNKNOWN:${id}`);
				}
				return mainDirectories[id];
			},
		},
	};
	if (resolvePaths) {
		registry.resolveByPath = async (p) => {
			const target = realpathSync(p);
			for (const entry of entries) {
				const root = entry.path ?? mainDirectories[entry.env];
				try {
					if (root && realpathSync(root) === target) return workspaces.find((w) => w.id === entry.id);
				} catch {}
			}
			return undefined;
		};
	}
	return { registry, workspaces, attach };
}

// ── helper ──────────────────────────────────────────────────────────────────

test("helper：旧 path 优先、0.4 mainDirectory 派生、异常/缺字段 fail-closed、roots 去重", () => {
	const registry = {
		environments: {
			mainDirectory(id) {
				if (id === "env-a") return "/env/a";
				if (id === "env-empty") return "";
				if (id === "env-number") return 42;
				throw new Error(`missing ${id}`);
			},
		},
	};
	assert.equal(workspacePathOf(registry, { path: "/legacy/path", defaultEnvironmentId: "env-a" }), "/legacy/path");
	assert.equal(workspacePathOf(registry, { path: "", defaultEnvironmentId: "env-a" }), "/env/a");
	assert.equal(workspacePathOf(registry, { defaultEnvironmentId: "env-a" }), "/env/a");
	assert.equal(workspacePathOf(registry, { defaultEnvironmentId: "env-empty" }), "");
	assert.equal(workspacePathOf(registry, { defaultEnvironmentId: "env-number" }), "");
	assert.equal(workspacePathOf(registry, { defaultEnvironmentId: "env-throw" }), "");
	assert.equal(workspacePathOf(registry, {}), "");
	assert.equal(workspacePathOf(null, { path: "/only/legacy" }), "/only/legacy");
	assert.equal(workspacePathOf({}, { defaultEnvironmentId: "env-a" }), "");

	const list = [
		{ path: "/a" },
		{ defaultEnvironmentId: "env-a" },
		{ defaultEnvironmentId: "env-throw" },
		{ path: "/a" },
		null,
	];
	assert.deepEqual(workspaceRootsOf({ ...registry, list: () => list }), ["/a", "/env/a"]);
	assert.deepEqual(workspacesOf({ list: () => list }), list.filter(Boolean));
	assert.deepEqual(workspacesOf({ list: () => { throw new Error("boom"); } }), []);
	assert.deepEqual(workspaceRootsOf({ list: () => { throw new Error("boom"); } }), []);
	assert.deepEqual(
		workspaceListOf({
			...registry,
			list: () => [
				{ id: "w", title: "标题", sessionIds: ["s1"], defaultEnvironmentId: "env-a" },
				null,
			],
		}),
		[{ id: "w", path: "/env/a", title: "标题", sessionIds: ["s1"] }],
	);
});

test("GET /api/workspaces：DSH 0.4 派生 path；旧 path/title/sessionIds 保留；坏环境与 null 不崩", async () => {
	const registry = {
		list: () => [
			{ id: "w1", title: "项目一", defaultEnvironmentId: "env-1", sessionIds: ["s1", "s2"] },
			{ id: "w2", title: "坏环境", defaultEnvironmentId: "env-bad", sessionIds: ["s3"] },
			{ id: "w3", path: "/legacy/three", title: "旧项目", sessionIds: ["s4"] },
			null,
		],
		environments: {
			mainDirectory(id) {
				if (id === "env-1") return "/project/one";
				throw new Error("ENVIRONMENT_UNKNOWN");
			},
		},
	};
	const harness = makeHarness({ registry });
	try {
		const res = await request(harness.route, "/m/api/workspaces");
		assert.equal(res.status, 200);
		assert.equal(res.json.ok, true);
		assert.deepEqual(res.json.workspaces, [
			{ id: "w1", path: "/project/one", title: "项目一", sessionIds: ["s1", "s2"] },
			{ id: "w2", path: "", title: "坏环境", sessionIds: ["s3"] },
			{ id: "w3", path: "/legacy/three", title: "旧项目", sessionIds: ["s4"] },
		]);
	} finally {
		harness.clean();
	}
});

// ── 默认 cwd / upload ───────────────────────────────────────────────────────

test("POST /api/sessions：DSH 0.4 默认 cwd 取首个工作区的 mainDirectory；显式已注册 cwd 仍规范化并 attach", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "workspace-path-session-")));
	const rootA = join(root, "a");
	const rootB = join(root, "b");
	mkdirSync(rootA);
	mkdirSync(rootB);
	const attach = [];
	const { registry } = registry04({
		entries: [
			{ id: "wA", title: "A", env: "env-a", sessionIds: [] },
			{ id: "wB", title: "B", env: "env-b", sessionIds: [] },
		],
		mainDirectories: { "env-a": rootA, "env-b": rootB },
		attach,
		resolvePaths: true,
	});
	const agents = makeAgents();
	const harness = makeHarness({ registry, agents });
	try {
		const first = await request(harness.route, "/m/api/sessions", { method: "POST", body: {} });
		assert.equal(first.status, 200);
		assert.equal(agents.created[0].meta.cwd, native(rootA));
		assert.deepEqual(attach, [{ workspace: "wA", sessionId: first.json.sessionId }]);

		const second = await request(harness.route, "/m/api/sessions", { method: "POST", body: { cwd: rootB } });
		assert.equal(second.status, 200);
		assert.equal(agents.created[1].meta.cwd, native(rootB));
		assert.deepEqual(attach[1], { workspace: "wB", sessionId: second.json.sessionId });
	} finally {
		harness.clean();
		rmSync(root, { recursive: true, force: true });
	}
});

test("POST /api/files/upload：无 session 默认目录取 DSH 0.4 首工作区派生路径；旧 path 形状仍可用", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "workspace-path-upload-")));
	const rootA = join(root, "a");
	const rootB = join(root, "b");
	mkdirSync(rootA);
	mkdirSync(rootB);
	try {
		const { registry } = registry04({
			entries: [{ id: "wA", title: "A", env: "env-a", sessionIds: [] }],
			mainDirectories: { "env-a": rootA },
		});
		const harness = makeHarness({ registry });
		try {
			const data = Buffer.from("hello upload").toString("base64");
			const res = await request(harness.route, "/m/api/files/upload", {
				method: "POST",
				body: { name: "note.txt", data },
			});
			assert.equal(res.status, 200);
			assert.equal(res.json.path, join(native(rootA), "note.txt"));
			assert.equal(readFileSync(join(rootA, "note.txt"), "utf8"), "hello upload");
		} finally {
			harness.clean();
		}

		const legacy = makeHarness({ registry: { list: () => [{ path: rootB }] } });
		try {
			const data = Buffer.from("legacy upload").toString("base64");
			const res = await request(legacy.route, "/m/api/files/upload", {
				method: "POST",
				body: { name: "legacy.txt", data },
			});
			assert.equal(res.status, 200);
			assert.equal(res.json.path, join(native(rootB), "legacy.txt"));
			assert.equal(readFileSync(join(rootB, "legacy.txt"), "utf8"), "legacy upload");
		} finally {
			legacy.clean();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// ── 文件/图片授权 roots ───────────────────────────────────────────────────────

test("GET /workspace-image 与 consent：DSH 0.4 派生 workspaces roots 授权；越界/未登记 cwd 仍 403", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "workspace-path-image-")));
	const workspaceDir = join(root, "ws");
	const outsideDir = join(root, "outside");
	mkdirSync(workspaceDir);
	mkdirSync(outsideDir);
	writeFileSync(join(workspaceDir, "pic.png"), PNG_1X1);
	writeFileSync(join(outsideDir, "out.png"), PNG_1X1);
	addCleanup(() => rmSync(root, { recursive: true, force: true }));
	const { registry } = registry04({
		entries: [{ id: "wA", title: "A", env: "env-a", sessionIds: ["s1", "s2"] }],
		mainDirectories: { "env-a": workspaceDir },
	});
	const harness = makeHarness({
		registry,
		sessions: new Map([
			["s1", sessionFor("s1", workspaceDir)],
			["s2", sessionFor("s2", outsideDir)],
		]),
	});
	try {
		const ok = await request(harness.route, `/m/api/workspace-image?sessionId=s1&path=${encodeURIComponent("pic.png")}`);
		assert.equal(ok.status, 200);
		assert.deepEqual(ok.raw, PNG_1X1);

		const unregistered = await request(harness.route, `/m/api/workspace-image?sessionId=s2&path=${encodeURIComponent("out.png")}`);
		assert.equal(unregistered.status, 403);
		assert.equal(unregistered.json.error, "workspace-not-authorized");

		const outsideRel = await request(harness.route, `/m/api/workspace-image?sessionId=s1&path=${encodeURIComponent("../outside/out.png")}`);
		assert.equal(outsideRel.status, 403);
		assert.equal(outsideRel.json.error, "consent-required");

		const consent = await request(harness.route, "/m/api/workspace-image/consent", {
			method: "POST",
			body: { sessionId: "s1", path: join(outsideDir, "out.png"), scope: "once" },
		});
		assert.equal(consent.status, 200);
		assert.equal(typeof consent.json.consentId, "string");
		const withConsent = await request(
			harness.route,
			`/m/api/workspace-image?sessionId=s1&path=${encodeURIComponent(join(outsideDir, "out.png"))}&consentId=${encodeURIComponent(consent.json.consentId)}`,
		);
		assert.equal(withConsent.status, 200);
		assert.deepEqual(withConsent.raw, PNG_1X1);

		const deniedConsent = await request(harness.route, "/m/api/workspace-image/consent", {
			method: "POST",
			body: { sessionId: "s2", path: join(outsideDir, "out.png"), scope: "once" },
		});
		assert.equal(deniedConsent.status, 403);
		assert.equal(deniedConsent.json.error, "workspace-not-authorized");
	} finally {
		harness.clean();
	}
});

// ── Git 授权 roots ───────────────────────────────────────────────────────────

function git(cwd, ...args) {
	const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	return result.stdout.trim();
}

function fakeSubprocess() {
	return {
		spawn({ argv, cwd, env, signal }) {
			const childEnv = { ...process.env };
			for (const [key, value] of Object.entries(env ?? {})) {
				if (value === undefined) delete childEnv[key];
				else childEnv[key] = String(value);
			}
			const child = spawn(argv[0], argv.slice(1), { cwd, env: childEnv });
			signal?.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (chunk) => { stdout += chunk; });
			child.stderr.on("data", (chunk) => { stderr += chunk; });
			return {
				done: new Promise((resolveDone) => child.on("close", (exitCode) => resolveDone({ exitCode }))),
				collected: {
					stdout: { readFrom: async () => ({ text: stdout, lossy: false }) },
					stderr: { readFrom: async () => ({ text: stderr, lossy: false }) },
				},
			};
		},
	};
}

function makeGitFixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "workspace-path-git-")));
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "Alice");
	git(root, "config", "user.email", "alice@example.test");
	writeFileSync(join(root, "tracked.txt"), "tracked\n");
	git(root, "add", "tracked.txt");
	git(root, "commit", "-qm", "initial");
	return root;
}

function gitRegistry(root, { broken = false } = {}) {
	return {
		list: () => [{ id: "w-git", title: "repo", defaultEnvironmentId: "env-git", sessionIds: ["session-1"] }],
		environments: {
			mainDirectory(id) {
				if (id !== "env-git" || broken) throw new Error("ENVIRONMENT_UNKNOWN");
				return root;
			},
		},
	};
}

test("Git service / bundled provider：DSH 0.4 派生 workspace roots 授权；派生失败 403", async () => {
	const root = makeGitFixture();
	addCleanup(() => rmSync(root, { recursive: true, force: true }));
	const session = { id: "session-1", header: { cwd: root } };
	const serviceContext = (registry) => ({
		subprocess: fakeSubprocess(),
		get(name) {
			if (name === "sessions") return { get: (id) => id === session.id ? session : undefined };
			if (name === "workspaceRegistry") return registry;
			return undefined;
		},
	});

	const service = createGitReadService(serviceContext(gitRegistry(root)));
	const repository = await service.repositoryForSession("session-1");
	assert.match(repository.repositoryId, /^repo_/);

	const deniedService = createGitReadService(serviceContext(gitRegistry(root, { broken: true })));
	await assert.rejects(
		() => deniedService.repositoryForSession("session-1"),
		(error) => error.code === "repository-not-authorized" && error.status === 403,
	);

	const provider = createBundledGitReadProvider({
		subprocess: fakeSubprocess(),
		get(name) {
			if (name === "workspaceRegistry") return gitRegistry(root);
			return undefined;
		},
	});
	const worktree = await provider.worktree(root);
	assert.match(worktree.signature, /^[0-9a-f]{64}$/);
	assert.deepEqual(worktree.entries, []);

	const deniedProvider = createBundledGitReadProvider({
		subprocess: fakeSubprocess(),
		get(name) {
			if (name === "workspaceRegistry") return gitRegistry(root, { broken: true });
			return undefined;
		},
	});
	await assert.rejects(
		() => deniedProvider.worktree(root),
		(error) => error.code === "workspace-not-allowed" && error.status === 403,
	);
});
