// Upstream: stale upstream fail-soft (#161) and Git tag listing (#159).
//
// Both cases are provider-level: they exercise the bundled Git provider and the
// read service against a real temporary repository, not a mock, so a regression
// in argv shape or rev-list handling surfaces here.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { apply } from "../lib/index.js";
import { createBundledGitReadProvider } from "../lib/git-read-bundled-provider.js";
import { createGitReadService } from "../lib/git-read-service.js";

/**
 * Absolute Git executable resolved in the **parent** process, before any test
 * clears PATH. The "empty PATH" case below deliberately injects this absolute
 * path into a child whose PATH is empty, so the test stays about the injected
 * seam instead of about "git happens to be on PATH".
 *
 * `/usr/bin/git` is a Linux assumption (Windows has no such path); use
 * `which git` on POSIX and `where git` on Windows. Returns null when Git is
 * unavailable, and the test is skipped with an explicit reason in that case.
 */
function resolveGitExecutable() {
  const finder = process.platform === "win32" ? "where" : "which";
  try {
    const result = spawnSync(finder, ["git"], { encoding: "utf8" });
    if (result.status !== 0) return null;
    const first = String(result.stdout ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line !== "");
    return first ?? null;
  } catch {
    return null;
  }
}

const GIT_EXECUTABLE = resolveGitExecutable();

/**
 * Env vars a child process needs to run an absolute Git with `PATH=""`.
 * Windows needs `SystemRoot`/`USERPROFILE` while POSIX needs `HOME`; neither is
 * required to be present, so only defined values are propagated.
 */
function gitChildEnv(extra = {}) {
  const base = { PATH: "" };
  for (const key of ["HOME", "USERPROFILE", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA"]) {
    if (typeof process.env[key] === "string" && process.env[key] !== "") base[key] = process.env[key];
  }
  return { ...base, ...extra };
}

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

test("branches(): fork-compatible tracking display uses Git's own short name; full ref stays the only Git operand", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-branches-compat-"));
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

    const oracle = git(root, "for-each-ref", "--format=%(refname)%09%(upstream)%09%(upstream:short)", "refs/heads/local-up", "refs/heads/custom-up")
      .split("\n").map((line) => line.split("\t"));
    const oracleByFull = new Map(oracle.map(([, full, short]) => [full, short]));
    assert.equal(oracleByFull.get("refs/heads/main"), "main");
    assert.equal(oracleByFull.get("refs/mirror/main"), "mirror/main");

    const argv = [];
    const spyingSubprocess = () => ({
      spawn(options) {
        const verb = options.argv.find((part) => ["for-each-ref", "show-ref", "rev-parse", "rev-list"].includes(part));
        argv.push({ verb, args: options.argv.slice(1) });
        return subprocess().spawn(options);
      },
    });
    const provider = createBundledGitReadProvider({
      subprocess: spyingSubprocess(),
      get(name) { return name === "workspaceRegistry" ? { list: () => [{ path: root }] } : undefined; },
    });
    const rows = await provider.branches(root);
    for (const [name, full, short] of [["local-up", "refs/heads/main", "main"], ["custom-up", "refs/mirror/main", "mirror/main"]]) {
      const row = rows.find((candidate) => candidate.name === `refs/heads/${name}`);
      assert.ok(row, `${name} must be listed`);
      assert.equal(row.tracking, `refs/remotes/${short}`, "fork-compatible display alias, not a real ref");
      assert.equal(row.ahead, 1);
      assert.equal(row.behind, 0);
    }
    for (const { verb, args } of argv.filter((entry) => entry.verb !== "for-each-ref")) {
      assert.ok(
        args.some((arg) => arg.includes("refs/heads/main") || arg.includes("refs/mirror/main")),
        `Git operation ${verb} must use the full upstream ref`,
      );
      assert.equal(args.includes("main"), false, "bare short must never be a Git operand");
      assert.equal(args.includes("mirror/main"), false, "short alias must never be a Git operand");
      assert.equal(args.includes("refs/remotes/main"), false, "display alias must never be a Git operand");
      assert.equal(args.includes("refs/remotes/mirror/main"), false, "display alias must never be a Git operand");
    }
    assert.ok(argv.some((entry) => entry.verb === "show-ref" && entry.args.includes("refs/mirror/main")));
    assert.ok(argv.some((entry) => entry.verb === "rev-parse" && entry.args.includes("refs/heads/main^{commit}")));
    assert.ok(argv.some((entry) => entry.verb === "rev-list" && entry.args.some((arg) => arg.includes("local-up") && arg.includes("refs/heads/main"))));

    const service = serviceFor(root, provider);
    const repository = await service.repositoryForSession("session-compat");
    const result = await service.branches("session-compat", repository.repositoryId);
    for (const [name, short] of [["local-up", "main"], ["custom-up", "mirror/main"]]) {
      const row = result.branches.find((candidate) => candidate.displayName === name);
      assert.equal(row.tracking, `refs/remotes/${short}`, "service preserves the fork display alias");
    }
    const harness = tagRouteHarness(root, subprocess());
    try {
      const repositoryResponse = await harness.call("/m/api/git/repository?sessionId=A");
      assert.equal(repositoryResponse.status, 200);
      const routeResult = await harness.call(`/m/api/git/branches?sessionId=A&repositoryId=${encodeURIComponent(repositoryResponse.body.repositoryId)}`);
      assert.equal(routeResult.status, 200);
      for (const [name, short] of [["local-up", "main"], ["custom-up", "mirror/main"]]) {
        const row = routeResult.body.branches.find((candidate) => candidate.displayName === name);
        assert.equal(row.tracking, `refs/remotes/${short}`, "fake HTTP route preserves the fork display alias");
      }
    } finally {
      harness.clean();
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

test("branches(): true ambiguous short shows a non-existent alias while Git operations still use full", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-branches-true-ambiguity-"));
  try {
    fixture(root);
    const head = git(root, "rev-parse", "HEAD");
    // Same short stem exists as a local branch, a tag and the custom upstream target.
    // Git's `%(upstream:short)` must disambiguate from that collision itself.
    git(root, "branch", "mirror/main");
    git(root, "tag", "mirror/main");
    git(root, "remote", "add", "mirror", "https://example.invalid/repo.git");
    git(root, "config", "--replace-all", "remote.mirror.fetch", "+refs/heads/*:refs/mirror/*");
    git(root, "update-ref", "refs/mirror/main", head);
    git(root, "branch", "tracked");
    git(root, "config", "branch.tracked.remote", "mirror");
    git(root, "config", "branch.tracked.merge", "refs/heads/main");
    const oracle = git(root, "for-each-ref", "--format=%(refname)%09%(upstream)%09%(upstream:short)", "refs/heads/tracked");
    const [, full, short] = oracle.split("\t");
    assert.equal(full, "refs/mirror/main");
    assert.equal(short, "refs/mirror/main", "Git itself fully qualifies the ambiguous short name");
    const alias = `refs/remotes/${short}`;
    assert.notEqual(alias, full, "the fork display alias must be distinguishable from the real ref");
    assert.equal(spawnSync("git", ["-C", root, "show-ref", "--verify", "--quiet", alias], { encoding: "utf8" }).status, 1, "the alias is not a real ref");

    const argv = [];
    const provider = createBundledGitReadProvider({
      subprocess: {
        spawn(options) {
          argv.push({ verb: options.argv.find((part) => ["for-each-ref", "show-ref", "rev-parse", "rev-list"].includes(part)), args: options.argv.slice(1) });
          return subprocess().spawn(options);
        },
      },
      get(name) { return name === "workspaceRegistry" ? { list: () => [{ path: root }] } : undefined; },
    });
    const row = (await provider.branches(root)).find((candidate) => candidate.name === "refs/heads/tracked");
    assert.equal(row.tracking, alias);
    assert.equal(row.ahead, 0);
    assert.equal(row.behind, 0);
    const operations = argv.filter((entry) => entry.verb !== "for-each-ref");
    assert.ok(operations.length >= 3, "show-ref, peel and rev-list must all be observed");
    // The alias always differs from full and must never be an operand. Git's short
    // here happens to equal full (it is fully qualified), so a *distinct* short is
    // the only one that must also be absent.
    const forbidden = short !== full ? [alias, short] : [alias];
    for (const verb of ["show-ref", "rev-parse", "rev-list"]) {
      const entries = operations.filter((entry) => entry.verb === verb);
      assert.ok(entries.length > 0, `${verb} must be exercised`);
      for (const { args } of entries) {
        assert.ok(args.includes(full) || args.some((arg) => arg.includes(full)), `${verb} must operate on the full ref`);
        for (const name of forbidden) {
          assert.equal(args.includes(name), false, `${verb} must never receive the distinct alias/short ${name}`);
        }
      }
    }

    const service = serviceFor(root, provider);
    const repository = await service.repositoryForSession("session-ambig");
    const serviceRows = await service.branches("session-ambig", repository.repositoryId);
    const serviceRow = serviceRows.branches.find((candidate) => candidate.displayName === "tracked");
    assert.equal(serviceRow.tracking, alias, "0/0 rows still carry the compatible display alias through service");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branches(): malformed five-column records fail closed before stale detection", async () => {
  const missingShort = {
    spawn({ argv }) {
      if (argv.includes("for-each-ref")) {
        const stdout = `*\trefs/heads/broken\t${"a".repeat(40)}\trefs/heads/main\n`;
        return fakeDone({ argv, emit() { return this; }, pause() {} }, 0, stdout);
      }
      throw new Error("unexpected Git command after malformed for-each-ref record");
    },
  };
  const provider = createBundledGitReadProvider({
    subprocess: missingShort,
    get(name) { return name === "workspaceRegistry" ? { list: () => [{ path: process.cwd() }] } : undefined; },
  });
  await assert.rejects(
    () => provider.branches(process.cwd()),
    (error) => error?.code === "git-command-failed",
    "full without Git's short column must not be treated as stale",
  );
});

test("branches(): a malformed short from Git's own record fails closed", async () => {
  const badShort = {
    spawn({ argv }) {
      if (argv.includes("for-each-ref")) {
        const stdout = `*\trefs/heads/broken\t${"a".repeat(40)}\trefs/heads/main\tbad ref\n`;
        return fakeDone({ argv, emit() { return this; }, pause() {} }, 0, stdout);
      }
      throw new Error("unexpected Git command after malformed for-each-ref record");
    },
  };
  const provider = createBundledGitReadProvider({
    subprocess: badShort,
    get(name) { return name === "workspaceRegistry" ? { list: () => [{ path: process.cwd() }] } : undefined; },
  });
  await assert.rejects(
    () => provider.branches(process.cwd()),
    (error) => error?.code === "git-command-failed",
    "an invalid short must be rejected by the provider, not silently filtered downstream",
  );
});

test("branches(): Git-legal special refnames do not fail the listing", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-branches-legal-special-"));
  try {
    fixture(root);
    const head = git(root, "rev-parse", "HEAD");
    for (const name of ["ok]branch", "-start", "@feature", "+feature", "功能"]) {
      assert.equal(spawnSync("git", ["check-ref-format", `refs/heads/${name}`], { encoding: "utf8" }).status, 0, `${name} must be legal to Git`);
      git(root, "update-ref", `refs/heads/${name}`, head);
      git(root, "branch", `track-${name}`);
      git(root, "config", `branch.track-${name}.remote`, ".");
      git(root, "config", `branch.track-${name}.merge`, `refs/heads/${name}`);
    }
    const rows = await providerFor(root).branches(root);
    for (const name of ["ok]branch", "-start", "@feature", "+feature", "功能"]) {
      const row = rows.find((candidate) => candidate.name === `refs/heads/track-${name}`);
      assert.ok(row, `${name} must stay in the listing`);
      assert.equal(row.ahead, 0);
      assert.equal(row.behind, 0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branches(): malformed records with tail dots or missing terminators fail closed", async () => {
  const samples = [
    `*\trefs/heads/tracked\t${"a".repeat(40)}\trefs/heads/main\tbad.\0\n`,
    ` \trefs/heads/bad.\t${"a".repeat(40)}\trefs/heads/main\tmain\0\n`,
    ` \trefs/heads/tracked\t${"a".repeat(40)}\trefs/heads/main`,
    ` \trefs/heads/tracked\t${"a".repeat(40)}\trefs/heads/main\tmain`,
  ];
  for (const stdout of samples) {
    const provider = createBundledGitReadProvider({
      subprocess: {
        spawn({ argv }) {
          if (argv.includes("for-each-ref")) return fakeDone({ argv }, 0, stdout);
          throw new Error("unexpected Git command after malformed for-each-ref record");
        },
      },
      get(name) { return name === "workspaceRegistry" ? { list: () => [{ path: process.cwd() }] } : undefined; },
    });
    await assert.rejects(
      () => provider.branches(process.cwd()),
      (error) => error?.code === "git-command-failed",
      "malformed record must fail before any probe",
    );
  }
});

test("branches(): an alias that exists at a different commit is never used as a Git operand", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-branches-alias-exists-"));
  try {
    fixture(root);
    const head = git(root, "rev-parse", "HEAD");
    // Tracked full upstream is refs/heads/main; forge the display alias
    // refs/remotes/main as a REAL ref pointing at a different commit.
    git(root, "branch", "tracked");
    git(root, "config", "branch.tracked.remote", ".");
    git(root, "config", "branch.tracked.merge", "refs/heads/main");
    writeFileSync(join(root, "other.txt"), "other\n");
    git(root, "add", "other.txt");
    git(root, "commit", "-qm", "other");
    const other = git(root, "rev-parse", "HEAD");
    assert.notEqual(other, head);
    // Converge on the exact alias Git reports after each collision exists, then
    // create THAT alias at a different commit. Creating only refs/remotes/main
    // is insufficient: Git then reports short=heads/main (alias does not exist).
    let [, full, short] = git(root, "for-each-ref", "--format=%(refname)%09%(upstream)%09%(upstream:short)", "refs/heads/tracked").split("\t");
    let alias = `refs/remotes/${short}`;
    for (let i = 0; i < 4; i += 1) {
      git(root, "update-ref", alias, other);
      const next = git(root, "for-each-ref", "--format=%(refname)%09%(upstream)%09%(upstream:short)", "refs/heads/tracked").split("\t");
      full = next[1]; short = next[2];
      const nextAlias = `refs/remotes/${short}`;
      if (nextAlias === alias) { alias = nextAlias; break; }
      alias = nextAlias;
    }
    assert.equal(full, "refs/heads/main");
    assert.equal(git(root, "rev-parse", alias), other, "the exact Git-computed alias really exists at a different commit");

    const argv = [];
    const provider = createBundledGitReadProvider({
      subprocess: {
        spawn(options) {
          const verb = options.argv.find((part) => ["for-each-ref", "show-ref", "rev-parse", "rev-list"].includes(part));
          argv.push({ verb, args: options.argv.slice(1) });
          return subprocess().spawn(options);
        },
      },
      get(name) { return name === "workspaceRegistry" ? { list: () => [{ path: root }] } : undefined; },
    });
    const row = (await provider.branches(root)).find((candidate) => candidate.name === "refs/heads/tracked");
    assert.equal(row.tracking, alias);
    assert.equal(row.ahead, 0);
    assert.equal(row.behind, 1, "counts derive from the full ref, not the different-commit alias");
    for (const { verb, args } of argv.filter((entry) => entry.verb !== "for-each-ref")) {
      for (const operand of args.filter((arg) => !arg.startsWith("-") && !arg.startsWith("--"))) {
        assert.equal(operand === alias || operand === `${alias}^{commit}` || operand.includes(`...${alias}`), false, `${verb} must never use alias ${alias} as operand`);
      }
    }
    assert.ok(argv.some((entry) => entry.verb === "show-ref" && entry.args.includes(full)));
    assert.ok(argv.some((entry) => entry.verb === "rev-parse" && entry.args.includes(`${full}^{commit}`)));
    assert.ok(argv.some((entry) => entry.verb === "rev-list" && entry.args.some((arg) => arg.includes("tracked") && arg.includes(full))));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function fakeDone(req, exitCode, stdout) {
  return {
    done: Promise.resolve({ exitCode }),
    collected: {
      stdout: { readFrom: async () => ({ text: stdout, lossy: false }) },
      stderr: { readFrom: async () => ({ text: "", lossy: false }) },
    },
  };
}

// ── task-63: empty repos, injected seam and Git-legal refnames ──────────────

test("branches(): a truly empty repository returns an empty list", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-empty-branches-"));
  try {
    git(root, "init", "-q", "-b", "main");
    assert.deepEqual(await providerFor(root).branches(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branches(): listing uses ctx.subprocess even with an empty PATH", {
  // The absolute Git path must be resolvable on this platform (Windows has no
  // /usr/bin/git); otherwise this case cannot run and says so explicitly.
  skip: GIT_EXECUTABLE === null
    ? "无法在本机解析 git 绝对路径（which/where git 失败）：空 PATH 用例需要它来注入子进程"
    : false,
}, async () => {
  // Run in a child process so the parent test runner's PATH stays untouched.
  // The child injects an absolute-Git subprocess while PATH=""; a production
  // path that used child_process.spawnSync("git") instead of the injected seam
  // would fail here.
  const root = mkdtempSync(join(tmpdir(), "git-injected-path-"));
  try {
    fixture(root);
    const childEnv = JSON.stringify(gitChildEnv());
    const gitPath = JSON.stringify(GIT_EXECUTABLE);
    const script = `
      import { spawn } from "node:child_process";
      import { createBundledGitReadProvider } from ${JSON.stringify(new URL("../lib/git-read-bundled-provider.js", import.meta.url).href)};
      const root = process.argv[1];
      const gitPath = ${gitPath};
      const baseEnv = ${childEnv};
      const subprocess = { spawn({ argv, cwd, env: extra, signal }) {
        const child = spawn(gitPath, argv.slice(1), { cwd, env: { ...baseEnv, ...extra } });
        signal?.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
        let stdout = "", stderr = "";
        child.stdout.on("data", (c) => stdout += c);
        child.stderr.on("data", (c) => stderr += c);
        return { done: new Promise((r) => child.on("close", (exitCode) => r({ exitCode }))), collected: {
          stdout: { readFrom: async () => ({ text: stdout, lossy: false }) },
          stderr: { readFrom: async () => ({ text: stderr, lossy: false }) },
        } };
      } };
      const provider = createBundledGitReadProvider({ subprocess, get(n) {
        return n === "workspaceRegistry" ? { list: () => [{ path: root }] } : undefined;
      } });
      const rows = await provider.branches(root);
      if (!rows.length) { process.stderr.write("empty branch listing\\n"); process.exit(2); }
      process.stdout.write(String(rows.length));
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, root], {
      encoding: "utf8",
      env: { ...process.env, PATH: "" },
    });
    assert.equal(result.status, 0, `child failed: ${result.stderr}`);
    assert.ok(Number(result.stdout) > 0, "the injected absolute-Git seam must still work with empty PATH");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branches(): Git-legal special short names do not fail the whole listing", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "git-legal-short-"));
  try {
    fixture(root);
    const head = git(root, "rev-parse", "HEAD");
    const names = ["-yes]ok", "yes]ok", "@", "a./b", "+plus", "功能", "x\u00A0y"];
    const created = [];
    const skipped = [];
    for (const [index, name] of names.entries()) {
      // 逐名尝试：只有**当前平台确实创建不出**该 ref 时才跳过并留理由。
      // 已知 Windows 文件系统不允许 `a.` 这种以点结尾的目录（Git-legal ≠ Windows-legal），
      // 其余名字在 Windows 上也能创建。
      const update = spawnSync("git", ["-C", root, "update-ref", `refs/heads/${name}`, head], { encoding: "utf8" });
      if (update.status !== 0) {
        assert.ok(String(update.stderr ?? "").trim() !== "", `update-ref ${JSON.stringify(name)} 失败但没有诊断输出`);
        skipped.push({ name, reason: String(update.stderr).trim().split(/\r?\n/)[0] });
        continue;
      }
      created.push(name);
      const branch = `tracked_${index}`;
      git(root, "branch", branch);
      git(root, "config", `branch.${branch}.remote`, ".");
      git(root, "config", `branch.${branch}.merge`, `refs/heads/${name}`);
    }
    // 跳过必须可见（TAP 诊断），且绝不允许静默减少覆盖。
    for (const entry of skipped) t.diagnostic(`skip ref ${JSON.stringify(entry.name)}: ${entry.reason}`);
    assert.ok(created.length > 0, "至少要有能创建的合法 ref 名来验证 listing");
    if (process.platform !== "win32") {
      // Linux/macOS 上 7 个名字一条都不能少（覆盖强度不得下降）。
      assert.deepEqual(skipped, [], `POSIX 上不应跳过任何 Git-legal ref 名: ${JSON.stringify(skipped)}`);
      assert.deepEqual(created, names);
    }
    const rows = await providerFor(root).branches(root);
    for (const name of created) {
      const index = names.indexOf(name);
      assert.ok(rows.some((row) => row.name === `refs/heads/tracked_${index}`), `${name} must not fail the listing`);
    }
    // 即使有名字被平台跳过，listing 也必须是完整结果（不因个别 ref 失败而整体报错）。
    assert.ok(rows.length >= created.length, "listing must survive platform-skipped ref names");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branches(): a locally-rejected ref name is skipped with a visible reason", async (t) => {
  // 覆盖「平台/Git 创建不出该 ref」的跳过分支：`a..b` 在任何平台都非法，但用同样的
  // 逐名尝试逻辑处理——跳过必须可见，且不能破坏整体 listing。Windows 上的 `a./b`
  // 走的就是这条分支（文件系统层面无法创建）。
  const root = mkdtempSync(join(tmpdir(), "git-illegal-ref-"));
  try {
    fixture(root);
    const head = git(root, "rev-parse", "HEAD");
    const skipped = [];
    for (const [index, name] of ["ok-name", "a..b"].entries()) {
      const update = spawnSync("git", ["-C", root, "update-ref", `refs/heads/${name}`, head], { encoding: "utf8" });
      if (update.status !== 0) {
        assert.ok(String(update.stderr ?? "").trim() !== "", "失败必须有诊断输出");
        skipped.push({ name, reason: String(update.stderr).trim().split(/\r?\n/)[0] });
        continue;
      }
      const branch = `tracked_skip_${index}`;
      git(root, "branch", branch);
      git(root, "config", `branch.${branch}.remote`, ".");
      git(root, "config", `branch.${branch}.merge`, `refs/heads/${name}`);
    }
    assert.deepEqual(skipped.map((entry) => entry.name), ["a..b"], "非法 ref 名必须走跳过分支");
    for (const entry of skipped) t.diagnostic(`skip ref ${JSON.stringify(entry.name)}: ${entry.reason}`);
    const rows = await providerFor(root).branches(root);
    assert.ok(rows.some((row) => row.name === "refs/heads/tracked_skip_0"), "合法 ref 仍必须出现在 listing 中");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branches(): an empty HEAD marker fails closed before any probe", async () => {
  const stdout = `\trefs/heads/tracked\t${"a".repeat(40)}\trefs/heads/main\tmain\0\n`;
  await assert.rejects(
    () => createBundledGitReadProvider({
      subprocess: { spawn({ argv }) {
        if (argv.includes("for-each-ref")) return fakeDone({ argv }, 0, stdout);
        throw new Error("unexpected Git command after malformed record");
      } },
      get(name) { return name === "workspaceRegistry" ? { list: () => [{ path: process.cwd() }] } : undefined; },
    }).branches(process.cwd()),
    (error) => error?.code === "git-command-failed",
  );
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

// ── task-66: fork-compatible non-refs upstream (custom refspec) ──────────────

test("branches(): non-refs upstream ghost/main keeps fork alias and counts", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-nonrefs-ghost-"));
  try {
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "Alice");
    git(root, "config", "user.email", "alice@example.test");
    writeFileSync(join(root, "a"), "a\n"); git(root, "add", "a"); git(root, "commit", "-qm", "one");
    const head = git(root, "rev-parse", "HEAD");
    git(root, "remote", "add", "mirror", "https://example.invalid/m.git");
    git(root, "config", "--replace-all", "remote.mirror.fetch", "+refs/heads/*:ghost/*");
    git(root, "update-ref", "refs/heads/main", head);
    // Create a commit ahead on the raw custom target via an explicit tip branch.
    writeFileSync(join(root, "b"), "b\n"); git(root, "add", "b"); git(root, "commit", "-qm", "two");
    git(root, "update-ref", "refs/heads/mirror-tip", "HEAD");
    git(root, "update-ref", "refs/heads/main", head);
    git(root, "update-ref", "ghost/main", git(root, "rev-parse", "mirror-tip"));
    git(root, "branch", "tracked");
    git(root, "config", "branch.tracked.remote", "mirror");
    git(root, "config", "branch.tracked.merge", "refs/heads/main");
    const oracle = git(root, "for-each-ref", "--format=%(refname)%09%(upstream)%09%(upstream:short)", "refs/heads/tracked").split("\t");
    assert.equal(oracle[1], "ghost/main");
    assert.equal(oracle[2], "ghost/main");

    const calls = [];
    const provider = createBundledGitReadProvider({
      subprocess: {
        spawn(options) {
          const verb = options.argv.find((p) => ["for-each-ref", "show-ref", "rev-parse", "rev-list"].includes(p));
          calls.push({ verb, args: options.argv.slice(1) });
          return subprocess().spawn(options);
        },
      },
      get(n) { return n === "workspaceRegistry" ? { list: () => [{ path: root }] } : undefined; },
    });
    const row = (await provider.branches(root)).find((r) => r.name === "refs/heads/tracked");
    assert.equal(row.tracking, "refs/remotes/ghost/main");
    assert.equal(row.ahead, 0);
    assert.equal(row.behind, 1);
    const list = calls.filter((c) => c.verb === "rev-list");
    assert.ok(list.length > 0);
    for (const { args } of list) {
      assert.ok(args.some((arg) => arg.includes("tracked") && arg.includes("ghost/main") && arg.includes("...")));
      assert.equal(args.includes("refs/remotes/ghost/main"), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branches(): a malformed second record fails before any probe", async () => {
  const good = ` \trefs/heads/ok\t${"a".repeat(40)}\trefs/heads/main\tmain\0\n`;
  const bad = ` \trefs/heads/../bad\t${"b".repeat(40)}\trefs/heads/main\tmain\0\n`;
  const seen = [];
  await assert.rejects(
    () => createBundledGitReadProvider({
      subprocess: { spawn({ argv }) {
        seen.push(argv);
        if (argv.includes("for-each-ref")) return fakeDone({ argv }, 0, good + bad);
        throw new Error("unexpected probe after malformed record");
      } },
      get(n) { return n === "workspaceRegistry" ? { list: () => [{ path: process.cwd() }] } : undefined; },
    }).branches(process.cwd()),
    (e) => e?.code === "git-command-failed",
  );
  assert.equal(seen.length, 1, "only the for-each-ref query may run");
});

test("branches(): embedded newline in a field fails closed", async () => {
  const stdout = ` \trefs/heads/t\t${"a".repeat(40)}\trefs/heads/main\tma\nn\0\n`;
  await assert.rejects(
    () => createBundledGitReadProvider({
      subprocess: { spawn({ argv }) { if (argv.includes("for-each-ref")) return fakeDone({ argv }, 0, stdout); throw new Error("unexpected probe"); } },
      get(n) { return n === "workspaceRegistry" ? { list: () => [{ path: process.cwd() }] } : undefined; },
    }).branches(process.cwd()),
    (e) => e?.code === "git-command-failed",
  );
});

test("branches(): one-level non-refs upstream MYUP keeps fork alias and counts", async () => {
  const root = mkdtempSync(join(tmpdir(), "git-nonrefs-onelevel-"));
  try {
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "Alice");
    git(root, "config", "user.email", "alice@example.test");
    writeFileSync(join(root, "a"), "a\n"); git(root, "add", "a"); git(root, "commit", "-qm", "one");
    git(root, "branch", "tracked");
    git(root, "config", "branch.tracked.remote", "probe");
    git(root, "config", "branch.tracked.merge", "refs/heads/main");
    git(root, "config", "--replace-all", "remote.probe.fetch", "+refs/heads/main:MYUP");
    git(root, "update-ref", "MYUP", git(root, "rev-parse", "HEAD"));
    const oracle = git(root, "for-each-ref", "--format=%(refname)%09%(upstream)%09%(upstream:short)", "refs/heads/tracked").split("\t");
    assert.equal(oracle[1], "MYUP");
    assert.equal(oracle[2], "MYUP");
    const rows = await providerFor(root).branches(root);
    const row = rows.find((r) => r.name === "refs/heads/tracked");
    assert.equal(row.tracking, "refs/remotes/MYUP");
    assert.equal(row.ahead, 0);
    assert.equal(row.behind, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── task-62 rev16: strict NUL+LF framing and queried refname scope ──────────

function branchFrame({ head = " ", ref = "refs/heads/t", oid = "a".repeat(40), full = "", short = "" } = {}) {
  return `${head}\t${ref}\t${oid}\t${full}\t${short}`;
}

test("branches(): strict framing rejects a missing inter-record LF before any probe", async () => {
  // Two records separated by NUL but WITHOUT the required LF must fail before
  // any show-ref probe, not be parsed as two stale rows.
  const first = branchFrame({ ref: "refs/heads/first", full: "refs/heads/main", short: "main" });
  const second = branchFrame({ ref: "refs/heads/second", full: "refs/heads/main", short: "main" });
  const seen = [];
  await assert.rejects(
    () => createBundledGitReadProvider({
      subprocess: { spawn({ argv }) {
        seen.push(argv);
        if (argv.includes("for-each-ref")) return fakeDone({ argv }, 0, `${first}\0${second}\0\n`);
        throw new Error("unexpected probe after malformed framing");
      } },
      get(n) { return n === "workspaceRegistry" ? { list: () => [{ path: process.cwd() }] } : undefined; },
    }).branches(process.cwd()),
    (e) => e?.code === "git-command-failed",
  );
  assert.equal(seen.length, 1, "no probe may run before the whole frame is validated");
});

test("branches(): strict framing rejects a leading LF on the first record", async () => {
  const row = branchFrame({ full: "refs/heads/main", short: "main" });
  const seen = [];
  await assert.rejects(
    () => createBundledGitReadProvider({
      subprocess: { spawn({ argv }) {
        seen.push(argv);
        if (argv.includes("for-each-ref")) return fakeDone({ argv }, 0, `\n${row}\0\n`);
        throw new Error("unexpected probe after malformed framing");
      } },
      get(n) { return n === "workspaceRegistry" ? { list: () => [{ path: process.cwd() }] } : undefined; },
    }).branches(process.cwd()),
    (e) => e?.code === "git-command-failed",
  );
  assert.equal(seen.length, 1, "no probe may run before the whole frame is validated");
});

test("branches(): for-each-ref row name outside queried namespaces fails closed", async () => {
  const row = branchFrame({ ref: "notaref", full: "refs/heads/main", short: "main" });
  const seen = [];
  await assert.rejects(
    () => createBundledGitReadProvider({
      subprocess: { spawn({ argv }) {
        seen.push(argv);
        if (argv.includes("for-each-ref")) return fakeDone({ argv }, 0, `${row}\0\n`);
        throw new Error("unexpected probe after out-of-scope row name");
      } },
      get(n) { return n === "workspaceRegistry" ? { list: () => [{ path: process.cwd() }] } : undefined; },
    }).branches(process.cwd()),
    (e) => e?.code === "git-command-failed",
  );
  assert.equal(seen.length, 1, "no probe may run for an out-of-scope refname");
});

// ── task-62 rev20: user-visible fork alias/counts through service + HTTP ────

function nonRefsFixture(name, mapping, target) {
  const root = mkdtempSync(join(tmpdir(), `git-nonrefs-${name}-`));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Alice");
  git(root, "config", "user.email", "alice@example.test");
  writeFileSync(join(root, "a"), "a\n"); git(root, "add", "a"); git(root, "commit", "-qm", "one");
  const first = git(root, "rev-parse", "HEAD");
  git(root, "branch", "tracked");
  git(root, "config", "branch.tracked.remote", "probe");
  git(root, "config", "branch.tracked.merge", "refs/heads/main");
  git(root, "config", "--replace-all", "remote.probe.fetch", mapping);
  if (target === "ahead") {
    writeFileSync(join(root, "b"), "b\n"); git(root, "add", "b"); git(root, "commit", "-qm", "two");
    git(root, "update-ref", target === "ahead" && name === "ghost" ? "ghost/main" : "MYUP", "HEAD");
  } else if (target === "missing") {
    // no target ref is created
  } else if (target === "corrupt") {
    const dir = name === "ghost" ? join(root, ".git", "ghost") : join(root, ".git", "refs");
    mkdirSync(dir, { recursive: true });
    const file = name === "ghost" ? join(dir, "main") : join(dir, "MYUP");
    writeFileSync(file, `${"1".repeat(40)}\n`);
  }
  const oracle = git(root, "for-each-ref", "--format=%(refname)%09%(upstream)%09%(upstream:short)", "refs/heads/tracked").split("\t");
  return { root, first, oracle, expectedUpstream: name === "ghost" ? "ghost/main" : "MYUP" };
}

async function userVisibleNonRefs(name, mapping, target, expectLive) {
  const fixtureResult = nonRefsFixture(name, mapping, target);
  const { root, oracle, expectedUpstream } = fixtureResult;
  try {
    assert.equal(oracle[1], expectedUpstream, `Git oracle upstream for ${name}/${target}`);
    assert.equal(oracle[2], expectedUpstream, `Git oracle short for ${name}/${target}`);
    const provider = providerFor(root);
    const providerRow = (await provider.branches(root)).find((r) => r.name === "refs/heads/tracked");
    const service = serviceFor(root, provider);
    const repository = await service.repositoryForSession("session-visible");
    const serviceRows = await service.branches("session-visible", repository.repositoryId);
    const serviceRow = serviceRows.branches.find((r) => r.displayName === "tracked");
    const harness = tagRouteHarness(root, subprocess());
    try {
      const repoResponse = await harness.call("/m/api/git/repository?sessionId=A");
      assert.equal(repoResponse.status, 200, JSON.stringify(repoResponse.body));
      const route = await harness.call(`/m/api/git/branches?sessionId=A&repositoryId=${encodeURIComponent(repoResponse.body.repositoryId)}`);
      assert.equal(route.status, 200);
      const routeRow = route.body.branches.find((r) => r.displayName === "tracked");
      if (expectLive) {
        const alias = `refs/remotes/${expectedUpstream}`;
        for (const [layer, row] of [["provider", providerRow], ["service", serviceRow], ["fake HTTP", routeRow]]) {
          assert.ok(row, `${layer}: tracked row must exist`);
          assert.equal(row.tracking, alias, `${layer}: fork-compatible alias`);
          assert.equal(row.ahead, 0, `${layer}: real Git full-ref ahead`);
          assert.equal(row.behind, 1, `${layer}: real Git full-ref behind`);
        }
      } else {
        assert.equal(providerRow.tracking, null);
        assert.equal(providerRow.ahead, 0);
        assert.equal(providerRow.behind, 0);
        assert.equal(serviceRow.tracking, null);
        assert.equal(serviceRow.ahead, 0);
        assert.equal(serviceRow.behind, 0);
        assert.equal(routeRow.tracking, null);
        assert.equal(routeRow.ahead, 0);
        assert.equal(routeRow.behind, 0);
      }
    } finally {
      harness.clean();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("nonrefs ghost/main nonzero counts reach service and fake HTTP", async () => {
  await userVisibleNonRefs("ghost", "+refs/heads/*:ghost/*", "ahead", true);
});

test("nonrefs MYUP nonzero counts reach service and fake HTTP", async () => {
  await userVisibleNonRefs("MYUP", "+refs/heads/main:MYUP", "ahead", true);
});

test("nonrefs missing/corrupt keep fork single-row null/0/0 in service and HTTP", async () => {
  for (const name of ["ghost", "MYUP"]) {
    for (const target of ["missing", "corrupt"]) {
      await userVisibleNonRefs(name, name === "ghost" ? "+refs/heads/*:ghost/*" : "+refs/heads/main:MYUP", target, false);
    }
  }
});
