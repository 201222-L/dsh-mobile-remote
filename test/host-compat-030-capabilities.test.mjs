/**
 * DSH 0.3.0 会话投影注册探测形状（能力探测，不做版本门禁）。
 *
 * 背景：DSH 0.2.x 在 `sessionProjections` 上公开 `registrations` Map；0.3.0 把它收成
 * 私有 `viewCells` Map，`registrations` 不再存在。旧实现只读 `registrations.has(key)`，
 * 于是 0.3.0 上 `turnOutline.supported` 与 `teamMode.readable/supported` 静默变 false
 * （功能被藏起来，不崩、不报错）。
 *
 * 修法：`sessionProjectionRegistered()` 按形状取能力——先旧形状、再新形状，
 * 都不可用或抛错 → false。本文件成组钉住两种形状 + 缺失 + 抛错，
 * **0.2 形状必须保持 true（回归红线）**。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import semver from "semver";
import {
	sessionProjectionRegistered,
	teamModeCapabilityOf,
	turnOutlineCapabilityOf,
} from "../lib/index.js";

/** 最小 ctx：只实现 ctx.get，其余能力探测不依赖。 */
const ctxOf = (services) => ({
	get(name) {
		if (services instanceof Map) return services.get(name);
		if (typeof services === "function") return services(name);
		return services[name];
	},
	logger: { warn() {} },
});

const scoped = (services) => ctxOf(services);

/** 0.2.x 形状：公开 registrations Map。 */
const legacyShape = (registered) => ({
	registrations: new Map(registered ? [["turnOutline", {}], ["agentTeam", {}]] : []),
});

/** 0.3.0 形状：私有 viewCells Map，条目带 refs；dispose 后保留 refs: 0。 */
const viewCellsShape = (registered, refs = 1) => ({
	viewCells: new Map(registered ? [["turnOutline", { refs }], ["agentTeam", { refs }]] : []),
});

const observableQuery = { observeSession() {} };
const teamService = { setEnabled: async () => {} };

test("0.3.0 兼容：0.2 形状 turnOutline/teamMode 仍然支持（回归红线）", () => {
	assert.deepEqual(
		turnOutlineCapabilityOf(scoped({
			sessionProjections: legacyShape(true),
			sessionQuery: observableQuery,
		})),
		{ version: 1, supported: true, unloaded: true, truncated: true },
	);
	assert.deepEqual(
		teamModeCapabilityOf(scoped({
			sessionProjections: legacyShape(true),
			agentTeams: teamService,
		})),
		{ supported: true, readable: true, writable: true },
	);
});

test("0.3.0 形状：viewCells(refs>0) 被识别为已注册", () => {
	assert.deepEqual(
		turnOutlineCapabilityOf(scoped({
			sessionProjections: viewCellsShape(true),
			sessionQuery: observableQuery,
		})),
		{ version: 1, supported: true, unloaded: true, truncated: true },
	);
	assert.deepEqual(
		teamModeCapabilityOf(scoped({
			sessionProjections: viewCellsShape(true),
			agentTeams: teamService,
		})),
		{ supported: true, readable: true, writable: true },
	);
	// 两个键分别独立判断：只注册 turnOutline 时 teamMode 仍不可读。
	assert.equal(
		sessionProjectionRegistered(scoped({
			sessionProjections: { viewCells: new Map([["turnOutline", { refs: 1 }]]) },
		}), "agentTeam"),
		false,
	);
});

test("0.3.0 形状：refs=0（已 dispose）不算注册", () => {
	assert.deepEqual(
		turnOutlineCapabilityOf(scoped({
			sessionProjections: viewCellsShape(true, 0),
			sessionQuery: observableQuery,
		})),
		{ version: 1, supported: false },
	);
	assert.deepEqual(
		teamModeCapabilityOf(scoped({
			sessionProjections: viewCellsShape(true, 0),
			agentTeams: teamService,
		})),
		{ supported: false, readable: false, writable: true },
	);
});

test("两种形状都缺：保持降级（false），不抛错", () => {
	assert.deepEqual(
		turnOutlineCapabilityOf(scoped({ sessionProjections: {}, sessionQuery: observableQuery })),
		{ version: 1, supported: false },
	);
	assert.deepEqual(
		teamModeCapabilityOf(scoped({ sessionProjections: {}, agentTeams: teamService })),
		{ supported: false, readable: false, writable: true },
	);
	assert.deepEqual(
		turnOutlineCapabilityOf(scoped({ sessionQuery: observableQuery })),
		{ version: 1, supported: false },
	);
});

test("读取抛错：sessionProjections 探测降级为 false，不抛错", () => {
	// turnOutline 的 `ctx.get("sessionQuery")` 保持上游原式（cordis 的 ctx.get 对缺失
	// 服务返回 undefined，不抛）；本补丁只给投影注册探测加形状回退，不扩大 try/catch 面。
	assert.throws(() => turnOutlineCapabilityOf({ get() { throw new Error("boom"); } }), /boom/);
	assert.deepEqual(
		teamModeCapabilityOf({ get() { throw new Error("boom"); } }),
		{ supported: false, readable: false, writable: false },
	);
	// 旧形状的 has() 抛错 → 继续尝试新形状（0.3 形状最终命中 true）。
	const throwingLegacy = {
		registrations: { has() { throw new Error("legacy-boom"); } },
		viewCells: new Map([["turnOutline", { refs: 1 }]]),
	};
	assert.equal(sessionProjectionRegistered(scoped({ sessionProjections: throwingLegacy }), "turnOutline"), true);
	// 新形状的 get() 抛错 → false。
	const throwingCells = {
		viewCells: { get() { throw new Error("cells-boom"); } },
	};
	assert.equal(sessionProjectionRegistered(scoped({ sessionProjections: throwingCells }), "turnOutline"), false);
});

test("0.3.0 形状：只认数值安全正整数 refs（畸形条目一律降级）", () => {
	// `{}`、NaN、字符串、布尔、0/负数、条目本身假值都不算注册。
	// 0.3.0 的真实条目是 `{def, cells, refs}`；这里逐形状验证公开能力位，两个能力都覆盖。
	const cases = [
		["cell {}", {}, false],
		["cell {refs: NaN}", { refs: Number.NaN }, false],
		["cell {refs: Infinity}", { refs: Number.POSITIVE_INFINITY }, false],
		['cell {refs: "3"}', { refs: "3" }, false],
		["cell {refs: true}", { refs: true }, false],
		["cell {refs: false}", { refs: false }, false],
		["cell {refs: null}", { refs: null }, false],
		["cell {refs: undefined}", { refs: undefined }, false],
		["cell {refs: 3.5}", { refs: 3.5 }, false],
		["cell {refs: 0}", { refs: 0 }, false],
		["cell {refs: -1}", { refs: -1 }, false],
		["cell false", false, false],
		["cell {refs: 1}", { refs: 1 }, true],
		["cell {refs: 10}", { refs: 10 }, true],
	];
	for (const [label, cell, expected] of cases) {
		assert.deepEqual(
			turnOutlineCapabilityOf(scoped({
				sessionProjections: { viewCells: new Map([["turnOutline", cell]]) },
				sessionQuery: observableQuery,
			})),
			expected
				? { version: 1, supported: true, unloaded: true, truncated: true }
				: { version: 1, supported: false },
			`turnOutline ${label}`,
		);
		assert.deepEqual(
			teamModeCapabilityOf(scoped({
				sessionProjections: { viewCells: new Map([["agentTeam", cell]]) },
				agentTeams: teamService,
			})),
			{ supported: expected, readable: expected, writable: true },
			`teamMode ${label}`,
		);
	}
});

test("0.3.0 形状：viewCells 非 Map/Array、get 抛错都降级为 false", () => {
	const contexts = [
		["viewCells: []", { viewCells: [] }],
		["viewCells: {}", { viewCells: {} }],
		["viewCells.get throws", { viewCells: { get() { throw new Error("cells-boom"); } } }],
	];
	for (const [label, sessionProjections] of contexts) {
		assert.equal(sessionProjectionRegistered(scoped({ sessionProjections }), "turnOutline"), false, label);
		assert.deepEqual(
			turnOutlineCapabilityOf(scoped({ sessionProjections, sessionQuery: observableQuery })),
			{ version: 1, supported: false },
			label,
		);
		assert.deepEqual(
			teamModeCapabilityOf(scoped({ sessionProjections, agentTeams: teamService })),
			{ supported: false, readable: false, writable: true },
			label,
		);
	}
});

test("观察接口仍参与 turnOutline 判定（0.3 形状也不能绕过）", () => {
	assert.deepEqual(
		turnOutlineCapabilityOf(scoped({
			sessionProjections: viewCellsShape(true),
			sessionQuery: {},
		})),
		{ version: 1, supported: false },
	);
});

// 宿主 dsh-app-boot 用 `{includePrerelease:true}` 校验 peer，因此这里与
// host-compat-022 一样覆盖两种模式：0.3.0/0.4.0 全形态接受，0.4.1/0.5.0（含预发布）拒绝。
test("peer 范围双模式：0.3.0/0.4.0 接受、0.4.1/0.5.0 拒绝（宿主 includePrerelease 语义）", async () => {
	const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
	const peerLock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"))
		.packages[""].peerDependencies;
	for (const name of [
		"@deepseek-ai/dsh-credentials",
		"@deepseek-ai/dsh-llm",
		"@deepseek-ai/dsh-sandbox-policy",
		"@deepseek-ai/dsh-scope",
	]) {
		const range = manifest.peerDependencies[name];
		assert.equal(range, peerLock[name], `${name} manifest/lock differ`);
		for (const [mode, options] of [["default", undefined], ["includePrerelease", { includePrerelease: true }]]) {
			const satisfies = (version) => semver.satisfies(version, range, options);
			for (const version of ["0.3.0-0", "0.3.0-alpha.1", "0.3.0-rc.1", "0.3.0", "0.4.0-0", "0.4.0-alpha.1", "0.4.0-rc.1", "0.4.0"]) {
				assert.equal(satisfies(version), true, `${name}@${version} must be accepted (${mode})`);
			}
			for (const version of ["0.4.1-rc.1", "0.4.1", "0.5.0-rc.1", "0.5.0"]) {
				assert.equal(satisfies(version), false, `${name} must reject ${version} (${mode})`);
			}
		}
	}
});
