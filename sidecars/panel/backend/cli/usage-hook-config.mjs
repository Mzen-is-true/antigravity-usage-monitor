/**
 * @fileoverview Antigravity CLI (`agy`) 可选 `#usage` / `#history` PreInvocation Hook 配置管理 (`usage-hook-config.mjs`)。
 *
 * 设计约束：
 * 1. `PreInvocation` 会在每次模型调用前同步触发（覆盖 Desktop / IDE / CLI），因此默认关闭（`enableCliUsageHook: false`），
 *    仅在用户显式开启偏好开关或执行 `cli-usage.mjs --install-hook` 时托管写入 `~/.gemini/config/hooks.json`；
 * 2. 严格所有权校验：仅在 `hooks.json` 中不存在同名第三方配置时写入，移除时仅删除本插件托管条目，绝不破坏用户的其他 Hook；
 * 3. 当脚本位于 `~/.gemini/config/plugins/usage-monitor/...` 时生成相对路径 `node plugins/usage-monitor/...`，
 *    天然免去 Windows `cmd /c` 空格与特殊字符转义开销；其他路径则复用 `buildCliNodeScriptCommand` 零双引号安全命令。
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix as posixPath, win32 as pathWin32 } from 'node:path';
import { lsRuntimeEndpoint } from '../core/environment.mjs';
import { HERE } from '../core/paths.mjs';
import {
  buildCliNodeScriptCommand,
  detectNodeOnSystemPath,
  resolveCliSettingsPath,
  resolvePreferredPluginPanelScriptPath,
  syncManagedJsonConfigFile,
} from './install.mjs';

export const CLI_USAGE_HOOK_NAME = 'usage-monitor-cli-usage';
export const CLI_USAGE_HOOK_TIMEOUT_SEC = 5;

function isCliUsageHookPlainObj(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 解析全局 `~/.gemini/config/hooks.json` 路径（支持 `ANTIGRAVITY_GEMINI_DIR` 覆盖）。
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @param {string} [homeDir=homedir()]
 * @returns {string}
 */
export function resolveCliHooksConfigPath(env = process.env, homeDir = homedir()) {
  const geminiBase = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(homeDir, '.gemini');
  return join(geminiBase, 'config', 'hooks.json');
}

/**
 * 优先解析已安装插件目录下的 `cli-usage-hook.mjs`，否则回退到当前面板目录。
 *
 * @param {{ env?: Record<string, string|undefined>, homeDir?: string, fallbackHere?: string }} [options]
 * @returns {string}
 */
export function resolvePreferredCliUsageHookScriptPath({
  env = process.env,
  homeDir = homedir(),
  fallbackHere = HERE,
} = {}) {
  return resolvePreferredPluginPanelScriptPath('cli-usage-hook.mjs', {
    env,
    homeDir,
    fallbackHere,
  });
}

/**
 * 构造 `hooks.json` 内 `PreInvocation` 处理器使用的跨平台安全命令：
 * `hooks.json` 执行时的 `cwd` 为其所在目录（`~/.gemini/config/`）；若脚本位于其子目录且相对路径无空格与元字符，
 * 直接生成极简相对路径 `node plugins/usage-monitor/.../cli-usage-hook.mjs`，规避所有绝对路径转义问题。
 *
 * @param {string} scriptPath
 * @param {{
 *   hooksPath?: string,
 *   platform?: string,
 *   execPath?: string,
 *   nodeOnPath?: boolean,
 * }} [options]
 * @returns {string}
 */
export function buildCliUsageHookCommand(
  scriptPath,
  {
    hooksPath = '',
    platform = process.platform,
    execPath = process.execPath,
    nodeOnPath = true,
  } = {}
) {
  const rawScript = String(scriptPath || '').trim();
  const isWinStyle =
    /^[a-zA-Z]:[\\/]|^\\\\/.test(rawScript) ||
    (rawScript.includes('\\') && !rawScript.startsWith('/'));
  const pathApi = isWinStyle ? pathWin32 : posixPath;
  const absScript = pathApi.resolve(rawScript);
  if (hooksPath && nodeOnPath) {
    const rawHooks = String(hooksPath || '').trim();
    const hooksIsWin =
      /^[a-zA-Z]:[\\/]|^\\\\/.test(rawHooks) ||
      (rawHooks.includes('\\') && !rawHooks.startsWith('/'));
    if (hooksIsWin === isWinStyle) {
      const hooksDir = pathApi.resolve(pathApi.dirname(rawHooks));
      const rel = pathApi.relative(hooksDir, absScript).replace(/\\/g, '/');
      if (
        rel &&
        !rel.startsWith('..') &&
        !/^[a-zA-Z]:/.test(rel) &&
        !/[\s"'&|^%()<>!$`;]/.test(rel)
      ) {
        return `node ${rel}`;
      }
    }
  }
  return buildCliNodeScriptCommand(absScript, {
    platform,
    execPath,
    nodeOnPath,
  });
}

/**
 * 判断一条命令字符串是否指向本插件的 `cli-usage-hook.mjs`。
 *
 * @param {unknown} cmd
 * @returns {boolean}
 */
export function isManagedCliUsageHookCommand(cmd) {
  if (typeof cmd !== 'string') return false;
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  return /(?:^|[\\/\s"'])cli-usage-hook\.mjs(?:#autorun)?(?:["')\s]|$)/i.test(trimmed);
}

/**
 * 判断 `hooks.json` 中 `CLI_USAGE_HOOK_NAME` 对应的条目是否完全由本插件托管。
 *
 * @param {unknown} entry
 * @returns {boolean}
 */
export function isManagedCliUsageHookEntry(entry) {
  if (!isCliUsageHookPlainObj(entry)) return false;
  for (const key of Object.keys(entry)) {
    if (key !== 'PreInvocation' && key !== 'enabled') return false;
  }
  const handlers = entry.PreInvocation;
  if (!Array.isArray(handlers) || handlers.length === 0) return false;
  return handlers.every(
    (item) => isCliUsageHookPlainObj(item) && isManagedCliUsageHookCommand(item.command)
  );
}

/**
 * 在纯对象层面更新或移除本插件托管的 `PreInvocation` Hook 条目，绝不覆写同名第三方配置。
 *
 * @param {unknown} rawObj
 * @param {{ enabled?: boolean, command?: string, timeoutSec?: number }} [options]
 */
export function applyCliUsageHookToHooksObject(
  rawObj,
  {
    enabled = false,
    command = '',
    timeoutSec = CLI_USAGE_HOOK_TIMEOUT_SEC,
  } = {}
) {
  const baseObj = isCliUsageHookPlainObj(rawObj) ? rawObj : {};
  const hasKey = Object.prototype.hasOwnProperty.call(baseObj, CLI_USAGE_HOOK_NAME);
  const existing = hasKey ? baseObj[CLI_USAGE_HOOK_NAME] : undefined;

  if (hasKey && !isManagedCliUsageHookEntry(existing)) {
    return {
      changed: false,
      preservedCustom: true,
      reason: 'custom_hook_preserved',
      object: baseObj,
    };
  }

  if (!enabled) {
    if (!hasKey) {
      return {
        changed: false,
        alreadyRemoved: true,
        object: baseObj,
      };
    }
    const nextObj = { ...baseObj };
    delete nextObj[CLI_USAGE_HOOK_NAME];
    return {
      changed: true,
      removed: true,
      object: nextObj,
    };
  }

  const cleanCmd = String(command || '').trim();
  if (!cleanCmd) {
    return {
      changed: false,
      reason: 'empty_command',
      object: baseObj,
    };
  }

  const desiredTimeout =
    Number.isInteger(timeoutSec) && timeoutSec > 0 ? timeoutSec : CLI_USAGE_HOOK_TIMEOUT_SEC;
  const nextEntry = {
    PreInvocation: [
      {
        type: 'command',
        command: cleanCmd,
        timeout: desiredTimeout,
      },
    ],
  };

  const prevHandler = Array.isArray(existing?.PreInvocation) ? existing.PreInvocation[0] : null;
  const unchanged =
    hasKey &&
    existing.enabled !== false &&
    Array.isArray(existing.PreInvocation) &&
    existing.PreInvocation.length === 1 &&
    prevHandler?.type === 'command' &&
    prevHandler?.command === cleanCmd &&
    prevHandler?.timeout === desiredTimeout;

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
      [CLI_USAGE_HOOK_NAME]: nextEntry,
    },
  };
}

/**
 * 只读探测当前 `~/.gemini/config/hooks.json` 中本插件 CLI `#usage` Hook 的安装与托管状态。
 *
 * @param {{ env?: Record<string, string|undefined>, homeDir?: string }} [options]
 * @returns {{ cliInstalled: boolean, configured: boolean, preservedCustom: boolean }}
 */
export function getCliUsageHookRuntimeStatus({
  env = process.env,
  homeDir = homedir(),
} = {}) {
  const cliDir = dirname(resolveCliSettingsPath(env, homeDir));
  let cliInstalled = false;
  try {
    cliInstalled = existsSync(cliDir);
  } catch {
    cliInstalled = false;
  }

  const hooksPath = resolveCliHooksConfigPath(env, homeDir);
  let configured = false;
  let preservedCustom = false;
  try {
    if (existsSync(hooksPath)) {
      const raw = readFileSync(hooksPath, 'utf8').replace(/^\uFEFF/, '').trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (
          isCliUsageHookPlainObj(parsed) &&
          Object.prototype.hasOwnProperty.call(parsed, CLI_USAGE_HOOK_NAME)
        ) {
          const entry = parsed[CLI_USAGE_HOOK_NAME];
          if (isManagedCliUsageHookEntry(entry)) {
            configured = entry.enabled !== false;
          } else {
            preservedCustom = true;
          }
        }
      }
    }
  } catch {
    // 忽略损坏或不可读的 hooks.json
  }

  return {
    cliInstalled,
    configured,
    preservedCustom,
  };
}

/**
 * 幂等同步 `~/.gemini/config/hooks.json` 中的本插件 CLI `#usage` `PreInvocation` Hook。
 *
 * @param {{
 *   enabled?: boolean,
 *   env?: Record<string, string|undefined>,
 *   homeDir?: string,
 *   scriptPath?: string,
 *   platform?: string,
 *   execPath?: string,
 *   nodeOnPath?: boolean,
 *   allowWithoutCliDir?: boolean,
 * }} [options]
 */
export function ensureCliUsageHookConfigured({
  enabled = false,
  env = process.env,
  homeDir = homedir(),
  scriptPath = '',
  platform = process.platform,
  execPath = process.execPath,
  nodeOnPath,
  allowWithoutCliDir = false,
} = {}) {
  if (
    lsRuntimeEndpoint.addr === 'test.invalid' &&
    String(env?.USAGE_MONITOR_ALLOW_TEST_CLI_SETTINGS || '') !== '1'
  ) {
    return { checked: false, updated: false, reason: 'test_sandbox_skipped' };
  }

  const hooksPath = resolveCliHooksConfigPath(env, homeDir);
  const cliDir = dirname(resolveCliSettingsPath(env, homeDir));

  try {
    if (enabled && !allowWithoutCliDir && !existsSync(cliDir)) {
      return { checked: true, updated: false, reason: 'cli_dir_missing', hooksPath };
    }
  } catch (err) {
    return {
      checked: true,
      updated: false,
      reason: 'io_error',
      error: err?.message || String(err),
      hooksPath,
    };
  }

  const resolvedScript =
    scriptPath || resolvePreferredCliUsageHookScriptPath({ env, homeDir });
  const hasNodePath =
    typeof nodeOnPath === 'boolean' ? nodeOnPath : detectNodeOnSystemPath(env, platform);
  const command = buildCliUsageHookCommand(resolvedScript, {
    hooksPath,
    platform,
    execPath,
    nodeOnPath: hasNodePath,
  });

  return syncManagedJsonConfigFile(hooksPath, {
    enabled: Boolean(enabled),
    platform,
    pathField: 'hooksPath',
    extraResult: { command },
    applyFn: (currentObj) =>
      applyCliUsageHookToHooksObject(currentObj, {
        enabled: Boolean(enabled),
        command,
      }),
  });
}
