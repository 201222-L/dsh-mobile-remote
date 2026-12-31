// 工作区路径统一解析。
//
// 旧版 DSH 的 Workspace 快照带 `path`；DSH 0.4 的 Workspace 只有
// `id/defaultEnvironmentId/title/sessionIds`，路径由环境存储的
// `environments.mainDirectory(defaultEnvironmentId)` 给出。所有宿主消费者
// 都从可信 workspaceRegistry 派生路径，不伪造授权根；任何缺失/异常都按
// 无路径 fail-closed，不能抛出打断整个路由。

/** 安全读取 workspaceRegistry.list()：非数组/抛错一律当作空列表。 */
export function workspacesOf(registry) {
	try {
		const list = registry?.list?.();
		return Array.isArray(list) ? list.filter((entry) => entry !== null && typeof entry === "object") : [];
	} catch {
		return [];
	}
}

/**
 * 解析单个工作区的目录路径。
 *
 * 1. 旧字段 `path` 为非空字符串时优先（兼容旧版宿主/旧 fixture）。
 * 2. 否则调用 `registry.environments.mainDirectory(defaultEnvironmentId)`（DSH 0.4）。
 * 3. 缺字段、非字符串、空串或调用抛错一律返回空串，不伪造路径。
 */
export function workspacePathOf(registry, workspace) {
	try {
		if (workspace === null || typeof workspace !== "object") return "";
		const direct = workspace.path;
		if (typeof direct === "string" && direct !== "") return direct;
		const environmentId = workspace.defaultEnvironmentId;
		if (typeof environmentId !== "string" || environmentId === "") return "";
		const environments = registry?.environments;
		if (typeof environments?.mainDirectory !== "function") return "";
		const resolved = environments.mainDirectory.call(environments, environmentId);
		return typeof resolved === "string" && resolved !== "" ? resolved : "";
	} catch {
		return "";
	}
}

/** 所有工作区的去重非空路径（保持 registry 顺序）；异常条目跳过。 */
export function workspaceRootsOf(registry) {
	const roots = [];
	const seen = new Set();
	for (const workspace of workspacesOf(registry)) {
		const path = workspacePathOf(registry, workspace);
		if (path === "" || seen.has(path)) continue;
		seen.add(path);
		roots.push(path);
	}
	return roots;
}

/**
 * `/api/workspaces` 的稳定投影：`{id, path, title, sessionIds}`。
 * DSH 0.4 由环境派生 path；缺失/异常给空串（不伪造），保留 id/title/sessionIds，
 * 让 App 仍能显示工作区标题但不会把它当作有效路径选中。非对象条目跳过。
 */
export function workspaceListOf(registry) {
	return workspacesOf(registry).map((workspace) => ({
		id: workspace.id,
		path: workspacePathOf(registry, workspace),
		title: workspace.title,
		sessionIds: Array.isArray(workspace.sessionIds) ? [...workspace.sessionIds] : [],
	}));
}
