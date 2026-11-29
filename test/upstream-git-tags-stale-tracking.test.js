// Upstream: stale upstream fail-soft (#161) and Git tag listing (#159).
//
// Both cases are provider-level: they exercise the bundled Git provider and the
// read service against a real temporary repository, not a mock, so a regression
// in argv shape or rev-list handling surfaces here.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { apply } from "../lib/index.js";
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

// ── #161 contract: configuration shapes ───────────────────────────────────
//
// The discriminator is Git's own configuration, not a guess about stderr:
//   * remote+merge missing on either side → ordinary untracked branch (upstream
//     already reports no tracking info; it must keep doing so);
//   * both configured, %(upstream) resolves, show-ref --quiet = 0 → healthy;
//   * both configured, %(upstream) resolves, show-ref --quiet = 1 → the ref is
//     genuinely gone → that row degrades, the rest of the listing survives;
//   * everything else (unresolvable, corrupt, non-commit, race, probe timeout)
//     → fail loudly; 0/0 must never be fabricated.

const branchRow = (provider, root, name) => provider.branches(root)
  .then((rows) => rows.find((row) => row.name === `refs/heads/${name}`));

test("branches(): remote-only, merge-only and unconfigured branches stay untracked", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-cfg-shapes-"));
  try {
    fixture(root);
    const head = git(root, "rev-parse", "HEAD");
    git(root, "update-ref", "refs/remotes/origin/main", head);

    git(root, "branch", "remote-only");
    git(root, "config", "branch.remote-only.remote", "origin");

    git(root, "branch", "merge-only");
    git(root, "config", "branch.merge-only.merge", "refs/heads/main");

    git(root, "branch", "no-config");

    const provider = providerFor(root);
    const rows = await provider.branches(root);
    for (const name of ["remote-only", "merge-only", "no-config"]) {
      const row = rows.find((candidate) => candidate.name === `refs/heads/${name}`);
      assert.ok(row, `${name} must still be listed`);
      assert.equal(row.tracking, null, `${name}: no tracking information, like upstream`);
      assert.equal(row.ahead, 0);
      assert.equal(row.behind, 0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branches(): a healthy tracked branch keeps its full upstream ref and counts", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-cfg-healthy-"));
  try {
    fixture(root);
    const head = git(root, "rev-parse", "HEAD");
    git(root, "update-ref", "refs/remotes/origin/main", head);
    git(root, "branch", "healthy");
    git(root, "config", "branch.healthy.remote", "origin");
    git(root, "config", "branch.healthy.merge", "refs/heads/main");
    // Make the tracked ref point one commit BEHIND the branch so ahead is non-zero.
    git(root, "checkout", "-q", "healthy");
    writeFileSync(join(root, "ahead.txt"), "ahead\n");
    git(root, "add", "ahead.txt");
    git(root, "commit", "-qm", "ahead");

    const row = await branchRow(providerFor(root), root, "healthy");
    assert.equal(row.tracking, "refs/remotes/origin/main", "the full ref Git resolved, not a rebuilt short name");
    assert.equal(row.ahead, 1);
    assert.equal(row.behind, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branches(): an unmappable upstream keeps the listing and shows no tracking info", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-cfg-unresolvable-"));
  try {
    fixture(root);
    // Narrow refspec: the tracked branch is not covered by remote.origin.fetch, so
    // %(upstream) is empty even though both config keys exist. Per the agreed
    // contract this is a display-level absence, NOT a listing failure: upstream
    // already reports such branches without tracking information and the list must
    // keep working. Covers C5 (narrow refspec), C7 (remote without fetch refspec)
    // and C9 (unknown remote) in one shape each.
    git(root, "config", "--replace-all", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
    git(root, "branch", "narrow");
    git(root, "config", "branch.narrow.remote", "origin");
    git(root, "config", "branch.narrow.merge", "refs/heads/other");

    git(root, "remote", "add", "bare", "https://example.invalid/b.git");
    git(root, "config", "--unset-all", "remote.bare.fetch");
    git(root, "branch", "nofetch");
    git(root, "config", "branch.nofetch.remote", "bare");
    git(root, "config", "branch.nofetch.merge", "refs/heads/main");

    git(root, "branch", "ghost");
    git(root, "config", "branch.ghost.remote", "ghostremote");
    git(root, "config", "branch.ghost.merge", "refs/heads/main");

    const rows = await providerFor(root).branches(root);
    for (const name of ["narrow", "nofetch", "ghost"]) {
      const row = rows.find((candidate) => candidate.name === `refs/heads/${name}`);
      assert.ok(row, `${name} must still be listed`);
      assert.equal(row.tracking, null, `${name}: unmappable upstream shows no tracking, like upstream`);
      assert.equal(row.ahead, 0, `${name}: no fabricated counts`);
      assert.equal(row.behind, 0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branches(): a corrupt upstream object fails the listing, it is not stale", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-cfg-corrupt-"));
  try {
    fixture(root);
    const head = git(root, "rev-parse", "HEAD");
    git(root, "update-ref", "refs/remotes/origin/main", head);
    git(root, "branch", "corrupt");
    git(root, "config", "branch.corrupt.remote", "origin");
    git(root, "config", "branch.corrupt.merge", "refs/heads/main");
    // Remove the object but keep the ref: show-ref then exits 128, not 1.
    rmSync(join(root, ".git", "objects", head.slice(0, 2), head.slice(2)), { force: true });

    await assert.rejects(
      () => providerFor(root).branches(root),
      (error) => error?.code === "git-command-failed",
      "a corrupt object must not be reported as a deleted upstream",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branches(): a blob upstream (non-commit) fails the listing", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-cfg-blob-"));
  try {
    fixture(root);
    const blob = git(root, "hash-object", "-w", "tracked.txt");
    git(root, "update-ref", "refs/remotes/origin/weird", blob);
    git(root, "branch", "blobup");
    git(root, "config", "branch.blobup.remote", "origin");
    git(root, "config", "branch.blobup.merge", "refs/heads/weird");

    await assert.rejects(
      () => providerFor(root).branches(root),
      (error) => error?.code === "git-command-failed",
      "an upstream that is not a commit cannot produce ahead/behind",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branches(): remote='.' resolves to a local branch and is not mistaken for stale", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-cfg-dot-"));
  try {
    fixture(root);
    git(root, "branch", "local-up");
    git(root, "config", "branch.local-up.remote", ".");
    git(root, "config", "branch.local-up.merge", "refs/heads/main");

    const provider = providerFor(root);
    const row = await branchRow(provider, root, "local-up");
    assert.ok(row, "the branch must be listed");
    // %.() maps outside refs/remotes, so the service projects tracking to null;
    // the important part is that counts are real, not a fabricated 0/0 failure.
    assert.equal(row.ahead, 0);
    assert.equal(row.behind, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branches(): a custom refspec target is never rebuilt as refs/remotes/<short>", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-cfg-refspec-"));
  try {
    fixture(root);
    git(root, "remote", "add", "mirror", "https://example.invalid/m.git");
    git(root, "config", "--add", "remote.mirror.fetch", "+refs/heads/*:refs/mirror/*");
    git(root, "update-ref", "refs/mirror/main", git(root, "rev-parse", "HEAD"));
    git(root, "branch", "viarefspec");
    git(root, "config", "branch.viarefspec.remote", "mirror");
    git(root, "config", "branch.viarefspec.merge", "refs/heads/main");

    const row = await branchRow(providerFor(root), root, "viarefspec");
    assert.ok(row, "the branch must be listed");
    // %(upstream) yields refs/mirror/main; a short-name rebuild would invent
    // refs/remotes/mirror/main, which does not exist, and call this branch stale.
    assert.notEqual(row.tracking, "refs/remotes/mirror/main", "must not invent a ref that never existed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branches(): octopus upstream follows the FIRST merge entry only", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-cfg-octopus-"));
  try {
    fixture(root);
    const head = git(root, "rev-parse", "HEAD");
    git(root, "update-ref", "refs/remotes/origin/main", head);
    git(root, "update-ref", "refs/remotes/origin/second", head);
    git(root, "branch", "octo");
    git(root, "config", "branch.octo.remote", "origin");
    git(root, "config", "--add", "branch.octo.merge", "refs/heads/main");
    git(root, "config", "--add", "branch.octo.merge", "refs/heads/second");

    // Both present: Git reports the first one and counts work.
    const healthy = await branchRow(providerFor(root), root, "octo");
    assert.equal(healthy.tracking, "refs/remotes/origin/main", "the first merge entry is authoritative");
    assert.equal(healthy.ahead, 0);

    // First missing, second present: Git still reports the first, so the ref is
    // gone. That is indistinguishable from an ordinary deleted upstream, and Git
    // itself cannot express "use the second" — so this degrades like any stale.
    git(root, "update-ref", "-d", "refs/remotes/origin/main");
    const firstGone = await branchRow(providerFor(root), root, "octo");
    assert.ok(firstGone, "the branch must still be listed");
    assert.equal(firstGone.tracking, null, "a missing first upstream degrades that row");
    assert.equal(firstGone.ahead, 0);
    assert.equal(firstGone.behind, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── #159: tag listing ──────────────────────────────────────────────────────

// HTTP-level regression for the endpoint that exposes the real provider above.
// Requests are dispatched through the production route handler (not a network
// listener), so body bytes below are FakeResponse bytes, not wire-transport
// evidence. Auth/405/binding checks are real handler paths.
class RouteResponse extends EventEmitter {
  constructor() {
    super();
    this.chunks = [];
    this.headersSent = false;
  }
  writeHead(statusCode, headers) {
    this.statusCode = statusCode;
    this.headers = headers;
    this.headersSent = true;
  }
  write(chunk) {
    this.chunks.push(String(chunk));
    return true;
  }
  end(chunk = "") {
    if (chunk !== "") this.chunks.push(String(chunk));
    this.emit("finish");
  }
  destroy() {
    this.destroyed = true;
    this.emit("close");
  }
}

class RouteRequest extends EventEmitter {
  constructor(url, method = "GET", { token = true } = {}) {
    super();
    this.url = url;
    this.method = method;
    this.headers = {
      host: "127.0.0.1",
      ...(token ? { "x-mobile-token": "1234567890123456" } : {}),
    };
    this.socket = { remoteAddress: "127.0.0.1" };
  }
  pause() {}
}

function tagRouteHarness(root, subprocessAdapter) {
  const routes = [];
  const config = {
    path: "/m", authToken: "1234567890123456", cookieName: "dsh_mobile_token",
    trustedHosts: [], sessionTtlMs: 60_000, rechargeUrl: "https://example.test/top-up",
    maxConnections: 4, pushUrls: [], pushCooldownMs: 1, doneGraceMs: 1,
    pushContent: "minimal", rateLimit: {}, lanBridge: { enabled: false, port: 3080, host: "127.0.0.1" },
    approvalMode: "mobile",
  };
  const sessions = {
    A: { id: "A", header: { cwd: root } },
    B: { id: "B", header: { cwd: root } },
  };
  const provided = new Map([
    ["sessions", { get: (id) => sessions[id] }],
    ["workspaceRegistry", { list: () => [{ path: root }] }],
    ["sessionQuery", { readSession: async () => ({ events: [] }) }],
  ]);
  if (subprocessAdapter) provided.set("subprocess", subprocessAdapter);
  const ctx = {
    webServer: { host: "127.0.0.1", port: 43121, register(spec) { routes.push(spec); return () => {}; } },
    logger: { warnings: [], warn(message) { this.warnings.push(String(message)); }, info() {} },
    get(name) { return provided.get(name); },
    provide(name, value) { provided.set(name, value); },
    on() { return () => {}; },
    effect(callback) { return callback?.() ?? (() => {}); },
    inject() {},
  };
  const dispose = apply(ctx, config);
  const route = routes.find((spec) => spec.path === "/m/api")?.handler;
  assert.equal(typeof route, "function");
  async function call(url, method = "GET", options = {}) {
    const req = new RouteRequest(url, method, options);
    const res = new RouteResponse();
    const finished = new Promise((resolve) => res.once("finish", resolve));
    route(req, res);
    await finished;
    const raw = res.chunks.join("");
    let body;
    try { body = JSON.parse(raw); } catch { body = raw; }
    return { status: res.statusCode, body, raw, byteLength: Buffer.byteLength(raw) };
  }
  return { call, clean() { dispose?.(); } };
}

test("GET /api/git/tags: auth, method, required parameters and session/repository binding", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-tags-route-"));
  try {
    fixture(root);
    git(root, "tag", "sample");
    const harness = tagRouteHarness(root, subprocess());
    try {
      const repository = await harness.call("/m/api/git/repository?sessionId=A");
      assert.equal(repository.status, 200, JSON.stringify(repository.body));
      const repositoryId = repository.body.repositoryId;
      assert.ok(repositoryId, "a real repository id must be issued");
      const tagPath = `/m/api/git/tags?sessionId=A&repositoryId=${encodeURIComponent(repositoryId)}`;

      const noToken = await harness.call(tagPath, "GET", { token: false });
      assert.equal(noToken.status, 401);
      const wrongMethod = await harness.call(tagPath, "POST");
      assert.equal(wrongMethod.status, 405);
      const missingSession = await harness.call("/m/api/git/tags");
      assert.equal(missingSession.status, 400);
      const missingRepository = await harness.call("/m/api/git/tags?sessionId=A");
      assert.equal(missingRepository.status, 400);
      const wrongSession = await harness.call(`/m/api/git/tags?sessionId=B&repositoryId=${encodeURIComponent(repositoryId)}`);
      assert.equal(wrongSession.status, 403);
      const wrongRepository = await harness.call("/m/api/git/tags?sessionId=A&repositoryId=repo_invalid");
      assert.equal(wrongRepository.status, 403);

      const valid = await harness.call(tagPath);
      assert.equal(valid.status, 200);
      assert.ok(valid.body.tags.some((tag) => tag.shortName === "sample"));
      const head = await harness.call(tagPath, "HEAD");
      assert.equal(head.status, 200);
      assert.ok(head.byteLength > 0, "FakeResponse records a body; this is not a wire-level HEAD assertion");
    } finally {
      harness.clean();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branches(): local and custom-refspec tracking use real Git counts; corrupt upstream fails closed", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-branches-real-"));
  try {
    fixture(root);
    const head = git(root, "rev-parse", "HEAD");
    git(root, "branch", "local-up");
    git(root, "config", "branch.local-up.remote", ".");
    git(root, "config", "branch.local-up.merge", "refs/heads/main");
    git(root, "remote", "add", "mirror", "https://example.invalid/repo.git");
    git(root, "config", "--replace-all", "remote.mirror.fetch", "+refs/heads/*:refs/mirror/*");
    git(root, "update-ref", "refs/mirror/main", head);
    git(root, "branch", "custom-up");
    git(root, "config", "branch.custom-up.remote", "mirror");
    git(root, "config", "branch.custom-up.merge", "refs/heads/main");
    git(root, "checkout", "-q", "local-up");
    writeFileSync(join(root, "ahead.txt"), "ahead\n");
    git(root, "add", "ahead.txt");
    git(root, "commit", "-qm", "ahead");
    git(root, "update-ref", "refs/heads/custom-up", "HEAD");

    const provider = providerFor(root);
    const rows = await provider.branches(root);
    for (const [name, tracking] of [["local-up", "refs/heads/main"], ["custom-up", "refs/mirror/main"]]) {
      const row = rows.find((candidate) => candidate.name === `refs/heads/${name}`);
      assert.ok(row, `${name} must be listed`);
      assert.equal(row.tracking, tracking, "use the full ref Git resolved, not a rebuilt short name");
      assert.equal(row.ahead, 1);
      assert.equal(row.behind, 0);
    }

    // Corrupt ONLY the upstream target object: the local branch and its object stay intact.
    const missing = "1".repeat(40);
    writeFileSync(join(root, ".git", "refs", "mirror", "main"), `${missing}\n`);
    const check = spawnSync("git", ["-C", root, "show-ref", "--verify", "--quiet", "refs/mirror/main"], { encoding: "utf8" });
    assert.notEqual(check.status, 1, "a missing object must not look like an ordinary deleted ref");
    await assert.rejects(
      () => providerFor(root).branches(root),
      (error) => error?.code === "git-command-failed",
      "a corrupt upstream target fails closed instead of fabricating 0/0",
    );
    assert.equal(git(root, "rev-parse", "HEAD").length, 40, "the local branch survived the upstream-only corruption");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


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

// ── #159 boundaries: truncation at the 5000 cap ────────────────────────────
//
// Exercised through a synthetic provider: creating 5001 real tags costs 5001 Git
// subprocesses, and the cap is service-level logic over the provider's rows.
function tagRow(index) {
  const oid = (index + 1).toString(16).padStart(40, "0");
  return { name: `refs/tags/v${index}`, shortName: `v${index}`, kind: "tag", oid, commitOid: oid, annotated: false };
}

async function tagsFromRows(root, rows) {
  const provider = {
    async repositoryRoot() { return root; },
    async refs() { return rows; },
  };
  const service = serviceFor(root, provider);
  const repository = await service.repositoryForSession("s");
  return service.tags("s", repository.repositoryId);
}

test("tags(): 4999 and 5000 tags are complete, 5001 is capped and flagged", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-tags-cap-"));
  try {
    fixture(root);
    for (const [count, expectTruncated] of [[4999, false], [5000, false], [5001, true]]) {
      const rows = Array.from({ length: count }, (_, index) => tagRow(index));
      const result = await tagsFromRows(root, rows);
      assert.equal(result.tags.length, Math.min(count, 5000), `${count} tags → ${Math.min(count, 5000)} returned`);
      assert.equal(result.truncated, expectTruncated, `${count} tags → truncated=${expectTruncated}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tags(): rows that are not tags, not under refs/tags, or lack an oid are skipped", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-tags-filter-"));
  try {
    fixture(root);
    const oid = "a".repeat(40);
    const result = await tagsFromRows(root, [
      { name: "refs/tags/keep", shortName: "keep", kind: "tag", oid, commitOid: oid },
      { name: "refs/heads/branch", shortName: "branch", kind: "localBranch", oid, commitOid: oid },
      { name: "refs/tags/notagkind", shortName: "notagkind", kind: "localBranch", oid, commitOid: oid },
      { name: "refs/tags/", shortName: "", kind: "tag", oid, commitOid: oid },
      { name: "refs/tags/badoid", shortName: "badoid", kind: "tag", oid: "zzz", commitOid: null },
      { name: "refs/tags/nul\0name", shortName: "nul\0name", kind: "tag", oid, commitOid: oid },
      null,
    ]);
    assert.deepEqual(result.tags.map((tag) => tag.shortName), ["keep"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tags(): a tag pointing at a non-commit object is kept with an explicit hint", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-tags-noncommit-"));
  try {
    fixture(root);
    // A blob target: Git allows tagging any object, and it has no commit to peel to.
    const blob = git(root, "hash-object", "-w", "tracked.txt");
    git(root, "tag", "blob-tag", blob);

    const service = serviceFor(root, providerFor(root));
    const repository = await service.repositoryForSession("s");
    const result = await service.tags("s", repository.repositoryId);
    const blobTag = result.tags.find((tag) => tag.shortName === "blob-tag");
    assert.ok(blobTag, "a non-commit tag must still be listed");
    assert.equal(blobTag.targetOid, null, "there is no commit target to peel to");
    assert.equal(blobTag.peeled, false);
    assert.equal(blobTag.hint, "non-commit-target", "the client must be told why the target is missing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
