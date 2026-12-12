// issue #94：只读图片字节端点 GET /m/api/workspace-image。
//
// 安全边界：只允许当前会话 cwd（且属于 workspaceRegistry 登记工作区）内的普通图片；
// realpath + 前缀校验拒绝 .. / symlink / 任意绝对路径；扩展名+magic；字节/像素限制；
// 错误不泄露主机路径；ETag/304；HEAD。

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, openVerifiedWorkspaceImage, resolveSupportedImageType } from "../lib/index.js";

const CONFIG = {
	path: "/m", authToken: "1234567890123456", cookieName: "dsh_mobile_token",
	trustedHosts: [], sessionTtlMs: 60_000, rechargeUrl: "https://example.test/top-up",
	maxConnections: 4, pushUrls: [], pushCooldownMs: 1, doneGraceMs: 1,
	pushContent: "minimal", rateLimit: {}, lanBridge: { enabled: false, port: 3080, host: "127.0.0.1" },
	approvalMode: "mobile",
};

// 1x1 PNG（带合法 CRC），用于真实解码前嗅探/尺寸路径。
// 真实 fd 校验依赖 Linux /proc/self/fd + O_NOFOLLOW；Windows/macOS 端点在
// open 前 fail-closed 501。平台无关的注入 fs 用例仍全平台运行。
const LINUX_FD_VERIFICATION = process.platform === "linux";

// 端点级 200/415 断言必须真的读到字节，也就必须通过上面的 fd 校验；非 Linux 端点
// 在 open 之前就 501（平台契约，不得伪造 200），这些断言在那里没有可执行对象。
// 因此显式带理由跳过，而不是静默 `return`——审查者一眼能看出「不是删了覆盖」：
// 判定逻辑本身由文件末尾 `resolveSupportedImageType` 用例在**所有平台**覆盖，
// Linux 上的 200 正例 / 415 负例也一条不少地继续运行。
const LINUX_HTTP_IMAGE_SKIP = LINUX_FD_VERIFICATION
	? false
	: "非 Linux：GET /workspace-image 按设计 501 image-verification-unavailable（依赖 O_NOFOLLOW + /proc/self/fd），"
		+ "端点级的 content-type=200 与字节级 415 断言无执行对象；判定逻辑见末尾 resolveSupportedImageType 跨平台用例";

const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAF9Z2ZkAAAAASUVORK5CYII=",
	"base64",
);
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);

/**
 * 供扩展名/内容不符用例使用：**尺寸可解析**的最小 JPEG（4×3）。
 *
 * `JPEG_HEAD` 只够 magic 嗅探，解析不出 SOF 尺寸；旧测试靠它验证"嗅探不符即 415"，
 * 那种 case 在放宽后会落到"尺寸解析失败"分支，测不到真正想测的东西。
 * 这里按宿主 `imageDimensions` 的偏移口径构造：APP0(len 16) → SOF0(len 11, h@+5, w@+7)。
 */
function parsableJpeg(width = 4, height = 3) {
	const app0Length = 16;
	const app0 = Buffer.alloc(2 + app0Length);
	app0[0] = 0xff; app0[1] = 0xe0; app0.writeUInt16BE(app0Length, 2);
	const sof = Buffer.alloc(2 + 2 + 11);
	sof[0] = 0xff; sof[1] = 0xc0; sof.writeUInt16BE(11, 2);
	sof[5] = 8; sof.writeUInt16BE(height, 5); sof.writeUInt16BE(width, 7);
	sof[9] = 1; sof[10] = 1; sof[11] = 0x11; sof[12] = 0;
	return Buffer.concat([
		Buffer.from([0xff, 0xd8]),
		app0,
		sof,
		Buffer.alloc(8),
		Buffer.from([0xff, 0xd9]),
	]);
}

class FakeResponse extends EventEmitter {
	constructor() { super(); this.headersSent = false; this.chunks = []; }
	writeHead(statusCode, headers = {}) { this.statusCode = statusCode; this.headers = headers; this.headersSent = true; }
	write(chunk) { this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); return true; }
	end(chunk = "") { if (chunk !== "") this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); this.emit("finish"); }
	destroy() { this.destroyed = true; this.emit("close"); }
}
class FakeRequest extends EventEmitter {
	constructor(url, method = "GET", headers = {}) {
		super(); this.url = url; this.method = method;
		this.headers = { host: "127.0.0.1", "x-mobile-token": CONFIG.authToken, ...headers };
		this.socket = { remoteAddress: "127.0.0.1" };
	}
}

function harness({ cwd, registered = true, consentTtlMs } = {}) {
	const routes = [];
	const session = { id: "s1", header: { cwd } };
	const services = new Map([
		["sessions", { get: (id) => (id === "s1" || id === "s2") ? session : undefined }],
		["workspaceRegistry", { list: () => registered ? [{ path: cwd }] : [] }],
	]);
	const serviceValues = new Map();
	if (consentTtlMs !== undefined) serviceValues.set("workspaceImageConsentTtlMs", consentTtlMs);
	const ctx = {
		webServer: { host: "127.0.0.1", port: 43140, register(spec) { routes.push(spec); return () => {}; } },
		logger: { warn() {}, info() {} },
		get(name) { return serviceValues.get(name) ?? services.get(name); },
		provide(name, value) { services.set(name, value); },
		on() { return () => {}; },
		effect(cb) { const d = cb?.(); return typeof d === "function" ? d : () => {}; },
		inject() {},
	};
	const dispose = apply(ctx, CONFIG);
	return {
		route: routes.find((r) => r.path === "/m/api").handler,
		clean() { dispose?.(); },
	};
}

async function request(route, query, { method = "GET", headers = {}, body = null, path = "/m/api/workspace-image" } = {}) {
	const requestHeaders = { ...headers };
	if (body !== null) requestHeaders["content-length"] = String(Buffer.byteLength(body));
	const req = new FakeRequest(`${path}?${query}`, method, requestHeaders);
	const res = new FakeResponse();
	const finished = new Promise((resolve) => res.once("finish", resolve));
	route(req, res);
	if (body !== null) {
		process.nextTick(() => {
			req.emit("data", Buffer.from(body));
			req.emit("end");
		});
	}
	await finished;
	let json = null;
	try { json = JSON.parse(Buffer.concat(res.chunks).toString("utf8")); } catch {}
	return { status: res.statusCode, headers: res.headers ?? {}, bytes: Buffer.concat(res.chunks), json };
}

function workspace() {
	const root = mkdtempSync(join(tmpdir(), "workspace-image-"));
	const cwd = join(root, "project");
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(cwd, "pic.png"), PNG_1X1);
	writeFileSync(join(cwd, "photo.jpg"), Buffer.concat([JPEG_HEAD, Buffer.alloc(64)]));
	writeFileSync(join(cwd, "fake.png"), Buffer.from("not an image"));
	writeFileSync(join(cwd, "note.txt"), "hello");
	writeFileSync(join(root, "outside.png"), PNG_1X1);
	return { root, cwd };
}

test("GET /workspace-image：合法 PNG（相对/绝对）→ 200 + 类型/缓存/ETag；HEAD/304", { skip: !LINUX_FD_VERIFICATION }, async () => {
	const { root, cwd } = workspace();
	const h = harness({ cwd });
	try {
		const rel = await request(h.route, `sessionId=s1&path=${encodeURIComponent("pic.png")}`);
		assert.equal(rel.status, 200);
		assert.equal(rel.headers["content-type"], "image/png");
		assert.equal(rel.headers["cache-control"], "private, max-age=86400");
		assert.ok(rel.headers.etag);
		assert.equal(rel.headers["x-content-type-options"], "nosniff");
		assert.deepEqual(rel.bytes, PNG_1X1);

		const absolute = await request(h.route, `sessionId=s1&path=${encodeURIComponent(join(cwd, "pic.png"))}`);
		assert.equal(absolute.status, 200);

		const head = await request(h.route, `sessionId=s1&path=${encodeURIComponent("pic.png")}`, { method: "HEAD" });
		assert.equal(head.status, 200);
		assert.equal(head.bytes.length, 0);
		assert.equal(head.headers["content-length"], String(PNG_1X1.length));

		const cached = await request(h.route, `sessionId=s1&path=${encodeURIComponent("pic.png")}`, { headers: { "if-none-match": rel.headers.etag } });
		assert.equal(cached.status, 304);
		assert.equal(cached.bytes.length, 0);
	} finally { rmSync(root, { recursive: true, force: true }); h.clean(); }
});

test("GET /workspace-image：目录逃逸 / 绝对路径越界 / symlink 逃逸 → 403", { skip: !LINUX_FD_VERIFICATION }, async () => {
	const { root, cwd } = workspace();
	const h = harness({ cwd });
	try {
		for (const path of ["../outside.png", join(root, "outside.png"), "sub/../../outside.png"]) {
			const res = await request(h.route, `sessionId=s1&path=${encodeURIComponent(path)}`);
			assert.equal(res.status, 403, path);
			assert.equal(res.json.error, "consent-required");
			assert.ok(!JSON.stringify(res.json).includes(root), "错误不得泄露主机路径");
		}
		mkdirSync(join(cwd, "linkdir"), { recursive: true });
		symlinkSync(join(root, "outside.png"), join(cwd, "linkdir", "escape.png"));
		const symlink = await request(h.route, `sessionId=s1&path=${encodeURIComponent("linkdir/escape.png")}`);
		assert.equal(symlink.status, 403);
	} finally { rmSync(root, { recursive: true, force: true }); h.clean(); }
});

test("GET /workspace-image：非图片/扩展名与 magic 不符 → 415；缺文件/会话 → 4xx", { skip: !LINUX_FD_VERIFICATION }, async () => {
	const { root, cwd } = workspace();
	const h = harness({ cwd });
	try {
		const txt = await request(h.route, `sessionId=s1&path=${encodeURIComponent("note.txt")}`);
		assert.equal(txt.status, 415);
		const fake = await request(h.route, `sessionId=s1&path=${encodeURIComponent("fake.png")}`);
		assert.equal(fake.status, 415);
		const missing = await request(h.route, `sessionId=s1&path=${encodeURIComponent("none.png")}`);
		assert.equal(missing.status, 404);
		const noSession = await request(h.route, `sessionId=nope&path=${encodeURIComponent("pic.png")}`);
		assert.equal(noSession.status, 404);
		const noPath = await request(h.route, "sessionId=s1");
		assert.equal(noPath.status, 400);
		const post = await request(h.route, `sessionId=s1&path=${encodeURIComponent("pic.png")}`, { method: "POST" });
		assert.equal(post.status, 405);
	} finally { rmSync(root, { recursive: true, force: true }); h.clean(); }
});

test("GET /workspace-image：字节/像素/工作区授权限制", { skip: !LINUX_FD_VERIFICATION }, async () => {
	const { root, cwd } = workspace();
	const h = harness({ cwd });
	try {
		// 字节超限：PNG 头 + 8MB 零，stat 阶段即 413。
		const oversized = Buffer.concat([PNG_1X1, Buffer.alloc(8 * 1024 * 1024)]);
		writeFileSync(join(cwd, "big.png"), oversized);
		const big = await request(h.route, `sessionId=s1&path=${encodeURIComponent("big.png")}`);
		assert.equal(big.status, 413);
		assert.equal(big.json.error, "image-too-large");

		// 像素超限：PNG IHDR 宽 9000 > 8192。
		const huge = Buffer.from(PNG_1X1);
		huge.writeUInt32BE(9000, 16);
		writeFileSync(join(cwd, "huge.png"), huge);
		const pix = await request(h.route, `sessionId=s1&path=${encodeURIComponent("huge.png")}`);
		assert.equal(pix.status, 413);

		// cwd 未登记为工作区 → 403。
		const denied = harness({ cwd, registered: false });
		try {
			const res = await request(denied.route, `sessionId=s1&path=${encodeURIComponent("pic.png")}`);
			assert.equal(res.status, 403);
			assert.equal(res.json.error, "workspace-not-authorized");
		} finally { denied.clean(); }
	} finally { rmSync(root, { recursive: true, force: true }); h.clean(); }
});

/** 可注入 fs 的确定性竞态测试（不依赖真实时间窗）。 */
function fakeFs({
	platform = "linux",
	hasProc = true,
	hasNoFollow = true,
	openError = null,
	stat = { file: true, size: PNG_1X1.length },
	actualPath = "/ws/project/pic.png",
	readlinkError = null,
	read = null,
	closed = [],
	opened = [],
} = {}) {
	return {
		closed,
		opened,
		existsSync: () => hasProc,
		constants: {
			O_RDONLY: 0,
			...(hasNoFollow ? { O_NOFOLLOW: 1 } : {}),
			O_NONBLOCK: 2,
		},
		openSync: (path) => {
			opened.push(path);
			if (openError) throw openError;
			return 7;
		},
		fstatSync: () => ({ isFile: () => stat.file, size: stat.size }),
		readlinkSync: () => {
			if (readlinkError) throw readlinkError;
			return actualPath;
		},
		readSync: (fd, buf, off, len) => {
			if (read) return read(fd, buf, off, len);
			const source = PNG_1X1;
			const take = Math.min(len, source.length - off);
			if (take <= 0) return 0;
			source.copy(buf, off, off, off + take);
			return take;
		},
		closeSync: (fd) => closed.push(fd),
		platform,
	};
}

function verify(fs, overrides = {}) {
	return openVerifiedWorkspaceImage({
		candidateLex: "/ws/project/pic.png",
		cwdReal: "/ws/project",
		workspaceRoots: ["/ws"],
		expectedType: "image/png",
		fs,
		platform: fs.platform,
		...overrides,
	});
}

test("openVerifiedWorkspaceImage：非 Linux / 无 O_NOFOLLOW / 无 procfs → 501 且不 open", () => {
	for (const fs of [
		fakeFs({ platform: "darwin" }),
		fakeFs({ hasNoFollow: false }),
		fakeFs({ hasProc: false }),
	]) {
		const result = verify(fs);
		assert.equal(result.status, 501);
		assert.equal(result.code, "image-verification-unavailable");
		assert.deepEqual(fs.opened, [], "不可验证时不得 open/读取路径");
	}
});

test("openVerifiedWorkspaceImage：open 后换链（中间目录/末级）→ 403，且 fd 必关", () => {
	const swapped = fakeFs({ actualPath: "/ws/elsewhere/pic.png" });
	const r1 = verify(swapped);
	assert.equal(r1.status, 403);
	assert.deepEqual(swapped.closed, [7], "失败路径也必须 close(fd)");

	const symlinkSwapped = fakeFs({
		openError: Object.assign(new Error("too many links"), { code: "ELOOP" }),
	});
	const r2 = verify(symlinkSwapped);
	assert.equal(r2.status, 403);
	assert.deepEqual(symlinkSwapped.closed, [], "open 失败无 fd 可关");

	const wrongExt = fakeFs({ actualPath: "/ws/project/pic.jpg" });
	const r3 = verify(wrongExt);
	assert.equal(r3.status, 403);
	assert.deepEqual(wrongExt.closed, [7]);
});

test("openVerifiedWorkspaceImage：FIFO/目录/device、空/超大、readlink 失败、读空都 fail-closed", () => {
	const fifo = fakeFs({ stat: { file: false, size: 10 } });
	assert.equal(verify(fifo).status, 404);
	assert.deepEqual(fifo.closed, [7]);

	const empty = fakeFs({ stat: { file: true, size: 0 } });
	assert.equal(verify(empty).status, 404);
	assert.deepEqual(empty.closed, [7]);

	const huge = fakeFs({ stat: { file: true, size: 8 * 1024 * 1024 + 1 } });
	assert.equal(verify(huge).status, 413);
	assert.deepEqual(huge.closed, [7]);

	const noProcFd = fakeFs({ readlinkError: new Error("no /proc fd") });
	assert.equal(verify(noProcFd).status, 501);
	assert.deepEqual(noProcFd.closed, [7]);

	const zeroRead = fakeFs({ read: () => 0 });
	assert.equal(verify(zeroRead).status, 404);
	assert.deepEqual(zeroRead.closed, [7]);
});

test("openVerifiedWorkspaceImage：成功读满 bytes 并 close；不在登记工作区 → 403", () => {
	const fs = fakeFs();
	const result = verify(fs);
	assert.equal(result.ok, true);
	assert.deepEqual(result.bytes, PNG_1X1);
	assert.deepEqual(fs.closed, [7]);
	assert.deepEqual(fs.opened, ["/ws/project/pic.png"]);

	const outside = fakeFs({ actualPath: "/other/project/pic.png" });
	assert.equal(verify(outside).status, 403);
	assert.deepEqual(outside.closed, [7]);
});


test("issue #98：工作区外无 consent → consent-required；once 授权后 200，换文件/换会话/伪造失效", { skip: !LINUX_FD_VERIFICATION }, async () => {
	const { root, cwd } = workspace();
	const h = harness({ cwd });
	try {
		const outside = encodeURIComponent(join(root, "outside.png"));
		const noConsent = await request(h.route, `sessionId=s1&path=${outside}`);
		assert.equal(noConsent.status, 403);
		assert.equal(noConsent.json.error, "consent-required");

		const issued = await request(
			h.route,
			"",
			{ method: "POST", path: "/m/api/workspace-image/consent", body: JSON.stringify({ sessionId: "s1", path: join(root, "outside.png"), scope: "once" }) },
		);
		assert.equal(issued.status, 200, JSON.stringify(issued.json));
		assert.ok(issued.json.consentId);
		assert.equal(issued.json.scope, "once");
		const consentId = issued.json.consentId;

		const ok = await request(h.route, `sessionId=s1&path=${outside}&consentId=${encodeURIComponent(consentId)}`);
		assert.equal(ok.status, 200);
		assert.deepEqual(ok.bytes, PNG_1X1);

		writeFileSync(join(root, "outside2.png"), PNG_1X1);
		const other = await request(h.route, `sessionId=s1&path=${encodeURIComponent(join(root, "outside2.png"))}&consentId=${encodeURIComponent(consentId)}`);
		assert.equal(other.status, 403);
		assert.equal(other.json.error, "consent-invalid");

		const otherSession = await request(h.route, `sessionId=s2&path=${outside}&consentId=${encodeURIComponent(consentId)}`);
		assert.equal(otherSession.status, 403);
		assert.equal(otherSession.json.error, "consent-invalid");

		const forged = await request(h.route, `sessionId=s1&path=${outside}&consentId=forged-token`);
		assert.equal(forged.status, 403);
		assert.equal(forged.json.error, "consent-invalid");
	} finally { rmSync(root, { recursive: true, force: true }); h.clean(); }
});

test("issue #98：session-directory 只授权图片所在目录；根目录/工作区根拒绝；过期失效", { skip: !LINUX_FD_VERIFICATION }, async () => {
	const { root, cwd } = workspace();
	const h = harness({ cwd, consentTtlMs: 60 });
	try {
		mkdirSync(join(root, "extras"), { recursive: true });
		writeFileSync(join(root, "extras", "a.png"), PNG_1X1);
		writeFileSync(join(root, "extras", "b.png"), PNG_1X1);
		mkdirSync(join(root, "extras", "nested"), { recursive: true });
		writeFileSync(join(root, "extras", "nested", "c.png"), PNG_1X1);

		const issued = await request(
			h.route,
			"",
			{ method: "POST", path: "/m/api/workspace-image/consent", body: JSON.stringify({ sessionId: "s1", path: join(root, "extras", "a.png"), scope: "session-directory" }) },
		);
		assert.equal(issued.status, 200, JSON.stringify(issued.json));
		const consentId = issued.json.consentId;
		const get = (p) => request(h.route, `sessionId=s1&path=${encodeURIComponent(p)}&consentId=${encodeURIComponent(consentId)}`);
		assert.equal((await get(join(root, "extras", "a.png"))).status, 200);
		assert.equal((await get(join(root, "extras", "b.png"))).status, 200);
		const nested = await get(join(root, "extras", "nested", "c.png"));
		assert.equal(nested.status, 403);
		assert.equal(nested.json.error, "consent-invalid");

		// 目录=工作区根（cwd）或 home 根不可授权。
		const rootDir = await request(
			h.route,
			"",
			{ method: "POST", path: "/m/api/workspace-image/consent", body: JSON.stringify({ sessionId: "s1", path: join(cwd, "pic.png"), scope: "session-directory" }) },
		);
		assert.equal(rootDir.status, 403);
		assert.equal(rootDir.json.error, "consent-root-not-allowed");

		await new Promise((r) => setTimeout(r, 80));
		const expired = await get(join(root, "extras", "b.png"));
		assert.equal(expired.status, 403);
		assert.equal(expired.json.error, "consent-invalid");
	} finally { rmSync(root, { recursive: true, force: true }); h.clean(); }
});

test("issue #98：consent 不绕过类型/大小/像素限制；HEAD 复用授权；工作区内仍无需 consent", { skip: !LINUX_FD_VERIFICATION }, async () => {
	const { root, cwd } = workspace();
	const h = harness({ cwd });
	try {
		const bad = await request(
			h.route,
			"",
			{ method: "POST", path: "/m/api/workspace-image/consent", body: JSON.stringify({ sessionId: "s1", path: join(cwd, "fake.png"), scope: "once" }) },
		);
		assert.equal(bad.status, 415);
		const txt = await request(
			h.route,
			"",
			{ method: "POST", path: "/m/api/workspace-image/consent", body: JSON.stringify({ sessionId: "s1", path: join(cwd, "note.txt"), scope: "once" }) },
		);
		assert.equal(txt.status, 415);
		const noSession = await request(
			h.route,
			"",
			{ method: "POST", path: "/m/api/workspace-image/consent", body: JSON.stringify({ sessionId: "nope", path: join(root, "outside.png"), scope: "once" }) },
		);
		assert.equal(noSession.status, 404);

		// P3：末级 symlink 在 consent 阶段就拒绝，避免授权后 GET 永远 403。
		const link = join(root, "link.png");
		symlinkSync(join(root, "outside.png"), link);
		const symlinkConsent = await request(
			h.route,
			"",
			{ method: "POST", path: "/m/api/workspace-image/consent", body: JSON.stringify({ sessionId: "s1", path: link, scope: "once" }) },
		);
		assert.equal(symlinkConsent.status, 415);
		assert.equal(symlinkConsent.json.error, "unsupported-image-symlink");

		const issued = await request(
			h.route,
			"",
			{ method: "POST", path: "/m/api/workspace-image/consent", body: JSON.stringify({ sessionId: "s1", path: join(root, "outside.png"), scope: "once" }) },
		);
		const consentId = issued.json.consentId;
		const head = await request(h.route, `sessionId=s1&path=${encodeURIComponent(join(root, "outside.png"))}&consentId=${encodeURIComponent(consentId)}`, { method: "HEAD" });
		assert.equal(head.status, 200);
		assert.equal(head.bytes.length, 0);

		// 旧行为回归：cwd 内图片不带 consent 仍然 200。
		const inside = await request(h.route, `sessionId=s1&path=${encodeURIComponent("pic.png")}`);
		assert.equal(inside.status, 200);
	} finally { rmSync(root, { recursive: true, force: true }); h.clean(); }
});

test("非 Linux：GET /workspace-image 501 image-verification-unavailable（平台门禁，不伪造 200）", { skip: LINUX_FD_VERIFICATION }, async () => {
	const { root, cwd } = workspace();
	const h = harness({ cwd });
	try {
		const res = await request(h.route, `sessionId=s1&path=${encodeURIComponent("pic.png")}`);
		assert.equal(res.status, 501);
		assert.equal(res.json.error, "image-verification-unavailable");
		assert.equal(JSON.stringify(res.json).includes(root), false, "错误不得泄露主机路径");
	} finally { rmSync(root, { recursive: true, force: true }); h.clean(); }
});

// ── 扩展名与内容不符的受支持图片 ─────────────────────────────────────────────
//
// magic 嗅探的目的就是不信任扩展名。日常里 `.png` 里装 JPEG 极常见（截图工具、
// 浏览器另存、下载重命名、IM 转存）。既已用 magic 确认是受支持图片，就不能再因为
// 扩展名不符而拒绝——但扩展名白名单与"嗅探必须成功"这两道安全边界一条不降。
test("内容嗅探：.png 装 JPEG / .jpg 装 PNG → 200 + 按内容声明类型（不 415）", { skip: LINUX_HTTP_IMAGE_SKIP }, async () => {
	const root = mkdtempSync(join(tmpdir(), "workspace-image-mismatch-"));
	const cwd = join(root, "project");
	mkdirSync(cwd, { recursive: true });
	const jpegBytes = parsableJpeg(4, 3);
	writeFileSync(join(cwd, "jpeg-as-png.png"), jpegBytes);
	writeFileSync(join(cwd, "png-as-jpg.jpg"), PNG_1X1);
	const h = harness({ cwd });
	try {
		const a = await request(h.route, `sessionId=s1&path=${encodeURIComponent("jpeg-as-png.png")}`);
		assert.equal(a.status, 200, JSON.stringify(a.json));
		assert.equal(a.headers["content-type"], "image/jpeg", "必须按 magic 嗅探值声明类型");
		assert.equal(a.headers["x-image-type-mismatch"], "true");
		assert.deepEqual(a.bytes, jpegBytes);

		const b = await request(h.route, `sessionId=s1&path=${encodeURIComponent("png-as-jpg.jpg")}`);
		assert.equal(b.status, 200, JSON.stringify(b.json));
		assert.equal(b.headers["content-type"], "image/png");
		assert.equal(b.headers["x-image-type-mismatch"], "true");

		// 类型一致时不带 mismatch 诊断头（不制造噪音）。
		writeFileSync(join(cwd, "real.png"), PNG_1X1);
		const c = await request(h.route, `sessionId=s1&path=${encodeURIComponent("real.png")}`);
		assert.equal(c.status, 200);
		assert.equal(c.headers["x-image-type-mismatch"], undefined);
	} finally { rmSync(root, { recursive: true, force: true }); h.clean(); }
});

test("负例：扩展名不在白名单 → 415（读字节之前就拒绝，全平台可跑）", async () => {
	// 放宽「扩展名与内容不符」后，白名单本身就是第一道安全边界：即便字节是真 PNG，
	// .svg/.heic/.avif 照旧拒绝。这条检查位于 fd 校验之前，所以非 Linux 也走得到。
	const root = mkdtempSync(join(tmpdir(), "workspace-image-ext-neg-"));
	const cwd = join(root, "project");
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(cwd, "real-as-svg.svg"), PNG_1X1);
	writeFileSync(join(cwd, "real-as-heic.heic"), PNG_1X1);
	writeFileSync(join(cwd, "real-as-avif.avif"), PNG_1X1);
	writeFileSync(join(cwd, "note.txt"), "hello");
	const h = harness({ cwd });
	try {
		for (const name of ["real-as-svg.svg", "real-as-heic.heic", "real-as-avif.avif", "note.txt"]) {
			const r = await request(h.route, `sessionId=s1&path=${encodeURIComponent(name)}`);
			assert.equal(r.status, 415, `${name} 必须被拒绝`);
			assert.equal(r.json.error, "unsupported-image-type");
		}
	} finally { rmSync(root, { recursive: true, force: true }); h.clean(); }
});

test("负例：嗅探不出图片 → 仍 415（安全边界不降；需读字节 → 仅 Linux）", { skip: LINUX_HTTP_IMAGE_SKIP }, async () => {
	const root = mkdtempSync(join(tmpdir(), "workspace-image-mismatch-neg-"));
	const cwd = join(root, "project");
	mkdirSync(cwd, { recursive: true });
	// 非图片内容改成 .png：嗅探失败，必须拒绝（不得因放宽而放行）。
	writeFileSync(join(cwd, "not-image.png"), Buffer.from("this is definitely not an image payload"));
	const h = harness({ cwd });
	try {
		const fake = await request(h.route, `sessionId=s1&path=${encodeURIComponent("not-image.png")}`);
		assert.equal(fake.status, 415);
		assert.equal(fake.json.error, "unsupported-image-type");
	} finally { rmSync(root, { recursive: true, force: true }); h.clean(); }
});

// ── 内容嗅探判定：跨平台单测（所有平台都运行）─────────────────────────────────
//
// 上面两条需要 fd 校验的端点用例在非 Linux 只能跳过（端点按设计 501），所以 PR #109
// 引入的判定逻辑在这里逐条覆盖：扩展名白名单 → magic 嗅探 → 「以内容为准」。
// 这是 Windows/macOS 上唯一能验证该逻辑的地方，删掉就等于非 Linux 平台零覆盖。
const GIF_1X1 = Buffer.concat([Buffer.from("GIF89a"), Buffer.from([1, 0, 1, 0, 0, 0, 0, 0])]);
const WEBP_1X1 = Buffer.concat([
	Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(8),
]);

test("resolveSupportedImageType：扩展名与内容不符 → 以内容为准 + mismatch 标记", () => {
	// 日常来源：截图工具 / 浏览器另存 / 下载重命名 / IM 转存。
	assert.deepEqual(resolveSupportedImageType(".png", parsableJpeg(4, 3)), { contentType: "image/jpeg", mismatch: true });
	assert.deepEqual(resolveSupportedImageType(".jpg", PNG_1X1), { contentType: "image/png", mismatch: true });
	assert.deepEqual(resolveSupportedImageType(".jpeg", PNG_1X1), { contentType: "image/png", mismatch: true });
	assert.deepEqual(resolveSupportedImageType(".png", GIF_1X1), { contentType: "image/gif", mismatch: true });
	assert.deepEqual(resolveSupportedImageType(".gif", WEBP_1X1), { contentType: "image/webp", mismatch: true });
});

test("resolveSupportedImageType：扩展名与内容一致 → 不带 mismatch（不制造噪音）", () => {
	for (const [extension, bytes, contentType] of [
		[".png", PNG_1X1, "image/png"],
		[".jpg", parsableJpeg(), "image/jpeg"],
		[".gif", GIF_1X1, "image/gif"],
		[".webp", WEBP_1X1, "image/webp"],
	]) {
		assert.deepEqual(resolveSupportedImageType(extension, bytes), { contentType, mismatch: false }, extension);
	}
});

test("resolveSupportedImageType：扩展名白名单外 → null（放宽不一致不放宽白名单）", () => {
	for (const extension of [".svg", ".heic", ".avif", ".txt", ""]) {
		assert.equal(resolveSupportedImageType(extension, PNG_1X1), null, `扩展名 ${extension || "(空)"} 必须被拒绝`);
	}
	// 大小写：调用方传的是服务端 extname().toLowerCase() 结果，非小写不入白名单。
	assert.equal(resolveSupportedImageType(".PNG", PNG_1X1), null);
});

test("resolveSupportedImageType：嗅探失败 / 过短 / 非 Buffer → null（magic 仍必须成功）", () => {
	assert.equal(resolveSupportedImageType(".png", Buffer.from("this is definitely not an image payload")), null);
	assert.equal(resolveSupportedImageType(".png", Buffer.alloc(0)), null);
	// 只够 PNG 签名（8 字节），不足嗅探器要求的 12 字节 → 判不出类型，必须拒绝。
	assert.equal(resolveSupportedImageType(".png", PNG_1X1.subarray(0, 8)), null);
	assert.equal(resolveSupportedImageType(".png", "not a buffer"), null);
});
