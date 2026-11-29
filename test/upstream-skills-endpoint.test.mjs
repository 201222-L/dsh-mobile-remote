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

function createHarness({ liveSession = undefined, agents, agentPresets, skills, sessionsGet, workingDirectory } = {}) {
	const routes = [];
	const provided = new Map([
		["sessions", { get: typeof sessionsGet === "function" ? sessionsGet : () => liveSession }],
		["sessionQuery", { readSession: async () => ({ events: [] }) }],
	]);
	if (agents !== undefined) provided.set("agents", agents);
	if (agentPresets !== undefined) provided.set("agentPresets", agentPresets);
	if (skills !== undefined) provided.set("skills", skills);
	if (workingDirectory !== undefined) provided.set("workingDirectory", workingDirectory);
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
		assert.deepEqual(Object.keys(body).sort(), ["ok", "skills", "unavailable"], "fork response shape has no diagnostic reason");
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
		assert.deepEqual(Object.keys(body).sort(), ["ok", "skills", "unavailable"], "fork response shape has no diagnostic reason");
		assert.equal(JSON.stringify(body).includes("/private/path"), false, "error text must not reach the client");
		const logged = harness.logger.warnings.join("\n");
		assert.ok(logged.includes("skills list unavailable"), "the failure must remain observable in logs");
		assert.equal(logged.includes("/private/path"), false, "the log line must not carry the raw error text either");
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

// ── dynamic cwd ────────────────────────────────────────────────────────────

test("GET /api/skills: the immutable session header cwd is reused on every call", async () => {
  const seen = [];
  const headers = [{ cwd: "/workspace/original" }, { cwd: "/workspace/original" }];
  const harness = createHarness({
    agents: {
      get: (id) => ({ session: { header: headers[id === "session-2" ? 1 : 0] }, sessionId: id }),
    },
    skills: { async list(options) { seen.push(options.cwd); return []; } },
  });
  try {
    await callSkills(harness.route);
    await callSkills(harness.route, { sessionId: "session-2" });
    assert.deepEqual(seen, ["/workspace/original", "/workspace/original"], "the original header cwd must not be swapped for a mutable projection");
  } finally {
    harness.clean();
  }
});

test("GET /api/skills: a live session with no recorded cwd keeps the fork process.cwd fallback", async () => {
  const seen = [];
  const harness = createHarness({
    agents: { get: () => ({ session: { header: {} } }) },
    skills: { async list(options) { seen.push(options.cwd); return []; } },
  });
  try {
    const { status, body } = await callSkills(harness.route);
    assert.equal(status, 200);
    assert.deepEqual(body.skills, []);
    assert.deepEqual(seen, [process.cwd()], "documented compatibility fallback, not a proof of the session project");
  } finally {
    harness.clean();
  }
});

test("GET /api/skills: session cwd comes from the sessions snapshot when the agent has none", async () => {
  const seen = [];
  const harness = createHarness({
    agents: { get: () => ({ session: { header: {} } }) },
    sessionsGet: () => ({ header: { cwd: "/workspace/from-snapshot" } }),
    skills: { async list(options) { seen.push(options.cwd); return []; } },
  });
  try {
    await callSkills(harness.route);
    assert.deepEqual(seen, ["/workspace/from-snapshot"]);
  } finally {
    harness.clean();
  }
});

// ── scope routing / fallback ───────────────────────────────────────────────

test("GET /api/skills: a scoped registry receives the exact target agent with no self-comparison", async () => {
  const seen = [];
  const scopeCalls = [];
  const agentA = { id: "session-a", session: { header: { cwd: "/workspace/A" } }, sessionId: "session-a" };
  const agentB = { id: "session-b", session: { header: { cwd: "/workspace/B" } }, sessionId: "session-b" };
  const harness = createHarness({
    agents: { get: (id) => (id === "session-a" ? agentA : id === "session-b" ? agentB : undefined) },
    agentPresets: {
      serviceFor(agent, key) {
        scopeCalls.push([agent, key]);
        return { id: `registry-${agent.id}`, async list(options) { seen.push({ agent, options }); return []; } };
      },
    },
    skills: { async list() { throw new Error("global must not be used"); } },
  });
  try {
    await callSkills(harness.route, { sessionId: "session-a" });
    await callSkills(harness.route, { sessionId: "session-b" });
    assert.deepEqual(scopeCalls.map(([agent, key]) => [agent.id, key]), [
      ["session-a", "skills"],
      ["session-b", "skills"],
    ], "scope resolution must bind the requested agent and the skills service");
    assert.deepEqual(seen.map(({ agent, options }) => [agent.id, options.cwd]), [
      ["session-a", "/workspace/A"],
      ["session-b", "/workspace/B"],
    ]);
    assert.equal(seen[0].agent, agentA);
    assert.equal(seen[1].agent, agentB);
    assert.notEqual(seen[0].agent, seen[1].agent, "two sessions must not share a scope object");
    assert.equal(seen[0].options.scope, agentA);
    assert.equal(seen[1].options.scope, agentB);
  } finally {
    harness.clean();
  }
});

test("GET /api/skills: a throwing scope resolver keeps the fork global fallback without leaking text", async () => {
  const harness = createHarness({
    agents: { get: () => agentFor() },
    agentPresets: { serviceFor() { throw new Error("scope exploded /private/path"); } },
    skills: { async list() { return [{ name: "global", description: "", invocation: { userInvocable: true } }]; } },
  });
  try {
    const { status, body } = await callSkills(harness.route);
    assert.equal(status, 200);
    assert.deepEqual(body.skills.map((skill) => skill.name), ["global"], "documented fork compatibility fallback");
    assert.equal(body.unavailable, undefined);
    assert.equal(JSON.stringify(body).includes("/private/path"), false, "the scope error text must not leak");
    assert.equal(harness.logger.warnings.join("\n").includes("/private/path"), false, "logs must stay redacted");
  } finally {
    harness.clean();
  }
});

// ── privacy / response shape ───────────────────────────────────────────────

test("GET /api/skills: the full response carries only the four allowed skill fields", async () => {
  const harness = createHarness({
    agents: { get: () => agentFor() },
    skills: {
      async list() {
        return [{
          name: "leaky", description: "d", whenToUse: "w",
          invocation: { userInvocable: true, modelInvocable: true },
          path: "/abs/skill/path", body: "secret body", resources: ["/abs/res"],
          source: "project", metadata: { owner: "someone" },
        }];
      },
    },
  });
  try {
    const { body } = await callSkills(harness.route);
    // Top level is exactly the accepted fork's ok + skills: no new diagnostic fields.
    assert.deepEqual(Object.keys(body).sort(), ["ok", "skills"]);
    assert.deepEqual(Object.keys(body.skills[0]).sort(), ["description", "modelInvocable", "name", "whenToUse"]);
    const raw = JSON.stringify(body);
    for (const forbidden of ["/abs/skill/path", "secret body", "/abs/res", "someone"]) {
      assert.equal(raw.includes(forbidden), false, `response must not contain ${forbidden}`);
    }
  } finally {
    harness.clean();
  }
});

test("GET /api/skills: requires the mobile token like every other endpoint", async () => {
  const harness = createHarness({ agents: { get: () => agentFor() }, skills: { async list() { return []; } } });
  try {
    const req = new FakeRequest("/m/api/skills?sessionId=session-1", "GET");
    req.headers = { host: "127.0.0.1", "content-type": "application/json" }; // no token
    const res = new FakeResponse();
    const finished = new Promise((resolve) => res.once("finish", resolve));
    harness.route(req, res);
    await finished;
    assert.equal(res.statusCode, 401, "an unauthenticated caller must not receive the catalog");
  } finally {
    harness.clean();
  }
});

test("GET /api/skills: HEAD is allowed alongside GET (registered read-only)", async () => {
  const harness = createHarness({ agents: { get: () => agentFor() }, skills: { async list() { return []; } } });
  try {
    const { status } = await callSkills(harness.route, { method: "HEAD" });
    assert.equal(status, 200);
  } finally {
    harness.clean();
  }
});

// ── old-host / dormant paths ───────────────────────────────────────────────

test("GET /api/skills: an old host without agentPresets still serves the process-wide catalog", async () => {
  const harness = createHarness({
    agents: { get: () => agentFor() },
    skills: { async list() { return [{ name: "legacy-ok", description: "", invocation: { userInvocable: true } }]; } },
  });
  try {
    const { status, body } = await callSkills(harness.route);
    assert.equal(status, 200);
    assert.deepEqual(body.skills.map((skill) => skill.name), ["legacy-ok"], "no agentPresets service is not an error");
  } finally {
    harness.clean();
  }
});

test("GET /api/skills: a live agent resolved through no dormant path is read directly", async () => {
  const seen = [];
  const harness = createHarness({
    agents: { get: (id) => (id === "session-1" ? agentFor(id) : undefined) },
    skills: { async list(options) { seen.push(options.scope?.sessionId ?? null); return []; } },
  });
  try {
    await callSkills(harness.route);
    assert.deepEqual(seen, ["session-1"], "the live agent must be passed as the listing scope");
  } finally {
    harness.clean();
  }
});

// ── immutable header A / effective B / old-host compatibility ─────────────
//
// Product decision: keep the accepted fork behaviour and use the *original*
// same-session header cwd. A workingDirectory projection may report a different
// effective directory after `cd`; the catalog deliberately stays on A. This is
// a compatibility choice, not a claim that A is the safest directory.

test("GET /api/skills: an effective working directory B never replaces immutable header A", async () => {
  const seen = [];
  const harness = createHarness({
    agents: { get: () => ({ session: { header: { cwd: "/workspace/A" } } }) },
    workingDirectory: { async ensure() { return "/workspace/B"; } },
    skills: { async list(options) { seen.push(options.cwd); return []; } },
  });
  try {
    const { status, body } = await callSkills(harness.route);
    assert.equal(status, 200);
    assert.deepEqual(seen, ["/workspace/A"], "the catalog must keep the original header semantics");
    assert.equal(body.cwdSource, undefined, "no new diagnostic field may be added to the response");
  } finally {
    harness.clean();
  }
});

test("GET /api/skills: an old host without workingDirectory still serves from the header", async () => {
  const seen = [];
  const harness = createHarness({
    agents: { get: () => ({ session: { header: { cwd: "/workspace/legacy" } } }) },
    // no workingDirectory registered at all
    skills: { async list(options) { seen.push(options.cwd); return [{ name: "s", description: "", invocation: { userInvocable: true } }]; } },
  });
  try {
    const { status, body } = await callSkills(harness.route);
    assert.equal(status, 200, "a host without the service must not break the menu");
    assert.deepEqual(seen, ["/workspace/legacy"]);
    assert.deepEqual(body.skills.map((skill) => skill.name), ["s"]);
    assert.deepEqual(Object.keys(body).sort(), ["ok", "skills"]);
  } finally {
    harness.clean();
  }
});

test("GET /api/skills: a workingDirectory lacking ensure() is treated as an old host", async () => {
  const seen = [];
  const harness = createHarness({
    agents: { get: () => ({ session: { header: { cwd: "/workspace/partial" } } }) },
    workingDirectory: {}, // present but not usable
    skills: { async list(options) { seen.push(options.cwd); return []; } },
  });
  try {
    const { body } = await callSkills(harness.route);
    assert.deepEqual(seen, ["/workspace/partial"]);
    assert.deepEqual(Object.keys(body).sort(), ["ok", "skills"]);
  } finally {
    harness.clean();
  }
});

test("GET /api/skills: a dormant session resumes and keeps its restored header cwd", async () => {
  const seen = [];
  const resumeCalls = [];
  const harness = createHarness({
    agents: {
      get: () => undefined,
      resume: async (options) => {
        resumeCalls.push(options);
        return { agent: { id: "dormant-1", session: { header: { cwd: "/workspace/dormant" } }, sessionId: "dormant-1" } };
      },
    },
    skills: { async list(options) { seen.push(options); return [{ name: "dormant-skill", description: "", invocation: { userInvocable: true } }]; } },
  });
  try {
    const { status, body } = await callSkills(harness.route, { sessionId: "dormant-1" });
    assert.equal(status, 200);
    assert.equal(resumeCalls.length, 1, "the accepted fork wakes dormant sessions for the skills menu");
    assert.equal(resumeCalls[0].resumeSessionId, "dormant-1");
    assert.equal(seen[0].cwd, "/workspace/dormant");
    assert.equal(seen[0].scope.id, "dormant-1");
    assert.deepEqual(body.skills.map((skill) => skill.name), ["dormant-skill"]);
  } finally {
    harness.clean();
  }
});
