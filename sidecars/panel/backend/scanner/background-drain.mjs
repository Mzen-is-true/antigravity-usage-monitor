/** @fileoverview 本地缓存后台重建代次、让出调度、停止、进度与队列排空。 */

import { localConversationFileSnapshot } from './local-sources.mjs';

export const LS_SCAN_TIME_SLICE_MS = 12;
const LS_SCAN_BG_DRAIN_BATCH = 16;
const LS_SCAN_BG_INTER_BATCH_DELAY_MS = 4;
export let localRebuildGeneration = 0;
let localBackgroundDrainStopped = false;
export let activeLocalBackgroundDrain = null;
let localRebuildBatchHook = null;
export let localRebuildState = {
  armed: false,
  active: false,
  generation: 0,
  completed: 0,
  total: 0,
  remaining: 0,
  updatedAtMs: 0,
};

export function lsScanCanYieldMacrotask() {
  return typeof setImmediate === 'function';
}

export function lsScanYieldMacrotask() {
  if (typeof setImmediate === 'function') {
    return new Promise((resolve) => setImmediate(resolve));
  }
  return Promise.resolve();
}

const pendingBgDrainDelayWakers = new Set();

function wakePendingBackgroundDrainDelays() {
  if (pendingBgDrainDelayWakers.size === 0) return;
  for (const wake of [...pendingBgDrainDelayWakers]) {
    wake();
  }
}

function lsScanWaitUnrefDelay(delayMs = LS_SCAN_BG_INTER_BATCH_DELAY_MS) {
  if (typeof setTimeout === 'function') {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        pendingBgDrainDelayWakers.delete(done);
        resolve();
      };
      pendingBgDrainDelayWakers.add(done);
      timer = setTimeout(done, delayMs);
      timer?.unref?.();
    });
  }
  return lsScanYieldMacrotask();
}

export function lsScanCreateTimeSliceYielder(budgetMs = LS_SCAN_TIME_SLICE_MS) {
  if (!lsScanCanYieldMacrotask()) {
    return {
      maybeYield: () => null,
      forceYield: () => Promise.resolve(),
    };
  }
  const nowFn =
    typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? () => performance.now()
      : () => Date.now();
  let sliceStartMs = nowFn();
  let pendingYield = null;
  async function waitForSliceTurn() {
    while (nowFn() - sliceStartMs >= budgetMs) {
      if (!pendingYield) {
        pendingYield = lsScanYieldMacrotask().finally(() => {
          pendingYield = null;
          sliceStartMs = nowFn();
        });
      }
      await pendingYield;
    }
  }
  return {
    maybeYield() {
      if (nowFn() - sliceStartMs < budgetMs) return null;
      return waitForSliceTurn();
    },
    forceYield() {
      if (!pendingYield) {
        pendingYield = lsScanYieldMacrotask().finally(() => {
          pendingYield = null;
          sliceStartMs = nowFn();
        });
      }
      return pendingYield;
    },
  };
}

export function getLocalRebuildGeneration() {
  return localRebuildGeneration;
}

export function setLocalBackgroundRebuildHook(hookFn) {
  localRebuildBatchHook = typeof hookFn === 'function' ? hookFn : null;
}

export function getLocalCacheRebuildStatus() {
  return {
    active: Boolean(localRebuildState.active),
    completed: Number(localRebuildState.completed || 0),
    total: Number(localRebuildState.total || 0),
    remaining: Number(localRebuildState.remaining || 0),
    updatedAtMs: Number(localRebuildState.updatedAtMs || 0),
  };
}

export function isLocalBackgroundRebuildActive() {
  return Boolean(
    localRebuildState.active || localRebuildState.armed || activeLocalBackgroundDrain
  );
}

export function resetLocalCacheRebuildState({ totalHint = 0, armed = false } = {}) {
  localRebuildGeneration += 1;
  localBackgroundDrainStopped = false;
  activeLocalBackgroundDrain = null;
  wakePendingBackgroundDrainDelays();
  const cleanTotal = Math.max(0, Math.floor(Number(totalHint) || 0));
  localRebuildState = {
    armed: Boolean(armed),
    active: false,
    generation: localRebuildGeneration,
    completed: 0,
    total: cleanTotal,
    remaining: cleanTotal,
    updatedAtMs: Date.now(),
  };
}

export async function stopLocalBackgroundCacheRebuild() {
  localBackgroundDrainStopped = true;
  localRebuildGeneration += 1;
  const pending = activeLocalBackgroundDrain;
  activeLocalBackgroundDrain = null;
  wakePendingBackgroundDrainDelays();
  localRebuildState = {
    ...localRebuildState,
    armed: false,
    active: false,
    remaining: 0,
    updatedAtMs: Date.now(),
  };
  if (pending) {
    try {
      await pending;
    } catch {
      // Ignore background drain cancellation errors during shutdown
    }
  }
  localConversationFileSnapshot.clear();
}


export function scheduleScannerBackgroundDrain({
  isRemote,
  useProgressiveLocal,
  deferredCidSet,
  deferredConvs,
  isDeferredConvAlreadySynced,
  isFetchInCooldown,
  buildConvSig,
  scanGeneration,
  rawConversations,
  attemptedFetchIds,
  fetchTrajectoryBatch,
  reconcileParentSubagentRefs,
  convergeSubagentRootChain,
  cacheWriteState,
  hasPendingSave,
  cacheStore,
}) {
  let snapshotDeferredCascadeIds = null;
  if (!isRemote && useProgressiveLocal) {
    const remainingDeferred =
      deferredCidSet.size > 0
        ? deferredConvs.filter(
            (c) =>
              deferredCidSet.has(c.cascadeId.toLowerCase()) &&
              !isDeferredConvAlreadySynced(c) &&
              !isFetchInCooldown(c, buildConvSig(c))
          )
        : [];
    if (remainingDeferred.length > 0) {
      snapshotDeferredCascadeIds = new Set(
        remainingDeferred.map((c) => c.cascadeId.toLowerCase())
      );
    }
    const trackRebuildProgress =
      scanGeneration === localRebuildGeneration &&
      Boolean(localRebuildState.armed || localRebuildState.active);
    if (
      remainingDeferred.length > 0 &&
      !activeLocalBackgroundDrain &&
      scanGeneration === localRebuildGeneration &&
      !localBackgroundDrainStopped
    ) {
      if (trackRebuildProgress) {
        const totalToRebuild = Math.max(rawConversations.length, localRebuildState.total || 0);
        localRebuildState = {
          armed: false,
          active: true,
          generation: scanGeneration,
          completed: Math.max(0, totalToRebuild - remainingDeferred.length),
          total: Math.max(totalToRebuild, remainingDeferred.length),
          remaining: remainingDeferred.length,
          updatedAtMs: Date.now(),
        };
      }
      const shouldAbortBg = () =>
        scanGeneration !== localRebuildGeneration || localBackgroundDrainStopped;
      const drainQueue = remainingDeferred.slice();
      const drainTask = (async () => {
        for (let off = 0; off < drainQueue.length; off += LS_SCAN_BG_DRAIN_BATCH) {
          if (shouldAbortBg()) return;
          await lsScanWaitUnrefDelay(LS_SCAN_BG_INTER_BATCH_DELAY_MS);
          if (shouldAbortBg()) return;
          const rawChunk = drainQueue.slice(off, off + LS_SCAN_BG_DRAIN_BATCH);
          for (let j = off; j < Math.min(drainQueue.length, off + LS_SCAN_BG_DRAIN_BATCH); j++) {
            drainQueue[j] = null;
          }
          const pendingChunk = [];
          for (const conv of rawChunk) {
            if (!conv || isDeferredConvAlreadySynced(conv)) {
              continue;
            }
            attemptedFetchIds.delete(conv.cascadeId.toLowerCase());
            pendingChunk.push(conv);
          }
          if (pendingChunk.length > 0) {
            const rawLenBefore = rawConversations.length;
            await fetchTrajectoryBatch(pendingChunk, { shouldAbort: shouldAbortBg });
            if (shouldAbortBg()) return;
            await reconcileParentSubagentRefs({
              candidateParents: pendingChunk,
              shouldAbort: shouldAbortBg,
            });
            if (shouldAbortBg()) return;
            const latestById = new Map(rawConversations.map((c) => [c.cascadeId.toLowerCase(), c]));
            const touchedSubs = [
              ...pendingChunk.filter((c) => c.isSubagent),
              ...rawConversations.slice(rawLenBefore),
            ];
            if (touchedSubs.length > 0) {
              convergeSubagentRootChain(touchedSubs, latestById);
            }
            const batchModifiedCache = Boolean(cacheWriteState.cacheDirty || hasPendingSave());
            if (!shouldAbortBg() && batchModifiedCache) {
              cacheStore.flushTrajectoryCacheNow();
              cacheWriteState.cacheDirty = false;
            }
            if (batchModifiedCache || trackRebuildProgress) {
              localRebuildBatchHook?.({ finished: false });
            }
          }
          if (shouldAbortBg()) return;
          if (trackRebuildProgress) {
            const rem = Math.max(0, drainQueue.length - (off + LS_SCAN_BG_DRAIN_BATCH));
            const tot = Math.max(localRebuildState.total || 0, rawConversations.length);
            localRebuildState = {
              armed: false,
              active: rem > 0,
              generation: scanGeneration,
              completed: Math.max(0, tot - rem),
              total: tot,
              remaining: rem,
              updatedAtMs: Date.now(),
            };
          }
        }
        if (!shouldAbortBg()) {
          if (cacheWriteState.cacheDirty || hasPendingSave()) {
            cacheStore.flushTrajectoryCacheNow();
            cacheWriteState.cacheDirty = false;
          }
          if (trackRebuildProgress) {
            const finalTotal = Math.max(localRebuildState.total || 0, rawConversations.length);
            localRebuildState = {
              armed: false,
              active: false,
              generation: scanGeneration,
              completed: finalTotal,
              total: finalTotal,
              remaining: 0,
              updatedAtMs: Date.now(),
            };
          }
          localRebuildBatchHook?.({ finished: true });
        }
      })().finally(() => {
        if (activeLocalBackgroundDrain === drainTask) {
          activeLocalBackgroundDrain = null;
        }
      });
      activeLocalBackgroundDrain = drainTask;
    } else if (
      remainingDeferred.length === 0 &&
      !activeLocalBackgroundDrain &&
      trackRebuildProgress
    ) {
      const doneTotal = Math.max(rawConversations.length, localRebuildState.total || 0);
      localRebuildState = {
        armed: false,
        active: false,
        generation: scanGeneration,
        completed: doneTotal,
        total: doneTotal,
        remaining: 0,
        updatedAtMs: Date.now(),
      };
    }
  } else if (
    !isRemote &&
    !activeLocalBackgroundDrain &&
    (localRebuildState.armed || localRebuildState.active) &&
    scanGeneration === localRebuildGeneration
  ) {
    const doneTotal = Math.max(rawConversations.length, localRebuildState.total || 0);
    localRebuildState = {
      armed: false,
      active: false,
      generation: scanGeneration,
      completed: doneTotal,
      total: doneTotal,
      remaining: 0,
      updatedAtMs: Date.now(),
    };
  }
  return { snapshotDeferredCascadeIds };
}
