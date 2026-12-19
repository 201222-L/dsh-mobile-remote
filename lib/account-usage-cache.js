// 用量与额度快照缓存（GitHub #113 抽出独立模块以便单测）。
// 语义与 v3.1.5 一致：
// - 成功快照（failedCount === 0，含账号级失败）进程内保留 60 秒；
// - refresh=1 绕过快照，但 2 秒内连点复用现有快照，避免放大上游请求；
// - 并发请求共享同一轮 in-flight 查询；
// - 来源级失败（failedCount > 0）不缓存且清掉旧快照；
// - 整份快照在查询完成后一次性原子替换。

export function createAccountUsageCache({
	query,
	ttlMs = 60_000,
	forceDebounceMs = 2_000,
	now = () => Date.now(),
} = {}) {
	if (typeof query !== "function") throw new TypeError("query must be a function");
	let cache = null; // { at, body }
	let inFlight = null;
	let lastForcedAt = 0;

	return {
		async get(forceRefresh = false) {
			const current = now();
			const canUseCache = (!forceRefresh || current - lastForcedAt < forceDebounceMs)
				&& cache !== null
				&& current - cache.at < ttlMs;
			if (canUseCache) return cache.body;
			if (!inFlight) {
				if (forceRefresh) lastForcedAt = current;
				inFlight = Promise.resolve()
					.then(() => query())
					.then((body) => {
						if (body?.failedCount === 0) cache = { at: now(), body };
						else cache = null;
						return body;
					})
					.finally(() => {
						inFlight = null;
					});
			}
			return inFlight;
		},
	};
}
