import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { backendHarness } from './backend-harness.mjs';
import { createMockDom } from './mock-dom.mjs';

import {
  DEFAULT_NETWORK_PROXY_BYPASS,
  DEFAULT_NETWORK_PROXY_MODE,
  formatNetworkProxyHost,
  isNetworkProxyFeatureActive,
  isNetworkProxyGateOpen,
  isValidNetworkProxyBypass,
  maskNetworkProxyUrl,
  normalizeNetworkProxyAutoRelaunch,
  normalizeNetworkProxyBypass,
  normalizeNetworkProxyMode,
  normalizeNetworkProxyUrl,
} from '../shared/settings-normalization.mjs';

import { normalizeFullSettings } from '../backend/settings/schema.mjs';

import {
  NETWORK_PROXY_MANAGED_ENV_KEY,
  clearOsSystemProxyCache,
  detectOsSystemProxySnapshot,
  detectSystemHttpsProxy,
  getCachedOsSystemProxyUrl,
  normalizeSystemProxyCandidateUrl,
  parseDarwinScutilProxyOutput,
  parseLinuxGsettingsProxyOutput,
  parseWindowsProxyServerValue,
  resolveEffectivePluginProxyUrl,
  shouldNetworkProxyBypassHost,
} from '../backend/proxy/system-proxy.mjs';

import {
  checkNetworkProxyPortOpen,
  openNetworkProxyTunnelSocket,
  probeNetworkProxyDiagnostics,
} from '../backend/proxy/tunnel.mjs';

import {
  applyOrClearManagedProxyEnv,
  buildChromiumProxyArgs,
  buildCliProxyEnvSnippets,
  buildHostLaunchProxyProfile,
  inspectNetworkProxyRuntime,
  mergeGodebugForceHttp1,
} from '../backend/proxy/host-profile.mjs';

import { buildWindowsRelaunchInnerScript } from '../backend/launcher/windows.mjs';
import { triggerDesktopHostRelaunch } from '../backend/launcher/configure.mjs';
import { maybeAutoRelaunchNetworkProxy } from '../backend/api/network-proxy.mjs';
import { runPosixCredentialStore } from '../backend/accounts/vault-store.mjs';
import { createStandaloneWebServer } from '../backend/runtime/standalone-server.mjs';

import {
  buildExportableSettingsJson,
  parseImportedSettingsJson,
} from '../src/core/settingsBackup.js';

function listenEphemeral(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

test('network proxy normalization, password-only auth, CIDR bypass, GODEBUG merge, and settings backup exclusion', () => {
  assert.equal(DEFAULT_NETWORK_PROXY_MODE, 'system');
  assert.equal(normalizeNetworkProxyMode('system'), 'system');
  assert.equal(normalizeNetworkProxyMode('MANUAL'), 'manual');
  assert.equal(normalizeNetworkProxyMode('off'), 'off');
  assert.equal(normalizeNetworkProxyMode(undefined), 'system');
  assert.equal(normalizeNetworkProxyMode('invalid'), 'system');
  assert.equal(normalizeNetworkProxyAutoRelaunch(undefined), false);
  assert.equal(normalizeNetworkProxyAutoRelaunch(true), true);
  assert.equal(normalizeNetworkProxyAutoRelaunch('true'), false);

  const defaults = normalizeFullSettings({});
  assert.equal(defaults.networkProxyMode, 'system');
  assert.equal(defaults.networkProxyAutoRelaunch, false);

  assert.equal(formatNetworkProxyHost('::1'), '[::1]');
  assert.equal(formatNetworkProxyHost('[::1]'), '[::1]');
  assert.equal(formatNetworkProxyHost('127.0.0.1'), '127.0.0.1');

  // Strict explicit-scheme URL normalization for user settings
  assert.equal(normalizeNetworkProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(normalizeNetworkProxyUrl('SOCKS5://127.0.0.1:7891/'), 'socks5://127.0.0.1:7891');
  assert.equal(normalizeNetworkProxyUrl('http://user:pass@127.0.0.1:8080'), 'http://user:pass@127.0.0.1:8080');
  // Password-only credentials preserved and masked properly
  assert.equal(normalizeNetworkProxyUrl('http://:onlypass@127.0.0.1:8080'), 'http://:onlypass@127.0.0.1:8080');
  assert.equal(maskNetworkProxyUrl('http://:onlypass@127.0.0.1:8080'), 'http://***@127.0.0.1:8080');
  assert.equal(normalizeNetworkProxyUrl('http://[::1]:7890'), 'http://[::1]:7890');
  assert.equal(normalizeNetworkProxyUrl('127.0.0.1:7890'), '');
  assert.equal(normalizeNetworkProxyUrl('ftp://127.0.0.1:21'), '');
  assert.equal(normalizeNetworkProxyUrl('http://127.0.0.1:7890;whoami'), '');
  assert.equal(normalizeNetworkProxyUrl('http://127.0.0.1:7890/path'), '');

  // OS candidate parser tolerates bare host:port & socks://
  assert.equal(normalizeSystemProxyCandidateUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(normalizeSystemProxyCandidateUrl('socks://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');

  assert.equal(maskNetworkProxyUrl('http://alice:secret@127.0.0.1:7890'), 'http://***@127.0.0.1:7890');
  assert.equal(maskNetworkProxyUrl('socks5://127.0.0.1:7891'), 'socks5://127.0.0.1:7891');

  assert.equal(normalizeNetworkProxyBypass(''), DEFAULT_NETWORK_PROXY_BYPASS);
  assert.equal(
    normalizeNetworkProxyBypass('*.corp.local, 10.0.0.0/8, localhost'),
    'localhost,127.0.0.1,::1,*.corp.local,10.0.0.0/8'
  );
  assert.equal(isValidNetworkProxyBypass('localhost,*.corp.local'), true);
  assert.equal(isValidNetworkProxyBypass('localhost,"bad;entry"'), false);
  // Unsafe shell/quote characters fall back safely to loopback defaults
  assert.equal(normalizeNetworkProxyBypass('localhost,"bad;entry"'), DEFAULT_NETWORK_PROXY_BYPASS);

  const normalizedBypass = normalizeNetworkProxyBypass('*.corp.local, 10.0.0.0/8');
  assert.equal(shouldNetworkProxyBypassHost('localhost', normalizedBypass), true);
  assert.equal(shouldNetworkProxyBypassHost('127.0.0.1', normalizedBypass), true);
  assert.equal(shouldNetworkProxyBypassHost('::1', normalizedBypass), true);
  assert.equal(shouldNetworkProxyBypassHost('10.24.0.5', normalizedBypass), true);
  assert.equal(shouldNetworkProxyBypassHost('11.24.0.5', normalizedBypass), false);
  assert.equal(shouldNetworkProxyBypassHost('api.corp.local', 'localhost,.corp.local'), true);
  assert.equal(shouldNetworkProxyBypassHost('daily-cloudcode-pa.googleapis.com', 'localhost,.corp.local'), false);

  // Token-safe GODEBUG merging preserves pre-existing flags
  assert.equal(mergeGodebugForceHttp1('netdns=go', true), 'netdns=go,http2client=0');
  assert.equal(mergeGodebugForceHttp1('netdns=go,http2client=0', true), 'netdns=go,http2client=0');
  assert.equal(mergeGodebugForceHttp1('netdns=go,http2client=0', false), 'netdns=go');
  assert.equal(mergeGodebugForceHttp1('http2client=0', false), '');

  // Application Proxy is a regular setting (works regardless of developerModeEnabled)
  const regularEnabled = normalizeFullSettings({
    developerModeEnabled: false,
    networkProxyMode: 'manual',
    networkProxyUrl: 'http://127.0.0.1:7890',
    networkProxyBypass: 'localhost,*.internal',
    networkProxyForceHttp1: true,
  });
  assert.equal(isNetworkProxyGateOpen(regularEnabled), true);
  assert.equal(isNetworkProxyFeatureActive(regularEnabled), true);
  assert.equal(regularEnabled.networkProxyMode, 'manual');
  assert.equal(regularEnabled.networkProxyUrl, 'http://127.0.0.1:7890');
  assert.equal(regularEnabled.networkProxyForceHttp1, true);

  const unlocked = normalizeFullSettings({
    developerModeEnabled: true,
    networkProxyMode: 'manual',
    networkProxyUrl: 'http://127.0.0.1:7890',
  });
  assert.equal(isNetworkProxyGateOpen(unlocked), true);
  assert.equal(isNetworkProxyFeatureActive(unlocked), true);
  assert.equal(unlocked.networkProxyMode, 'manual');

  // Portable settings backup intentionally excludes machine-local proxy fields
  const exportedJson = buildExportableSettingsJson({ ...unlocked, networkProxyAutoRelaunch: true });
  assert.equal(exportedJson.includes('networkProxyMode'), false);
  assert.equal(exportedJson.includes('networkProxyUrl'), false);
  assert.equal(exportedJson.includes('networkProxyAutoRelaunch'), false);
  const imported = parseImportedSettingsJson(
    JSON.stringify({
      version: 1,
      settings: {
        language: 'zh-CN',
        networkProxyMode: 'manual',
        networkProxyUrl: 'http://127.0.0.1:7890',
        networkProxyAutoRelaunch: true,
      },
    })
  );
  assert.equal(imported.ok, true);
  assert.equal('networkProxyMode' in imported.patch, false);
  assert.equal('networkProxyUrl' in imported.patch, false);
  assert.equal('networkProxyAutoRelaunch' in imported.patch, false);
});

test('OS system proxy parsers (Win/macOS/Linux @as []), hashed specKey, managed env anti-pollution, and runtime state machine', async () => {
  // Windows ProxyServer registry parser
  assert.equal(parseWindowsProxyServerValue('127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(
    parseWindowsProxyServerValue('http=127.0.0.1:7890;https=127.0.0.1:7891'),
    'http://127.0.0.1:7891'
  );
  assert.equal(parseWindowsProxyServerValue('socks=127.0.0.1:10808'), 'socks5://127.0.0.1:10808');

  // macOS scutil --proxy parser returns { url, bypass }
  const macOut = [
    '<dictionary> {',
    '  HTTPEnable : 1',
    '  HTTPPort : 7890',
    '  HTTPProxy : 127.0.0.1',
    '  HTTPSEnable : 1',
    '  HTTPSPort : 7891',
    '  HTTPSProxy : 127.0.0.1',
    '}',
  ].join('\n');
  assert.equal(parseDarwinScutilProxyOutput(macOut).url, 'http://127.0.0.1:7891');
  const macSocksOnly = [
    '<dictionary> {',
    '  HTTPEnable : 0',
    '  HTTPSEnable : 0',
    '  SOCKSEnable : 1',
    '  SOCKSPort : 1080',
    '  SOCKSProxy : 127.0.0.1',
    '}',
  ].join('\n');
  assert.equal(parseDarwinScutilProxyOutput(macSocksOnly).url, 'socks5://127.0.0.1:1080');

  // Linux gsettings list-recursively parser handles GVariant @as [] empty ignore-hosts cleanly
  const linuxGsettings = [
    "org.gnome.system.proxy mode 'manual'",
    'org.gnome.system.proxy ignore-hosts @as []',
    "org.gnome.system.proxy.https host '127.0.0.1'",
    'org.gnome.system.proxy.https port 7890',
  ].join('\n');
  assert.deepEqual(parseLinuxGsettingsProxyOutput(linuxGsettings), {
    url: 'http://127.0.0.1:7890',
    bypass: '',
  });

  // detectOsSystemProxySnapshot AND detectSystemHttpsProxy both ignore our own managed env vars
  clearOsSystemProxyCache();
  const failExecFile = (_cmd, _args, _opts, cb) => cb(new Error('no gsettings'));
  const managedEnv = {
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    [NETWORK_PROXY_MANAGED_ENV_KEY]: 'manual|0123456789abcdef|localhost,127.0.0.1,::1|auto',
  };
  const snapManaged = await detectOsSystemProxySnapshot({
    forceRefresh: true,
    platform: 'linux',
    execFileFn: failExecFile,
    env: managedEnv,
  });
  assert.equal(snapManaged.url, '');
  assert.equal(snapManaged.source, 'none');

  const sysHttpsManaged = await detectSystemHttpsProxy('daily-cloudcode-pa.googleapis.com', {
    platform: 'linux',
    execFileFn: failExecFile,
    env: managedEnv,
  });
  assert.equal(sysHttpsManaged, '');

  const snapExternalEnv = await detectOsSystemProxySnapshot({
    forceRefresh: true,
    platform: 'linux',
    execFileFn: failExecFile,
    env: {
      HTTPS_PROXY: 'http://127.0.0.1:9090',
    },
  });
  assert.equal(snapExternalEnv.url, 'http://127.0.0.1:9090');
  assert.equal(snapExternalEnv.source, 'env');

  // Chromium flags strip credentials, map socks5h -> socks5, and bracket IPv6
  const chromium = buildChromiumProxyArgs('socks5h://alice:pw@[::1]:7891', 'localhost,*.local');
  assert.equal(chromium.server, 'socks5://[::1]:7891');
  assert.deepEqual(chromium.args, [
    '--proxy-server=socks5://[::1]:7891',
    '--proxy-bypass-list=localhost;127.0.0.1;[::1];*.local',
  ]);

  // Host launch profile hashes URL in specKey (zero plaintext credentials) & masks CLI snippets
  const settingsManual = {
    developerModeEnabled: true,
    networkProxyMode: 'manual',
    networkProxyUrl: 'http://alice:supersecret@127.0.0.1:7890',
    networkProxyBypass: 'localhost,*.corp',
    networkProxyForceHttp1: true,
  };
  const profile = buildHostLaunchProxyProfile(settingsManual);
  assert.equal(profile.active, true);
  assert.equal(profile.displayUrl, 'http://***@127.0.0.1:7890');
  assert.equal(profile.specKey.includes('supersecret'), false, 'specKey hashes URL without plaintext secrets');
  assert.equal(profile.envSet.HTTPS_PROXY, 'http://alice:supersecret@127.0.0.1:7890');
  assert.equal(profile.envSet.GODEBUG, 'http2client=0');
  assert.ok(profile.chromiumArgs.includes('--proxy-server=http://127.0.0.1:7890'));
  const snippets = buildCliProxyEnvSnippets(profile);
  assert.equal(snippets.bash.includes('supersecret'), false);
  assert.equal(snippets.powershell.includes('supersecret'), false);
  assert.equal(snippets.bash.includes('http://***@127.0.0.1:7890'), true);
  assert.equal(snippets.powershell.includes('GODEBUG'), true);

  // applyOrClearManagedProxyEnv merges and restores GODEBUG tokens cleanly
  const envTarget = { GODEBUG: 'netdns=go' };
  applyOrClearManagedProxyEnv(envTarget, profile);
  assert.equal(envTarget.GODEBUG, 'netdns=go,http2client=0');
  applyOrClearManagedProxyEnv(
    envTarget,
    { active: false, clearManaged: true },
    { hadManagedInEnv: true }
  );
  assert.equal(envTarget.HTTPS_PROXY, undefined);
  assert.equal(envTarget[NETWORK_PROXY_MANAGED_ENV_KEY], undefined);
  assert.equal(envTarget.GODEBUG, 'netdns=go');

  // Runtime state transitions (including dual plugin & Antigravity host status fields)
  const stNotApplied = inspectNetworkProxyRuntime(settingsManual, { env: {} });
  assert.equal(stNotApplied.state, 'not_applied');
  assert.equal(stNotApplied.mismatch, true);
  assert.equal(stNotApplied.pluginActive, true);
  assert.equal(stNotApplied.pluginUrl, 'http://***@127.0.0.1:7890');
  assert.equal(stNotApplied.pluginSource, 'manual');
  assert.equal(stNotApplied.hostActive, false);
  assert.equal(stNotApplied.hostState, 'pending_relaunch');

  const stActive = inspectNetworkProxyRuntime(settingsManual, {
    env: {
      [NETWORK_PROXY_MANAGED_ENV_KEY]: profile.specKey,
      HTTPS_PROXY: profile.url,
    },
  });
  assert.equal(stActive.state, 'active');
  assert.equal(stActive.mismatch, false);
  assert.equal(stActive.pluginActive, true);
  assert.equal(stActive.hostActive, true);
  assert.equal(stActive.hostUrl, 'http://***@127.0.0.1:7890');
  assert.equal(stActive.hostState, 'active');

  const stChanged = inspectNetworkProxyRuntime(
    { ...settingsManual, networkProxyUrl: 'http://127.0.0.1:7899' },
    {
      env: {
        [NETWORK_PROXY_MANAGED_ENV_KEY]: profile.specKey,
        HTTPS_PROXY: profile.url,
      },
    }
  );
  assert.equal(stChanged.state, 'config_changed');
  assert.equal(stChanged.mismatch, true);
  assert.equal(stChanged.pluginActive, true);
  assert.equal(stChanged.pluginUrl, 'http://127.0.0.1:7899');
  assert.equal(stChanged.hostActive, true);
  assert.equal(stChanged.hostState, 'config_changed');

  const stNeedsRestore = inspectNetworkProxyRuntime(
    { networkProxyMode: 'off' },
    {
      env: {
        [NETWORK_PROXY_MANAGED_ENV_KEY]: profile.specKey,
        HTTPS_PROXY: profile.url,
      },
    }
  );
  assert.equal(stNeedsRestore.state, 'needs_restore');
  assert.equal(stNeedsRestore.mismatch, true);
  assert.equal(stNeedsRestore.pluginActive, false);
  assert.equal(stNeedsRestore.hostActive, true);
  assert.equal(stNeedsRestore.hostState, 'needs_restore');

  const stRemote = inspectNetworkProxyRuntime(settingsManual, { isRemote: true, env: {} });
  assert.equal(stRemote.state, 'unsupported_remote');
  assert.equal(stRemote.hostState, 'unsupported_remote');
  assert.equal(stRemote.supported, false);

  // Plugin effective proxy precedence: manual overrides OS; loopback bypassed; off ignores our stale managed env
  assert.equal(
    await resolveEffectivePluginProxyUrl('daily-cloudcode-pa.googleapis.com', {
      settings: settingsManual,
      platform: 'linux',
      execFileFn: failExecFile,
      env: { HTTPS_PROXY: 'http://127.0.0.1:1080' },
    }),
    'http://alice:supersecret@127.0.0.1:7890'
  );
  assert.equal(
    await resolveEffectivePluginProxyUrl('127.0.0.1', {
      settings: settingsManual,
      platform: 'linux',
      execFileFn: failExecFile,
      env: { HTTPS_PROXY: 'http://127.0.0.1:1080' },
    }),
    ''
  );
  assert.equal(
    await resolveEffectivePluginProxyUrl('daily-cloudcode-pa.googleapis.com', {
      settings: { developerModeEnabled: false, networkProxyMode: 'off' },
      platform: 'linux',
      execFileFn: failExecFile,
      env: managedEnv,
    }),
    ''
  );
});

test('getCachedOsSystemProxyUrl preserves last-known OS proxy across 15s TTL via SWR, ignores transient reg errors, and clears on real ProxyEnable=0', async () => {
  clearOsSystemProxyCache();
  const realDateNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;

  let queryCount = 0;
  let nextRegResponse = {
    err: null,
    stdout: '    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:10808\r\n',
  };
  const mockRegExec = (_cmd, _args, _opts, cb) => {
    queryCount += 1;
    const snap = nextRegResponse;
    queueMicrotask(() => cb(snap.err, snap.stdout));
  };

  try {
    // 1. Initial OS probe populates cache
    const initial = await detectOsSystemProxySnapshot({
      platform: 'win32',
      env: {},
      execFileFn: mockRegExec,
      forceRefresh: true,
      writeSharedCache: true,
    });
    assert.equal(initial.url, 'http://127.0.0.1:10808');
    assert.equal(queryCount, 1);

    // 2. Advance clock past 15s TTL -> SWR returns stale URL immediately (NO flicker to '') & refreshes in background
    fakeNow += 20_000;
    const staleHit = getCachedOsSystemProxyUrl('win32', {
      env: {},
      triggerRefresh: true,
      execFileFn: mockRegExec,
      writeSharedCache: true,
    });
    assert.equal(staleHit, 'http://127.0.0.1:10808');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(queryCount, 2);
    assert.equal(getCachedOsSystemProxyUrl('win32', { env: {} }), 'http://127.0.0.1:10808');

    // 3. Transient OS subprocess error on background refresh does NOT wipe last-known proxy
    fakeNow += 20_000;
    nextRegResponse = { err: new Error('ETIMEDOUT'), stdout: '' };
    assert.equal(
      getCachedOsSystemProxyUrl('win32', {
        env: {},
        triggerRefresh: true,
        execFileFn: mockRegExec,
        writeSharedCache: true,
      }),
      'http://127.0.0.1:10808'
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(queryCount, 3);
    assert.equal(getCachedOsSystemProxyUrl('win32', { env: {} }), 'http://127.0.0.1:10808');

    // 4. Authoritative ProxyEnable=0x0 clears cached URL on next poll
    fakeNow += 20_000;
    nextRegResponse = {
      err: null,
      stdout: '    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:10808\r\n',
    };
    getCachedOsSystemProxyUrl('win32', {
      env: {},
      triggerRefresh: true,
      execFileFn: mockRegExec,
      writeSharedCache: true,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(queryCount, 4);
    assert.equal(getCachedOsSystemProxyUrl('win32', { env: {} }), '');

    // 5. External env fallback works while plugin-managed env stays ignored
    assert.equal(
      getCachedOsSystemProxyUrl('win32', { env: { HTTPS_PROXY: 'http://127.0.0.1:9090' } }),
      'http://127.0.0.1:9090'
    );
    assert.equal(
      getCachedOsSystemProxyUrl('win32', {
        env: {
          HTTPS_PROXY: 'http://127.0.0.1:9090',
          [NETWORK_PROXY_MANAGED_ENV_KEY]: 'manual|abc|localhost,127.0.0.1,::1|auto',
        },
      }),
      ''
    );
  } finally {
    Date.now = realDateNow;
    clearOsSystemProxyCache();
  }
});

test('live loopback TCP, HTTP CONNECT (200 & 407), SOCKS5 auth, and clean SOCKS5 timeout without unhandled rejection', async () => {
  // 1. Local echo target server
  const echoServer = net.createServer((sock) => {
    sock.on('error', () => {});
    sock.on('data', (chunk) => sock.write(chunk));
  });
  const echoPort = await listenEphemeral(echoServer);

  // 2. Local HTTP CONNECT proxy
  const seenAuthHeaders = [];
  const httpProxy = net.createServer((client) => {
    client.on('error', () => {});
    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString('latin1');
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      client.removeListener('data', onData);
      const headerText = buf.slice(0, idx);
      const firstLine = headerText.split('\r\n')[0] || '';
      const authLine = headerText
        .split('\r\n')
        .find((l) => l.toLowerCase().startsWith('proxy-authorization:'));
      if (authLine) seenAuthHeaders.push(authLine.trim());
      if (firstLine.includes('require-auth.test')) {
        client.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const match = /^CONNECT\s+([^:\s]+):(\d+)/i.exec(firstLine);
      if (!match) {
        client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      const targetPort = Number(match[2]);
      const upstream = net.connect({ host: '127.0.0.1', port: targetPort }, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        client.pipe(upstream);
        upstream.pipe(client);
      });
      client.on('close', () => upstream.destroy());
      upstream.on('close', () => client.destroy());
      upstream.on('error', () => client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    };
    client.on('data', onData);
  });
  const httpProxyPort = await listenEphemeral(httpProxy);

  // 3. Local SOCKS5 proxy supporting Username/Password auth (method 0x02)
  const socksAuthSeen = [];
  const socksProxy = net.createServer((client) => {
    client.on('error', () => {});
    let stage = 0;
    let acc = Buffer.alloc(0);
    const onData = (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      if (stage === 0) {
        if (acc.length < 2) return;
        const nMethods = acc[1];
        if (acc.length < 2 + nMethods) return;
        const methods = acc.subarray(2, 2 + nMethods);
        acc = acc.subarray(2 + nMethods);
        if (methods.includes(0x02)) {
          stage = 1;
          client.write(Buffer.from([0x05, 0x02]));
        } else {
          stage = 2;
          client.write(Buffer.from([0x05, 0x00]));
        }
      }
      if (stage === 1) {
        if (acc.length < 2) return;
        const uLen = acc[1];
        if (acc.length < 2 + uLen + 1) return;
        const user = acc.subarray(2, 2 + uLen).toString('utf8');
        const pLen = acc[2 + uLen];
        if (acc.length < 2 + uLen + 1 + pLen) return;
        const pass = acc.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
        acc = acc.subarray(3 + uLen + pLen);
        socksAuthSeen.push(`${user}:${pass}`);
        stage = 2;
        client.write(Buffer.from([0x01, 0x00]));
      }
      if (stage === 2) {
        if (acc.length < 4) return;
        const atyp = acc[3];
        let hostLen = 0;
        if (atyp === 0x01) hostLen = 4;
        else if (atyp === 0x03) {
          if (acc.length < 5) return;
          hostLen = 1 + acc[4];
        } else if (atyp === 0x04) hostLen = 16;
        if (acc.length < 4 + hostLen + 2) return;
        const port = acc.readUInt16BE(4 + hostLen);
        client.removeListener('data', onData);
        const upstream = net.connect({ host: '127.0.0.1', port }, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          client.pipe(upstream);
          upstream.pipe(client);
        });
        client.on('close', () => upstream.destroy());
        upstream.on('close', () => client.destroy());
        upstream.on('error', () => client.destroy());
      }
    };
    client.on('data', onData);
  });
  const socksProxyPort = await listenEphemeral(socksProxy);

  // 4. Hanging TCP server to verify SOCKS5 timeout destroys socket with zero unhandled rejections
  let hangClosedCount = 0;
  const hangServer = net.createServer((sock) => {
    sock.on('error', () => {});
    sock.resume();
    sock.once('close', () => {
      hangClosedCount += 1;
    });
  });
  const hangPort = await listenEphemeral(hangServer);

  const closedDummy = net.createServer();
  const closedPort = await listenEphemeral(closedDummy);
  await closeServer(closedDummy);

  const passthroughTls = {
    connect({ socket }) {
      const wrap = new EventEmitter();
      wrap.rawSocket = socket;
      wrap.write = (...args) => socket.write(...args);
      wrap.destroy = () => socket.destroy();
      socket.on('data', (d) => wrap.emit('data', d));
      socket.on('error', (e) => wrap.emit('error', e));
      socket.resume();
      queueMicrotask(() => wrap.emit('secureConnect'));
      return wrap;
    },
  };

  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);

  try {
    const openRes = await checkNetworkProxyPortOpen(`http://127.0.0.1:${httpProxyPort}`, 1500);
    assert.equal(openRes.ok, true);
    assert.equal(openRes.port, httpProxyPort);

    const closedRes = await checkNetworkProxyPortOpen(`http://127.0.0.1:${closedPort}`, 800);
    assert.equal(closedRes.ok, false);

    // HTTP CONNECT with Basic auth
    const httpSock = await openNetworkProxyTunnelSocket(
      { http, https, net, tls: passthroughTls },
      '127.0.0.1',
      echoPort,
      `http://bob:hunter2@127.0.0.1:${httpProxyPort}`,
      { timeoutMs: 2000 }
    );
    const httpEchoed = await new Promise((resolve, reject) => {
      httpSock.once('error', reject);
      httpSock.once('data', (d) => resolve(d.toString('utf8')));
      httpSock.write('ping-http');
    });
    httpSock.destroy();
    assert.equal(httpEchoed, 'ping-http');
    assert.ok(seenAuthHeaders.some((h) => h.includes(Buffer.from('bob:hunter2').toString('base64'))));

    // SOCKS5 with RFC 1929 auth
    const socksSock = await openNetworkProxyTunnelSocket(
      { http, https, net, tls: passthroughTls },
      'echo.local',
      echoPort,
      `socks5://carol:pw99@127.0.0.1:${socksProxyPort}`,
      { timeoutMs: 2000 }
    );
    const socksEchoed = await new Promise((resolve, reject) => {
      socksSock.once('error', reject);
      socksSock.once('data', (d) => resolve(d.toString('utf8')));
      socksSock.write('ping-socks5');
    });
    socksSock.destroy();
    assert.equal(socksEchoed, 'ping-socks5');
    assert.deepEqual(socksAuthSeen, ['carol:pw99']);

    // Two-stage diagnostic probe: HTTP CONNECT 200 OK
    const diagHttpOk = await probeNetworkProxyDiagnostics(`http://127.0.0.1:${httpProxyPort}`, {
      targetHost: '127.0.0.1',
      targetPort: echoPort,
      timeoutMs: 1500,
    });
    assert.equal(diagHttpOk.ok, true);
    assert.equal(diagHttpOk.stage, 'ok');
    assert.equal(diagHttpOk.statusCode, 200);

    // Two-stage diagnostic probe: SOCKS5 OK
    const diagSocksOk = await probeNetworkProxyDiagnostics(
      `socks5://carol:pw99@127.0.0.1:${socksProxyPort}`,
      { targetHost: 'echo.local', targetPort: echoPort, timeoutMs: 1500 }
    );
    assert.equal(diagSocksOk.ok, true);

    // Two-stage diagnostic probe: SOCKS5 timeout cleanly closes socket with zero unhandledRejection
    const diagSocksTimeout = await probeNetworkProxyDiagnostics(`socks5://127.0.0.1:${hangPort}`, {
      targetHost: 'echo.local',
      targetPort: echoPort,
      timeoutMs: 120,
    });
    assert.equal(diagSocksTimeout.ok, false);
    assert.equal(diagSocksTimeout.tcpOk, true);
    assert.equal(diagSocksTimeout.tunnelOk, false);
    assert.equal(diagSocksTimeout.errorCode, 'tunnel_timeout');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(unhandled.length, 0, 'SOCKS5 timeout must never produce unhandledRejection');
    assert.ok(hangClosedCount >= 2, 'Both TCP probe and SOCKS5 timed-out sockets closed cleanly');

    // Two-stage diagnostic probe: HTTP 407
    const diag407 = await probeNetworkProxyDiagnostics(`http://127.0.0.1:${httpProxyPort}`, {
      targetHost: 'require-auth.test',
      targetPort: 443,
      timeoutMs: 1500,
    });
    assert.equal(diag407.ok, false);
    assert.equal(diag407.stage, 'tunnel');
    assert.equal(diag407.tcpOk, true);
    assert.equal(diag407.errorCode, 'auth_required_407');

    // Two-stage diagnostic probe: closed port
    const diagClosed = await probeNetworkProxyDiagnostics(`http://127.0.0.1:${closedPort}`, {
      timeoutMs: 800,
    });
    assert.equal(diagClosed.ok, false);
    assert.equal(diagClosed.stage, 'tcp');
    assert.equal(diagClosed.tcpOk, false);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await Promise.all([
      closeServer(echoServer),
      closeServer(httpProxy),
      closeServer(socksProxy),
      closeServer(hangServer),
    ]);
  }
});

test('desktop relaunch & POSIX account switch forward/inject/clear proxy profile safely across platforms', async () => {
  const activeProfile = buildHostLaunchProxyProfile({
    developerModeEnabled: true,
    networkProxyMode: 'manual',
    networkProxyUrl: 'http://127.0.0.1:7890',
    networkProxyBypass: 'localhost,*.corp',
    networkProxyForceHttp1: true,
  });

  // 0. POSIX credential store forwards proxyProfile into background switch workerJob (P0 regression)
  let capturedWorkerJob = null;
  const tempPosixHome = fs.mkdtempSync(join(tmpdir(), 'ag-proxy-posix-'));
  try {
    const posixVault = join(tempPosixHome, 'vault.json');
    const posixStatus = join(tempPosixHome, 'status.json');
    const fakeKeychain = new Map();
    const fakeMacSpawn = (_cmd, args, opts = {}) => {
      if (args[0] === 'find-generic-password') {
        const sIdx = args.indexOf('-s');
        const aIdx = args.indexOf('-a');
        const key = `${args[sIdx + 1]}::${args[aIdx + 1]}`;
        if (!fakeKeychain.has(key)) return { status: 44, stdout: '', stderr: '' };
        return { status: 0, stdout: fakeKeychain.get(key), stderr: '' };
      }
      if (args[0] === '-i') {
        const line = String(opts.input || '');
        const sm = /-s\s+"([^"]+)"/.exec(line);
        const am = /-a\s+"([^"]+)"/.exec(line);
        const wm = /-w\s+"([^"]+)"/.exec(line);
        if (sm && am && wm) fakeKeychain.set(`${sm[1]}::${am[1]}`, wm[1]);
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const posixOpts = {
      platform: 'darwin',
      homeDir: tempPosixHome,
      env: {},
      runSpawn: fakeMacSpawn,
      spawnBackgroundWorker: async (job) => {
        capturedWorkerJob = job;
      },
    };
    await runPosixCredentialStore(
      {
        action: 'save',
        email: 'alice@example.com',
        credential: '{"access_token":"tok"}',
        vault: posixVault,
        statusFile: posixStatus,
        fallbacks: [],
      },
      posixOpts
    );
    const switchRes = await runPosixCredentialStore(
      {
        action: 'scheduleSwitch',
        email: 'alice@example.com',
        credential: '{"access_token":"tok"}',
        vaultCredential: '{"access_token":"tok"}',
        expectedCredential: '{"access_token":"tok"}',
        proxyProfile: activeProfile,
        vault: posixVault,
        statusFile: posixStatus,
        fallbacks: [],
      },
      posixOpts
    );
    assert.equal(switchRes.scheduled, true);
    assert.deepEqual(capturedWorkerJob?.proxyProfile, activeProfile);
  } finally {
    fs.rmSync(tempPosixHome, { recursive: true, force: true });
  }

  // 1. Windows PowerShell script generation (active proxy with token-safe GODEBUG merge)
  const winScript = buildWindowsRelaunchInnerScript(
    'C:\\Program Files\\Antigravity\\Antigravity.exe',
    [],
    'desktop',
    { proxyProfile: activeProfile, includeDebugPort: true }
  );
  assert.ok(winScript.includes("$env:HTTPS_PROXY = 'http://127.0.0.1:7890'"));
  assert.ok(winScript.includes("$gdTokens += 'http2client=0'"));
  assert.ok(winScript.includes('--proxy-server=http://127.0.0.1:7890'));
  assert.ok(winScript.includes('--proxy-bypass-list=localhost;127.0.0.1;[::1];*.corp'));
  assert.ok(winScript.includes('$hasProxyEnv = $true'));

  // 2. Windows PowerShell script generation (restore direct)
  const winClearScript = buildWindowsRelaunchInnerScript(
    'C:\\Program Files\\Antigravity\\Antigravity.exe',
    [],
    'desktop',
    { proxyProfile: { active: false, clearManaged: true }, clearManagedProxy: true }
  );
  assert.ok(winClearScript.includes('Remove-Item Env:HTTP_PROXY,Env:HTTPS_PROXY'));
  assert.ok(winClearScript.includes('Env:USAGE_MONITOR_PROXY_SPEC'));

  // On Windows, verify PowerShell AST parses generated scripts AND account-credentials.ps1 cleanly
  if (process.platform === 'win32') {
    const ps1Path = fileURLToPath(new URL('../backend/accounts/account-credentials.ps1', import.meta.url));
    const ps1Source = fs.readFileSync(ps1Path, 'utf8');
    for (const [label, code] of [
      ['winScript', winScript],
      ['winClearScript', winClearScript],
      ['account-credentials.ps1', ps1Source],
    ]) {
      const check = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$err=$null; [void][System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$null, [ref]$err); if ($err.Count -gt 0) { $err | ForEach-Object { Write-Error $_.Message }; exit 1 }',
        ],
        { input: code, encoding: 'utf8', timeout: 8000 }
      );
      assert.equal(check.status, 0, `${label} failed PowerShell AST parse: ${check.stderr}`);
    }
  }

  // 3. macOS relaunch passes proxy config via child env to shell script & uses open -n -a --env
  const macSpawns = [];
  const macRes = await triggerDesktopHostRelaunch({
    platform: 'darwin',
    preferredProduct: 'desktop',
    proxyProfile: activeProfile,
    allowInTest: true,
    env: {},
    existsFn: (p) => String(p).includes('Antigravity.app'),
    spawnFn: (cmd, args, opts) => {
      macSpawns.push({ cmd, args, opts });
      return { unref() {} };
    },
  });
  assert.equal(macRes.ok, true);
  assert.equal(macSpawns.length, 1);
  const macSh = macSpawns[0].args[1];
  assert.ok(macSh.includes('--env "HTTPS_PROXY=$p_url"'));
  assert.ok(macSh.includes('"--proxy-server=$p_chrome"'));
  assert.equal(macSpawns[0].opts.env.AGY_PROXY_URL, 'http://127.0.0.1:7890');
  assert.equal(macSpawns[0].opts.env.AGY_PROXY_FORCE_HTTP1, '1');

  // 4. Linux relaunch exports proxy env + Chromium flags, and strips managed env while preserving user GODEBUG
  const linuxSpawns = [];
  const linuxRes = await triggerDesktopHostRelaunch({
    platform: 'linux',
    preferredProduct: 'desktop',
    proxyProfile: buildHostLaunchProxyProfile({
      developerModeEnabled: true,
      networkProxyMode: 'manual',
      networkProxyUrl: 'socks5://127.0.0.1:1080',
    }),
    allowInTest: true,
    env: {},
    existsFn: (p) => p === '/usr/bin/antigravity',
    spawnFn: (cmd, args, opts) => {
      linuxSpawns.push({ cmd, args, opts });
      return { unref() {} };
    },
  });
  assert.equal(linuxRes.ok, true);
  assert.ok(linuxSpawns[0].args[1].includes('HTTPS_PROXY="$p_url"'));
  assert.equal(linuxSpawns[0].opts.env.AGY_PROXY_URL, 'socks5://127.0.0.1:1080');

  const linuxRestoreSpawns = [];
  const linuxRestore = await triggerDesktopHostRelaunch({
    platform: 'linux',
    preferredProduct: 'desktop',
    proxyProfile: buildHostLaunchProxyProfile({
      developerModeEnabled: true,
      networkProxyMode: 'off',
    }),
    allowInTest: true,
    env: {
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      GODEBUG: 'netdns=go,http2client=0',
      [NETWORK_PROXY_MANAGED_ENV_KEY]: activeProfile.specKey,
    },
    existsFn: (p) => p === '/usr/bin/antigravity',
    spawnFn: (cmd, args, opts) => {
      linuxRestoreSpawns.push({ cmd, args, opts });
      return { unref() {} };
    },
  });
  assert.equal(linuxRestore.ok, true);
  assert.equal(linuxRestoreSpawns[0].opts.env.HTTPS_PROXY, undefined);
  assert.equal(linuxRestoreSpawns[0].opts.env.GODEBUG, 'netdns=go');
  assert.equal(linuxRestoreSpawns[0].opts.env[NETWORK_PROXY_MANAGED_ENV_KEY], undefined);
  assert.equal(linuxRestoreSpawns[0].args[1].includes('--proxy-server='), false);
});

test('backend /api/network-proxy works without dev mode, parses refresh flags, blocks SSRF, validates 400s, and enforces standalone loopback isolation', async () => {
  const h = backendHarness();

  // Regular feature: GET /api/network-proxy defaults to system mode even when developerModeEnabled is false
  const initialGet = await h.executeNetworkProxyGetAction({});
  assert.equal(initialGet.status, 200);
  const initialBody = JSON.parse(initialGet.body);
  assert.equal(initialBody.ok, true);
  assert.equal(initialBody.mode, 'system');
  assert.equal(initialBody.state, 'system_unavailable');
  assert.equal(initialBody.hostState, 'direct');

  // Configure manual proxy pointing to a closed loopback port (without Developer Mode)
  const closedDummy = net.createServer();
  const closedPort = await listenEphemeral(closedDummy);
  await closeServer(closedDummy);

  const saveRes = h.executeSettingsAction({
    developerModeEnabled: false,
    windowMountMode: 'sidebar',
    networkProxyMode: 'manual',
    networkProxyUrl: `http://127.0.0.1:${closedPort}`,
    networkProxyBypass: 'localhost,*.corp',
  });
  assert.equal(saveRes.updated.developerModeEnabled, false);
  assert.equal(saveRes.updated.networkProxyMode, 'manual');

  // Query param refresh='0' vs refresh='1' parsed accurately (P1 regression)
  const seenRefreshFlags = [];
  await h.executeNetworkProxyGetAction(
    { refresh: '0' },
    {
      detectSystemProxyFn: async ({ forceRefresh }) => {
        seenRefreshFlags.push(forceRefresh);
        return '';
      },
    }
  );
  await h.executeNetworkProxyGetAction(
    { refresh: '1' },
    {
      detectSystemProxyFn: async ({ forceRefresh }) => {
        seenRefreshFlags.push(forceRefresh);
        return '';
      },
    }
  );
  assert.deepEqual(seenRefreshFlags, [false, true]);

  // action: 'test' ignores untrusted HTTP body targetHost/targetPort (P0 SSRF regression)
  let capturedProbeOpts = null;
  const testRes = await h.executeNetworkProxyPostAction(
    {
      action: 'test',
      mode: 'manual',
      proxyUrl: 'http://127.0.0.1:7890',
      targetHost: '169.254.169.254',
      targetPort: 80,
    },
    {
      probeProxyFn: async (_url, opts) => {
        capturedProbeOpts = opts;
        return { ok: true, tcpOk: true, tunnelOk: true };
      },
    }
  );
  assert.equal(testRes.status, 200);
  assert.equal(capturedProbeOpts?.targetHost, undefined);
  assert.equal(capturedProbeOpts?.targetPort, undefined);

  // Invalid settingsPatch returns HTTP 400 instead of silently wiping URL/bypass
  const badUrlRes = await h.executeNetworkProxyPostAction({
    action: 'relaunch',
    settingsPatch: { networkProxyUrl: 'ftp://evil:21' },
  });
  assert.equal(badUrlRes.status, 400);
  assert.equal(JSON.parse(badUrlRes.body).errorCode, 'invalid_proxy_url');

  const badBypassRes = await h.executeNetworkProxyPostAction({
    action: 'relaunch',
    settingsPatch: { networkProxyBypass: 'localhost,"bad"' },
  });
  assert.equal(badBypassRes.status, 400);
  assert.equal(JSON.parse(badBypassRes.body).errorCode, 'invalid_proxy_bypass');

  // Relaunch without force is intercepted by the port-reachability guard
  const guardedRelaunch = await h.executeNetworkProxyPostAction(
    { action: 'relaunch' },
    { checkPortFn: checkNetworkProxyPortOpen }
  );
  assert.equal(guardedRelaunch.status, 200);
  const guardedBody = JSON.parse(guardedRelaunch.body);
  assert.equal(guardedBody.ok, false);
  assert.equal(guardedBody.portUnreachable, true);
  assert.equal(guardedBody.port, closedPort);

  // Forced relaunch in sidebar-only mode sets includeDebugPort: false (P1 regression)
  let relaunchArgs = null;
  const forcedRelaunch = await h.executeNetworkProxyPostAction(
    { action: 'relaunch', force: true },
    {
      skipCooldown: true,
      relaunchFn: async (args) => {
        relaunchArgs = args;
        return { ok: true, relaunching: true };
      },
    }
  );
  assert.equal(forcedRelaunch.status, 200);
  assert.equal(relaunchArgs?.includeDebugPort, false);

  // Standalone server enforces loopback-only access for /api/network-proxy & /api/bridge/relaunch
  const srv = createStandaloneWebServer({
    port: 0,
    host: '127.0.0.1',
    token: 'test-token',
    skipStartupDiscovery: true,
    handleApiRequest: async () => ({ status: 200, body: '{"ok":true}' }),
    readAssetFn: async () => 'ok',
  });
  const srvStatus = await srv.start();
  try {
    const loopbackRes = await fetch(`${srvStatus.url}/api/network-proxy`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(loopbackRes.status, 200);
    const standaloneSrc = fs.readFileSync(
      fileURLToPath(new URL('../backend/runtime/standalone-server.mjs', import.meta.url)),
      'utf8'
    );
    assert.ok(standaloneSrc.includes("pathname === '/api/network-proxy'"));
    assert.ok(standaloneSrc.includes("pathname === '/api/bridge/relaunch'"));
    assert.ok(standaloneSrc.includes("typeof data.__networkProxyAction === 'string'"));
    assert.ok(standaloneSrc.includes("typeof data.__bridgeAction === 'string'"));
  } finally {
    await srv.stop();
  }

  // Turning off developerModeEnabled does NOT reset user's regular networkProxyMode setting
  const keepProxy = h.executeSettingsAction({ developerModeEnabled: false });
  assert.equal(keepProxy.updated.networkProxyMode, 'manual');
  const afterDevOffGet = await h.executeNetworkProxyGetAction({});
  assert.equal(afterDevOffGet.status, 200);
});

test('cold-start auto-relaunch respects default-off opt-in, hot-reload guard, port reachability, session dedupe, cooldown, and circuit breaker', async () => {
  const tempDir = fs.mkdtempSync(join(tmpdir(), 'ag-proxy-autorelaunch-'));
  const stateFilePath = join(tempDir, 'network-proxy-relaunch-state.json');
  try {
    let relaunchedCount = 0;
    let lastRelaunchProfile = null;
    const fakeRelaunch = async (args) => {
      relaunchedCount += 1;
      lastRelaunchProfile = args?.proxyProfile || null;
      return { ok: true, relaunching: true };
    };
    const baseEnv = { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42001' };
    const sysSettings = {
      networkProxyMode: 'system',
      networkProxyAutoRelaunch: true,
    };

    // 1. Disabled by default (opt-in = false) -> skips without probing OS or relaunching
    const rDisabled = await maybeAutoRelaunchNetworkProxy({
      settings: { networkProxyMode: 'system', networkProxyAutoRelaunch: false },
      env: baseEnv,
      platform: 'win32',
      isInitialBoot: true,
      stateFilePath,
      now: 1_000_000,
      detectSystemProxyFn: async () => 'http://127.0.0.1:10808',
      checkPortFn: async () => ({ ok: true }),
      relaunchFn: fakeRelaunch,
    });
    assert.equal(rDisabled.relaunched, false);
    assert.equal(rDisabled.reason, 'auto_relaunch_disabled');
    assert.equal(relaunchedCount, 0);

    // 2. Worker hot-reload (isInitialBoot: false) -> never relaunches mid-session
    const rHotReload = await maybeAutoRelaunchNetworkProxy({
      settings: sysSettings,
      env: baseEnv,
      platform: 'win32',
      isInitialBoot: false,
      stateFilePath,
      now: 1_000_000,
      detectSystemProxyFn: async () => 'http://127.0.0.1:10808',
      checkPortFn: async () => ({ ok: true }),
      relaunchFn: fakeRelaunch,
    });
    assert.equal(rHotReload.relaunched, false);
    assert.equal(rHotReload.reason, 'not_initial_boot');

    // 3. SSH remote or test.invalid -> skipped
    const rRemote = await maybeAutoRelaunchNetworkProxy({
      settings: sysSettings,
      env: { ...baseEnv, SSH_CONNECTION: '1.2.3.4 22 5.6.7.8 22' },
      platform: 'linux',
      isInitialBoot: true,
      stateFilePath,
      now: 1_000_000,
      detectSystemProxyFn: async () => 'http://127.0.0.1:10808',
      checkPortFn: async () => ({ ok: true }),
      relaunchFn: fakeRelaunch,
    });
    assert.equal(rRemote.relaunched, false);
    assert.equal(rRemote.reason, 'ssh_remote');

    // 4. Proxy port unreachable -> skips cleanly without burning circuit breaker
    const rUnreach = await maybeAutoRelaunchNetworkProxy({
      settings: sysSettings,
      env: baseEnv,
      platform: 'win32',
      isInitialBoot: true,
      stateFilePath,
      now: 1_000_000,
      detectSystemProxyFn: async () => 'http://127.0.0.1:10808',
      checkPortFn: async () => ({ ok: false, error: 'ECONNREFUSED' }),
      relaunchFn: fakeRelaunch,
    });
    assert.equal(rUnreach.relaunched, false);
    assert.equal(rUnreach.reason, 'proxy_unreachable');
    assert.equal(relaunchedCount, 0);

    // 5. Cold start in system mode with reachable OS proxy -> relaunches once with resolved profile
    const rFirst = await maybeAutoRelaunchNetworkProxy({
      settings: sysSettings,
      env: baseEnv,
      platform: 'win32',
      isInitialBoot: true,
      stateFilePath,
      now: 1_000_000,
      detectSystemProxyFn: async () => 'http://127.0.0.1:10808',
      checkPortFn: async () => ({ ok: true }),
      relaunchFn: fakeRelaunch,
    });
    assert.equal(rFirst.relaunched, true);
    assert.equal(rFirst.reason, 'scheduled');
    assert.equal(relaunchedCount, 1);
    assert.equal(lastRelaunchProfile?.url, 'http://127.0.0.1:10808');

    // 6. Same ANTIGRAVITY_LS_ADDRESS -> blocked by already_attempted_session even after cooldown
    const rSameSession = await maybeAutoRelaunchNetworkProxy({
      settings: sysSettings,
      env: baseEnv,
      platform: 'win32',
      isInitialBoot: true,
      stateFilePath,
      now: 1_500_000,
      detectSystemProxyFn: async () => 'http://127.0.0.1:10808',
      checkPortFn: async () => ({ ok: true }),
      relaunchFn: fakeRelaunch,
    });
    assert.equal(rSameSession.relaunched, false);
    assert.equal(rSameSession.reason, 'already_attempted_session');

    // 7. New LS address within 120s cooldown -> blocked by cooldown
    const rCooldown = await maybeAutoRelaunchNetworkProxy({
      settings: sysSettings,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42002' },
      platform: 'win32',
      isInitialBoot: true,
      stateFilePath,
      now: 1_060_000,
      detectSystemProxyFn: async () => 'http://127.0.0.1:10808',
      checkPortFn: async () => ({ ok: true }),
      relaunchFn: fakeRelaunch,
    });
    assert.equal(rCooldown.relaunched, false);
    assert.equal(rCooldown.reason, 'cooldown');

    // 8. Second attempt after cooldown succeeds -> 3rd consecutive attempt trips circuit_open
    const rSecond = await maybeAutoRelaunchNetworkProxy({
      settings: sysSettings,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42003' },
      platform: 'win32',
      isInitialBoot: true,
      stateFilePath,
      now: 1_200_000,
      detectSystemProxyFn: async () => 'http://127.0.0.1:10808',
      checkPortFn: async () => ({ ok: true }),
      relaunchFn: fakeRelaunch,
    });
    assert.equal(rSecond.relaunched, true);
    assert.equal(relaunchedCount, 2);

    const rCircuitOpen = await maybeAutoRelaunchNetworkProxy({
      settings: sysSettings,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42004' },
      platform: 'win32',
      isInitialBoot: true,
      stateFilePath,
      now: 1_500_000,
      detectSystemProxyFn: async () => 'http://127.0.0.1:10808',
      checkPortFn: async () => ({ ok: true }),
      relaunchFn: fakeRelaunch,
    });
    assert.equal(rCircuitOpen.relaunched, false);
    assert.equal(rCircuitOpen.reason, 'circuit_open');
    assert.equal(relaunchedCount, 2);

    // 9. Observing an active managed proxy resets circuit breaker so future cold starts work again
    const activeProfile = buildHostLaunchProxyProfile(sysSettings, {
      systemProxyUrl: 'http://127.0.0.1:10808',
    });
    const rActive = await maybeAutoRelaunchNetworkProxy({
      settings: sysSettings,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42005',
        HTTPS_PROXY: activeProfile.url,
        [NETWORK_PROXY_MANAGED_ENV_KEY]: activeProfile.specKey,
      },
      platform: 'win32',
      isInitialBoot: true,
      stateFilePath,
      now: 1_600_000,
      detectSystemProxyFn: async () => 'http://127.0.0.1:10808',
      checkPortFn: async () => ({ ok: true }),
      relaunchFn: fakeRelaunch,
    });
    assert.equal(rActive.relaunched, false);
    assert.equal(rActive.reason, 'active');

    const rAfterReset = await maybeAutoRelaunchNetworkProxy({
      settings: sysSettings,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42006' },
      platform: 'win32',
      isInitialBoot: true,
      stateFilePath,
      now: 1_800_000,
      detectSystemProxyFn: async () => 'http://127.0.0.1:10808',
      checkPortFn: async () => ({ ok: true }),
      relaunchFn: fakeRelaunch,
    });
    assert.equal(rAfterReset.relaunched, true);
    assert.equal(relaunchedCount, 3);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('SettingsOtherTab & NetworkProxyCard sit above Runtime Settings, show dual plugin/host pills without system-row bloat, and handle edits safely', async () => {
  const { document } = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  const savedPatches = [];
  const fetchHits = [];
  let simulateCooldown429 = false;

  globalThis.document = document;
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    fetchHits.push(`${method} ${u.replace(/^https?:\/\/[^/]+/, '')}`);
    if (u.includes('/api/settings') && method === 'POST') {
      const patch = JSON.parse(init.body || '{}');
      savedPatches.push(patch);
      return { ok: true, status: 200, json: async () => ({ ...patch }) };
    }
    if (u.includes('/api/network-proxy') && method === 'POST' && simulateCooldown429) {
      return {
        ok: false,
        status: 429,
        json: async () => ({ ok: false, error: 'relaunch_cooldown', errorCode: 'relaunch_cooldown' }),
      };
    }
    if (u.includes('/api/network-proxy') && method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          supported: true,
          canRelaunch: true,
          mode: 'off',
          state: 'disabled',
          configuredUrl: '',
          systemProxyDetected: '',
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  try {
    const [{ setI18nLanguage }, { telemetryStore }, { SettingsOtherTab }] = await Promise.all([
      import('../src/i18n/index.js'),
      import('../src/store/telemetryState.js'),
      import('../src/views/settings/SettingsOtherTab.js'),
    ]);
    setI18nLanguage('zh-CN');
    const tab = SettingsOtherTab({ onLayoutChange: () => {} });
    const proxyCard = tab.refs.networkProxyCard;
    assert.ok(proxyCard);

    // Mounted directly above Runtime Settings (index 1, right after Model Display)
    const children = tab.el.children;
    const proxyIdx = children.indexOf(proxyCard.el);
    assert.equal(proxyIdx, 1);
    assert.ok(children[proxyIdx + 1].textContent.includes('运行设置'));
    assert.equal(proxyCard.el.querySelector('.proxy-system-row'), null, 'No redundant system proxy row');
    assert.equal(proxyCard.refs.copyCliBtn, undefined, 'No redundant Copy CLI button');
    assert.equal(proxyCard.el.querySelector('.panel-title').textContent.trim(), '应用代理');

    // Always visible even when developerModeEnabled is false
    tab.refs.renderSettings(
      { developerModeEnabled: false, riskyFeaturesEnabled: false, networkProxyMode: 'off' },
      [],
      { state: 'active' },
      'win32',
      null,
      null,
      {
        supported: true,
        canRelaunch: true,
        state: 'disabled',
        pluginActive: false,
        pluginUrl: '',
        hostActive: false,
        hostState: 'direct',
      }
    );
    assert.equal(proxyCard.el.hasAttribute('hidden'), false);
    assert.equal(tab.refs.baselinePanel.hasAttribute('hidden'), true);
    assert.ok(proxyCard.refs.pluginPillEl.textContent.includes('插件未代理'));
    assert.ok(proxyCard.refs.hostPillEl.textContent.includes('Antigravity 未代理'));

    // Dual status pills reflect plugin active vs Antigravity active independently
    tab.refs.renderSettings(
      { developerModeEnabled: false, networkProxyMode: 'system' },
      [],
      { state: 'active' },
      'win32',
      null,
      null,
      {
        supported: true,
        canRelaunch: true,
        state: 'not_applied',
        configuredUrl: 'http://127.0.0.1:10808',
        pluginActive: true,
        pluginUrl: 'http://127.0.0.1:10808',
        hostActive: false,
        hostState: 'pending_relaunch',
      }
    );
    assert.equal(proxyCard.refs.pluginPillEl.classList.contains('is-active'), true);
    assert.ok(proxyCard.refs.pluginPillEl.textContent.includes('插件已代理：http://127.0.0.1:10808'));
    assert.equal(proxyCard.refs.hostPillEl.classList.contains('is-warn'), true);
    assert.ok(proxyCard.refs.hostPillEl.textContent.includes('Antigravity 待重启生效'));
    assert.equal(proxyCard.refs.statusBannerEl.hasAttribute('hidden'), true, 'No redundant banner on not_applied');

    tab.refs.renderSettings(
      { developerModeEnabled: false, networkProxyMode: 'system' },
      [],
      { state: 'active' },
      'win32',
      null,
      null,
      {
        supported: true,
        canRelaunch: true,
        state: 'active',
        activeUrl: 'http://127.0.0.1:10808',
        pluginActive: true,
        pluginUrl: 'http://127.0.0.1:10808',
        hostActive: true,
        hostUrl: 'http://127.0.0.1:10808',
        hostState: 'active',
      }
    );
    assert.equal(proxyCard.refs.hostPillEl.classList.contains('is-active'), true);
    assert.ok(proxyCard.refs.hostPillEl.textContent.includes('Antigravity 已代理：http://127.0.0.1:10808'));
    assert.equal(proxyCard.refs.statusBannerEl.hasAttribute('hidden'), true, 'No duplicate banner when healthy');
    assert.equal(proxyCard.refs.applyBtn.hasAttribute('hidden'), true, 'Hide relaunch CTA once host proxy is already active and synced');

    // Mismatched config brings the relaunch CTA back immediately
    tab.refs.renderSettings(
      { developerModeEnabled: false, networkProxyMode: 'system', networkProxyForceHttp1: true },
      [],
      { state: 'active' },
      'win32',
      null,
      null,
      {
        supported: true,
        canRelaunch: true,
        state: 'mismatch',
        mismatch: true,
        activeUrl: 'http://127.0.0.1:10808',
        pluginActive: true,
        pluginUrl: 'http://127.0.0.1:10808',
        hostActive: true,
        hostUrl: 'http://127.0.0.1:10808',
        hostState: 'config_changed',
      }
    );
    assert.equal(proxyCard.refs.applyBtn.hasAttribute('hidden'), false, 'Show relaunch CTA when saved proxy config diverges from running host');

    // Restore synced active state before testing auto-relaunch toggle
    tab.refs.renderSettings(
      { developerModeEnabled: false, networkProxyMode: 'system', networkProxyForceHttp1: false },
      [],
      { state: 'active' },
      'win32',
      null,
      null,
      {
        supported: true,
        canRelaunch: true,
        state: 'active',
        activeUrl: 'http://127.0.0.1:10808',
        pluginActive: true,
        pluginUrl: 'http://127.0.0.1:10808',
        hostActive: true,
        hostUrl: 'http://127.0.0.1:10808',
        hostState: 'active',
      }
    );
    assert.equal(proxyCard.refs.applyBtn.hasAttribute('hidden'), true);

    // Auto-relaunch toggle defaults to off and persists immediately on click
    const autoOnBtn = proxyCard.refs.autoRelaunchToggle.el.querySelectorAll('button')[0];
    assert.equal(autoOnBtn.getAttribute('aria-pressed'), 'false');
    savedPatches.length = 0;
    autoOnBtn.dispatchEvent({ type: 'click', target: autoOnBtn, stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(savedPatches, [{ networkProxyAutoRelaunch: true }]);

    // Reset back to off before testing manual draft preservation across polls
    tab.refs.renderSettings(
      { developerModeEnabled: false, networkProxyMode: 'off' },
      [],
      { state: 'active' },
      'win32',
      null,
      null,
      { supported: true, canRelaunch: true, state: 'disabled', pluginActive: false, hostActive: false, hostState: 'direct' }
    );

    // P0 #2 regression: switching to Manual survives subsequent 2s telemetry poll reporting networkProxyMode='off'
    const manualSegBtn = proxyCard.refs.modeSwitch.el.querySelectorAll('button')[2];
    manualSegBtn.dispatchEvent({ type: 'click', target: manualSegBtn, stopPropagation() {} });
    tab.refs.renderSettings({ developerModeEnabled: true, networkProxyMode: 'off' });
    assert.equal(
      proxyCard.refs.hostInput.parentNode.parentNode.hasAttribute('hidden'),
      false,
      'Manual inputs stay open across telemetry polls before saving'
    );

    // P1 #9 regression: mid-keystroke input '127.0.0.1:7' is NOT hijacked
    proxyCard.refs.hostInput.value = '127.0.0.1:7';
    proxyCard.refs.hostInput.dispatchEvent({ type: 'input' });
    assert.equal(proxyCard.refs.hostInput.value, '127.0.0.1:7');
    assert.equal(proxyCard.refs.portInput.value, '');

    // P0 #5 + P1 #9: paste splits credentials/host/port, masks preview, and editing host clears stale draftAuth
    let prevented = false;
    proxyCard.refs.hostInput.dispatchEvent({
      type: 'paste',
      clipboardData: { getData: () => 'socks5://alice:topsecret@127.0.0.1:7891' },
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(proxyCard.refs.hostInput.value, '127.0.0.1');
    assert.equal(proxyCard.refs.portInput.value, '7891');
    const previewEl = proxyCard.el.querySelector('.proxy-url-preview');
    assert.equal(previewEl.textContent, 'socks5://***@127.0.0.1:7891');
    assert.equal(proxyCard.refs.clearAuthBtn.hasAttribute('hidden'), false);

    // Editing host to proxyB.local MUST wipe stale draftAuth so proxyA's secret never leaks!
    proxyCard.refs.hostInput.value = 'proxyB.local';
    proxyCard.refs.hostInput.dispatchEvent({ type: 'input' });
    assert.equal(proxyCard.refs.clearAuthBtn.hasAttribute('hidden'), true);
    assert.equal(previewEl.textContent, 'socks5://proxyB.local:7891');

    // Paste IPv6 [::1]:7890 keeps current SOCKS5 protocol, and :80/:443 default ports populate cleanly
    proxyCard.refs.hostInput.dispatchEvent({
      type: 'paste',
      clipboardData: { getData: () => '[::1]:7890' },
      preventDefault() {},
    });
    assert.equal(proxyCard.refs.hostInput.value, '::1');
    assert.equal(proxyCard.refs.portInput.value, '7890');
    assert.equal(previewEl.textContent, 'socks5://[::1]:7890');

    proxyCard.refs.hostInput.dispatchEvent({
      type: 'paste',
      clipboardData: { getData: () => 'https://proxy.corp:443' },
      preventDefault() {},
    });
    assert.equal(proxyCard.refs.hostInput.value, 'proxy.corp');
    assert.equal(proxyCard.refs.portInput.value, '443');

    // P2 #22: invalid bypass disables Save and shows error hint only while invalid
    const bypassHintEl = proxyCard.refs.bypassInput.parentNode.querySelector('.settings-hint-text');
    assert.equal(bypassHintEl.hasAttribute('hidden'), true, 'Bypass hint stays hidden when valid');
    proxyCard.refs.bypassInput.value = 'localhost,"bad"';
    proxyCard.refs.bypassInput.dispatchEvent({ type: 'input' });
    assert.equal(proxyCard.refs.saveBtn.hasAttribute('disabled'), true);
    assert.equal(bypassHintEl.hasAttribute('hidden'), false, 'Invalid bypass reveals error hint');
    proxyCard.refs.bypassInput.value = 'localhost,127.0.0.1,::1';
    proxyCard.refs.bypassInput.dispatchEvent({ type: 'input' });
    assert.equal(proxyCard.refs.saveBtn.hasAttribute('disabled'), false);
    assert.equal(bypassHintEl.hasAttribute('hidden'), true, 'Valid bypass hides hint again');

    // P1 #10: HTTP 429 cooldown from /api/network-proxy does NOT replay POST /api/settings & shows localized text
    telemetryStore.setState({ telemetry: { runningConversations: [] } });
    savedPatches.length = 0;
    fetchHits.length = 0;
    simulateCooldown429 = true;
    proxyCard.refs.applyBtn.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(
      fetchHits.filter((h) => h === 'POST /api/network-proxy').length,
      1,
      'Relaunch posts once to /api/network-proxy'
    );
    assert.equal(
      savedPatches.some((p) => p.__networkProxyAction),
      false,
      'HTTP 429 must not replay __networkProxyAction via /api/settings'
    );
    assert.ok(proxyCard.refs.headerStatusEl.textContent.includes('刚刚已触发过重启'));
    assert.equal(proxyCard.refs.headerStatusEl.classList.contains('is-warn'), true);
    assert.equal(proxyCard.refs.feedbackBoxEl.hasAttribute('hidden'), true, 'Non-confirm feedback stays inline in header row');

    // needs_restore shows warning pill + Restore Direct banner while keeping card controls accessible
    tab.refs.renderSettings(
      { developerModeEnabled: false, networkProxyMode: 'off' },
      [],
      { state: 'active' },
      'win32',
      null,
      null,
      {
        supported: true,
        canRelaunch: true,
        state: 'needs_restore',
        pluginActive: false,
        hostActive: true,
        hostState: 'needs_restore',
      }
    );
    assert.equal(proxyCard.el.hasAttribute('hidden'), false);
    assert.equal(proxyCard.refs.restoreDirectBtn.hasAttribute('hidden'), false);
    assert.equal(proxyCard.refs.hostPillEl.classList.contains('is-warn'), true);
    assert.ok(proxyCard.refs.hostPillEl.textContent.includes('Antigravity 仍带代理'));

    // Once host restarts to direct (state='disabled'), restore banner hides while card stays visible as a regular setting
    tab.refs.renderSettings(
      { developerModeEnabled: false, networkProxyMode: 'off' },
      [],
      { state: 'active' },
      'win32',
      null,
      null,
      {
        supported: true,
        canRelaunch: true,
        state: 'disabled',
        pluginActive: false,
        hostActive: false,
        hostState: 'direct',
      }
    );
    assert.equal(proxyCard.el.hasAttribute('hidden'), false);
    assert.equal(proxyCard.refs.statusBannerEl.hasAttribute('hidden'), true);
    assert.ok(proxyCard.refs.hostPillEl.textContent.includes('Antigravity 未代理'));

    tab.destroy();
  } finally {
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    globalThis.fetch = origFetch;
  }
});

test('proxy host relaunch locks to current host product (never hijacked by bridge targetProduct=ide when Desktop is running)', async () => {
  const { detectCurrentAntigravityHostProduct } = await import(
    '../shared/window-bridge-protocol.mjs'
  );
  assert.equal(
    detectCurrentAntigravityHostProduct('https://127.0.0.1:41234/c/587a41c4-601e-4c2c-8de4-e058316d5d14'),
    'desktop'
  );
  assert.equal(
    detectCurrentAntigravityHostProduct(
      'vscode-file://vscode-app/c:/Users/Admin/AppData/Local/Programs/Antigravity%20IDE/resources/app/out/vs/code/electron-browser/workbench/workbench.html'
    ),
    'ide'
  );
  assert.equal(
    detectCurrentAntigravityHostProduct(
      'vscode-file://vscode-app/c:/Program%20Files/Microsoft%20VS%20Code/resources/app/out/vs/code/electron-browser/workbench/workbench.html'
    ),
    'auto'
  );
  assert.equal(detectCurrentAntigravityHostProduct('blob:http://localhost:29230/uuid-1'), 'auto');
  assert.equal(detectCurrentAntigravityHostProduct('http://127.0.0.1:38080/'), 'auto');

  const tempDir = fs.mkdtempSync(join(tmpdir(), 'agy-proxy-host-detect-'));
  try {
    const desktopRoot = join(tempDir, 'Antigravity');
    const desktopExe = join(desktopRoot, 'Antigravity.exe');
    const desktopBinDir = join(desktopRoot, 'resources', 'bin');
    const desktopLs = join(desktopBinDir, 'language_server.exe');
    fs.mkdirSync(desktopBinDir, { recursive: true });
    fs.writeFileSync(desktopExe, 'stub');
    fs.writeFileSync(desktopLs, 'stub');

    const ideRoot = join(tempDir, 'Antigravity IDE');
    const ideExe = join(ideRoot, 'Antigravity IDE.exe');
    const ideBinDir = join(ideRoot, 'resources', 'bin');
    const ideLs = join(ideBinDir, 'language_server.exe');
    fs.mkdirSync(ideBinDir, { recursive: true });
    fs.writeFileSync(ideExe, 'stub');
    fs.writeFileSync(ideLs, 'stub');

    const { executeNetworkProxyPostAction, maybeAutoRelaunchNetworkProxy } = await import(
      '../backend/api/network-proxy.mjs'
    );
    const captured = [];
    const fakeRelaunch = async (args) => {
      captured.push(args);
      return { ok: true, relaunching: true, product: args.preferredProduct };
    };

    const rDesktop = await maybeAutoRelaunchNetworkProxy({
      settings: {
        networkProxyMode: 'system',
        networkProxyAutoRelaunch: true,
        networkProxyUrl: '',
        networkProxyBypass: 'localhost,127.0.0.1,::1',
        networkProxyForceHttp1: false,
      },
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:43001',
        ANTIGRAVITY_AGENTAPI_EXE: desktopLs,
      },
      platform: 'win32',
      isInitialBoot: true,
      stateFilePath: join(tempDir, 'state-desktop.json'),
      now: 1_000_000,
      detectSystemProxyFn: async () => 'http://127.0.0.1:10808',
      checkPortFn: async () => ({ ok: true }),
      relaunchFn: fakeRelaunch,
    });
    assert.equal(rDesktop.relaunched, true);
    assert.equal(captured[0].preferredProduct, 'desktop');

    const rIde = await maybeAutoRelaunchNetworkProxy({
      settings: {
        networkProxyMode: 'system',
        networkProxyAutoRelaunch: true,
        networkProxyUrl: '',
        networkProxyBypass: 'localhost,127.0.0.1,::1',
        networkProxyForceHttp1: false,
      },
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:43002',
        ANTIGRAVITY_AGENTAPI_EXE: ideLs,
      },
      platform: 'win32',
      isInitialBoot: true,
      stateFilePath: join(tempDir, 'state-ide.json'),
      now: 1_000_000,
      detectSystemProxyFn: async () => 'http://127.0.0.1:10808',
      checkPortFn: async () => ({ ok: true }),
      relaunchFn: fakeRelaunch,
    });
    assert.equal(rIde.relaunched, true);
    assert.equal(captured[1].preferredProduct, 'ide');

    // Manual relaunch action with no product field respects Desktop env hint instead of stale bridge targetProduct
    const manualRes = await executeNetworkProxyPostAction(
      { action: 'relaunch', force: true },
      {
        platform: 'win32',
        env: {
          ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:43003',
          ANTIGRAVITY_AGENTAPI_EXE: desktopLs,
        },
        stateFilePath: join(tempDir, 'state-manual.json'),
        skipCooldown: true,
        detectSystemProxyFn: async () => 'http://127.0.0.1:10808',
        checkPortFn: async () => ({ ok: true }),
        relaunchFn: fakeRelaunch,
      }
    );
    assert.equal(manualRes.status, 200);
    assert.equal(captured[2].preferredProduct, 'desktop');

    // Explicit product from overlay window wins over env hint
    const explicitRes = await executeNetworkProxyPostAction(
      { action: 'relaunch', force: true, product: 'ide' },
      {
        platform: 'win32',
        env: {
          ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:43004',
          ANTIGRAVITY_AGENTAPI_EXE: desktopLs,
        },
        stateFilePath: join(tempDir, 'state-explicit.json'),
        skipCooldown: true,
        detectSystemProxyFn: async () => 'http://127.0.0.1:10808',
        checkPortFn: async () => ({ ok: true }),
        relaunchFn: fakeRelaunch,
      }
    );
    assert.equal(explicitRes.status, 200);
    assert.equal(captured[3].preferredProduct, 'ide');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
