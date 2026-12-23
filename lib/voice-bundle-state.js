// bundle 状态：电脑端本地识别 bundle 启用/加载状态的**只读**判定。
//
// 判定唯一依据：当前 profile 的 `<profileDir>/package.json` 里 `dsh.profile.bundles`
// 是否声明了 `@deepseek-ai/dsh-experimental-voice-input-bundle`。
//
// 为什么不是别的事实：
//   - 不能只看 `speechToText` 是否存在：服务缺失既可能是「没启用 bundle」，也可能是
//     「刚启用、宿主还没重启」，两者对用户的操作完全不同（去启用 vs 去重启）；
//   - 不能读 profile 目录外的东西，也不能 import/加载该 bundle：本模块只读一个
//     package.json，不写 profile、不 prepare、不新增识别实现。
//
// 纪律（fail-closed）：
//   - 读不到/parse 失败/bundles 不是字符串数组/路径非法 → `unknown`，调用方回退
//     `speech-service-missing`，绝不猜「未启用」或「已启用」；
//   - 不把 profile 路径或文件内容放进响应/日志，只产出上面的枚举值。
//
// 注意：这里不缓存。bundle 声明只会在电脑端配置变更时改变，每次 catalog 现读一个
// 小文件，能及时反映「刚启用、待重启」，也避免进程内缓存把状态拖旧。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	VOICE_INPUT_BUNDLE_PACKAGE,
	hostLocalUnavailableReasonFor,
} from './voice-capabilities.js';

/** profile bundles 判定结果（稳定值；只有这三种）。 */
export const VOICE_INPUT_BUNDLE_STATE = Object.freeze({
	/** 已声明（服务却不存在 → 待重启）。 */
	DECLARED: 'declared',
	/** 未声明（明确未启用）。 */
	ABSENT: 'absent',
	/** 无法判定（回退 语义）。 */
	UNKNOWN: 'unknown',
});

/**
 * 读取 profile 的 `package.json`，判定语音输入 bundle 是否已声明。
 *
 * @param {object} [options]
 * @param {unknown} [options.profileDir] 当前活跃 profile 目录（`profileContext.dir`）。
 * @param {(path: string) => string} [options.readFile] 读取实现（测试注入）。
 * @param {(dir: string, name: string) => string} [options.pathJoin] 路径拼接（测试注入）。
 * @returns {'declared'|'absent'|'unknown'}
 */
export function readVoiceInputBundleState({
	profileDir,
	readFile = (path) => readFileSync(path, 'utf8'),
	pathJoin = join,
} = {}) {
	if (typeof profileDir !== 'string' || profileDir.trim() === '') {
		return VOICE_INPUT_BUNDLE_STATE.UNKNOWN;
	}
	let raw;
	try {
		raw = readFile(pathJoin(profileDir, 'package.json'));
	} catch {
		return VOICE_INPUT_BUNDLE_STATE.UNKNOWN;
	}
	if (typeof raw !== 'string' || raw === '') return VOICE_INPUT_BUNDLE_STATE.UNKNOWN;
	let pkg;
	try {
		pkg = JSON.parse(raw);
	} catch {
		return VOICE_INPUT_BUNDLE_STATE.UNKNOWN;
	}
	const bundles = pkg?.dsh?.profile?.bundles;
	if (!Array.isArray(bundles) || !bundles.every((name) => typeof name === 'string')) {
		return VOICE_INPUT_BUNDLE_STATE.UNKNOWN;
	}
	return bundles.includes(VOICE_INPUT_BUNDLE_PACKAGE)
		? VOICE_INPUT_BUNDLE_STATE.DECLARED
		: VOICE_INPUT_BUNDLE_STATE.ABSENT;
}

/**
 * 一步得到 host-local 不可用原因码（catalog 用；）。
 *
 * 任何异常都回退 `speech-service-missing`（fail-closed），绝不把路径/错误原文带出去。
 * @param {Parameters<typeof readVoiceInputBundleState>[0]} [options]
 * @returns {string} `voice-input-bundle-disabled` | `voice-input-bundle-pending-restart` |
 *   `speech-service-missing`
 */
export function resolveHostLocalUnavailableReason(options) {
	try {
		return hostLocalUnavailableReasonFor(readVoiceInputBundleState(options));
	} catch {
		return hostLocalUnavailableReasonFor(VOICE_INPUT_BUNDLE_STATE.UNKNOWN);
	}
}
