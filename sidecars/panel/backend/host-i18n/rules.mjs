/** @fileoverview 宿主语言包规范化、编译与共享 DOM 跳过配置。 */

import { createHash } from 'node:crypto';
import { isPlainObject } from '../core/http-helpers.mjs';
import {
  HOST_I18N_OFF_LOCALE,
  HOST_I18N_SCHEMA_VERSION,
  normalizeHostI18nDepth,
  normalizeHostI18nLocale,
} from '../../shared/host-i18n-protocol.mjs';

const HOST_I18N_SHA256_RE = /^[a-f0-9]{64}$/i;
const HOST_I18N_ALLOWED_REGEX_FLAGS_RE = /^[i]?$/;
const HOST_I18N_UNSAFE_REGEX_RE = /\([^)]*[+*][^)]*\)[+*{]/;

export function hostI18nSha256(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function sanitizeHostI18nExactMap(rawMap) {
  const out = {};
  if (!isPlainObject(rawMap)) return out;
  for (const [k, v] of Object.entries(rawMap)) {
    const key = String(k || '').replace(/\r\n/g, '\n').trim();
    const val = typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim() : '';
    if (!key || !val || key.length > 1000 || val.length > 1500) continue;
    out[key] = val;
  }
  return out;
}

function sanitizeHostI18nPatterns(rawList) {
  const out = [];
  if (!Array.isArray(rawList)) return out;
  for (const item of rawList) {
    if (!isPlainObject(item)) continue;
    const source = typeof item.source === 'string' ? item.source : '';
    const flags = typeof item.flags === 'string' ? item.flags : '';
    const replace = typeof item.replace === 'string' ? item.replace : '';
    const hint = typeof item.hint === 'string' ? item.hint.trim() : '';
    if (!source || source.length > 360 || !source.startsWith('^') || !source.endsWith('$')) {
      continue;
    }
    if (!HOST_I18N_ALLOWED_REGEX_FLAGS_RE.test(flags) || HOST_I18N_UNSAFE_REGEX_RE.test(source)) {
      continue;
    }
    if (!replace || replace.length > 800) continue;
    try {
      // 校验正则可合法编译
      // eslint-disable-next-line no-new
      new RegExp(source, flags);
    } catch {
      continue;
    }
    out.push(hint ? { source, flags, replace, hint } : { source, flags, replace });
  }
  return out;
}

/**
 * 校验并规范化远端或本地的 `manifest.json` 载荷。
 *
 * @param {unknown} raw
 * @returns {{ schemaVersion: number, packs: Array<object> }}
 */
export function sanitizeHostI18nManifest(raw) {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid host-i18n manifest payload');
  }
  const schemaVersion = Number(raw.schemaVersion || 0);
  if (schemaVersion !== HOST_I18N_SCHEMA_VERSION) {
    throw new Error(`Unsupported host-i18n manifest schemaVersion: ${schemaVersion}`);
  }
  const rawPacks = Array.isArray(raw.packs) ? raw.packs : [];
  const packs = [];
  const seen = new Set();
  for (const item of rawPacks) {
    if (!isPlainObject(item)) continue;
    const locale = normalizeHostI18nLocale(item.locale);
    if (locale === HOST_I18N_OFF_LOCALE || seen.has(locale)) continue;
    const sha256 = String(item.sha256 || '').trim().toLowerCase();
    const version = String(item.version || '').trim();
    const file = String(item.file || `packs/${locale}.json`)
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');
    if (!HOST_I18N_SHA256_RE.test(sha256) || !version || file.includes('..') || !file.endsWith('.json')) {
      continue;
    }
    seen.add(locale);
    packs.push({
      locale,
      name: String(item.name || locale).trim(),
      nativeName: String(item.nativeName || item.name || locale).trim(),
      version,
      file,
      sha256,
      bytes: Math.max(0, Number(item.bytes || 0) || 0),
      depths: Array.isArray(item.depths)
        ? item.depths.map((d) => normalizeHostI18nDepth(d)).filter((v, i, a) => a.indexOf(v) === i)
        : ['light', 'deep'],
      stats: isPlainObject(item.stats)
        ? {
            baseExact: Number(item.stats.baseExact || 0) || 0,
            lightExact: Number(item.stats.lightExact || 0) || 0,
            deepExact: Number(item.stats.deepExact || 0) || 0,
            basePatterns: Number(item.stats.basePatterns || 0) || 0,
            lightPatterns: Number(item.stats.lightPatterns || 0) || 0,
            deepPatterns: Number(item.stats.deepPatterns || 0) || 0,
          }
        : null,
    });
  }
  return { schemaVersion, packs };
}

/**
 * 校验并规范化单个语言包 JSON 内容。
 *
 * @param {unknown} raw
 * @param {string} expectedLocale
 */
export function sanitizeHostI18nPack(raw, expectedLocale = '') {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid host-i18n pack payload');
  }
  const schemaVersion = Number(raw.schemaVersion || 0);
  if (schemaVersion !== HOST_I18N_SCHEMA_VERSION) {
    throw new Error(`Unsupported host-i18n pack schemaVersion: ${schemaVersion}`);
  }
  const locale = normalizeHostI18nLocale(raw.locale);
  if (locale === HOST_I18N_OFF_LOCALE) {
    throw new Error('Invalid locale in host-i18n pack');
  }
  if (expectedLocale && locale !== normalizeHostI18nLocale(expectedLocale)) {
    throw new Error(`Pack locale mismatch: expected ${expectedLocale}, got ${locale}`);
  }
  const version = String(raw.version || '').trim();
  if (!version) {
    throw new Error('Missing version in host-i18n pack');
  }
  const baseExact = sanitizeHostI18nExactMap(raw.base?.exact);
  const basePatterns = sanitizeHostI18nPatterns(raw.base?.patterns);
  const lightExact = sanitizeHostI18nExactMap(raw.modes?.light?.exact);
  const lightPatterns = sanitizeHostI18nPatterns(raw.modes?.light?.patterns);
  const deepExact = sanitizeHostI18nExactMap(raw.modes?.deep?.exact);
  const deepPatterns = sanitizeHostI18nPatterns(raw.modes?.deep?.patterns);

  return {
    schemaVersion,
    locale,
    name: String(raw.name || locale).trim(),
    nativeName: String(raw.nativeName || raw.name || locale).trim(),
    version,
    base: { exact: baseExact, patterns: basePatterns },
    modes: {
      light: { exact: lightExact, patterns: lightPatterns },
      deep: { exact: deepExact, patterns: deepPatterns },
    },
  };
}

function hostI18nPatternSpecificityScore(source) {
  const s = String(source || '');
  let literalChars = 0;
  let parenDepth = 0;
  let inCharClass = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length) {
      const next = s[i + 1];
      if (parenDepth === 0 && !inCharClass && !/[dDwWsSbB]/.test(next)) {
        literalChars += 1;
      }
      i += 1;
      continue;
    }
    if (ch === '[' && !inCharClass) {
      inCharClass = true;
      continue;
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false;
      continue;
    }
    if (inCharClass) continue;
    if (ch === '(') {
      parenDepth += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      continue;
    }
    if (parenDepth === 0 && !'^$.*+?{}|'.includes(ch)) {
      literalChars += 1;
    }
  }
  const looseWildcards = (s.match(/\(\.\+\?\)|\(\.\*\?\)/g) || []).length;
  const typedCaptures = (s.match(/\\d\+/g) || []).length;
  return literalChars * 4 + typedCaptures * 3 - looseWildcards * 6;
}

/**
 * 根据语言包与深/浅档位合成运行期单层查找载荷。
 *
 * @param {object} pack
 * @param {'light'|'deep'} depth
 * @param {string} sha256
 */
export function compileHostI18nRuntimePayload(pack, depth, sha256 = '') {
  const safeDepth = normalizeHostI18nDepth(depth);
  const modeBucket = safeDepth === 'deep' ? pack?.modes?.deep : pack?.modes?.light;
  const exact = {
    ...(pack?.base?.exact || {}),
    ...(modeBucket?.exact || {}),
  };
  const taggedPatterns = [
    ...(Array.isArray(pack?.base?.patterns)
      ? pack.base.patterns.map((rule) => ({ rule, tierRank: 0 }))
      : []),
    ...(Array.isArray(modeBucket?.patterns)
      ? modeBucket.patterns.map((rule) => ({ rule, tierRank: 1 }))
      : []),
  ];
  taggedPatterns.sort((a, b) => {
    const scoreDiff =
      hostI18nPatternSpecificityScore(b.rule?.source) -
      hostI18nPatternSpecificityScore(a.rule?.source);
    if (scoreDiff !== 0) return scoreDiff;
    if (b.tierRank !== a.tierRank) return b.tierRank - a.tierRank;
    return String(b.rule?.source || '').length - String(a.rule?.source || '').length;
  });
  const patterns = taggedPatterns.map((entry) => entry.rule);
  const hashTag = String(sha256 || hostI18nSha256(JSON.stringify(exact))).slice(0, 12);
  return {
    locale: pack.locale,
    depth: safeDepth,
    version: pack.version,
    revision: `${pack.locale}:${safeDepth}:${pack.version}:${hashTag}`,
    exact,
    patterns,
  };
}

/**
 * 宿主页面跳过配置（翻译引擎与未翻译采集器共用单一数据源，通过参数注入到 CDP 隔离执行环境）。
 */
export const HOST_I18N_SKIP_CONFIG = Object.freeze({
  tags: Object.freeze([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'CODE',
    'PRE',
    'TEXTAREA',
    'SVG',
    'MATH',
    'KBD',
    'SAMP',
    'VAR',
    'CANVAS',
    'VIDEO',
    'AUDIO',
    'IFRAME',
  ]),
  attrs: Object.freeze([
    'data-ag-i18n-ignore',
    'data-markdown-root',
    'data-markdown-block-index',
    'data-md-table',
    'data-quotable-inline',
    'data-uri',
    'data-line-tokens',
    'data-line-number',
    'data-diff-type',
    'data-current-original-line',
    'data-current-modified-line',
  ]),
  testIds: Object.freeze([
    'user-message-content',
    'user-message-bubble',
    'agent-message-bubble',
    'user-message-document-chip',
    'attached-context-pill',
    'entity-pill',
    'resource-link',
    'file-title-name',
    'webview-download-filename',
    'breadcrumb-segment',
    'planner-response-text',
    'progress-update-response-text',
    'planner-response-debug-error',
    'ask-question-header-text',
    'ask-question-option-text',
    'side-question-followup-user',
    'browser-subagent-thinking',
    'live-agent-turn',
    'live-user-turn',
    'voice-agent-message',
    'voice-user-message',
    'voice-transcript-summary',
    'coordinator-card-latest-line',
    'comment-card-text',
    'step-plan-item',
    'vcs-commit-message',
    'setup-script-output',
    'pill-comment-anchor-text',
    'markdown-code-block-preview',
    'markdown-frontmatter',
    'automation-instructions-markdown',
    'lsp-hover-body',
    'code-gutter',
    'code-gutter-diff',
    'diff-gutter-strip',
    'artifact-pdf-view',
    'pdf-text-layer',
    'transcript-line-text',
    'terminal-surface',
    'terminal-tab-surface',
    'swarm-title',
    'swarm-overview-frame',
    'swarm-raw',
    'swarm-control-message',
    'swarm-running-activity',
    'swarm-member-activity',
    'swarm-member-owner',
    'swarm-member-workspace',
  ]),
  classes: Object.freeze([
    'monaco-editor',
    'xterm',
    'cm-editor',
    'cm-content',
    'cm-line',
    'ProseMirror',
    'markdown-body',
    'prose',
    'md-divider-spacing',
    'agy-sidebar-row',
    'katex',
    'katex-display',
    'katex-html',
    'katex-mathml',
    'md-math-display',
    'code-block',
    'code-line',
    'line-content',
    'diff-line',
    'view-lines',
    'shiki',
    'prism-code',
    'hljs',
    'token-line',
    'swarm-title',
    'ov-frame',
    'raw',
    'raw-pre',
    'raw-meta',
    'msg-body',
    'post-body',
    'post-md',
    'msg-author',
    'msg-to',
    'chip-name',
    'sys-text',
    'o2-mauth',
    'o2-wchip',
    'o2-runsum',
    'o2-runt',
    'o2-runnote',
    'o2-donem',
    'o2-rcap',
    'o2-thg',
    'o2-sttxt',
    'o2-mnow',
    'o2-mrole',
    'o2-tvcap',
    'hv-nm',
    'hv-rl',
  ]),
  collectorExtraClasses: Object.freeze([
    'material-symbols-outlined',
    'material-symbols-rounded',
    'material-symbols-sharp',
    'google-symbols',
    'codicon',
  ]),
});
