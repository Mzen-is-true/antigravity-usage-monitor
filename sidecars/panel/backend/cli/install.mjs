/** @fileoverview CLI 托管命令、flags、安装状态和 settings.json 原子配置。 */

import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { HERE } from '../core/paths.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { lsRuntimeEndpoint } from '../core/environment.mjs';
import { writeTextFileAtomicSync } from '../core/fs-atomic.mjs';

function isCliStatusPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 解析 `~/.gemini/antigravity-cli/settings.json` 路径（支持 `ANTIGRAVITY_GEMINI_DIR` 覆盖）。
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @param {string} [homeDir=homedir()]
 * @returns {string}
 */
export function resolveCliSettingsPath(env = process.env, homeDir = homedir()) {
  const geminiBase = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(homeDir, '.gemini');
  return join(geminiBase, 'antigravity-cli', 'settings.json');
}

/**
 * 优先解析本机已安装插件目录下的指定面板脚本，不存在时回退至当前运行目录 `HERE`。
 *
 * @param {string} scriptName
 * @param {{ env?: Record<string, string|undefined>, homeDir?: string, fallbackHere?: string }} [options]
 * @returns {string}
 */
export function resolvePreferredPluginPanelScriptPath(
  scriptName,
  {
    env = process.env,
    homeDir = homedir(),
    fallbackHere = HERE,
  } = {}
) {
  const cleanName = String(scriptName || '').trim();
  const geminiBase = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(homeDir, '.gemini');
  const installedCandidate = join(
    geminiBase,
    'config',
    'plugins',
    'usage-monitor',
    'sidecars',
    'panel',
    cleanName
  );
  if (existsSync(installedCandidate)) {
    return installedCandidate;
  }
  return join(fallbackHere, cleanName);
}

/**
 * 优先解析本机已安装插件目录下的 `cli-statusline.mjs`，不存在时回退至当前运行目录 `HERE`。
 *
 * @param {{ env?: Record<string, string|undefined>, homeDir?: string, fallbackHere?: string }} [options]
 * @returns {string}
 */
export function resolvePreferredCliStatusLineScriptPath(options = {}) {
  return resolvePreferredPluginPanelScriptPath('cli-statusline.mjs', options);
}

/**
 * 解析本机可能存放本插件数据目录（`trajectory_store.sqlite`、`settings.json`、`cli-status-snapshot.json`）的候选路径列表。
 *
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   homeDir?: string,
 *   defaultDataDir?: string,
 *   platform?: string,
 * }} [options]
 * @returns {string[]}
 */
export function resolveCandidateDataDirs({
  env = process.env,
  homeDir = homedir(),
  defaultDataDir = '',
  platform = process.platform,
} = {}) {
  const explicitDataDir = String(env?.USAGE_MONITOR_DATA_DIR || '').trim();
  if (explicitDataDir) {
    return [explicitDataDir];
  }
  const geminiBase = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(homeDir, '.gemini');
  const rawList = [
    String(defaultDataDir || '').trim(),
    join(geminiBase, 'antigravity', 'sidecar_data', 'usage-monitor', 'panel', 'data'),
    join(geminiBase, 'antigravity', 'sidecar_data', 'usage-monitor', 'data'),
    join(geminiBase, 'antigravity-ide', 'sidecar_data', 'usage-monitor', 'panel', 'data'),
    join(geminiBase, 'antigravity-cli', 'sidecar_data', 'usage-monitor', 'panel', 'data'),
  ];
  const seen = new Set();
  const out = [];
  for (const dir of rawList) {
    if (!dir) continue;
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

/**
 * 检测当前环境变量 `PATH` 中是否可直接定位 `node` 可执行文件。
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @param {string} [platform=process.platform]
 * @returns {boolean}
 */
export function detectNodeOnSystemPath(env = process.env, platform = process.platform) {
  const rawPath = String(env?.PATH || env?.Path || env?.path || '').trim();
  if (!rawPath) return false;
  const binNames = platform === 'win32' ? ['node.exe', 'node.cmd', 'node'] : ['node'];
  const sep = platform === 'win32' ? ';' : delimiter;
  for (const rawDir of rawPath.split(sep)) {
    const cleanDir = rawDir.trim().replace(/^"+|"+$/g, '');
    if (!cleanDir) continue;
    for (const bin of binNames) {
      try {
        if (existsSync(join(cleanDir, bin))) return true;
      } catch {
        // 忽略无权限目录
      }
    }
  }
  return false;
}

function toPercentEncodedFileUrl(winOrPosixPath) {
  const clean = String(winOrPosixPath || '').trim().replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(clean)) {
    const encoded = clean
      .split('/')
      .map((seg, idx) => (idx === 0 ? seg : encodeURIComponent(seg)))
      .join('/');
    return `file:///${encoded}#autorun`;
  }
  try {
    return `${pathToFileURL(clean).href}#autorun`;
  } catch {
    return `file://${encodeURI(clean)}#autorun`;
  }
}

/**
 * 构造跨平台安全的 Node ESM 命令行字符串（供 `statusLine` 与 `hooks.json` 共用）：
 * - Windows 下 `agy.exe` 通过 Go `exec.Command("cmd", "/c", command)` 执行：Go 的 `syscall.EscapeArg`
 *   会把 `command` 内的任何双引号 `"` 转义成 `\"`，而 `cmd.exe` 不消费 `\"` 会将其原样传给 `node.exe`，
 *   导致 `argv[1]` 混入字面量双引号而找不到模块。因此 Windows 下严格避免在 `command` 中出现双引号 `"`：
 *   - 路径无空格与 CMD 特殊字符时直接生成 `node C:/.../script.mjs`；
 *   - 路径含空格或 CMD 元字符时生成零双引号、零空格参数的 `node --input-type=module -e import('file:///...#autorun')`；
 * - macOS / Linux 下由 `sh -c` 解析，正常使用标准引号包裹。
 *
 * @param {string} scriptPath
 * @param {{ platform?: string, execPath?: string, nodeOnPath?: boolean, extraFlags?: string }} [options]
 * @returns {string}
 */
export function buildCliNodeScriptCommand(
  scriptPath,
  {
    platform = process.platform,
    execPath = process.execPath,
    nodeOnPath = true,
    extraFlags = '',
  } = {}
) {
  const normScript = String(scriptPath || '').trim().replace(/\\/g, '/');
  const cleanFlags = String(extraFlags || '').trim().replace(/"/g, '');
  if (platform === 'win32') {
    const normExec = String(execPath || 'node').trim().replace(/\\/g, '/');
    const runner = nodeOnPath || /[\s&|^%()<>!]/.test(normExec) ? 'node' : normExec;
    if (!/[\s&|^%()<>!]/.test(normScript)) {
      return cleanFlags ? `${runner} ${normScript} ${cleanFlags}` : `${runner} ${normScript}`;
    }
    const fileUrl = toPercentEncodedFileUrl(normScript).replace(/'/g, '%27');
    const base = `${runner} --input-type=module -e import('${fileUrl}')`;
    return cleanFlags ? `${base} -- ${cleanFlags}` : base;
  }
  if (nodeOnPath) {
    const base = `node "${normScript.replace(/"/g, '\\"')}"`;
    return cleanFlags ? `${base} ${cleanFlags}` : base;
  }
  const escapedExec = String(execPath || 'node').replace(/"/g, '\\"');
  const escapedScript = normScript.replace(/"/g, '\\"');
  const base = `"${escapedExec}" "${escapedScript}"`;
  return cleanFlags ? `${base} ${cleanFlags}` : base;
}

/**
 * 构造跨平台安全的 `statusLine.command` 字符串。
 *
 * @param {string} scriptPath
 * @param {{ platform?: string, execPath?: string, nodeOnPath?: boolean, extraFlags?: string }} [options]
 * @returns {string}
 */
export function buildCliStatusLineCommand(scriptPath, options = {}) {
  return buildCliNodeScriptCommand(scriptPath, options);
}

/**
 * 判断一条 `statusLine.command` 是否由本插件托管（指向 `cli-statusline.mjs`）。
 *
 * @param {unknown} cmd
 * @returns {boolean}
 */
export function isManagedCliStatusLineCommand(cmd) {
  if (typeof cmd !== 'string') return false;
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  return /(?:^|[\\/\s"'])cli-statusline\.mjs(?:#autorun)?(?:["')\s]|$)/i.test(trimmed);
}

/**
 * 提取用户通过 `/statusline` 追加在托管命令末尾的参数（如 `--slots tps,cost,context --no-multi`）。
 *
 * @param {unknown} cmd
 * @returns {string}
 */
export function extractManagedCliStatusLineFlags(cmd) {
  if (!isManagedCliStatusLineCommand(cmd)) return '';
  const trimmed = String(cmd || '').trim();
  const m = trimmed.match(/cli-statusline\.mjs(?:#autorun)?(?:["')]+)?\s+(--[\s\S]+)$/i);
  if (!m) return '';
  return m[1].replace(/^--\s+/, '').trim();
}

/**
 * 探测本机是否已安装并初始化 Antigravity CLI（`~/.gemini/antigravity-cli`），
 * 及当前 CLI `settings.json` 中的 `statusLine` 托管状态（零子进程、纯本地文件探测）。
 *
 * @param {{ env?: Record<string, string|undefined>, homeDir?: string }} [options]
 * @returns {{ installed: boolean, configured: boolean, preservedCustom: boolean, managedFlags: string }}
 */
export function getCliStatusLineRuntimeStatus({
  env = process.env,
  homeDir = homedir(),
} = {}) {
  const settingsPath = resolveCliSettingsPath(env, homeDir);
  const cliDir = dirname(settingsPath);
  let installed = false;
  try {
    installed = existsSync(cliDir);
  } catch {
    installed = false;
  }
  if (!installed) {
    return {
      installed: false,
      configured: false,
      preservedCustom: false,
      managedFlags: '',
    };
  }

  let configured = false;
  let preservedCustom = false;
  let managedFlags = '';
  try {
    if (existsSync(settingsPath)) {
      const raw = readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '').trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        const sl = parsed?.statusLine;
        if (isCliStatusPlainObject(sl)) {
          const cmd = typeof sl.command === 'string' ? sl.command.trim() : '';
          if (cmd) {
            if (isManagedCliStatusLineCommand(cmd)) {
              configured = sl.enabled !== false;
              managedFlags = extractManagedCliStatusLineFlags(cmd);
            } else {
              preservedCustom = true;
            }
          }
        } else if (sl !== undefined && sl !== null) {
          preservedCustom = true;
        }
      }
    }
  } catch {
    // 忽略损坏或无权限读取的 CLI settings.json
  }

  return {
    installed: true,
    configured,
    preservedCustom,
    managedFlags,
  };
}

/**
 * 在纯对象层面更新或移除本插件托管的 `statusLine` 配置，绝不覆盖用户自定义的第三方脚本，
 * 并在未显式覆盖参数时保留用户在 `/statusline` 命令末尾附加的定制参数。
 *
 * @param {unknown} rawObj
 * @param {{ enabled?: boolean, command?: string, stackWithDefault?: boolean, preserveManagedFlags?: boolean }} [options]
 */
export function applyCliStatusLineToSettingsObject(
  rawObj,
  {
    enabled = true,
    command = '',
    stackWithDefault = false,
    preserveManagedFlags = true,
    forceReplaceCustom = false,
  } = {}
) {
  const baseObj = isCliStatusPlainObject(rawObj) ? rawObj : {};
  const existing = baseObj.statusLine;
  let existingCmd = '';

  if (isCliStatusPlainObject(existing)) {
    existingCmd = typeof existing.command === 'string' ? existing.command.trim() : '';
    if (existingCmd && !isManagedCliStatusLineCommand(existingCmd) && !forceReplaceCustom) {
      return {
        changed: false,
        preservedCustom: true,
        reason: 'custom_command_preserved',
        object: baseObj,
      };
    }
  } else if (existing !== undefined && existing !== null && !forceReplaceCustom) {
    return {
      changed: false,
      preservedCustom: true,
      reason: 'custom_statusline_preserved',
      object: baseObj,
    };
  }

  if (!enabled) {
    if (!Object.prototype.hasOwnProperty.call(baseObj, 'statusLine')) {
      return {
        changed: false,
        alreadyRemoved: true,
        object: baseObj,
      };
    }
    const nextObj = { ...baseObj };
    delete nextObj.statusLine;
    return {
      changed: true,
      removed: true,
      object: nextObj,
    };
  }

  let cleanCmd = String(command || '').trim();
  if (!cleanCmd) {
    return {
      changed: false,
      reason: 'empty_command',
      object: baseObj,
    };
  }
  if (preserveManagedFlags && !extractManagedCliStatusLineFlags(cleanCmd)) {
    const prevFlags = extractManagedCliStatusLineFlags(existingCmd);
    if (prevFlags) {
      const isAutorun = cleanCmd.includes('--input-type=module -e import(');
      cleanCmd = isAutorun ? `${cleanCmd} -- ${prevFlags}` : `${cleanCmd} ${prevFlags}`;
    }
  }

  const prevBlock = isCliStatusPlainObject(existing) ? existing : {};
  const desiredPadding =
    Number.isInteger(prevBlock.padding) && prevBlock.padding >= 0 ? prevBlock.padding : 0;
  const desiredStack = typeof stackWithDefault === 'boolean' ? stackWithDefault : false;

  const nextStatusLine = {
    ...prevBlock,
    type: 'command',
    command: cleanCmd,
    enabled: true,
    padding: desiredPadding,
    stack_with_default: desiredStack,
  };

  const unchanged =
    isCliStatusPlainObject(existing) &&
    existing.type === nextStatusLine.type &&
    existing.command === nextStatusLine.command &&
    existing.enabled === nextStatusLine.enabled &&
    existing.padding === nextStatusLine.padding &&
    existing.stack_with_default === nextStatusLine.stack_with_default;

  if (unchanged) {
    return {
      changed: false,
      alreadyConfigured: true,
      object: baseObj,
    };
  }

  return {
    changed: true,
    configured: true,
    object: {
      ...baseObj,
      statusLine: nextStatusLine,
    },
  };
}

/**
 * 原子读写托管 JSON 配置文件（保留原始换行符，遇到非对象/损坏 JSON 时绝不覆写）。
 *
 * @param {string} filePath
 * @param {{
 *   enabled: boolean,
 *   platform?: string,
 *   pathField?: string,
 *   extraResult?: Record<string, unknown>,
 *   applyFn: (currentObj: Record<string, unknown>) => Record<string, any>,
 * }} options
 */
export function syncManagedJsonConfigFile(
  filePath,
  {
    enabled,
    platform = process.platform,
    pathField = 'settingsPath',
    extraResult = {},
    applyFn,
  }
) {
  try {
    if (!enabled && !existsSync(filePath)) {
      return { checked: true, updated: false, alreadyRemoved: true, [pathField]: filePath };
    }

    let currentObj = {};
    let eol = platform === 'win32' ? '\r\n' : '\n';
    if (existsSync(filePath)) {
      const rawText = readFileSync(filePath, 'utf8');
      if (rawText.includes('\r\n')) eol = '\r\n';
      else if (rawText.includes('\n')) eol = '\n';
      const trimmed = rawText.replace(/^\uFEFF/, '').trim();
      if (trimmed) {
        try {
          const parsed = JSON.parse(trimmed);
          if (!isCliStatusPlainObject(parsed)) {
            return { checked: true, updated: false, reason: 'non_object_json', [pathField]: filePath };
          }
          currentObj = parsed;
        } catch {
          return { checked: true, updated: false, reason: 'invalid_json', [pathField]: filePath };
        }
      }
    }

    const applied = applyFn(currentObj);
    if (!applied?.changed) {
      return {
        checked: true,
        updated: false,
        ...applied,
        ...extraResult,
        [pathField]: filePath,
      };
    }

    const serialized = `${JSON.stringify(applied.object, null, 2).replace(/\n/g, eol)}${eol}`;
    writeTextFileAtomicSync(filePath, serialized);
    return {
      checked: true,
      updated: true,
      ...applied,
      ...extraResult,
      [pathField]: filePath,
    };
  } catch (err) {
    return {
      checked: true,
      updated: false,
      reason: 'io_error',
      error: err?.message || String(err),
      [pathField]: filePath,
    };
  }
}

/**
 * 同步本插件在 `~/.gemini/antigravity-cli/settings.json` 中的托管 `statusLine` 配置。
 *
 * @param {{
 *   enabled?: boolean,
 *   env?: Record<string, string|undefined>,
 *   homeDir?: string,
 *   scriptPath?: string,
 *   platform?: string,
 *   execPath?: string,
 *   nodeOnPath?: boolean,
 * }} [options]
 */
export function ensureCliStatusLineConfigured({
  enabled = true,
  env = process.env,
  homeDir = homedir(),
  scriptPath = '',
  platform = process.platform,
  execPath = process.execPath,
  nodeOnPath,
  extraFlags = '',
  preserveManagedFlags = true,
  forceReplaceCustom = false,
} = {}) {
  if (
    lsRuntimeEndpoint.addr === 'test.invalid' &&
    String(env?.USAGE_MONITOR_ALLOW_TEST_CLI_SETTINGS || '') !== '1'
  ) {
    return { checked: false, updated: false, reason: 'test_sandbox_skipped' };
  }

  const settingsPath = resolveCliSettingsPath(env, homeDir);
  try {
    const cliDir = dirname(settingsPath);
    if (!existsSync(cliDir)) {
      return { checked: true, updated: false, reason: 'cli_dir_missing', settingsPath };
    }
  } catch (err) {
    return {
      checked: true,
      updated: false,
      reason: 'io_error',
      error: err?.message || String(err),
      settingsPath,
    };
  }

  const resolvedScript =
    scriptPath || resolvePreferredCliStatusLineScriptPath({ env, homeDir });
  const hasNodePath =
    typeof nodeOnPath === 'boolean' ? nodeOnPath : detectNodeOnSystemPath(env, platform);
  const command = buildCliStatusLineCommand(resolvedScript, {
    platform,
    execPath,
    nodeOnPath: hasNodePath,
    extraFlags,
  });

  return syncManagedJsonConfigFile(settingsPath, {
    enabled,
    platform,
    pathField: 'settingsPath',
    extraResult: { command },
    applyFn: (currentObj) =>
      applyCliStatusLineToSettingsObject(currentObj, {
        enabled,
        command,
        preserveManagedFlags: extraFlags ? false : preserveManagedFlags,
        forceReplaceCustom,
      }),
  });
}

// ---------------------------------------------------------------------------
// 胶囊槽位纯格式化与终端 ANSI 渲染（与前端 `metricRegistry.js` 语义阈值 1:1 对齐）
// ---------------------------------------------------------------------------
