/**
 * @fileoverview 跨 Backend / Frontend / CLI 共用的纯展示阈值、紧凑格式化、第三方配额分池与精确整数缩放规则。
 */

import {
  METRIC_STAGE_FAMILY_DEFS,
  resolveMetricStageRule,
} from './settings-normalization.mjs';

export const THIRD_PARTY_POOL_RE =
  /3p|claude|anthropic|fable|gpt|openai|oss|sonnet|opus|haiku|third[-_\s]?party/i;

/**
 * 判断模型或配额桶文本是否归属第三方模型池（Claude & GPT / OSS / 3P）。
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isThirdPartyPoolText(text) {
  return THIRD_PARTY_POOL_RE.test(String(text || ''));
}

function mapStageColorTokenToTier(colorToken) {
  if (colorToken === 'ok') return 'good';
  if (colorToken === 'info') return 'info';
  if (colorToken === 'warn') return 'warn';
  if (colorToken === 'danger') return 'danger';
  if (colorToken === 'accent') return 'accent';
  if (colorToken === 'violet') return 'violet';
  if (colorToken === 'rose') return 'rose';
  if (typeof colorToken === 'string' && colorToken.startsWith('#')) return 'custom';
  return '';
}

/**
 * 统一评估 6 大类指标（`speed` / `ttft` / `cost` / `cache` / `context` / `quota`）的当前阶段与着色语义。
 *
 * @param {'speed'|'ttft'|'cost'|'cache'|'context'|'quota'} family
 * @param {number|null|undefined} rawValue
 * @param {object|null|undefined} [settings]
 * @param {{ promptTokens?: number|null, isRemainingPct?: boolean }} [options]
 * @returns {{ stageIndex: number, tier: string, colorToken: string, customHex: string, toneClass: string }}
 */
export function evaluateMetricStage(family, rawValue, settings = null, options = {}) {
  const def = METRIC_STAGE_FAMILY_DEFS[family];
  const empty = { stageIndex: -1, tier: 'muted', colorToken: 'none', customHex: '', toneClass: 'tone-muted' };
  if (!def) return empty;
  if (rawValue == null || !Number.isFinite(Number(rawValue))) {
    if (family === 'cost') {
      return { stageIndex: -1, tier: '', colorToken: 'none', customHex: '', toneClass: '' };
    }
    return empty;
  }
  let v = Number(rawValue);
  if (family === 'speed' && v <= 0) return empty;
  if (family === 'ttft' && v < 0) return empty;
  if (family === 'cache' && options.promptTokens != null && Number(options.promptTokens) <= 0 && v <= 0) {
    return empty;
  }
  if (family === 'quota' && options.isRemainingPct) {
    v = Math.max(0, Math.min(100, 100 - v));
  }

  const rule = resolveMetricStageRule(family, settings);
  const thresholds = rule.thresholds;
  let stageIndex = rule.colors.length - 1;
  if (def.direction === 'asc') {
    for (let i = 0; i < thresholds.length; i += 1) {
      if (v >= thresholds[i]) {
        stageIndex = i;
        break;
      }
    }
  } else {
    for (let i = 0; i < thresholds.length; i += 1) {
      if (v < thresholds[i]) {
        stageIndex = i;
        break;
      }
    }
  }

  const colorToken = rule.colors[stageIndex] || 'none';
  const customHex = colorToken.startsWith('#') ? colorToken : '';
  const tier = mapStageColorTokenToTier(colorToken);
  const toneClass = tier ? `tone-${tier}` : '';
  return { stageIndex, tier, colorToken, customHex, toneClass };
}

/**
 * 输出速度语义色阶分类（支持用户全局 3/4 档自定义规则，默认 4 档）。
 */
export function classifySpeedTier(tokPerSec, settings = null) {
  return evaluateMetricStage('speed', tokPerSec, settings).tier;
}

/**
 * 缓存命中率语义色阶分类（支持用户全局 3/4 档自定义规则，默认 4 档）。
 */
export function classifyCacheTier(cacheHitPct, promptTokens = null, settings = null) {
  return evaluateMetricStage('cache', cacheHitPct, settings, { promptTokens }).tier;
}

/**
 * 单步/会话费用语义色阶分类（支持用户全局 3/4 档自定义规则，默认 3 档）。
 */
export function classifyStepCostTier(costUsd, settings = null) {
  return evaluateMetricStage('cost', costUsd, settings).tier;
}

/**
 * 首字延迟语义色阶分类（支持用户全局 3/4 档自定义规则，默认 3 档）。
 */
export function classifyTtftTier(ttftSec, settings = null) {
  return evaluateMetricStage('ttft', ttftSec, settings).tier;
}

export function formatCompactTokens(num) {
  const n = Number(num || 0);
  // 阈值取四舍五入后恰好进位的临界点，避免出现 "1000.0k" / "1000.0M"
  if (n >= 999_950_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 999_950) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatCompactCapsuleCost(costUsd, { stripCurrency = false } = {}) {
  if (costUsd == null || !Number.isFinite(Number(costUsd))) return '--';
  const val = Math.max(0, Number(costUsd));
  const prefix = stripCurrency ? '' : '$';
  if (val === 0) return `${prefix}0.00`;
  if (val < 0.001) return `<${prefix}0.001`;
  if (val < 0.9995) return `${prefix}${val.toFixed(3)}`;
  if (val < 99.995) return `${prefix}${val.toFixed(2)}`;
  return `${prefix}${Math.round(val)}`;
}

export function formatCompactCapsuleTtft(ttftSec, { stripUnit = false } = {}) {
  if (ttftSec == null || !Number.isFinite(Number(ttftSec)) || Number(ttftSec) < 0) {
    return stripUnit ? '--' : '--s';
  }
  const val = Number(ttftSec);
  const unit = stripUnit ? '' : 's';
  if (val < 0.995) return `${val.toFixed(2)}${unit}`;
  if (val < 99.95) return `${val.toFixed(1)}${unit}`;
  return `${Math.round(val)}${unit}`;
}

/**
 * 格式化百分比数值文本：常规值保留 1 位小数，将边界值 `0.0` / `100.0` 收口为整数 `0` / `100`。
 *
 * @param {number|string|null|undefined} value
 * @param {{ withSymbol?: boolean }} [options]
 * @returns {string}
 */
export function formatPctNumber(value, { withSymbol = false } = {}) {
  const num = Number(value);
  if (!Number.isFinite(num)) return withSymbol ? '0%' : '0';
  const rounded = Math.round(num * 10) / 10;
  const str =
    Math.abs(rounded) < 1e-9
      ? '0'
      : Math.abs(rounded - 100) < 1e-9
        ? '100'
        : rounded.toFixed(1);
  return withSymbol ? `${str}%` : str;
}

export function stripMetricUnitText(rawText) {
  const str = String(rawText ?? '').trim();
  if (!str) return '';
  return str
    .replace(/^\$/u, '')
    .replace(/^<\$/u, '<')
    .replace(/\s*(?:tok\/s|t\/s|ms|s|%|tok)$/i, '')
    .trim();
}

function readPool5hRemainingPct(pool) {
  if (!pool || typeof pool !== 'object') return null;
  const raw = pool.remainingPct;
  return raw != null && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

function readPoolWeeklyRemainingPct(pool) {
  if (!pool || typeof pool !== 'object') return null;
  const raw = pool.weeklyRemainingPct ?? pool.remainingWeeklyPct;
  return raw != null && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

function isArgonPoolObject(pool) {
  if (!pool || typeof pool !== 'object') return false;
  if (pool.poolKey === 'Argon' || pool.family === 'Argon') return true;
  return /\bargon\b/i.test(String(pool.poolKey || pool.poolLabel || pool.family || ''));
}

function isClaudePoolObject(pool) {
  if (!pool || typeof pool !== 'object') return false;
  if (pool.poolKey === 'Claude & GPT' || pool.family === 'Claude & GPT') return true;
  return isThirdPartyPoolText(pool.poolKey || pool.poolLabel || pool.family || '');
}

function hasPoolQuotaNumbers(pool) {
  if (!pool || typeof pool !== 'object' || pool.isAvailable === false) return false;
  return readPool5hRemainingPct(pool) != null || readPoolWeeklyRemainingPct(pool) != null;
}

/**
 * 判断当前配额摘要中是否至少存在一个返回了真实数值配额的可用配额池。
 *
 * @param {object|null|undefined} quotas
 * @returns {boolean}
 */
export function hasAnyAvailableQuotaPool(quotas) {
  if (!quotas || typeof quotas !== 'object') return false;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  if (pools.some(hasPoolQuotaNumbers)) return true;
  if (hasPoolQuotaNumbers(quotas.activePool)) return true;
  if (readPool5hRemainingPct(quotas.weekly) != null) return true;
  return false;
}

/**
 * 判断当前配额摘要中是否存在可用的 Claude & GPT 配额池。
 *
 * @param {object|null|undefined} quotas
 * @returns {boolean}
 */
export function hasClaudeQuotaPool(quotas) {
  if (!quotas || typeof quotas !== 'object') return false;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  if (pools.some((p) => isClaudePoolObject(p) && hasPoolQuotaNumbers(p))) {
    return true;
  }
  if (isClaudePoolObject(quotas.activePool) && hasPoolQuotaNumbers(quotas.activePool)) {
    return true;
  }
  return false;
}

/**
 * 判断当前配额摘要中是否存在独立的 Argon 周限配额池（如 Google AI Pro 账号）。
 *
 * @param {object|null|undefined} quotas
 * @returns {boolean}
 */
export function hasArgonWeeklyQuotaPool(quotas) {
  if (!quotas || typeof quotas !== 'object') return false;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  const argonPool = pools.find(isArgonPoolObject);
  if (argonPool && readPoolWeeklyRemainingPct(argonPool) != null) {
    return true;
  }
  const activePool = quotas.activePool;
  if (activePool && isArgonPoolObject(activePool) && readPoolWeeklyRemainingPct(activePool) != null) {
    return true;
  }
  return false;
}

/**
 * 解析胶囊指定配额槽位（`quota_auto` / `gemini_5h` / `gemini_weekly` / `argon_weekly` / `claude_5h` / `claude_weekly`）的整数剩余百分比。
 *
 * @param {object|null|undefined} quotas
 * @param {string} slotKey
 * @returns {number|null}
 */
export function resolveCapsuleQuotaSlotPct(quotas, slotKey) {
  if (!quotas || typeof quotas !== 'object') return null;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  const activePool = quotas.activePool || null;
  const weekly = quotas.weekly || null;

  if (slotKey === 'quota_auto') {
    const candidates = [];
    const active5h = readPool5hRemainingPct(activePool);
    if (active5h != null) {
      candidates.push(active5h);
    }
    const activeWk = readPoolWeeklyRemainingPct(activePool);
    if (activeWk != null) {
      candidates.push(activeWk);
    }
    const legacyWeekly = readPool5hRemainingPct(weekly);
    if (!candidates.length && legacyWeekly != null) {
      candidates.push(legacyWeekly);
    }
    if (!candidates.length && pools.length > 0) {
      for (const p of pools) {
        const p5h = readPool5hRemainingPct(p);
        if (p5h != null) candidates.push(p5h);
        const pWk = readPoolWeeklyRemainingPct(p);
        if (pWk != null) candidates.push(pWk);
      }
    }
    if (!candidates.length) return null;
    return Math.max(0, Math.min(100, Math.round(Math.min(...candidates))));
  }

  if (slotKey === 'argon_weekly') {
    const argonPool = pools.find(isArgonPoolObject);
    let argonPct = readPoolWeeklyRemainingPct(argonPool);
    if (argonPct == null && isArgonPoolObject(activePool)) {
      argonPct = readPoolWeeklyRemainingPct(activePool);
    }
    if (argonPct == null || !Number.isFinite(argonPct)) return null;
    return Math.max(0, Math.min(100, Math.round(argonPct)));
  }

  const isClaude = slotKey.startsWith('claude_');
  const isWeekly = slotKey.endsWith('_weekly');
  let rawPct = null;

  if (isClaude) {
    const claudePool =
      pools.find((p) => p?.poolKey === 'Claude & GPT') ||
      pools.find((p) => isThirdPartyPoolText(p?.poolKey || p?.poolLabel || ''));
    const cand = isWeekly ? readPoolWeeklyRemainingPct(claudePool) : claudePool?.remainingPct;
    if (cand != null && Number.isFinite(Number(cand))) {
      rawPct = Number(cand);
    } else if (activePool && isThirdPartyPoolText(activePool.family || activePool.poolLabel || '')) {
      const fb = isWeekly ? readPoolWeeklyRemainingPct(activePool) : activePool.remainingPct;
      if (fb != null && Number.isFinite(Number(fb))) rawPct = Number(fb);
    }
  } else {
    const stdGemini =
      pools.find((p) => p?.poolKey === 'Gemini') ||
      pools.find(
        (p) =>
          /gemini/i.test(String(p?.poolKey || p?.poolLabel || '')) &&
          !/carbon|argon/i.test(String(p?.poolKey || ''))
      );
    const geminiFamilyPools = pools.filter((p) =>
      /gemini|carbon|argon/i.test(String(p?.poolKey || p?.poolLabel || ''))
    );
    const primaryCand = isWeekly ? readPoolWeeklyRemainingPct(stdGemini) : stdGemini?.remainingPct;
    if (primaryCand != null && Number.isFinite(Number(primaryCand))) {
      rawPct = Number(primaryCand);
    } else {
      const familyVals = geminiFamilyPools
        .map((p) => (isWeekly ? readPoolWeeklyRemainingPct(p) : p?.remainingPct))
        .filter((v) => v != null && Number.isFinite(Number(v)))
        .map(Number);
      if (familyVals.length > 0) {
        rawPct = Math.min(...familyVals);
      } else if (
        activePool &&
        !isThirdPartyPoolText(activePool.family || activePool.poolLabel || '')
      ) {
        const fb = isWeekly ? readPoolWeeklyRemainingPct(activePool) : activePool.remainingPct;
        if (fb != null && Number.isFinite(Number(fb))) rawPct = Number(fb);
      }
      if (
        rawPct == null &&
        isWeekly &&
        weekly &&
        !isThirdPartyPoolText(weekly.poolFamily || '') &&
        weekly.remainingPct != null &&
        Number.isFinite(Number(weekly.remainingPct))
      ) {
        rawPct = Number(weekly.remainingPct);
      }
    }
  }

  if (rawPct == null || !Number.isFinite(rawPct)) return null;
  return Math.max(0, Math.min(100, Math.round(rawPct)));
}

/**
 * 使用最大余数法（Hamilton 方法）将各非零分桶等比缩放至目标整数总和，
 * 保证 0 值通道绝不被凭空分配余数，且缩放后各分桶之和精确等于 `targetTotal`。
 *
 * @param {Record<string, number>} buckets
 * @param {readonly string[]} keys
 * @param {number} targetTotal
 * @returns {Record<string, number>}
 */
export function scaleBucketsExact(buckets, keys, targetTotal) {
  const safeTarget = Math.max(0, Math.round(Number(targetTotal || 0)));
  const out = {};
  let currentSum = 0;
  for (const k of keys) {
    const val = Math.max(0, Number(buckets[k] || 0));
    out[k] = val;
    currentSum += val;
  }
  if (safeTarget === 0 || currentSum <= 0) {
    for (const k of keys) out[k] = 0;
    return out;
  }
  if (currentSum === safeTarget) {
    for (const k of keys) out[k] = Math.round(out[k]);
    return out;
  }
  const remainders = [];
  let assigned = 0;
  for (const k of keys) {
    const rawVal = out[k];
    if (rawVal <= 0) {
      out[k] = 0;
      continue;
    }
    const exact = (rawVal * safeTarget) / currentSum;
    const floored = Math.floor(exact);
    out[k] = floored;
    assigned += floored;
    remainders.push({ key: k, rem: exact - floored, orig: rawVal });
  }
  const diff = safeTarget - assigned;
  if (diff > 0 && remainders.length > 0) {
    remainders.sort((a, b) => b.rem - a.rem || b.orig - a.orig);
    for (let i = 0; i < diff; i++) {
      out[remainders[i % remainders.length].key] += 1;
    }
  }
  return out;
}
