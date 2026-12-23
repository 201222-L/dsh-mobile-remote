// Resolve the path of the OPEN file, never re-open a pathname after authorization.
import { createRequire } from "node:module";
import { constants, openSync, closeSync, readSync, fstatSync } from "node:fs";
const require = createRequire(import.meta.url);

function windows(koffi) {
	const dll = koffi.load("kernel32.dll");
	const bind = (name, result, args) => dll.func("__stdcall", name, result, args);
	const open = bind("CreateFileW", "intptr_t", ["str16", "uint32", "uint32", "void *", "uint32", "uint32", "intptr_t"]);
	const close = bind("CloseHandle", "int", ["intptr_t"]);
	const kind = bind("GetFileType", "uint32", ["intptr_t"]);
	const info = bind("GetFileInformationByHandle", "int", ["intptr_t", "void *"]);
	const path = bind("GetFinalPathNameByHandleW", "uint32", ["intptr_t", "void *", "uint32", "uint32"]);
	const read = bind("ReadFile", "int", ["intptr_t", "void *", "uint32", "void *", "void *"]);
	const forbidden = () => Object.assign(new Error("unverified-image"), { code: "EACCES" });
	return {
		openSync(name) {
			// Local drives only. No UNC, device names, streams, or DOS path aliases.
			if (!/^[A-Za-z]:\\/.test(name) || /[:\0]/.test(name.slice(2))
				|| name.split("\\").some(part => /[ .]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw forbidden();
			// GENERIC_READ, SHARE_READ, OPEN_EXISTING, OPEN_REPARSE_POINT
			const h = open("\\\\?\\" + name, 0x80000000, 1, null, 3, 0x00200000, 0);
			if (h == -1) throw new Error("image-not-found");
			try {
				const meta = Buffer.alloc(52); // BY_HANDLE_FILE_INFORMATION
				if (kind(h) !== 1 || !info(h, meta) || (meta.readUInt32LE() & 0x410)) throw forbidden();
				return { h, size: meta.readUInt32LE(32) * 0x100000000 + meta.readUInt32LE(36) };
			} catch (err) {
				close(h);
				throw err;
			}
		},
		fstatSync: file => ({ size: file.size, isFile: () => true }),
		pathOf({ h }) {
			const buf = Buffer.alloc(65536);
			const n = path(h, buf, buf.length / 2, 0);
			if (!n || n >= buf.length / 2) throw forbidden();
			const full = buf.toString("utf16le", 0, n * 2);
			if (!/^\\\\\?\\[a-z]:\\/i.test(full) || full.slice(6).includes(":")) throw forbidden();
			return full.slice(4);
		},
		readSync({ h }, buf, offset, size) {
			const count = Buffer.alloc(4);
			if (!read(h, buf.subarray(offset), size, count, null)) throw new Error("read-failed");
			return count.readUInt32LE();
		},
		closeSync: ({ h }) => close(h),
	};
}

function macOS(koffi) {
	const fcntl = koffi.load("/usr/lib/libSystem.B.dylib").func("int fcntl(int fd, int cmd, ...)");
	if (constants.O_NOFOLLOW == null) return null;
	return {
		openSync: name => openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
		fstatSync, readSync, closeSync,
		pathOf(fd) {
			const out = Buffer.alloc(1024);
			if (fcntl(fd, 50 /* F_GETPATH */, "void *", out) !== 0 || out.indexOf(0) < 1) throw new Error("unverified-image");
			return new TextDecoder("utf-8", { fatal: true }).decode(out.subarray(0, out.indexOf(0)));
		},
	};
}

let native;
export function nativeImageHandles() {
	if (native !== undefined) return native;
	try {
		if (process.platform === "win32") return native = windows(require("koffi"));
		if (process.platform === "darwin") return native = macOS(require("koffi"));
	} catch { /* Optional binding unavailable. Never fall back to a path-only read. */ }
	return native = null;
}
