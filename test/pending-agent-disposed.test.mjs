/**
 * 会话销毁：`agent/disposed` 必须结算该会话的待答条目。
 *
 * ## 背景
 *
 * `agent/disposed` 原先只按 session 删除 `pendingFrames`，不遍历 `pendingApprovals` /
 * `pendingQuestions`。 去掉离线超时后，条目会一直留到容量逐出或插件卸载；
 * 而回放帧已删 → 手机侧无卡可答、本地 waterfall promise 悬挂到容量/卸载才被结算。
 *
 * ## 本文件锁定的契约
 *
 *   - 会话销毁 → 该 session 的两张 Map 条目全部收尾、回放帧清空；
 *   - 本地接管条目（`localTakeover:true`）→ 审批 `rejected`、提问
 *     `UserQuestionError`（message 指向 agent 销毁），不得悬挂；
 *   - `$events` 条目 → 只清插件镜像/回放/广播**撤卡**（`outcome:"cancelled"`），
 *     **零** `$events/result`（结算权归网关，不得替桌面提前终结）；
 *   - 只处理被销毁的 session：其他会话的待答条目与回放帧不受影响。
 *
 * 局部夹具与 `test/pending-offline-no-timeout.test.mjs` 同形（该文件锁定离线语义的
 * 容量/dispose 契约，本文件只加 `emit("agent/disposed")` 通道）。
 */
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
	approvalMode: "both",
	offlineHoldMs: 300_000,
	offlineAlsoDesktop: true,
};

class FakeRequest extends EventEmitter {
	constructor(url, method = "GET", headers = {}) {
		super();
		this.url = url;
		this.method = method;
		this.headers = { host: "127.0.0.1", "x-mobile-token": CONFIG.authToken, "content-type": "application/json", ...headers };
		this.socket = { remoteAddress: "127.0.0.1" };
		this.complete = true;
	}
}

class FakeResponse extends EventEmitter {
	constructor() {
		super();
		this.headersSent = false;
		this.chunks = [];
		this.socket = { destroyed: false, setKeepAlive() {}, setNoDelay() {} };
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
		this.socket.destroyed = true;
		this.emit("close");
	}
}

function createHarness({ config = {}, eventsReady = false } = {}) {
	const routes = [];
	const provided = new Map();
	const handlers = new Map();
	const logs = { info: [], warn: [], debug: [] };
	const rpcCalls = [];
	const framesQueue = [];
	const effectCleanups = [];
	let waiter = null;
	let dispose;

	const pushFrame = (frame) => {
		if (waiter !== null) {
			const resolve = waiter;
			waiter = null;
			resolve({ value: frame, done: false });
			return;
		}
		framesQueue.push(frame);
	};

	const ctx = {
		webServer: { host: "127.0.0.1", port: 43182, register(spec) { routes.push(spec); return () => {}; } },
		logger: {
			info: (m) => logs.info.push(String(m)),
			warn: (m) => logs.warn.push(String(m)),
			debug: (m) => logs.debug.push(String(m)),
		},
		get(name) { return provided.get(name); },
		provide(name, value) { provided.set(name, value); },
		on(event, handler) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(handler);
			return () => {};
		},
		effect(callback) {
			const cleanup = callback?.();
			if (typeof cleanup === "function") effectCleanups.push(cleanup);
			return () => {};
		},
		inject() {},
		waterfall: async () => "unavailable",
	};

	provided.set("typertGateway", {
		async invokeRpc(endpoint, payload, signal, peer) {
			rpcCalls.push({ endpoint, args: payload?.args, hasPeer: Boolean(peer?.principal), signal: Boolean(signal) });
			return { ok: true, value: {} };
		},
		async dispatchRpc(endpoint, payload) {
			rpcCalls.push({ endpoint, args: payload?.args, dispatched: true });
			return { ok: true, value: undefined };
		},
		async openWireStream(endpoint, payload, uplink, peer, signal) {
			if (!eventsReady) throw new Error("$events 不可用（本夹具模拟降级路径）");
			return (async function* stream() {
				yield { type: "ready", clientId: "evt-client-1" };
				for (;;) {
					if (framesQueue.length > 0) { yield framesQueue.shift(); continue; }
					const next = await new Promise((resolve) => {
						waiter = resolve;
						signal?.addEventListener?.("abort", () => resolve({ value: undefined, done: true }), { once: true });
					});
					if (next.done) return;
					yield next.value;
				}
			})();
		},
	});
	provided.set("connection", {
		createPeer() {
			return {
				signal: new AbortController().signal,
				principal: { kind: "owner" },
				interactions: "answer",
				dispose() {},
			};
		},
	});

	dispose = apply(ctx, { ...CONFIG, ...config });
	return {
		route: (path) => routes.find((r) => r.path === path)?.handler,
		approval: () => handlers.get("approval/request")?.[0],
		question: () => handlers.get("user-questions/request")?.[0],
		/** 模拟宿主生命周期事件（agent/disposed 等）。 */
		emit(event, payload) {
			for (const handler of handlers.get(event) ?? []) handler(payload);
		},
		pushFrame,
		logs,
		rpcCalls,
		clean() {
			for (const fn of effectCleanups.splice(0)) {
				try { fn(); } catch { /* 清理失败不掩盖测试断言 */ }
			}
			dispose?.();
		},
	};
}

async function call(route, { url, method = "GET", body } = {}) {
	const req = new FakeRequest(url, method);
	const res = new FakeResponse();
	const finished = new Promise((resolve) => res.once("finish", resolve));
	route(req, res);
	if (body !== undefined) {
		queueMicrotask(() => {
			req.emit("data", Buffer.from(JSON.stringify(body), "utf8"));
			req.emit("end");
		});
	}
	await finished;
	return { status: res.statusCode, body: JSON.parse(res.chunks.join("") || "{}") };
}

const diagnostics = async (harness) =>
	(await call(harness.route("/m/api"), { url: "/m/api/diagnostics" })).body;

/** 打开一条手机 SSE 连接，捕获广播帧。 */
function openPhone(harness) {
	const res = new FakeResponse();
	harness.route("/m/api")(new FakeRequest("/m/api/events"), res);
	return res;
}

/** 让 mock 定时器/微任务推进后给 IO 一个机会（`setImmediate` 未被 mock）。 */
const flush = () => new Promise((resolve) => setImmediate(resolve));

const questionRequest = (sessionId = "session-A") => ({
	agent: { session: { id: sessionId } },
	questions: [{ id: "q1", question: "选哪个？", options: [{ label: "A" }, { label: "B" }] }],
});

const approvalRequest = (sessionId = "session-A") => ({
	agent: { session: { id: sessionId } },
	toolName: "write",
	callId: "call-1",
	reason: "needs approval",
});

const waitForEventsReady = async (harness) => {
	for (let i = 0; i < 100; i += 1) {
		const diag = await diagnostics(harness);
		if (diag.checks?.remoteEvents === true) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error("$events 未就绪");
};

// ───────── 本地接管条目：销毁后结算，不悬挂 ─────────

test("agent/disposed：本地接管审批/提问被结算，条目与回放帧清空", async () => {
	const harness = createHarness({ config: { approvalMode: "mobile", offlineAlsoDesktop: false } });
	try {
		const approvalHeld = harness.approval()(approvalRequest(), async () => new Promise(() => {}));
		const questionHeld = harness.question()(questionRequest(), async () => new Promise(() => {}));
		questionHeld.catch(() => void 0);
		const questionSettled = questionHeld.then(() => null, (err) => err);
		await flush();

		let diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingApprovals, 1, "前提：本地审批条目已建立");
		assert.equal(diag.checks.pendingQuestions, 1, "前提：本地提问条目已建立");
		assert.equal(diag.checks.pendingFrames, 2, "前提：两条回放帧已写入");

		harness.emit("agent/disposed", { agent: { session: { id: "session-A" } } });

		assert.equal(await approvalHeld, "rejected", "销毁后本地审批必须 rejected，不能永久悬挂");
		const err = await questionSettled;
		assert.equal(err?.name, "UserQuestionError", "销毁后本地提问必须 reject UserQuestionError");
		assert.match(String(err?.message), /agent was disposed/, "拒绝原因必须指向 agent 销毁");

		diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingApprovals, 0, "销毁后审批 Map 必须为空");
		assert.equal(diag.checks.pendingQuestions, 0, "销毁后提问 Map 必须为空");
		assert.equal(diag.checks.pendingFrames, 0, "销毁后回放帧必须清空");
	} finally {
		harness.clean();
	}
});

// ───────── $events 条目：只撤卡，不替网关结算 ─────────

test("agent/disposed：$events 条目只撤卡，零 $events/result", async () => {
	const harness = createHarness({ eventsReady: true });
	try {
		await waitForEventsReady(harness);
		const phone = openPhone(harness);
		await flush();

		harness.pushFrame({
			type: "waterfall",
			event: "approval/request",
			eventId: "evt-209-a",
			agentId: "session:session-E",
			request: { toolName: "write", callId: "call-209-a", reason: "events" },
		});
		harness.pushFrame({
			type: "waterfall",
			event: "user-questions/request",
			eventId: "evt-209-q",
			agentId: "session:session-E",
			request: { questions: [{ id: "q1", question: "选哪个？", options: [{ label: "A" }] }] },
		});
		await flush();
		await flush();

		let diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingApprovals, 1, "前提：$events 审批条目已建立");
		assert.equal(diag.checks.pendingQuestions, 1, "前提：$events 提问条目已建立");
		assert.equal(diag.checks.pendingFrames, 2, "前提：两条回放帧已写入");

		harness.emit("agent/disposed", { agent: { id: "session:session-E" } });
		await flush();

		const settled = harness.rpcCalls.filter((entry) => entry.endpoint === "$events/result");
		assert.equal(settled.length, 0, "销毁不得替网关结算/拒绝 $events 条目");

		const text = phone.chunks.join("");
		const resolvedApprovals = [...text.matchAll(/"type":"approval\/resolved"[^}]*?"outcome":"([^"]+)"/g)].map((m) => m[1]);
		assert.deepEqual(resolvedApprovals, ["cancelled"], "外部审批只允许撤卡（cancelled），不得 rejected");
		assert.equal((text.match(/"type":"question\/resolved"/g) ?? []).length, 1, "外部问询同样只撤卡");

		diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingApprovals, 0, "本插件镜像在销毁后清空（网关仍持结算权）");
		assert.equal(diag.checks.pendingQuestions, 0);
		assert.equal(diag.checks.pendingFrames, 0, "撤卡后回放帧必须成对清理");
		phone.destroy();
	} finally {
		harness.clean();
	}
});

// ───────── 只处理被销毁的会话 ─────────

test("agent/disposed：其他会话的待答条目与回放帧不受影响", async () => {
	const harness = createHarness({ config: { approvalMode: "mobile", offlineAlsoDesktop: false } });
	try {
		const heldA = harness.approval()(approvalRequest("session-A"), async () => new Promise(() => {}));
		const heldB = harness.approval()(approvalRequest("session-B"), async () => new Promise(() => {}));
		const questionB = harness.question()(questionRequest("session-B"), async () => new Promise(() => {}));
		questionB.catch(() => void 0);
		await flush();

		let diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingApprovals, 2, "前提：两个会话各有一条审批");
		assert.equal(diag.checks.pendingQuestions, 1);
		assert.equal(diag.checks.pendingFrames, 3);

		harness.emit("agent/disposed", { agent: { session: { id: "session-A" } } });
		await flush();

		assert.equal(await heldA, "rejected", "被销毁会话的审批必须结算");

		diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingApprovals, 1, "session-B 的审批必须保留");
		assert.equal(diag.checks.pendingQuestions, 1, "session-B 的提问必须保留");
		assert.equal(diag.checks.pendingFrames, 2, "session-B 的回放帧必须保留");

		// session-B 仍可正常结算（没有被销毁路径误伤）
		const settledFlags = { b: false };
		heldB.then(() => { settledFlags.b = true; }, () => { settledFlags.b = true; });
		await flush();
		assert.equal(settledFlags.b, false, "session-B 的审批仍应待答，不得被误结算");
	} finally {
		harness.clean();
	}
});
