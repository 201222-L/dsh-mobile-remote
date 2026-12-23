/**
 * **白名单**假网关（测试夹具）。
 *
 * 为什么需要它：仓库里既有的假宿主对**未声明端点**一律回 `{ok:true, value:{}}`，
 * 于是「端点改名」这类破坏（0.2.3-alpha.4 把 `session/modelCatalog` 改名为 `models/catalog`）
 * 在任何测试里都不会红——这正是端点改名类回归的盲区。
 *
 * 这里反过来：只应答白名单里的端点，未命中返回 alpha.4 网关真实使用的
 * `gateway/invocation-unavailable`（`dsh-api-gateway` 的 `resolveSrcDescriptor`：
 * "no active Remote method exports this endpoint"）。
 *
 * 用法：
 *   const { gateway, calls } = createFakeGateway({
 *     endpoints: {
 *       "models/catalog": { groups: [...], default: { provider, model } },   // 值 / 构造函数 / 错误规格
 *       "session/selectModel": () => ({}),
 *       "session/modelCatalog": { error: { code: "gateway/invocation-unavailable" } }, // 显式报错
 *     },
 *   });
 *   // calls = [{ endpoint, args }, ...]（按调用顺序；用于断言"只探测一次"/"载荷恒为 {}"）
 */

export const ENDPOINT_ABSENT_CODE = "gateway/invocation-unavailable";

const invocationUnavailable = () => ({
	ok: false,
	error: { code: ENDPOINT_ABSENT_CODE, message: "no active Remote method exports this endpoint" },
});

/**
 * @param {object} options
 * @param {Record<string, unknown>} [options.endpoints] 白名单：端点 → 结果值 / 构造函数 / 错误规格
 * @param {(request: object) => AsyncIterable<unknown>} [options.stream] 基线流（session/control 等）
 */
export function createFakeGateway({ endpoints = {}, stream } = {}) {
	const calls = [];
	const respond = (endpoint, payload) => {
		calls.push({ endpoint, args: payload?.args });
		if (!Object.hasOwn(endpoints, endpoint)) return invocationUnavailable();
		const entry = endpoints[endpoint];
		const value = typeof entry === "function" ? entry(payload) : entry;
		// 显式错误规格（`{ error: { code } }`）或 Error 实例：按网关失败返回，而不是当成结果值。
		if (value instanceof Error) {
			return { ok: false, error: { code: value.code ?? "gateway/internal", message: value.message } };
		}
		if (value && typeof value === "object" && Object.hasOwn(value, "error") && value.ok !== true) {
			return { ok: false, error: value.error };
		}
		return { ok: true, value };
	};
	return {
		calls,
		// 四参形态（0.2.x）：apiRpc 按 invokeRpc.length >= 3 判代际，缺参会让老代际分支被选中。
		gateway: {
			async invokeRpc(endpoint, payload, signal, peer) {
				void signal;
				void peer;
				return respond(endpoint, payload);
			},
			async stream(request) {
				if (typeof stream === "function") return stream(request);
				return (async function* () {
					yield { type: "baseline", value: { projections: {} } };
				})();
			},
		},
		/** 某个端点被调用的次数（探测断言用）。 */
		countOf(endpoint) {
			return calls.filter((call) => call.endpoint === endpoint).length;
		},
		/** 只保留端点名的调用序列（断言"只用旧名"用）。 */
		endpointsCalled() {
			return calls.map((call) => call.endpoint);
		},
	};
}
