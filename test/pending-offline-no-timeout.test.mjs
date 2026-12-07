/**
 * 离线不超时方案：手机离线时不再按 5 分钟（`offlineHoldMs`）取消提问卡/审批。
 *
 * ## 背景
 *
 * 离线条目长期保留方案删掉了离线 70 分钟回收 TTL，让**离线条目不按时间消失**，
 * 并把在线 fail-close 原样留下（`armTimeout` 未改）。但 `在线判据` 之后「手机是否在线」
 * 判据更准，`$events` 不可用时的本地接管（fallback）路径更早走到 5 分钟离线超时：
 *   - `holdApproval` / `holdQuestion` 用 `phoneOnline ? PENDING_TIMEOUT_MS : OFFLINE_HOLD_MS`；
 *   - 到点后问询被 `questionCancelledError` 取消、审批被 rejected。
 * 这与「离线条目不按时间消失」冲突。
 *
 * ## 本文件锁定的契约
 *
 *   - `phoneOnline === false` → **不调用 `armTimeout`**（提问/审批都不挂定时器）；
 *     条目保留到结算 / 另一端先答 / Context 释放 / 容量逐出；
 *   - `phoneOnline === true` → 保持 60 分钟 fail-close（可用 `pendingTimeoutMs` 覆盖）；
 *   - `capabilities.hold.offlineNoTimeout === true` 且 `offlineMs === 0`（0 = 无上限，
 *     不是立即取消），bootstrap 与 SSE hello 同判据、同形状；
 *   - `offlineHoldMs > 0` 仅表示「允许离线接管」，数值不再作为等待上限；
 *     `offlineHoldMs === 0` 保留 v3.2.0「离线一律交桌面 GUI」。
 *
 * 全部用例走 `$events` 不可用的 fallback 路径（`openWireStream` 抛错）——`$events`
 * 路径在线判据改进之后本就离线不 arm 超时，不在本 issue 改动范围。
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
		// 在线判据：真实 http.ServerResponse 的 socket 由 node 创建，「手机在线」判据读
		// `socket.destroyed`。这里显式建模，否则会被当成半开连接 → 判离线。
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

/**
 * 假宿主：`$events` 通道不可用（`openWireStream` 抛错）→ fallback / mobile 接管路径。
 * 这正是离线超时要修的降级路径。
 */
function createHarness({ config = {} } = {}) {
	const routes = [];
	const provided = new Map();
	const handlers = new Map();
	const logs = { info: [], warn: [], debug: [] };
	const rpcCalls = [];
	let dispose;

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
		effect(callback) { callback?.(); return () => {}; },
		inject() {},
		waterfall: async () => "unavailable",
	};

	provided.set("typertGateway", {
		async invokeRpc(endpoint, payload, signal, peer) {
			rpcCalls.push({ endpoint, args: payload?.args, hasPeer: Boolean(peer?.principal), signal: Boolean(signal) });
			return { ok: true, value: {} };
		},
		async dispatchRpc() { return { ok: true, value: undefined }; },
		async openWireStream() { throw new Error("$events 不可用（本夹具模拟降级路径）"); },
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

const diagnostics = async (harness) =>
	(await call(harness.route("/m/api"), { url: "/m/api/diagnostics" })).body;

const bootstrap = async (harness) =>
	(await call(harness.route("/m/api"), { url: "/m/api/bootstrap" })).body;

/** 打开一条手机 SSE 连接（socket 未销毁 → 判「手机在线」）。 */
function openPhone(harness) {
	const res = new FakeResponse();
	harness.route("/m/api")(new FakeRequest("/m/api/events"), res);
	return res;
}

/** 让 mock 定时器/微任务推进后给 IO 一个机会（`setImmediate` 未被 mock）。 */
const flush = () => new Promise((resolve) => setImmediate(resolve));

const questionRequest = () => ({
	agent: { session: { id: "session-A" } },
	questions: [{ id: "q1", question: "选哪个？", options: [{ label: "A" }, { label: "B" }] }],
});

const approvalRequest = () => ({
	agent: { session: { id: "session-A" } },
	toolName: "write",
	callId: "call-1",
	reason: "needs approval",
});

const countFrames = (res, type) => (res.chunks.join("").match(new RegExp(`"type":"${type}"`, "g")) ?? []).length;

const frameIdOf = (res, key) => {
	const match = res.chunks.join("").match(new RegExp(`"${key}":"([^"]+)"`));
	return match?.[1];
};

const respond = (harness, body) =>
	call(harness.route("/m/api"), { url: "/m/api/respond", method: "POST", body });

// ───────── 离线提问：不挂定时器，5 分钟 / 61 分钟后仍在 ─────────

test("离线提问：5 分钟 / 61 分钟后条目仍在，重连可回放并回答", async (t) => {
	const harness = createHarness({ config: { approvalMode: "mobile", offlineAlsoDesktop: false } });
	t.mock.timers.enable({ apis: ["setTimeout"] });
	try {
		assert.equal(typeof harness.question(), "function", "user-questions/request 处理器必须注册");

		let nextCalled = 0;
		const held = harness.question()(questionRequest(), async () => {
			nextCalled += 1;
			return new Promise(() => {});
		});
		await flush();

		assert.equal(nextCalled, 0, "mobile + 关桌面兜底：离线接管不应放行桌面");
		assert.equal((await diagnostics(harness)).checks.pendingQuestions, 1, "前提：离线时条目已建立");
		assert.match(
			harness.logs.info.join("\n"),
			/手机接管（session-A，离线：不设超时，等待结算\/容量逐出）/,
			"离线接管日志必须明确写出不设超时",
		);

		// 越过旧的 OFFLINE_HOLD_MS 默认 5 分钟
		t.mock.timers.tick(5 * 60_000);
		await flush();
		assert.equal((await diagnostics(harness)).checks.pendingQuestions, 1, "离线 5 分钟后提问条目不得被取消");

		// 再推到 61 分钟（也超过在线 fail-close 的 60 分钟上限）
		t.mock.timers.tick(56 * 60_000);
		await flush();
		assert.equal((await diagnostics(harness)).checks.pendingQuestions, 1, "离线 61 分钟后提问条目仍不得被取消");
		assert.doesNotMatch(harness.logs.warn.join("\n"), /手机超时未应答/, "离线不得触发任何超时结算");
		assert.equal((await diagnostics(harness)).checks.pendingFrames, 1, "回放帧同样必须保留");

		// 手机重连 → 回放卡片
		const phone = openPhone(harness);
		await flush();
		await flush();
		assert.equal(countFrames(phone, "question/requested"), 1, "离线 61 分钟后重连必须回放提问卡");
		const questionId = frameIdOf(phone, "questionId");
		assert.ok(questionId, "回放帧必须带 questionId");

		const answers = [{ id: "q1", selected: ["A"] }];
		const answered = await respond(harness, { sessionId: "session-A", kind: "question", questionId, answers });
		assert.equal(answered.status, 200, `离线很久后仍应可回答：${JSON.stringify(answered.body)}`);
		assert.deepEqual(await held, { answers }, "回答必须结算原瀑布 promise");

		assert.equal((await diagnostics(harness)).checks.pendingQuestions, 0, "结算后条目清空");
		assert.equal((await diagnostics(harness)).checks.pendingFrames, 0, "结算后回放帧成对清空");
		phone.destroy();
	} finally {
		harness.clean();
		t.mock.timers.reset();
	}
});

// ───────── 离线审批：同样不挂定时器 ─────────

test("离线审批：5 分钟 / 61 分钟后条目仍在，重连可回放并允许", async (t) => {
	const harness = createHarness({ config: { approvalMode: "mobile", offlineAlsoDesktop: false } });
	t.mock.timers.enable({ apis: ["setTimeout"] });
	try {
		const pending = harness.approval()(approvalRequest(), async () => new Promise(() => {}));
		await flush();
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 1);
		assert.match(
			harness.logs.info.join("\n"),
			/手机接管（session-A tool=write，离线：不设超时，等待结算\/容量逐出）/,
		);
		// 从 issue197-sse-liveness 并入：半开连接判离线后，不得再声称按 offlineHoldMs 超时。
		assert.doesNotMatch(harness.logs.info.join("\n"), /最多等待 \d+s/, "离线不得再声称按固定时长超时");

		t.mock.timers.tick(5 * 60_000);
		await flush();
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 1, "离线 5 分钟后审批不得被 rejected");

		t.mock.timers.tick(56 * 60_000);
		await flush();
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 1, "离线 61 分钟后审批仍不得被 rejected");
		assert.doesNotMatch(harness.logs.warn.join("\n"), /手机超时未应答/, "离线不得触发任何超时结算");

		const phone = openPhone(harness);
		await flush();
		await flush();
		assert.equal(countFrames(phone, "approval/requested"), 1, "离线 61 分钟后重连必须回放审批卡");
		const approvalId = frameIdOf(phone, "approvalId");
		assert.ok(approvalId, "回放帧必须带 approvalId");

		const answered = await respond(harness, { sessionId: "session-A", kind: "approval", rpcId: approvalId, outcome: "allowed-once" });
		assert.equal(answered.status, 200, `离线很久后仍应可审批：${JSON.stringify(answered.body)}`);
		assert.equal(await pending, "allowed-once", "审批必须按手机的选择结算，而不是超时 rejected");
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 0);
		phone.destroy();
	} finally {
		harness.clean();
		t.mock.timers.reset();
	}
});

// ───────── 在线路径完全不变：60 分钟 fail-close 仍在 ─────────

test("在线提问：60 分钟仍 fail-close（在线路径不变）", async (t) => {
	const harness = createHarness({ config: { approvalMode: "mobile", offlineAlsoDesktop: false } });
	try {
		const phone = openPhone(harness);
		await flush();
		t.mock.timers.enable({ apis: ["setTimeout"] });
		harness.logs.info.length = 0;

		const held = harness.question()(questionRequest(), async () => new Promise(() => {}));
		// 先挂 rejection 处理器，避免 mock timer 同步 reject 造成 unhandled rejection。
		const settled = held.then(() => "resolved", (err) => err);
		await flush();
		assert.equal((await diagnostics(harness)).checks.pendingQuestions, 1, "前提：在线在线条目已建立");
		assert.match(harness.logs.info.join("\n"), /手机接管（session-A）/, "在线日志不应声称离线");

		t.mock.timers.tick(59 * 60_000);
		await flush();
		assert.equal((await diagnostics(harness)).checks.pendingQuestions, 1, "未到 60 分钟不得 fail-close");

		t.mock.timers.tick(2 * 60_000);
		await flush();
		const err = await settled;
		assert.equal(err?.name, "UserQuestionError", "60 分钟后必须 fail-close（UserQuestionError）");
		assert.match(String(err?.message), /timed out before the user answered/);
		assert.equal((await diagnostics(harness)).checks.pendingQuestions, 0, "在线超时后条目清空");
		phone.destroy();
	} finally {
		harness.clean();
		t.mock.timers.reset();
	}
});

test("在线审批：60 分钟仍 fail-close 为 rejected（在线路径不变）", async (t) => {
	const harness = createHarness({ config: { approvalMode: "mobile", offlineAlsoDesktop: false } });
	try {
		const phone = openPhone(harness);
		await flush();
		t.mock.timers.enable({ apis: ["setTimeout"] });

		const held = harness.approval()(approvalRequest(), async () => new Promise(() => {}));
		await flush();
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 1);

		t.mock.timers.tick(59 * 60_000);
		await flush();
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 1, "未到 60 分钟不得 fail-close");

		t.mock.timers.tick(2 * 60_000);
		await flush();
		assert.equal(await held, "rejected", "60 分钟后审批必须 fail-close 为 rejected");
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 0);
		phone.destroy();
	} finally {
		harness.clean();
		t.mock.timers.reset();
	}
});

// ───────── 能力位与文档契约 ─────────

test("capabilities.hold：离线无超时语义位（bootstrap 与 SSE hello 同形状）", async () => {
	const harness = createHarness();
	try {
		const expected = {
			version: 1,
			onlineMs: 60 * 60_000,
			offlineMs: 0,
			offlineNoTimeout: true,
			offlineTakeover: true,
		};
		const boot = await bootstrap(harness);
		assert.deepEqual(boot.capabilities?.hold, expected, "bootstrap 必须声明 offlineNoTimeout 且 offlineMs=0");

		const phone = openPhone(harness);
		await flush();
		const helloLine = phone.chunks.join("").split("\n").find((line) => line.includes('"type":"hello"'));
		assert.ok(helloLine, `SSE hello 必须已发送；实际：${phone.chunks.join("").slice(0, 200)}`);
		const hello = JSON.parse(helloLine.replace(/^data:\s*/, ""));
		assert.deepEqual(hello.capabilities?.hold, expected, "SSE hello 必须与 bootstrap 同判据、同形状");
		phone.destroy();
	} finally {
		harness.clean();
	}
});

test("capabilities.hold：pendingTimeoutMs 可配、offlineHoldMs=0 时声明不接管", async () => {
	const harness = createHarness({ config: { pendingTimeoutMs: 120_000, offlineHoldMs: 0 } });
	try {
		const boot = await bootstrap(harness);
		assert.equal(boot.capabilities?.hold?.onlineMs, 120_000, "onlineMs 应跟随 pendingTimeoutMs");
		assert.equal(boot.capabilities?.hold?.offlineTakeover, false, "offlineHoldMs=0 表示离线不接管");
		assert.equal(boot.capabilities?.hold?.offlineNoTimeout, true, "离线无超时语义位不因接管开关变化");
	} finally {
		harness.clean();
	}
});

// ───────── offlineHoldMs=0 的旧行为（不接管） ─────────

test("offlineHoldMs=0：离线不接管，保持 v3.2.0「离线交桌面」", async () => {
	const harness = createHarness({ config: { approvalMode: "mobile", offlineHoldMs: 0, offlineAlsoDesktop: false } });
	try {
		let nextCalled = 0;
		const outcome = await harness.approval()(approvalRequest(), async () => {
			nextCalled += 1;
			return "rejected";
		});
		assert.equal(nextCalled, 1, "offlineHoldMs=0 时必须放行桌面");
		assert.equal(outcome, "rejected");
		assert.equal((await diagnostics(harness)).checks.pendingApprovals, 0, "不得建立手机侧条目");
	} finally {
		harness.clean();
	}
});
