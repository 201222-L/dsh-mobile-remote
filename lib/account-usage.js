// 用量与额度领域归一化：无第三方运行时依赖（仅 Node 内置模块），便于服务端单测与其它宿主复用。
import { createHash } from 'node:crypto';

/** 额度窗口标签：优先使用 provider 约定名称，未知窗口保持稳定可读。 */
export function usageWindowLabel(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return null;
  if (value === 18_000) return '5h';
  if (value === 604_800) return 'weekly';
  if (value === 2_592_000) return 'monthly';
  if (value % 604_800 === 0) return `${value / 604_800}w`;
  if (value % 3_600 === 0) return `${value / 3_600}h`;
  if (value % 60 === 0) return `${value / 60}m`;
  return `${value}s`;
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return undefined;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function clampPercent(value) {
  const number = finiteNumber(value);
  return number === undefined || number < 0 || number > 100 ? undefined : number;
}

function isoFromUnixSeconds(value) {
  const seconds = finiteNumber(value);
  if (seconds === undefined || seconds <= 0) return undefined;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function isoFromDate(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** DeepSeek /user/balance 的顶层投影；优先选择 CNY 余额项。 */
export function normalizeDeepSeekBalance(data) {
  const infos = data && typeof data === 'object' && !Array.isArray(data) ? data.balance_infos : undefined;
  const validInfos = Array.isArray(infos) ? infos.filter((item) => item && typeof item === 'object' && !Array.isArray(item)) : [];
  const first = validInfos.find((item) => item.currency === 'CNY') ?? validInfos[0];
  const amount = first ? finiteNumber(first.total_balance) : undefined;
  if (!first || amount === undefined) throw new Error('invalid deepseek balance');
  return {
    amount: String(first.total_balance),
    currency: typeof first.currency === 'string' && first.currency !== '' ? first.currency : 'CNY',
    available: data.is_available !== false && first.is_available !== false,
  };
}

/**
 * dsh-codex-connect 的无密钥投影 → 手机额度领域模型。
 * 保留主 bucket 与 additional_rate_limits 的全部有效窗口，仅返回百分比/金额/窗口，不接触 OAuth token。
 */
export function normalizeCodexUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) throw new Error('invalid codex usage');
  if (usage.rateLimits !== undefined && !Array.isArray(usage.rateLimits)) throw new Error('invalid codex rate limits');
  const rateLimits = (usage.rateLimits ?? []).filter((bucket) => bucket && typeof bucket === 'object' && !Array.isArray(bucket));
  const primaryIndex = rateLimits.findIndex((bucket) => bucket.id === 'codex');
  const orderedBuckets = primaryIndex >= 0
    ? [rateLimits[primaryIndex], ...rateLimits.filter((_, index) => index !== primaryIndex)]
    : rateLimits;
  const windows = [];
  for (const [bucketIndex, bucket] of orderedBuckets.entries()) {
    if (!Array.isArray(bucket.windows)) continue;
    const bucketName = typeof bucket.name === 'string' && bucket.name.trim() !== ''
      ? bucket.name.trim().slice(0, 80)
      : typeof bucket.id === 'string' && bucket.id.trim() !== '' ? bucket.id.trim().slice(0, 80) : undefined;
    const seenInBucket = new Set();
    for (const item of bucket.windows) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const baseWindow = usageWindowLabel(item.windowSeconds);
      const remainingPercent = clampPercent(item.remainingPercent);
      const resetAt = isoFromUnixSeconds(item.resetAt);
      if (!baseWindow || seenInBucket.has(baseWindow) || remainingPercent === undefined) continue;
      seenInBucket.add(baseWindow);
      const window = bucketIndex === 0 || !bucketName ? baseWindow : `${bucketName} · ${baseWindow}`;
      windows.push({ window, remainingPercent, ...(resetAt ? { resetAt } : {}) });
    }
  }
  const individual = usage.individualLimit;
  let individualLimit;
  if (individual && typeof individual === 'object' && !Array.isArray(individual)) {
    const limit = finiteNumber(individual.limit);
    const used = finiteNumber(individual.used);
    const remaining = finiteNumber(individual.remaining);
    const remainingPercent = clampPercent(individual.remainingPercent ?? (limit > 0 && remaining !== undefined ? remaining / limit * 100 : undefined));
    if (limit !== undefined && used !== undefined && remaining !== undefined && limit > 0 && remainingPercent !== undefined) {
      individualLimit = {
        limit: String(individual.limit),
        used: String(individual.used),
        remaining: String(individual.remaining),
        remainingPercent,
      };
    }
  }
  const credits = usage.credits;
  let codexCredits;
  if (credits && typeof credits === 'object' && !Array.isArray(credits) && typeof credits.unlimited === 'boolean') {
    if (credits.unlimited) {
      codexCredits = { unlimited: true };
    } else if (typeof credits.balance === 'string' && credits.balance.trim() !== '') {
      codexCredits = { unlimited: false, balance: credits.balance };
    } else if (finiteNumber(credits.balance) !== undefined) {
      codexCredits = { unlimited: false, balance: String(credits.balance) };
    } else {
      // balance 是可选字段，但 unlimited=false 仍是一个有效、可展示的 Credits 状态。
      codexCredits = { unlimited: false };
    }
  }
  if (windows.length === 0 && individualLimit === undefined && codexCredits === undefined) throw new Error('codex usage has no usable allowance');
  return {
    windows,
    ...(individualLimit ? { individualLimit } : {}),
    ...(codexCredits ? { credits: codexCredits } : {}),
  };
}

/** OpenCode Go usage payload → 剩余百分比窗口；无效窗口单独跳过，限流窗口保留。 */
export function normalizeOpenCodeUsage(payload) {
  const usage = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload.usage ?? payload) : undefined;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) throw new Error('invalid opencode usage');
  const windows = [];
  for (const [key, label] of [['rolling', '5h'], ['weekly', 'weekly'], ['monthly', 'monthly']]) {
    const detail = usage[key];
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) continue;
    const status = detail.status;
    if (status !== undefined && status !== null && status !== 'ok' && status !== 'rate-limited') continue;
    const usedPercent = clampPercent(detail.percent);
    if (usedPercent === undefined) continue;
    // percent=0 时 OpenCode 返回的是 now+window 占位值，不是可展示的 resetAt。
    const resetAt = usedPercent === 0 ? undefined : isoFromDate(detail.resetsAt);
    windows.push({
      window: label,
      remainingPercent: 100 - usedPercent,
      ...(status === 'rate-limited' ? { limited: true } : {}),
      ...(resetAt ? { resetAt } : {}),
    });
  }
  if (windows.length === 0) throw new Error('opencode usage has no usable windows');
  return { windows };
}

/**
 * GitHub #113：账号级稳定失败码（allow-list）。
 * 账号级失败只暴露这里的稳定码，绝不返回异常原文、HTTP 原文、路径或凭据。
 */
export const ACCOUNT_FAILURE = Object.freeze({
  unsupportedMultiAccount: 'unsupported-multi-account',
  needsRelogin: 'needs-relogin',
  missingCredential: 'missing-credential',
  timeout: 'timeout',
  providerUnavailable: 'provider-unavailable',
});

function accountErrorParts(err) {
  const name = typeof err?.name === 'string'
    ? err.name
    : (typeof err?.cause?.name === 'string' ? err.cause.name : '');
  const code = typeof err?.code === 'string'
    ? err.code
    : (typeof err?.cause?.code === 'string' ? err.cause.code : '');
  return { name, code };
}

function isTimeoutError(err) {
  const { name, code } = accountErrorParts(err);
  return name === 'TimeoutError'
    || name === 'AbortError'
    || code === 'UND_ERR_CONNECT_TIMEOUT'
    || code === 'ETIMEDOUT';
}

/** Codex 账号级失败 → 稳定失败码：reauth→needs-relogin，超时→timeout，其它→provider-unavailable。 */
export function codexAccountFailureCode(err) {
  const { code } = accountErrorParts(err);
  if (code === 'OPENAI_CODEX_REAUTH_REQUIRED') return ACCOUNT_FAILURE.needsRelogin;
  if (isTimeoutError(err)) return ACCOUNT_FAILURE.timeout;
  return ACCOUNT_FAILURE.providerUnavailable;
}

/** OpenCode Go 账号级失败 → 稳定失败码（无 reauth 码，超时→timeout，其它→provider-unavailable）。 */
export function openCodeAccountFailureCode(err) {
  if (isTimeoutError(err)) return ACCOUNT_FAILURE.timeout;
  return ACCOUNT_FAILURE.providerUnavailable;
}

const EMAIL_IN_TEXT_PATTERN = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu;

/**
 * 文本中嵌入的完整邮箱就地脱敏（GitHub #113）：本地部分保留前 2 字符 + `••`，域名保留，
 * 例如 `ahu.marktrue@qq.com` → `ah••@qq.com`；本地部分仅 2/1 字符时只保留 1/0 字符，
 * 保证不出现完整本地部分。已是脱敏形态（含 `*`/`•`）的文本不匹配、原样保留。
 */
export function maskEmailsInLabel(value) {
  if (typeof value !== 'string' || value === '') return value;
  return value.replace(EMAIL_IN_TEXT_PATTERN, (token) => {
    const at = token.lastIndexOf('@');
    if (at <= 0) return token;
    const local = token.slice(0, at);
    const domain = token.slice(at + 1);
    const keep = local.length > 2 ? 2 : Math.max(0, local.length - 1);
    // 可见前缀去掉尾部标点（如 a.b → a），避免输出 a.•• 这类带尾点的形态。
    const visible = local.slice(0, keep).replace(/[._%+-]+$/, '');
    return `${visible}••@${domain}`;
  });
}

/** 账号显示标签：清理控制字符、脱敏其中完整邮箱、限制长度，并保证非空（防御性回退 Account N）。 */
export function sanitizeAccountLabel(value, index = 0, maxLength = 128) {
  const normalized = typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
  if (normalized === '') {
    const n = Number.isFinite(index) ? Math.max(1, Math.floor(index) + 1) : 1;
    return `Account ${n}`;
  }
  // 先脱敏再截断：避免截断把邮箱切成“本地部分完整 + 域名半截”的形态。
  const masked = maskEmailsInLabel(normalized);
  const limit = Number.isFinite(maxLength) && maxLength > 1 ? Math.floor(maxLength) : 128;
  return masked.length <= limit ? masked : `${masked.slice(0, limit - 1)}…`;
}

/**
 * 脱敏邮箱兜底：插件已提供脱敏投影（p***@example.com / p••@example.com）时原样保留；
 * 若上游意外给出完整邮箱，则就地遮罩，保证响应绝不出现完整邮箱。
 */
export function sanitizeMaskedEmail(value) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.replace(/[\u0000-\u001f\u007f]+/g, '').trim();
  if (normalized === '' || normalized.length > 320) return undefined;
  const at = normalized.lastIndexOf('@');
  if (at <= 0 || at === normalized.length - 1) {
    return /[*•]/.test(normalized) ? normalized : undefined;
  }
  const local = normalized.slice(0, at);
  const domain = normalized.slice(at + 1);
  if (/[*•]/.test(local) || /[*•]/.test(domain)) return normalized;
  return `${local.slice(0, Math.min(2, local.length))}••@${domain}`;
}

const OPENCODE_ACCOUNT_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const OPENCODE_MAX_ACCOUNTS = 20;
const OPENCODE_DEFAULT_ACCOUNT_REF = 'OPENCODE_API_KEY';
// 安全投影（GitHub #113）：普通 id/label 也不得回显 ref、完整邮箱、token 或本机路径。
const FULL_EMAIL_DETECT_PATTERN = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/u;
const SECRET_LIKE_PATTERN = /(?:^|[^A-Za-z0-9])(?:(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{10,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})|Bearer\s+[A-Za-z0-9._~+/-]{6,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|(?:token|secret|api[_-]?key|password|passwd)\s*[:=]\s*[A-Za-z0-9._~+/-]{4,}/i;
const PATH_LIKE_PATTERN = /(?:^|[^A-Za-z0-9._-])(?:[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|~[\\/]|\/(?:[\w.@+-]+\/)+[\w.@+-]+|[A-Za-z0-9._-]+\\[A-Za-z0-9.$_-]+)/;

function containsAnyRef(text, refs) {
  for (const ref of refs) {
    if (text.includes(ref)) return true;
  }
  return false;
}

function isDangerousOpenCodeText(text, refs) {
  if (containsAnyRef(text, refs)) return true;
  if (FULL_EMAIL_DETECT_PATTERN.test(text)) return true;
  if (SECRET_LIKE_PATTERN.test(text)) return true;
  if (PATH_LIKE_PATTERN.test(text)) return true;
  return false;
}

/**
 * 不透明稳定 id（GitHub #113）：legacy 条目沿用原 `opencode-go:legacy:<salt>:<ref>` 哈希
 * （保持既有稳定值），其它危险普通 id 用 `opencode-go:account:<salt>:<id>`；两者都避开全量 ref 与已用 id。
 */
function uniqueOpaqueAccountId(prefix, namespace, seed, refs, usedIds) {
  for (let salt = 0; salt < 1_000_000; salt += 1) {
    const digest = createHash('sha256')
      .update(`opencode-go:${namespace}:${salt}:${seed}`)
      .digest('hex')
      .slice(0, 32);
    const candidate = `${prefix}${digest}`;
    if (usedIds.has(candidate)) continue;
    if (containsAnyRef(candidate, refs)) continue;
    return candidate;
  }
  return `${prefix}${createHash('sha256').update(`opencode-go:${namespace}:overflow:${seed}`).digest('hex').slice(0, 32)}`;
}

/** label 非空且不得夹带 ref / 完整邮箱 / token / 路径；危险时用序号兜底。保留 #113 邮箱脱敏。 */
function safeOpenCodeLabel(rawName, index, refs) {
  const label = sanitizeAccountLabel(rawName, index, 80);
  if (containsAnyRef(label, refs)) return `Account ${index + 1}`;
  if (FULL_EMAIL_DETECT_PATTERN.test(label)) return `Account ${index + 1}`;
  if (SECRET_LIKE_PATTERN.test(label)) return `Account ${index + 1}`;
  if (PATH_LIKE_PATTERN.test(label)) return `Account ${index + 1}`;
  return label;
}

/**
 * 解析 `opencode-go` 设置行中的多账号配置（GitHub #113；设置命名空间/脱敏与
 * dsh-opencode-go 0.7.3 账号契约）。`llm-opencode-go` 旧迁移 id 的兼容回退由 `lib/index.js` 负责。
 *
 * 0.7.3 语义：
 * - `accountsOf = accounts ?? []`：保留设置顺序、不移动、**不合成 legacy 活跃账号**；恰好 20 项未命中合法。
 * - 接受旧 `legacy:<自身ref>` 条目（仅它容许空 name）；普通/新账号 id 不要求 legacy 前缀、非空 name 必填；
 *   旧 `plan` / `participateInSubagentPool` 等无关旧字段忽略不透传（不再据此失败）。
 * - 活动账号镜像插件 0.7.3 `previewRefOf`：`A=accounts`；`E=A.filter(x => x.enabled !== false)`；
 *   `r=apiKeyEnv || "OPENCODE_API_KEY"`；`a=A.find(x => x.apiKeyEnv === r) ?? A[0]`；
 *   `p=E.find(x => x.apiKeyEnv === a.apiKeyEnv) ?? E[0]`；只有 `p` 标 `active:true`；
 *   `E` 为空时没有任何 active（不回退首项），停用账号永远 `active:false`。
 * - 严格拒绝仍保留：设置非对象、非数组、>20、元素非对象、重复 id/ref、非法 apiKeyEnv/ref、非法 id
 *   （空/控制字符/>128）、name 非字符串/>80/空白（仅合法历史 `legacy:<自身ref>` 容许空名）、
 *   `enabled` 存在但非 boolean、顶层 ref 非空非法 → 来源级失败（无法安全枚举）。
 * - 安全投影：legacy 条目沿用稳定哈希 `legacy-<32hex>`；危险普通 id（含 ref/完整邮箱/token/路径）
 *   稳定不透明化为 `account-<32hex>`；危险 label 用 `Account N` 兜底；保留 #113 邮箱脱敏；所有 ref
 *   （含未命中顶层）不外泄；投影 id 保持唯一（避开已用 id）。
 * - `{ multi: false }`：设置缺失 / accounts 缺失、null 或空数组 / 旧宿主 → 沿用单凭据旧链。
 */
export function parseOpenCodeAccounts(settingsValue) {
  if (settingsValue === undefined || settingsValue === null) return { multi: false };
  if (typeof settingsValue !== 'object' || Array.isArray(settingsValue)) return { error: true };
  const rawAccounts = settingsValue.accounts;
  if (rawAccounts === undefined || rawAccounts === null) return { multi: false };
  if (!Array.isArray(rawAccounts)) return { error: true };
  if (rawAccounts.length === 0) return { multi: false };
  if (rawAccounts.length > OPENCODE_MAX_ACCOUNTS) return { error: true };

  const activeRaw = settingsValue.apiKeyEnv;
  let activeRef;
  if (activeRaw === undefined || activeRaw === null || activeRaw === '') {
    activeRef = OPENCODE_DEFAULT_ACCOUNT_REF;
  } else if (typeof activeRaw === 'string'
    && OPENCODE_ACCOUNT_REF_PATTERN.test(activeRaw)
    && activeRaw !== 'DEEPSEEK_API_KEY') {
    activeRef = activeRaw;
  } else {
    return { error: true };
  }

  // 严格校验（0.7.3）：只校验安全/结构字段；plan、participateInSubagentPool 等旧字段忽略不校验。
  const refs = new Set();
  const rawIds = new Set();
  const entries = [];
  for (const entry of rawAccounts) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { error: true };
    const { id, name, apiKeyEnv, enabled } = entry;
    if (typeof id !== 'string' || id.trim() === '' || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id)) {
      return { error: true };
    }
    if (rawIds.has(id)) return { error: true };
    if (typeof apiKeyEnv !== 'string'
      || !OPENCODE_ACCOUNT_REF_PATTERN.test(apiKeyEnv)
      || apiKeyEnv === 'DEEPSEEK_API_KEY'
      || refs.has(apiKeyEnv)) return { error: true };
    const legacyId = `legacy:${apiKeyEnv}`;
    if (typeof name !== 'string' || name.length > 80) return { error: true };
    if (name.trim() === '' && id !== legacyId) return { error: true };
    if (enabled !== undefined && typeof enabled !== 'boolean') return { error: true };
    rawIds.add(id);
    refs.add(apiKeyEnv);
    entries.push({
      rawId: id,
      rawName: name,
      apiKeyEnv,
      enabled: enabled !== false,
      isLegacy: id === legacyId,
    });
  }

  const allRefs = new Set([...refs, activeRef]);
  // 0.7.3 previewRefOf：不移动/不合成，仅从启用账号中选当前；E 为空则没有任何 active。
  const a = entries.find((account) => account.apiKeyEnv === activeRef) ?? entries[0];
  const enabledEntries = entries.filter((account) => account.enabled !== false);
  const p = a
    ? (enabledEntries.find((account) => account.apiKeyEnv === a.apiKeyEnv) ?? enabledEntries[0])
    : undefined;
  const activeAccount = p;

  // 先占位所有安全原始 id，避免生成的不透明 id 与之相撞。
  const safeRawIds = new Set();
  for (const entry of entries) {
    if (entry.isLegacy) continue;
    if (!isDangerousOpenCodeText(entry.rawId, allRefs)) safeRawIds.add(entry.rawId);
  }
  const usedIds = new Set(safeRawIds);
  const accounts = [];
  for (const [index, entry] of entries.entries()) {
    let id;
    if (entry.isLegacy) {
      id = uniqueOpaqueAccountId('legacy-', 'legacy', entry.apiKeyEnv, allRefs, usedIds);
    } else if (safeRawIds.has(entry.rawId)) {
      id = entry.rawId;
    } else {
      id = uniqueOpaqueAccountId('account-', 'account', entry.rawId, allRefs, usedIds);
    }
    usedIds.add(id);
    accounts.push({
      id,
      label: safeOpenCodeLabel(entry.rawName, index, allRefs),
      apiKeyEnv: entry.apiKeyEnv,
      enabled: entry.enabled,
      active: activeAccount !== undefined && entry.apiKeyEnv === activeAccount.apiKeyEnv && entry.enabled !== false,
    });
  }
  return { multi: true, activeRef, accounts };
}
