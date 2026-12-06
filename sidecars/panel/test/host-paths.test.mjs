import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getAntigravityAppStoragePaths,
  getAntigravityDesktopAppDataDir,
  getAntigravityDesktopLogDirs,
  getAntigravityDesktopLogFiles,
  getAntigravityDevToolsPortPaths,
  getUsageMonitorVaultBaseDir,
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
