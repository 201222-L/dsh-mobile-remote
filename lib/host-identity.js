import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// One opaque installation label per DSH home. It never replaces authentication.
export function installationId(home = process.env.DSH_HOME || join(homedir(), ".dsh")) {
	const dir = join(home, "mobile-remote");
	const filename = join(dir, "installation-id");
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		try {
			writeFileSync(filename, randomUUID(), { flag: "wx", mode: 0o600 });
		} catch (err) {
			if (err?.code !== "EEXIST") return "";
		}
		const id = readFileSync(filename, "utf8").trim();
		return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) ? id : "";
	} catch {
		return ""; // Read-only homes use the mobile profile's legacy identity.
	}
}
