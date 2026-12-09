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
 *   - 容量逐出（`PENDING_ENTRIES_MAX=200`）按来源收尾：本地条目**原子结算**
 *     （审批 rejected、提问 UserQuestionError，广播 resolved、清回放帧与 timer，
 *     不能只删 Map 让 waterfall promise 永久悬挂）；`$events` 条目**只撤卡**
 *     （resolved + outcome cancelled，零 `$events/result`），结算权归网关
 *     （评审修正）。
 *   - dispose（插件卸载）只结算本地接管条目（`localTakeover`），`$events` 条目
 *     结算权归网关；本地 held 同样不得悬挂。
 *   - 本地问询身份带 `randomUUID()`：同一 session 同毫秒的两条不同问询不得互相覆盖。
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
		pushFrame,
		logs,
		rpcCalls,
		/** 模拟框架卸载：按注册顺序执行 effect cleanup（含 dispose 结算）。 */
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


// ───────── 容量逐出必须原子结算（评审修正） ─────────
//
// 缺陷：`evictOldestIfOverCapacity` 只 map.delete + dropAskReplay + clearTimeout，
// 不 settle、不广播 resolved → waterfall promise 永久悬挂（agent 一直等），
// 手机卡片消失且无法重放/再响应。下面四组用例锁「审批/提问 × 离线/在线」。

const capacityApproval = (i) => ({
	agent: { session: { id: `session-cap-a-${i}` } },
	toolName: "write",
	callId: `call-cap-a-${i}`,
	reason: "capacity",
});

const capacityQuestion = (i) => ({
	agent: { session: { id: `session-cap-q-${i}` } },
	questions: [{ id: `q-${i}`, question: `问题 ${i}?`, options: [{ label: "A" }] }],
});

test("容量逐出（离线审批）：第 201 条逐出最旧并 rejected，不悬挂 waterfall", async () => {
	const harness = createHarness({ config: { approvalMode: "mobile", offlineAlsoDesktop: false } });
	try {
		const outcomes = [];
		for (let i = 0; i < 201; i += 1) {
			outcomes.push(harness.approval()(capacityApproval(i), async () => new Promise(() => {})));
		}

		assert.equal(await outcomes[0], "rejected", "被逐出的审批必须按超时语义 rejected 结算");
		const diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingApprovals, 200, "逐出后条目数必须回到上限");
		assert.equal(diag.checks.pendingFrames, 200, "回放帧必须与条目成对清理");
		assert.match(
			harness.logs.warn.join("\n"),
			/待答条目超容量逐出（kind=approval[^）]*）→ 本地条目结算/,
			"逐出日志必须说明本地条目按结算语义收尾",
		);
		// 其余 200 条仍待答（没有被误结算）
		const settledFlags = outcomes.map(() => ({ settled: false }));
		outcomes.forEach((outcome, i) => {
			outcome.then(() => { settledFlags[i].settled = true; }, () => { settledFlags[i].settled = true; });
		});
		await flush();
		assert.equal(settledFlags.filter((flag) => flag.settled).length, 1, "只有最旧一条被逐出，其余条目保持待答");
	} finally {
		harness.clean();
	}
});

test("容量逐出（离线提问）：连续 5 条超限都被拒绝，回放帧成对清理", async () => {
	const harness = createHarness({ config: { approvalMode: "mobile", offlineAlsoDesktop: false } });
	try {
		const outcomes = [];
		for (let i = 0; i < 205; i += 1) {
			const held = harness.question()(capacityQuestion(i), async () => new Promise(() => {}));
			held.catch(() => void 0); // 被逐出的条目会 reject，先挂处理器
			outcomes.push(held.then(() => null, (err) => err));
		}

		for (let i = 0; i < 5; i += 1) {
			const err = await outcomes[i];
			assert.equal(err?.name, "UserQuestionError", `第 ${i} 条被逐出时必须 reject UserQuestionError`);
			assert.match(String(err?.message), /dropped because too many pending questions/);
		}
		const diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingQuestions, 200, "连续超限 5 条后必须稳定在上限");
		assert.equal(diag.checks.pendingFrames, 200, "5 条逐出的回放帧都必须清掉");
		assert.equal(
			(harness.logs.warn.join("\n").match(/待答条目超容量逐出（kind=question/g) ?? []).length,
			5,
			"容量循环必须连续处理多条超限",
		);

		// 重连回放不得再出现被逐出的卡（否则就是幽灵卡）
		const phone = openPhone(harness);
		await flush();
		await flush();
		const replayIds = [...phone.chunks.join("").matchAll(/"questionId":"([^"]+)"/g)].map((m) => m[1]);
		assert.equal(replayIds.length, 200, "回放帧必须只剩 200 条");
		const evictedKeys = [...harness.logs.warn.join("\n").matchAll(/待答条目超容量逐出（kind=question key=([^ ]+) /g)]
			.map((m) => m[1]);
		assert.equal(evictedKeys.length, 5, "日志必须记录 5 次逐出的 key");
		for (const key of evictedKeys) {
			assert.ok(!replayIds.includes(key), `被逐出的条目 ${key} 不得出现在回放里（幽灵卡）`);
		}
		phone.destroy();
	} finally {
		harness.clean();
	}
});

test("容量逐出（在线审批）：广播 approval/resolved 且清理被逐出条目的定时器", async () => {
	// 用包装 setTimeout/clearTimeout 精确观察「在线 fail-close 定时器」是否被清：
	// 只统计 delay === PENDING_TIMEOUT_MS（默认 60 分钟）的句柄，避免推送宽限等噪声。
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const holdTimers = new Set();
	let holdTimerCleared = 0;
	globalThis.setTimeout = (fn, ms, ...args) => {
		const timer = realSetTimeout(fn, ms, ...args);
		if (ms === 60 * 60_000) holdTimers.add(timer);
		return timer;
	};
	globalThis.clearTimeout = (timer) => {
		if (holdTimers.delete(timer)) holdTimerCleared += 1;
		return realClearTimeout(timer);
	};
	const harness = createHarness({ config: { approvalMode: "mobile", offlineAlsoDesktop: false } });
	try {
		const phone = openPhone(harness);
		await flush();

		const outcomes = [];
		for (let i = 0; i < 201; i += 1) {
			outcomes.push(harness.approval()(capacityApproval(i), async () => new Promise(() => {})));
		}

		assert.equal(await outcomes[0], "rejected", "在线逐出同样必须 rejected 结算");
		assert.equal(holdTimerCleared, 1, "被逐出条目的在线 fail-close 定时器必须被清理");

		const text = phone.chunks.join("");
		const requestedIds = [...text.matchAll(/"type":"approval\/requested"[^}]*?"approvalId":"([^"]+)"/g)].map((m) => m[1]);
		assert.equal(requestedIds.length, 201, "201 次请求都必须广播");
		const resolvedIds = [...text.matchAll(/"type":"approval\/resolved"[^}]*?"approvalId":"([^"]+)"/g)].map((m) => m[1]);
		assert.deepEqual(resolvedIds, [requestedIds[0]], "必须为被逐出的最旧审批广播 resolved 帧");

		const diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingApprovals, 200);
		assert.equal(diag.checks.pendingFrames, 200);
		phone.destroy();
	} finally {
		globalThis.setTimeout = realSetTimeout;
		globalThis.clearTimeout = realClearTimeout;
		harness.clean();
	}
});

test("容量逐出（在线提问）：广播 question/resolved，最旧 promise 被拒绝", async () => {
	const harness = createHarness({ config: { approvalMode: "mobile", offlineAlsoDesktop: false } });
	try {
		const phone = openPhone(harness);
		await flush();

		const outcomes = [];
		for (let i = 0; i < 201; i += 1) {
			const held = harness.question()(capacityQuestion(i), async () => new Promise(() => {}));
			held.catch(() => void 0);
			outcomes.push(held.then(() => null, (err) => err));
		}

		const err = await outcomes[0];
		assert.equal(err?.name, "UserQuestionError", "在线逐出的提问必须 reject");
		const text = phone.chunks.join("");
		const requestedIds = [...text.matchAll(/"type":"question\/requested"[^}]*?"questionId":"([^"]+)"/g)].map((m) => m[1]);
		assert.equal(requestedIds.length, 201);
		const resolvedIds = [...text.matchAll(/"type":"question\/resolved"[^}]*?"questionId":"([^"]+)"/g)].map((m) => m[1]);
		assert.deepEqual(resolvedIds, [requestedIds[0]], "必须为被逐出的最旧提问广播 resolved 帧");

		const diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingQuestions, 200);
		phone.destroy();
	} finally {
		harness.clean();
	}
});


// ───────── dispose 必须结算本地瀑布，且不误结算 $events 条目（评审修正 第二处） ─────────

const waitForEventsReady = async (harness) => {
	for (let i = 0; i < 100; i += 1) {
		const diag = await diagnostics(harness);
		if (diag.checks?.remoteEvents === true) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error("$events 未就绪");
};

test("dispose：本地接管审批/提问被结算（不悬挂），回放帧清空", async () => {
	const harness = createHarness({ config: { approvalMode: "mobile", offlineAlsoDesktop: false } });
	try {
		const phone = openPhone(harness);
		await flush();

		const approvalHeld = harness.approval()(approvalRequest(), async () => new Promise(() => {}));
		const questionHeld = harness.question()(questionRequest(), async () => new Promise(() => {}));
		questionHeld.catch(() => void 0);
		const questionSettled = questionHeld.then(() => null, (err) => err);
		await flush();

		let diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingApprovals, 1, "前提：本地审批条目已建立");
		assert.equal(diag.checks.pendingQuestions, 1, "前提：本地提问条目已建立");
		assert.equal(diag.checks.pendingFrames, 2, "前提：两条回放帧已写入");

		// 模拟插件禁用/重载：effect cleanup 必须结算本地瀑布
		harness.clean();

		assert.equal(await approvalHeld, "rejected", "dispose 后本地审批必须 rejected，不能永久悬挂");
		const err = await questionSettled;
		assert.equal(err?.name, "UserQuestionError", "dispose 后本地提问必须 reject");
		assert.match(String(err?.message), /plugin was unloaded/);

		// finish* 会广播 resolved（清理顺序里审批 effect 先于连接销毁）
		const text = phone.chunks.join("");
		assert.equal((text.match(/"type":"approval\/resolved"/g) ?? []).length, 1, "必须广播审批 resolved");
		assert.equal((text.match(/"type":"question\/resolved"/g) ?? []).length, 1, "必须广播提问 resolved");

		// 条目与回放帧都已清空（诊断端点仍可调用：假 webServer 不注销路由）
		diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingApprovals, 0, "dispose 后审批条目必须清空");
		assert.equal(diag.checks.pendingQuestions, 0, "dispose 后提问条目必须清空");
		assert.equal(diag.checks.pendingFrames, 0, "dispose 后回放帧必须清空");
		phone.destroy();
	} finally {
		harness.clean();
	}
});

test("dispose：$events 路径条目不被误结算（结算权归网关）", async () => {
	const harness = createHarness({ eventsReady: true });
	try {
		await waitForEventsReady(harness);
		const phone = openPhone(harness);
		await flush();

		harness.pushFrame({
			type: "waterfall",
			event: "approval/request",
			eventId: "evt-dispose-a",
			agentId: "session-events",
			request: { toolName: "write", callId: "call-dispose", reason: "events" },
		});
		harness.pushFrame({
			type: "waterfall",
			event: "user-questions/request",
			eventId: "evt-dispose-q",
			agentId: "session-events",
			request: { questions: [{ id: "q1", question: "选哪个？", options: [{ label: "A" }] }] },
		});
		await flush();
		await flush();

		let diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingApprovals, 1, "前提：$events 审批条目已建立");
		assert.equal(diag.checks.pendingQuestions, 1, "前提：$events 提问条目已建立");

		harness.clean();

		const settled = harness.rpcCalls.filter((call0) => call0.endpoint === "$events/result");
		assert.equal(settled.length, 0, "dispose 不得替网关结算 $events 条目（不能误 rejected）");
		const text = phone.chunks.join("");
		const resolvedApprovals = [...text.matchAll(/"type":"approval\/resolved"[^}]*?"outcome":"([^"]+)"/g)].map((m) => m[1]);
		// 允许撤卡帧（outcome=cancelled）：插件卸载时手机卡片应消失；但绝不允许
		// 把网关持有的请求结算成 rejected。
		assert.deepEqual(resolvedApprovals, ["cancelled"], "外部条目只允许撤卡（cancelled），不得 rejected");
		assert.equal((text.match(/"type":"question\/resolved"/g) ?? []).length, 1, "外部问询同样只撤卡");

		diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingApprovals, 0, "本插件条目在 dispose 后清空（网关仍持有结算权）");
		assert.equal(diag.checks.pendingQuestions, 0);
		phone.destroy();
	} finally {
		harness.clean();
	}
});


// ───────── 同毫秒同 session 的问询身份不得碰撞（评审修正 第三处） ─────────

test("同毫秒同 session 的两条不同问询：两个条目都在，且各自可结算（key 不碰撞）", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const harness = createHarness({ config: { approvalMode: "mobile", offlineAlsoDesktop: false } });
	try {
		const request1 = {
			agent: { session: { id: "session-A" } },
			questions: [{ id: "q1", question: "第一问？", options: [{ label: "A" }, { label: "B" }] }],
		};
		const request2 = {
			agent: { session: { id: "session-A" } },
			questions: [{ id: "q2", question: "第二问？", options: [{ label: "C" }, { label: "D" }] }],
		};

		// Date.now 被固定为同一毫秒：修复前两个 phoneKey 完全相同，第二条会覆盖第一条。
		const held1 = harness.question()(request1, async () => new Promise(() => {}));
		const held2 = harness.question()(request2, async () => new Promise(() => {}));
		held1.catch(() => void 0);
		held2.catch(() => void 0);
		const settled1 = held1.then((value) => ({ value }), (err) => ({ err }));
		const settled2 = held2.then((value) => ({ value }), (err) => ({ err }));
		await flush();

		const diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingQuestions, 2, "同毫秒两条不同问询必须各自建条目");
		assert.equal(diag.checks.pendingFrames, 2, "两条回放帧都必须保留（不能被覆盖）");

		const phone = openPhone(harness);
		await flush();
		await flush();
		const questionIds = [...phone.chunks.join("").matchAll(/"questionId":"([^"]+)"/g)].map((m) => m[1]);
		assert.equal(questionIds.length, 2, "必须回放两张不同身份的提问卡");
		assert.notEqual(questionIds[0], questionIds[1], "同一 session 同毫秒的两个问询身份必须不同");

		// 分别结算：任何一条都不能因身份碰撞而失去索引。
		const answered1 = await respond(harness, {
			sessionId: "session-A", kind: "question", questionId: questionIds[0],
			answers: [{ id: "q1", selected: ["A"] }],
		});
		const answered2 = await respond(harness, {
			sessionId: "session-A", kind: "question", questionId: questionIds[1],
			answers: [{ id: "q2", selected: ["D"] }],
		});
		assert.equal(answered1.status, 200, `第一条应可结算：${JSON.stringify(answered1.body)}`);
		assert.equal(answered2.status, 200, `第二条应可结算：${JSON.stringify(answered2.body)}`);
		assert.deepEqual((await settled1).value, { answers: [{ id: "q1", selected: ["A"] }] }, "第一条 held 必须结算（不得悬挂）");
		assert.deepEqual((await settled2).value, { answers: [{ id: "q2", selected: ["D"] }] }, "第二条 held 必须结算");
		assert.equal((await diagnostics(harness)).checks.pendingQuestions, 0);
		phone.destroy();
	} finally {
		harness.clean();
		t.mock.timers.reset();
	}
});


// ───────── 容量逐出不得误结算 $events 条目（评审修正 回归） ─────────
//
// 3fbb60d 的逐出对所有 entry 无条件 finishApproval/finishQuestion；`$events` 条目的
// settle/reject 是网关桥接，于是第 201 条会主动结算/拒绝网关持有、桌面端仍可能处理
// 的请求。修复后：`$events` 条目只撤卡（Map/回放/timer + resolved 广播），
// 绝不调用 entry.settle/reject（零 `$events/result`）。

test("容量逐出（$events 审批）：只向手机撤卡，绝不结算网关请求", async () => {
	const harness = createHarness({ eventsReady: true });
	try {
		await waitForEventsReady(harness);
		const phone = openPhone(harness);
		await flush();

		for (let i = 0; i < 201; i += 1) {
			harness.pushFrame({
				type: "waterfall",
				event: "approval/request",
				eventId: `evt-cap-ext-a-${i}`,
				agentId: `session-cap-ext-a-${i}`,
				request: { toolName: "write", callId: `call-ext-a-${i}`, reason: "events-cap" },
			});
			await flush();
		}

		const settled = harness.rpcCalls.filter((call0) => call0.endpoint === "$events/result");
		assert.equal(settled.length, 0, "容量逐出不得结算/拒绝网关持有的 $events 审批");

		const text = phone.chunks.join("");
		const requestedIds = [...text.matchAll(/"type":"approval\/requested"[^}]*?"approvalId":"([^"]+)"/g)].map((m) => m[1]);
		assert.equal(requestedIds.length, 201, "201 次外部审批都应广播 requested");
		const resolved = [...text.matchAll(/"type":"approval\/resolved"[^}]*?"approvalId":"([^"]+)"[^}]*?"outcome":"([^"]+)"/g)]
			.map((m) => ({ id: m[1], outcome: m[2] }));
		assert.deepEqual(resolved, [{ id: requestedIds[0], outcome: "cancelled" }], "手机必须收到最旧条目的撤卡帧（非网关结算）");

		const diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingApprovals, 200, "外部条目同样受容量上限约束");
		assert.equal(diag.checks.pendingFrames, 200, "撤卡后回放帧必须成对清理");
		assert.match(harness.logs.info.join("\n"), /外部（\$events）待答条目撤卡（kind=approval/);
		phone.destroy();
	} finally {
		harness.clean();
	}
});

test("容量逐出（$events 提问）：只向手机撤卡，绝不 rejection 网关请求", async () => {
	const harness = createHarness({ eventsReady: true });
	try {
		await waitForEventsReady(harness);
		const phone = openPhone(harness);
		await flush();

		for (let i = 0; i < 201; i += 1) {
			harness.pushFrame({
				type: "waterfall",
				event: "user-questions/request",
				eventId: `evt-cap-ext-q-${i}`,
				agentId: `session-cap-ext-q-${i}`,
				request: { questions: [{ id: `q-${i}`, question: `外部问题 ${i}?`, options: [{ label: "A" }] }] },
			});
			await flush();
		}

		const settled = harness.rpcCalls.filter((call0) => call0.endpoint === "$events/result");
		assert.equal(settled.length, 0, "容量逐出不得 result/rejection 网关持有的 $events 提问");

		const text = phone.chunks.join("");
		const requestedIds = [...text.matchAll(/"type":"question\/requested"[^}]*?"questionId":"([^"]+)"/g)].map((m) => m[1]);
		assert.equal(requestedIds.length, 201);
		const resolvedIds = [...text.matchAll(/"type":"question\/resolved"[^}]*?"questionId":"([^"]+)"/g)].map((m) => m[1]);
		assert.deepEqual(resolvedIds, [requestedIds[0]], "手机必须收到最旧问询的撤卡帧");

		const diag = await diagnostics(harness);
		assert.equal(diag.checks.pendingQuestions, 200);
		assert.equal(diag.checks.pendingFrames, 200);
		phone.destroy();
	} finally {
		harness.clean();
	}
});
