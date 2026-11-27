// Upstream: stale upstream fail-soft (#161) and Git tag listing (#159).
//
// Both cases are provider-level: they exercise the bundled Git provider and the
// read service against a real temporary repository, not a mock, so a regression
// in argv shape or rev-list handling surfaces here.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createBundledGitReadProvider } from "../lib/git-read-bundled-provider.js";
import { createGitReadService } from "../lib/git-read-service.js";

/** Build a read service over an already-constructed provider or a bare object. */
function serviceFor(root, provider) {
  const ctx = {
    get(name) {
      if (name === "workspaceRegistry") return { list: () => [{ path: root }] };
      if (name === "sessions") return { get: () => ({ header: { cwd: root } }) };
      return undefined;
    },
  };
  return createGitReadService(ctx, { bundledProvider: provider });
}


function git(root, ...args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function subprocess() {
  return {
    spawn({ argv, cwd, env, signal }) {
      const childEnv = { ...process.env };
      for (const [key, value] of Object.entries(env ?? {})) {
        if (value === undefined) delete childEnv[key];
        else childEnv[key] = String(value);
      }
      const child = spawn(argv[0], argv.slice(1), { cwd, env: childEnv });
      signal?.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      return {
        done: new Promise((resolve) => child.on("close", (exitCode) => resolve({ exitCode }))),
        collected: {
          stdout: { readFrom: async () => ({ text: stdout, lossy: false }) },
          stderr: { readFrom: async () => ({ text: stderr, lossy: false }) },
        },
      };
    },
  };
}

function providerFor(root) {
  return createBundledGitReadProvider({
    subprocess: subprocess(),
    get(name) {
      if (name === "workspaceRegistry") return { list: () => [{ path: root }] };
      return undefined;
    },
  });
}

function fixture(root) {
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Alice");
  git(root, "config", "user.email", "alice@example.test");
  // `%(upstream:short)` only resolves when a remote's fetch refspec is
  // configured, so a fixture without `origin` would silently report no upstream.
  git(root, "remote", "add", "origin", "https://example.invalid/repo.git");
  writeFileSync(join(root, "tracked.txt"), "tracked\n");
  git(root, "add", "tracked.txt");
  git(root, "commit", "-qm", "initial");
}

// ── #161: a branch whose upstream remote ref no longer exists ──────────────

test("branches(): a stale upstream degrades that row instead of failing the listing", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-stale-upstream-"));
  try {
    fixture(root);
    // Create a real tracking branch, then delete the remote ref it tracks so
    // for-each-ref still prints upstream:short while rev-list must fail.
    // Reproduce the real condition: branch.<name>.remote/merge still point at a
    // remote that no longer exists, so for-each-ref prints upstream:short while
    // rev-list fails. Writing the config directly is how this state arises in
    // practice (a pruned/deleted remote branch), and avoids `--track` refusing
    // to record a start point that is not currently a branch.
    git(root, "branch", "feature-stale");
    git(root, "config", "branch.feature-stale.remote", "origin");
    git(root, "config", "branch.feature-stale.merge", "refs/heads/main");

    const provider = providerFor(root);
    // The whole listing must still succeed: one stale branch cannot break it.
    const rows = await provider.branches(root);
    const stale = rows.find((row) => row.name === "refs/heads/feature-stale");
    assert.ok(stale, "the branch itself must still be listed");
    assert.equal(stale.tracking, null, "stale upstream must degrade tracking to null");
    assert.equal(stale.ahead, 0);
    assert.equal(stale.behind, 0);

    // A healthy tracking branch in the same repository keeps working.
    git(root, "update-ref", "refs/remotes/origin/healthy", git(root, "rev-parse", "HEAD"));
    git(root, "branch", "feature-healthy");
    git(root, "config", "branch.feature-healthy.remote", "origin");
    git(root, "config", "branch.feature-healthy.merge", "refs/heads/healthy");
    const after = await providerFor(root).branches(root);
    const healthy = after.find((row) => row.name === "refs/heads/feature-healthy");
    assert.equal(healthy.tracking, "refs/remotes/origin/healthy", "healthy tracking must be preserved");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("read service branches(): stale upstream does not surface git-command-failed", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-stale-service-"));
  try {
    fixture(root);
    // Reproduce the real condition: branch.<name>.remote/merge still point at a
    // remote that no longer exists, so for-each-ref prints upstream:short while
    // rev-list fails. Writing the config directly is how this state arises in
    // practice (a pruned/deleted remote branch), and avoids `--track` refusing
    // to record a start point that is not currently a branch.
    git(root, "branch", "feature-stale");
    git(root, "config", "branch.feature-stale.remote", "origin");
    git(root, "config", "branch.feature-stale.merge", "refs/heads/main");

    const service = serviceFor(root, providerFor(root));
    const repository = await service.repositoryForSession("session-stale");
    const result = await service.branches("session-stale", repository.repositoryId);
    const stale = result.branches.find((row) => row.displayName === "feature-stale");
    assert.ok(stale, "branch must be present");
    assert.equal(stale.tracking, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── #159: tag listing ──────────────────────────────────────────────────────

test("tags(): lightweight and annotated tags are listed with their commit targets", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-tags-"));
  try {
    fixture(root);
    const head = git(root, "rev-parse", "HEAD");
    git(root, "tag", "v1.0.0");                        // lightweight → the commit itself
    git(root, "tag", "-a", "v1.1.0", "-m", "release 1.1"); // annotated → peeled to the commit

    const service = serviceFor(root, providerFor(root));
    const repository = await service.repositoryForSession("session-tags");
    const result = await service.tags("session-tags", repository.repositoryId);

    const names = result.tags.map((tag) => tag.shortName);
    assert.deepEqual(names, ["v1.0.0", "v1.1.0"], "tags are sorted by full name");

    const light = result.tags.find((tag) => tag.shortName === "v1.0.0");
    assert.equal(light.annotated, false);
    assert.equal(light.targetOid, head, "lightweight tag targets the commit directly");

    const annotated = result.tags.find((tag) => tag.shortName === "v1.1.0");
    assert.equal(annotated.annotated, true);
    assert.equal(annotated.targetOid, head, "annotated tag peels to the commit");
    assert.equal(annotated.refOid === head, false, "annotated tag's own oid is the tag object, not the commit");
    assert.equal(annotated.peeled, true);
    assert.equal(result.truncated, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tags(): the capability flag follows whether the provider implements refs()", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-tags-cap-"));
  try {
    fixture(root);
    const withRefs = serviceFor(root, providerFor(root));
    const repo = await withRefs.repositoryForSession("s");
    const caps = await withRefs.capabilitiesForSession("s");
    assert.equal(caps.features.tags, true, "provider implements refs() → tags advertised");

    // A provider without refs() must not advertise the flag, and the endpoint
    // must refuse with provider-incompatible rather than throwing.
    const minimal = {
      async repositoryRoot() { return root; },
      async branches() { return []; },
    };
    const withoutRefs = serviceFor(root, minimal);
    const repo2 = await withoutRefs.repositoryForSession("s");
    const caps2 = await withoutRefs.capabilitiesForSession("s");
    assert.equal(caps2.features.tags, false, "no refs() → tags not advertised");
    await assert.rejects(
      () => withoutRefs.tags("s", repo2.repositoryId),
      (error) => error?.code === "provider-incompatible",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
