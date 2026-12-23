import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installationId } from "../lib/host-identity.js";

test("opaque mobile installation label persists, isolates homes and rejects damaged files", t => {
	const home = mkdtempSync(join(tmpdir(), "mobile-host-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const id = installationId(home);
	assert.equal(id.length, 36);
	assert.equal(installationId(home), id);
	assert.notEqual(installationId(join(home, "other")), id);
	writeFileSync(join(home, "mobile-remote", "installation-id"), "invalid");
	assert.equal(installationId(home), "");
});
