/** @fileoverview 客户端进程观察、平台枚举回退和四秒运行态缓存。 */

import { basename } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import {
  readFileSync,
  readdirSync,
  readlinkSync,
} from 'node:fs';

// ---------------------------------------------------------------------------
// 跨平台按客户端进程守卫
// ---------------------------------------------------------------------------

function readAgyArgs(proc, cmdNorm, exeNorm) {
  if (Array.isArray(proc.argv)) {
    return proc.argv.slice(1).map((arg) => arg.replace(/\\/g, '/').toLowerCase());
  }
  // ps 输出中含空格的可执行路径可能无引号，优先按 exeNorm 前缀剥离 argv[0]
  let args = cmdNorm.trim();
  if (exeNorm && args.startsWith(exeNorm + ' ')) {
    args = args.slice(exeNorm.length);
  } else if (!args.startsWith('-')) {
    args = args.replace(/^(?:"[^"]*"|'[^']*'|\S+)\s*/, '');
  }
  const words = args.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  return words.map((word) => word.replace(/["']/g, ''));
}

/**
 * 判定 `agy` 进程占用的客户端存储。
 * 若 `--hub` 前存在未知选项值与位置参数歧义，保守同时返回对应 Hub 客户端与 `cli`。
 *
 * @returns {Array<'desktop'|'cli'|'ide_legacy'>}
 */
function resolveAgyOwners(proc, cmdNorm, exeNorm) {
  const argv = readAgyArgs(proc, cmdNorm, exeNorm);
  let hub = false;
  let dir = '';
  let ambiguous = false;
  let mayBeOptionValue = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') break;
    if (!hub && !arg.startsWith('-')) {
      // ps 会把单个目录参数中的空格原样输出，后续单词仍可能属于同一个值。
      if (!mayBeOptionValue) return ['cli'];
      ambiguous = true;
      mayBeOptionValue = proc.argsFlattened === true;
      continue;
    }
    if (/^(?:--print|-p)(?:=|$)/.test(arg)) return ['cli'];
    if (/^--(?:hub[-_]port|http[-_]port|csrf[-_]token)$/.test(arg)) {
      i++;
      mayBeOptionValue = false;
      continue;
    }
    if (arg === '--hub') hub = true;
    if (arg === '--app_data_dir' || arg.startsWith('--app_data_dir=')) {
      dir = arg === '--app_data_dir' ? argv[++i] || '' : arg.slice('--app_data_dir='.length);
      if (!Array.isArray(proc.argv) && dir.includes('/')) {
        while (i + 1 < argv.length && !argv[i + 1].startsWith('-')) dir += ' ' + argv[++i];
      }
      mayBeOptionValue = false;
      continue;
    }
    mayBeOptionValue = !hub && (proc.argsFlattened === true || !arg.includes('='));
  }
  if (hub) {
    const leaf = dir.replace(/\/+$/, '').split('/').pop();
    const owner = leaf === 'antigravity' ? 'desktop' : leaf === 'antigravity-ide' ? 'ide_legacy' : '';
    if (owner) return ambiguous ? [owner, 'cli'] : [owner];
  }
  return ['cli'];
}

function needsCmdlineDisambiguation(procName) {
  const n = String(procName || '');
  return (
    n.startsWith('language_server') ||
    n === 'agentapi' ||
    n.startsWith('agentapi-') ||
    n === 'agy' ||
    n === 'antigravity-cli'
  );
}

function normalizeProcName(rawName, rawExe) {
  const fromName = String(rawName || '').trim();
  const fromExe = String(rawExe || '').trim();
  const leaf = (fromName || (fromExe ? basename(fromExe.replace(/\\/g, '/')) : '')).toLowerCase();
  return leaf.replace(/\.exe$/i, '');
}

/**
 * 纯函数：根据进程快照列表精准归类本机三个 Antigravity 客户端的运行状态。
 * 严格排除 Usage Monitor 插件自身进程，避免误将面板守护进程判定为桌面端运行中。
 *
 * @param {Array<{ name?: string, exe?: string, cmd?: string, argv?: string[], argsFlattened?: boolean }>} processes
 * @returns {{ desktop: boolean, cli: boolean, ide_legacy: boolean }}
 */
export function classifyRunningClientsFromProcesses(processes = []) {
  const state = {
    desktop: false,
    cli: false,
    ide_legacy: false,
  };
  if (!Array.isArray(processes)) return state;

  for (const proc of processes) {
    if (!proc || typeof proc !== 'object') continue;
    const name = normalizeProcName(proc.name, proc.exe);
    const exeNorm = String(proc.exe || '').replace(/\\/g, '/').toLowerCase();
    const cmdNorm = String(proc.cmd || '').replace(/\\/g, '/').toLowerCase();
    const combined = `${exeNorm} ${cmdNorm}`;

    // 显式跳过本插件自己的 Node/Sidecar/桥接进程
    if (
      (name === 'node' || name === 'node.exe' || name === 'bun' || name === 'deno') &&
      !combined.includes('antigravity-cli')
    ) {
      continue;
    }

    // 1. 旧版 IDE 主进程或子进程
    if (
      name === 'antigravity ide' ||
      name === 'antigravity-ide' ||
      name === 'antigravity-insiders' ||
      name === 'antigravity-ide helper' ||
      exeNorm.includes('antigravity ide.app/') ||
      exeNorm.includes('/antigravity-ide/')
    ) {
      state.ide_legacy = true;
      continue;
    }

    // 2. CLI 主进程或各端 `agy --hub` 守护进程
    if (name === 'agy' || name === 'antigravity-cli') {
      for (const owner of resolveAgyOwners(proc, cmdNorm, exeNorm)) state[owner] = true;
      continue;
    }

    // 3. Desktop App 主进程或 Helper
    if (
      name === 'antigravity' ||
      name === 'antigravity helper' ||
      name === 'agy-desktop-helper' ||
      exeNorm.includes('/antigravity.app/') ||
      /\/antigravity\/antigravity(\.exe)?$/.test(exeNorm)
    ) {
      state.desktop = true;
      continue;
    }

    // 4. Language Server / AgentAPI 辅助进程：优先按 --app_data_dir 或可执行路径精确分端
    if (name.startsWith('language_server') || name === 'agentapi' || name.startsWith('agentapi-')) {
      const appDataMatch = cmdNorm.match(/--app_data_dir(?:=|\s+)["']?([^\s"']+)/);
      const appDataVal = appDataMatch ? appDataMatch[1] : '';
      if (
        appDataVal === 'antigravity-ide' ||
        appDataVal.endsWith('/antigravity-ide') ||
        combined.includes('antigravity-ide') ||
        combined.includes('antigravity ide') ||
        combined.includes('antigravity-insiders')
      ) {
        state.ide_legacy = true;
      } else if (
        appDataVal === 'antigravity-cli' ||
        appDataVal.endsWith('/antigravity-cli') ||
        combined.includes('antigravity-cli') ||
        combined.includes('jetbox')
      ) {
        state.cli = true;
      } else if (
        appDataVal === 'antigravity' ||
        appDataVal.endsWith('/antigravity') ||
        combined.includes('/antigravity/') ||
        combined.includes('antigravity.app') ||
        combined.includes('agyhub')
      ) {
        state.desktop = true;
      } else {
        // 无法细分归属的 Antigravity language_server 保守计入 desktop
        state.desktop = true;
      }
    }
  }

  return state;
}

const execFileAsync = promisify(execFile);
const RUNNING_CLIENTS_CACHE_TTL_MS = 4000;
let runningClientsMemo = {
  platform: '',
  atMs: 0,
  result: null,
};
let inFlightRunningClientsPromise = null;

export function clearRunningClientsCache() {
  runningClientsMemo = { platform: '', atMs: 0, result: null };
  inFlightRunningClientsPromise = null;
}

const WIN_WMI_ARGS = [
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  "Get-CimInstance Win32_Process -Filter \"Name LIKE 'language_server%' OR Name LIKE 'agentapi%' OR Name = 'agy.exe' OR Name = 'antigravity-cli.exe'\" | Select-Object Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress",
];

function parseWmiProcessRows(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  const arr = Array.isArray(parsed) ? parsed : [parsed];
  return arr.map((row) => ({
    name: String(row?.Name || ''),
    exe: String(row?.ExecutablePath || ''),
    cmd: String(row?.CommandLine || ''),
  }));
}

function parseTasklistCsvRows(csv) {
  const rows = [];
  for (const line of String(csv || '').split(/\r?\n/)) {
    const m = line.match(/^"([^"]+)"/);
    if (m && m[1]) {
      rows.push({ name: m[1], exe: '', cmd: '' });
    }
  }
  return rows;
}

function mergeTasklistWithWmiRows(taskRows, detailedLsRows) {
  if (!Array.isArray(detailedLsRows) || detailedLsRows.length === 0) return taskRows;
  // 仅替换 WMI 确实返回了详情的进程名，避免 WMI 部分受阻时丢掉 tasklist 已看到的进程
  const detailedNames = new Set(detailedLsRows.map((r) => normalizeProcName(r.name, r.exe)));
  const keptRows = taskRows.filter((r) => !detailedNames.has(normalizeProcName(r.name, '')));
  return [...keptRows, ...detailedLsRows];
}

function needsLsDisambiguation(taskRows) {
  return taskRows.some((r) => needsCmdlineDisambiguation(normalizeProcName(r.name, '')));
}

function enumerateWindowsWmiDisambiguation() {
  const raw = execFileSync('powershell.exe', WIN_WMI_ARGS, {
    encoding: 'utf8',
    timeout: 3500,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return parseWmiProcessRows(raw);
}

async function enumerateWindowsWmiDisambiguationAsync() {
  const { stdout } = await execFileAsync('powershell.exe', WIN_WMI_ARGS, {
    encoding: 'utf8',
    timeout: 3500,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return parseWmiProcessRows(stdout);
}

function enumerateWindowsProcesses() {
  let taskRows = null;
  try {
    const csv = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      timeout: 2500,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    taskRows = parseTasklistCsvRows(csv);
  } catch (taskErr) {
    if (taskErr?.code !== 'ENOENT') {
      throw taskErr;
    }
  }

  if (taskRows !== null) {
    if (!needsLsDisambiguation(taskRows)) {
      return taskRows;
    }
    try {
      return mergeTasklistWithWmiRows(taskRows, enumerateWindowsWmiDisambiguation());
    } catch {
      // WMI 受阻时回退保留 tasklist 主进程快照（language_server 保守计入 desktop）
    }
    return taskRows;
  }

  // 极端精简环境缺失 tasklist.exe 时回退 PowerShell
  const raw = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-CimInstance Win32_Process | Select-Object Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress',
    ],
    {
      encoding: 'utf8',
      timeout: 4500,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }
  );
  return parseWmiProcessRows(raw);
}

async function enumerateWindowsProcessesAsync() {
  let taskRows = null;
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      timeout: 2500,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    taskRows = parseTasklistCsvRows(stdout);
  } catch (taskErr) {
    if (taskErr?.code !== 'ENOENT') {
      throw taskErr;
    }
  }

  if (taskRows !== null) {
    if (!needsLsDisambiguation(taskRows)) {
      return taskRows;
    }
    try {
      return mergeTasklistWithWmiRows(taskRows, await enumerateWindowsWmiDisambiguationAsync());
    } catch {
      // WMI 受阻时回退保留 tasklist 主进程快照
    }
    return taskRows;
  }

  const { stdout } = await execFileAsync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-CimInstance Win32_Process | Select-Object Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress',
    ],
    {
      encoding: 'utf8',
      timeout: 4500,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    }
  );
  return parseWmiProcessRows(stdout);
}

const POSIX_PS_COMM_ARGS = ['-axww', '-o', 'pid=', '-o', 'comm='];
const POSIX_PS_ARGS_ARGS = ['-axww', '-o', 'pid=', '-o', 'args='];

function parsePosixPidColumn(raw) {
  const byPid = new Map();
  for (const line of String(raw || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s+(.*\S)\s*$/);
    if (m) byPid.set(m[1], m[2]);
  }
  return byPid;
}

/**
 * 合并 `ps -o pid=,comm=` 与 `ps -o pid=,args=` 两份快照。
 *
 * 不能在一次 `ps -o comm=,args=` 里同时取两列：macOS 上非末列的 comm 会被截断为 16 个字符，
 * 且可执行路径本身可能含空格（如 `Antigravity Helper (Renderer)`），按首个空白切分会得到错误的进程名。
 *
 * @param {string} commRaw
 * @param {string} argsRaw
 * @returns {Array<{ name: string, exe: string, cmd: string, argsFlattened: boolean }>}
 */
export function parsePosixPsSnapshots(commRaw, argsRaw) {
  const commByPid = parsePosixPidColumn(commRaw);
  const argsByPid = parsePosixPidColumn(argsRaw);
  const rows = [];
  for (const pid of new Set([...commByPid.keys(), ...argsByPid.keys()])) {
    const comm = commByPid.get(pid) || '';
    const args = argsByPid.get(pid) || '';
    const firstArg = args.split(/\s+/)[0] || '';
    let exe = comm || firstArg;
    // Linux 的 comm 只是最长 15 字符的短名：argv[0] 与之吻合时改用更完整的 argv[0]
    if (comm && !comm.includes('/') && firstArg && basename(firstArg).startsWith(comm)) {
      exe = firstArg;
    }
    if (!exe) continue;
    rows.push({ name: basename(exe), exe, cmd: args || comm, argsFlattened: true });
  }
  return rows;
}

function enumeratePosixPsProcesses() {
  const opts = {
    encoding: 'utf8',
    timeout: 3500,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  };
  const commRaw = execFileSync('ps', POSIX_PS_COMM_ARGS, opts);
  const argsRaw = execFileSync('ps', POSIX_PS_ARGS_ARGS, opts);
  return parsePosixPsSnapshots(commRaw, argsRaw);
}

async function enumeratePosixPsProcessesAsync() {
  const opts = {
    encoding: 'utf8',
    timeout: 3500,
    maxBuffer: 8 * 1024 * 1024,
  };
  const [commRes, argsRes] = await Promise.all([
    execFileAsync('ps', POSIX_PS_COMM_ARGS, opts),
    execFileAsync('ps', POSIX_PS_ARGS_ARGS, opts),
  ]);
  return parsePosixPsSnapshots(commRes.stdout, argsRes.stdout);
}

function enumerateLinuxProcProcesses() {
  const entries = readdirSync('/proc');
  const rows = [];
  for (const pid of entries) {
    if (!/^\d+$/.test(pid)) continue;
    let exe = '';
    let argv = [];
    try {
      exe = readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, '');
    } catch {
      // 权限不足时忽略 exe
    }
    try {
      const rawCmd = readFileSync(`/proc/${pid}/cmdline`);
      argv = rawCmd.toString('utf8').split('\0');
      if (argv.at(-1) === '') argv.pop();
    } catch {
      // 进程可能已退出
    }
    if (!exe && !argv[0]) continue;
    rows.push({ name: basename(exe || argv[0]), exe, argv, cmd: argv.join(' ') });
  }
  return rows;
}

/**
 * 探测当前本机正在运行的 Antigravity 客户端。
 * 当进程枚举失败时返回 `checked: false`，由清理器采用安全失败策略拒绝删除。
 *
 * @param {{
 *   platform?: string,
 *   processListProvider?: () => Array<{ name?: string, exe?: string, cmd?: string }>,
 *   runningClientsOverride?: { desktop?: boolean, cli?: boolean, ide_legacy?: boolean, checked?: boolean },
 * }} [options={}]
 * @returns {{ desktop: boolean, cli: boolean, ide_legacy: boolean, checked: boolean, error?: string }}
 */
export function detectRunningClients(options = {}) {
  if (options?.runningClientsOverride && typeof options.runningClientsOverride === 'object') {
    return {
      desktop: Boolean(options.runningClientsOverride.desktop),
      cli: Boolean(options.runningClientsOverride.cli),
      ide_legacy: Boolean(options.runningClientsOverride.ide_legacy),
      checked: options.runningClientsOverride.checked !== false,
      ...(options.runningClientsOverride.error ? { error: String(options.runningClientsOverride.error) } : {}),
    };
  }

  const hasCustomProvider = typeof options?.processListProvider === 'function';
  const platform = options?.platform || process.platform;
  const nowMs = Date.now();
  if (
    !hasCustomProvider &&
    !options?.forceRefresh &&
    runningClientsMemo.result &&
    runningClientsMemo.platform === platform &&
    nowMs - runningClientsMemo.atMs >= 0 &&
    nowMs - runningClientsMemo.atMs < RUNNING_CLIENTS_CACHE_TTL_MS
  ) {
    return { ...runningClientsMemo.result };
  }

  try {
    let list;
    if (hasCustomProvider) {
      list = options.processListProvider();
    } else if (platform === 'win32') {
      list = enumerateWindowsProcesses();
    } else if (platform === 'linux') {
      try {
        list = enumerateLinuxProcProcesses();
      } catch {
        list = enumeratePosixPsProcesses();
      }
    } else {
      list = enumeratePosixPsProcesses();
    }
    const classified = classifyRunningClientsFromProcesses(list);
    const out = { ...classified, checked: true };
    if (!hasCustomProvider) {
      runningClientsMemo = { platform, atMs: Date.now(), result: out };
    }
    return { ...out };
  } catch (err) {
    const failedOut = {
      desktop: false,
      cli: false,
      ide_legacy: false,
      checked: false,
      error: err?.message || 'process_enumeration_failed',
    };
    if (!hasCustomProvider) {
      runningClientsMemo = { platform, atMs: Date.now(), result: failedOut };
    }
    return { ...failedOut };
  }
}

export async function detectRunningClientsAsync(options = {}) {
  if (options?.runningClientsOverride && typeof options.runningClientsOverride === 'object') {
    return detectRunningClients(options);
  }
  const hasCustomProvider = typeof options?.processListProvider === 'function';
  if (hasCustomProvider) {
    return detectRunningClients(options);
  }
  const platform = options?.platform || process.platform;
  const nowMs = Date.now();
  if (
    !options?.forceRefresh &&
    runningClientsMemo.result &&
    runningClientsMemo.platform === platform &&
    nowMs - runningClientsMemo.atMs >= 0 &&
    nowMs - runningClientsMemo.atMs < RUNNING_CLIENTS_CACHE_TTL_MS
  ) {
    return { ...runningClientsMemo.result };
  }
  if (!options?.forceRefresh && inFlightRunningClientsPromise) {
    const res = await inFlightRunningClientsPromise;
    return { ...res };
  }

  const runPromise = (async () => {
    try {
      let list;
      if (platform === 'win32') {
        list = await enumerateWindowsProcessesAsync();
      } else if (platform === 'linux') {
        try {
          list = enumerateLinuxProcProcesses();
        } catch {
          list = await enumeratePosixPsProcessesAsync();
        }
      } else {
        list = await enumeratePosixPsProcessesAsync();
      }
      const classified = classifyRunningClientsFromProcesses(list);
      const out = { ...classified, checked: true };
      runningClientsMemo = { platform, atMs: Date.now(), result: out };
      return out;
    } catch (err) {
      const failedOut = {
        desktop: false,
        cli: false,
        ide_legacy: false,
        checked: false,
        error: err?.message || 'process_enumeration_failed',
      };
      runningClientsMemo = { platform, atMs: Date.now(), result: failedOut };
      return failedOut;
    }
  })();

  if (!options?.forceRefresh) {
    inFlightRunningClientsPromise = runPromise.finally(() => {
      if (inFlightRunningClientsPromise === runPromise) {
        inFlightRunningClientsPromise = null;
      }
    });
  }
  const out = await runPromise;
  return { ...out };
}
