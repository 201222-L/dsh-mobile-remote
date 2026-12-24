// 语音诊断：语音系统识别失败诊断端点（App→宿主只读摘要）的接线与边界测试。
//
// 覆盖：鉴权/方法/4KB 上限/白名单（未知键、非法字符、类型）/限流/日志脱敏/
// bootstrap 能力位；不访问真实宿主、不写文件、不开网络。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { apply } from "../lib/index.js";
import {
	VOICE_DIAGNOSTIC_BODY_LIMIT,
	formatVoiceDiagnostic,
	validateVoiceDiagnostic,
	voiceDiagnosticRateDecision,
} from "../lib/voice-diagnostics.js";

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
};

class FakeResponse extends EventEmitter {
	constructor() {
		super();
		this.statusCode = 0;
		this.headers = {};
		this.chunks = [];
		this.writableEnded = false;
		this.destroyed = false;
	}
	writeHead(statusCode, headers = {}) { this.statusCode = statusCode; this.headers = headers; }
	write(chunk) { this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); return true; }
	end(chunk = "") { if (chunk !== "") this.write(chunk); this.writableEnded = true; this.emit("finish"); }
	destroy() { this.destroyed = true; this.emit("close"); }
}

class FakeRequest extends EventEmitter {
	constructor(url, method = "GET", headers = {}) {
		super();
		this.url = url;
		this.method = method;
		this.headers = { host: "127.0.0.1", "x-mobile-token": CONFIG.authToken, ...headers };
		this.socket = { remoteAddress: "127.0.0.1" };
	}
	/** 真实 IncomingMessage 在读取器超限时调用 pause()；假请求只需保持可暂停。 */
	pause() {}
}

function createHarness() {
	const routes = [];
	const logs = [];
	const ctx = {
		webServer: {
			host: "127.0.0.1",
			port: 43120,
			register(spec) { routes.push(spec); return () => {}; },
		},
		logger: { warn: (message) => logs.push(String(message)), info() {}, debug() {} },
		get() { return undefined; },
		provide() {},
		on() { return () => {}; },
		effect(callback) { const disposer = callback?.(); return typeof disposer === "function" ? disposer : () => {}; },
		inject() {},
		waterfall: async () => "unavailable",
	};
	const dispose = apply(ctx, CONFIG);
	return {
		route: routes.find((route) => route.path === "/m/api").handler,
		logs,
		clean() { dispose?.(); },
	};
}

async function call(route, { url, method = "GET", headers = {}, body, raw } = {}) {
	const req = new FakeRequest(url, method, headers);
	const res = new FakeResponse();
	const finished = new Promise((resolve) => res.once("finish", resolve));
	route(req, res);
	const payload = raw !== undefined
		? Buffer.from(raw)
		: body === undefined ? undefined : Buffer.from(JSON.stringify(body));
	if (payload !== undefined) {
		if (!("content-length" in req.headers)) req.headers["content-length"] = String(payload.length);
		setImmediate(() => {
			if (res.writableEnded) return;
			req.emit("data", payload);
			req.emit("end");
		});
	}
	await finished;
	const text = Buffer.concat(res.chunks).toString("utf8");
	let parsed;
	try { parsed = JSON.parse(text); } catch { parsed = text; }
	return { status: res.statusCode, body: parsed, headers: res.headers };
}

function diagnosticBody(overrides = {}) {
	return {
		schema: 1,
		method: "system",
		reason: "audio",
		errorCode: 5,
		diagnostics: {
			recognitionAvailable: true,
			recognizerService: "com.google.android.googlequicksearchbox",
			languageTag: "zh-CN",
			deviceLocale: "zh-CN",
			sdkInt: 34,
		},
		occurredAt: "2026-12-02T17:00:00.000Z",
		...overrides,
	};
}

test("POST /voice/diagnostics：合法摘要 → 200 + 一行脱敏日志", async () => {
	const h = createHarness();
	try {
		const res = await call(h.route, {
			url: "/m/api/voice/diagnostics",
			method: "POST",
			body: diagnosticBody(),
		});
		assert.equal(res.status, 200);
		assert.deepEqual(res.body, { ok: true, logged: true });
		const line = h.logs.find((entry) => entry.includes("voice-diagnostic"));
		assert.ok(line, "必须写一行宿主日志");
		assert.match(line, /^mobile-remote: voice-diagnostic method=system reason=audio code=5 /);
		assert.ok(line.includes("service=com.google.android.googlequicksearchbox"));
		assert.ok(line.includes("language=zh-CN"));
		assert.ok(line.includes("locale=zh-CN"));
		assert.ok(line.includes("sdk=34"));
		// 日志只含字段摘要：不得出现音频/转写/令牌/路径。
		for (const forbidden of ["audioBase64", "token", "/home/", "transcript", "text="]) {
			assert.equal(line.includes(forbidden), false, forbidden);
		}
	} finally { h.clean(); }
});

test("诊断端点走全局鉴权门：无口令 → 401，且不写日志", async () => {
	const h = createHarness();
	try {
		const res = await call(h.route, {
			url: "/m/api/voice/diagnostics",
			method: "POST",
			headers: { "x-mobile-token": "" },
			body: diagnosticBody(),
		});
		assert.equal(res.status, 401);
		assert.equal(res.body.error, "auth-required");
		assert.equal(h.logs.some((entry) => entry.includes("voice-diagnostic")), false);
	} finally { h.clean(); }
});

test("方法不匹配 → 405；GET 不写日志", async () => {
	const h = createHarness();
	try {
		const res = await call(h.route, { url: "/m/api/voice/diagnostics" });
		assert.equal(res.status, 405);
		assert.equal(h.logs.some((entry) => entry.includes("voice-diagnostic")), false);
	} finally { h.clean(); }
});

test("声明 content-length 超 4KB → 413（不读 body、不写日志）", async () => {
	const h = createHarness();
	try {
		const res = await call(h.route, {
			url: "/m/api/voice/diagnostics",
			method: "POST",
			headers: { "content-length": String(VOICE_DIAGNOSTIC_BODY_LIMIT + 1) },
			body: diagnosticBody(),
		});
		assert.equal(res.status, 413);
		assert.equal(res.body.error, "payload-too-large");
		assert.equal(h.logs.some((entry) => entry.includes("voice-diagnostic")), false);
	} finally { h.clean(); }
});

test("无 content-length/chunked 且 body 超 4KB → 413 payload-too-large（不写日志）", async () => {
	const h = createHarness();
	try {
		const res = await call(h.route, {
			url: "/m/api/voice/diagnostics",
			method: "POST",
			headers: { "content-length": undefined },
			raw: JSON.stringify(diagnosticBody({ noise: "x".repeat(VOICE_DIAGNOSTIC_BODY_LIMIT + 64) })),
		});
		assert.equal(res.status, 413);
		assert.equal(res.body.error, "payload-too-large");
		assert.equal(h.logs.some((entry) => entry.includes("voice-diagnostic")), false);
	} finally { h.clean(); }
});

test("白名单：未知键/非法 reason/自由文本服务名/超长/缺字段 → 400，且不写日志", async () => {
	const h = createHarness();
	const cases = [
		diagnosticBody({ audioBase64: "AAAA" }),
		diagnosticBody({ text: "转写内容" }),
		diagnosticBody({ reason: "whatever" }),
		diagnosticBody({ method: "phone" }),
		diagnosticBody({ schema: 2 }),
		diagnosticBody({ errorCode: "5" }),
		diagnosticBody({ occurredAt: "not-a-date" }),
		diagnosticBody({ diagnostics: { recognitionAvailable: true } }),
		diagnosticBody({
			diagnostics: {
				recognitionAvailable: true,
				recognizerService: "com.google/voicesearch",
				languageTag: "zh-CN",
				deviceLocale: "zh-CN",
				sdkInt: 34,
			},
		}),
		diagnosticBody({
			diagnostics: {
				recognitionAvailable: true,
				recognizerService: "com.google.android.googlequicksearchbox",
				languageTag: "zh CN",
				deviceLocale: "zh-CN",
				sdkInt: 34,
			},
		}),
		diagnosticBody({
			diagnostics: {
				recognitionAvailable: "yes",
				recognizerService: "com.google.android.googlequicksearchbox",
				languageTag: "zh-CN",
				deviceLocale: "zh-CN",
				sdkInt: 34,
			},
		}),
		diagnosticBody({
			diagnostics: {
				recognitionAvailable: true,
				recognizerService: "com.google.android.googlequicksearchbox",
				languageTag: "zh-CN",
				deviceLocale: "zh-CN",
				sdkInt: 99999,
			},
		}),
	];
	try {
		for (const body of cases) {
			const res = await call(h.route, {
				url: "/m/api/voice/diagnostics",
				method: "POST",
				body,
			});
			assert.equal(res.status, 400, JSON.stringify(body));
			assert.equal(res.body.error, "invalid-diagnostic");
		}
		// 非 JSON / 非对象。
		for (const raw of ["{", "null", "[]", "\"x\""]) {
			const res = await call(h.route, {
				url: "/m/api/voice/diagnostics",
				method: "POST",
				raw,
			});
			assert.equal(res.status, 400, raw);
		}
		assert.equal(h.logs.some((entry) => entry.includes("voice-diagnostic")), false);
	} finally { h.clean(); }
});

test("限流：2s 内第二条 → 429 + retry-after；窗口内最多 10 条", async () => {
	const h = createHarness();
	const realNow = Date.now;
	let now = 1_000_000;
	Date.now = () => now;
	try {
		const post = () => call(h.route, {
			url: "/m/api/voice/diagnostics",
			method: "POST",
			body: diagnosticBody(),
		});
		let res = await post();
		assert.equal(res.status, 200);
		now += 500;
		res = await post();
		assert.equal(res.status, 429);
		assert.equal(res.body.error, "diagnostic-rate-limited");
		assert.ok(Number(res.headers["retry-after"]) >= 1);

		// 以 2s 间隔发到窗口上限（首条 + 9 条 = 10）。
		for (let i = 0; i < 9; i += 1) {
			now += 2_000;
			res = await post();
			assert.equal(res.status, 200, `第 ${i + 2} 条应被接受`);
		}
		now += 2_000;
		res = await post();
		assert.equal(res.status, 429, "第 11 条必须被窗口限流");
		assert.equal(
			h.logs.filter((entry) => entry.includes("voice-diagnostic")).length,
			10,
		);
	} finally {
		Date.now = realNow;
		h.clean();
	}
});

test("bootstrap 声明 voiceDiagnostics 能力位", async () => {
	const h = createHarness();
	try {
		const res = await call(h.route, { url: "/m/api/bootstrap" });
		assert.equal(res.status, 200);
		assert.deepEqual(res.body.capabilities.voiceDiagnostics, { version: 1, supported: true });
	} finally { h.clean(); }
});

test("纯函数：validator 只接受白名单；formatter 不放大任何字段", () => {
	const ok = validateVoiceDiagnostic(diagnosticBody());
	assert.equal(ok.ok, true);
	assert.equal(ok.value.diagnostics.recognizerService, "com.google.android.googlequicksearchbox");

	const formatted = formatVoiceDiagnostic(ok.value);
	assert.equal(
		formatted,
		"method=system reason=audio code=5 at=2026-12-02T17:00:00.000Z recognitionAvailable=true " +
			"service=com.google.android.googlequicksearchbox language=zh-CN locale=zh-CN sdk=34",
	);

	// errorCode=null 也合法（后台取消/无 numeric code）。
	const noCode = validateVoiceDiagnostic(diagnosticBody({ errorCode: null, diagnostics: undefined }));
	assert.equal(noCode.ok, true);
	assert.equal(formatVoiceDiagnostic(noCode.value), "method=system reason=audio code=null at=2026-12-02T17:00:00.000Z");

	// 未知键整条拒绝（不做宽容解析）。
	assert.equal(validateVoiceDiagnostic(diagnosticBody({ extra: 1 })).ok, false);
	assert.equal(validateVoiceDiagnostic(null).ok, false);
});

test("纯函数：限流窗口/最小间隔", () => {
	const state = { windowStart: 0, count: 0, lastAt: 0 };
	let decision = voiceDiagnosticRateDecision(state, 1_000);
	assert.equal(decision.allowed, true);
	decision = voiceDiagnosticRateDecision(state, 1_500);
	assert.equal(decision.allowed, false);
	decision = voiceDiagnosticRateDecision(state, 3_000);
	assert.equal(decision.allowed, true);
	for (let i = 0; i < 8; i += 1) {
		decision = voiceDiagnosticRateDecision(state, 3_000 + (i + 1) * 2_000);
		assert.equal(decision.allowed, true);
	}
	decision = voiceDiagnosticRateDecision(state, 3_000 + 9 * 2_000);
	assert.equal(decision.allowed, false);
	assert.ok(decision.retryAfterSeconds >= 1);
	// 窗口过期后恢复。
	decision = voiceDiagnosticRateDecision(state, 3_000 + 60_000);
	assert.equal(decision.allowed, true);
});
