/**
 * 离线审批接管 / 双端竞速 / 网关代际判定 的回归测试。
 *
 * 对应三个修复：
 *  1. 手机离线时不再把审批 `next()` 给一个不在场的桌面 —— 改为本地接管 + 超时 fail-close；
 *  2. 手机离线时**同时**放行桌面（`next()` 与 hold 竞速，先答者生效），回答"在家怎么办"；
 *  3. typertGateway 在 0.2.x 是位置参数 `(endpoint, payload, signal, peer)`，按 arity 判代际。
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
		// 上游 3.3.0+：「手机在线」判据读 `socket.destroyed`（半开连接不算在线）。
		// 真实 http.ServerResponse 的 socket 由 node 创建，这里显式建模。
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

/** 假宿主 ctx：捕获 `on()` 注册的处理器，模拟 0.2.x 的四参 gateway。 */
function createHarness(overrides = {}) {
	const routes = [];
	const provided = new Map();
	const handlers = new Map();
	const logs = { info: [], warn: [] };
	const rpcCalls = [];
	let dispose;

	const ctx = {
		webServer: { host: "127.0.0.1", port: 43120, register(spec) { routes.push(spec); return () => {}; } },
		logger: { info: (m) => logs.info.push(String(m)), warn: (m) => logs.warn.push(String(m)) },
		get(name) { return provided.get(name); },
		provide(name, value) { provided.set(name, value); },
		on(event, handler) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(handler);
			return () => {};
		},
		effect(callback) { callback?.(); return () => {}; },
		inject() {},
		waterfall: async () => "unavailable",
	};

	// 0.2.x 形态：四个形参，必须与 `gateway.invokeRpc.length >= 3` 的判据一致
	provided.set("typertGateway", {
		async invokeRpc(endpoint, payload, signal, peer) {
			rpcCalls.push({ endpoint, args: payload?.args, hasPeer: Boolean(peer?.principal), signal: Boolean(signal) });
			return { ok: true, value: {} };
		},
		async dispatchRpc() { return { ok: true, value: undefined }; },
		async openWireStream() {
			throw new Error("$events 在 0.2.x 上不可用（本夹具模拟降级路径）");
		},
	});

	if (overrides.services) for (const [k, v] of Object.entries(overrides.services)) provided.set(k, v);
	// 0.2.1 的进程内 Peer 来源：插件的网关调用必须携带它造的活 Peer。
	// （0.2.0 没有 createPeer 时插件应传 undefined，由网关 operatorPeer 兜底。）
	if (!overrides.services || !("connection" in overrides.services)) {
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
	}
	dispose = apply(ctx, { ...CONFIG, ...(overrides.config ?? {}) });

	return {
		route: (path) => routes.find((r) => r.path === path)?.handler,
		approval: () => handlers.get("approval/request")?.[0],
		logs,
		rpcCalls,
		clean() { dispose?.(); },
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

const diagnostics = async (harness) => (await call(harness.route("/m/api"), { url: "/m/api/diagnostics" })).body;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const approvalRequest = (sessionId = "session-A") => ({
	agent: { session: { id: sessionId } },
	toolName: "write",
	callId: "call-1",
	reason: "needs approval",
});

/**
 * 从 SSE 回放帧里取当前待答审批的 approvalId/rpcId（R16：身份每次请求唯一）。
 * 打开连接读取 pendingFrames 回放后立即关闭，不改变"手机离线"的判定。
 */
async function pendingApprovalIds(harness) {
	const res = new FakeResponse();
	harness.route("/m/api")(new FakeRequest("/m/api/events"), res);
	await sleep(10);
	const text = res.chunks.join("");
	res.destroy();
	return [...text.matchAll(/"type":"approval\/requested"[^}]*?"approvalId":"([^"]+)"/g)].map((m) => m[1]);
}

/** 手机端应答（与 App 相同的那条 HTTP 通路）。 */
const respond = (harness, sessionId, rpcId, outcome) =>
	call(harness.route("/m/api"), {
		url: "/m/api/respond",
		method: "POST",
		body: { sessionId, kind: "approval", rpcId, outcome },
	});

// ───────── 1. 离线：接管而非放行 ─────────

test("离线审批：没有手机连接时也建条目（旧行为是立刻 next() 交桌面）", async () => {
	const harness = createHarness();
	try {
		const handler = harness.approval();
		assert.equal(typeof handler, "function", "approval/request 必须注册处理器");

		let nextCalled = 0;
		const pending = handler(approvalRequest(), async () => { nextCalled += 1; return new Promise(() => {}); });

		// 离线 + offlineAlsoDesktop 默认 true：桌面也会拿到卡，但手机侧必须同时记账
		await sleep(20);
		const diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingApprovals, 1, "离线时也必须建立待答条目");
		assert.equal(diag.checks.pendingFrames, 1, "离线时必须写回放帧，供重连补发");
		assert.equal(nextCalled, 1, "桌面兜底仍应被放行（双端呈现）");

		// 手机应答后：拿到的就是手机的值，条目清空。
		const [approvalId] = await pendingApprovalIds(harness);
		assert.ok(approvalId, "回放帧必须带 approvalId");
		const answered = await respond(harness, "session-A", approvalId, "allowed-once");
		assert.equal(answered.status, 200, "手机应答应被接受");
		assert.equal(await pending, "allowed-once");
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 0);
	} finally {
		harness.clean();
	}
});

// ───────── 2. 离线 + 关掉桌面兜底：独占 ─────────

test("离线审批：mobile 模式下 with offlineAlsoDesktop=false 时独占，不惊动桌面", async () => {
	const harness = createHarness({ config: { approvalMode: "mobile", offlineAlsoDesktop: false } });
	try {
		let nextCalled = 0;
		const pending = harness.approval()(approvalRequest(), async () => { nextCalled += 1; return "rejected"; });

		await sleep(20);
		assert.equal(nextCalled, 0, "独占模式下不得调用 next()（否则桌面会弹卡）");
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 1);

		const [approvalId] = await pendingApprovalIds(harness);
		const answered = await respond(harness, "session-A", approvalId, "rejected");
		assert.equal(answered.status, 200, `手机应答应被接受：${JSON.stringify(answered.body)}`);
		assert.equal(await pending, "rejected");
	} finally {
		harness.clean();
	}
});

// ───────── 3. 双端竞速：桌面先答 → 手机侧收卡 ─────────

test("双端竞速：桌面先答时手机侧条目被收掉，不残留可点的幽灵卡", async () => {
	const harness = createHarness();
	try {
		let nextCalled = 0;
		const pending = harness.approval()(approvalRequest(), async () => {
			nextCalled += 1;
			await sleep(60);
			return "allowed-once"; // 桌面点了"允许一次"
		});

		// 桌面还没答复时，手机侧必须已经建好条目（否则"桌面先答后清卡"无从谈起）
		await sleep(20);
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 1, "桌面未答复期间手机侧条目应存在");

		assert.equal(await pending, "allowed-once", "竞速应返回桌面的答复");
		assert.equal(nextCalled, 1);
		await sleep(30); // 等 finishApproval 的清理由微任务落地
		const diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingApprovals, 0, "桌面先答后手机侧条目必须清空");
		assert.equal(diag.checks.pendingFrames, 0, "回放帧必须同步清理，避免重连后幽灵卡");
	} finally {
		harness.clean();
	}
});

// ───────── 3b. 无桌面客户端：下游 unavailable 不能抢答 ─────────

test("双端竞速：没有桌面客户端（下游 unavailable）时仍等手机作答，不提前收卡", async () => {
	const harness = createHarness();
	try {
		// 模拟只有手机在线、没有任何桌面 $events 客户端：内核转发立刻给 unavailable
		const pending = harness.approval()(approvalRequest(), async () => "unavailable");

		await sleep(20);
		const before = await diagnostics(harness);
		assert.equal(before.checks.pendingApprovals, 1, "下游 unavailable 不应清掉手机侧待答条目");
		assert.equal(before.checks.pendingFrames, 1, "回放帧同样不能被提前清掉");

		// 手机作答后，最终结果必须是手机的值，而不是 unavailable
		const [approvalId] = await pendingApprovalIds(harness);
		const answered = await respond(harness, "session-A", approvalId, "allowed-once");
		assert.equal(answered.status, 200, `手机应答应被接受：${JSON.stringify(answered.body)}`);
		assert.equal(await pending, "allowed-once", "手机作答应胜过下游的 unavailable");
		await sleep(30);
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 0);
	} finally {
		harness.clean();
	}
});

// ───────── 4. 离线接管不设超时（离线不超时方案） ─────────

test("离线接管不设超时：offlineHoldMs 数值不再作为等待上限，条目留在结算前", async () => {
	// 旧行为：offlineHoldMs=80 → 80ms 后 fail-close 成 rejected。
	// 离线不超时方案：离线不 arm 任何定时器，80ms / 更久之后仍可应答。
	const harness = createHarness({ config: { offlineHoldMs: 80, offlineAlsoDesktop: false } });
	try {
		const pending = harness.approval()(approvalRequest(), async () => new Promise(() => {}));
		await sleep(250); // 远超旧 offlineHoldMs=80ms
		assert.equal(
			(await diagnostics(harness)).checks.pendingApprovals,
			1,
			"离线条目不得再按 offlineHoldMs 超时取消",
		);

		const [approvalId] = await pendingApprovalIds(harness);
		assert.ok(approvalId, "离线条目仍应能通过回放拿到 approvalId");
		const answered = await respond(harness, "session-A", approvalId, "allowed-once");
		assert.equal(answered.status, 200, `离线很久后仍应可应答：${JSON.stringify(answered.body)}`);
		assert.equal(await pending, "allowed-once", "手机最终应答应结算条目（不是超时 rejected）");
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 0);
	} finally {
		harness.clean();
	}
});

test("offlineHoldMs=0：离线不接管，保持 v3.2.0「离线一律交桌面 GUI」行为", async () => {
	const harness = createHarness({ config: { offlineHoldMs: 0, offlineAlsoDesktop: false } });
	try {
		let nextCalled = 0;
		const outcome = await harness.approval()(approvalRequest(), async () => {
			nextCalled += 1;
			return "rejected";
		});
		assert.equal(nextCalled, 1, "offlineHoldMs=0 时不得接管，应放行桌面");
		assert.equal(outcome, "rejected");
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 0, "不建条目");
	} finally {
		harness.clean();
	}
});

// ───────── 5. 网关代际：0.2.x 位置参数形态 ─────────
test("网关代际：0.2.x 四参 invokeRpc 走位置参数并携带 owner Peer", async () => {
	const harness = createHarness();
	try {
		const res = await call(harness.route("/m/api"), {
			url: "/m/api/sessions/stop",
			method: "POST",
			body: { sessionId: "session-A" },
		});
		assert.equal(res.status, 200, "位置参数形态下 /sessions/stop 不应再报 reading 'signal'");
		const call0 = harness.rpcCalls.find((c) => c.endpoint === "session/cancel");
		assert.ok(call0, "应调用 session/cancel");
		assert.deepEqual(call0.args, { request: { sessionId: "session-A" } });
		assert.equal(call0.hasPeer, true, "0.2.x 必须携带 Peer 身份");
		assert.equal(call0.signal, true, "0.2.x 必须把 signal 放在第三个实参");
	} finally {
		harness.clean();
	}
});

// ───────── 6. both 模式：手机在线时桌面同样弹卡 ─────────

test("双端同显：approvalMode=both 且手机在线时，桌面仍应收到审批（先答生效）", async () => {
	const harness = createHarness();
	try {
		// 打开一条 SSE 连接 = 手机在线（diagnostics 的 mobileOnline 依赖 connections.size）
		const res = new FakeResponse();
		harness.route("/m/api")(new FakeRequest("/m/api/events"), res);
		assert.equal((await diagnostics(harness)).runtime.metrics.mobileOnline, 1, "SSE 连接后应视为手机在线");

		let nextCalled = 0;
		const pending = harness.approval()(approvalRequest(), async () => {
			nextCalled += 1;
			await sleep(30);
			return "allowed-once"; // 桌面点了"允许一次"
		});

		assert.equal(await pending, "allowed-once", "手机在线时桌面答复也必须生效");
		assert.equal(nextCalled, 1, "both 模式下桌面必须收到卡（这正是 issue #9 的语义）");
		await sleep(30);
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 0, "桌面先答后手机侧条目应清空");
		res.destroy();
	} finally {
		harness.clean();
	}

// ───────── R16：同一 callId 的连续新审批必须再次提醒 ─────────

test("R16：同一 callId 的两次新审批身份不同，先解决一次不影响另一次", async () => {
	const harness = createHarness({ config: { approvalMode: "mobile", offlineAlsoDesktop: false } });
	try {
		const handler = harness.approval();
		const firstPending = handler(approvalRequest(), async () => "next");
		await sleep(20);
		// 同一工具在工具体内再次发起 sandbox escalation：callId 相同、reason 不同。
		const secondPending = handler({ ...approvalRequest(), reason: "sandbox escalation" }, async () => "next");
		await sleep(20);

		const ids = await pendingApprovalIds(harness);
		assert.equal(ids.length, 2, `两条新审批都必须有回放帧：${JSON.stringify(ids)}`);
		assert.notEqual(ids[0], ids[1], "同一 callId 的两次审批身份必须不同");
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 2);

		// 解决第一条：第二条必须仍然待答（不被 resolved 身份误杀）。
		const first = await respond(harness, "session-A", ids[0], "allowed-once");
		assert.equal(first.status, 200);
		assert.equal(await firstPending, "allowed-once");
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 1, "第二条新审批不得被第一条的 resolved 身份吞掉");
		const second = await respond(harness, "session-A", ids[1], "rejected");
		assert.equal(second.status, 200);
		assert.equal(await secondPending, "rejected");
	} finally {
		harness.clean();
	}
});

test("R16：同一请求断线重连回放仍用同一身份（保留重放去重）", async () => {
	const harness = createHarness({ config: { approvalMode: "mobile", offlineAlsoDesktop: false } });
	try {
		const handler = harness.approval();
		const pending = handler(approvalRequest(), async () => "next");
		await sleep(20);
		const first = await pendingApprovalIds(harness);
		const replay = await pendingApprovalIds(harness);
		assert.deepEqual(replay, first, "同一待答请求的回放必须复用 identity");
		await respond(harness, "session-A", first[0], "rejected");
		assert.equal(await pending, "rejected");
	} finally {
		harness.clean();
	}
});
});
