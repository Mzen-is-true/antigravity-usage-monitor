/**
 * @fileoverview 跨 CLI Hook 与终端报表引擎共享的触发词解析与来源识别纯规则 (`cli-usage-triggers.mjs`)。
 *
 * L0 纯模块：零 `node:*` / DOM 依赖，确保 `cli-usage-hook.mjs` 在非命中路径上毫秒级放行，
 * 无需加载 SQLite、轨迹解码或定价模块。
 */

export const CLI_USAGE_HOOK_TRIGGERS = Object.freeze([
  '#usage',
  '#u',
  '#用量',
  '#history',
  '#h',
  '#历史',
  '#models',
  '#模型',
  '#steps',
  '#明细',
  '#quota',
  '#额度',
]);

export const CLI_USAGE_VIEWS = Object.freeze(['overview', 'history', 'models', 'steps', 'quota']);
export const CLI_USAGE_RANGES = Object.freeze(['today', '24h', '5h', '7d', '14d', '30d', 'all']);
export const CLI_USAGE_SOURCES = Object.freeze(['all', 'cli', 'app', 'ide', 'ssh']);

const CLI_USAGE_ROOT_TRIGGER_MAP = Object.freeze({
  '#usage': { view: 'overview', defaultRange: '7d', explicitView: false },
  '#u': { view: 'overview', defaultRange: '7d', explicitView: false },
  '#用量': { view: 'overview', defaultRange: '7d', explicitView: false },
  '#history': { view: 'history', defaultRange: 'all', explicitView: true },
  '#h': { view: 'history', defaultRange: 'all', explicitView: true },
  '#历史': { view: 'history', defaultRange: 'all', explicitView: true },
  '#歷史': { view: 'history', defaultRange: 'all', explicitView: true },
  '#models': { view: 'models', defaultRange: '7d', explicitView: true },
  '#模型': { view: 'models', defaultRange: '7d', explicitView: true },
  '#steps': { view: 'steps', defaultRange: '7d', explicitView: true },
  '#session': { view: 'steps', defaultRange: '7d', explicitView: true },
  '#明细': { view: 'steps', defaultRange: '7d', explicitView: true },
  '#明細': { view: 'steps', defaultRange: '7d', explicitView: true },
  '#quota': { view: 'quota', defaultRange: '7d', explicitView: true },
  '#额度': { view: 'quota', defaultRange: '7d', explicitView: true },
  '#額度': { view: 'quota', defaultRange: '7d', explicitView: true },
});

const CLI_USAGE_SUB_VIEW_MAP = Object.freeze({
  overview: 'overview',
  summary: 'overview',
  history: 'history',
  hist: 'history',
  h: 'history',
  历史: 'history',
  歷史: 'history',
  models: 'models',
  model: 'models',
  m: 'models',
  模型: 'models',
  steps: 'steps',
  step: 'steps',
  session: 'steps',
  s: 'steps',
  明细: 'steps',
  明細: 'steps',
  quota: 'quota',
  quotas: 'quota',
  q: 'quota',
  额度: 'quota',
  額度: 'quota',
});

const CLI_USAGE_RANGE_ALIAS_MAP = Object.freeze({
  today: 'today',
  day: 'today',
  今日: 'today',
  今天: 'today',
  '24h': '24h',
  '1d': '24h',
  '5h': '5h',
  '7d': '7d',
  week: '7d',
  '14d': '14d',
  '30d': '30d',
  month: '30d',
  all: 'all',
  全部: 'all',
});

const CLI_USAGE_SOURCE_ALIAS_MAP = Object.freeze({
  cli: 'cli',
  agy: 'cli',
  app: 'app',
  desktop: 'app',
  standalone: 'app',
  ide: 'ide',
  ssh: 'ssh',
});

const CLI_USAGE_LANG_ALIAS_MAP = Object.freeze({
  zh: 'zh-CN',
  'zh-cn': 'zh-CN',
  'zh-tw': 'zh-TW',
  'zh-hk': 'zh-TW',
  en: 'en-US',
  'en-us': 'en-US',
  ja: 'ja-JP',
  'ja-jp': 'ja-JP',
  ko: 'ko-KR',
  'ko-kr': 'ko-KR',
  de: 'de-DE',
  'de-de': 'de-DE',
  fr: 'fr-FR',
  'fr-fr': 'fr-FR',
  vi: 'vi-VN',
  'vi-vn': 'vi-VN',
  ru: 'ru-RU',
  'ru-ru': 'ru-RU',
  it: 'it-IT',
  'it-it': 'it-IT',
});

const CLI_USAGE_MAX_TRIGGER_INPUT_LENGTH = 80;

/**
 * 极速预检原始输入是否可能属于本插件 CLI 查用量触发词（零正则回溯、零重分配）。
 *
 * @param {unknown} rawText
 * @returns {boolean}
 */
export function mayBeCliUsageTrigger(rawText) {
  if (
    typeof rawText !== 'string' ||
    rawText.length === 0 ||
    rawText.length > CLI_USAGE_MAX_TRIGGER_INPUT_LENGTH
  ) {
    return false;
  }
  const trimmed = rawText.trimStart();
  if (!trimmed) return false;
  const ch = trimmed[0];
  return ch === '#' || ch === '＃';
}

/**
 * 严格解析 `agy` 交互终端输入的 `#usage` / `#history` / `#models` / `#steps` / `#quota` 指令。
 * 仅在整条消息完全符合受限指令语法（最多 3 个词且每个附加词均在白名单内）时返回解析结果，
 * 确保 `#usage of fetch()`、`#history command` 等正常提问 100% 透传给模型。
 *
 * @param {unknown} rawText
 * @returns {{
 *   view: 'overview'|'history'|'models'|'steps'|'quota',
 *   range: 'today'|'24h'|'5h'|'7d'|'14d'|'30d'|'all',
 *   rangeExplicit: boolean,
 *   source: 'all'|'cli'|'app'|'ide'|'ssh',
 *   limit: number|null,
 *   language: string,
 * } | null}
 */
export function parseCliUsageHookTrigger(rawText) {
  if (!mayBeCliUsageTrigger(rawText)) return null;
  const normalized = String(rawText).normalize('NFKC').trim();
  if (!normalized.startsWith('#')) return null;

  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 3) return null;

  const head = CLI_USAGE_ROOT_TRIGGER_MAP[tokens[0].toLowerCase()];
  if (!head) return null;

  let view = head.view;
  let hasExplicitView = head.explicitView;
  let range = head.defaultRange;
  let rangeExplicit = false;
  let source = 'all';
  let hasSource = false;
  let limit = null;
  let language = '';

  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i].toLowerCase();

    if (!hasExplicitView && Object.prototype.hasOwnProperty.call(CLI_USAGE_SUB_VIEW_MAP, tok)) {
      view = CLI_USAGE_SUB_VIEW_MAP[tok];
      hasExplicitView = true;
      if (!rangeExplicit && view === 'history') {
        range = 'all';
      }
      continue;
    }

    if (!rangeExplicit && Object.prototype.hasOwnProperty.call(CLI_USAGE_RANGE_ALIAS_MAP, tok)) {
      range = CLI_USAGE_RANGE_ALIAS_MAP[tok];
      rangeExplicit = true;
      continue;
    }

    if (!hasSource && Object.prototype.hasOwnProperty.call(CLI_USAGE_SOURCE_ALIAS_MAP, tok)) {
      source = CLI_USAGE_SOURCE_ALIAS_MAP[tok];
      hasSource = true;
      continue;
    }

    if (limit === null && /^\d{1,2}$/.test(tok)) {
      const n = Number(tok);
      if (Number.isInteger(n) && n >= 1 && n <= 50) {
        limit = n;
        continue;
      }
      return null;
    }

    if (!language && Object.prototype.hasOwnProperty.call(CLI_USAGE_LANG_ALIAS_MAP, tok)) {
      language = CLI_USAGE_LANG_ALIAS_MAP[tok];
      continue;
    }

    // 命中任何未知词（例如 "#usage of fetch()"）立即拒绝，交由模型正常处理
    return null;
  }

  return {
    view,
    range,
    rangeExplicit,
    source,
    limit,
    language,
  };
}

/**
 * 严格判定 `PreInvocation` Hook 输入载荷是否来自 Antigravity CLI (`agy`)。
 *
 * 与简单子串匹配不同：
 * 1. 当 `transcriptPath` 与 `artifactDirectoryPath` 均缺失时默认返回 `false`，避免误拦截 Desktop App / IDE；
 * 2. 仅匹配规范产品目录段（`/.gemini/antigravity-cli/` 或 `/antigravity-cli/(brain|conversations|logs)/`），
 *    防止桌面端打开名为 `antigravity-cli` 的代码仓库时误触发。
 *
 * @param {unknown} payload
 * @returns {boolean}
 */
export function isCliHookPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  const paths = [payload.transcriptPath, payload.artifactDirectoryPath].filter(
    (v) => typeof v === 'string' && v.trim().length > 0
  );
  if (paths.length === 0) {
    return false;
  }
  return paths.some((rawPath) => {
    const norm = rawPath.replace(/\\/g, '/');
    return (
      /(?:^|\/)\.gemini\/antigravity-cli(?:\/|$)/i.test(norm) ||
      /(?:^|\/)antigravity-cli\/(?:brain|conversations|logs)(?:\/|$)/i.test(norm)
    );
  });
}
