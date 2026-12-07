/**
 * @fileoverview 零外部依赖代理隧道、显式代理 HTTPS 请求与两段式连通性诊断 (`tunnel.mjs`)。
 *
 * 职责边界：
 * - HTTP/HTTPS CONNECT 与 RFC 1928 SOCKS5（IPv4/IPv6/域名远程解析 + Basic/UserPass 鉴权）TLS 隧道；
 * - 带重定向校验、跨域敏感头剥离、AbortSignal、总超时和响应体积上限的显式代理 HTTPS GET 封装；
 * - 重拉前快速 TCP 端口可达性门禁 (`checkNetworkProxyPortOpen`) 与两段式代理诊断 (`probeNetworkProxyDiagnostics`)。
 */

import {
  formatNetworkProxyHost,
  maskNetworkProxyUrl,
  normalizeNetworkProxyUrl,
} from '../../shared/settings-normalization.mjs';
import { normalizeSystemProxyCandidateUrl } from './system-proxy.mjs';

export const NETWORK_PROXY_DEFAULT_PROBE_HOST = 'daily-cloudcode-pa.googleapis.com';
export const NETWORK_PROXY_DEFAULT_PROBE_PORT = 443;

const NP_DEFAULT_TUNNEL_TIMEOUT_MS = 15_000;
const NP_DEFAULT_FETCH_MAX_BYTES = 16 * 1024 * 1024;
const NP_MAX_REDIRECTS = 5;
const NP_NOOP_SOCKET_ERROR = () => {};

let npNetModulesPromise = null;

async function loadNpNetModules() {
  if (!npNetModulesPromise) {
    npNetModulesPromise = Promise.all([
      import('node:http'),
      import('node:https'),
      import('node:net'),
      import('node:tls'),
    ]).then(([httpMod, httpsMod, netMod, tlsMod]) => ({
      http: httpMod.default || httpMod,
      https: httpsMod.default || httpsMod,
      net: netMod.default || netMod,
      tls: tlsMod.default || tlsMod,
    }));
  }
  return npNetModulesPromise;
}

function npSafeDecodeUriPart(raw) {
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return String(raw);
  }
}

function npDefaultPortForProtocol(protocol) {
  const p = String(protocol || '').toLowerCase();
  if (p === 'https:') return 443;
  if (p === 'socks5:' || p === 'socks5h:') return 1080;
  return 80;
}

function npReadExactBytes(socket, count) {
  return new Promise((resolve, reject) => {
    let acc = Buffer.alloc(0);
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onErr);
      socket.off('close', onClose);
      socket.off('end', onClose);
    };
    const onErr = (err) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('SOCKS5 proxy closed connection prematurely'));
    };
    const onData = (chunk) => {
      acc = acc.length === 0 ? chunk : Buffer.concat([acc, chunk]);
      if (acc.length >= count) {
        cleanup();
        socket.pause();
        const needed = acc.subarray(0, count);
        const rest = acc.subarray(count);
        if (rest.length > 0) {
          socket.unshift(rest);
        }
        resolve(needed);
      }
    };
    socket.on('data', onData);
    socket.once('error', onErr);
    socket.once('close', onClose);
    socket.once('end', onClose);
    socket.resume();
  });
}

function npEncodeIpv6Bytes(ipv6Str) {
  let host = String(ipv6Str || '').trim().replace(/^\[|\]$/g, '');
  const zoneIdx = host.indexOf('%');
  if (zoneIdx !== -1) host = host.slice(0, zoneIdx);
  const lastColon = host.lastIndexOf(':');
  if (lastColon !== -1 && host.slice(lastColon + 1).includes('.')) {
    const v4Parts = host
      .slice(lastColon + 1)
      .split('.')
      .map((n) => Number(n));
    if (v4Parts.length !== 4 || v4Parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((v4Parts[0] << 8) | v4Parts[1]).toString(16);
    const lo = ((v4Parts[2] << 8) | v4Parts[3]).toString(16);
    host = `${host.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const dblParts = host.split('::');
  if (dblParts.length > 2) return null;
  const left = dblParts[0] ? dblParts[0].split(':') : [];
  const right = dblParts.length === 2 && dblParts[1] ? dblParts[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (dblParts.length === 1 ? left.length !== 8 : missing < 1) return null;
  const groups = dblParts.length === 2 ? [...left, ...new Array(missing).fill('0'), ...right] : left;
  if (groups.length !== 8) return null;
  const buf = Buffer.allocUnsafe(16);
  for (let i = 0; i < 8; i += 1) {
    const val = Number.parseInt(groups[i], 16);
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) return null;
    buf.writeUInt16BE(val, i * 2);
  }
  return buf;
}

async function npConnectSocks5RawSocket(
  net,
  parsedProxy,
  targetHost,
  targetPort,
  { timeoutMs = NP_DEFAULT_TUNNEL_TIMEOUT_MS, signal = undefined, onSocket = null } = {}
) {
  const proxyHost = parsedProxy.hostname.replace(/^\[|\]$/g, '');
  const proxyPort = Number(parsedProxy.port || 1080);
  const rawUser = npSafeDecodeUriPart(parsedProxy.username);
  const rawPass = npSafeDecodeUriPart(parsedProxy.password);
  const hasAuth = Boolean(rawUser || rawPass);

  if (signal?.aborted) {
    const err = signal.reason instanceof Error ? signal.reason : new Error('SOCKS5 tunnel aborted');
    err.proxyErrorCode = 'tunnel_aborted';
    throw err;
  }

  let socket = null;
  let timer = null;
  let abortError = null;
  const onAbort = () => {
    abortError = signal?.reason instanceof Error ? signal.reason : new Error('SOCKS5 tunnel aborted');
    abortError.proxyErrorCode = 'tunnel_aborted';
    try {
      socket?.destroy(abortError);
    } catch {}
  };
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      abortError = new Error(`SOCKS5 tunnel timed out after ${timeoutMs}ms`);
      abortError.proxyErrorCode = 'tunnel_timeout';
      try {
        socket?.destroy(abortError);
      } catch {}
    }, timeoutMs);
    timer.unref?.();
  }

  const cleanupGuards = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
  };

  try {
    socket = await new Promise((resolve, reject) => {
      const s = net.connect({ host: proxyHost, port: proxyPort });
      socket = s;
      try {
        onSocket?.(s);
      } catch {}
      if (abortError) {
        s.destroy();
        reject(abortError);
        return;
      }
      const onErr = (err) => {
        s.destroy();
        reject(abortError || err);
      };
      const onClose = () => {
        s.destroy();
        reject(abortError || new Error('SOCKS5 socket closed before connect'));
      };
      s.once('error', onErr);
      s.once('close', onClose);
      s.once('connect', () => {
        s.off('error', onErr);
        s.off('close', onClose);
        s.on('error', NP_NOOP_SOCKET_ERROR);
        resolve(s);
      });
    });

    const greeting = hasAuth
      ? Buffer.from([0x05, 0x02, 0x00, 0x02])
      : Buffer.from([0x05, 0x01, 0x00]);
    socket.write(greeting);
    const methodReply = await npReadExactBytes(socket, 2);
    if (methodReply[0] !== 0x05) {
      const err = new Error('Target port is not a valid SOCKS5 proxy');
      err.proxyErrorCode = 'socks_invalid';
      throw err;
    }
    if (methodReply[1] === 0xff) {
      const err = new Error('SOCKS5 proxy rejected authentication methods');
      err.proxyErrorCode = 'socks_auth_failed';
      throw err;
    }
    if (methodReply[1] === 0x02) {
      if (!hasAuth) {
        const err = new Error('SOCKS5 proxy requires username/password authentication');
        err.proxyErrorCode = 'socks_auth_failed';
        throw err;
      }
      const userBuf = Buffer.from(rawUser, 'utf8');
      const passBuf = Buffer.from(rawPass, 'utf8');
      if (userBuf.length > 255 || passBuf.length > 255) {
        const err = new Error('SOCKS5 credentials exceed 255 bytes');
        err.proxyErrorCode = 'socks_auth_failed';
        throw err;
      }
      const authReq = Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf,
      ]);
      socket.write(authReq);
      const authReply = await npReadExactBytes(socket, 2);
      if (authReply[0] !== 0x01 || authReply[1] !== 0x00) {
        const err = new Error('SOCKS5 username/password authentication failed');
        err.proxyErrorCode = 'socks_auth_failed';
        throw err;
      }
    } else if (methodReply[1] !== 0x00) {
      const err = new Error(`Unsupported SOCKS5 auth method (${methodReply[1]})`);
      err.proxyErrorCode = 'socks_auth_failed';
      throw err;
    }

    const cleanHost = String(targetHost || '').replace(/^\[|\]$/g, '');
    const ipVer = net.isIP(cleanHost);
    let addrPart;
    if (ipVer === 4) {
      const octets = cleanHost.split('.').map((n) => Number(n));
      addrPart = Buffer.from([0x01, octets[0], octets[1], octets[2], octets[3]]);
    } else if (ipVer === 6) {
      const ipv6Bytes = npEncodeIpv6Bytes(cleanHost);
      if (!ipv6Bytes) {
        throw new Error('Invalid SOCKS5 target IPv6 address');
      }
      addrPart = Buffer.concat([Buffer.from([0x04]), ipv6Bytes]);
    } else {
      const hostBuf = Buffer.from(cleanHost, 'utf8');
      if (hostBuf.length === 0 || hostBuf.length > 255) {
        throw new Error('Invalid SOCKS5 target hostname');
      }
      addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
    }
    const portBuf = Buffer.allocUnsafe(2);
    portBuf.writeUInt16BE(Number(targetPort), 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]));

    const repHead = await npReadExactBytes(socket, 4);
    if (repHead[0] !== 0x05 || repHead[1] !== 0x00) {
      const err = new Error(`SOCKS5 CONNECT failed (code 0x${repHead[1].toString(16).padStart(2, '0')})`);
      err.proxyErrorCode = 'proxy_rejected';
      throw err;
    }
    const atyp = repHead[3];
    if (atyp === 0x01) {
      await npReadExactBytes(socket, 4 + 2);
    } else if (atyp === 0x03) {
      const lenBuf = await npReadExactBytes(socket, 1);
      await npReadExactBytes(socket, lenBuf[0] + 2);
    } else if (atyp === 0x04) {
      await npReadExactBytes(socket, 16 + 2);
    } else {
      throw new Error(`Unsupported SOCKS5 reply address type (${atyp})`);
    }
    cleanupGuards();
    return socket;
  } catch (err) {
    cleanupGuards();
    try {
      socket?.destroy();
    } catch {}
    throw abortError || err;
  }
}

/**
 * 通过 HTTP/HTTPS CONNECT 或 SOCKS5 代理打开指向目标主机的已握手 TLS Socket。
 *
 * @param {{ http: any, https: any, net: any, tls: any }} mods
 * @param {string} targetHost
 * @param {number} targetPort
 * @param {string} proxyUrl
 * @param {{ timeoutMs?: number, tlsOptions?: object|null, signal?: AbortSignal }} [options]
 * @returns {Promise<any|null>}
 */
export function openNetworkProxyTunnelSocket(
  mods,
  targetHost,
  targetPort,
  proxyUrl,
  { timeoutMs = NP_DEFAULT_TUNNEL_TIMEOUT_MS, tlsOptions = null, signal = undefined } = {}
) {
  const normalizedUrl = normalizeSystemProxyCandidateUrl(proxyUrl);
  if (!normalizedUrl) return Promise.resolve(null);
  const parsedProxy = new URL(normalizedUrl);
  const { http, https, net, tls } = mods;
  const cleanTargetHost = String(targetHost || '').replace(/^\[|\]$/g, '');
  const sniOpts = net && net.isIP(cleanTargetHost) !== 0 ? {} : { servername: cleanTargetHost };
  const connectAuthority = `${formatNetworkProxyHost(cleanTargetHost)}:${targetPort}`;

  return new Promise((resolve, reject) => {
    let settled = false;
    let connectReq = null;
    let rawSocket = null;
    let tlsSocket = null;

    const onAbort = () => {
      fail(signal?.reason instanceof Error ? signal.reason : new Error('Proxy tunnel aborted'));
    };

    const timer =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            fail(new Error(`Proxy tunnel timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : null;
    timer?.unref?.();

    function cleanupGuards() {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }

    function fail(err) {
      if (settled) return;
      settled = true;
      cleanupGuards();
      try {
        connectReq?.destroy();
      } catch {}
      try {
        tlsSocket?.destroy();
      } catch {}
      try {
        rawSocket?.destroy();
      } catch {}
      reject(err);
    }

    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    function upgradeToTls(sock, headBuf = null) {
      rawSocket = sock;
      sock.on('error', NP_NOOP_SOCKET_ERROR);
      if (headBuf && headBuf.length > 0) {
        sock.unshift(headBuf);
      }
      tlsSocket = tls.connect({
        socket: sock,
        ALPNProtocols: ['http/1.1'],
        ...sniOpts,
        ...(tlsOptions && typeof tlsOptions === 'object' ? tlsOptions : {}),
      });
      tlsSocket.on('error', NP_NOOP_SOCKET_ERROR);
      const onTlsClosed = () => {
        fail(new Error('Proxy closed connection before TLS handshake completed'));
      };
      tlsSocket.once('secureConnect', () => {
        tlsSocket.off('error', fail);
        tlsSocket.off('close', onTlsClosed);
        tlsSocket.off('end', onTlsClosed);
        if (settled) {
          tlsSocket.destroy();
          return;
        }
        settled = true;
        cleanupGuards();
        resolve(tlsSocket);
      });
      tlsSocket.once('error', fail);
      tlsSocket.once('close', onTlsClosed);
      tlsSocket.once('end', onTlsClosed);
    }

    const proto = parsedProxy.protocol.toLowerCase();
    if (proto === 'socks5:' || proto === 'socks5h:') {
      npConnectSocks5RawSocket(net, parsedProxy, cleanTargetHost, targetPort, {
        timeoutMs,
        signal,
        onSocket: (s) => {
          rawSocket = s;
          if (settled) s.destroy();
        },
      })
        .then((sock) => {
          if (settled) {
            sock.destroy();
            return;
          }
          upgradeToTls(sock);
        })
        .catch(fail);
      return;
    }

    const isHttpsProxy = proto === 'https:';
    const proxyTransport = isHttpsProxy ? https : http;
    const headers = { Host: connectAuthority };
    if (parsedProxy.username || parsedProxy.password) {
      const user = npSafeDecodeUriPart(parsedProxy.username);
      const pass = npSafeDecodeUriPart(parsedProxy.password);
      const token = Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
      headers['Proxy-Authorization'] = `Basic ${token}`;
    }

    connectReq = proxyTransport.request({
      hostname: parsedProxy.hostname.replace(/^\[|\]$/g, ''),
      port: Number(parsedProxy.port || (isHttpsProxy ? 443 : 80)),
      method: 'CONNECT',
      path: connectAuthority,
      headers,
    });
    connectReq.on('connect', (res, socket, head) => {
      socket.on('error', NP_NOOP_SOCKET_ERROR);
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        const err = new Error(`Proxy CONNECT failed (${res.statusCode})`);
        err.statusCode = res.statusCode;
        err.proxyErrorCode = res.statusCode === 407 ? 'auth_required_407' : 'proxy_rejected';
        fail(err);
        return;
      }
      upgradeToTls(socket, head);
    });
    connectReq.on('error', fail);
    connectReq.end();
  });
}

/**
 * 通过指定代理执行 HTTPS GET 请求（支持重定向校验、超时、AbortSignal 与体积上限）。
 *
 * @param {string} rawUrl
 * @param {{
 *   proxyUrl: string,
 *   headers?: Record<string, string>,
 *   timeoutMs?: number,
 *   maxBytes?: number,
 *   signal?: AbortSignal,
 *   maxRedirects?: number,
 *   validateUrl?: ((url: URL) => void)|null,
 * }} options
 */
export async function fetchHttpsViaExplicitProxy(
  rawUrl,
  {
    proxyUrl,
    headers = {},
    timeoutMs = 15_000,
    maxBytes = NP_DEFAULT_FETCH_MAX_BYTES,
    signal = undefined,
    maxRedirects = NP_MAX_REDIRECTS,
    validateUrl = null,
  } = {}
) {
  const mods = await loadNpNetModules();
  const { http, https, net, tls } = mods;
  let currentHref = String(rawUrl || '').trim();
  let activeHeaders = { ...headers };
  const deadlineMs = Date.now() + Math.max(500, Number(timeoutMs) || 15_000);

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    signal?.throwIfAborted?.();
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`Request timeout after ${timeoutMs}ms`);
    }
    const target = new URL(currentHref);
    if (target.protocol !== 'https:') {
      throw new Error(`Unsupported proxied protocol: ${target.protocol}`);
    }
    if (typeof validateUrl === 'function') {
      validateUrl(target);
    }
    const targetPort = Number(target.port || 443);
    const socket = await openNetworkProxyTunnelSocket(
      { http, https, net, tls },
      target.hostname,
      targetPort,
      proxyUrl,
      { timeoutMs: Math.min(remainingMs, 10_000), signal }
    );
    if (!socket) {
      throw new Error('Invalid proxy URL');
    }
    if (signal?.aborted) {
      socket.destroy();
      signal.throwIfAborted();
    }

    let socketConsumed = false;
    const agent = new https.Agent({ keepAlive: false });
    agent.createConnection = () => {
      socketConsumed = true;
      return socket;
    };

    const hopTimeoutMs = Math.max(100, deadlineMs - Date.now());
    const resData = await new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (!socketConsumed) {
          try {
            socket.destroy();
          } catch {}
        }
        finish(false, signal?.reason || new Error('Request aborted'));
      };
      const finish = (ok, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        if (!socketConsumed) {
          try {
            socket.destroy();
          } catch {}
        }
        try {
          agent.destroy();
        } catch {}
        if (ok) resolve(val);
        else reject(val);
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });

      const req = https.request(
        target,
        {
          method: 'GET',
          headers: {
            'User-Agent': 'antigravity-usage-monitor/1.0',
            ...activeHeaders,
          },
          agent,
        },
        (res) => {
          const status = Number(res.statusCode || 0);
          if (
            [301, 302, 303, 307, 308].includes(status) &&
            res.headers?.location &&
            hop < maxRedirects
          ) {
            res.resume();
            try {
              const nextUrl = new URL(String(res.headers.location), target);
              finish(true, { redirectTo: nextUrl.href, nextOrigin: nextUrl.origin });
            } catch (err) {
              finish(false, err);
            }
            return;
          }
          const chunks = [];
          let totalBytes = 0;
          res.on('data', (chunk) => {
            totalBytes += chunk.length;
            if (totalBytes > maxBytes) {
              req.destroy(new Error(`Response exceeds ${maxBytes} bytes`));
              return;
            }
            chunks.push(chunk);
          });
          res.on('error', (err) => finish(false, err));
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            finish(true, {
              ok: status >= 200 && status < 300,
              status,
              url: target.href,
              headers: res.headers,
              buf,
            });
          });
        }
      );

      const timer = setTimeout(() => {
        req.destroy(new Error(`Request timeout after ${timeoutMs}ms`));
      }, hopTimeoutMs);
      timer.unref?.();

      req.on('error', (err) => finish(false, err));
      req.end();
    });

    if (resData.redirectTo) {
      if (resData.nextOrigin && resData.nextOrigin !== target.origin) {
        const sanitized = {};
        for (const [k, v] of Object.entries(activeHeaders)) {
          const lower = k.toLowerCase();
          if (lower === 'authorization' || lower === 'cookie' || lower === 'proxy-authorization') {
            continue;
          }
          sanitized[k] = v;
        }
        activeHeaders = sanitized;
      }
      currentHref = resData.redirectTo;
      continue;
    }

    return {
      ok: resData.ok,
      status: resData.status,
      url: resData.url,
      headers: resData.headers,
      async text() {
        return resData.buf.toString('utf8');
      },
      async json() {
        return JSON.parse(resData.buf.toString('utf8'));
      },
      async arrayBuffer() {
        return resData.buf.buffer.slice(
          resData.buf.byteOffset,
          resData.buf.byteOffset + resData.buf.byteLength
        );
      },
    };
  }

  throw new Error('Too many redirects');
}

/**
 * 快速检查代理端口是否正在监听 TCP 连接（重拉前防呆门禁）。
 *
 * @param {string} rawUrl
 * @param {number} [timeoutMs=900]
 * @returns {Promise<{ ok: boolean, reachable: boolean, host: string, port: number, latencyMs: number, errorCode: string, error: string }>}
 */
export async function checkNetworkProxyPortOpen(rawUrl, timeoutMs = 900) {
  const normalized = normalizeNetworkProxyUrl(rawUrl);
  if (!normalized) {
    return {
      ok: false,
      reachable: false,
      host: '',
      port: 0,
      latencyMs: 0,
      errorCode: 'invalid_url',
      error: 'Invalid proxy URL',
    };
  }
  const { net } = await loadNpNetModules();
  const parsed = new URL(normalized);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const port = parsed.port ? Number(parsed.port) : npDefaultPortForProtocol(parsed.protocol);
  const startedAt = Date.now();

  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {}
      resolve({
        ...res,
        host,
        port,
        latencyMs: Math.max(0, Date.now() - startedAt),
      });
    };
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () =>
      finish({ ok: true, reachable: true, errorCode: '', error: '' })
    );
    socket.once('timeout', () =>
      finish({
        ok: false,
        reachable: false,
        errorCode: 'port_timeout',
        error: `Proxy port ${host}:${port} timed out`,
      })
    );
    socket.once('error', (err) =>
      finish({
        ok: false,
        reachable: false,
        errorCode: err?.code === 'ECONNREFUSED' ? 'port_refused' : 'port_error',
        error: `Cannot connect to ${host}:${port} (${err?.code || err?.message || 'error'})`,
      })
    );
  });
}

async function probeHttpConnectTunnel(
  mods,
  parsed,
  { host, port, targetHost, targetPort, timeoutMs }
) {
  const { net, tls } = mods;
  return new Promise((resolve) => {
    let settled = false;
    const startedAt = Date.now();
    const finish = (res) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {}
      resolve({ ...res, tunnelLatencyMs: Math.max(0, Date.now() - startedAt) });
    };
    const isIpHost = net.isIP(host) !== 0;
    const socket =
      parsed.protocol === 'https:'
        ? tls.connect({ host, port, ...(isIpHost ? {} : { servername: host }) })
        : net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);

    const onConnected = () => {
      const authority = `${formatNetworkProxyHost(targetHost)}:${targetPort}`;
      const lines = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
        'Proxy-Connection: keep-alive',
      ];
      if (parsed.username || parsed.password) {
        const creds = `${npSafeDecodeUriPart(parsed.username)}:${npSafeDecodeUriPart(parsed.password)}`;
        lines.push(`Proxy-Authorization: Basic ${Buffer.from(creds, 'utf8').toString('base64')}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    };

    if (parsed.protocol === 'https:') socket.once('secureConnect', onConnected);
    else socket.once('connect', onConnected);

    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      const idx = buffer.indexOf('\r\n');
      if (idx === -1) {
        if (buffer.length > 4096) {
          finish({
            tunnelOk: false,
            statusCode: 0,
            errorCode: 'invalid_response',
            error: 'Proxy returned an invalid HTTP response header',
          });
        }
        return;
      }
      const statusLine = buffer.slice(0, idx).trim();
      const match = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})(?:\s+(.*))?$/i);
      if (!match) {
        finish({
          tunnelOk: false,
          statusCode: 0,
          errorCode: 'invalid_response',
          error: `Unexpected proxy response: ${statusLine.slice(0, 64)}`,
        });
        return;
      }
      const code = Number(match[1]);
      if (code >= 200 && code < 300) {
        finish({ tunnelOk: true, statusCode: code, errorCode: '', error: '' });
      } else if (code === 407) {
        finish({
          tunnelOk: false,
          statusCode: code,
          errorCode: 'auth_required_407',
          error: 'Proxy requires authentication (HTTP 407)',
        });
      } else {
        finish({
          tunnelOk: false,
          statusCode: code,
          errorCode: 'proxy_rejected',
          error: `Proxy rejected CONNECT tunnel (HTTP ${code})`,
        });
      }
    });

    socket.once('timeout', () =>
      finish({
        tunnelOk: false,
        statusCode: 0,
        errorCode: 'tunnel_timeout',
        error: `Proxy tunnel timed out (${host}:${port})`,
      })
    );
    socket.once('error', (err) =>
      finish({
        tunnelOk: false,
        statusCode: 0,
        errorCode: 'tunnel_error',
        error: `Proxy tunnel error (${err?.code || err?.message || 'error'})`,
      })
    );
    const onClosedEarly = () =>
      finish({
        tunnelOk: false,
        statusCode: 0,
        errorCode: 'tunnel_closed',
        error: 'Proxy closed connection before completing CONNECT',
      });
    socket.once('end', onClosedEarly);
    socket.once('close', onClosedEarly);
  });
}

async function probeSocks5Tunnel(
  mods,
  parsed,
  { targetHost, targetPort, timeoutMs }
) {
  const startedAt = Date.now();
  let sock = null;
  try {
    sock = await npConnectSocks5RawSocket(mods.net, parsed, targetHost, targetPort, {
      timeoutMs,
    });
    try {
      sock?.destroy();
    } catch {}
    return {
      tunnelOk: true,
      statusCode: 0,
      tunnelLatencyMs: Math.max(0, Date.now() - startedAt),
      errorCode: '',
      error: '',
    };
  } catch (err) {
    try {
      sock?.destroy();
    } catch {}
    return {
      tunnelOk: false,
      statusCode: 0,
      tunnelLatencyMs: Math.max(0, Date.now() - startedAt),
      errorCode: err?.proxyErrorCode || 'tunnel_error',
      error: String(err?.message || 'SOCKS5 tunnel failed'),
    };
  }
}

/**
 * 两段式代理诊断：
 * Stage 1：TCP 端口可达性与延迟；
 * Stage 2：真实协议握手（HTTP CONNECT / SOCKS5 远程域名 CONNECT）直达目标主机。
 *
 * @param {string} rawUrl
 * @param {{ timeoutMs?: number, targetHost?: string, targetPort?: number }} [options]
 */
export async function probeNetworkProxyDiagnostics(
  rawUrl,
  {
    timeoutMs = 4500,
    targetHost = NETWORK_PROXY_DEFAULT_PROBE_HOST,
    targetPort = NETWORK_PROXY_DEFAULT_PROBE_PORT,
  } = {}
) {
  const normalized = normalizeNetworkProxyUrl(rawUrl);
  if (!normalized) {
    return {
      ok: false,
      stage: 'validate',
      tcpOk: false,
      tcpLatencyMs: 0,
      tunnelOk: false,
      tunnelLatencyMs: 0,
      statusCode: 0,
      displayUrl: '',
      targetHost,
      targetPort,
      errorCode: 'invalid_url',
      error: 'Invalid proxy URL',
    };
  }

  const displayUrl = maskNetworkProxyUrl(normalized);
  const tcpCheck = await checkNetworkProxyPortOpen(normalized, Math.min(timeoutMs, 1500));
  if (!tcpCheck.ok) {
    return {
      ok: false,
      stage: 'tcp',
      tcpOk: false,
      tcpLatencyMs: tcpCheck.latencyMs,
      tunnelOk: false,
      tunnelLatencyMs: 0,
      statusCode: 0,
      displayUrl,
      host: tcpCheck.host,
      port: tcpCheck.port,
      targetHost,
      targetPort,
      errorCode: tcpCheck.errorCode,
      error: tcpCheck.error,
    };
  }

  const mods = await loadNpNetModules();
  const parsed = new URL(normalized);
  const proto = parsed.protocol.toLowerCase();
  const tunnelRes =
    proto === 'socks5:' || proto === 'socks5h:'
      ? await probeSocks5Tunnel(mods, parsed, {
          targetHost,
          targetPort,
          timeoutMs,
        })
      : await probeHttpConnectTunnel(mods, parsed, {
          host: tcpCheck.host,
          port: tcpCheck.port,
          targetHost,
          targetPort,
          timeoutMs,
        });

  return {
    ok: Boolean(tunnelRes.tunnelOk),
    stage: tunnelRes.tunnelOk ? 'ok' : 'tunnel',
    tcpOk: true,
    tcpLatencyMs: tcpCheck.latencyMs,
    tunnelOk: Boolean(tunnelRes.tunnelOk),
    tunnelLatencyMs: tunnelRes.tunnelLatencyMs,
    statusCode: tunnelRes.statusCode || 0,
    displayUrl,
    host: tcpCheck.host,
    port: tcpCheck.port,
    targetHost,
    targetPort,
    errorCode: tunnelRes.errorCode || '',
    error: tunnelRes.error || '',
  };
}
