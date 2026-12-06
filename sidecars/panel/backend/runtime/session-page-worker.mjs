/**
 * @fileoverview 独立会话分页扫描 Worker 入口 (`session-page-worker.mjs`)。
 *
 * 在独立 V8 线程内执行增量目录索引、SQLite 轻量探测和协作分片附件体积统计，
 * 每次仅响应主线程的下一页拉取请求，确保主服务事件循环零卡顿。
 */

import { parentPort } from 'node:worker_threads';
import { setLsRuntimeEndpoint } from '../core/environment.mjs';
import { pricingCatalogRevision, rebuildActiveCatalog } from '../pricing/catalog.mjs';
import { clearSessionManagerScanCaches } from '../sessions/readers.mjs';
import { streamSessionPages } from '../sessions/scan.mjs';

const scans = new Map();
let servicePricingRevision = pricingCatalogRevision;

parentPort?.on('message', async ({ action, id, options }) => {
  if (action === 'clear') {
    clearSessionManagerScanCaches();
    return;
  }
  if (action === 'close') {
    const scan = scans.get(id);
    scans.delete(id);
    scan?.controller.abort();
    await scan?.iterator.return();
    return;
  }
  try {
    const endpoint = options?.runtimeEndpoint;
    if (endpoint) {
      setLsRuntimeEndpoint(endpoint.baseUrl || endpoint.addr, endpoint.csrfToken, {
        isDynamic: endpoint.isDynamic,
      });
    }
    if (options && options.pricingRevision !== servicePricingRevision) {
      rebuildActiveCatalog();
      servicePricingRevision = options.pricingRevision;
    }
    let scan = scans.get(id);
    if (!scan) {
      const controller = new AbortController();
      scan = { controller, iterator: streamSessionPages({ ...options, signal: controller.signal }) };
      scans.set(id, scan);
    }
    const { value } = await scan.iterator.next();
    if (scans.get(id) !== scan) return;
    if (value?.done) {
      scans.delete(id);
      await scan.iterator.return();
    }
    parentPort.postMessage({ id, page: value });
  } catch (error) {
    scans.delete(id);
    parentPort.postMessage({ id, error: String(error?.message || error) });
  }
});
