/** @fileoverview 固定 CLI 状态栏入口；保留直接执行与 #autorun 接线。 */

import { isDirectEntryScript } from './backend/core/paths.mjs';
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

const isDirectEntry =
  isDirectEntryScript(import.meta.url) || import.meta.url.endsWith('#autorun');
if (isDirectEntry) {
  runCliStatusLineMain().catch(() => {
    // 严格保证静默退出 0，绝不触发 CLI 连续 30 次失败熔断器
    process.exitCode = 0;
  });
}
