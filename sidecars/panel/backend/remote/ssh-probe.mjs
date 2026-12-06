/** @fileoverview Remote-SSH 探测、能力解析、双协议握手与受管回环隧道。 */

import { parseLinuxProcNetTcpPorts, parseLsArgsFromCommandLine, parseSsListeningPorts } from '../upstream/discovery.mjs';

const IDE_SSH_SECTION_DAEMON = '===UM_DAEMON_JSON===';

const IDE_SSH_SECTION_PS = '===UM_PS===';

const IDE_SSH_SECTION_PROC = '===UM_PROC_FD===';

const IDE_SSH_SECTION_NET = '===UM_PROC_NET===';

const IDE_SSH_SECTION_SS = '===UM_SS===';

const IDE_SSH_SECTION_CAPABILITIES = '===UM_CAPABILITIES===';

export const IDE_SSH_REMOTE_PROBE_SH = [
  `echo "${IDE_SSH_SECTION_DAEMON}"`,
  'for d in "$HOME"/.gemini/*/daemon "$HOME"/.antigravity-ide-server/data/User/globalStorage/*/daemon "$HOME"/.antigravity-ide-server/*/daemon "$HOME"/.vscode-server/data/User/globalStorage/*/daemon "$HOME"/.vscode-server-insiders/data/User/globalStorage/*/daemon; do',
  '  [ -d "$d" ] || continue',
  '  for f in "$d"/hub_*.json "$d"/ls_*.json; do',
  '    [ -f "$f" ] || continue',
  '    cat "$f" 2>/dev/null; printf "\\n"',
  '  done',
  'done',
  `echo "${IDE_SSH_SECTION_PS}"`,
  'uid="$(id -u 2>/dev/null)"',
  'ps -u "$uid" -o pid=,args= 2>/dev/null || ps ax -o pid=,args= 2>/dev/null || true',
  `echo "${IDE_SSH_SECTION_SS}"`,
  'ss -H -lntp 2>/dev/null || true',
  `echo "${IDE_SSH_SECTION_PROC}"`,
  'for p in $(ps -u "$uid" -o pid= 2>/dev/null); do',
  '  [ -d "/proc/$p/fd" ] || continue',
  '  cmd="$(tr "\\0" " " < "/proc/$p/cmdline" 2>/dev/null)"',
  '  case "$cmd" in *agy*|*antigravity*|*language_server*)',
  '    for fd in /proc/"$p"/fd/*; do',
  '      lnk="$(readlink "$fd" 2>/dev/null)"',
  '      case "$lnk" in socket:\\[*\\]) echo "$p $lnk" ;; esac',
  '    done',
  '  ;; esac',
  'done',
  `echo "${IDE_SSH_SECTION_NET}"`,
  'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null || true',
  `echo "${IDE_SSH_SECTION_CAPABILITIES}"`,
  'um_has_cli=0',
  'if command -v agy >/dev/null 2>&1 || [ -x "$HOME/.local/bin/agy" ] || [ -x "$HOME/.gemini/bin/agy" ] || [ -d "$HOME/.gemini/antigravity-cli" ]; then um_has_cli=1; fi',
  'um_has_cli_plugin=0',
  'if [ "$um_has_cli" = "1" ]; then',
  '  if [ -f "$HOME/.gemini/config/plugins/usage-monitor/plugin.json" ] || [ -f "$HOME/.gemini/antigravity-cli/plugins/usage-monitor/plugin.json" ]; then',
  '    um_has_cli_plugin=1',
  '  elif [ -f "$HOME/.gemini/antigravity-cli/settings.json" ]; then',
  '    if command -v node >/dev/null 2>&1; then',
  '      node -e \'try{const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").replace(/^\\uFEFF/,""));const l=s&&s.statusLine;process.exit(l&&typeof l==="object"&&l.enabled!==false&&/cli-statusline\\.mjs|usage-monitor/i.test(String(l.command||""))?0:1)}catch{process.exit(1)}\' "$HOME/.gemini/antigravity-cli/settings.json" 2>/dev/null && um_has_cli_plugin=1',
  '    elif grep -qsE "cli-statusline\\.mjs|usage-monitor" "$HOME/.gemini/antigravity-cli/settings.json" 2>/dev/null && ! grep -qsE \'"enabled"[[:space:]]*:[[:space:]]*false\' "$HOME/.gemini/antigravity-cli/settings.json" 2>/dev/null; then',
  '      um_has_cli_plugin=1',
  '    fi',
  '  fi',
  'fi',
  'um_has_vscode_ext=0',
  'for ext_dir in "$HOME"/.vscode-server/extensions/google.google-antigravity* "$HOME"/.vscode-server-insiders/extensions/google.google-antigravity*; do',
  '  if [ -e "$ext_dir" ]; then um_has_vscode_ext=1; break; fi',
  'done',
  'printf "hasCli=%s\\nhasCliPlugin=%s\\nhasVsCodeExt=%s\\n" "$um_has_cli" "$um_has_cli_plugin" "$um_has_vscode_ext"',
].join('\n');

let ideSshNodeDepsPromise = null;

export async function getIdeSshNodeDeps() {
  if (!ideSshNodeDepsPromise) {
    ideSshNodeDepsPromise = Promise.all([
      import('node:child_process'),
      import('node:net'),
      import('node:http'),
      import('node:https'),
    ]).then(([cpMod, netMod, httpMod, httpsMod]) => ({
      execFile: cpMod.execFile || cpMod.default?.execFile,
      spawn: cpMod.spawn || cpMod.default?.spawn,
      net: netMod.default || netMod,
      http: httpMod.default || httpMod,
      https: httpsMod.default || httpsMod,
    }));
  }
  return ideSshNodeDepsPromise;
}

/**
 * 从可能包含单个多行格式化 JSON、JSON Lines 或多个拼接 JSON 块的远端守护文件输出中提取全部顶层对象。
 *
 * @param {string} rawText
 * @returns {Array<{ pid: number, httpPort: number, httpsPort: number, csrfToken: string }>}
 */
export function parseRemoteDaemonJsonObjects(rawText) {
  const text = String(rawText || '');
  if (!text.trim()) return [];

  const extractedObjects = [];
  let depth = 0;
  let objStart = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) objStart = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && objStart >= 0) {
          const slice = text.slice(objStart, i + 1);
          objStart = -1;
          try {
            const parsed = JSON.parse(slice);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              extractedObjects.push(parsed);
            }
          } catch {
            // 忽略半截写入或损坏的单个 JSON 块
          }
        }
      }
    }
  }

  const results = [];
  const seen = new Set();
  for (const obj of extractedObjects) {
    const pid = Number(obj.pid || obj.processId || 0) || 0;
    const rawHttp = Number(
      obj.httpPort || obj.port || obj.serverPort || obj.backendPort || obj.hubPort || 0
    );
    const rawHttps = Number(obj.httpsPort || obj.httpsServerPort || 0);
    const httpPort = Number.isInteger(rawHttp) && rawHttp > 0 && rawHttp <= 65535 ? rawHttp : 0;
    const httpsPort =
      Number.isInteger(rawHttps) && rawHttps > 0 && rawHttps <= 65535 ? rawHttps : 0;
    const csrfToken = String(obj.csrfToken || obj.csrf_token || '').trim();
    if (!httpPort && !httpsPort && !csrfToken) continue;
    const key = `${pid}:${httpPort}:${httpsPort}:${csrfToken}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ pid, httpPort, httpsPort, csrfToken });
  }
  return results;
}

/**
 * 解析单趟非交互 SSH 探测脚本返回的标准输出，合并守护 JSON 与进程监听端口候选。
 *
 * @param {string} stdoutText
 * @returns {Array<{ pid: number, ports: number[], httpsPorts: number[], csrfToken: string, source: 'daemon'|'proc' }>}
 */
export function parseRemoteProbeStdout(stdoutText) {
  const raw = String(stdoutText || '');
  if (!raw.trim()) return [];

  const markers = [
    IDE_SSH_SECTION_DAEMON,
    IDE_SSH_SECTION_PS,
    IDE_SSH_SECTION_SS,
    IDE_SSH_SECTION_PROC,
    IDE_SSH_SECTION_NET,
    IDE_SSH_SECTION_CAPABILITIES,
  ];
  const sections = new Map();
  let currentMarker = '';
  const bufByMarker = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (markers.includes(trimmed)) {
      currentMarker = trimmed;
      if (!bufByMarker.has(currentMarker)) bufByMarker.set(currentMarker, []);
      continue;
    }
    if (currentMarker) {
      bufByMarker.get(currentMarker).push(line);
    }
  }
  for (const [k, lines] of bufByMarker.entries()) {
    sections.set(k, lines.join('\n'));
  }

  // 若调用方直接传入裸 JSON 文本（无分段头），兼容作为守护 JSON 解析
  const daemonRaw = sections.has(IDE_SSH_SECTION_DAEMON)
    ? sections.get(IDE_SSH_SECTION_DAEMON)
    : !sections.size
      ? raw
      : '';
  const psRaw = sections.get(IDE_SSH_SECTION_PS) || '';
  const ssRaw = sections.get(IDE_SSH_SECTION_SS) || '';
  const procFdRaw = sections.get(IDE_SSH_SECTION_PROC) || '';
  const procNetRaw = sections.get(IDE_SSH_SECTION_NET) || '';

  const livePids = new Set();
  const procEntries = [];
  for (const rawLine of psRaw.split(/\r?\n/)) {
    const m = rawLine.trim().match(/^(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const cmd = m[2];
    if (!Number.isInteger(pid) || pid <= 0) continue;
    livePids.add(pid);
    const parsedCmd = parseLsArgsFromCommandLine(cmd);
    if (parsedCmd.isHub || parsedCmd.isLanguageServer) {
      procEntries.push({
        pid,
        hubPort: parsedCmd.hubPort || 0,
        csrfToken: parsedCmd.csrfToken || '',
      });
    }
  }

  const inodesByPid = new Map();
  for (const rawLine of procFdRaw.split(/\r?\n/)) {
    const m = rawLine.trim().match(/^(\d+)\s+socket:\[(\d+)\]$/);
    if (!m) continue;
    const pid = Number(m[1]);
    if (!inodesByPid.has(pid)) inodesByPid.set(pid, new Set());
    inodesByPid.get(pid).add(m[2]);
  }

  const out = [];
  const seenKeys = new Set();

  for (const d of parseRemoteDaemonJsonObjects(daemonRaw)) {
    if (d.pid > 0 && livePids.size > 0 && !livePids.has(d.pid)) {
      continue;
    }
    const ports = [];
    const httpsPorts = [];
    if (d.httpPort > 0) ports.push(d.httpPort);
    if (d.httpsPort > 0) {
      httpsPorts.push(d.httpsPort);
      if (!ports.includes(d.httpsPort)) ports.push(d.httpsPort);
    }
    const key = `d:${d.pid}:${ports.join(',')}:${d.csrfToken}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    out.push({
      pid: d.pid,
      ports,
      httpsPorts,
      csrfToken: d.csrfToken,
      source: 'daemon',
    });
  }

  for (const p of procEntries) {
    const portSet = new Set();
    if (p.hubPort > 0) portSet.add(p.hubPort);
    for (const sp of parseSsListeningPorts(ssRaw, p.pid)) {
      portSet.add(sp);
    }
    const inodes = inodesByPid.get(p.pid);
    if (inodes && inodes.size > 0 && procNetRaw) {
      for (const np of parseLinuxProcNetTcpPorts(procNetRaw, inodes)) {
        portSet.add(np);
      }
    }
    const ports = Array.from(portSet);
    if (ports.length === 0 && !p.csrfToken) continue;
    const key = `p:${p.pid}:${ports.join(',')}:${p.csrfToken}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    out.push({
      pid: p.pid,
      ports,
      httpsPorts: [],
      csrfToken: p.csrfToken,
      source: 'proc',
    });
  }

  out.sort((a, b) => {
    const aScore = (a.source === 'daemon' ? 4 : 0) + (a.csrfToken ? 2 : 0) + (a.ports.length ? 1 : 0);
    const bScore = (b.source === 'daemon' ? 4 : 0) + (b.csrfToken ? 2 : 0) + (b.ports.length ? 1 : 0);
    return bScore - aScore;
  });

  return out;
}

/**
 * 解析单趟非交互 SSH 探测输出中的 `===UM_CAPABILITIES===` 分段，识别远端是否安装了
 * `agy` CLI、`usage-monitor` CLI 插件或 VS Code 官方 Antigravity 扩展。
 *
 * @param {string} stdoutText
 * @returns {{ known: boolean, hasCli: boolean, hasCliPlugin: boolean, hasVsCodeExt: boolean }}
 */
export function parseRemoteProbeCapabilities(stdoutText) {
  const empty = { known: false, hasCli: false, hasCliPlugin: false, hasVsCodeExt: false };
  const raw = String(stdoutText || '');
  if (!raw.includes(IDE_SSH_SECTION_CAPABILITIES)) {
    return empty;
  }
  const lines = raw.split(/\r?\n/);
  let inSection = false;
  const out = { known: true, hasCli: false, hasCliPlugin: false, hasVsCodeExt: false };
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === IDE_SSH_SECTION_CAPABILITIES) {
      inSection = true;
      continue;
    }
    if (inSection && trimmed.startsWith('===UM_') && trimmed.endsWith('===')) {
      break;
    }
    if (!inSection || !trimmed) continue;
    if (trimmed === 'hasCli=1' || trimmed === 'hasCli=true') out.hasCli = true;
    else if (trimmed === 'hasCliPlugin=1' || trimmed === 'hasCliPlugin=true') out.hasCliPlugin = true;
    else if (trimmed === 'hasVsCodeExt=1' || trimmed === 'hasVsCodeExt=true') out.hasVsCodeExt = true;
  }
  if (!out.hasCli) {
    out.hasCliPlugin = false;
  }
  return out;
}

function validateIdeSshAuthority(parsedAuthority) {
  if (!parsedAuthority || parsedAuthority.isSshRemote !== true) return null;
  const dest = String(parsedAuthority.sshDestination || '').trim();
  const host = String(parsedAuthority.host || '').trim();
  if (!dest || !host || dest.startsWith('-') || host.startsWith('-')) return null;
  if (/[\s\0-\x1f\x7f[\]]/.test(dest)) return null;
  const port = Number(parsedAuthority.port || 0);
  if (port !== 0 && (!Number.isInteger(port) || port < 1 || port > 65535)) return null;
  const portArgs = port > 0 ? ['-p', String(port)] : [];
  return { dest, portArgs };
}

/**
 * 构造防参数注入的非交互 `ssh` 远端发现命令参数数组。
 *
 * @param {{ isSshRemote?: boolean, host?: string, sshDestination?: string, port?: number }} parsedAuthority
 * @param {number} [connectTimeoutSec=5]
 * @returns {string[]|null}
 */
export function buildSshProbeCommandArgs(parsedAuthority, connectTimeoutSec = 5) {
  const validated = validateIdeSshAuthority(parsedAuthority);
  if (!validated) return null;

  const timeoutSec = Math.max(2, Math.min(15, Math.round(Number(connectTimeoutSec) || 5)));

  return [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'NumberOfPasswordPrompts=0',
    '-o',
    'KbdInteractiveAuthentication=no',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    `ConnectTimeout=${timeoutSec}`,
    ...validated.portArgs,
    '--',
    validated.dest,
    'sh',
    '-s',
  ];
}

const IDE_WSL_PROBE_DISTRO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * 构造防参数注入的 `wsl.exe` 发行版内只读探针命令参数数组。
 *
 * @param {{ isWslRemote?: boolean, distro?: string }} parsedAuthority
 * @returns {string[]|null}
 */
export function buildWslProbeCommandArgs(parsedAuthority) {
  if (!parsedAuthority || parsedAuthority.isWslRemote !== true) return null;
  const distro = String(parsedAuthority.distro || '').trim();
  if (!distro || distro.includes('..') || !IDE_WSL_PROBE_DISTRO_RE.test(distro)) {
    return null;
  }
  return ['-d', distro, '--', 'sh', '-s'];
}

export async function defaultHandshakeLsOrigin(baseUrl, csrfToken, timeoutMs = 1200) {
  const { http, https } = await getIdeSshNodeDeps();
  const parsed = new URL(`${String(baseUrl).replace(/\/+$/, '')}/exa.language_server_pb.LanguageServerService/GetUserStatus`);
  const isHttps = parsed.protocol === 'https:';
  const mod = isHttps ? https : http;
  const payload = '{}';
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(payload)),
    ...(csrfToken ? { 'x-codeium-csrf-token': csrfToken } : {}),
  };

  return new Promise((resolve) => {
    let settled = false;
    let hardTimer = null;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      resolve(Boolean(ok));
    };
    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: 'POST',
        headers,
        timeout: timeoutMs,
        ...(isHttps ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        res.on('error', () => done(false));
        if (res.statusCode !== 200) {
          res.resume();
          done(false);
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 32768) body += chunk;
        });
        res.on('end', () => {
          try {
            const obj = JSON.parse(body);
            done(Boolean(obj && typeof obj === 'object'));
          } catch {
            done(false);
          }
        });
      }
    );
    hardTimer = setTimeout(() => {
      req.destroy();
      done(false);
    }, timeoutMs + 50);
    hardTimer.unref?.();
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      done(false);
    });
    req.on('error', () => done(false));
    req.write(payload);
    req.end();
  });
}

async function allocateEphemeralLoopbackPort() {
  const { net } = await getIdeSshNodeDeps();
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref?.();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? Number(addr.port || 0) : 0;
      srv.close((err) => {
        if (err || !port) reject(err || new Error('Failed to allocate loopback port'));
        else resolve(port);
      });
    });
  });
}

async function probeTcpLoopbackOnce(net, port, timeoutMs = 200) {
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.createConnection({ host: '127.0.0.1', port });
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

export async function defaultOpenLoopbackSshTunnel({
  parsedAuthority,
  remotePort,
  readyTimeoutMs = 5500,
}) {
  const validated = validateIdeSshAuthority(parsedAuthority);
  if (!validated) {
    throw new Error('Invalid SSH authority for loopback tunnel');
  }
  if (!Number.isInteger(remotePort) || remotePort <= 0 || remotePort > 65535) {
    throw new Error('Invalid remote port for loopback tunnel');
  }
  const { spawn, net } = await getIdeSshNodeDeps();
  if (typeof spawn !== 'function') {
    throw new Error('child_process.spawn unavailable');
  }
  const localPort = await allocateEphemeralLoopbackPort();
  const args = [
    '-T',
    '-N',
    '-o',
    'BatchMode=yes',
    '-o',
    'NumberOfPasswordPrompts=0',
    '-o',
    'KbdInteractiveAuthentication=no',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=2',
    '-o',
    'ConnectTimeout=5',
    ...validated.portArgs,
    '-L',
    `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
    '--',
    validated.dest,
  ];

  const child = spawn('ssh', args, {
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref?.();

  let exited = false;
  child.once('exit', () => {
    exited = true;
  });
  child.once('error', () => {
    exited = true;
  });

  // OpenSSH 在远端 KEX 与公钥鉴权完成后才在本地绑定 `-L` 端口（WAN 下通常需 400ms~2500ms）
  const deadline = Date.now() + Math.max(500, Number(readyTimeoutMs) || 5500);
  let listening = false;
  while (!exited && Date.now() < deadline) {
    if (await probeTcpLoopbackOnce(net, localPort, 180)) {
      listening = true;
      break;
    }
    if (exited) break;
    await new Promise((r) => setTimeout(r, 85));
  }

  if (!listening || exited) {
    exited = true;
    try {
      child.kill();
    } catch {}
    throw new Error(
      exited ? 'SSH loopback tunnel exited during startup' : 'SSH loopback tunnel listen timeout'
    );
  }

  return {
    localPort,
    remotePort,
    isAlive: () => !exited && child.exitCode === null && !child.killed,
    close: () => {
      exited = true;
      try {
        child.kill();
      } catch {
        // 忽略隧道关闭异常
      }
    },
  };
}

/** 按守护端口的协议顺序握手；每个协议保留原 150ms 的第二次尝试。 */
export async function handshakeIdeSshTunnel(handshakeFn, localPort, remotePort, httpsSet, csrfToken) {
  const protos = httpsSet.has(remotePort) ? ['https', 'http'] : ['http', 'https'];
  for (const proto of protos) {
    const candidateBaseUrl = `${proto}://127.0.0.1:${localPort}`;
    for (const attempt of [0, 1]) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, 150));
      }
      if (await handshakeFn(candidateBaseUrl, csrfToken, 1200)) {
        return candidateBaseUrl;
      }
    }
  }
  return '';
}
