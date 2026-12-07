/** @fileoverview CLI 终端宽度、ANSI 调色板、模型与 locale 解析及九语言文案。 */

import { evaluateMetricStage } from '../../shared/telemetry-display-rules.mjs';
import { resolveLocaleFromLanguageTag } from '../../shared/settings-normalization.mjs';

export const SGR_RESET = '\x1b[0m';

export const SGR_BOLD = '\x1b[1m';

export const SGR_FG_BRIGHT = '\x1b[38;2;226;232;240m';

export const SGR_FG_NORMAL = '\x1b[38;2;203;213;225m';

export const SGR_FG_MUTED = '\x1b[38;2;148;163;184m';

export const SGR_FG_DIM = '\x1b[38;2;120;133;155m';

const SGR_FG_CHROME = '\x1b[38;2;136;142;150m';

export const SGR_FG_SEP = '\x1b[38;2;110;122;140m';

export const SGR_FG_DOT_IDLE = '\x1b[38;2;100;116;139m';

export const SGR_FG_ACCENT = '\x1b[38;2;96;165;250m';

export const SGR_FG_GOOD = '\x1b[38;2;52;211;153m';

export const SGR_FG_INFO = '\x1b[38;2;56;189;248m';

export const SGR_FG_WARN = '\x1b[38;2;251;191;36m';

export const SGR_FG_DANGER = '\x1b[38;2;248;113;113m';

const SGR_FG_MODE_AUTO = '\x1b[38;2;234;179;8m';

const SGR_FG_MODE_VIOLET = '\x1b[38;2;192;132;252m';

export const SGR_FG_ROSE = '\x1b[38;2;251;113;133m';

/**
 * 跨 CLI 状态栏与终端历史报表共用的 24-bit ANSI 前景色调色板。
 */
export const CLI_SGR_PALETTE = Object.freeze({
  reset: SGR_RESET,
  bold: SGR_BOLD,
  dim: SGR_FG_DIM,
  muted: SGR_FG_MUTED,
  normal: SGR_FG_NORMAL,
  bright: SGR_FG_BRIGHT,
  accent: SGR_FG_ACCENT,
  good: SGR_FG_GOOD,
  info: SGR_FG_INFO,
  warn: SGR_FG_WARN,
  danger: SGR_FG_DANGER,
  cost: SGR_FG_WARN,
});

/**
 * 将统一展示色阶（`'good'|'info'|'warn'|'danger'|'muted'`）映射为 24-bit ANSI SGR 前景色。
 *
 * @param {string} tier
 * @returns {string}
 */
export function cliTierToSgr(tier) {
  if (tier === 'good') return SGR_FG_GOOD;
  if (tier === 'info') return SGR_FG_INFO;
  if (tier === 'warn') return SGR_FG_WARN;
  if (tier === 'danger') return SGR_FG_DANGER;
  return SGR_FG_MUTED;
}

/**
 * 探测当前终端是否应回退至纯 ASCII 符号（旧版 Windows conhost 等非 UTF-8 控制台），
 * 支持 `USAGE_MONITOR_CLI_GLYPHS=ascii|unicode` 显式覆盖。
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @param {string} [platform=process.platform]
 * @returns {boolean}
 */
export function detectCliAsciiGlyphs(env = process.env, platform = process.platform) {
  const override = String(env?.USAGE_MONITOR_CLI_GLYPHS || '').trim().toLowerCase();
  if (override === 'ascii') return true;
  if (override === 'unicode') return false;
  return (
    platform === 'win32' &&
    !env?.WT_SESSION &&
    !env?.TERM_PROGRAM &&
    !env?.ConEmuANSI &&
    !env?.TERM
  );
}

/**
 * 统一从有序模型步骤序列提取最新上下文占用、上下文上限与使用率（供 CLI 报表与状态栏共用）。
 *
 * @param {object[]} [steps=[]]
 * @returns {{ contextTokens: number, limitTokens: number, hasReportedLimit: boolean, usedPct: number | null }}
 */
export function computeSessionContextMetrics(steps = []) {
  let contextTokens = 0;
  let limitTokens = 0;
  let hasReportedLimit = false;
  for (const step of Array.isArray(steps) ? steps : []) {
    if (!step || typeof step !== 'object' || step.isFailedAttemptStep) continue;
    const inTok = Math.max(0, Number(step.inputTokens || 0));
    const cacheTok = Math.max(0, Number(step.cacheReadTokens || 0));
    const outTok = Math.max(0, Number(step.outputTokens || 0));
    const promptTok = inTok + cacheTok;
    if (step.isCompactionStep) {
      if (Number(step.estimatedContextTokens || 0) > 0) {
        contextTokens = Number(step.estimatedContextTokens);
      }
    } else if (promptTok > 0) {
      contextTokens = promptTok + outTok;
    } else if (Number(step.estimatedContextTokens || 0) > 0) {
      contextTokens = Number(step.estimatedContextTokens);
    }
    if (Number(step.reportedContextLimitTokens || 0) > 0) {
      limitTokens = Number(step.reportedContextLimitTokens);
      hasReportedLimit = true;
    } else if (
      !step.isCompactionStep &&
      !hasReportedLimit &&
      Number(step.maxContextBudgetTokens || 0) > 0
    ) {
      limitTokens = Number(step.maxContextBudgetTokens);
    }
  }
  const usedPct =
    limitTokens > 0 && contextTokens > 0
      ? Math.min(100, +((contextTokens / limitTokens) * 100).toFixed(1))
      : null;
  return {
    contextTokens,
    limitTokens,
    hasReportedLimit,
    usedPct,
  };
}

// 底色胶囊专用 24-bit 背景和前景对比色（深灰暗轨 + 四档低刺眼饱和填充底色 + 亮白数字）

export const SGR_BG_PILL_TRACK = '\x1b[48;2;36;40;50m';

export const SGR_BG_PILL_BLUE = '\x1b[48;2;36;72;128m';

export const SGR_BG_PILL_GREEN = '\x1b[48;2;24;96;68m';

export const SGR_BG_PILL_WARN = '\x1b[48;2;116;84;22m';

export const SGR_BG_PILL_DANGER = '\x1b[48;2;124;42;48m';

export const SGR_BG_PILL_VIOLET = '\x1b[48;2;92;52;134m';

export const SGR_BG_PILL_ROSE = '\x1b[48;2;132;44;76m';

export const SGR_FG_PILL_LABEL_TRACK = '\x1b[38;2;176;186;202m';

export const SGR_FG_PILL_VAL_TRACK = `${SGR_BOLD}\x1b[38;2;238;242;248m`;

export const SGR_FG_PILL_LABEL_BLUE = '\x1b[38;2;216;230;250m';

export const SGR_FG_PILL_LABEL_GREEN = '\x1b[38;2;210;244;228m';

export const SGR_FG_PILL_LABEL_WARN = '\x1b[38;2;254;240;199m';

export const SGR_FG_PILL_LABEL_DANGER = '\x1b[38;2;254;222;224m';

export const SGR_FG_PILL_VAL_FILLED = `${SGR_BOLD}\x1b[38;2;248;250;252m`;

function parseHexToRgb(hex) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
}

export function stageToCliFgSgr(stage, fallbackSgr = SGR_FG_NORMAL) {
  if (!stage) return fallbackSgr;
  if (stage.customHex) {
    const rgb = parseHexToRgb(stage.customHex);
    if (rgb) return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
  }
  if (stage.tier === 'good') return SGR_FG_GOOD;
  if (stage.tier === 'info') return SGR_FG_INFO;
  if (stage.tier === 'warn') return SGR_FG_WARN;
  if (stage.tier === 'danger') return SGR_FG_DANGER;
  if (stage.tier === 'accent') return SGR_FG_ACCENT;
  if (stage.tier === 'violet') return SGR_FG_MODE_VIOLET;
  if (stage.tier === 'rose') return SGR_FG_ROSE;
  if (stage.tier === 'muted') return SGR_FG_MUTED;
  return fallbackSgr;
}

export function stageToCliPillStyle(stage, defaultBg = SGR_BG_PILL_BLUE, defaultLabelFg = SGR_FG_PILL_LABEL_BLUE) {
  if (stage?.customHex) {
    const rgb = parseHexToRgb(stage.customHex);
    if (rgb) {
      const dr = Math.max(18, Math.round(rgb[0] * 0.48));
      const dg = Math.max(18, Math.round(rgb[1] * 0.48));
      const db = Math.max(18, Math.round(rgb[2] * 0.48));
      return {
        fillBg: `\x1b[48;2;${dr};${dg};${db}m`,
        fillLabelFg: SGR_FG_PILL_VAL_FILLED,
      };
    }
  }
  if (stage?.tier === 'danger') return { fillBg: SGR_BG_PILL_DANGER, fillLabelFg: SGR_FG_PILL_LABEL_DANGER };
  if (stage?.tier === 'warn') return { fillBg: SGR_BG_PILL_WARN, fillLabelFg: SGR_FG_PILL_LABEL_WARN };
  if (stage?.tier === 'good') return { fillBg: SGR_BG_PILL_GREEN, fillLabelFg: SGR_FG_PILL_LABEL_GREEN };
  if (stage?.tier === 'info' || stage?.tier === 'accent') return { fillBg: SGR_BG_PILL_BLUE, fillLabelFg: SGR_FG_PILL_LABEL_BLUE };
  if (stage?.tier === 'violet') return { fillBg: SGR_BG_PILL_VIOLET, fillLabelFg: SGR_FG_PILL_VAL_FILLED };
  if (stage?.tier === 'rose') return { fillBg: SGR_BG_PILL_ROSE, fillLabelFg: SGR_FG_PILL_VAL_FILLED };
  return { fillBg: defaultBg, fillLabelFg: defaultLabelFg };
}

export function cliStatusSpeedSgr(tokPerSec, settings = null) {
  return stageToCliFgSgr(evaluateMetricStage('speed', tokPerSec, settings), SGR_FG_MUTED);
}

export function cliStatusCacheSgr(cacheHitPct, promptTokens = null, settings = null) {
  return stageToCliFgSgr(evaluateMetricStage('cache', cacheHitPct, settings, { promptTokens }), SGR_FG_MUTED);
}

export function cliStatusCostSgr(costUsd, settings = null) {
  return stageToCliFgSgr(evaluateMetricStage('cost', costUsd, settings), SGR_FG_NORMAL);
}

export function cliStatusTtftSgr(ttftSec, settings = null) {
  return stageToCliFgSgr(evaluateMetricStage('ttft', ttftSec, settings), SGR_FG_NORMAL);
}

/**
 * 计算终端可见列宽（剥离 CSI SGR 转义序列，CJK 全角字符按 2 列、`●`/`◎`/`·` 与 ASCII 按 1 列计算）。
 *
 * @param {string} rawStr
 * @returns {number}
 */
export function cliDisplayWidth(rawStr) {
  const plain = String(rawStr || '').replace(/\x1b\[[0-9;]*m/g, '');
  let cols = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) || 0;
    if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0) || (cp >= 0x0300 && cp <= 0x036f)) {
      continue;
    }
    const isWide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0x303e) ||
      (cp >= 0x3040 && cp <= 0x33bf) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff01 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f000 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd);
    cols += isWide ? 2 : 1;
  }
  return cols;
}

/**
 * 拆分 CLI 模型显示名与推理档位（例如将 `"Gemini 4 Hydrogen (Medium)"` 拆为 `"Gemini 4 Hydrogen"` + `"medium"`，
 * 与 `agy` 原生 `stripEffortSuffix` 显示效果一致）。
 *
 * @param {unknown} rawModelName
 * @param {unknown} [rawEffort]
 * @returns {{ modelName: string, effort: string }}
 */
export function parseCliModelAndEffort(rawModelName, rawEffort = '') {
  const cleanModel = String(rawModelName || '').trim();
  let modelName = cleanModel;
  let inferredEffort = '';
  const suffixMatch = cleanModel.match(/^(.*?)\s*\((minimal|low|medium|high|max|xhigh)\)\s*$/i);
  if (suffixMatch) {
    modelName = suffixMatch[1].trim();
    inferredEffort = suffixMatch[2].toLowerCase();
  }
  const explicitEffort = String(rawEffort || '')
    .trim()
    .replace(/^EFFORT_/i, '')
    .toLowerCase();
  return {
    modelName,
    effort: explicitEffort || inferredEffort,
  };
}

function normalizeCliCycleMode(rawMode) {
  const trimmed = String(rawMode || '')
    .trim()
    .replace(/^(?:AGENT_MODE_|PERMISSION_MODE_)/i, '')
    .toLowerCase();
  if (!trimmed || trimmed === 'none' || trimmed === 'default' || trimmed === 'unspecified') {
    return '';
  }
  return trimmed.replace(/_/g, '-');
}

function cliModeSgr(normMode) {
  if (normMode === 'auto') return SGR_FG_MODE_AUTO;
  if (normMode === 'plan') return SGR_FG_ACCENT;
  if (normMode === 'accept-edits' || normMode === 'edit') return SGR_FG_GOOD;
  if (normMode === 'best-of-n' || normMode === 'battle') return SGR_FG_MODE_VIOLET;
  return SGR_FG_CHROME;
}

export function cliBuildLeftSegment({ vimMode = '', short = false, useColor = true } = {}) {
  const cleanVim = String(vimMode || '').trim().toUpperCase();
  const baseText = short
    ? '?'
    : cleanVim
      ? `${cleanVim} · ? for shortcuts`
      : '? for shortcuts';
  if (!useColor) return baseText;
  return `${SGR_FG_CHROME}${baseText}${SGR_RESET}`;
}

export function cliBuildRightSegment({
  cycleMode = '',
  modelDisplayName = '',
  modelEffort = '',
  includeEffort = true,
  useColor = true,
} = {}) {
  const normMode = normalizeCliCycleMode(cycleMode);
  const { modelName, effort } = parseCliModelAndEffort(modelDisplayName, modelEffort);
  const plainParts = [];
  const styledParts = [];

  if (normMode) {
    plainParts.push(normMode);
    styledParts.push(useColor ? `${cliModeSgr(normMode)}${normMode}${SGR_RESET}` : normMode);
  }
  if (modelName) {
    plainParts.push(modelName);
    styledParts.push(useColor ? `${SGR_FG_CHROME}${modelName}${SGR_RESET}` : modelName);
  }
  if (includeEffort && effort) {
    plainParts.push(effort);
    styledParts.push(useColor ? `${SGR_FG_CHROME}${effort}${SGR_RESET}` : effort);
  }
  if (plainParts.length === 0) return '';
  if (!useColor) return plainParts.join(' · ');
  const dotSep = `${SGR_FG_CHROME} · ${SGR_RESET}`;
  return styledParts.join(dotSep);
}

export function cliComposeBalancedThreeColumn(leftStr, centerStr, rightStr, maxWidth) {
  const lw = cliDisplayWidth(leftStr);
  const cw = cliDisplayWidth(centerStr);
  const rw = cliDisplayWidth(rightStr);
  if (leftStr && rightStr) {
    const free = maxWidth - lw - cw - rw;
    if (free < 4) return '';
    const leftGap = Math.floor(free / 2);
    const rightGap = free - leftGap;
    return `${leftStr}${' '.repeat(leftGap)}${centerStr}${' '.repeat(rightGap)}${rightStr}`;
  }
  if (leftStr && !rightStr) {
    if (lw + cw + 2 > maxWidth) return '';
    const idealCenterStart = Math.max(lw + 2, Math.floor((maxWidth - cw) / 2));
    const leftGap = Math.min(maxWidth - lw - cw, idealCenterStart - lw);
    return `${leftStr}${' '.repeat(leftGap)}${centerStr}`;
  }
  if (!leftStr && rightStr) {
    const free = maxWidth - cw - rw;
    if (free < 2) return '';
    return `${centerStr}${' '.repeat(free)}${rightStr}`;
  }
  return cw <= maxWidth ? centerStr : '';
}

export const CLI_STATUS_COPY = Object.freeze({
  'zh-CN': {
    ctx: '上下文',
    gen: '生成中...',
    idle: '空闲',
    avg: '均 ',
    stream: '流 ',
    sum: '总 ',
    cache: '缓 ',
    quotaAuto: '余',
    quota5h: '5h',
    quotaWk: '周',
    quotaEmpty: '余 --%',
    wk: '周',
    activeSub: (r, s) => `${r} 运行中 · ${s} 子`,
    active: (r) => `${r} 运行中`,
    idleZero: '0 运行中',
    anom: {
      capacity: (n) => (n === 1 ? '503' : `503×${n}`),
      upstream: (n) => (n === 1 ? '500' : `500×${n}`),
      rate_limit: (n) => `限流${n}`,
      timeout: (n) => `超时${n}`,
      disconnect: (n) => `断连${n}`,
      model_output: (n) => `纠偏${n}`,
      safety: (n) => `过滤${n}`,
      auth_or_model: (n) => `受限${n}`,
      mixed: (n) => `异常${n}`,
      error: (n) => `报错${n}`,
    },
  },
  'zh-TW': {
    ctx: '上下文',
    gen: '生成中...',
    idle: '閒置',
    avg: '均 ',
    stream: '串 ',
    sum: '總 ',
    cache: '快取 ',
    quotaAuto: '餘',
    quota5h: '5h',
    quotaWk: '週',
    quotaEmpty: '餘 --%',
    wk: '週',
    activeSub: (r, s) => `${r} 執行中 · ${s} 子`,
    active: (r) => `${r} 執行中`,
    idleZero: '0 執行中',
    anom: {
      capacity: (n) => (n === 1 ? '503' : `503×${n}`),
      upstream: (n) => (n === 1 ? '500' : `500×${n}`),
      rate_limit: (n) => `限流${n}`,
      timeout: (n) => `逾時${n}`,
      disconnect: (n) => `斷線${n}`,
      model_output: (n) => `糾偏${n}`,
      safety: (n) => `過濾${n}`,
      auth_or_model: (n) => `受限${n}`,
      mixed: (n) => `異常${n}`,
      error: (n) => `錯誤${n}`,
    },
  },
  'en-US': {
    ctx: 'Ctx',
    gen: 'Gen...',
    idle: 'Idle',
    avg: 'avg ',
    stream: 'S ',
    sum: 'sum ',
    cache: 'cache ',
    quotaAuto: 'Q',
    quota5h: '5h',
    quotaWk: 'Wk',
    quotaEmpty: 'Quota --',
    wk: 'w',
    activeSub: (r, s) => `${r} active · ${s} sub`,
    active: (r) => `${r} active`,
    idleZero: '0 active',
    anom: {
      capacity: (n) => (n === 1 ? '503' : `503x${n}`),
      upstream: (n) => (n === 1 ? '500' : `500x${n}`),
      rate_limit: (n) => `429x${n}`,
      timeout: (n) => `TO${n}`,
      disconnect: (n) => `Drop${n}`,
      model_output: (n) => `Fix${n}`,
      safety: (n) => `Safe${n}`,
      auth_or_model: (n) => `Err${n}`,
      mixed: (n) => `Warn${n}`,
      error: (n) => `Err${n}`,
    },
  },
  'ja-JP': {
    ctx: 'Ctx',
    gen: '生成中...',
    idle: '待機',
    avg: '平均 ',
    stream: '流 ',
    sum: '計 ',
    cache: 'キャッシュ ',
    quotaAuto: '残',
    quota5h: '5h',
    quotaWk: '週',
    quotaEmpty: '残 --%',
    wk: '週',
    activeSub: (r, s) => `${r} 実行中 · ${s} 子`,
    active: (r) => `${r} 実行中`,
    idleZero: '0 実行中',
    anom: {
      capacity: (n) => (n === 1 ? '503' : `503×${n}`),
      upstream: (n) => (n === 1 ? '500' : `500×${n}`),
      rate_limit: (n) => `429×${n}`,
      timeout: (n) => `TO${n}`,
      disconnect: (n) => `切断${n}`,
      model_output: (n) => `補正${n}`,
      safety: (n) => `制限${n}`,
      auth_or_model: (n) => `拒否${n}`,
      mixed: (n) => `警告${n}`,
      error: (n) => `異常${n}`,
    },
  },
  'ko-KR': {
    ctx: 'Ctx',
    gen: '생성중...',
    idle: '대기',
    avg: '평균 ',
    stream: '스트림 ',
    sum: '합 ',
    cache: '캐시 ',
    quotaAuto: '잔여',
    quota5h: '5h',
    quotaWk: '주',
    quotaEmpty: '잔여 --%',
    wk: '주',
    activeSub: (r, s) => `${r} 실행 · ${s} 서브`,
    active: (r) => `${r} 실행`,
    idleZero: '0 실행',
    anom: {
      capacity: (n) => (n === 1 ? '503' : `503×${n}`),
      upstream: (n) => (n === 1 ? '500' : `500×${n}`),
      rate_limit: (n) => `429×${n}`,
      timeout: (n) => `TO${n}`,
      disconnect: (n) => `끊김${n}`,
      model_output: (n) => `보정${n}`,
      safety: (n) => `필터${n}`,
      auth_or_model: (n) => `제한${n}`,
      mixed: (n) => `경고${n}`,
      error: (n) => `오류${n}`,
    },
  },
  'de-DE': {
    ctx: 'Ctx',
    gen: 'Gen...',
    idle: 'Leerlauf',
    avg: 'Ø ',
    stream: 'Str ',
    sum: 'Σ ',
    cache: 'Cache ',
    quotaAuto: 'Q',
    quota5h: '5h',
    quotaWk: 'W',
    quotaEmpty: 'Kontingent --',
    wk: 'W',
    activeSub: (r, s) => `${r} aktiv · ${s} Sub`,
    active: (r) => `${r} aktiv`,
    idleZero: '0 aktiv',
    anom: {
      capacity: (n) => (n === 1 ? '503' : `503x${n}`),
      upstream: (n) => (n === 1 ? '500' : `500x${n}`),
      rate_limit: (n) => `429x${n}`,
      timeout: (n) => `TO${n}`,
      disconnect: (n) => `Drop${n}`,
      model_output: (n) => `Fix${n}`,
      safety: (n) => `Safe${n}`,
      auth_or_model: (n) => `Err${n}`,
      mixed: (n) => `Warn${n}`,
      error: (n) => `Err${n}`,
    },
  },
  'fr-FR': {
    ctx: 'Ctx',
    gen: 'Gén...',
    idle: 'Inactif',
    avg: 'moy. ',
    stream: 'Flux ',
    sum: 'tot. ',
    cache: 'cache ',
    quotaAuto: 'Q',
    quota5h: '5h',
    quotaWk: 'S',
    quotaEmpty: 'Quota --',
    wk: 'S',
    activeSub: (r, s) => `${r} actif · ${s} sous`,
    active: (r) => `${r} actif`,
    idleZero: '0 actif',
    anom: {
      capacity: (n) => (n === 1 ? '503' : `503x${n}`),
      upstream: (n) => (n === 1 ? '500' : `500x${n}`),
      rate_limit: (n) => `429x${n}`,
      timeout: (n) => `TO${n}`,
      disconnect: (n) => `Drop${n}`,
      model_output: (n) => `Fix${n}`,
      safety: (n) => `Safe${n}`,
      auth_or_model: (n) => `Err${n}`,
      mixed: (n) => `Warn${n}`,
      error: (n) => `Err${n}`,
    },
  },
  'vi-VN': {
    ctx: 'Ctx',
    gen: 'Đang chạy...',
    idle: 'Chờ',
    avg: 'TB ',
    stream: 'Luồng ',
    sum: 'tổng ',
    cache: 'cache ',
    quotaAuto: 'Q',
    quota5h: '5g',
    quotaWk: 'T',
    quotaEmpty: 'Quota --',
    wk: 'T',
    activeSub: (r, s) => `${r} chạy · ${s} sub`,
    active: (r) => `${r} chạy`,
    idleZero: '0 chạy',
    anom: {
      capacity: (n) => (n === 1 ? '503' : `503x${n}`),
      upstream: (n) => (n === 1 ? '500' : `500x${n}`),
      rate_limit: (n) => `429x${n}`,
      timeout: (n) => `TO${n}`,
      disconnect: (n) => `Drop${n}`,
      model_output: (n) => `Fix${n}`,
      safety: (n) => `Safe${n}`,
      auth_or_model: (n) => `Err${n}`,
      mixed: (n) => `Warn${n}`,
      error: (n) => `Err${n}`,
    },
  },
  'ru-RU': {
    ctx: 'Ctx',
    gen: 'Генер...',
    idle: 'Ожид.',
    avg: 'ср. ',
    stream: 'пот. ',
    sum: 'всего ',
    cache: 'кэш ',
    quotaAuto: 'Q',
    quota5h: '5ч',
    quotaWk: 'Н',
    quotaEmpty: 'Квота --',
    wk: 'Н',
    activeSub: (r, s) => `${r} акт. · ${s} суб`,
    active: (r) => `${r} акт.`,
    idleZero: '0 акт.',
    anom: {
      capacity: (n) => (n === 1 ? '503' : `503x${n}`),
      upstream: (n) => (n === 1 ? '500' : `500x${n}`),
      rate_limit: (n) => `429x${n}`,
      timeout: (n) => `TO${n}`,
      disconnect: (n) => `Drop${n}`,
      model_output: (n) => `Fix${n}`,
      safety: (n) => `Safe${n}`,
      auth_or_model: (n) => `Err${n}`,
      mixed: (n) => `Warn${n}`,
      error: (n) => `Err${n}`,
    },
  },
  'it-IT': {
    ctx: 'Ctx',
    gen: 'Gen...',
    idle: 'Inattivo',
    avg: 'med. ',
    stream: 'Flusso ',
    sum: 'tot. ',
    cache: 'cache ',
    quotaAuto: 'Q',
    quota5h: '5h',
    quotaWk: 'S',
    quotaEmpty: 'Quota --',
    wk: 'S',
    activeSub: (r, s) => `${r} att. · ${s} sub`,
    active: (r) => `${r} att.`,
    idleZero: '0 att.',
    anom: {
      capacity: (n) => (n === 1 ? '503' : `503x${n}`),
      upstream: (n) => (n === 1 ? '500' : `500x${n}`),
      rate_limit: (n) => `429x${n}`,
      timeout: (n) => `TO${n}`,
      disconnect: (n) => `Drop${n}`,
      model_output: (n) => `Fix${n}`,
      safety: (n) => `Safe${n}`,
      auth_or_model: (n) => `Err${n}`,
      mixed: (n) => `Warn${n}`,
      error: (n) => `Err${n}`,
    },
  },
});

export function getCliCopy(locale) {
  return CLI_STATUS_COPY[locale] || CLI_STATUS_COPY['en-US'];
}

/**
 * 渲染单行无背景 CLI 底部状态条（传入 `terminalWidth > 0` 时自动合成「左快捷键提示 + 居中指标 + 右模式与模型」三栏单行布局）。
 *
 * @param {{
 *   hasTelemetry?: boolean,
 *   usedPct?: number|null,
 *   isRunning?: boolean,
 *   hasWaiting?: boolean,
 *   runningCount?: number,
 *   runningSubCount?: number,
 *   tps?: number|null,
 *   avgTps?: number|null,
 *   ttft?: number|null,
 *   stepCost?: number|null,
 *   sessionCost?: number|null,
 *   cacheHitPct?: number|null,
 *   latestPromptTokens?: number|null,
 *   sessionTokens?: number|null,
 *   quotas?: object|null,
 * }} slotCtx
 * @param {{
 *   slots?: string[],
 *   showMultiSession?: boolean,
 *   language?: string,
 *   color?: boolean,
 *   terminalWidth?: number,
 *   cycleMode?: string,
 *   modelDisplayName?: string,
 *   modelEffort?: string,
 *   vimMode?: string,
 * }} [options]
 * @returns {string}
 */
export function detectCliHostLocale() {
  const envLang = String(
    process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || ''
  ).trim();
  if (envLang) {
    return resolveLocaleFromLanguageTag(envLang, 'en-US');
  }
  try {
    const navLang = globalThis.navigator?.language;
    if (navLang) {
      return resolveLocaleFromLanguageTag(navLang, 'en-US');
    }
  } catch {
    // 忽略无 navigator 环境
  }
  return 'zh-CN';
}
