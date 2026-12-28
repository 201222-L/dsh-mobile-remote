/**
 * **端点名契约**（离线、确定性；不需要真宿主）。
 *
 * 背景：0.2.3-alpha.4 从 `@deepseek-ai/dsh-api-remotes` 里删除了 `session/modelCatalog`，
 * 改名为 `models/catalog`。这类破坏在运行时是**静默**的（`/m/api/catalog` 返回 200 + 空列表），
 * 所以真正的回归护栏必须离线可跑：运行时只能看到「空列表」，看不到「端点名不在了」。
 *
 * 夹具来自各版本 @deepseek-ai/dsh-api-remotes 的 lib/client.js。
 * 0.1.2-rc.1 取 descriptors 的 id 中 # 后的端点，其余版本取下表的键。
 * 重新生成夹具（需要网络；只读抽取，不改宿主）：
 *   npm pack @deepseek-ai/dsh-api-remotes@<version> && tar -xzf ... \
 *     && grep -oP '"[a-zA-Z][a-zA-Z0-9_]*\/[a-zA-Z][a-zA-Z0-9_]*":\{service:' lib/client.js \
 *     | sed 's/":{service:$//;s/^"//' | sort -u
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { RPC_ENDPOINT_CANDIDATES } from "../lib/index.js";

const fixture = JSON.parse(await readFile(new URL("./fixtures/host-endpoints.json", import.meta.url), "utf8"));
const docs = await readFile(new URL("../docs/09-compatibility.md", import.meta.url), "utf8");

/** 受支持宿主代际（与 docs/09-compatibility.md 的声明式范围一致）。 */
const EXPECTED_COUNTS = {
	"0.1.2-rc.1": 74, "0.2.2-rc.5": 158, "0.2.3-alpha.3": 167,
	"0.2.3-alpha.4": 168, "0.3.0-rc.1": 170, "0.3.0-rc.4": 172,
	"0.4.0-alpha.1": 175, "0.4.0-rc.1": 175,
};
const SUPPORTED = Object.keys(EXPECTED_COUNTS);

test("端点夹具：各代宿主端点条数与事实表一致，且与文档支持矩阵同步", () => {
	assert.deepEqual(Object.keys(fixture).sort(), [...SUPPORTED].sort());
	for (const version of SUPPORTED) {
		assert.equal(fixture[version].length, EXPECTED_COUNTS[version], `${version} 端点条数变化 → 夹具过期，需按文件头方法重新生成`);
		assert.equal(new Set(fixture[version]).size, fixture[version].length, `${version} 端点重复`);
		assert.equal(fixture[version].every((name) => /^[a-zA-Z][a-zA-Z0-9]*\/[a-zA-Z][a-zA-Z0-9]*$/.test(name)), true);
		// 夹具与文档互为防过期：新增/删除支持版本时两处必须同时更新
		assert.equal(docs.includes(version), true, `docs/09-compatibility.md 必须声明支持 ${version}`);
	}
});

test("0.4.0 端点变化：均移除 session/page，rc.1 将 session/search 换为 session/searchStream", () => {
	for (const version of ["0.4.0-alpha.1", "0.4.0-rc.1"]) {
		assert.equal(fixture[version].includes("session/page"), false, `${version} 不应再有 session/page`);
	}
	assert.equal(fixture["0.4.0-alpha.1"].includes("session/search"), true);
	assert.equal(fixture["0.4.0-alpha.1"].includes("session/searchStream"), false);
	assert.equal(fixture["0.4.0-rc.1"].includes("session/search"), false);
	assert.equal(fixture["0.4.0-rc.1"].includes("session/searchStream"), true);
});

test("端点契约：每个候选序列在每一代受支持宿主里都至少有一个端点存在", () => {
	for (const [method, candidates] of Object.entries(RPC_ENDPOINT_CANDIDATES)) {
		assert.ok(Array.isArray(candidates) && candidates.length > 0, `${method} 必须有候选序列`);
		assert.equal(new Set(candidates).size, candidates.length, `${method} 候选重复`);
		for (const version of SUPPORTED) {
			const present = candidates.filter((endpoint) => fixture[version].includes(endpoint));
			assert.ok(present.length >= 1, `${method} 在 ${version} 下无可用端点：候选 ${candidates.join(" | ")}`);
		}
	}
});

test("模型目录端点：旧名属于 rc.5/alpha.3，新名属于 alpha.4，且旧名优先", () => {
	const candidates = RPC_ENDPOINT_CANDIDATES["session.models"];
	assert.deepEqual(candidates, ["session/modelCatalog", "models/catalog"], "旧名必须优先（当前主流宿主零额外调用）");
	assert.equal(fixture["0.2.2-rc.5"].includes("session/modelCatalog"), true);
	assert.equal(fixture["0.2.3-alpha.3"].includes("session/modelCatalog"), true);
	// alpha.4 把旧名删了——这就是 P0
	assert.equal(fixture["0.2.3-alpha.4"].includes("session/modelCatalog"), false);
	assert.equal(fixture["0.2.2-rc.5"].includes("models/catalog"), false);
	assert.equal(fixture["0.2.3-alpha.4"].includes("models/catalog"), true);
	// 文档必须同时写清两代名字（否则读者会以为只有旧名）
	assert.equal(docs.includes("models/catalog"), true);
	assert.equal(docs.includes("session/modelCatalog"), true);
});

test("端点契约：插件声明的候选名都必须真的存在于某一代受支持宿主（防拼写漂移）", () => {
	for (const [method, candidates] of Object.entries(RPC_ENDPOINT_CANDIDATES)) {
		for (const endpoint of candidates) {
			const known = SUPPORTED.some((version) => fixture[version].includes(endpoint));
			assert.equal(known, true, `${method} 的候选 ${endpoint} 不在任何一代受支持宿主的端点表里`);
		}
	}
});
