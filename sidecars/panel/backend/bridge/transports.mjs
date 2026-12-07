/** @fileoverview 受保护回环 HTTP 桥接、CDP 执行与双向分块传输。 */

import {
  BRIDGE_API_PATHS,
  BRIDGE_ROUTE_PING_PATH,
  LOCAL_ENDPOINT_ID,
  WINDOW_BRIDGE_ENDPOINT_HEADER,
} from '../../shared/window-bridge-protocol.mjs';
import { loadJson } from '../storage/cache/json-files.mjs';
import { overlayMethods, windowOverlayRef } from './page-scripts.mjs';

const BRIDGE_MAX_BODY_BYTES = 64 * 1024;
// 8 MiB 原始导出文件经 Base64 (4/3x) 编码和 JSON 封装后约 10.7 MiB，预留 12 MiB 请求体上限
const BRIDGE_MAX_EXPORT_BODY_BYTES = 12 * 1024 * 1024;
const ALLOWED_BRIDGE_PATHS = new Set(BRIDGE_API_PATHS);
/**
 * 校验桥接请求的 `Origin` 是否来自本机 Antigravity 2.0 HTTPS 回环源或 Antigravity IDE `vscode-file` 源。
 *
 * @param {unknown} origin
 * @returns {boolean}
 */
export function isAllowedBridgeOrigin(origin) {
  const text = String(origin || '').trim();
  return (
    /^https:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/i.test(text) ||
    /^vscode-file:\/\/vscode-app$/i.test(text)
  );
}

/**
 * 固定时间比较两个等长 ASCII 令牌字符串，避免时序侧信道泄露。
 *
 * @param {string} actual
 * @param {string} expected
 * @param {typeof import('node:crypto').timingSafeEqual|null} [timingSafeEqualFn=null]
 * @returns {boolean}
 */
function verifyBridgeToken(actual, expected, timingSafeEqualFn = null) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !expected) return false;
  if (actual.length !== expected.length) return false;
  if (typeof timingSafeEqualFn === 'function') {
    return timingSafeEqualFn(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'));
  }
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

export function createBridgeTransports({
  bridgeHttpState,
  handleApiRequest,
  leaseFilePath,
  getBundleVersionFn,
  hasActiveExternalLeaderLease,
  saveLeaseWithPeers,
  scheduleRoutePingSync,
  allowedDynamicOrigins,
  normalizeEndpointId,
  WebSocketImpl,
  cdpTimeoutMs,
}) {
  const CDP_CHUNK_SIZE = 512 * 1024;
  const CDP_CHUNK_THRESHOLD = 1000 * 1000;
  const customWebSocketImpl = typeof WebSocketImpl === 'function' ? WebSocketImpl : null;

  async function loadNodeDeps() {
    if (!bridgeHttpState.nodeDepsPromise) {
      bridgeHttpState.nodeDepsPromise = Promise.all([import('node:http'), import('node:crypto')]).then(
        ([httpMod, cryptoMod]) => ({
          http: httpMod.default || httpMod,
          crypto: cryptoMod.default || cryptoMod,
        })
      );
    }
    return bridgeHttpState.nodeDepsPromise;
  }

  function applyCorsHeaders(res, origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      `Content-Type, X-Usage-Monitor-Token, ${WINDOW_BRIDGE_ENDPOINT_HEADER}`
    );
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Max-Age', '600');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Cache-Control', 'no-store');
  }

  function invokeApiHandler(pathname, method, data, endpointId) {
    const authoritativeEndpointId = endpointId || LOCAL_ENDPOINT_ID;
    return handleApiRequest(pathname, method, data, { endpointId: authoritativeEndpointId });
  }

  async function executeRpcBatch(rpcBatch, authoritativeEndpointId = LOCAL_ENDPOINT_ID) {
    const tasks = rpcBatch.map(async (item) => {
      const reqId = String(item?.id || '');
      if (!reqId) return null;
      try {
        const parsedUrl = new URL(String(item.path || '/'), 'http://127.0.0.1');
        if (!ALLOWED_BRIDGE_PATHS.has(parsedUrl.pathname)) {
          return { id: reqId, ok: false, status: 404, error: 'Not found' };
        }
        const method = String(item.method || 'GET').toUpperCase();
        const reqData =
          method === 'GET'
            ? Object.fromEntries(parsedUrl.searchParams.entries())
            : item.body && typeof item.body === 'object'
              ? item.body
              : {};
        const out = await invokeApiHandler(
          parsedUrl.pathname,
          method,
          reqData,
          authoritativeEndpointId
        );
        const status = Number(out?.status || 200);
        const rawBody = typeof out?.body === 'string' ? out.body.trim() : '';
        if (status >= 200 && status < 300) {
          if (rawBody && (rawBody[0] === '{' || rawBody[0] === '[')) {
            return { id: reqId, ok: true, status, __rawDataJson: rawBody };
          }
          const parsedBody = rawBody ? JSON.parse(rawBody) : {};
          return { id: reqId, ok: true, status, data: parsedBody };
        }
        const parsedBody = rawBody ? JSON.parse(rawBody) : {};
        return {
          id: reqId,
          ok: false,
          status,
          error: parsedBody?.error || `HTTP ${status}`,
          data: parsedBody,
        };
      } catch (err) {
        return {
          id: reqId,
          ok: false,
          status: 500,
          error: err?.message || 'Internal bridge error',
        };
      }
    });
    const settled = await Promise.all(tasks);
    return settled.filter(Boolean);
  }

  async function ensureBridgeServer() {
    if (bridgeHttpState.server && bridgeHttpState.bridgePort > 0) {
      return { port: bridgeHttpState.bridgePort, token: bridgeHttpState.bridgeToken };
    }
    if (bridgeHttpState.serverStartPromise) {
      return bridgeHttpState.serverStartPromise;
    }
    bridgeHttpState.serverStartPromise = (async () => {
      const { http, crypto } = await loadNodeDeps();
      const persistedLease = leaseFilePath ? loadJson(leaseFilePath, null) : null;
      const persistedToken = String(persistedLease?.bridgeToken || '').trim();
      const persistedPort = Number(persistedLease?.bridgePort || 0);
      if (!bridgeHttpState.bridgeToken) {
        bridgeHttpState.bridgeToken = /^[0-9a-f]{64}$/i.test(persistedToken)
          ? persistedToken
          : crypto.randomBytes(32).toString('hex');
      }

      const srv = http.createServer((req, res) => {
        // 注意：主窗口为 https://127.0.0.1，桥接为 http://127.0.0.1，跨协议请求在 Chromium 中必然携带
        // Sec-Fetch-Site: cross-site；此处通过严格 Origin 白名单 + Host 校验 + 256-bit 随机令牌保障回环安全。
        const origin = String(req.headers.origin || '').trim();
        if (!isAllowedBridgeOrigin(origin) && !allowedDynamicOrigins.has(origin)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Forbidden origin' }));
          return;
        }

        const hostHeader = String(req.headers.host || '').trim().toLowerCase();
        if (
          hostHeader &&
          hostHeader !== `127.0.0.1:${bridgeHttpState.bridgePort}` &&
          hostHeader !== `localhost:${bridgeHttpState.bridgePort}` &&
          hostHeader !== `[::1]:${bridgeHttpState.bridgePort}`
        ) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Forbidden host' }));
          return;
        }

        applyCorsHeaders(res, origin);

        const method = String(req.method || 'GET').toUpperCase();
        if (method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        let parsedUrl;
        try {
          parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${bridgeHttpState.bridgePort}`);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Malformed URL' }));
          return;
        }

        if (method === 'POST' && parsedUrl.pathname === BRIDGE_ROUTE_PING_PATH) {
          const pingToken = String(req.headers['x-usage-monitor-token'] || '');
          if (!verifyBridgeToken(pingToken, bridgeHttpState.bridgeToken, crypto.timingSafeEqual)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid bridge token' }));
            return;
          }
          bridgeHttpState.lastBridgeHttpActivityMs = Date.now();
          res.writeHead(204);
          res.end();
          scheduleRoutePingSync(80);
          return;
        }

        if (!ALLOWED_BRIDGE_PATHS.has(parsedUrl.pathname)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not found' }));
          return;
        }

        const headerToken = String(req.headers['x-usage-monitor-token'] || '');
        if (!verifyBridgeToken(headerToken, bridgeHttpState.bridgeToken, crypto.timingSafeEqual)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid bridge token' }));
          return;
        }
        bridgeHttpState.lastBridgeHttpActivityMs = Date.now();

        const headerEndpointRaw = String(
          req.headers[WINDOW_BRIDGE_ENDPOINT_HEADER.toLowerCase()] || ''
        ).trim();
        const queryEndpointRaw = String(parsedUrl.searchParams.get('endpointId') || '').trim();
        const requestedEndpointRaw = headerEndpointRaw || queryEndpointRaw;
        const normalizedReqEndpoint = requestedEndpointRaw
          ? normalizeEndpointId(requestedEndpointRaw)
          : LOCAL_ENDPOINT_ID;
        if (normalizedReqEndpoint === null) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid endpointId' }));
          return;
        }

        if (method === 'GET') {
          const queryData = Object.fromEntries(parsedUrl.searchParams.entries());
          Promise.resolve(invokeApiHandler(parsedUrl.pathname, 'GET', queryData, normalizedReqEndpoint))
            .then((out) => {
              const hdrs = {
                'Content-Type': out.contentType || 'application/json',
                ...(out.headers || {}),
              };
              res.writeHead(out.status || 200, hdrs);
              res.end(out.body);
            })
            .catch((err) => {
              if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
              }
              res.end(
                JSON.stringify({
                  error: 'Internal bridge error',
                  detail: String(err?.message || err || ''),
                })
              );
            });
          return;
        }

        if (method !== 'POST') {
          res.writeHead(405, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Method not allowed' }));
          return;
        }

        let maxBodyBytes =
          parsedUrl.pathname === '/api/export-file'
            ? BRIDGE_MAX_EXPORT_BODY_BYTES
            : BRIDGE_MAX_BODY_BYTES;
        const chunks = [];
        let totalBytes = 0;
        let aborted = false;
        let checkedSettingsExportPrefix = false;
        req.on('data', (chunk) => {
          const nextTotal = totalBytes + chunk.length;
          if (
            nextTotal > maxBodyBytes &&
            !checkedSettingsExportPrefix &&
            parsedUrl.pathname === '/api/settings' &&
            nextTotal <= BRIDGE_MAX_EXPORT_BODY_BYTES
          ) {
            checkedSettingsExportPrefix = true;
            const sampleParts = chunks.length > 0 ? [...chunks, chunk] : [chunk];
            const headBuf = Buffer.concat(sampleParts, Math.min(nextTotal, 512));
            const headStr = headBuf.toString('utf8').trimStart();
            if (/^\{\s*"__exportFileAction"\s*:\s*"(?:save|reveal)"/.test(headStr)) {
              maxBodyBytes = BRIDGE_MAX_EXPORT_BODY_BYTES;
            }
          }
          totalBytes = nextTotal;
          if (totalBytes > maxBodyBytes) {
            aborted = true;
            chunks.length = 0;
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Payload too large' }));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', () => {
          if (aborted) return;
          let bodyObj = {};
          try {
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            bodyObj = raw ? JSON.parse(raw) : {};
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid JSON body' }));
            return;
          }
          if (
            totalBytes > BRIDGE_MAX_BODY_BYTES &&
            parsedUrl.pathname === '/api/settings' &&
            (!bodyObj ||
              typeof bodyObj !== 'object' ||
              Array.isArray(bodyObj) ||
              typeof bodyObj.__exportFileAction !== 'string')
          ) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Payload too large' }));
            return;
          }
          Promise.resolve(invokeApiHandler(parsedUrl.pathname, 'POST', bodyObj, normalizedReqEndpoint))
            .then((out) => {
              const hdrs = {
                'Content-Type': out.contentType || 'application/json',
                ...(out.headers || {}),
              };
              res.writeHead(out.status || 200, hdrs);
              res.end(out.body);
            })
            .catch((err) => {
              if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
              }
              res.end(
                JSON.stringify({
                  error: 'Internal bridge error',
                  detail: String(err?.message || err || ''),
                })
              );
            });
        });
      });

      const listenOnLoopback = (targetPort) =>
        new Promise((resolve, reject) => {
          const onErr = (err) => {
            srv.removeListener('listening', onListening);
            reject(err);
          };
          const onListening = () => {
            srv.removeListener('error', onErr);
            resolve();
          };
          srv.once('error', onErr);
          srv.once('listening', onListening);
          srv.listen(targetPort, '127.0.0.1');
        });

      const preferredPort =
        Number.isInteger(persistedPort) && persistedPort >= 1024 && persistedPort <= 65535
          ? persistedPort
          : 0;
      if (preferredPort > 0) {
        try {
          await listenOnLoopback(preferredPort);
        } catch {
          await listenOnLoopback(0);
        }
      } else {
        await listenOnLoopback(0);
      }
      srv.unref?.();
      const addr = srv.address();
      bridgeHttpState.bridgePort = typeof addr === 'object' && addr ? Number(addr.port || 0) : 0;
      bridgeHttpState.server = srv;
      if (leaseFilePath && bridgeHttpState.bridgePort > 0 && !hasActiveExternalLeaderLease()) {
        saveLeaseWithPeers({
          pid: process.pid,
          bundleVersion: String(getBundleVersionFn() || ''),
          bridgePort: bridgeHttpState.bridgePort,
          bridgeToken: bridgeHttpState.bridgeToken,
          updatedAtMs: Date.now(),
        });
      }
      return { port: bridgeHttpState.bridgePort, token: bridgeHttpState.bridgeToken };
    })().finally(() => {
      bridgeHttpState.serverStartPromise = null;
    });

    return bridgeHttpState.serverStartPromise;
  }

  function isLoopbackWsUrl(rawUrl) {
    return /^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+(?:\/|$)/i.test(String(rawUrl || '').trim());
  }

  function encodeMaskedWsFrame(cryptoMod, opcode, textOrBuf) {
    const payload = Buffer.isBuffer(textOrBuf)
      ? textOrBuf
      : Buffer.from(String(textOrBuf || ''), 'utf8');
    const len = payload.length;
    let hdr;
    if (len < 126) {
      hdr = Buffer.from([0x80 | (opcode & 0x0f), 0x80 | len]);
    } else if (len <= 65535) {
      hdr = Buffer.allocUnsafe(4);
      hdr[0] = 0x80 | (opcode & 0x0f);
      hdr[1] = 0x80 | 126;
      hdr.writeUInt16BE(len, 2);
    } else {
      hdr = Buffer.allocUnsafe(10);
      hdr[0] = 0x80 | (opcode & 0x0f);
      hdr[1] = 0x80 | 127;
      hdr.writeUInt32BE(Math.floor(len / 4294967296), 2);
      hdr.writeUInt32BE(len >>> 0, 6);
    }
    const mask = cryptoMod.randomBytes(4);
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i += 1) {
      masked[i] = payload[i] ^ mask[i & 3];
    }
    return Buffer.concat([hdr, mask, masked]);
  }

  async function runSequentialViaRawLoopbackWebSocket(
    wsUrl,
    expressions,
    effectiveTimeoutMs,
    signal = null
  ) {
    if (signal?.aborted) {
      throw new Error('CDP Runtime.evaluate aborted');
    }
    const { http, crypto } = await loadNodeDeps();
    if (signal?.aborted) {
      throw new Error('CDP Runtime.evaluate aborted');
    }
    const parsed = new URL(wsUrl);
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
    const port = Number(parsed.port) || 80;
    const pathWithQuery = `${parsed.pathname || '/'}${parsed.search || ''}`;
    const wsKey = crypto.randomBytes(16).toString('base64');

    return new Promise((resolve, reject) => {
      const results = new Array(expressions.length);
      let idx = 0;
      let settled = false;
      let sock = null;
      let req = null;
      let recvBuf = Buffer.alloc(0);
      let msgChunks = [];
      let onAbort = null;
      const timer = setTimeout(() => {
        finish(new Error('CDP Runtime.evaluate timeout'));
      }, effectiveTimeoutMs);

      function finish(err, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (onAbort && signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        if (req) {
          try {
            req.destroy();
          } catch {
            // 忽略请求销毁异常
          }
        }
        if (sock) {
          try {
            sock.destroy();
          } catch {
            // 忽略 socket 销毁异常
          }
        }
        if (err) reject(err);
        else resolve(value);
      }

      if (signal && typeof signal.addEventListener === 'function') {
        onAbort = () => finish(new Error('CDP Runtime.evaluate aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      }

      function sendNext() {
        if (settled) return;
        if (idx >= expressions.length) {
          finish(null, results);
          return;
        }
        try {
          const cmd = JSON.stringify({
            id: idx + 1,
            method: 'Runtime.evaluate',
            params: {
              expression: expressions[idx],
              returnByValue: true,
              awaitPromise: true,
            },
          });
          sock.write(encodeMaskedWsFrame(crypto, 0x1, cmd));
        } catch (err) {
          finish(err);
        }
      }

      req = http.request({
        hostname,
        port,
        path: pathWithQuery,
        method: 'GET',
        agent: false,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': wsKey,
        },
      });

      req.on('error', (err) => finish(err));
      req.on('response', (res) => {
        res.resume();
        finish(new Error(`CDP WebSocket upgrade rejected (${res.statusCode || 0})`));
      });

      function pumpFrames() {
        while (!settled && recvBuf.length >= 2) {
          const b0 = recvBuf[0];
          const b1 = recvBuf[1];
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const isMasked = (b1 & 0x80) !== 0;
          let len = b1 & 0x7f;
          let offset = 2;

          if (len === 126) {
            if (recvBuf.length < offset + 2) break;
            len = recvBuf.readUInt16BE(offset);
            offset += 2;
          } else if (len === 127) {
            if (recvBuf.length < offset + 8) break;
            len = recvBuf.readUInt32BE(offset) * 4294967296 + recvBuf.readUInt32BE(offset + 4);
            offset += 8;
          }

          let maskKey = null;
          if (isMasked) {
            if (recvBuf.length < offset + 4) break;
            maskKey = recvBuf.subarray(offset, offset + 4);
            offset += 4;
          }

          if (recvBuf.length < offset + len) break;
          let payload = recvBuf.subarray(offset, offset + len);
          recvBuf = recvBuf.subarray(offset + len);

          if (maskKey) {
            const unmasked = Buffer.allocUnsafe(payload.length);
            for (let i = 0; i < payload.length; i += 1) {
              unmasked[i] = payload[i] ^ maskKey[i & 3];
            }
            payload = unmasked;
          }

          if (opcode === 0x8) {
            finish(new Error('CDP WebSocket closed before response'));
            return;
          }
          if (opcode === 0x9) {
            try {
              sock?.write(encodeMaskedWsFrame(crypto, 0x0a, payload));
            } catch {
              // 忽略 Pong 写入异常
            }
            continue;
          }
          if (opcode === 0xa) {
            continue;
          }
          if (opcode === 0x1 || opcode === 0x0) {
            msgChunks.push(payload);
            if (fin) {
              const rawText = Buffer.concat(msgChunks).toString('utf8');
              msgChunks = [];
              try {
                const msg = JSON.parse(rawText);
                if (msg && msg.id === idx + 1) {
                  results[idx] = msg;
                  const isIntermediate = idx < expressions.length - 1;
                  if (isIntermediate && (msg.error || msg.result?.exceptionDetails)) {
                    const chunkErr = new Error(
                      msg.error?.message ||
                        msg.result?.exceptionDetails?.exception?.description ||
                        msg.result?.exceptionDetails?.text ||
                        `CDP sequential chunk ${idx + 1} failed`
                    );
                    chunkErr.isCdpSequentialChunkError = true;
                    finish(chunkErr);
                    return;
                  }
                  idx += 1;
                  sendNext();
                }
              } catch {
                // 忽略无关事件帧
              }
            }
          }
        }
      }

      req.on('upgrade', (_res, socket, head) => {
        sock = socket;
        sock.setNoDelay?.(true);
        sock.on('error', (err) => finish(err));
        sock.on('close', () => finish(new Error('CDP WebSocket socket closed')));
        sock.on('data', (chunk) => {
          recvBuf = recvBuf.length > 0 ? Buffer.concat([recvBuf, chunk]) : chunk;
          pumpFrames();
        });

        sendNext();

        if (!settled && head && head.length > 0) {
          recvBuf = Buffer.concat([recvBuf, head]);
          pumpFrames();
        }
      });

      req.end();
    });
  }

  async function evaluateWithWebSocketImpl(WS, wsUrl, expression, effectiveTimeoutMs, signal = null) {
    let ws = null;
    let timer = null;
    let onAbort = null;
    try {
      ws = new WS(wsUrl);
      const evalResult = await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (ok, val) => {
          if (settled) return;
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (ok) resolve(val);
          else reject(val);
        };

        timer = setTimeout(() => {
          finish(false, new Error('CDP Runtime.evaluate timeout'));
        }, effectiveTimeoutMs);

        if (signal && typeof signal.addEventListener === 'function') {
          onAbort = () => finish(false, new Error('CDP Runtime.evaluate aborted'));
          signal.addEventListener('abort', onAbort, { once: true });
        }

        const onOpen = () => {
          if (settled) return;
          try {
            ws.send(
              JSON.stringify({
                id: 1,
                method: 'Runtime.evaluate',
                params: {
                  expression,
                  returnByValue: true,
                  awaitPromise: true,
                },
              })
            );
          } catch (err) {
            finish(false, err);
          }
        };

        const onMessage = (ev) => {
          if (settled) return;
          try {
            const raw = typeof ev?.data === 'string' ? ev.data : String(ev?.data || '');
            const msg = JSON.parse(raw);
            if (msg && msg.id === 1) {
              finish(true, msg);
            }
          } catch {
            // 忽略无关事件帧
          }
        };

        const onError = (err) => {
          finish(false, err instanceof Error ? err : new Error('CDP WebSocket error'));
        };

        const onClose = () => {
          finish(false, new Error('CDP WebSocket closed'));
        };

        ws.addEventListener('open', onOpen, { once: true });
        ws.addEventListener('message', onMessage);
        ws.addEventListener('error', onError, { once: true });
        ws.addEventListener('close', onClose, { once: true });
      });
      return evalResult;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort && signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      if (ws) {
        try {
          ws.close();
        } catch {
          // 忽略关闭异常
        }
      }
    }
  }

  async function evaluateOnTarget(wsUrl, expression, timeoutMsOverride = 0, signal = null) {
    if (signal?.aborted) {
      throw new Error('CDP Runtime.evaluate aborted');
    }
    const effectiveTimeoutMs = Math.max(500, Number(timeoutMsOverride) || cdpTimeoutMs);
    const WS = customWebSocketImpl || globalThis.WebSocket;
    if (typeof WS === 'function') {
      try {
        return await evaluateWithWebSocketImpl(WS, wsUrl, expression, effectiveTimeoutMs, signal);
      } catch (err) {
        // Node.js 24 内置 undici WebSocket 会按 WHATWG Fetch 规范拦截 6665-6669 等端口；
        // 当无显式注入 Mock WebSocket、非主动取消/超时且目标为本机回环地址时，无缝降级为 node:http RFC 6455 直连。
        if (
          !customWebSocketImpl &&
          !signal?.aborted &&
          err?.message !== 'CDP Runtime.evaluate aborted' &&
          err?.message !== 'CDP Runtime.evaluate timeout' &&
          isLoopbackWsUrl(wsUrl)
        ) {
          const resList = await runSequentialViaRawLoopbackWebSocket(
            wsUrl,
            [expression],
            effectiveTimeoutMs,
            signal
          );
          return resList[0];
        }
        throw err;
      }
    }
    if (isLoopbackWsUrl(wsUrl)) {
      const resList = await runSequentialViaRawLoopbackWebSocket(
        wsUrl,
        [expression],
        effectiveTimeoutMs,
        signal
      );
      return resList[0];
    }
    throw new Error('WebSocket runtime unavailable');
  }

  async function evaluateSequentialWithWebSocketImpl(WS, wsUrl, expressions, effectiveTimeoutMs) {
    let ws = null;
    let timer = null;
    try {
      ws = new WS(wsUrl);
      return await new Promise((resolve, reject) => {
        const results = new Array(expressions.length);
        let idx = 0;
        let settled = false;
        const finish = (ok, val) => {
          if (settled) return;
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (ok) resolve(val);
          else reject(val);
        };
        timer = setTimeout(() => {
          finish(false, new Error('CDP Runtime.evaluate timeout'));
        }, effectiveTimeoutMs);

        const sendNext = () => {
          if (settled) return;
          if (idx >= expressions.length) {
            finish(true, results);
            return;
          }
          const msgId = idx + 1;
          try {
            ws.send(
              JSON.stringify({
                id: msgId,
                method: 'Runtime.evaluate',
                params: {
                  expression: expressions[idx],
                  returnByValue: true,
                  awaitPromise: true,
                },
              })
            );
          } catch (err) {
            finish(false, err);
          }
        };

        ws.addEventListener('open', sendNext, { once: true });
        ws.addEventListener('message', (ev) => {
          if (settled) return;
          try {
            const raw = typeof ev?.data === 'string' ? ev.data : String(ev?.data || '');
            const msg = JSON.parse(raw);
            if (msg && msg.id === idx + 1) {
              results[idx] = msg;
              const isIntermediate = idx < expressions.length - 1;
              if (isIntermediate && (msg.error || msg.result?.exceptionDetails)) {
                const chunkErr = new Error(
                  msg.error?.message ||
                    msg.result?.exceptionDetails?.exception?.description ||
                    msg.result?.exceptionDetails?.text ||
                    `CDP sequential chunk ${idx + 1} failed`
                );
                chunkErr.isCdpSequentialChunkError = true;
                finish(false, chunkErr);
                return;
              }
              idx += 1;
              sendNext();
            }
          } catch {
            // 忽略无关帧
          }
        });
        ws.addEventListener(
          'error',
          (err) => finish(false, err instanceof Error ? err : new Error('CDP WebSocket error')),
          { once: true }
        );
        ws.addEventListener(
          'close',
          () => {
            if (!settled) finish(false, new Error('CDP WebSocket closed'));
          },
          { once: true }
        );
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (ws) {
        try {
          ws.close();
        } catch {
          // 忽略关闭异常
        }
      }
    }
  }

  async function evaluateSequentialOnTarget(wsUrl, expressions, timeoutMsOverride = 15000) {
    const effectiveTimeoutMs = Math.max(2000, Number(timeoutMsOverride) || 15000);
    const WS = customWebSocketImpl || globalThis.WebSocket;
    if (typeof WS === 'function') {
      try {
        return await evaluateSequentialWithWebSocketImpl(
          WS,
          wsUrl,
          expressions,
          effectiveTimeoutMs
        );
      } catch (err) {
        if (
          !customWebSocketImpl &&
          !err?.isCdpSequentialChunkError &&
          err?.message !== 'CDP Runtime.evaluate timeout' &&
          isLoopbackWsUrl(wsUrl)
        ) {
          return runSequentialViaRawLoopbackWebSocket(wsUrl, expressions, effectiveTimeoutMs, null);
        }
        throw err;
      }
    }
    if (isLoopbackWsUrl(wsUrl)) {
      return runSequentialViaRawLoopbackWebSocket(wsUrl, expressions, effectiveTimeoutMs, null);
    }
    throw new Error('WebSocket runtime unavailable');
  }

  async function evaluateScriptOnTarget(wsUrl, script, timeoutMs = 10000) {
    const safeTimeoutMs = Math.max(cdpTimeoutMs, Number(timeoutMs) || 10000);
    if (typeof script !== 'string' || script.length <= CDP_CHUNK_THRESHOLD) {
      return evaluateOnTarget(wsUrl, script, safeTimeoutMs);
    }
    const injectId = `umi_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const idJson = JSON.stringify(injectId);
    const exprs = [
      `(() => {
        window.__agUmInjectBuf = window.__agUmInjectBuf || Object.create(null);
        window.__agUmInjectBuf[${idJson}] = [];
        const t = setTimeout(() => {
          try {
            if (window.__agUmInjectBuf) {
              delete window.__agUmInjectBuf[${idJson}];
              if (Object.keys(window.__agUmInjectBuf).length === 0) delete window.__agUmInjectBuf;
            }
          } catch {}
        }, 30000);
        t?.unref?.();
        return true;
      })()`,
    ];
    for (let off = 0; off < script.length; off += CDP_CHUNK_SIZE) {
      const slice = script.slice(off, off + CDP_CHUNK_SIZE);
      exprs.push(
        `(() => { window.__agUmInjectBuf?.[${idJson}]?.push(${JSON.stringify(slice)}); return true; })()`
      );
    }
    exprs.push(
      `(() => {
        const parts = window.__agUmInjectBuf?.[${idJson}];
        if (window.__agUmInjectBuf) {
          delete window.__agUmInjectBuf[${idJson}];
          if (Object.keys(window.__agUmInjectBuf).length === 0) delete window.__agUmInjectBuf;
        }
        if (!Array.isArray(parts)) return { alive: false, dockKind: '', visible: false };
        const code = parts.join('');
        return (0, eval)(code);
      })()`
    );
    const chunkTimeoutMs = Math.max(safeTimeoutMs, Math.min(30000, 10000 + exprs.length * 600));
    try {
      const resList = await evaluateSequentialOnTarget(wsUrl, exprs, chunkTimeoutMs);
      const lastRes = resList[resList.length - 1] || null;
      const excText = String(
        lastRes?.result?.exceptionDetails?.exception?.description ||
          lastRes?.result?.exceptionDetails?.text ||
          ''
      );
      if (lastRes?.result?.exceptionDetails && /EvalError|unsafe-eval|Content Security Policy/i.test(excText)) {
        return evaluateOnTarget(wsUrl, script, safeTimeoutMs);
      }
      return lastRes;
    } catch (err) {
      await evaluateOnTarget(
        wsUrl,
        `(() => { if (window.__agUmInjectBuf) delete window.__agUmInjectBuf[${idJson}]; })()`,
        1500
      ).catch(() => {});
      throw err;
    }
  }

  function serializeRpcResultsForCdp(rpcResults) {
    if (!Array.isArray(rpcResults) || rpcResults.length === 0) return '[]';
    const hasRaw = rpcResults.some((item) => item && typeof item.__rawDataJson === 'string');
    if (!hasRaw) return JSON.stringify(rpcResults);
    const items = [];
    for (const item of rpcResults) {
      if (item && typeof item.__rawDataJson === 'string') {
        items.push(
          `{"id":${JSON.stringify(String(item.id || ''))},"ok":true,"status":${Number(item.status || 200)},"data":${item.__rawDataJson}}`
        );
      } else {
        items.push(JSON.stringify(item));
      }
    }
    return `[${items.join(',')}]`;
  }

  async function deliverRpcResultsToTarget(wsUrl, rpcResults) {
    const payloadJson = serializeRpcResultsForCdp(rpcResults);
    if (payloadJson.length <= CDP_CHUNK_THRESHOLD) {
      const deliverExpr = `${windowOverlayRef}?.[${overlayMethods.deliverRpc}]?.(${payloadJson})`;
      await evaluateOnTarget(wsUrl, deliverExpr);
      return;
    }
    const deliveryId = `umd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const idJson = JSON.stringify(deliveryId);
    const exprs = [
      `(() => {
        window.__agUmDeliverBuf = window.__agUmDeliverBuf || Object.create(null);
        window.__agUmDeliverBuf[${idJson}] = [];
        const t = setTimeout(() => {
          try {
            if (window.__agUmDeliverBuf) {
              delete window.__agUmDeliverBuf[${idJson}];
              if (Object.keys(window.__agUmDeliverBuf).length === 0) delete window.__agUmDeliverBuf;
            }
          } catch {}
        }, 30000);
        t?.unref?.();
        return true;
      })()`,
    ];
    for (let off = 0; off < payloadJson.length; off += CDP_CHUNK_SIZE) {
      const slice = payloadJson.slice(off, off + CDP_CHUNK_SIZE);
      exprs.push(`(() => { window.__agUmDeliverBuf?.[${idJson}]?.push(${JSON.stringify(slice)}); return true; })()`);
    }
    exprs.push(
      `(() => {
        const b = window.__agUmDeliverBuf?.[${idJson}];
        if (window.__agUmDeliverBuf) {
          delete window.__agUmDeliverBuf[${idJson}];
          if (Object.keys(window.__agUmDeliverBuf).length === 0) delete window.__agUmDeliverBuf;
        }
        if (!Array.isArray(b)) return false;
        const parsed = JSON.parse(b.join(''));
        return ${windowOverlayRef}?.[${overlayMethods.deliverRpc}]?.(parsed);
      })()`
    );
    const chunkTimeoutMs = Math.max(cdpTimeoutMs, Math.min(30000, 8000 + exprs.length * 400));
    try {
      await evaluateSequentialOnTarget(wsUrl, exprs, chunkTimeoutMs);
    } catch (err) {
      await evaluateOnTarget(
        wsUrl,
        `(() => { if (window.__agUmDeliverBuf) delete window.__agUmDeliverBuf[${idJson}]; })()`,
        1500
      ).catch(() => {});
      throw err;
    }
  }

  return { loadNodeDeps, invokeApiHandler, executeRpcBatch, ensureBridgeServer, evaluateOnTarget, evaluateSequentialOnTarget, evaluateScriptOnTarget, deliverRpcResultsToTarget };
}
