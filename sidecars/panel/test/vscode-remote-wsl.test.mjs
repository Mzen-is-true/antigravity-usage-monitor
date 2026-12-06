/**
 * @fileoverview Issue #110 回归测试：VS Code Remote-WSL 标识解析、安全校验、Windows 发现门控、
 * `wsl.exe` 探针与回环握手协调、端口冲突隔离及桥接端到端挂载。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createWindowBridgeController } from '../backend/bridge/controller.mjs';
import { classifyWindowTargetEndpoint } from '../backend/bridge/targets.mjs';
import {
  hasVsCodeAntigravitySupport,
  hasVsCodeRemoteWslExtension,
  resolveVsCodeDevToolsPortCandidates,
} from '../backend/host/vscode-support.mjs';
import { ensureVsCodeRemoteDebuggingArgv } from '../backend/launcher/ide-argv.mjs';
import { createIdeRemoteSshCoordinator } from '../backend/remote/ide-ssh.mjs';
import { buildWslProbeCommandArgs } from '../backend/remote/ssh-probe.mjs';
import {
  clearRemoteEndpointRegistry,
  getRegisteredRemoteEndpoint,
} from '../backend/upstream/endpoints.mjs';
import { parseIdeRemoteAuthority, parseIdeWslAuthority } from '../shared/workspace-uri.mjs';

test('parseIdeWslAuthority and buildWslProbeCommandArgs parse valid WSL authorities and reject injection payloads', () => {
  const plain = parseIdeWslAuthority('wsl+Ubuntu-24.04');
  assert.deepEqual(plain, {
    isWslRemote: true,
    rawAuthority: 'wsl+Ubuntu-24.04',
    distro: 'Ubuntu-24.04',
    stableHostKey: 'wsl:ubuntu-24.04',
    displayLabel: 'WSL: Ubuntu-24.04',
  });
  assert.deepEqual(buildWslProbeCommandArgs(plain), ['-d', 'Ubuntu-24.04', '--', 'sh', '-s']);

  // Percent-encoded and vscode-remote:// URIs
  assert.equal(parseIdeWslAuthority('wsl%2BUbuntu-24.04').distro, 'Ubuntu-24.04');
  assert.equal(
    parseIdeWslAuthority('vscode-remote://wsl+Debian/home/dev/project').stableHostKey,
    'wsl:debian'
  );
  assert.equal(
    parseIdeWslAuthority('vscode-remote://wsl%2BUbuntu_22.04/home/dev/app').distro,
    'Ubuntu_22.04'
  );

  // Hex-encoded JSON payload
  const hexJson = Buffer.from(JSON.stringify({ distro: 'Arch.Linux' }), 'utf8').toString('hex');
  assert.equal(parseIdeWslAuthority(`wsl+${hexJson}`).distro, 'Arch.Linux');

  // parseIdeRemoteAuthority must continue rejecting wsl+ as non-SSH
  assert.equal(parseIdeRemoteAuthority('wsl+Ubuntu-24.04').isSshRemote, false);

  // Security / injection rejections
  for (const bad of [
    '',
    'ssh-remote+prod-box',
    'dev-container+abc',
    'wsl+',
    'wsl+-evil',
    'wsl+--exec',
    'wsl+Ubuntu;rm -rf /',
    'wsl+Ubuntu 24',
    'wsl+../escape',
    'wsl+Ubuntu$(id)',
  ]) {
    const parsed = parseIdeWslAuthority(bad);
    assert.equal(parsed.isWslRemote, false, `must reject: ${bad}`);
  }
  assert.equal(buildWslProbeCommandArgs({ isWslRemote: true, distro: '-bad' }), null);
  assert.equal(buildWslProbeCommandArgs({ isWslRemote: false, distro: 'Ubuntu' }), null);
});

test('Windows VS Code support detection includes ms-vscode-remote.remote-wsl and respects platform/toggle', () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'um-vscode-wsl-ext-'));
  try {
    mkdirSync(join(tmpHome, '.vscode', 'extensions', 'ms-vscode-remote.remote-wsl-0.88.5'), {
      recursive: true,
    });
    writeFileSync(join(tmpHome, '.vscode', 'argv.json'), '{\n  "locale": "zh-cn"\n}\n');

    assert.equal(hasVsCodeRemoteWslExtension(join(tmpHome, '.vscode')), true);
    assert.equal(
      hasVsCodeAntigravitySupport(join(tmpHome, '.vscode'), {}, tmpHome, null, {
        platform: 'win32',
        enableRemoteSsh: true,
      }),
      true
    );
    // Disabled remote toggle -> not supported
    assert.equal(
      hasVsCodeAntigravitySupport(join(tmpHome, '.vscode'), {}, tmpHome, null, {
        platform: 'win32',
        enableRemoteSsh: false,
      }),
      false
    );
    // Non-Windows platforms ignore remote-wsl
    assert.equal(
      hasVsCodeAntigravitySupport(join(tmpHome, '.vscode'), {}, tmpHome, null, {
        platform: 'linux',
        enableRemoteSsh: true,
      }),
      false
    );

    const winPorts = resolveVsCodeDevToolsPortCandidates(
      { APPDATA: join(tmpHome, 'AppData', 'Roaming'), LOCALAPPDATA: join(tmpHome, 'AppData', 'Local') },
      'win32',
      tmpHome,
      null,
      { enableRemoteSsh: true }
    );
    assert.ok(winPorts.some((p) => p.endsWith('DevToolsActivePort')));

    const argvRes = ensureVsCodeRemoteDebuggingArgv({
      env: {},
      homeDir: tmpHome,
      platform: 'win32',
      enabled: true,
      enableRemoteSsh: true,
    });
    assert.equal(argvRes.updated, true);
    const updatedArgv = readFileSync(join(tmpHome, '.vscode', 'argv.json'), 'utf8');
    assert.match(updatedArgv, /"remote-debugging-port" \/\* Added by Antigravity Usage Monitor \*\/: "0"/);
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('classifyWindowTargetEndpoint classifies Remote-WSL on win32 and respects platform/toggle/other non-SSH schemes', () => {
  const vsCodeUrl =
    'vscode-file://vscode-app/c:/Users/dev/AppData/Local/Programs/Microsoft%20VS%20Code/resources/app/out/vs/code/electron-browser/workbench/workbench.html';

  const byAuthority = classifyWindowTargetEndpoint({
    target: { isIdeWorkbench: true, isVsCodeHost: true, url: vsCodeUrl, title: 'app - Visual Studio Code' },
    probedInfo: { ideRemoteAuthority: 'wsl+Ubuntu-24.04', ideFolderUri: 'vscode-remote://wsl+Ubuntu-24.04/home/dev/app' },
    enableRemoteSsh: true,
    platform: 'win32',
  });
  assert.equal(byAuthority.isRemote, true);
  assert.equal(byAuthority.isIdeRemoteSsh, true);
  assert.equal(byAuthority.isIdeRemoteWsl, true);
  assert.equal(byAuthority.stableHostKey, 'wsl:ubuntu-24.04');
  assert.equal(byAuthority.hostLabel, 'WSL: Ubuntu-24.04');

  const byTitle = classifyWindowTargetEndpoint({
    target: {
      isIdeWorkbench: true,
      isVsCodeHost: true,
      url: vsCodeUrl,
      title: 'app [WSL: Debian] - Visual Studio Code',
    },
    probedInfo: {},
    enableRemoteSsh: true,
    platform: 'win32',
  });
  assert.equal(byTitle.isRemote, true);
  assert.equal(byTitle.isIdeRemoteWsl, true);
  assert.equal(byTitle.stableHostKey, 'wsl:debian');

  const byChatAuthority = classifyWindowTargetEndpoint({
    target: {
      isIdeWorkbench: true,
      isVsCodeHost: true,
      url: vsCodeUrl,
      title: 'Visual Studio Code',
      ideChatTargets: [
        {
          origin: 'http://127.0.0.1:54321',
          remoteKind: 'wsl',
          remoteAuthority: 'wsl+Ubuntu-24.04',
        },
      ],
    },
    probedInfo: {},
    enableRemoteSsh: true,
    platform: 'win32',
  });
  assert.equal(byChatAuthority.isRemote, true);
  assert.equal(byChatAuthority.isIdeRemoteWsl, true);
  assert.equal(byChatAuthority.stableHostKey, 'wsl:ubuntu-24.04');

  // Disabled toggle or non-win32 -> non-remote skip
  const disabledWsl = classifyWindowTargetEndpoint({
    target: { isIdeWorkbench: true, isVsCodeHost: true, url: vsCodeUrl, title: 'app [WSL: Ubuntu-24.04]' },
    probedInfo: { ideRemoteAuthority: 'wsl+Ubuntu-24.04' },
    enableRemoteSsh: false,
    platform: 'win32',
  });
  assert.equal(disabledWsl.isRemote, false);
  assert.equal(disabledWsl.isNonSshRemote, true);

  const nonWinWsl = classifyWindowTargetEndpoint({
    target: { isIdeWorkbench: true, isVsCodeHost: true, url: vsCodeUrl, title: 'app [WSL: Ubuntu-24.04]' },
    probedInfo: { ideRemoteAuthority: 'wsl+Ubuntu-24.04' },
    enableRemoteSsh: true,
    platform: 'darwin',
  });
  assert.equal(nonWinWsl.isRemote, false);
  assert.equal(nonWinWsl.isNonSshRemote, true);

  // Dev Container / Codespaces still rejected on win32
  const devContainer = classifyWindowTargetEndpoint({
    target: { isIdeWorkbench: true, isVsCodeHost: true, url: vsCodeUrl, title: 'app [Dev Container: node]' },
    probedInfo: { ideRemoteAuthority: 'dev-container+abc' },
    enableRemoteSsh: true,
    platform: 'win32',
  });
  assert.equal(devContainer.isRemote, false);
  assert.equal(devContainer.isNonSshRemote, true);
});

test('createIdeRemoteSshCoordinator probes WSL via wsl.exe without SSH tunnels, prefers forwardedOrigins, and avoids local Hub port collisions', async () => {
  const probedArgs = [];
  let tunnelOpened = 0;
  const handshakes = [];

  const coord = createIdeRemoteSshCoordinator({
    allowInTest: true,
    execWslProbeFn: async (args) => {
      probedArgs.push(args);
      const distro = args[1];
      if (distro === 'Plain-Alpine') {
        return [
          '===UM_DAEMON_JSON===',
          '===UM_CAPABILITIES===',
          'hasCli=0',
          'hasCliPlugin=0',
          'hasVsCodeExt=0',
        ].join('\n');
      }
      if (distro === 'Cli-Debian') {
        return [
          '===UM_DAEMON_JSON===',
          JSON.stringify({ pid: 201, httpPort: 42100, csrfToken: '' }),
          JSON.stringify({ pid: 202, httpPort: 45123, csrfToken: 'wsl-cli-tok' }),
          '===UM_CAPABILITIES===',
          'hasCli=1',
          'hasCliPlugin=1',
          'hasVsCodeExt=0',
        ].join('\n');
      }
      return [
        '===UM_DAEMON_JSON===',
        JSON.stringify({ pid: 101, httpPort: 43210, csrfToken: 'wsl-ext-tok' }),
        '===UM_CAPABILITIES===',
        'hasCli=1',
        'hasCliPlugin=1',
        'hasVsCodeExt=1',
      ].join('\n');
    },
    openTunnelFn: async () => {
      tunnelOpened += 1;
      throw new Error('WSL must never open an SSH tunnel');
    },
    handshakeFn: async (origin, token) => {
      handshakes.push({ origin, token });
      if (origin === 'http://127.0.0.1:54321' && token === 'wsl-ext-tok') return true;
      if (origin === 'http://127.0.0.1:45123' && token === 'wsl-cli-tok') return true;
      return false;
    },
  });

  try {
    // 1. Tier 1a forwarded origin handshake for WSL extension window
    const extRes = await coord.resolveEndpointConnection({
      parsedAuthority: parseIdeWslAuthority('wsl+Ubuntu-24.04'),
      forwardedOrigins: ['http://127.0.0.1:54321'],
      requireCapabilities: false,
    });
    assert.equal(extRes.ok, true);
    assert.equal(extRes.mode, 'forwarded');
    assert.equal(extRes.baseUrl, 'http://127.0.0.1:54321');
    assert.equal(extRes.csrfToken, 'wsl-ext-tok');
    assert.deepEqual(probedArgs[0], ['-d', 'Ubuntu-24.04', '--', 'sh', '-s']);

    // 2. Tier 1b direct WSL loopback handshake for CLI-only distro, skipping colliding Windows localHubPort 42100 with empty token
    const cliRes = await coord.resolveEndpointConnection({
      parsedAuthority: parseIdeWslAuthority('wsl+Cli-Debian'),
      forwardedOrigins: [],
      requireCapabilities: true,
      localHubPorts: new Set([42100]),
      localHubTokens: new Set(['win-local-tok']),
    });
    assert.equal(cliRes.ok, true);
    assert.equal(cliRes.mode, 'wsl-loopback');
    assert.equal(cliRes.baseUrl, 'http://127.0.0.1:45123');
    assert.equal(cliRes.csrfToken, 'wsl-cli-tok');
    assert.equal(
      handshakes.some((h) => h.origin.includes(':42100')),
      false,
      'must skip tokenless port colliding with Windows local Hub'
    );

    // 3. Plain WSL distro without extension or CLI plugin -> rejected by capabilities gate
    const plainRes = await coord.resolveEndpointConnection({
      parsedAuthority: parseIdeWslAuthority('wsl+Plain-Alpine'),
      forwardedOrigins: [],
      requireCapabilities: true,
    });
    assert.equal(plainRes.ok, false);
    assert.equal(plainRes.reason, 'no_remote_plugin');
    assert.equal(tunnelOpened, 0);
  } finally {
    coord.disposeAll();
  }
});

test('WindowBridge E2E mounts VS Code Remote-WSL extension & CLI-only windows on isolated endpoints while skipping plain WSL', async () => {
  clearRemoteEndpointRegistry();

  const targets = [
    {
      id: 'page-wsl-ext',
      type: 'page',
      title: 'app.ts — repo [WSL: Ubuntu-24.04]',
      url: `vscode-file://vscode-app/c:/Users/dev/AppData/Local/Programs/Microsoft%20VS%20Code/resources/app/out/vs/code/electron-browser/workbench/workbench.html?config=${encodeURIComponent(
        JSON.stringify({ remoteAuthority: 'wsl+Ubuntu-24.04' })
      )}`,
      webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/wsl-ext',
    },
    {
      id: 'wv-wsl-ext',
      type: 'iframe',
      parentId: 'page-wsl-ext',
      url: 'vscode-webview://1/?extensionId=google.google-antigravity&remoteAuthority=wsl%2BUbuntu-24.04&purpose=webviewView',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/wv-wsl-ext',
    },
    {
      id: 'chat-wsl-ext',
      type: 'iframe',
      parentId: 'wv-wsl-ext',
      url: 'http://127.0.0.1:54111/c/11111111-2222-4333-8444-555555555555?extensionView=true&extensionVariant=vs-code&remoteKind=wsl',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/chat-wsl-ext',
    },
    {
      id: 'page-wsl-cli',
      type: 'page',
      title: 'main.py — cli-proj [WSL: Debian]',
      url: `vscode-file://vscode-app/c:/Users/dev/AppData/Local/Programs/Microsoft%20VS%20Code/resources/app/out/vs/code/electron-browser/workbench/workbench.html?config=${encodeURIComponent(
        JSON.stringify({ remoteAuthority: 'wsl+Debian' })
      )}`,
      webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/wsl-cli',
    },
    {
      id: 'page-wsl-plain',
      type: 'page',
      title: 'notes.md — plain [WSL: Alpine]',
      url: `vscode-file://vscode-app/c:/Users/dev/AppData/Local/Programs/Microsoft%20VS%20Code/resources/app/out/vs/code/electron-browser/workbench/workbench.html?config=${encodeURIComponent(
        JSON.stringify({ remoteAuthority: 'wsl+Alpine' })
      )}`,
      webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/wsl-plain',
    },
  ];

  const cdpSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/json/version') {
      res.end(JSON.stringify({ Browser: 'Electron', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/browser/test' }));
      return;
    }
    res.end(JSON.stringify(targets));
  });
  await new Promise((r) => cdpSrv.listen(0, '127.0.0.1', r));
  const cdpPort = cdpSrv.address().port;

  const injectedRecords = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      this._listeners = {};
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(ev, fn) {
      (this._listeners[ev] ||= []).push(fn);
    }
    _emit(ev, data) {
      for (const fn of this._listeners[ev] || []) fn(data);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      const expr = String(msg?.params?.expression || '');
      const isInject = expr.includes('__MOCK_APP_JS__');
      if (isInject) {
        injectedRecords.push({
          wsUrl: this.url,
          mountComposer: expr.includes('"mountMode":"composer"'),
          mountDual: expr.includes('"mountMode":"dual"'),
          forceTopbar: expr.includes('"forceTopbarMode":true'),
          isRemote: expr.includes('"isRemoteEndpoint":true'),
          extLabel: expr.includes('"endpointLabel":"WSL: Ubuntu-24.04"'),
          cliLabel: expr.includes('"endpointLabel":"WSL: Debian (CLI)"'),
        });
      }
      let val = false;
      if (this.url.includes('chat-wsl-ext') && expr.includes('__APP_CONFIG__')) {
        val = { origin: 'http://127.0.0.1:54111', csrfToken: 'wsl-ext-token', observedCsrfToken: '' };
      } else if (expr.includes('ideRemoteAuthority')) {
        val = { ideRemoteAuthority: '', ideFolderUri: '', title: '', hostTheme: null };
      } else if (isInject) {
        val = {
          alive: true,
          dockKind: expr.includes('"mountMode":"composer"') ? 'composer' : 'ide-titlebar',
          visible: true,
        };
      }
      queueMicrotask(() =>
        this._emit('message', {
          data: JSON.stringify({ id: msg.id, result: { result: { value: val } } }),
        })
      );
    }
    close() {}
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'um-wsl-e2e-'));
  const appDataDir = join(tmpDir, 'AppData', 'Roaming');
  const portFile = join(appDataDir, 'Code', 'DevToolsActivePort');
  mkdirSync(join(appDataDir, 'Code'), { recursive: true });
  mkdirSync(join(tmpDir, '.vscode', 'extensions', 'ms-vscode-remote.remote-wsl-0.88.5'), {
    recursive: true,
  });
  writeFileSync(portFile, `${cdpPort}\n/devtools/browser/test\n`);

  const bridge = createWindowBridgeController({
    platform: 'win32',
    homeDir: tmpDir,
    env: { APPDATA: appDataDir, LOCALAPPDATA: join(tmpDir, 'AppData', 'Local') },
    getSettingsFn: () => ({
      enableWindowOverlay: true,
      windowMountMode: 'sidebar',
      vsCodeMountMode: 'composer',
      enableRemoteSshTelemetry: true,
      autoConfigureLaunch: false,
    }),
    handleApiRequest: async () => ({ status: 200, body: '{}' }),
    getBundleVersionFn: () => 'test-wsl-v1',
    readAssetFn: async (name) => (String(name).endsWith('app.js') ? '/* __MOCK_APP_JS__ */' : '/* css */'),
    WebSocketImpl: FakeWS,
    getLocalHubPortsFn: () => ({ allPorts: new Set(), csrfTokens: new Set() }),
    autoConfigureIdeArgv: false,
    pollIntervalMs: 60000,
    leaseFilePath: '',
    ideRemoteSshOptions: {
      allowInTest: true,
      execWslProbeFn: async (args) => {
        const distro = args[1];
        if (distro === 'Debian') {
          return [
            '===UM_DAEMON_JSON===',
            JSON.stringify({ pid: 301, httpPort: 46789, csrfToken: 'wsl-debian-tok' }),
            '===UM_CAPABILITIES===',
            'hasCli=1',
            'hasCliPlugin=1',
            'hasVsCodeExt=0',
          ].join('\n');
        }
        return [
          '===UM_DAEMON_JSON===',
          '===UM_CAPABILITIES===',
          'hasCli=0',
          'hasCliPlugin=0',
          'hasVsCodeExt=0',
        ].join('\n');
      },
      handshakeFn: async (origin, token) => origin === 'http://127.0.0.1:46789' && token === 'wsl-debian-tok',
      openTunnelFn: async () => {
        throw new Error('WSL E2E must never spawn SSH tunnels');
      },
    },
  });

  try {
    await bridge.syncAllWindows({ forceReinject: false });

    const extInj = injectedRecords.find((r) => r.wsUrl.includes('chat-wsl-ext'));
    assert.ok(extInj, 'WSL extension chat iframe must be injected');
    assert.equal(extInj.mountComposer, true);
    assert.equal(extInj.isRemote, true);
    assert.equal(extInj.extLabel, true);

    const cliInj = injectedRecords.find((r) => r.wsUrl.includes('wsl-cli'));
    assert.ok(cliInj, 'WSL CLI-only window must be injected on Top Bar');
    assert.equal(cliInj.mountDual, true);
    assert.equal(cliInj.forceTopbar, true);
    assert.equal(cliInj.isRemote, true);
    assert.equal(cliInj.cliLabel, true);

    const plainInj = injectedRecords.find((r) => r.wsUrl.includes('wsl-plain'));
    assert.equal(plainInj, undefined, 'Plain WSL window without Antigravity extension or CLI plugin must be skipped');
  } finally {
    await bridge.stop({ disposeWindows: false });
    cdpSrv.close();
    clearRemoteEndpointRegistry();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
