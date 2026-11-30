// issue #106：手机端「电脑端设置（只读）」的**宿主侧投影与二次脱敏**。
//
// 为什么不能只信宿主：`settings.describe({redactSecrets:true})` 会剥掉
// `role('secret')` 字段，但本插件仍要自己做一遍，理由有三：
//   1. 我们是**另一条 wire**（`/m/api/host-settings`），脱敏逻辑不能只存在于上游一处；
//   2. 白名单之外的字段（`baseURL`、`headers`、`cwd`…）宿主不会剥，投影时必须
//      **整段不取**；只取白名单叶子能从根上避免"顺手带出去"；
//   3. `value`/`base`/`user` 三层都可能旁路泄露（默认值层最容易被忘），必须逐层处理。
//
// 本模块是**纯函数**（不碰 ctx、不写日志、不读文件、不回显原文），由 `lib/index.js`
// 注入 `settings` 服务与既有严格读取器，便于用假设置做负例测试。
//
// 失败即关（fail-closed），且**整段而不是半段**：
//   - 读不到 / describe 形状漂移 / schema 解析失败 / 脱敏异常 → 该命名空间不返回任何字段；
//   - 任何白名单字段的**值**或**键名**过不了擦除器（绝对路径、URL、形似凭据、过长、
//     非标量）→ 整个命名空间 fail-closed，绝不"先给一半"；
//   - secret 只给 `{path, set}`，永不带值/长度/前缀。
import { types as utilTypes } from "node:util";

import {
	HOST_SETTINGS_GROUPS,
	HOST_SETTINGS_WHITELIST,
	HOST_SETTINGS_WHITELIST_VERSION,
	hostSettingsWhitelistIsEmpty,
} from "./host-settings-whitelist.js";

/** 单个命名空间最多产出的字段数（防御异常 schema / 巨大 dict 展开）。 */
const MAX_FIELDS_PER_NAMESPACE = 200;
/** 一个 dict/数组通配展开的项数上限（超过即形状异常，fail-closed）。 */
const MAX_WILDCARD_ITEMS = 50;
/** 展示值的最大字符数；超过即 fail-closed（长文本多半是正文/提示词，不属于设置项）。 */
const MAX_VALUE_TEXT = 512;
/** schema/值递归深度上限（懒加载 schema 可能成环）。 */
const MAX_DEPTH = 24;
/**
 * 每 namespace 的 schema 访问预算（节点/边展开次数）。仅用于本插件投影阶段阻止
 * 共享 DAG 的指数展开；数值是保守实现上限，**不是性能基准结论**。超限即该
 * namespace fail-closed，返回稳定原因码，不回显任何中间值。
 */
const SCHEMA_VISIT_BUDGET = 10000;

/**
 * 键名黑名单（**精确名**比较，不做子串匹配）。
 *
 * 用子串会把 `maxTokens` / `contextWindow` 这类正常字段误伤；用精确名既挡住凭据类键，
 * 又不会把额度/窗口字段当成 secret。schema 声明的 secret 另走 `role` 通路，两条取并集。
 */
const DENY_KEY_NAMES = new Set([
	"key",
	"apikey",
	"secret",
	"token",
	"accesstoken",
	"refreshtoken",
	"sessiontoken",
	"bearertoken",
	"password",
	"passwd",
	"passphrase",
	"authorization",
	"cookie",
	"cookies",
	"credential",
	"credentials",
	"privatekey",
	"apikeyenv",
	"headers",
]);

/**
 * 嵌入检测用正则（**不锚定开头**）。
 *
 * 设计稿要求「绝对路径、baseURL 里的 userinfo、token/密码/API key、连接串一律不进响应」。
 * 这些内容可能**嵌在自由文本中间**（例如 `displayName: "gateway https://h/v1"`），
 * 所以只查开头不够 —— 任何位置命中都 fail-closed。
 *
 * 全部用 RegExp 构造，避免字面量里的 `/` 与转义混淆。
 */
const EMBEDDED_URL = new RegExp("[a-z][a-z0-9+.-]*://[^\\s]", "i");
/** 路径边界：行首，或空白/引号/括号/分隔符之后。 */
const PATH_BOUNDARY = "(?:^|[\\s\"'`(=,;:])";
const EMBEDDED_HOME_PATH = new RegExp(PATH_BOUNDARY + "~" + "[/\\\\]");
const EMBEDDED_DRIVE_PATH = new RegExp(PATH_BOUNDARY + "[A-Za-z]:[/\\\\]");
const EMBEDDED_UNC_PATH = new RegExp(PATH_BOUNDARY + "\\\\\\\\[^\\s\\\\]");
const EMBEDDED_POSIX_PATH = new RegExp(PATH_BOUNDARY + "/(?=[^\\s/])");
/**
 * 连接串形态：`k=v` 至少两对，**允许末尾无分号**。
 *
 * 旧写法 `(?:k=v;){2,}` 要求每组以分号结尾，`Server=a;User=b` 这种没有尾分号的
 * 常见连接串会漏过。这里改为「两条以上赋值、以分号或空白分隔」。
 */
const EMBEDDED_CONNECTION_STRING = new RegExp(
	"(?:^|[\\s;(])(?:[A-Za-z][\\w.-]*\\s*=\\s*[^;\\s]+[;\\s]+)+[A-Za-z][\\w.-]*\\s*=\\s*[^;\\s]+",
);


/**
 * 凭据形态的**无边界**检测（供字典键使用）。
 *
 * 字典键没有"合法嵌入"的场景：`route-sk-live-…` 这种键本身就是可疑的。
 * 与值检测的区别只是去掉边界要求——**更严格**，但只作用于键。
 */
const ANYWHERE_CREDENTIAL = new RegExp(
	"(?:sk[-_][A-Za-z0-9]|sk-proj-|ghp_|gho_|ghs_|github_pat_|xox[bo]p?-|AKIA[0-9A-Z]{4,}|" +
	"ASIA[0-9A-Z]{4,}|bearer\\s|basic\\s|-----BEGIN\\s)",
	"i",
);

/**
 * 已知凭据前缀的**任意位置**检测（边界感知）。
 *
 * 覆盖 `sk-` / `ghp_` / `xoxb-` / `AKIA` / `Bearer ` / PEM 头等。
 * 前缀前必须是行首或边界字符，避免误伤 `musk-...` 这类普通词。
 * **注意**：这只是启发式兜底，不能证明任意文本绝对无秘密 ——
 * 证明不了的一律按 fail-closed 处理（见 `scrubScalar` 的高熵/长度规则）。
 */
const EMBEDDED_CREDENTIAL_PREFIX = new RegExp(
	PATH_BOUNDARY +
	"(?:sk[-_]|sk-proj-|ghp_|gho_|ghs_|github_pat_|xoxb-|xoxp-|AKIA|ASIA|" +
	"bearer\\s|basic\\s|-----BEGIN\\s)",
	"i",
);
/** 形似凭据的值前缀（命中即 fail-closed，不回显原文）。 */
const CREDENTIAL_VALUE_PREFIXES = [
	"sk-",
	"sk_",
	"ghp_",
	"gho_",
	"ghs_",
	"github_pat_",
	"xoxb-",
	"xoxp-",
	"akia",
	"asia",
	"bearer ",
	"basic ",
	"-----begin ",
];

/** 只允许出现在 dict 键/数组下标里的安全字符（挡住把路径/URL/凭据塞进键名）。 */
const SAFE_KEY_SEGMENT = /^[A-Za-z0-9._:@+-]{1,128}$/;

/** 判断是否普通对象（可递归）。 */
const isPlainRecord = (value) =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * JSON 形状深比较（值都是 JSON 形状，够用且不引入依赖）。
 *
 * 仅在有界的小对象上使用；对 describe 返回的任意大对象不要直接深比较。
 */
const sameJson = (a, b) => {
	if (a === b) return true;
	if (typeof a !== typeof b) return false;
	if (a === null || b === null) return false;
	if (typeof a !== "object") return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	if (Array.isArray(a)) {
		return a.length === b.length && a.every((item, index) => sameJson(item, b[index]));
	}
	const ak = Object.keys(a);
	const bk = Object.keys(b);
	if (ak.length !== bk.length) return false;
	return ak.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]));
};

/**
 * 从 settings.describe() 返回值构建**受预算控制、惰性-free 的 detached 数据快照**。
 *
 * 关键:在读取任何值之前先用 util.types.isProxy 拒绝 Proxy(trap 不执行),只用 own enumerable
 * data descriptor 取值(getter/accessor 不执行),拒 symbol/非枚举附加项/未知原型/数组孔与
 * 附加属性。比较与最终投影**都只用该快照**,后续 readSection 回调或宿主 mutation 改原对象
 * 都不会影响输出(消除 TOCTOU)。不修改/冻结原对象。
 *
 * 预算只覆盖本比较器已枚举的后续处理,不覆盖宿主 describe 的同步读取/解析、JS 枚举的
 * 预分配或同线程恶意代理;不作端到端资源上限承诺。
 */
const SNAP_MAX_NODES = 2048;
const SNAP_MAX_BYTES = 65536;
const SNAP_MAX_DEPTH = 24;
const CMP = Object.freeze({ EQUAL: "EQUAL", DIFFERENT: "DIFFERENT", UNKNOWN: "UNKNOWN" });
const PROJECT_FIELDS = ["schema", "value", "base", "user", "secrets", "revision", "applies"];
const SNAP_ERR = Symbol("snapshot-unreadable");
const dataDesc = (obj, key) => {
	if (utilTypes.isProxy(obj)) throw SNAP_ERR;
	const d = Object.getOwnPropertyDescriptor(obj, key);
	if (!d || !("value" in d) || d.enumerable !== true) throw SNAP_ERR;
	return d.value;
};
const snapshotValue = (value, ctx, depth, active) => {
	if (++ctx.nodes > SNAP_MAX_NODES || depth > SNAP_MAX_DEPTH) throw SNAP_ERR;
	if (value === null || value === undefined) return value;
	const t = typeof value;
	if (t === "string") {
		ctx.bytes += Buffer.byteLength(value, "utf8");
		if (ctx.bytes > SNAP_MAX_BYTES) throw SNAP_ERR;
		return value;
	}
	if (t === "number") {
		if (!Number.isFinite(value)) throw SNAP_ERR;
		return value; // 保留 -0；比较阶段按 Object.is 区分
	}
	if (t === "boolean") return value;
	if (t !== "object") throw SNAP_ERR; // function/symbol/bigint
	if (utilTypes.isProxy(value)) throw SNAP_ERR;
	if (active.has(value)) throw SNAP_ERR; // 环
	if (Array.isArray(value)) {
		const keys = Reflect.ownKeys(value);
		for (const k of keys) {
			if (k === "length") continue;
			if (typeof k !== "string" || !/^(0|[1-9]\d*)$/.test(k)) throw SNAP_ERR;
			if (Number(k) >= value.length) throw SNAP_ERR;
		}
		const out = [];
		const next = new Set(active).add(value);
		for (let i = 0; i < value.length; i += 1) {
			out.push(snapshotValue(dataDesc(value, String(i)), ctx, depth + 1, next));
		}
		return out;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) throw SNAP_ERR;
	const keys = Reflect.ownKeys(value);
	const out = Object.create(null);
	const next = new Set(active).add(value);
	for (const k of keys) {
		if (typeof k !== "string") throw SNAP_ERR;
		ctx.bytes += Buffer.byteLength(k, "utf8");
		if (ctx.bytes > SNAP_MAX_BYTES) throw SNAP_ERR;
		out[k] = snapshotValue(dataDesc(value, k), ctx, depth + 1, next);
	}
	return out;
};
/** 构造一行的 detached 快照；ns 由调用方从已验证 descriptor 取得，避免重复读取。 */
const snapshotRow = (row, ns, ctx) => {
	if (utilTypes.isProxy(row)) throw SNAP_ERR;
	const proto = Object.getPrototypeOf(row);
	if (proto !== Object.prototype && proto !== null) throw SNAP_ERR;
	const out = Object.create(null);
	out.ns = ns;
	for (const name of PROJECT_FIELDS) {
		if (!Object.hasOwn(row, name)) continue; // 缺失与 own undefined 区分
		out[name] = snapshotValue(dataDesc(row, name), ctx, 0, new Set());
	}
	return out;
};
/** 对两个已 detached 的快照做顺序敏感结构比较；双方字节/节点累计，深度显式递增。 */
const cmpSnapshot = (a, b, ctx, depth, activeA, activeB) => {
	if (++ctx.nodes > SNAP_MAX_NODES || depth > SNAP_MAX_DEPTH) return CMP.UNKNOWN;
	if (typeof a !== typeof b) return CMP.DIFFERENT;
	if (a === null || b === null) return a === b ? CMP.EQUAL : CMP.DIFFERENT;
	if (typeof a === "undefined") return CMP.EQUAL; // 两侧 own undefined 相等
	if (typeof a === "number") {
		if (!Number.isFinite(a) || !Number.isFinite(b)) return CMP.UNKNOWN;
		return Object.is(a, b) ? CMP.EQUAL : CMP.DIFFERENT; // 0/-0 保守不同
	}
	if (typeof a === "string") {
		ctx.bytes += Buffer.byteLength(a, "utf8") + Buffer.byteLength(b, "utf8");
		if (ctx.bytes > SNAP_MAX_BYTES) return CMP.UNKNOWN;
		return a === b ? CMP.EQUAL : CMP.DIFFERENT;
	}
	if (typeof a === "boolean") return a === b ? CMP.EQUAL : CMP.DIFFERENT;
	if (typeof a !== "object") return CMP.UNKNOWN;
	const isArrA = Array.isArray(a), isArrB = Array.isArray(b);
	if (isArrA !== isArrB) return CMP.DIFFERENT;
	if (activeA.has(a) || activeB.has(b)) return CMP.UNKNOWN;
	const nextA = new Set(activeA).add(a), nextB = new Set(activeB).add(b);
	if (isArrA) {
		if (a.length !== b.length) return CMP.DIFFERENT;
		for (let i = 0; i < a.length; i += 1) {
			const r = cmpSnapshot(a[i], b[i], ctx, depth + 1, nextA, nextB);
			if (r !== CMP.EQUAL) return r;
		}
		return CMP.EQUAL;
	}
	const keysA = Object.keys(a), keysB = Object.keys(b);
	if (keysA.length !== keysB.length) return CMP.DIFFERENT;
	for (let i = 0; i < keysA.length; i += 1) {
		const k = keysA[i];
		ctx.bytes += Buffer.byteLength(k, "utf8") * 2;
		if (ctx.bytes > SNAP_MAX_BYTES) return CMP.UNKNOWN;
		if (k !== keysB[i]) return CMP.DIFFERENT; // 顺序敏感
		const r = cmpSnapshot(a[k], b[k], ctx, depth + 1, nextA, nextB);
		if (r !== CMP.EQUAL) return r;
	}
	return CMP.EQUAL;
};
const compareProjectRows = (a, b, ctx) => cmpSnapshot(a, b, ctx, 0, new Set(), new Set());

/**
 * 比较两次 detached 行快照的“可见投影语义”。schemastery volatileForm 每次 toJSON
 * 都会生成新 uid，直接比 schema UID 会把语义相同的正常 schema 误判为变化；
 * 这里比较 schema 的**结构与 role 等语义**（忽略 uid 编号）、value/base/user/secrets/
 * revision/applies 的所有内容。任一项不同 → false（由调用方 fail-closed）。
 */
/**
 * schemastery toJSON 信封的**语义图比较**（task-64 契约）：
 *   - envelope 根 uid 是引用，双方数字可不同，各自解析 refs[uid] 后从 root 配对；
 *   - refs 表键只是局部引用身份，不按数值排序配对；按 DFS 首次到达建立 A→B / B→A 一一映射；
 *   - 只有真正的引用槽（object.dict 各值、dict/array/lazy/transform.inner、dict.sKey、
 *     tuple/union/intersect.list 元素、root uid）才解引用重映射；
 *   - meta.*、const.value、bitset.bits、dict 里名为 uid 的普通字段等**字面数字**保持原样比较；
 *   - 共享/不同节点的真实拓扑、role、分支顺序、环均按图比较；语义相同但 UID 分配顺序
 *     不同应 EQUAL。无法证明的形态返回 false（调用方 fail-closed）。
 */
const SCHEMA_CMP_MAX_NODES = 4096;
const compareSchemaSemantic = (sa, sb) => {
	if (sa === sb) return true;
	if (!isPlainRecord(sa) || !isPlainRecord(sb)) return false;
	const refsA = sa.refs, refsB = sb.refs;
	if (!isPlainRecord(refsA) || !isPlainRecord(refsB)) return false;
	if (typeof sa.uid !== "number" || typeof sb.uid !== "number") return false;
	const resolve = (refs, slot) => {
		if (typeof slot !== "number" || !Number.isInteger(slot) || !Object.hasOwn(refs, slot)) return null;
		const node = refs[slot];
		return isPlainRecord(node) ? node : null;
	};
	const rootA = resolve(refsA, sa.uid), rootB = resolve(refsB, sb.uid);
	if (!rootA || !rootB) return false;
	const fwd = new Map(), rev = new Map();
	let nodes = 0;
	const unusedA = new Set(Object.keys(refsA).map(Number));
	const unusedB = new Set(Object.keys(refsB).map(Number));
	const bind = (a, b) => {
		if (fwd.has(a) && fwd.get(a) !== b) return false;
		if (rev.has(b) && rev.get(b) !== a) return false;
		fwd.set(a, b); rev.set(b, a);
		unusedA.delete(a); unusedB.delete(b);
		return true;
	};
	const literal = (a, b) => {
		if (a === b) return true;
		if (a === null || b === null || typeof a !== typeof b) return false;
		if (Array.isArray(a) || Array.isArray(b)) {
			if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
			return a.every((x, i) => literal(x, b[i]));
		}
		if (typeof a === "object") {
			const ka = Object.keys(a), kb = Object.keys(b);
			if (ka.length !== kb.length) return false;
			return ka.every((k) => Object.hasOwn(b, k) && literal(a[k], b[k]));
		}
		return false;
	};
	// 已知引用槽：返回 [[key, childSlot]]，未识别可能影响语义的字段 → null。
	const refSlots = (node) => {
		const t = node.type;
		if (typeof t !== "string") return null;
		const out = [];
		if (t === "object") {
			if (!isPlainRecord(node.dict)) return null;
			for (const [k, v] of Object.entries(node.dict)) {
				if (typeof v !== "number") return null; // inline schema 无法证明，局部失败
				out.push([`dict:${k}`, v]);
			}
		} else if (["dict", "array", "lazy", "transform"].includes(t)) {
			if (typeof node.inner !== "number") return null;
			out.push(["inner", node.inner]);
			if (t === "dict" && node.sKey !== undefined) {
				if (typeof node.sKey !== "number") return null;
				out.push(["sKey", node.sKey]);
			}
		} else if (["tuple", "union", "intersect"].includes(t)) {
			if (!Array.isArray(node.list)) return null;
			node.list.forEach((v, i) => {
				if (typeof v !== "number") return null;
				out.push([`list:${i}`, v]);
			});
			if (out.length !== node.list.length) return null;
		} else if (!["string", "number", "boolean", "bitset", "any", "never", "const", "is", "function", "regexp", "date", "arraybuffer"].includes(t)) {
			return null; // 未知类型 → 不可证明
		}
		return out;
	};
	const walk = (a, b, stackA, stackB) => {
		if (++nodes > SCHEMA_CMP_MAX_NODES) return false;
		if (stackA.has(a) || stackB.has(b)) return false; // 环：当前投影不可证明
		if (!isPlainRecord(a) || !isPlainRecord(b)) return false;
		if (a.type !== b.type) return false; // role 在 meta 里按字面比较
		// 非引用字段（含 meta/const.value/bits/字面 uid 键）逐一字面比较。
		const keysA = Object.keys(a).filter((k) => !["dict", "inner", "sKey", "list", "uid"].includes(k));
		const keysB = Object.keys(b).filter((k) => !["dict", "inner", "sKey", "list", "uid"].includes(k));
		if (keysA.length !== keysB.length) return false;
		for (const k of keysA) {
			if (!Object.hasOwn(b, k) || !literal(a[k], b[k])) return false;
		}
		// envelope 的 uid 只在根比较（这里是节点内部，节点 uid 若存在按字面保留）。
		if (Object.hasOwn(a, "uid") || Object.hasOwn(b, "uid")) {
			if (!Object.hasOwn(a, "uid") || !Object.hasOwn(b, "uid") || !literal(a.uid, b.uid)) return false;
		}
		const slotsA = refSlots(a), slotsB = refSlots(b);
		if (!slotsA || !slotsB || slotsA.length !== slotsB.length) return false;
		const nextA = new Set(stackA).add(a), nextB = new Set(stackB).add(b);
		for (let i = 0; i < slotsA.length; i += 1) {
			if (slotsA[i][0] !== slotsB[i][0]) return false; // 槽位标签/顺序一致
			const ca = resolve(refsA, slotsA[i][1]), cb = resolve(refsB, slotsB[i][1]);
			// 槽已被声明（出现在 refSlots）但任一侧 resolve 不到目标 → 不可证明，
			// 不能因“两侧都缺”就 continue 判等；真正未声明的可选槽根本不会进入此循环。
			if (!ca || !cb) return false;
			if (!bind(slotsA[i][1], slotsB[i][1])) return false;
			if (!walk(ca, cb, nextA, nextB)) return false;
		}
		return true;
	};
	if (!walk(rootA, rootB, new Set(), new Set())) return false;
	// 根不可达但会影响未来解析的坏 ref 不忽略：存在无法解析的引用槽已由 walk 处理；
	// 仅当剩余未映射 ref 在双方都不可从 root 到达时忽略（当前投影只从 root 解析）。
	return true;
};
// 顺序敏感的结构比较：下游 collectPathEntries 按 Object.keys 插入序产出字段，
// key 顺序变化会改变可见 fields 顺序，因此不能像 sameJson 那样忽略顺序。
const sameJsonOrdered = (a, b) => {
	if (a === b) return true;
	if (a === null || b === null || typeof a !== typeof b) return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		return a.every((x, i) => sameJsonOrdered(x, b[i]));
	}
	if (typeof a !== "object") return false;
	const ka = Object.keys(a), kb = Object.keys(b);
	if (ka.length !== kb.length) return false;
	return ka.every((k, i) => k === kb[i] && Object.hasOwn(b, k) && sameJsonOrdered(a[k], b[k]));
};
const sameProjectSnapshot = (a, b) => {
	// own presence 四态：缺失 / own undefined / null / 具体值分别比较。
	// 绝不用可由宿主数据伪造的字符串 sentinel（如 "__MISSING__"）代表缺失。
	// 先对两侧快照整体做 UTF-8 字节预算（累计两侧），超限 → fail-closed。
	const ctx = { nodes: 0, bytes: 0 };
	try {
		snapshotValue(a, ctx, 0, new Set());
		snapshotValue(b, ctx, 0, new Set());
	} catch { return false; }
	const fields = ["value", "base", "user", "secrets", "revision", "applies"];
	for (const k of fields) {
		const ha = Object.hasOwn(a, k), hb = Object.hasOwn(b, k);
		if (ha !== hb) return false;
		if (ha && !sameJsonOrdered(a[k], b[k])) return false; // 顺序敏感
	}
	const hasA = Object.hasOwn(a, "schema"), hasB = Object.hasOwn(b, "schema");
	if (hasA !== hasB) return false;
	if (!hasA) return true;
	return compareSchemaSemantic(a.schema, b.schema);
};

// ── schema 解析（schemastery toJSON 信封：{uid, refs}） ────────────────────────

/**
 * 解析序列化 schema 信封。
 *
 * 兼容信封 `{uid, refs}` 与节点内以 uid 数字自引用的形式（schemastery `toJSON()` 的实测形状）。
 * 任何不认识的形状返回 `undefined` —— 调用方据此让该命名空间 fail-closed。
 */
const parseSchemaEnvelope = (schema) => {
	if (!isPlainRecord(schema)) return undefined;
	const refs = schema.refs;
	if (!isPlainRecord(refs)) return undefined;
	if (typeof schema.uid !== "number") return undefined;
	// 解析失败必须**可区分**于"该处没有节点"：前者不可证明安全（fail-closed），
	// 后者是合法的空位。这里把两者分开，由调用方决定。
	const resolveNode = (node) => {
		if (typeof node === "number") {
			return isPlainRecord(refs[node]) ? refs[node] : undefined;
		}
		return isPlainRecord(node) ? node : undefined;
	};
	const root = resolveNode(schema.uid);
	if (!root) return undefined;
	return { root, refs, resolveNode };
};

/**
 * 该节点是否是**受支持的 schema 节点**。
 *
 * 白名单路径的 secret 归属只由 schema 决定，所以"看不懂的节点"不能当普通值处理：
 * 一旦 schema 漂移出新的节点形态（或引用断了），我们就**无法证明**该路径不是 secret。
 * 这里只接受我们确实认识其结构、能证明遍历完整性的形态：
 *   - 叶子类型（无 dict/inner/list）：string/number/boolean/any/never/const/… 一律安全，
 *     因为 secret 只由 `meta.role` 决定，而这些类型不会隐藏子节点；
 *   - 容器：object(dict) / dict(inner) / array(inner) / tuple(list) / union(list) /
 *     intersect(list) / transform(inner) / lazy(inner) —— 必须能解析出**全部**子节点。
 *
 * 任何其它情况（缺 ref、未知 type、容器缺子节点、子节点解析失败）→ 返回 false。
 */
/**
 * 已知的**叶子** schema 类型（无子节点）。
 *
 * 只有这些类型可以安全地当作"没有隐藏子树"；其它未知 type 一律判为不可证明，
 * 因为无法排除它在未来版本里携带子节点（届时 secret 可能藏在其中）。
 */
/**
 * 已知的**叶子** schema 类型（无子节点）。
 *
 * 只有这些类型可以安全地当作"没有隐藏子树"；其它未知 type 一律判为不可证明，
 * 因为无法排除它在未来版本里携带子节点（届时 secret 可能藏在其中）。
 */
const KNOWN_LEAF_SCHEMA_TYPES = new Set([
	"string", "number", "boolean", "bitset", "any", "never", "const",
	"is", "function", "regexp", "date", "arraybuffer",
]);

/** 容器类型及其子节点来源。 */
const CONTAINER_TYPES = new Set([
	"object", "dict", "array", "tuple", "union", "intersect", "transform", "lazy",
]);

/**
 * 统一解析一个"子节点槽位"（可能是数字 ref，也可能是内联对象）。
 *
 * @returns `{node, refId}` 或 `undefined`（不可解析 → 调用方必须判不可证明）。
 * 身份规则（rev5 契约）：
 *   - 数字 ref ⇒ 身份 = refs 键（`refId`）
 *   - 内联对象 ⇒ 身份 = 对象本身（调用方用 WeakSet/WeakMap 判等），**绝不用字符串占位符**
 */
const resolveSlot = (parsed, slot) => {
	if (typeof slot === "number") {
		const node = parsed.refs[slot];
		return isPlainRecord(node) ? { node, refId: slot } : undefined;
	}
	return isPlainRecord(slot) ? { node: slot, refId: undefined } : undefined;
};

/**
 * 遍历 schema，收集 secret 路径模式、默认值，并**证明**结构可完整遍历。
 *
 * 严格遵循 fail-closed 契约（task-44/46）：
 *   1. 深度超限 → UNPROVABLE
 *   2. **祖先链真实环**（同一 refId 或同一内联对象在本次分支已访问）→ UNPROVABLE，
 *      **不静默 return**（否则环会被误当作"无 secret 可证明"）
 *   3. 未知/缺 ref、未知 type、容器缺子节点 → UNPROVABLE
 *   4. 任何 union/intersect 分支不可证明 → 整体 UNPROVABLE（保守：只要有一支说不清就不放行）
 *   5. secret 判定取**所有分支的并集**（union 里任一支是 secret，该路径即 secret）
 *   6. **只在完整遍历成功后**才写 memo（避免未完成结果被复用）
 *
 * @returns `{ok:true, secretPatterns, defaults} | {ok:false, reason}`
 */
const scanSchema = (parsed) => {
	const secretPatterns = [];
	const defaults = new Map(); // JSON.stringify(pattern) → default
	// 不使用成功结果 memo：同一个 schema 节点可能被多条白名单路径共享（例如
	// reviewer 复现的 `unlisted`/`provider` 指向同一 union ref）。若按节点身份缓存
	// `{ok:true}`，第二条路径就不会把该路径上的 secret 归属写入 secretPatterns，
	// 造成已声明 secret 明文输出。这里按每条具体路径独立重放。
	// 预算：移除 memo 后共享 DAG 可能指数展开；以每 namespace 的可计数访问预算
	// 在展开前拦截（仅覆盖本插件投影阶段，不代表 describe 端到端有界）。
	let visitBudget = SCHEMA_VISIT_BUDGET;
	const spend = () => (visitBudget-- > 0);
	const UNPROVABLE = { ok: false, reason: "schema-unprovable" };
	const BUDGET_EXCEEDED = { ok: false, reason: "schema-budget-exceeded" };

	/**
	 * @param {object} node 已解析的节点
	 * @param {number|undefined} refId 数字 ref 的键；内联对象为 undefined
	 * @param {string[]} pattern 当前路径（`*` 表示通配层）
	 * @param {number} depth
	 * @param {Set<number>} ancestorsRefs 本分支祖先链上的 refId
	 * @param {Set<object>} ancestorsInline 本分支祖先链上的内联对象
	 */
	const walk = (node, refId, pattern, depth, ancestorsRefs, ancestorsInline) => {
		// 0. 访问预算（展开前先计数，超限即 fail-closed）。
		if (!spend()) return BUDGET_EXCEEDED;
		// 1. 深度
		if (depth > MAX_DEPTH) return UNPROVABLE;
		if (!isPlainRecord(node)) return UNPROVABLE;

		// 2. 祖先链真实环 → 不可证明（不是"已访问可跳过"）。兄弟/菱形复用不算环：
		// 只比较当前分支的祖先链，出栈后即可再次进入同一节点。
		if (refId !== undefined) {
			if (ancestorsRefs.has(refId)) return UNPROVABLE;
		} else if (ancestorsInline.has(node)) {
			return UNPROVABLE;
		}

		const role = node?.meta?.role;
		if (role === "secret" || role === "credential-ref") {
			secretPatterns.push([...pattern]);
			return { ok: true }; // secret 节点本身就是答案，不下钻
		}

		const type = node?.type;
		if (typeof type !== "string" || type === "") return UNPROVABLE;

		// 记录 schema 默认值
		if (Object.hasOwn(node?.meta ?? {}, "default")) {
			defaults.set(JSON.stringify(pattern), node.meta.default);
		}

		// 进入本节点：下推祖先链
		const nextRefs = refId === undefined ? ancestorsRefs : new Set([...ancestorsRefs, refId]);
		const nextInline = refId === undefined ? new Set([...ancestorsInline, node]) : ancestorsInline;

		/** 递归一个子槽位；失败即整体失败。 */
		const child = (slot, childPattern) => {
			const resolved = resolveSlot(parsed, slot);
			if (!resolved) return UNPROVABLE;
			return walk(resolved.node, resolved.refId, childPattern, depth + 1, nextRefs, nextInline);
		};

		if (type === "object") {
			if (!isPlainRecord(node.dict)) return UNPROVABLE;
			for (const [key, slot] of Object.entries(node.dict)) {
				const r = child(slot, [...pattern, key]);
				if (!r.ok) return r;
			}
		} else if (type === "dict") {
			if (node.inner === undefined) return UNPROVABLE;
			const r = child(node.inner, [...pattern, "*"]);
			if (!r.ok) return r;
		} else if (type === "lazy") {
			// lazy 是透明包装：不消耗路径段、不插入 `*`。真实 schemastery 的
			// `providers: dict(lazy(object{displayName: secret}))` 必须把 secret
			// 归到 `providers.*.displayName`，否则白名单路径匹配不上而漏扫。
			if (node.inner === undefined) return UNPROVABLE;
			const r = child(node.inner, pattern);
			if (!r.ok) return r;
		} else if (type === "array") {
			if (node.inner === undefined) return UNPROVABLE;
			const r = child(node.inner, [...pattern, "*"]);
			if (!r.ok) return r;
		} else if (type === "transform") {
			// transform 的输入/输出路径映射无法从 schema 证明，保守 fail-closed，
			// 不猜它等价于恒等映射（正常白名单字段不使用 transform）。
			return UNPROVABLE;
		} else if (type === "tuple") {
			if (!Array.isArray(node.list) || node.list.length === 0) return UNPROVABLE;
			for (const slot of node.list) {
				const r = child(slot, [...pattern, "*"]);
				if (!r.ok) return r;
			}
		} else if (type === "union" || type === "intersect") {
			// 保守：任一分支不可证明 → 整体不可证明；secret 取所有分支并集。
			if (!Array.isArray(node.list) || node.list.length === 0) return UNPROVABLE;
			for (const slot of node.list) {
				// union 各分支同处一个路径（值只会是其中之一）。
				const r = child(slot, pattern);
				if (!r.ok) return r;
			}
		} else if (CONTAINER_TYPES.has(type)) {
			return UNPROVABLE; // 已知容器但未在上面处理 → 不认识的形态
		} else {
			// 未知 type：可能隐藏子节点，不猜。
			if (node.dict !== undefined || node.inner !== undefined || node.list !== undefined) {
				return UNPROVABLE;
			}
			if (!KNOWN_LEAF_SCHEMA_TYPES.has(type)) return UNPROVABLE;
		}

		// 不使用成功结果 memo：每条路径独立重放（见函数开头说明）。
		return { ok: true };
	};

	const rootResult = walk(parsed.root, undefined, [], 0, new Set(), new Set());
	if (!rootResult.ok) return rootResult;
	return { ok: true, secretPatterns, defaults };
};

// ── 白名单路径的 schema 声明证明 ─────────────────────────────────────────────

/**
 * 证明一条白名单 `pattern`（含 `*` 通配）在 schema 中**被逐段声明**。
 *
 * 这是 task-46 P0-6 的核心：`scanSchema` 只遍历 schema 声明的字段；若白名单路径
 * 在 schema 里根本不存在（例如 `dict:{}`），而值里恰好有该键，旧实现会直接投影它 ——
 * 等于"schema 说没有这个字段，值里有，就展示"。安全性完全依赖声明完整性，却从未校验。
 *
 * @returns `{ok:true} | {ok:false, reason}`
 */
const provePathDeclared = (parsed, pattern) => {
	const NOT_DECLARED = { ok: false, reason: "path-not-declared" };
	const UNPROVABLE = { ok: false, reason: "schema-unprovable" };

	/**
	 * @param {object} node 当前节点（已解析）
	 * @param {number} index 当前要匹配的 pattern 段
	 * @param {number} depth
	 * @param {Set<number>} ancestorsRefs
	 * @param {Set<object>} ancestorsInline
	 */
	const walk = (node, index, depth, ancestorsRefs, ancestorsInline) => {
		if (depth > MAX_DEPTH) return UNPROVABLE;
		if (!isPlainRecord(node)) return UNPROVABLE;
		if (index >= pattern.length) return { ok: true }; // 声明链走完

		const role = node?.meta?.role;
		// secret 节点：路径已声明（调用方会把该路径当 secret 处理，不会输出明文）。
		if (role === "secret" || role === "credential-ref") return { ok: true };

		const type = node?.type;
		if (typeof type !== "string" || type === "") return UNPROVABLE;
		const segment = pattern[index];

		const descend = (slot, nextIndex) => {
			const resolved = resolveSlot(parsed, slot);
			if (!resolved) return UNPROVABLE;
			if (resolved.refId !== undefined) {
				if (ancestorsRefs.has(resolved.refId)) return UNPROVABLE;
			} else if (ancestorsInline.has(resolved.node)) {
				return UNPROVABLE;
			}
			const nextRefs = resolved.refId === undefined
				? ancestorsRefs : new Set([...ancestorsRefs, resolved.refId]);
			const nextInline = resolved.refId === undefined
				? new Set([...ancestorsInline, resolved.node]) : ancestorsInline;
			return walk(resolved.node, nextIndex, depth + 1, nextRefs, nextInline);
		};

		if (type === "object") {
			if (!isPlainRecord(node.dict)) return UNPROVABLE;
			// 对象段必须**精确**命中 schema 的 key；`*` 也要求 dict 里有声明。
			if (segment === "*") {
				const slots = Object.values(node.dict);
				if (slots.length === 0) return NOT_DECLARED;
				// 所有候选分支都必须能走通（保守）。
				for (const slot of slots) {
					const r = descend(slot, index + 1);
					if (!r.ok) return r;
				}
				return { ok: true };
			}
			if (!Object.hasOwn(node.dict, segment)) return NOT_DECLARED;
			return descend(node.dict[segment], index + 1);
		}
		if (type === "dict") {
			// dict 的键是动态的：只有 `*` 段能匹配。
			if (segment !== "*") return NOT_DECLARED;
			if (node.inner === undefined) return UNPROVABLE;
			return descend(node.inner, index + 1);
		}
		if (type === "array" || type === "tuple") {
			if (segment !== "*") return NOT_DECLARED;
			if (type === "array") {
				if (node.inner === undefined) return UNPROVABLE;
				return descend(node.inner, index + 1);
			}
			if (!Array.isArray(node.list) || node.list.length === 0) return UNPROVABLE;
			for (const slot of node.list) {
				const r = descend(slot, index + 1);
				if (!r.ok) return r;
			}
			return { ok: true };
		}
		if (type === "lazy") {
			// lazy 透明：不消耗 pattern 段，与 scanSchema 保持一致。
			if (node.inner === undefined) return UNPROVABLE;
			return descend(node.inner, index);
		}
		if (type === "transform") {
			// transform 路径映射不可证明，与 scanSchema 一致 fail-closed。
			return UNPROVABLE;
		}
		if (type === "union" || type === "intersect") {
			// union/intersect 的各分支同处一个路径：分支**不消耗** pattern 段，
			// 由分支节点自己继续匹配同一个 segment（例如 union[object{dict}, string]）。
			// 值只可能是其中之一，所以「至少一支声明了」即可；但任何一支不可证明 → 整体失败
			// （不能因为另一支能走通就忽略说不清的分支）。
			if (!Array.isArray(node.list) || node.list.length === 0) return UNPROVABLE;
			let declaredSomewhere = false;
			for (const slot of node.list) {
				const r = descend(slot, index);
				if (r.ok) { declaredSomewhere = true; continue; }
				if (r.reason === "schema-unprovable") return r;
			}
			return declaredSomewhere ? { ok: true } : NOT_DECLARED;
		}
		// 叶子类型无法承载更多路径段。
		if (KNOWN_LEAF_SCHEMA_TYPES.has(type)) return NOT_DECLARED;
		return UNPROVABLE;
	};

	// 从根开始；根不看 role（根若是 secret，整段都是 secret，路径必然"已声明"）。
	const rootRole = parsed.root?.meta?.role;
	if (rootRole === "secret" || rootRole === "credential-ref") return { ok: true };
	return walk(parsed.root, 0, 0, new Set(), new Set());
};


// ── 污点判定 / 结构剥离 ──────────────────────────────────────────────────────

/** 路径前缀匹配（pattern 里的 `*` 匹配任意单段）。 */
const patternIsPrefix = (pattern, path) => {
	if (pattern.length > path.length) return false;
	return pattern.every((segment, index) => segment === "*" || segment === path[index]);
};

/** 键名黑名单判定（大小写与分隔符不敏感）。 */
const keyNameDenied = (segment) => {
	const collapsed = String(segment).toLowerCase().replace(/[_\-\s.]/g, "");
	return DENY_KEY_NAMES.has(collapsed);
};

/**
 * 一条具体路径是否**位于 secret 子树内**（祖先规则）。
 *
 * 只做"祖先"方向：P 是 path 的前缀 ⇒ 整个子树移除。反方向（path 是 P 的前缀）**不在这里**
 * 处理——它是"这个字段内含 secret"，属于**投影取舍**（见 `overlapsSecret`），而不是剥离规则。
 * 两者混用会把 `providers` 这样的大对象整棵删掉，反而让白名单里同级的正常字段凭空消失。
 */
const pathInsideSecret = (path, secretPatterns) => {
	if (path.some(keyNameDenied)) return true;
	return secretPatterns.some((pattern) => patternIsPrefix(pattern, path));
};

/**
 * 结构化剥离：从值里删掉所有 secret 污染路径（保留其余结构与数组形状）。
 *
 * 这不是展示通路（白名单叶子单独投影），而是"即便将来白名单加字段也不会顺手带出
 * secret"的第二道保险，也是 `value`/`base`/`user` 三层都要过一遍的原因。
 */
const stripSecretSubtrees = (value, secretPatterns, path = [], depth = 0) => {
	if (depth > MAX_DEPTH) return undefined;
	if (Array.isArray(value)) {
		return value.map((item, index) =>
			pathInsideSecret([...path, String(index)], secretPatterns)
				? null
				: stripSecretSubtrees(item, secretPatterns, [...path, String(index)], depth + 1) ?? null,
		);
	}
	if (isPlainRecord(value)) {
		const out = {};
		for (const [key, item] of Object.entries(value)) {
			const next = [...path, key];
			if (pathInsideSecret(next, secretPatterns)) continue;
			const stripped = stripSecretSubtrees(item, secretPatterns, next, depth + 1);
			if (stripped === undefined) continue;
			out[key] = stripped;
		}
		return out;
	}
	return value;
};

// ── 值擦除（绝对路径 / URL / 凭据 / 连接串） ──────────────────────────────────

/** 擦除失败原因码（稳定代号，**不含原文**；进入响应也不泄露原值）。 */
export const SCRUB_REASON = Object.freeze({
	PATH: "value-with-absolute-path",
	URL: "value-with-url",
	CREDENTIAL: "value-with-credential",
	CONNECTION_STRING: "value-with-connection-string",
	KEY: "value-with-unsafe-key",
	LENGTH: "value-too-long",
	SHAPE: "value-not-scalar",
});

/**
 * 判断一个标量值能不能安全展示。
 *
 * 命中即 fail-closed：**不带原文、也不做部分打码**——部分打码仍可能泄露前缀，
 * 而设计稿要求"宁可不显示，也不透出未擦除值"。
 *
 * @returns `{ok:true, text, kind, ...}` 或 `{ok:false, reason}`
 */
export const scrubScalar = (value) => {
	if (typeof value === "boolean") {
		return { ok: true, text: value ? "true" : "false", kind: "boolean", boolValue: value };
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) return { ok: false, reason: SCRUB_REASON.SHAPE };
		return { ok: true, text: String(value), kind: "number", numberValue: value };
	}
	if (typeof value !== "string") return { ok: false, reason: SCRUB_REASON.SHAPE };
	const text = value.trim();
	if (text.length > MAX_VALUE_TEXT) return { ok: false, reason: SCRUB_REASON.LENGTH };
	if (text === "") return { ok: true, text: "", kind: "string" };
	const lower = text.toLowerCase();
	// 1) URL：白名单里不应出现任何端点；一旦出现就整项不显示（userinfo / 主机 / 端口 /
	//    路径都可能是凭据或拓扑）。**任意位置**的 `scheme://` 都拦（自由文本可嵌入）。
	if (EMBEDDED_URL.test(text)) return { ok: false, reason: SCRUB_REASON.URL };
	// 2) 连接串形态：至少两对 `k=v`，允许末尾无分号。
	if (EMBEDDED_CONNECTION_STRING.test(text)) {
		return { ok: false, reason: SCRUB_REASON.CONNECTION_STRING };
	}
	// 3) 绝对路径：POSIX / Home / 盘符 / UNC，**任意位置**命中即拦。
	//    POSIX 用"边界之后的 /"判定，避免误伤 `a/b` 这类相对标识。
	if (
		text === "~" ||
		EMBEDDED_HOME_PATH.test(text) ||
		EMBEDDED_DRIVE_PATH.test(text) ||
		EMBEDDED_UNC_PATH.test(text) ||
		EMBEDDED_POSIX_PATH.test(text)
	) {
		return { ok: false, reason: SCRUB_REASON.PATH };
	}
	// 4) 形似凭据：已知前缀，或"无分隔符长令牌"（base64/hex/超长单串）。
	//    刻意**不**把 `a-b_c.d` 式标识串（模型名、路由名、预设名）当凭据。
	// 已知凭据前缀：**任意位置**出现即拦（自由文本可嵌入，如 `x sk-live-…`）。
	// 前缀必须在"边界"上（行首或空白/引号/分隔符之后），否则会误伤 `task-sk-...` 这类
	// 合法标识；边界判定由 EMBEDDED_CREDENTIAL_PREFIX 统一表达。
	if (EMBEDDED_CREDENTIAL_PREFIX.test(text)) {
		return { ok: false, reason: SCRUB_REASON.CREDENTIAL };
	}
	// 整串即令牌（原有规则）
	if (
		/^[A-Za-z0-9+/]{32,}={0,2}$/.test(text) ||
		/^[0-9a-fA-F]{32,}$/.test(text) ||
		/^[A-Za-z0-9_-]{40,}$/.test(text)
	) {
		return { ok: false, reason: SCRUB_REASON.CREDENTIAL };
	}
	// 嵌入在词中的长令牌（如 `route-sk-live-<32 位>`）：任意位置出现
	// 「已知前缀 + 足够长的令牌主体」即拦。前缀无边界要求，但主体长度门槛
	// 保证 `musk-abc` 这类短标识不误伤。
	// 门槛 6 位：`sk-live-abc123` 属可疑（real key 通常更长，但短样例行也要拦）。
	// 已知误伤面：`task-sk-123456` 这类含 `sk-` 的普通标识会被拦 —— 接受该保守代价
	// （用户已确认「不能证明就安全降级」）。**这不构成"任意文本绝对无秘密"的证明**。
	if (/sk[-_][A-Za-z0-9_-]{6,}|gh[pous]_[A-Za-z0-9_]{6,}|xox[bo]p?-[A-Za-z0-9-]{6,}|AKIA[0-9A-Z]{8,}|ASIA[0-9A-Z]{8,}/.test(text)) {
		return { ok: false, reason: SCRUB_REASON.CREDENTIAL };
	}
	return { ok: true, text, kind: "string" };
};

/** dict 键 / 数组下标同样要过擦除器：用户可能把预设名写成路径或令牌。 */
const scrubKeySegment = (segment) => {
	const text = String(segment);
	if (!SAFE_KEY_SEGMENT.test(text)) return { ok: false, reason: SCRUB_REASON.KEY };
	if (keyNameDenied(text)) return { ok: false, reason: SCRUB_REASON.KEY };
	// 键比值更严格：任意位置出现凭据形态即拒（键没有"合法嵌入"场景）。
	if (ANYWHERE_CREDENTIAL.test(text)) return { ok: false, reason: SCRUB_REASON.KEY };
	const scrubbed = scrubScalar(text);
	if (!scrubbed.ok) return { ok: false, reason: SCRUB_REASON.KEY };
	return { ok: true, text };
};

// ── 分层取值 ────────────────────────────────────────────────────────────────

/**
 * 按白名单路径取值，`*` 展开为具体键。
 *
 * @returns `{ok:true, entries:[{path, value}]}` 或 `{ok:false, reason}`
 */
const collectPathEntries = (value, pattern, path = [], depth = 0) => {
	if (depth > MAX_DEPTH) return { ok: false, reason: "path-too-deep" };
	if (pattern.length === 0) return { ok: true, entries: [{ path, value }] };
	const [head, ...rest] = pattern;
	if (head === "*") {
		if (Array.isArray(value)) {
			if (value.length > MAX_WILDCARD_ITEMS) return { ok: false, reason: "wildcard-overflow" };
			const entries = [];
			for (let index = 0; index < value.length; index += 1) {
				const keyCheck = scrubKeySegment(String(index));
				if (!keyCheck.ok) return { ok: false, reason: keyCheck.reason };
				const next = collectPathEntries(value[index], rest, [...path, String(index)], depth + 1);
				if (!next.ok) return next;
				entries.push(...next.entries);
			}
			return { ok: true, entries };
		}
		if (isPlainRecord(value)) {
			const keys = Object.keys(value);
			if (keys.length > MAX_WILDCARD_ITEMS) return { ok: false, reason: "wildcard-overflow" };
			const entries = [];
			for (const key of keys) {
				const keyCheck = scrubKeySegment(key);
				if (!keyCheck.ok) return { ok: false, reason: keyCheck.reason };
				const next = collectPathEntries(value[key], rest, [...path, key], depth + 1);
				if (!next.ok) return next;
				entries.push(...next.entries);
			}
			return { ok: true, entries };
		}
		return { ok: true, entries: [] };
	}
	if (Array.isArray(value)) {
		// schema 说这里是对象键，实际是数组：形状漂移，不猜。
		return { ok: false, reason: "shape-mismatch" };
	}
	if (!isPlainRecord(value)) return { ok: true, entries: [] };
	if (!Object.hasOwn(value, head)) return { ok: true, entries: [] };
	const keyCheck = scrubKeySegment(head);
	if (!keyCheck.ok) return { ok: false, reason: keyCheck.reason };
	return collectPathEntries(value[head], rest, [...path, head], depth + 1);
};

/** 该具体路径是否出现在 user 覆盖层（决定"用户覆盖"来源标签）。 */
const userLayerHasPath = (user, path) => {
	if (!isPlainRecord(user)) return false;
	let current = user;
	for (const segment of path) {
		if (Array.isArray(current)) {
			const index = Number(segment);
			if (!Number.isInteger(index) || index < 0 || index >= current.length) return false;
			current = current[index];
			continue;
		}
		if (!isPlainRecord(current) || !Object.hasOwn(current, segment)) return false;
		current = current[segment];
	}
	return true;
};

/** 按具体路径取 schema 默认值（回落到带 `*` 的 pattern）。 */
const defaultForPath = (defaults, path) => {
	if (defaults.size === 0) return { known: false };
	const exact = defaults.get(JSON.stringify(path));
	if (exact !== undefined) return { known: true, value: exact };
	for (const [key, value] of defaults) {
		let pattern;
		try {
			pattern = JSON.parse(key);
		} catch {
			continue;
		}
		if (
			Array.isArray(pattern) &&
			pattern.length === path.length &&
			pattern.every((segment, index) => segment === "*" || segment === path[index])
		) {
			return { known: true, value };
		}
	}
	return { known: false };
};

/**
 * 取某一层（value/base）在给定路径上的标量，并**当场擦除**。
 *
 * @returns `{ok:true, text, absent:boolean}` 或 `{ok:false, reason}`
 */
const scrubLayerValue = (layer, path) => {
	const collected = collectPathEntries(layer, path);
	if (!collected.ok) return { ok: false, reason: collected.reason ?? "path-expand-failed" };
	if (collected.entries.length === 0) return { ok: true, absent: true };
	const raw = collected.entries[0].value;
	const scrubbed = scrubScalar(raw);
	if (!scrubbed.ok) return { ok: false, reason: scrubbed.reason };
	// `raw` 只用于**来源判定**（与 schema 默认值原样比较），不进入响应。
	return { ok: true, absent: false, text: scrubbed.text, raw };
};

// ── 来源判定（只给语义标签，不给原始路径） ────────────────────────────────────

/**
 * 来源：
 *   - `user`    用户覆盖（user 层含该路径）；
 *   - `base`    组合默认（base 层有值且与 schema 默认不同）；
 *   - `default` schema 默认；
 *   - `unknown` base/user 层**缺失**（不是"空"）→ 不猜。
 *
 * "层存在但值为空"与"层根本不存在"必须分开：`describe()` 在 0.2.x 上总是给出
 * `base`/`user` 键（值可能是 undefined，表示该层没有内容），旧宿主才会缺键。
 */
const sourceOfPath = ({ path, baseRaw, hasBaseLayer, hasUserLayer, user, schemaDefault }) => {
	if (!hasBaseLayer || !hasUserLayer) return "unknown";
	if (userLayerHasPath(user, path)) return "user";
	// 与 schema 默认**原样**比较：擦除后是展示字符串，拿它比数字/布尔会永远"不同"。
	if (baseRaw !== undefined && (!schemaDefault.known || !sameJson(baseRaw, schemaDefault.value))) return "base";
	return "default";
};

// ── 单个命名空间投影 ────────────────────────────────────────────────────────

const namespaceError = (entries, reason) => ({
	ns: entries[0].ns,
	title: entries[0].namespaceTitle,
	titleEn: entries[0].namespaceTitleEn,
	groupId: entries[0].group,
	revision: null,
	complete: false,
	reason,
	fields: [],
});

/**
 * 把一个命名空间投影成白名单字段列表。
 *
 * @param {object|undefined} row `describe({redactSecrets:true})` 的一行
 * @param {ReadonlyArray<object>} entries 该命名空间的白名单条目
 * @param {{ok:boolean, reason?:string, value?:unknown}} strictRead 严格读取器结果
 */
const projectNamespace = (row, entries, strictRead) => {
	const fail = (reason) => namespaceError(entries, reason);
	if (!strictRead.ok) return fail(strictRead.reason ?? "settings-unreadable");
	if (!isPlainRecord(row)) return fail("settings-descriptor-invalid");

	const parsed = parseSchemaEnvelope(row.schema);
	if (!parsed) return fail("schema-unparsable");
	let secretPatterns;
	let defaults;
	try {
		const scanned = scanSchema(parsed);
		// 不可证明 → fail-closed：宁可不显示该命名空间，也不输出无法断言非 secret 的值。
		if (!scanned.ok) return fail(scanned.reason ?? "schema-unprovable");
		secretPatterns = scanned.secretPatterns;
		defaults = scanned.defaults;
	} catch {
		return fail("schema-unparsable");
	}

	// "层存在"以**键存在**为准（值可能是 undefined），与"旧宿主缺键"区分开。
	const hasBaseLayer = Object.hasOwn(row, "base");
	const hasUserLayer = Object.hasOwn(row, "user");

	let value;
	let base;
	let user;
	try {
		value = stripSecretSubtrees(row.value, secretPatterns);
		base = hasBaseLayer ? stripSecretSubtrees(row.base, secretPatterns) : undefined;
		user = hasUserLayer ? stripSecretSubtrees(row.user, secretPatterns) : undefined;
	} catch {
		return fail("redaction-failed");
	}
	if (!isPlainRecord(value)) return fail("settings-value-invalid");

	// describe 已剥过 secret，但仍按 schema 收集槽位的 set 状态，供"已设置/未设置"。
	// 只信任显式布尔：set 必须是 true/false。空串/null/缺失/其它类型都不当作
	// “未设置”（旧 App 会把缺失 secretSet 渲染成未设置，属状态误报）。
	const secretStates = new Map();
	let duplicateSecretPathConflict = false;
	for (const item of Array.isArray(row.secrets) ? row.secrets : []) {
		if (!isPlainRecord(item) || !Array.isArray(item.path)) continue;
		if (typeof item.set !== "boolean") continue;
		const key = JSON.stringify(item.path.map(String));
		// 同一行内同一 sidecar 路径重复且状态冲突时，不能静默择一（行序会翻转结果）。
		if (secretStates.has(key) && secretStates.get(key) !== item.set) {
			duplicateSecretPathConflict = true;
		}
		secretStates.set(key, item.set);
	}
	if (duplicateSecretPathConflict) return fail("duplicate-secret-path-conflict");

	const fields = [];
	for (const entry of entries) {
		const pattern = entry.path;
		// P0（task-46 §4）：白名单路径必须**在 schema 中被逐段声明**。
		// 否则 schema 说"没有这个字段"、值里却有 → 旧实现直接把值展示出来。
		//
		// 分级处理（用户已确认「schema 不完整时可隐藏该项、接受部分不可查看」）：
		//   - `path-not-declared`：该**项**不可查看 → 跳过该项（不泄漏、不连坐其它项）；
		//   - `schema-unprovable`：无法证明该路径安全性 → 整个命名空间 fail-closed。
		const declared = provePathDeclared(parsed, [...pattern]);
		if (!declared.ok) {
			if (declared.reason === "path-not-declared") continue; // 仅隐藏该项
			return fail(declared.reason ?? "schema-unprovable");
		}
		const exactSecret = secretPatterns.some((secret) => {
			if (secret.length !== pattern.length) return false;
			return secret.every((segment, index) => segment === "*" || segment === pattern[index]);
		});
		// 祖先/后代关系一律不投影：祖先会把 secret 子树当普通值展开，后代则拿不到
		// 正确槽位。两者都 fail-closed，不猜。
		const overlapsSecret = secretPatterns.some(
			(secret) => patternIsPrefix(secret, pattern) || patternIsPrefix(pattern, secret),
		);
		if (exactSecret) {
			const set = secretStates.get(JSON.stringify(pattern.map(String)));
			if (set === undefined) return fail("secret-slot-missing");
			fields.push({
				ns: entry.ns,
				groupId: entry.group,
				title: entry.title,
				titleEn: entry.titleEn,
				keyPath: pattern.join("."),
				kind: "secret",
				secretSet: set,
				source: "unknown",
				defaultText: null,
				baseText: null,
				layers: { user: null, base: null, schema: false },
			});
			continue;
		}
		if (overlapsSecret) return fail("field-overlaps-secret");

		const collected = collectPathEntries(value, pattern);
		if (!collected.ok) return fail(collected.reason ?? "path-expand-failed");
		for (const found of collected.entries) {
			if (fields.length >= MAX_FIELDS_PER_NAMESPACE) return fail("too-many-fields");
			const scrubbed = scrubScalar(found.value);
			if (!scrubbed.ok) return fail(scrubbed.reason);
			const baseLayer = hasBaseLayer ? scrubLayerValue(base, found.path) : { ok: true, absent: true };
			if (!baseLayer.ok) return fail(baseLayer.reason);
			const schemaDefault = defaultForPath(defaults, found.path);
			let defaultText = null;
			if (schemaDefault.known && schemaDefault.value !== undefined) {
				const scrubbedDefault = scrubScalar(schemaDefault.value);
				// 默认值层同样过擦除器 —— 这一条专治"从默认值旁路泄露"。
				if (!scrubbedDefault.ok) return fail(scrubbedDefault.reason);
				defaultText = scrubbedDefault.text;
			}
			const baseText = baseLayer.absent ? null : baseLayer.text;
			const source = sourceOfPath({
				path: found.path,
				baseRaw: baseLayer.raw,
				hasBaseLayer,
				hasUserLayer,
				user,
				schemaDefault,
			});
			fields.push({
				ns: entry.ns,
				groupId: entry.group,
				title: entry.title,
				titleEn: entry.titleEn,
				keyPath: found.path.join("."),
				kind: "value",
				valueText: scrubbed.text,
				valueKind: scrubbed.kind,
				...(scrubbed.kind === "boolean" ? { boolValue: scrubbed.boolValue === true } : {}),
				...(scrubbed.kind === "number" ? { numberValue: scrubbed.numberValue } : {}),
				defaultText,
				baseText,
				hasDefault: defaultText !== null,
				source,
				layers: {
					user: hasUserLayer ? userLayerHasPath(user, found.path) : null,
					base: hasBaseLayer ? baseText !== null : null,
					schema: schemaDefault.known && schemaDefault.value !== undefined,
				},
			});
		}
	}

	return {
		ns: entries[0].ns,
		title: entries[0].namespaceTitle,
		titleEn: entries[0].namespaceTitleEn,
		groupId: entries[0].group,
		revision: typeof row.revision === "number" ? row.revision : null,
		complete: true,
		reason: "",
		fields,
	};
};

// ── 端点级投影 ──────────────────────────────────────────────────────────────

/** 把白名单按 namespace 分组，保持首次出现顺序。 */
const groupWhitelistByNamespace = () => {
	const order = [];
	const byNs = new Map();
	for (const entry of HOST_SETTINGS_WHITELIST) {
		if (!byNs.has(entry.ns)) {
			byNs.set(entry.ns, []);
			order.push(entry.ns);
		}
		byNs.get(entry.ns).push(entry);
	}
	return order.map((ns) => byNs.get(ns));
};

/**
 * 构造 `/m/api/host-settings` 的响应体（**只读、只含白名单项**）。
 *
 * 降级形状（全部 HTTP 200，App 据此区分"不支持/部分可见"，不是网络失败）：
 *   - 没有 settings 服务 / 没有 describe / describe 抛错或形状漂移：`supported:false` + `reason`；
 *   - 白名单为空：`supported:false` + `reason:"whitelist-empty"`；
 *   - 单个命名空间失败：该命名空间 `complete:false` + `reason`，`fields` 为空数组；
 *   - 任一命名空间失败：`complete:false`（页面级提示"部分设置不可用"）。
 *   - 命名空间在本宿主上不存在：整段省略（白名单项不可见，不算错误）。
 *
 * @param {object} input
 * @param {object|undefined} input.settings 宿主 settings 服务（`ctx.get("settings")`）
 * @param {(settings: object, ns: string) => {ok: boolean, value?: unknown, reason?: string}} input.readSection
 *   既有严格读取器 `readSettingsSectionStrict`（由调用方注入，避免循环依赖）
 * @param {() => string} [input.hostVersion] DSH 版本（取不到就是空串，不猜）
 * @param {() => string} [input.pluginVersion] 本插件版本
 * @param {() => string} [input.now] 时间戳（测试可注入）
 */
export const buildHostSettingsView = ({
	settings,
	readSection,
	hostVersion,
	pluginVersion,
	now,
} = {}) => {
	const generatedAt = typeof now === "function" ? now() : new Date().toISOString();
	const shell = {
		ok: true,
		supported: true,
		complete: true,
		reason: "",
		writable: false,
		whitelistVersion: HOST_SETTINGS_WHITELIST_VERSION,
		generatedAt,
		// 主机事实（不是设置项）：只给版本串，不给地址、路径、主机名。
		host: {
			dshVersion: typeof hostVersion === "function" ? String(hostVersion() ?? "") : "",
			pluginVersion: typeof pluginVersion === "function" ? String(pluginVersion() ?? "") : "",
		},
		groups: HOST_SETTINGS_GROUPS.map((group) => ({ ...group })),
		namespaces: [],
	};
	if (hostSettingsWhitelistIsEmpty()) {
		return { ...shell, supported: false, complete: false, reason: "whitelist-empty" };
	}
	if (!settings) {
		return { ...shell, supported: false, complete: false, reason: "settings-service-missing" };
	}
	// 0.1.x 只有 `get(ns)`：拿不到 base/user/secrets/schema，无法保证三层脱敏 →
	// 整页降级，不退回"只给 value"的半吊子实现。
	if (typeof settings.describe !== "function") {
		return { ...shell, supported: false, complete: false, reason: "settings-describe-unavailable" };
	}
	if (typeof readSection !== "function") {
		return { ...shell, supported: false, complete: false, reason: "settings-reader-missing" };
	}
	let rows;
	try {
		rows = settings.describe({ redactSecrets: true });
	} catch {
		return { ...shell, supported: false, complete: false, reason: "settings-describe-threw" };
	}
	// Proxy 必须在任何 Array.isArray/迭代之前判断（revoked array Proxy 也会抛）。
	if (utilTypes.isProxy(rows)) return { ...shell, supported: false, complete: false, reason: "settings-describe-shape-invalid" };
	if (!Array.isArray(rows) || Reflect.ownKeys(rows).some((k) => k !== "length" && !(typeof k === "string" && /^(0|[1-9]\d*)$/.test(k)))) {
		return { ...shell, supported: false, complete: false, reason: "settings-describe-shape-invalid" };
	}
	// 不设任意小上限：先按真实 own keys 判断稠密性，正常大量插件行保留展示；
	// 极长稀疏数组（length 远大于 own keys）立即失败，避免逐个空洞循环。
	// 注意：JS ownKeys 可能在计数前预分配、宿主 describe 同步处理不可抢占，
	// 这里不声称端到端内存/时间有界。
	const ownKeys = Reflect.ownKeys(rows).filter((k) => typeof k === "string" && k !== "length");
	if (rows.length > 1024 && rows.length > ownKeys.length * 4) {
		return { ...shell, supported: false, complete: false, reason: "settings-describe-shape-invalid" };
	}
	// 只对白名单目标 ns 建 detached 快照：可证明无关的插件行不读值、不消耗目标预算。
	// 每目标域独立 snapCtx，避免无关行的体积连坐所有白名单域。
	const whitelistNs = new Set(groupWhitelistByNamespace().map((entries) => entries[0].ns));
	const rowByNs = new Map();
	const duplicateNs = new Set();
	const unsafeTargetNs = new Set();
	let unsafeUnknownNs = false;
	for (let ri = 0; ri < rows.length; ri += 1) {
		let row;
		try {
			row = dataDesc(rows, String(ri)); // 孔/accessor → 不可归属的固定失败
		} catch {
			unsafeUnknownNs = true;
			continue;
		}
		if (utilTypes.isProxy(row)) { unsafeUnknownNs = true; continue; }
		const proto = Object.getPrototypeOf(row);
		if (proto !== Object.prototype && proto !== null) { unsafeUnknownNs = true; continue; }
		let ns;
		try {
			ns = dataDesc(row, "ns");
		} catch {
			unsafeUnknownNs = true; // ns getter 绝不执行；无法归属 → 固定安全失败
			continue;
		}
		if (typeof ns !== "string") { unsafeUnknownNs = true; continue; }
		if (!whitelistNs.has(ns)) continue; // 无关 ns：不读其它字段、不耗预算
		let snap;
		try {
			snap = snapshotRow(row, ns, { nodes: 0, bytes: 0 }); // 每目标独立预算
		} catch {
			unsafeTargetNs.add(ns); // 该目标域异常只影响该域
			continue;
		}
		if (rowByNs.has(ns)) {
			// 首次重复行也用语义比较：真实 volatileForm 每次 toJSON UID 不同，
			// 不能只因 UID 编号不同就把语义相同的重复行判为冲突。
			if (!sameProjectSnapshot(rowByNs.get(ns), snap)) duplicateNs.add(ns);
		} else {
			rowByNs.set(ns, snap);
		}
	}

	// 受保护二次复核（task-60）：首次快照已安全证明无异常后，尽量保留 fork 的
	// get throws/undefined 与二次 describe 失败/缺失语义；投影始终来自首次快照。
	// 不使用 raw no-arg describe（避免未脱敏读取）；不改动全局 readSettingsSectionStrict。
	// get 语义三态：data method（可安全调用）/ unknown（own accessor 遮蔽原型、
	// Proxy 等不可证明，固定安全失败）/ none（确实没有 get，走 describe-only）。
	const GET_NONE = "none", GET_UNKNOWN = "unknown";
	const safeGetMethod = () => {
		// 合法 Cordis getTraceable service 本身可能是 Proxy（宿主注入的可信边界），
		// 不能因 isProxy(settings) blanket 拒绝；只需保证其返回数据仍受保护。
		// Proxy 上的 get 方法身份无法安全证明 → 走 describe-only 兼容路径。
		if (utilTypes.isProxy(settings)) return GET_NONE;
		// own accessor 遮蔽原型 method：绝不调用其 getter，也不能静默当无 get。
		const own = Object.getOwnPropertyDescriptor(settings, "get");
		if (own && !("value" in own)) return GET_UNKNOWN;
		if (own && typeof own.value === "function") return own.value;
		if (own) return GET_UNKNOWN; // 自有但非函数 data：不可证明
		let proto = Object.getPrototypeOf(settings);
		while (proto && proto !== Object.prototype && proto !== null) {
			if (utilTypes.isProxy(proto)) return GET_UNKNOWN;
			const pd = Object.getOwnPropertyDescriptor(proto, "get");
			if (pd && !("value" in pd)) return GET_UNKNOWN; // 原型 accessor 同样不可证明
			if (pd && typeof pd.value === "function") return pd.value;
			if (pd) return GET_UNKNOWN;
			proto = Object.getPrototypeOf(proto);
		}
		return GET_NONE;
	};
	// 二次 describe：只取 redacted，走同样的 data-descriptor detached 快照流程；
	// 返回该 ns 的**完整快照**（schema/value/base/user/secrets/revision/applies）与重复计数，
	// null/primitive/Proxy/accessor 行稳定失败，不抛异常、不回显原值、不执行 getter。
	const safeSecondDescribe = (ns) => {
		let srows;
		try {
			srows = settings.describe({ redactSecrets: true });
		} catch {
			return { ok: false, reason: "settings-describe-threw" };
		}
		if (utilTypes.isProxy(srows) || !Array.isArray(srows)) return { ok: false, reason: "settings-describe-shape-invalid" };
		let found = null;
		for (let i = 0; i < srows.length; i += 1) {
			let r;
			try { r = dataDesc(srows, String(i)); } catch { return { ok: false, reason: "settings-descriptor-invalid" }; }
			if (r === null || typeof r !== "object" || utilTypes.isProxy(r)) return { ok: false, reason: "settings-descriptor-invalid" };
			const proto = Object.getPrototypeOf(r);
			if (proto !== Object.prototype && proto !== null) return { ok: false, reason: "settings-descriptor-invalid" };
			let rns;
			try { rns = dataDesc(r, "ns"); } catch { return { ok: false, reason: "settings-descriptor-invalid" }; }
			if (rns !== ns) continue;
			if (!Object.hasOwn(r, "value")) return { ok: false, reason: "settings-descriptor-without-value" };
			let snap;
			try { snap = snapshotRow(r, ns, { nodes: 0, bytes: 0 }); }
			catch { return { ok: false, reason: "settings-descriptor-invalid" }; }
			if (found) {
				// 二次重复目标：与首次相同口径——语义一致才接受，否则安全失败。
				if (!sameProjectSnapshot(found, snap)) return { ok: false, reason: "settings-snapshot-changed" };
				continue;
			}
			found = snap;
		}
		if (!found) return { ok: true, missing: true };
		return { ok: true, snap: found };
	};
	const namespaces = [];
	const failures = [];
	for (const entries of groupWhitelistByNamespace()) {
		const ns = entries[0].ns;
		// 首次已定位异常：先于任何二次读取失败，不触发 get/describe。
		if (unsafeTargetNs.has(ns) || unsafeUnknownNs || duplicateNs.has(ns)) {
			const reason = duplicateNs.has(ns) ? "duplicate-namespace-inconsistent" : "settings-descriptor-invalid";
			failures.push(reason);
			namespaces.push(namespaceError(entries, reason));
			continue;
		}
		const snap = rowByNs.get(ns);
		// fork 语义优先于投影：缺 own value → descriptor-without-value；own undefined → 省略。
		// 必须在首次投影之前判定，否则 projectNamespace 会先报 settings-value-invalid。
		if (snap && !Object.hasOwn(snap, "value")) {
			failures.push("settings-descriptor-without-value");
			namespaces.push(namespaceError(entries, "settings-descriptor-without-value"));
			continue;
		}
		if (snap && snap.value === undefined) continue; // own undefined：原样省略
		// 首次投影先判：坏 schema/环/超预算等失败直接以首次 reason 返回，
		// 不发起二次读取，避免 settings-snapshot-changed 覆盖真实 schema 失败原因。
		const firstProjected = snap ? projectNamespace(snap, entries, { ok: true, value: snap.value }) : null;
		if (firstProjected && !firstProjected.complete) {
			failures.push(firstProjected.reason);
			namespaces.push(firstProjected);
			continue;
		}
		const getState = safeGetMethod();
		if (getState === GET_UNKNOWN) {
			// own accessor 遮蔽/Proxy 等不可证明，固定安全失败，不静默当无 get。
			failures.push("settings-reader-unavailable");
			namespaces.push(namespaceError(entries, "settings-reader-unavailable"));
			continue;
		}
		let recheck;
		if (typeof getState === "function") {
			// 混合宿主：可信 data method 作为存在检查；不遍历/回显其返回值。
			try {
				const got = getState.call(settings, ns);
				recheck = { ok: true, missing: got === undefined }; // get 返回只作存在标记
			} catch {
				recheck = { ok: false, reason: "settings-get-threw" };
			}
		} else {
			recheck = safeSecondDescribe(ns);
		}
		if (!recheck.ok) {
			failures.push(recheck.reason);
			namespaces.push(namespaceError(entries, recheck.reason));
			continue;
		}
		if (!snap) {
			if (recheck.missing) continue; // 二次也缺 → 该 ns 不存在，省略
			// 首次缺目标而二次出现 → fork 原语义 settings-descriptor-invalid。
			failures.push("settings-descriptor-invalid");
			namespaces.push(namespaceError(entries, "settings-descriptor-invalid"));
			continue;
		}
		if (recheck.missing) continue; // 二次复核该 ns 消失 → 省略
		// 两次完整快照必须语义一致（不直接比 schema UID）；不一致 fail-closed，不混搭。
		if (recheck.snap && !(typeof getState === "function")) {
			if (!sameProjectSnapshot(snap, recheck.snap)) {
				failures.push("settings-snapshot-changed");
				namespaces.push(namespaceError(entries, "settings-snapshot-changed"));
				continue;
			}
		}
		// 首次已成功投影且二次复核一致 → 直接复用首次结果，不重新读取/混搭。
		namespaces.push(firstProjected);
	}
	const complete = failures.length === 0;
	return {
		...shell,
		complete,
		// 只回传**稳定原因码**，不回显任何原始值或路径。
		reason: complete ? "" : failures[0],
		namespaces,
	};
};
