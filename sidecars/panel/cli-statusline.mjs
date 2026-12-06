/** @fileoverview 固定 CLI 状态栏入口；保留直接执行与 #autorun 接线。 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCliLocalSessionMetrics } from './backend/cli/local-session.mjs';
import {
  parseCliStatusLineArgs,
  buildPersistableStatusLineFlags,
  buildMergedCliCapsuleContext,
  runCliStatusLineMain,
} from './backend/cli/statusline.mjs';

export {
  resolveCliLocalSessionMetrics,
  parseCliStatusLineArgs,
  buildPersistableStatusLineFlags,
  buildMergedCliCapsuleContext,
  runCliStatusLineMain,
};

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
const isDirectEntry =
  (invokedPath && invokedPath === fileURLToPath(import.meta.url)) ||
  import.meta.url.endsWith('#autorun');
if (isDirectEntry) {
  runCliStatusLineMain().catch(() => {
    // 严格保证静默退出 0，绝不触发 CLI 连续 30 次失败熔断器
    process.exitCode = 0;
  });
}
