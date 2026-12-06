#!/usr/bin/env node
/**
 * @fileoverview Antigravity Usage Monitor 独立终端历史会话与用量查询命令行 (`cli-usage.mjs`)。
 *
 * 直接只读复用本插件永久 SQLite 账本（`trajectory_store.sqlite`）、跨端本地会话 `.db` 与
 * `cli-status-snapshot.json`，提供零守护依赖、零配额消耗的终端查询体验：
 *   node sidecars/panel/cli-usage.mjs [overview|history|models|steps|quota] [flags]
 */

import { detectCliAsciiGlyphs } from './backend/cli/terminal.mjs';
import {
  ensureCliUsageHookConfigured,
  getCliUsageHookRuntimeStatus,
} from './backend/cli/usage-hook-config.mjs';
import { renderCliUsageReport } from './backend/cli/usage-render.mjs';
import { generateCliUsageReport } from './backend/cli/usage-report.mjs';
import { SETTINGS_FILE } from './backend/core/environment.mjs';
import { isDirectEntryScript } from './backend/core/paths.mjs';
import { normalizeFullSettings } from './backend/settings/schema.mjs';
import { loadSettings } from './backend/settings/store.mjs';
import { saveJson } from './backend/storage/cache/json-files.mjs';
import {
  CLI_USAGE_RANGES,
  CLI_USAGE_SOURCES,
  CLI_USAGE_VIEWS,
} from './shared/cli-usage-triggers.mjs';

const VIEW_ALIASES = Object.freeze({
  overview: 'overview',
  summary: 'overview',
  history: 'history',
  hist: 'history',
  models: 'models',
  model: 'models',
  steps: 'steps',
  step: 'steps',
  session: 'steps',
  quota: 'quota',
  quotas: 'quota',
});

/**
 * 解析 `cli-usage.mjs` 命令行参数。
 *
 * @param {string[]} [argv=[]]
 */
export function parseCliUsageArgs(argv = []) {
  const out = {
    view: '',
    range: '',
    source: 'all',
    session: '',
    search: '',
    limit: null,
    includeDeleted: false,
    watch: false,
    watchSec: 2,
    json: false,
    language: '',
    currency: '',
    width: 0,
    noColor: false,
    ascii: false,
    unicode: false,
    installHook: false,
    uninstallHook: false,
    hookStatus: false,
    help: false,
    error: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i] || '').trim();
    if (!raw || raw === '--') continue;

    if (!raw.startsWith('-')) {
      const mappedView = VIEW_ALIASES[raw.toLowerCase()];
      if (mappedView && !out.view) {
        out.view = mappedView;
        continue;
      }
      out.error = `Unknown argument: ${raw}`;
      return out;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const readVal = (allowDashValue = false) => {
      if (eqIdx > 0) return raw.slice(eqIdx + 1).trim();
      if (i + 1 < argv.length && (allowDashValue || !String(argv[i + 1]).startsWith('-'))) {
        i += 1;
        return String(argv[i] || '').trim();
      }
      return '';
    };

    if (flag === '--help' || flag === '-h') out.help = true;
    else if (flag === '--json') out.json = true;
    else if (flag === '--no-color') out.noColor = true;
    else if (flag === '--ascii') out.ascii = true;
    else if (flag === '--unicode') out.unicode = true;
    else if (flag === '--include-deleted') out.includeDeleted = true;
    else if (flag === '--install-hook') out.installHook = true;
    else if (flag === '--uninstall-hook') out.uninstallHook = true;
    else if (flag === '--hook-status') out.hookStatus = true;
    else if (flag === '--watch' || flag === '-w') {
      out.watch = true;
      const maybeSec =
        eqIdx > 0
          ? raw.slice(eqIdx + 1).trim()
          : i + 1 < argv.length && /^\d+(?:\.\d+)?$/.test(String(argv[i + 1]).trim())
            ? String(argv[++i]).trim()
            : '';
      if (maybeSec) {
        const sec = Number(maybeSec);
        if (!Number.isFinite(sec) || sec < 1 || sec > 300) {
          out.error = `Invalid --watch interval (expected 1..300 seconds): ${maybeSec}`;
          return out;
        }
        out.watchSec = sec;
      }
    } else if (flag === '--range' || flag === '-r') {
      const val = readVal().toLowerCase();
      if (!CLI_USAGE_RANGES.includes(val)) {
        out.error = `Invalid --range "${val}" (allowed: ${CLI_USAGE_RANGES.join(', ')})`;
        return out;
      }
      out.range = val;
    } else if (flag === '--source') {
      const val = readVal().toLowerCase();
      const mapped = val === 'standalone' || val === 'desktop' ? 'app' : val;
      if (!CLI_USAGE_SOURCES.includes(mapped)) {
        out.error = `Invalid --source "${val}" (allowed: ${CLI_USAGE_SOURCES.join(', ')})`;
        return out;
      }
      out.source = mapped;
    } else if (flag === '--session' || flag === '-s') {
      const val = readVal();
      if (!val) {
        out.error = 'Missing value for --session';
        return out;
      }
      out.session = val;
    } else if (flag === '--search' || flag === '-q') {
      const val = readVal(true);
      if (!val) {
        out.error = 'Missing value for --search';
        return out;
      }
      out.search = val;
    } else if (flag === '--limit' || flag === '-n') {
      const val = readVal();
      const num = Number(val);
      if (!Number.isInteger(num) || num < 1 || num > 100) {
        out.error = `Invalid --limit "${val}" (expected integer 1..100)`;
        return out;
      }
      out.limit = num;
    } else if (flag === '--lang' || flag === '--language') {
      const val = readVal();
      if (!val) {
        out.error = `Missing value for ${flag}`;
        return out;
      }
      out.language = val;
    } else if (flag === '--currency') {
      const val = readVal();
      if (!val) {
        out.error = 'Missing value for --currency';
        return out;
      }
      out.currency = val;
    } else if (flag === '--width') {
      const val = readVal();
      const num = Number(val);
      if (!Number.isInteger(num) || num < 40 || num > 240) {
        out.error = `Invalid --width "${val}" (expected integer 40..240)`;
        return out;
      }
      out.width = num;
    } else {
      out.error = `Unknown option: ${flag}`;
      return out;
    }
  }

  if (!out.view) {
    if (out.session) out.view = 'steps';
    else if (out.search) out.view = 'history';
    else out.view = 'overview';
  }
  if (!out.range) {
    out.range = out.view === 'history' ? 'all' : '7d';
  }
  return out;
}

export function formatCliUsageHelp() {
  return [
    'Antigravity Usage Monitor - CLI Usage & History Viewer',
    'Reads the plugin SQLite ledger, local CLI/App/IDE SQLite DBs, and cached quota snapshot (read-only).',
    '',
    'Usage:',
    '  node sidecars/panel/cli-usage.mjs [view] [options]',
    '',
    `Views: ${CLI_USAGE_VIEWS.join(' | ')} (default: overview)`,
    '  overview                  Current/latest session, Today/7d/30d/All totals, 14d sparkline, models & quotas',
    '  history                   Recent historical sessions across CLI / App / IDE',
    '  models                    Per-model calls, tokens, cache hit, TPS, TTFT, cost & true share %',
    '  steps | session           Detailed metrics and recent model steps for one conversation',
    '  quota                     Cached multi-pool 5h & weekly quota status',
    '',
    'Options:',
    `  --range, -r <window>      ${CLI_USAGE_RANGES.join('|')} (default: 7d, history: all)`,
    `  --source <client>         ${CLI_USAGE_SOURCES.join('|')} (default: all)`,
    '  --session, -s <id|prefix> Inspect a specific conversation by UUID or short prefix',
    '  --search, -q <text>       Filter history by title, workspace, model, or ID',
    '  --limit, -n <1..100>      Max rows for history / steps (default: 12)',
    '  --include-deleted         Include archived/deleted ledger sessions in history view',
    '  --watch, -w [seconds]     Auto-refresh every N seconds (default: 2, Ctrl+C to stop)',
    '  --json                    Print structured JSON output',
    '  --lang <locale>           Override language (zh-CN|zh-TW|en-US|ja-JP|ko-KR|de-DE|fr-FR|vi-VN|ru-RU|auto)',
    '  --currency <code>         Override secondary currency (auto|USD|CNY|TWD|JPY|KRW|EUR|...)',
    '  --width <40..240>         Override layout width in columns',
    '  --no-color                Disable ANSI colors (also honors NO_COLOR and TERM=dumb)',
    '  --ascii | --unicode       Force ASCII-only or Unicode symbols (default: auto)',
    '',
    'Optional in-CLI #usage hook (~/.gemini/config/hooks.json):',
    '  --install-hook            Register PreInvocation hook for #usage / #history / #models / #steps / #quota',
    '  --uninstall-hook          Remove managed PreInvocation hook cleanly',
    '  --hook-status             Print current managed hook status as JSON',
  ].join('\n');
}

function buildPublicJsonOutput(report) {
  return {
    timestamp: new Date(report.nowMs).toISOString(),
    view: report.view,
    range: report.range,
    source: report.source,
    hasData: report.hasData,
    isCurrentSession: report.isCurrentSession,
    session: report.session,
    windows: report.windows,
    daily14: report.daily14,
    models: report.models,
    sources: report.sources,
    workspaces: report.workspaces,
    history: report.history,
    historyTotalCount: report.historyTotalCount,
    quotas: report.quotas,
    diagnostics: report.diagnostics,
  };
}

function syncHookPreferenceSetting(enabled) {
  try {
    const current = loadSettings();
    if (Boolean(current.enableCliUsageHook) === Boolean(enabled)) return;
    const updated = normalizeFullSettings({
      ...current,
      enableCliUsageHook: Boolean(enabled),
    });
    saveJson(SETTINGS_FILE, updated);
  } catch {
    // 忽略无写权限环境下的设置同步失败
  }
}

export async function runCliUsageMain(argv = process.argv.slice(2)) {
  const args = parseCliUsageArgs(argv);
  if (args.error) {
    process.stderr.write(`${args.error}\n\n${formatCliUsageHelp()}\n`);
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    process.stdout.write(`${formatCliUsageHelp()}\n`);
    return;
  }
  if (args.hookStatus) {
    process.stdout.write(`${JSON.stringify(getCliUsageHookRuntimeStatus())}\n`);
    return;
  }
  if (args.installHook) {
    const res = ensureCliUsageHookConfigured({
      enabled: true,
      allowWithoutCliDir: true,
    });
    if (res?.updated || res?.alreadyConfigured) {
      syncHookPreferenceSetting(true);
    } else if (
      res?.reason === 'invalid_json' ||
      res?.reason === 'non_object_json' ||
      res?.reason === 'io_error'
    ) {
      process.exitCode = 1;
    }
    process.stdout.write(`${JSON.stringify(res)}\n`);
    return;
  }
  if (args.uninstallHook) {
    const res = ensureCliUsageHookConfigured({ enabled: false });
    if (res?.updated || res?.alreadyRemoved) {
      syncHookPreferenceSetting(false);
    } else if (
      res?.reason === 'invalid_json' ||
      res?.reason === 'non_object_json' ||
      res?.reason === 'io_error'
    ) {
      process.exitCode = 1;
    }
    process.stdout.write(`${JSON.stringify(res)}\n`);
    return;
  }

  const isStdoutTty = process.stdout.isTTY === true;
  const colorEnabled =
    !args.noColor &&
    isStdoutTty &&
    process.env.TERM !== 'dumb' &&
    (!Object.prototype.hasOwnProperty.call(process.env, 'NO_COLOR') ||
      String(process.env.NO_COLOR || '') === '');
  const useAscii = args.ascii || (!args.unicode && detectCliAsciiGlyphs());
  const effectiveWidth =
    args.width ||
    (Number.isInteger(process.stdout.columns) && process.stdout.columns > 0
      ? process.stdout.columns
      : 80);

  const renderOnce = () => {
    const report = generateCliUsageReport({
      view: args.view,
      range: args.range,
      source: args.source,
      conversationId: args.session,
      sessionLabelMode: args.session ? 'selected' : 'recent',
      search: args.search,
      limit: args.limit,
      includeDeleted: args.includeDeleted,
    });
    if (args.json) {
      return `${JSON.stringify(buildPublicJsonOutput(report))}\n`;
    }
    return `${renderCliUsageReport(report, {
      language: args.language,
      currency: args.currency,
      color: colorEnabled,
      ascii: useAscii,
      width: effectiveWidth,
      forHook: false,
    })}\n`;
  };

  if (!args.watch) {
    process.stdout.write(renderOnce());
    return;
  }

  // 非重叠串行定时刷新循环，避免慢磁盘环境下 setInterval 回调堆积
  let stopped = false;
  let timer = null;

  await new Promise((resolveDone) => {
    const onSignal = () => {
      if (stopped) return;
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      resolveDone();
    };
    const step = () => {
      if (stopped) {
        resolveDone();
        return;
      }
      const frame = renderOnce();
      if (!args.json && isStdoutTty) {
        process.stdout.write(`\x1b[H\x1b[2J${frame}`);
      } else {
        process.stdout.write(frame);
      }
      if (stopped) {
        resolveDone();
        return;
      }
      timer = setTimeout(step, Math.round(args.watchSec * 1000));
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    step();
  });
}

const isDirectEntry =
  isDirectEntryScript(import.meta.url) || import.meta.url.endsWith('#autorun');

if (isDirectEntry) {
  runCliUsageMain().catch((err) => {
    process.stderr.write(`Usage Monitor CLI error: ${err?.message || String(err)}\n`);
    process.exitCode = 1;
  });
}
