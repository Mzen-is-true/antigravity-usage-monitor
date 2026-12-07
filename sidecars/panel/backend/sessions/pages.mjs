/**
 * @fileoverview 独立扫描线程中的分页会话扫描会话管理器 (`pages.mjs`)。
 *
 * 采用受控短长轮询（单次最长等待 250ms，每消费者最多领先 1 页）兼容桌面端 Sidecar、
 * 独立 WebUI HTTP 与 CDP 窗口桥接，全量扫描与附件体积统计均在专用 Worker 线程完成，
 * 避免阻塞 `/api/telemetry` 与桥接心跳。
 */

import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { SESSION_PAGE_WORKER_FILE } from '../core/paths.mjs';

const sessionPageScans = new Map();
const SESSION_PAGE_MAX_SCANS = 8;
const SESSION_PAGE_IDLE_MS = 120_000;
let sessionPageWorker;

function closeSessionPageScan(scan) {
  sessionPageScans.delete(scan.id);
  clearTimeout(scan.expiry);
  try {
    sessionPageWorker?.postMessage({ action: 'close', id: scan.id });
  } catch {
    // Worker 已关闭时忽略通知
  }
  scan.wake?.();
}

export function invalidateSessionPages() {
  for (const scan of Array.from(sessionPageScans.values())) {
    closeSessionPageScan(scan);
  }
  try {
    sessionPageWorker?.postMessage({ action: 'clear' });
  } catch {
    // Worker 已关闭时忽略通知
  }
}

export async function shutdownSessionPages() {
  for (const scan of Array.from(sessionPageScans.values())) {
    closeSessionPageScan(scan);
  }
  const current = sessionPageWorker;
  sessionPageWorker = undefined;
  if (!current) return;
  try {
    current.postMessage({ action: 'clear' });
  } catch {
    // ignore
  }
  try {
    await current.terminate();
  } catch {
    // ignore
  }
}

function spawnSessionPageWorker() {
  const workerUrl = pathToFileURL(SESSION_PAGE_WORKER_FILE);
  const env = { ...process.env, USAGE_MONITOR_SESSION_SCAN_WORKER: '1' };
  try {
    return new Worker(workerUrl, { execArgv: [], env });
  } catch (error) {
    if (error?.code !== 'ERR_WORKER_INVALID_EXEC_ARGV') throw error;
    return new Worker(workerUrl, { env });
  }
}

function getSessionPageWorker() {
  if (sessionPageWorker) return sessionPageWorker;
  const current = spawnSessionPageWorker();
  sessionPageWorker = current;
  current.on('message', ({ id, page, error }) => {
    const scan = sessionPageScans.get(id);
    if (!scan) return;
    scan.page = page;
    scan.error = error;
    scan.wake?.();
  });
  function lost(error) {
    if (sessionPageWorker !== current) return;
    sessionPageWorker = undefined;
    for (const scan of Array.from(sessionPageScans.values())) {
      scan.error = String(error?.message || 'Session scan worker stopped');
      scan.wake?.();
    }
  }
  current.on('error', lost);
  current.on('exit', () => lost());
  current.unref();
  return current;
}

export async function readSessionPage(request, options = {}) {
  const index = request.index ?? 0;
  if (!Number.isSafeInteger(index) || index < 0) throw new Error('Invalid session page');
  if (request.cancel && !request.scanId) return { done: true };
  let scan = sessionPageScans.get(request.scanId);
  if (!scan && (request.scanId || index !== 0)) throw new Error('Session scan expired');
  if (!scan) {
    // 已完成扫描仅保留末页以应对传输重试，达到上限时优先回收已完成项
    if (sessionPageScans.size >= SESSION_PAGE_MAX_SCANS) {
      const finished = [...sessionPageScans.values()].find((entry) => entry.page?.done || entry.error);
      if (finished) closeSessionPageScan(finished);
      else throw new Error('Too many active session scans');
    }
    scan = { id: randomUUID(), index: -1 };
    sessionPageScans.set(scan.id, scan);
  }
  if (request.cancel) {
    closeSessionPageScan(scan);
    return { done: true };
  }
  clearTimeout(scan.expiry);
  scan.expiry = setTimeout(() => closeSessionPageScan(scan), SESSION_PAGE_IDLE_MS);
  scan.expiry.unref();
  if (index !== scan.index) {
    if (scan.error || scan.page?.done || index !== scan.index + 1 || (scan.index >= 0 && !scan.page)) {
      throw new Error('Unexpected session page');
    }
    scan.index = index;
    scan.page = null;
    scan.ready = new Promise((resolve) => {
      scan.wake = resolve;
    });
    try {
      getSessionPageWorker().postMessage({
        action: 'next',
        id: scan.id,
        ...(index === 0 ? { options } : {}),
      });
    } catch (error) {
      closeSessionPageScan(scan);
      throw error;
    }
  }
  if (!scan.page && !scan.error) {
    let timer;
    try {
      await Promise.race([
        scan.ready,
        new Promise((resolve) => {
          timer = setTimeout(resolve, 250);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  if (scan.error || !sessionPageScans.has(scan.id)) {
    throw new Error(scan.error || 'Session scan expired');
  }
  if (scan.index !== index) throw new Error('Unexpected session page');
  return { scanId: scan.id, index, ...(scan.page || { pending: true }) };
}
