// GET /api/skills — read-only skill catalog for the App's slash menu (#90 upstream).
//
// The App already calls this endpoint (api.dart `skills()` + chat_screen), so a
// missing route shows up there as a 404 and an empty skill group. These tests pin
// the contract the App relies on, including the graceful-degradation paths that
// must never turn a missing catalog into a 5xx.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { apply } from "../lib/index.js";

const CONFIG = {
	path: "/m",
	authToken: "1234567890123456",
	cookieName: "dsh_mobile_token",
	trustedHosts: [],
	sessionTtlMs: 60_000,
	rechargeUrl: "https://example.test/top-up",
	maxConnections: 4,
	pushUrls: [],
	pushCooldownMs: 1,
	doneGraceMs: 1,
	pushContent: "minimal",
	rateLimit: {},
	lanBridge: { enabled: false, port: 3080, host: "127.0.0.1" },
	approvalMode: "mobile",
};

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
		this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
		return true;
	}
	end(chunk = "") {
		if (chunk !== "") this.chunks.push(String(chunk));
		this.emit("finish");
	}
	destroy() {
		this.destroyed = true;
		this.emit("close");
	}
}

class FakeRequest extends EventEmitter {
	constructor(url, method = "GET") {
		super();
		this.url = url;
		this.method = method;
		this.headers = { host: "127.0.0.1", "x-mobile-token": CONFIG.authToken, "content-type": "application/json" };
		this.socket = { remoteAddress: "127.0.0.1" };
	}
	on(event, handler) {
		if (event === "data") setImmediate(() => handler(Buffer.from("")));
		if (event === "end") setImmediate(() => handler());
		return this;
	}
	pause() {}
}

function createHarness({ liveSession = undefined, agents, agentPresets, skills, skillsThrow = false } = {}) {
	const routes = [];
	const provided = new Map([
		["sessions", { get: () => liveSession }],
		["sessionQuery", { readSession: async () => ({ events: [] }) }],
	]);
	if (agents !== undefined) provided.set("agents", agents);
	if (agentPresets !== undefined) provided.set("agentPresets", agentPresets);
	if (skills !== undefined) provided.set("skills", skills);
	const logger = { warnings: [], warn(message) { this.warnings.push(String(message)); }, info() {} };
	const ctx = {
		webServer: { host: "127.0.0.1", port: 43121, register(spec) { routes.push(spec); return () => {}; } },
		logger,
		get(name) { return provided.get(name); },
		provide(name, value) { provided.set(name, value); },
		on() { return () => {}; },
		effect(callback) {
			const disposer = callback?.();
			return typeof disposer === "function" ? disposer : () => {};
		},
		inject() {},
	};
	const dispose = apply(ctx, CONFIG);
	return {
		route: routes.find((route) => route.path === "/m/api").handler,
		logger,
		clean() { dispose?.(); },
		_setSkillsThrow: skillsThrow,
	};
}

async function callSkills(route, { sessionId = "session-1", method = "GET" } = {}) {
	const query = sessionId === null ? "" : `?sessionId=${encodeURIComponent(sessionId)}`;
	const req = new FakeRequest(`/m/api/skills${query}`, method);
	const res = new FakeResponse();
	const finished = new Promise((resolve) => res.once("finish", resolve));
	route(req, res);
	await finished;
	const raw = res.chunks.join("");
	let body;
	try { body = JSON.parse(raw); } catch { body = raw; }
	return { status: res.statusCode, body };
}

const agentFor = (sessionId = "session-1") => ({ session: { header: { cwd: "/workspace/project" } }, sessionId });

test("GET /api/skills: returns only user-invocable skills, with the App-facing fields", async () => {
	const harness = createHarness({
		agents: { get: (id) => (id === "session-1" ? agentFor(id) : undefined) },
		skills: {
			async list() {
				return [
					{ name: "grill-me", description: "ask questions", whenToUse: "before planning", invocation: { userInvocable: true, modelInvocable: true }, path: "/secret/path" },
					{ name: "hidden-only", description: "model only", invocation: { userInvocable: false, modelInvocable: true } },
					{ name: "no-invocation", description: "legacy shape" },
					{ name: "review", description: "review code", invocation: { userInvocable: true, modelInvocable: false } },
				];
			},
		},
	});
	try {
		const { status, body } = await callSkills(harness.route);
		assert.equal(status, 200);
		assert.equal(body.ok, true);
		assert.equal(body.unavailable, undefined);
		assert.deepEqual(body.skills.map((skill) => skill.name), ["grill-me", "review"], "non-user-invocable skills must be filtered out");

		const first = body.skills.find((skill) => skill.name === "grill-me");
		assert.equal(first.description, "ask questions");
		assert.equal(first.whenToUse, "before planning");
		assert.equal(first.modelInvocable, true);
		assert.equal(first.path, undefined, "the skill's filesystem path must never be exposed");
		assert.equal(JSON.stringify(body).includes("/secret/path"), false, "no path leaks into the response");

		const second = body.skills.find((skill) => skill.name === "review");
		assert.equal(second.modelInvocable, false);
		assert.equal(second.whenToUse, undefined, "absent whenToUse stays absent");
	} finally {
		harness.clean();
	}
});

test("GET /api/skills: uses the session cwd when listing", async () => {
	const seen = [];
	const harness = createHarness({
		agents: { get: () => agentFor() },
		skills: { async list(options) { seen.push(options); return []; } },
	});
	try {
		await callSkills(harness.route);
		assert.equal(seen.length, 1);
		assert.equal(seen[0].cwd, "/workspace/project", "the catalog must be listed against the session directory");
	} finally {
		harness.clean();
	}
});

test("GET /api/skills: a missing skills service degrades to 200 + unavailable", async () => {
	const harness = createHarness({ agents: { get: () => agentFor() } });
	try {
		const { status, body } = await callSkills(harness.route);
		assert.equal(status, 200, "a missing catalog must not be a 5xx");
		assert.deepEqual(body.skills, []);
		assert.equal(body.unavailable, true);
	} finally {
		harness.clean();
	}
});

test("GET /api/skills: a throwing service degrades and logs, without leaking the error text", async () => {
	const harness = createHarness({
		agents: { get: () => agentFor() },
		skills: { async list() { throw new Error("boom /private/path"); } },
	});
	try {
		const { status, body } = await callSkills(harness.route);
		assert.equal(status, 200);
		assert.deepEqual(body.skills, []);
		assert.equal(body.unavailable, true);
		assert.equal(JSON.stringify(body).includes("/private/path"), false, "error text must not reach the client");
		assert.ok(harness.logger.warnings.some((line) => line.includes("skills list unavailable")), "the failure must be observable in logs");
	} finally {
		harness.clean();
	}
});

test("GET /api/skills: the agent-preset skill scope wins over the process-wide service", async () => {
	const harness = createHarness({
		agents: { get: () => agentFor() },
		agentPresets: {
			serviceFor(agent, key) {
				if (key !== "skills") return undefined;
				return { async list() { return [{ name: "scoped-skill", description: "", invocation: { userInvocable: true } }]; } };
			},
		},
		skills: { async list() { return [{ name: "global-skill", description: "", invocation: { userInvocable: true } }]; } },
	});
	try {
		const { body } = await callSkills(harness.route);
		assert.deepEqual(body.skills.map((skill) => skill.name), ["scoped-skill"], "the preset-scoped catalog takes precedence");
	} finally {
		harness.clean();
	}
});

test("GET /api/skills: missing sessionId is 400, and non-GET is 405", async () => {
	const harness = createHarness({ agents: { get: () => agentFor() } });
	try {
		const missing = await callSkills(harness.route, { sessionId: null });
		assert.equal(missing.status, 400);
		assert.equal(missing.body.error, "bad-request");

		const post = await callSkills(harness.route, { method: "POST" });
		assert.equal(post.status, 405);
		assert.equal(post.body.error, "method-not-allowed");
	} finally {
		harness.clean();
	}
});

test("GET /api/skills: an unknown session is 404, consistent with /commands", async () => {
	const harness = createHarness({ agents: { get: () => undefined } });
	try {
		const { status, body } = await callSkills(harness.route, { sessionId: "does-not-exist" });
		assert.equal(status, 404);
		assert.equal(body.error, "session-not-found");
	} finally {
		harness.clean();
	}
});
