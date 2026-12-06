import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  canonicalizeEntryPointPath,
  getAntigravityAppStoragePaths,
  getAntigravityDesktopAppDataDir,
  getAntigravityDesktopLogDirs,
  getAntigravityDesktopLogFiles,
  getAntigravityDevToolsPortPaths,
  getUsageMonitorVaultBaseDir,
  isDirectEntryScript,
  resolveAntigravityGeminiDir,
} from '../backend/core/paths.mjs';
import { detectUpstreamCloudCodeUrl } from '../backend/bridge/cloudcode-proxy.mjs';

test('host-paths resolves Desktop AppData, logs, app_storage, DevToolsActivePort, and vault dirs across OSes', () => {
  const winHome = 'C:\\Users\\Alice';
  const macHome = '/Users/alice';
  const linuxHome = '/home/alice';

  // Desktop AppData
  assert.equal(
    getAntigravityDesktopAppDataDir({
      platform: 'win32',
      homeDir: winHome,
      env: { APPDATA: 'D:\\Roaming' },
    }),
    join('D:\\Roaming', 'Antigravity')
  );
  assert.equal(
    getAntigravityDesktopAppDataDir({ platform: 'darwin', homeDir: macHome, env: {} }),
    join(macHome, 'Library', 'Application Support', 'Antigravity')
  );
  assert.equal(
    getAntigravityDesktopAppDataDir({
      platform: 'linux',
      homeDir: linuxHome,
      env: { XDG_CONFIG_HOME: '/xdg/cfg' },
    }),
    join('/xdg/cfg', 'Antigravity')
  );

  // Desktop Log Dirs & Files: macOS MUST check ~/Library/Logs/Antigravity BEFORE Application Support/.../logs (#94)
  const macLogDirs = getAntigravityDesktopLogDirs({
    platform: 'darwin',
    homeDir: macHome,
    env: {},
    includeLegacyGemini: true,
  });
  assert.deepEqual(macLogDirs, [
    join(macHome, 'Library', 'Logs', 'Antigravity'),
    join(macHome, 'Library', 'Application Support', 'Antigravity', 'logs'),
    join(macHome, '.gemini', 'antigravity', 'logs'),
  ]);

  const macLogFiles = getAntigravityDesktopLogFiles({
    platform: 'darwin',
    homeDir: macHome,
    env: {},
  });
  assert.deepEqual(macLogFiles, [
    join(macHome, 'Library', 'Logs', 'Antigravity', 'language_server.log'),
    join(macHome, 'Library', 'Application Support', 'Antigravity', 'logs', 'language_server.log'),
  ]);

  assert.deepEqual(
    getAntigravityDesktopLogDirs({
      platform: 'win32',
      homeDir: winHome,
      env: { APPDATA: 'D:\\Roaming', LOCALAPPDATA: 'D:\\Local', ANTIGRAVITY_GEMINI_DIR: 'D:\\Gem' },
      includeLocalAppData: true,
      includeLegacyGemini: true,
    }),
    [
      join('D:\\Roaming', 'Antigravity', 'logs'),
      join('D:\\Local', 'Antigravity', 'logs'),
      join('D:\\Gem', 'antigravity', 'logs'),
    ]
  );

  assert.deepEqual(
    getAntigravityDesktopLogFiles({
      platform: 'linux',
      homeDir: linuxHome,
      env: { XDG_CONFIG_HOME: '/xdg/cfg' },
    }),
    [join('/xdg/cfg', 'Antigravity', 'logs', 'language_server.log')]
  );

  // app_storage.json candidates
  assert.deepEqual(
    getAntigravityAppStoragePaths({
      platform: 'darwin',
      homeDir: macHome,
      env: { ANTIGRAVITY_USER_DATA_DIR: '/custom/user-data' },
    }),
    [
      join('/custom/user-data', 'app_storage.json'),
      join(macHome, 'Library', 'Application Support', 'Antigravity', 'app_storage.json'),
      join(macHome, 'Library', 'Application Support', 'Antigravity IDE', 'app_storage.json'),
    ]
  );
  assert.deepEqual(
    getAntigravityAppStoragePaths({
      platform: 'linux',
      homeDir: linuxHome,
      env: {},
      wslMode: true,
      wslWindowsAppDataPosix: '/mnt/c/Users/Alice/AppData/Roaming/',
    }),
    [
      '/mnt/c/Users/Alice/AppData/Roaming/Antigravity/app_storage.json',
      '/mnt/c/Users/Alice/AppData/Roaming/Antigravity IDE/app_storage.json',
      join(linuxHome, '.config', 'Antigravity', 'app_storage.json'),
      join(linuxHome, '.config', 'antigravity', 'app_storage.json'),
      join(linuxHome, '.config', 'Antigravity IDE', 'app_storage.json'),
    ]
  );

  // DevToolsActivePort static candidates
  assert.deepEqual(
    getAntigravityDevToolsPortPaths({
      platform: 'darwin',
      homeDir: macHome,
      env: { VSCODE_PORTABLE: '/opt/portable' },
    }),
    [
      join(macHome, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'),
      join(macHome, 'Library', 'Application Support', 'Antigravity IDE', 'DevToolsActivePort'),
      join(macHome, 'Library', 'Application Support', 'antigravity', 'DevToolsActivePort'),
      join(macHome, 'Library', 'Application Support', 'antigravity-ide', 'DevToolsActivePort'),
      join(macHome, '.config', 'Antigravity', 'DevToolsActivePort'),
      join(macHome, '.config', 'Antigravity IDE', 'DevToolsActivePort'),
      join('/opt/portable', 'user-data', 'DevToolsActivePort'),
    ]
  );

  // Vault base directory + Gemini dir override
  assert.equal(
    getUsageMonitorVaultBaseDir({ platform: 'darwin', homeDir: macHome, env: {} }),
    join(macHome, 'Library', 'Application Support', 'AntigravityUsageMonitor')
  );
  assert.equal(
    getUsageMonitorVaultBaseDir({
      platform: 'win32',
      homeDir: winHome,
      env: { LOCALAPPDATA: 'D:\\Local' },
    }),
    join('D:\\Local', 'AntigravityUsageMonitor')
  );
  assert.equal(
    getUsageMonitorVaultBaseDir({
      platform: 'linux',
      homeDir: linuxHome,
      env: { XDG_DATA_HOME: '/xdg/data' },
    }),
    join('/xdg/data', 'AntigravityUsageMonitor')
  );
  assert.equal(
    getUsageMonitorVaultBaseDir({
      platform: 'darwin',
      homeDir: macHome,
      env: { USAGE_MONITOR_VAULT_DIR: '/custom/vault' },
    }),
    '/custom/vault'
  );
  assert.equal(
    resolveAntigravityGeminiDir({ homeDir: macHome, env: {} }),
    join(macHome, '.gemini')
  );
});

test('detectUpstreamCloudCodeUrl prioritizes macOS ~/Library/Logs/Antigravity and falls back to Application Support logs', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ag-ccproxy-darwin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const macLogsDir = join(root, 'Library', 'Logs', 'Antigravity');
  const legacyLogsDir = join(root, 'Library', 'Application Support', 'Antigravity', 'logs');
  mkdirSync(legacyLogsDir, { recursive: true });
  writeFileSync(
    join(legacyLogsDir, 'language_server.log'),
    'INFO upstream=https://legacy-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels\n',
    'utf8'
  );

  // 1. Legacy fallback when ~/Library/Logs/Antigravity does not exist yet
  assert.equal(
    detectUpstreamCloudCodeUrl({
      env: { ANTIGRAVITY_GEMINI_DIR: join(root, '.gemini') },
      platform: 'darwin',
      homeDir: root,
    }),
    'https://legacy-cloudcode-pa.googleapis.com'
  );

  // 2. Primary ~/Library/Logs/Antigravity wins once present
  mkdirSync(macLogsDir, { recursive: true });
  writeFileSync(
    join(macLogsDir, 'language_server.log'),
    'INFO upstream=https://autopush-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels\n',
    'utf8'
  );
  assert.equal(
    detectUpstreamCloudCodeUrl({
      env: { ANTIGRAVITY_GEMINI_DIR: join(root, '.gemini') },
      platform: 'darwin',
      homeDir: root,
    }),
    'https://autopush-cloudcode-pa.googleapis.com'
  );
});

test('isDirectEntryScript resolves Windows junctions, symlinks, casing, extended prefixes, and fallback chains (#112)', () => {
  const linkPath =
    'C:\\Users\\Alice\\.gemini\\config\\plugins\\usage-monitor\\sidecars\\panel\\mcp-entry.mjs';
  const realPath =
    'E:\\Antigravity-data\\gemini\\config\\plugins\\usage-monitor\\sidecars\\panel\\mcp-entry.mjs';

  // 1. Windows junction + extended \\?\ prefix + drive/directory case mismatch via realpathSync.native
  const nativeMap = new Map([
    [linkPath.toLowerCase(), `\\\\?\\${realPath}`],
    [realPath.toLowerCase(), realPath.toLowerCase()],
  ]);
  const realpathWithNative = (p) => {
    throw new Error(`fallback should not be called for ${p}`);
  };
  realpathWithNative.native = (p) => {
    const hit = nativeMap.get(String(p).replace(/\//g, '\\').toLowerCase());
    if (!hit) throw new Error('ENOENT');
    return hit;
  };
  assert.equal(
    isDirectEntryScript(realPath, linkPath, {
      platform: 'win32',
      realpathSyncFn: realpathWithNative,
    }),
    true
  );
  assert.equal(
    canonicalizeEntryPointPath('\\\\?\\UNC\\Fileserver\\Share\\Plugin\\mcp-entry.mjs', {
      platform: 'win32',
      realpathSyncFn: () => {
        throw new Error('ENOENT');
      },
      resolveFn: (p) => p,
    }),
    '\\\\fileserver\\share\\plugin\\mcp-entry.mjs'
  );

  // 2. Fallback from throwing realpathSync.native -> realpathSync -> resolve
  const fallbackRealpath = (p) => (p.includes('link') ? '/real/plugin/mcp-entry.mjs' : p);
  fallbackRealpath.native = () => {
    throw new Error('ENOSYS');
  };
  assert.equal(
    isDirectEntryScript(
      '/real/plugin/mcp-entry.mjs',
      '/home/alice/.gemini/link/mcp-entry.mjs',
      {
        platform: 'linux',
        realpathSyncFn: fallbackRealpath,
      }
    ),
    true
  );
  // Real file:// URL input is converted via fileURLToPath before canonicalization
  const selfModulePath = fileURLToPath(import.meta.url);
  assert.equal(
    isDirectEntryScript(import.meta.url, selfModulePath),
    true
  );
  if (process.platform === 'win32') {
    assert.equal(
      isDirectEntryScript(import.meta.url, selfModulePath.toLowerCase().replace(/\\/g, '/')),
      true
    );
  }
  // POSIX remains case-sensitive
  assert.equal(
    isDirectEntryScript(
      '/real/plugin/mcp-entry.mjs',
      '/real/plugin/MCP-ENTRY.mjs',
      {
        platform: 'linux',
        realpathSyncFn: (p) => p,
      }
    ),
    false
  );

  // 3. Mismatch stays silent by default and logs only when USAGE_MONITOR_DEBUG_ENTRY=1
  const debugLogs = [];
  assert.equal(
    isDirectEntryScript('/real/plugin/mcp-entry.mjs', '/real/plugin/test.mjs', {
      platform: 'linux',
      realpathSyncFn: (p) => p,
      env: {},
      logError: (msg) => debugLogs.push(msg),
    }),
    false
  );
  assert.equal(debugLogs.length, 0);

  assert.equal(
    isDirectEntryScript('/real/plugin/mcp-entry.mjs', '/real/plugin/test.mjs', {
      platform: 'linux',
      realpathSyncFn: (p) => p,
      env: { USAGE_MONITOR_DEBUG_ENTRY: '1' },
      logError: (msg) => debugLogs.push(msg),
    }),
    false
  );
  assert.equal(debugLogs.length, 1);
  assert.match(debugLogs[0], /Entry guard skipped/);

  // 4. Empty argv1 or invalid URL never throws
  assert.equal(isDirectEntryScript('/real/plugin/mcp-entry.mjs', ''), false);
  assert.equal(isDirectEntryScript('file://[invalid', '/real/plugin/mcp-entry.mjs'), false);
});

test('runtime entrypoints execute reliably when launched through a directory junction / symlink (#112)', async (t) => {
  const panelDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const repoRoot = resolve(panelDir, '..', '..');
  const scratchRoot = mkdtempSync(join(tmpdir(), 'ag-um-link-entry-'));
  const linkedRepo = join(scratchRoot, 'usage-monitor-link');
  symlinkSync(repoRoot, linkedRepo, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => {
    try {
      if (process.platform === 'win32') {
        rmdirSync(linkedRepo);
      } else {
        unlinkSync(linkedRepo);
      }
    } catch {
      // ignore if already removed
    }
    rmSync(scratchRoot, { recursive: true, force: true });
  });

  // 1. mcp-entry.mjs via junction/symlink responds to initialize + tools/list instead of exiting with EOF
  const linkedMcpEntry = join(linkedRepo, 'sidecars', 'panel', 'mcp-entry.mjs');
  const child = spawn(process.execPath, [linkedMcpEntry], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
    },
  });

  const stdoutMessages = [];
  let stdoutBuf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() || '';
    for (const line of lines) {
      if (line.trim()) stdoutMessages.push(JSON.parse(line));
    }
  });

  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'junction-test', version: '1.0' } },
    })}\n`
  );
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);

  const deadline = Date.now() + 4000;
  while (stdoutMessages.length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const exitCode = await new Promise((resolveExit) => {
    child.once('exit', (code) => resolveExit(code));
    child.stdin.end();
  });

  assert.equal(stdoutMessages.length, 2, 'mcp-entry via junction/symlink must answer initialize and tools/list');
  assert.equal(stdoutMessages[0].result?.serverInfo?.name, 'usage-monitor-host');
  assert.deepEqual(stdoutMessages[1].result, { tools: [] });
  assert.equal(exitCode, 0);

  // 2. cli-statusline.mjs via junction/symlink produces JSON telemetry instead of blank silent exit
  const linkedCliStatus = join(linkedRepo, 'sidecars', 'panel', 'cli-statusline.mjs');
  const cliRes = spawnSync(process.execPath, [linkedCliStatus, '--json'], {
    input: '{}',
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
      ANTIGRAVITY_GEMINI_DIR: join(scratchRoot, 'empty-gemini'),
      USAGE_MONITOR_DATA_DIR: join(scratchRoot, 'empty-data'),
    },
  });
  assert.equal(cliRes.status, 0);
  const parsedCli = JSON.parse(String(cliRes.stdout || '').trim());
  assert.equal(typeof parsedCli, 'object');
  assert.equal(typeof parsedCli?.timestamp, 'string');
  assert.ok(
    parsedCli && 'hasTelemetry' in parsedCli && 'quotas' in parsedCli,
    'cli-statusline via junction/symlink must emit structured JSON'
  );

  // 3. standalone.mjs and bridge-daemon.mjs via junction/symlink enter CLI entrypoint (--help)
  for (const relEntry of ['standalone.mjs', 'bridge-daemon.mjs']) {
    const linkedScript = join(linkedRepo, 'sidecars', 'panel', relEntry);
    const helpRes = spawnSync(process.execPath, [linkedScript, '--help'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    assert.equal(helpRes.status, 0, `${relEntry} --help via junction/symlink exits cleanly`);
    assert.match(
      String(helpRes.stdout || ''),
      /standalone\.mjs/i,
      `${relEntry} --help via junction/symlink prints CLI usage`
    );
  }
});
