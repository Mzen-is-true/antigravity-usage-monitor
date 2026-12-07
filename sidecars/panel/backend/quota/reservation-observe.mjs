/** @fileoverview 单桶观察阶段：周期/基线、退款、官方上涨、滞后成本与统一收尾。 */

import {
  QR_COLD_START_JUMP_PCT,
  QR_COLD_START_MAX_COST_USD,
  QR_CONSUME_LAG_GRACE_MS,
  QR_CONSUME_MIN_SHORTFALL_PCT,
  QR_CONSUME_SHORTFALL_RATIO,
  QR_EXTERNAL_ACTIVE_WINDOW_MS,
  QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD,
  QR_EXTERNAL_BASELINE_USED_PCT,
  QR_EXTERNAL_SCAN_LAG_RECONCILE_MS,
  QR_EXTERNAL_SOLO_DRIFT_FLOOR_PCT,
  QR_IDLE_CONFIRM_REFUND_MS,
  QR_LEASE_REJECT_SURPLUS_RATIO,
  QR_LOCAL_ACTIVITY_GRACE_MS,
  QR_MAX_ACTIVE_LEASES,
  QR_MIN_DISPLAY_RESERVED_PCT,
  QR_MIN_JUMP_EXCESS_PCT,
  QR_MODEL_SINGLE_DOMINANCE_RATIO,
  QR_PENDING_COST_TTL_MS,
  QR_RATE_BOUNCE_COOLDOWN_MS,
  QR_RECAL_MAX_RATE_SHIFT_RATIO,
  QR_REFUND_CONFIRM_MIN_SAMPLES,
  QR_REFUND_CONFIRM_WINDOW_MS,
  QR_REFUND_EPSILON_PCT,
  QR_REPLICA_BOUNCE_MEMORY_MS,
  QR_SAFETY_MAX_USD_PER_HEAVY_EVENT,
  QR_TENTATIVE_NORMAL_PCT_EVICT,
  QR_TENTATIVE_NORMAL_STEPS_EVICT,
  QR_UNCONFIRMED_NORMAL_PCT_EVICT,
  QR_UNCONFIRMED_NORMAL_STEPS_EVICT,
  QR_UNCONFIRMED_RATIO_FLOOR,
  qrClamp,
  qrClampRate,
  qrClearBucketExternalUsage,
  qrCommitPendingRecalibration,
  qrComputeNetLocalUsedPct,
  qrConfirmAllLeases,
  qrConsumeLeasesFifo,
  qrCreatePendingRecalibration,
  qrDetectBucketReset,
  qrEstimateModelWeightedPct,
  qrFormatOutput,
  qrGetOrCreateModelRate,
  qrHasCalibratedHistory,
  qrIsPendingRecalReady,
  qrPruneExpiredLeases,
  qrRecordRateSample,
  qrRefreshBucketDensities,
  qrResetSlopeAnchor,
  qrResolveEffectiveRate,
  qrResolveIdleExternalThreshold,
  qrSanitizeModelCosts,
  qrSanitizeModelTokens,
  qrSumLeases,
  qrUpdateSlopeSamples,
} from './reservation-math.mjs';
import {
  qrComputeBaselineExternalPct,
  qrComputeCycleUnexplained,
  qrReconcileExpiredTentativeLeases,
  qrReconcileExternalUsageBound,
  qrResolveSafetyBillingRate,
} from './reservation-estimates.mjs';

export function createQuotaBucketObserver({ ensureHydrated, getOrCreateBucket, appendEventLog, persistIfNeeded }) {
  function observeBucket({
    bucketKey,
    poolKey = '',
    win = '',
    officialUsedPct,
    resetTimeMs = 0,
    quotaFetchedAtMs = 0,
    cycleCostUsd = 0,
    cycleCalls = 0,
    pricedTokens = 0,
    modelCostsUsd = null,
    modelTokens = null,
    unpricedCalls = 0,
    poolLastActivityMs = 0,
    activeSessionCount10m = 0,
    recent10mCostUsd = 0,
    hasRunningLocalSession = false,
    localScanIncomplete = false,
    suppressIdleExternal = false,
    forceExternalJump = false,
    detectExternalUsage = true,
    peerLastExternalUsageAtMs = 0,
    peerHasExternalUsage = false,
    unmatchedHeavySafety = null,
    observedCycleSafetyPct = 0,
    observedSafetyLatestMs = 0,
    hasObservedSafetyAuthority = false,
    deferRecalCommit = false,
    nowMs = Date.now(),
  }) {
    if (officialUsedPct === null || !Number.isFinite(officialUsedPct)) {
      return {
        reservedPct: 0,
        reservedLeaseCount: 0,
        reservedExpiresAtMs: null,
        externalUsedPct: 0,
        safetyReviewUsedPct: 0,
      };
    }
    ensureHydrated();
    const allowExternal = detectExternalUsage !== false;
    const safeUsed = qrClamp(Number(officialUsedPct), 0, 100);
    const safeCost = Math.max(0, Number(cycleCostUsd) || 0);
    const safeCalls = Math.max(0, Math.floor(Number(cycleCalls) || 0));
    const safePricedTokens = Math.max(0, Math.floor(Number(pricedTokens) || 0));
    const safeModelCosts = qrSanitizeModelCosts(modelCostsUsd);
    const safeModelTokens = qrSanitizeModelTokens(modelTokens);
    const safeUnpriced = Math.max(0, Number(unpricedCalls) || 0);
    const safeResetMs = Number(resetTimeMs) > 0 ? Number(resetTimeMs) : 0;
    const safeFetchTs = Number(quotaFetchedAtMs) > 0 ? Number(quotaFetchedAtMs) : nowMs;
    const safeSess10m = Math.max(0, Number(activeSessionCount10m) || 0);
    const safeCost10m = Math.max(0, Number(recent10mCostUsd) || 0);
    const parsedParts = String(bucketKey || '').split('::');
    const logPool = poolKey || parsedParts[2] || '';
    const logWin = win || parsedParts[3] || '';
    const st = getOrCreateBucket(bucketKey);
    const clearedDisabledExternal = !allowExternal && qrClearBucketExternalUsage(st);

    const recordLog = (event, fields = {}) => {
      appendEventLog(
        {
          ts: new Date(nowMs).toISOString(),
          pool: logPool,
          win: logWin,
          event,
          usedPct: +safeUsed.toFixed(3),
          dUsed: +(Number(fields.deltaOfficial) || 0).toFixed(3),
          costUsd: +safeCost.toFixed(4),
          dCost: +(Number(fields.rawDeltaCost) || 0).toFixed(4),
          expPct: +(Number(fields.expectedDeltaPct) || 0).toFixed(3),
          excessPct: +(Number(fields.excessPct) || 0).toFixed(3),
          rate: st.ratePctPerUsd !== null ? +st.ratePctPerUsd.toFixed(4) : null,
          rsvPct: Number(fields.reservedPct) || 0,
          leases: Number(fields.reservedLeaseCount) || 0,
          sess10m: safeSess10m,
          cost10m: +safeCost10m.toFixed(4),
        },
        nowMs
      );
    };

    // 1. 周期重置检测：静默忽略 0% 空闲池的滑动重置时间漂移；真正跨周期时清空租约，周重置同时挂载双缓冲无感重校准
    const resetCheck = qrDetectBucketReset(st, safeUsed, safeResetMs, logWin);
    if (resetCheck.isReset) {
      return observeCycleReset(resetCheck);
    }

    // 2. 首次观测：建立基线并按当前周期已有消耗做冷启动费率估计（检测到外部消耗或未计价调用时跳过累计比值反推）
    if (st.lastOfficialUsedPct === null) {
      return observeInitialBaseline();
    }

    if (safeResetMs > 0 && st.resetTimeMs === 0) {
      st.resetTimeMs = safeResetMs;
    }

    // 3. 同一份缓存配额响应：跳过重复差分，仅补齐缺失的单模型基线并检查租约超时清理
    const isFreshSample =
      safeFetchTs !== st.lastQuotaTs || Math.abs(safeUsed - st.lastOfficialUsedPct) > 1e-4;
    if (!isFreshSample) {
      return observeCachedQuotaSample();
    }

    const deltaOfficial = safeUsed - st.lastOfficialUsedPct;
    const rawDeltaCost = Math.max(0, safeCost - st.lastCycleCostUsd);
    const prevModelCosts = st.lastModelCostsUsd && typeof st.lastModelCostsUsd === 'object' ? st.lastModelCostsUsd : {};
    const hasValidPrevModelBaseline =
      st.lastCycleCostUsd <= 1e-6 || Object.keys(prevModelCosts).length > 0;
    const rawDeltaModelCosts = {};
    let totalModelDeltaUsd = 0;
    let dominantModelKey = '';
    let dominantModelDeltaUsd = 0;
    if (hasValidPrevModelBaseline) {
      for (const [mKey, curModelCost] of Object.entries(safeModelCosts)) {
        const prevModelCost = Number(prevModelCosts[mKey]) || 0;
        const dModel = curModelCost - prevModelCost;
        if (dModel > 1e-6) {
          rawDeltaModelCosts[mKey] = dModel;
          totalModelDeltaUsd += dModel;
          if (dModel > dominantModelDeltaUsd) {
            dominantModelDeltaUsd = dModel;
            dominantModelKey = mKey;
          }
        }
      }
    }
    const modelDeltaMatchesTotal =
      totalModelDeltaUsd > 0 && totalModelDeltaUsd <= rawDeltaCost * 1.15 + 0.01;
    const isPureSingleModelStep = Boolean(
      hasValidPrevModelBaseline &&
        modelDeltaMatchesTotal &&
        dominantModelKey &&
        dominantModelDeltaUsd / totalModelDeltaUsd >= QR_MODEL_SINGLE_DOMINANCE_RATIO &&
        dominantModelDeltaUsd >= 0.04
    );
    const deltaUnpriced = Math.max(0, safeUnpriced - st.lastUnpricedCalls);
    const pendingValid =
      st.pendingCostUsd > 0 && nowMs - st.pendingCostAtMs <= QR_PENDING_COST_TTL_MS;
    const effectiveDeltaCost = rawDeltaCost + (pendingValid ? st.pendingCostUsd : 0);
    const effectiveDeltaModelCosts = { ...rawDeltaModelCosts };
    if (pendingValid && st.pendingModelCostsUsd && typeof st.pendingModelCostsUsd === 'object') {
      for (const [mKey, pCost] of Object.entries(st.pendingModelCostsUsd)) {
        if (Number.isFinite(pCost) && pCost > 0) {
          effectiveDeltaModelCosts[mKey] = (effectiveDeltaModelCosts[mKey] || 0) + pCost;
        }
      }
    }
    const rate = qrResolveEffectiveRate(st, safeUsed, safeCost);
    let expectedDeltaPct = qrEstimateModelWeightedPct(
      st,
      effectiveDeltaModelCosts,
      effectiveDeltaCost,
      rate
    );
    let excessPct = deltaOfficial - expectedDeltaPct;
    const isIdleRefundReady =
      poolLastActivityMs > 0 && nowMs - poolLastActivityMs >= QR_IDLE_CONFIRM_REFUND_MS;
    const hasRecentLocalActivity =
      poolLastActivityMs > 0 && nowMs - poolLastActivityMs <= QR_LOCAL_ACTIVITY_GRACE_MS;
    const hasLocalPoolActivity = Boolean(
      effectiveDeltaCost > 0 || hasRunningLocalSession || hasRecentLocalActivity
    );
    const peerExternalTs = Number(peerLastExternalUsageAtMs) || 0;
    const latestExternalTs = Math.max(Number(st.lastExternalUsageAtMs) || 0, peerExternalTs);
    const externalActiveRecently =
      allowExternal &&
      latestExternalTs > 0 &&
      nowMs >= latestExternalTs &&
      nowMs - latestExternalTs <= QR_EXTERNAL_ACTIVE_WINDOW_MS;
    let eventKind = 'idle';
    let skipSlopeUpdate = false;

    const recordExternalDelta = (pct) => {
      if (!allowExternal) return;
      st.hasExternalUsage = true;
      st.lastExternalUsageAtMs = nowMs;
      st.externalUsedPct = Math.min(
        100,
        (Number(st.externalUsedPct) || 0) + Math.max(0, Number(pct) || 0)
      );
      st.externalEvents = (Number(st.externalEvents) || 0) + 1;
    };

    const clearPendingCost = () => {
      st.pendingCostUsd = 0;
      st.pendingCostAtMs = 0;
      st.pendingCostSinceMs = 0;
      st.pendingModelCostsUsd = {};
    };

    const confirmRefund = (
      refundedPct,
      { keepPendingCost = false, preRefundHighPct = 0 } = {}
    ) => {
      const amt = Math.max(0, Number(refundedPct) || 0);
      const prevHighWater =
        st.lastRefundAtMs > 0 && nowMs - st.lastRefundAtMs <= QR_REPLICA_BOUNCE_MEMORY_MS
          ? Number(st.lastRefundHighWaterPct) || 0
          : 0;
      st.lastRefundHighWaterPct = Math.max(
        prevHighWater,
        Number(preRefundHighPct) || 0,
        Number(st.lastOfficialUsedPct) || 0
      );
      const leaseConsumed = amt > 0 ? qrConsumeLeasesFifo(st.activeLeases, amt) : 0;
      const unbackedDrop = Math.max(0, amt - leaseConsumed);
      if (unbackedDrop > 0 && (Number(st.externalUsedPct) || 0) > 0) {
        st.externalUsedPct = Math.max(0, (Number(st.externalUsedPct) || 0) - unbackedDrop);
        if (st.externalUsedPct < QR_MIN_DISPLAY_RESERVED_PCT) {
          st.externalUsedPct = 0;
        }
      }
      st.lastRefundAtMs = nowMs;
      st.lastRefundPct = amt;
      st.lastBounceAtMs = nowMs;
      st.pendingDrop = null;
      if (!keepPendingCost) {
        clearPendingCost();
      }
      if (qrSumLeases(st.activeLeases) < QR_MIN_DISPLAY_RESERVED_PCT) {
        st.activeLeases = [];
      }
      eventKind = 'refund';
    };

    if (deltaOfficial <= -QR_REFUND_EPSILON_PCT) {
      observeRefund();
    } else if (st.pendingDrop) {
      observePendingDrop();
    } else if (deltaOfficial > 1e-3) {
      observeOfficialRise();
    } else if (rawDeltaCost > 0) {
      observeLaggedCost();
    } else if (
      st.activeLeases.length > 0 &&
      st.pendingCostUsd > 0 &&
      st.pendingCostSinceMs > 0 &&
      nowMs - st.pendingCostSinceMs >= QR_CONSUME_LAG_GRACE_MS
    ) {
      observeBufferedLeaseCost();
    }

    return finalizeBucketObservation();

    function observeCycleReset(resetInfo) {
      const prevUsed = st.lastOfficialUsedPct ?? 0;
      const isIdleZeroDrift =
        !resetInfo.rolloverDrop &&
        !resetInfo.weeklySuddenResetDrop &&
        prevUsed < 0.05 &&
        safeUsed < 0.05 &&
        st.activeLeases.length === 0 &&
        st.pendingDrop === null;
      st.resetTimeMs = safeResetMs;
      st.lastQuotaTs = safeFetchTs;
      st.lastOfficialUsedPct = safeUsed;
      st.lastCycleCostUsd = safeCost;
      st.lastCycleCalls = safeCalls;
      st.lastPricedTokens = safePricedTokens;
      st.lastModelCostsUsd = safeModelCosts;
      st.lastUnpricedCalls = safeUnpriced;
      if (isIdleZeroDrift) {
        qrRefreshBucketDensities(st, safeCost, safePricedTokens, safeModelCosts, safeModelTokens);
        if (clearedDisabledExternal) {
          persistIfNeeded('normal', nowMs);
        }
        return qrFormatOutput(st, safeUsed);
      }
      if (st.usdPerMTok !== null && Number.isFinite(st.usdPerMTok)) {
        st.priorUsdPerMTok = st.usdPerMTok;
      }
      if (st.modelUsdPerMTok && Object.keys(st.modelUsdPerMTok).length > 0) {
        st.priorModelUsdPerMTok = {
          ...(st.priorModelUsdPerMTok || {}),
          ...st.modelUsdPerMTok,
        };
      }
      st.slopeSamples = [];
      st.pendingCostUsd = 0;
      st.pendingCostAtMs = 0;
      st.pendingCostSinceMs = 0;
      st.pendingModelCostsUsd = {};
      st.activeLeases = [];
      st.pendingDrop = null;
      st.lastRefundHighWaterPct = 0;
      st.safetyReviewUsedPct = 0;
      st.safetyReviewEvents = 0;
      st.lastSafetyReviewAtMs = 0;
      st.lastAttributedSafetyEventMs = 0;
      st.lastRealResetAtMs = nowMs;
      if (logWin === 'weekly' && qrHasCalibratedHistory(st)) {
        st.pendingRecalibration = qrCreatePendingRecalibration(nowMs);
      }
      const isResetBaselineExternal =
        allowExternal &&
        !localScanIncomplete &&
        !hasRunningLocalSession &&
        safeCalls === 0 &&
        safeUsed >= QR_EXTERNAL_BASELINE_USED_PCT &&
        safeCost < QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD;
      const resetExtPct = isResetBaselineExternal
        ? qrComputeBaselineExternalPct(st, safeUsed, safeCost, safeModelCosts, safeUnpriced)
        : 0;
      st.hasExternalUsage = resetExtPct >= QR_MIN_DISPLAY_RESERVED_PCT;
      st.externalUsedPct = st.hasExternalUsage ? resetExtPct : 0;
      st.externalEvents = 0;
      st.lastExternalUsageAtMs = 0;
      st.idleUnexplainedAccumPct = 0;
      qrReconcileExternalUsageBound(st, safeUsed, safeCost, safeModelCosts, nowMs, {
        localScanIncomplete,
        hasRunningLocalSession,
        suppressIdleExternal,
        peerHasExternalUsage,
        observedCycleSafetyPct,
        observedSafetyLatestMs,
        hasObservedSafetyAuthority,
        safeCalls,
        detectExternalUsage: allowExternal,
      });
      qrRefreshBucketDensities(st, safeCost, safePricedTokens, safeModelCosts, safeModelTokens);
      qrUpdateSlopeSamples(
        st,
        qrComputeNetLocalUsedPct(st, safeUsed),
        safeCost,
        safeCalls,
        safeUnpriced
      );
      const out = qrFormatOutput(st, safeUsed);
      recordLog('reset', { deltaOfficial: safeUsed - prevUsed, ...out });
      return out;
    }

    function observeInitialBaseline() {
      st.resetTimeMs = safeResetMs;
      st.lastQuotaTs = safeFetchTs;
      st.lastOfficialUsedPct = safeUsed;
      st.lastCycleCostUsd = safeCost;
      st.lastCycleCalls = safeCalls;
      st.lastPricedTokens = safePricedTokens;
      st.lastModelCostsUsd = safeModelCosts;
      st.lastUnpricedCalls = safeUnpriced;
      st.idleUnexplainedAccumPct = 0;
      if (
        allowExternal &&
        !localScanIncomplete &&
        !hasRunningLocalSession &&
        safeCalls === 0 &&
        safeUsed >= QR_EXTERNAL_BASELINE_USED_PCT &&
        safeCost < QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD
      ) {
        const baselineExtPct = qrComputeBaselineExternalPct(
          st,
          safeUsed,
          safeCost,
          safeModelCosts,
          safeUnpriced
        );
        st.hasExternalUsage = baselineExtPct >= QR_MIN_DISPLAY_RESERVED_PCT;
        st.externalUsedPct = st.hasExternalUsage ? baselineExtPct : 0;
        qrReconcileExternalUsageBound(st, safeUsed, safeCost, safeModelCosts, nowMs, {
          observedCycleSafetyPct,
          observedSafetyLatestMs,
          hasObservedSafetyAuthority,
          safeCalls,
          detectExternalUsage: allowExternal,
        });
      } else if (
        !st.hasExternalUsage &&
        safeUnpriced === 0 &&
        safeCost >= 0.5 &&
        safeUsed >= 0.3
      ) {
        st.ratePctPerUsd = qrClampRate(safeUsed / safeCost);
        st.rateSamples = 1;
      }
      qrRefreshBucketDensities(st, safeCost, safePricedTokens, safeModelCosts, safeModelTokens);
      qrUpdateSlopeSamples(
        st,
        qrComputeNetLocalUsedPct(st, safeUsed),
        safeCost,
        safeCalls,
        safeUnpriced
      );
      const out = qrFormatOutput(st, safeUsed);
      recordLog('baseline', out);
      return out;
    }

    function observeCachedQuotaSample() {
      if (
        Object.keys(st.lastModelCostsUsd || {}).length === 0 &&
        Object.keys(safeModelCosts).length > 0
      ) {
        st.lastModelCostsUsd = safeModelCosts;
      }
      if (st.lastCycleCalls === 0 || Math.abs(safeCost - st.lastCycleCostUsd) <= 1e-4) {
        st.lastCycleCalls = safeCalls;
      }
      st.lastPricedTokens = safePricedTokens;
      const prevDensity = st.usdPerMTok;
      qrRefreshBucketDensities(st, safeCost, safePricedTokens, safeModelCosts, safeModelTokens);
      const cachePrune = qrPruneExpiredLeases(st, nowMs);
      const cacheTentativeExtPct =
        allowExternal && cachePrune.expiredTentativePct > 0
          ? qrReconcileExpiredTentativeLeases(st, {
              expiredTentativePct: cachePrune.expiredTentativePct,
              latestTentativeCreatedAtMs: cachePrune.latestTentativeCreatedAtMs,
              safeUsed,
              safeCost: st.lastCycleCostUsd,
              safeModelCosts: st.lastModelCostsUsd,
              safeUnpriced: st.lastUnpricedCalls,
              localScanIncomplete,
              nowMs,
            })
          : 0;
      const extReconciled = qrReconcileExternalUsageBound(
        st,
        safeUsed,
        st.lastCycleCostUsd,
        st.lastModelCostsUsd,
        nowMs,
        {
          localScanIncomplete,
          hasRunningLocalSession,
          suppressIdleExternal,
          peerHasExternalUsage,
          observedCycleSafetyPct,
          observedSafetyLatestMs,
          hasObservedSafetyAuthority,
          safeCalls: st.lastCycleCalls,
          detectExternalUsage: allowExternal,
        }
      );
      const out = qrFormatOutput(st, safeUsed);
      if (cachePrune.prunedCount > 0) {
        qrResetSlopeAnchor(
          st,
          qrComputeNetLocalUsedPct(st, safeUsed),
          st.lastCycleCostUsd,
          st.lastCycleCalls,
          st.lastUnpricedCalls
        );
        recordLog(cacheTentativeExtPct > 0 ? 'external_usage' : 'expire', out);
      } else if (extReconciled) {
        qrResetSlopeAnchor(
          st,
          qrComputeNetLocalUsedPct(st, safeUsed),
          st.lastCycleCostUsd,
          st.lastCycleCalls,
          st.lastUnpricedCalls
        );
        persistIfNeeded('external_usage', nowMs);
      } else if (clearedDisabledExternal) {
        qrResetSlopeAnchor(
          st,
          qrComputeNetLocalUsedPct(st, safeUsed),
          st.lastCycleCostUsd,
          st.lastCycleCalls,
          st.lastUnpricedCalls
        );
        persistIfNeeded('normal', nowMs);
      } else if (prevDensity === null && st.usdPerMTok !== null) {
        persistIfNeeded('normal', nowMs);
      }
      return out;
    }

    function observeRefund() {
      // 4A. 同周期余额回升：区分「静默到期真退还」及「活跃期双副本回落待确认」
      st.idleUnexplainedAccumPct = 0;
      if (st.activeLeases.length > 0) {
        qrConfirmAllLeases(st.activeLeases);
      }
      const prevHigh = st.pendingDrop
        ? Math.max(st.pendingDrop.preDropUsedPct, st.lastOfficialUsedPct)
        : st.lastOfficialUsedPct;
      const totalDrop = Math.max(0, prevHigh - safeUsed);
      st.lastBounceAtMs = nowMs;
      clearPendingCost();

      if (isIdleRefundReady) {
        confirmRefund(totalDrop, { preRefundHighPct: prevHigh });
      } else if (st.pendingDrop) {
        st.pendingDrop.preDropUsedPct = prevHigh;
        st.pendingDrop.lowestUsedPct = Math.min(st.pendingDrop.lowestUsedPct, safeUsed);
        st.pendingDrop.dropPct = Math.max(0, prevHigh - st.pendingDrop.lowestUsedPct);
        st.pendingDrop.lowSamples += 1;
        if (
          st.pendingDrop.lowSamples >= QR_REFUND_CONFIRM_MIN_SAMPLES &&
          nowMs - st.pendingDrop.droppedAtMs >= QR_REFUND_CONFIRM_WINDOW_MS
        ) {
          confirmRefund(st.pendingDrop.dropPct, { preRefundHighPct: prevHigh });
        } else {
          eventKind = 'drop_pending';
        }
      } else {
        st.pendingDrop = {
          preDropUsedPct: st.lastOfficialUsedPct,
          preDropCostUsd: st.lastCycleCostUsd,
          dropPct: -deltaOfficial,
          droppedAtMs: nowMs,
          lowSamples: 1,
          lowestUsedPct: safeUsed,
        };
        eventKind = 'drop_pending';
      }
    }

    function observePendingDrop() {
      // 4B-Pending. 当前处于回落观察窗内：判断是「弹回高副本」「正常消耗自然越过前高」还是「持续低位确认退还」
      const pd = st.pendingDrop;
      const costSinceDrop = Math.max(0, safeCost - pd.preDropCostUsd);
      const expectedSinceDrop = rate !== null ? costSinceDrop * rate : 0;
      const expectedOnTick = rate !== null ? rawDeltaCost * rate : 0;
      const jumpAboveTickSpend = deltaOfficial - expectedOnTick;
      const reboundFloor = pd.preDropUsedPct - Math.min(0.15, pd.dropPct * 0.35);
      const isReplicaRebound =
        deltaOfficial > 1e-3 &&
        jumpAboveTickSpend >= Math.max(QR_REFUND_EPSILON_PCT, pd.dropPct * 0.45) &&
        safeUsed >= reboundFloor;

      if (isReplicaRebound) {
        st.idleUnexplainedAccumPct = 0;
        if (st.activeLeases.length > 0) {
          qrConfirmAllLeases(st.activeLeases);
        }
        const excessAboveHighWater = safeUsed - (pd.preDropUsedPct + expectedSinceDrop);
        st.pendingDrop = null;
        st.lastBounceAtMs = nowMs;
        clearPendingCost();
        if (rate !== null && excessAboveHighWater >= QR_MIN_JUMP_EXCESS_PCT) {
          const reboundCycleInfo = qrComputeCycleUnexplained(
            st,
            safeUsed,
            safeCost,
            safeModelCosts,
            safeUnpriced
          );
          const reboundExplainedByLocal = Boolean(
            reboundCycleInfo.isCalibrated &&
              safeCost > 0 &&
              reboundCycleInfo.unexplainedPct <= reboundCycleInfo.localCoverTolerance
          );
          if (!hasLocalPoolActivity || (allowExternal && forceExternalJump)) {
            if (allowExternal && !localScanIncomplete && !reboundExplainedByLocal) {
              recordExternalDelta(excessAboveHighWater);
              eventKind = 'external_usage';
            } else {
              eventKind = 'replica_flip';
            }
          } else {
            const isTentative = externalActiveRecently || (st.hasExternalUsage && rate === null);
            st.activeLeases.push({
              amountPct: excessAboveHighWater,
              remainingPct: excessAboveHighWater,
              createdAtMs: nowMs,
              lastTouchedMs: nowMs,
              sessionCount: Math.max(1, safeSess10m || 1),
              confirmed: false,
              tentative: isTentative,
              unabsorbedNormalSteps: 0,
              unabsorbedExpectedPct: 0,
            });
            if (st.activeLeases.length > QR_MAX_ACTIVE_LEASES) {
              st.activeLeases.splice(0, st.activeLeases.length - QR_MAX_ACTIVE_LEASES);
            }
            eventKind = isTentative ? 'lease_tentative' : 'lease';
          }
        } else {
          eventKind = 'replica_flip';
        }
      } else if (deltaOfficial > 1e-3 && safeUsed >= pd.preDropUsedPct - 1e-3) {
        // 正常消耗已自然推高至回落前水位以上，立即解除残留观察窗，防止后续真实租约跳变被吞
        st.pendingDrop = null;
        clearPendingCost();
        eventKind = 'normal';
      } else {
        pd.lowSamples += 1;
        const sustainedLow =
          isIdleRefundReady ||
          (pd.lowSamples >= QR_REFUND_CONFIRM_MIN_SAMPLES &&
            nowMs - pd.droppedAtMs >= QR_REFUND_CONFIRM_WINDOW_MS);
        if (sustainedLow) {
          if (rawDeltaCost > 0 && deltaOfficial <= 1e-3) {
            st.pendingCostUsd = effectiveDeltaCost;
            st.pendingCostAtMs = nowMs;
            st.pendingCostSinceMs =
              pendingValid && st.pendingCostSinceMs > 0 ? st.pendingCostSinceMs : nowMs;
          }
          const effectiveDrop = Math.max(0, pd.preDropUsedPct + expectedSinceDrop - safeUsed);
          confirmRefund(effectiveDrop > 0 ? Math.min(pd.dropPct, effectiveDrop) : pd.dropPct, {
            keepPendingCost: deltaOfficial <= 1e-3 && st.pendingCostUsd > 0,
            preRefundHighPct: pd.preDropUsedPct,
          });
        } else if (deltaOfficial > 1e-3) {
          clearPendingCost();
          eventKind = 'drop_pending';
        } else if (rawDeltaCost > 0) {
          st.pendingCostUsd = effectiveDeltaCost;
          st.pendingCostAtMs = nowMs;
          st.pendingCostSinceMs =
            pendingValid && st.pendingCostSinceMs > 0 ? st.pendingCostSinceMs : nowMs;
          eventKind = 'lag_pending';
        }
      }
    }

    function observeOfficialRise() {
      // 4B. 官方已用比例上升：先筛除退还后多副本回弹、本机周期可解释补账及外部/家庭组消耗，再区分租约跳变、租约内消费及常规消耗
      const cycleInfo = qrComputeCycleUnexplained(
        st,
        safeUsed,
        safeCost,
        safeModelCosts,
        safeUnpriced
      );
      const isExplainedByLocalCycle = Boolean(
        cycleInfo.isCalibrated && safeCost > 0 && cycleInfo.unexplainedPct <= cycleInfo.localCoverTolerance
      );
      const isPostRefundReplicaBounce =
        !(allowExternal && forceExternalJump) &&
        !hasLocalPoolActivity &&
        st.lastRefundAtMs > 0 &&
        nowMs >= st.lastRefundAtMs &&
        nowMs - st.lastRefundAtMs <= QR_REPLICA_BOUNCE_MEMORY_MS &&
        (Number(st.lastRefundHighWaterPct) || 0) > 0 &&
        safeUsed <= (Number(st.lastRefundHighWaterPct) || 0) + QR_REFUND_EPSILON_PCT;
      if (hasLocalPoolActivity || isPostRefundReplicaBounce || isExplainedByLocalCycle) {
        st.idleUnexplainedAccumPct = 0;
      }
      const idleMinPct = qrResolveIdleExternalThreshold(logWin);
      let isIdleExternalUsage = false;
      let idleExternalAmt = deltaOfficial;
      let isBufferedIdleNoise = false;
      if (
        allowExternal &&
        !localScanIncomplete &&
        !suppressIdleExternal &&
        !isPostRefundReplicaBounce &&
        !hasLocalPoolActivity &&
        !isExplainedByLocalCycle
      ) {
        if (
          deltaOfficial >= idleMinPct ||
          (externalActiveRecently && deltaOfficial >= QR_MIN_DISPLAY_RESERVED_PCT)
        ) {
          isIdleExternalUsage = true;
          idleExternalAmt = deltaOfficial + (Number(st.idleUnexplainedAccumPct) || 0);
          st.idleUnexplainedAccumPct = 0;
        } else if (deltaOfficial >= QR_MIN_DISPLAY_RESERVED_PCT) {
          st.idleUnexplainedAccumPct = (Number(st.idleUnexplainedAccumPct) || 0) + deltaOfficial;
          if (st.idleUnexplainedAccumPct >= idleMinPct) {
            isIdleExternalUsage = true;
            idleExternalAmt = st.idleUnexplainedAccumPct;
            st.idleUnexplainedAccumPct = 0;
          } else {
            isBufferedIdleNoise = true;
          }
        }
      }
      const allowForceExternal = Boolean(
        allowExternal && forceExternalJump && !localScanIncomplete && !isExplainedByLocalCycle
      );
      let safetyReviewMatchedFully = false;
      // 后续外部用量与冷启动预留须扣除本次安全审查已认领涨幅，避免重复记账
      let safetyAttributedThisTickPct = 0;
      const unmatchedSafetyCount = Number(unmatchedHeavySafety?.count) || 0;
      const canAttributeLocalSafety = Boolean(
        hasLocalPoolActivity || safeCalls > 0 || safeCost >= QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD
      );
      if (
        !isPostRefundReplicaBounce &&
        !localScanIncomplete &&
        !isExplainedByLocalCycle &&
        canAttributeLocalSafety &&
        unmatchedSafetyCount > 0
      ) {
        const rawSafetyExcess =
          rate !== null
            ? Math.max(0, excessPct)
            : effectiveDeltaCost <= QR_COLD_START_MAX_COST_USD
              ? deltaOfficial
              : 0;
        if (rawSafetyExcess >= QR_MIN_DISPLAY_RESERVED_PCT) {
          const safetyBillingRate = qrResolveSafetyBillingRate(st, rate);
          const maxSafetyTickPct =
            safetyBillingRate > 0
              ? unmatchedSafetyCount * QR_SAFETY_MAX_USD_PER_HEAVY_EVENT * safetyBillingRate
              : logWin === 'weekly'
                ? unmatchedSafetyCount * 0.6
                : unmatchedSafetyCount * 2.2;
          const attributedSafetyPct = Math.min(rawSafetyExcess, maxSafetyTickPct);
          if (attributedSafetyPct >= QR_MIN_DISPLAY_RESERVED_PCT) {
            const latestSafetyTs = Math.max(
              Number(unmatchedHeavySafety?.latestTsMs) || 0,
              nowMs
            );
            st.safetyReviewUsedPct = qrClamp(
              (Number(st.safetyReviewUsedPct) || 0) + attributedSafetyPct,
              0,
              safeUsed
            );
            st.safetyReviewEvents = (Number(st.safetyReviewEvents) || 0) + unmatchedSafetyCount;
            st.lastSafetyReviewAtMs = Math.max(
              Number(st.lastSafetyReviewAtMs) || 0,
              latestSafetyTs
            );
            st.lastAttributedSafetyEventMs = Math.max(
              Number(st.lastAttributedSafetyEventMs) || 0,
              Number(unmatchedHeavySafety?.latestTsMs) || nowMs
            );
            st.idleUnexplainedAccumPct = 0;
            skipSlopeUpdate = true;
            excessPct -= attributedSafetyPct;
            safetyAttributedThisTickPct = attributedSafetyPct;
            const remExcess = rawSafetyExcess - attributedSafetyPct;
            safetyReviewMatchedFully =
              rate !== null
                ? remExcess < QR_MIN_JUMP_EXCESS_PCT
                : remExcess < QR_COLD_START_JUMP_PCT;
          }
        }
      }
      const recal = st.pendingRecalibration || null;
      const recalRate =
        recal && Number.isFinite(recal.ratePctPerUsd) && recal.ratePctPerUsd > 0
          ? recal.ratePctPerUsd
          : null;
      const recalExcessPct =
        recalRate !== null
          ? deltaOfficial -
            qrEstimateModelWeightedPct(recal, effectiveDeltaModelCosts, effectiveDeltaCost, recalRate)
          : null;
      const outsideBounceCooldown =
        st.lastBounceAtMs === 0 || nowMs - st.lastBounceAtMs >= QR_RATE_BOUNCE_COOLDOWN_MS;
      const isPlausibleRecalRateStep = Boolean(
        recal &&
          st.activeLeases.length === 0 &&
          !pendingValid &&
          outsideBounceCooldown &&
          rawDeltaCost >= 0.04 &&
          deltaUnpriced === 0 &&
          deltaOfficial > 0.005 &&
          deltaOfficial < 2.5 &&
          rate !== null &&
          deltaOfficial / rawDeltaCost <= rate * QR_RECAL_MAX_RATE_SHIFT_RATIO &&
          (recalExcessPct === null || recalExcessPct < QR_MIN_JUMP_EXCESS_PCT)
      );
      const detectedWithRate =
        rate !== null && excessPct >= QR_MIN_JUMP_EXCESS_PCT && !isPlausibleRecalRateStep;
      const coldStartDeltaPct = Math.max(0, deltaOfficial - safetyAttributedThisTickPct);
      const detectedColdStart =
        rate === null &&
        coldStartDeltaPct >= QR_COLD_START_JUMP_PCT &&
        effectiveDeltaCost <= QR_COLD_START_MAX_COST_USD;
      const shortfall = expectedDeltaPct - deltaOfficial;
      const isSignificantShortfall =
        st.activeLeases.length > 0 &&
        expectedDeltaPct > 0 &&
        shortfall >= Math.max(QR_CONSUME_MIN_SHORTFALL_PCT, expectedDeltaPct * QR_CONSUME_SHORTFALL_RATIO);

      if (isPostRefundReplicaBounce) {
        st.lastBounceAtMs = nowMs;
        eventKind = 'replica_flip';
      } else if (safetyReviewMatchedFully) {
        eventKind = 'safety_review';
      } else if (allowForceExternal || isIdleExternalUsage) {
        const extAmt =
          allowForceExternal && excessPct > 0
            ? excessPct
            : Math.max(0, idleExternalAmt - safetyAttributedThisTickPct);
        recordExternalDelta(extAmt);
        eventKind = 'external_usage';
      } else if (
        !hasLocalPoolActivity &&
        (!allowExternal ||
          isBufferedIdleNoise ||
          isExplainedByLocalCycle ||
          localScanIncomplete ||
          suppressIdleExternal)
      ) {
        eventKind = 'idle';
      } else if (detectedWithRate || detectedColdStart) {
        const leaseRemaining = detectedWithRate ? excessPct : coldStartDeltaPct;
        const isTentative = externalActiveRecently || (st.hasExternalUsage && rate === null);
        st.activeLeases.push({
          amountPct: leaseRemaining,
          remainingPct: leaseRemaining,
          createdAtMs: nowMs,
          lastTouchedMs: nowMs,
          sessionCount: Math.max(1, safeSess10m || 1),
          confirmed: false,
          tentative: isTentative,
          unabsorbedNormalSteps: 0,
          unabsorbedExpectedPct: 0,
        });
        if (st.activeLeases.length > QR_MAX_ACTIVE_LEASES) {
          st.activeLeases.splice(0, st.activeLeases.length - QR_MAX_ACTIVE_LEASES);
        }
        eventKind = isTentative ? 'lease_tentative' : 'lease';
      } else if (isSignificantShortfall) {
        // 租约期内出现明显低于预期的官方增量：佐证租约存在并把显著缺口计入当前租约内消费
        qrConfirmAllLeases(st.activeLeases);
        qrConsumeLeasesFifo(st.activeLeases, shortfall);
        for (let i = 0; i < st.activeLeases.length; i += 1) {
          st.activeLeases[i].lastTouchedMs = nowMs;
        }
        eventKind = 'consume';
      } else {
        // 检查未经佐证的疑似租约：若本机单会话持续按 1:1 实扣且无吸收/无回落，快速核销租约；仅在已校准且存在真实未解释盈余、且非已证实堆叠租约时计为外部消耗
        let rejectedLease = false;
        if (
          st.activeLeases.length > 0 &&
          effectiveDeltaCost >= 0.02 &&
          expectedDeltaPct >= 0.02 &&
          deltaOfficial >= expectedDeltaPct * QR_UNCONFIRMED_RATIO_FLOOR
        ) {
          for (let i = st.activeLeases.length - 1; i >= 0; i -= 1) {
            const lease = st.activeLeases[i];
            if (lease.confirmed) continue;
            if (!lease.tentative && safeSess10m > 1) continue;
            lease.unabsorbedNormalSteps = (lease.unabsorbedNormalSteps || 0) + 1;
            lease.unabsorbedExpectedPct = (lease.unabsorbedExpectedPct || 0) + expectedDeltaPct;
            const hitEvict = lease.tentative
              ? lease.unabsorbedNormalSteps >= QR_TENTATIVE_NORMAL_STEPS_EVICT &&
                lease.unabsorbedExpectedPct >= QR_TENTATIVE_NORMAL_PCT_EVICT
              : lease.unabsorbedNormalSteps >= QR_UNCONFIRMED_NORMAL_STEPS_EVICT &&
                lease.unabsorbedExpectedPct >= QR_UNCONFIRMED_NORMAL_PCT_EVICT;
            if (hitEvict) {
              const droppedPct = Math.max(0, Number(lease.remainingPct) || 0);
              const hadOtherConfirmedLease = st.activeLeases.some((l, idx) => idx !== i && l.confirmed);
              st.activeLeases.splice(i, 1);
              const effectiveLocalExp =
                st.ratePctPerUsd !== null && safeUnpriced === 0
                  ? qrEstimateModelWeightedPct(st, safeModelCosts, safeCost, st.ratePctPerUsd)
                  : null;
              const remainingLeaseSum = qrSumLeases(st.activeLeases, { includeTentative: true });
              const safetyReviewPct = Math.max(0, Number(st.safetyReviewUsedPct) || 0);
              const effectiveUnexplained =
                effectiveLocalExp !== null
                  ? Math.max(0, safeUsed - remainingLeaseSum - safetyReviewPct - effectiveLocalExp)
                  : null;
              const leaseRejectTol = Math.max(
                QR_EXTERNAL_SOLO_DRIFT_FLOOR_PCT,
                Math.max(0, Number(effectiveLocalExp) || 0) * QR_LEASE_REJECT_SURPLUS_RATIO
              );
              const hasRealUnexplainedSurplus =
                allowExternal &&
                !localScanIncomplete &&
                safeUnpriced === 0 &&
                st.ratePctPerUsd !== null &&
                (lease.tentative || !hadOtherConfirmedLease) &&
                effectiveUnexplained !== null &&
                effectiveUnexplained >= leaseRejectTol;
              if (hasRealUnexplainedSurplus) {
                const curExtPct = Math.max(0, Number(st.externalUsedPct) || 0);
                const addableExt = Math.min(
                  droppedPct,
                  Math.max(0, effectiveUnexplained - curExtPct)
                );
                if (addableExt >= QR_MIN_DISPLAY_RESERVED_PCT) {
                  recordExternalDelta(addableExt);
                }
              }
              rejectedLease = true;
            }
          }
        }

        const suspiciousExternalInflation = Boolean(
          externalActiveRecently &&
            rate !== null &&
            expectedDeltaPct > 0 &&
            excessPct >= (logWin === 'weekly' ? 0.02 : 0.05) &&
            deltaOfficial > expectedDeltaPct * 1.45
        );
        if (suspiciousExternalInflation) {
          skipSlopeUpdate = true;
        }
        const isCleanSampleMagnitude =
          isPlausibleRecalRateStep ||
          deltaOfficial < QR_MIN_JUMP_EXCESS_PCT ||
          (rate !== null &&
            Array.isArray(st.rateWindow) &&
            st.rateWindow.length >= 1 &&
            excessPct < QR_MIN_JUMP_EXCESS_PCT &&
            deltaOfficial < 2.5);
        const hasNonAbsorbingConfirmedLeases =
          st.activeLeases.length > 0 &&
          st.activeLeases.every((l) => l.confirmed && !l.tentative) &&
          rate !== null &&
          expectedDeltaPct >= 0.08 &&
          deltaOfficial >= expectedDeltaPct * 0.9 &&
          deltaOfficial <= expectedDeltaPct * 1.12 &&
          Math.abs(excessPct) < 0.05;
        if (
          !rejectedLease &&
          !suspiciousExternalInflation &&
          (st.activeLeases.length === 0 || hasNonAbsorbingConfirmedLeases) &&
          outsideBounceCooldown &&
          !pendingValid &&
          rawDeltaCost >= 0.04 &&
          deltaUnpriced === 0 &&
          deltaOfficial > 0.005 &&
          isCleanSampleMagnitude
        ) {
          // 纯净未租约（或已证实租约未发生吸收）且无近期副本抖动的单步消耗：影子重校准期间写入 pendingRecalibration，否则直接更新主窗口
          const sampleTarget = recal || st;
          qrRecordRateSample(sampleTarget, deltaOfficial / rawDeltaCost, {
            blockUpwardDriftReset: externalActiveRecently,
          });
          if (isPureSingleModelStep) {
            const mr = qrGetOrCreateModelRate(sampleTarget, dominantModelKey, nowMs);
            qrRecordRateSample(mr, deltaOfficial / dominantModelDeltaUsd, {
              blockUpwardDriftReset: externalActiveRecently,
            });
            mr.lastSeenMs = nowMs;
          }
        }
        eventKind = rejectedLease ? 'lease_rejected' : 'normal';
      }
      clearPendingCost();
    }

    function observeLaggedCost() {
      // 4C. 官方已用比例持平但本地产生真实消耗：先核销近期因本地扫描延迟误记的外部消耗，再缓冲短期记账延迟或扣减租约
      st.idleUnexplainedAccumPct = 0;
      const hasBufferedLeaseCost = st.pendingCostUsd > 0 && st.pendingCostSinceMs > 0;
      if (st.activeLeases.length > 0) {
        const accCost = rawDeltaCost + (hasBufferedLeaseCost ? st.pendingCostUsd : 0);
        const accModelCosts = { ...rawDeltaModelCosts };
        if (hasBufferedLeaseCost && st.pendingModelCostsUsd && typeof st.pendingModelCostsUsd === 'object') {
          for (const [mKey, pCost] of Object.entries(st.pendingModelCostsUsd)) {
            if (Number.isFinite(pCost) && pCost > 0) {
              accModelCosts[mKey] = (accModelCosts[mKey] || 0) + pCost;
            }
          }
        }
        const sinceMs = hasBufferedLeaseCost ? st.pendingCostSinceMs : nowMs;
        if (nowMs - sinceMs >= QR_CONSUME_LAG_GRACE_MS) {
          qrConfirmAllLeases(st.activeLeases);
          const consumedPct = qrEstimateModelWeightedPct(st, accModelCosts, accCost, rate);
          expectedDeltaPct = consumedPct;
          excessPct = deltaOfficial - expectedDeltaPct;
          if (consumedPct > 0) {
            qrConsumeLeasesFifo(st.activeLeases, consumedPct);
          }
          for (let i = 0; i < st.activeLeases.length; i += 1) {
            st.activeLeases[i].lastTouchedMs = nowMs;
          }
          clearPendingCost();
          eventKind = 'consume';
        } else {
          st.pendingCostUsd = accCost;
          st.pendingCostAtMs = nowMs;
          st.pendingCostSinceMs = sinceMs;
          st.pendingModelCostsUsd = accModelCosts;
          eventKind = 'lag_pending';
        }
      } else {
        const withinScanLagWindow =
          (Number(st.externalUsedPct) || 0) > 0 &&
          st.lastExternalUsageAtMs > 0 &&
          nowMs >= st.lastExternalUsageAtMs &&
          nowMs - st.lastExternalUsageAtMs <= QR_EXTERNAL_SCAN_LAG_RECONCILE_MS &&
          rate !== null;
        let remainingLagCost = effectiveDeltaCost;
        if (withinScanLagWindow) {
          const arrivedLocalPct = qrEstimateModelWeightedPct(
            st,
            rawDeltaModelCosts,
            rawDeltaCost,
            rate
          );
          if (arrivedLocalPct > 0) {
            const prevExtPct = Number(st.externalUsedPct) || 0;
            const offsetPct = Math.min(prevExtPct, arrivedLocalPct);
            st.externalUsedPct = Math.max(0, prevExtPct - offsetPct);
            if (st.externalUsedPct < QR_MIN_DISPLAY_RESERVED_PCT) {
              st.externalUsedPct = 0;
              if ((Number(st.externalEvents) || 0) <= 1) {
                st.hasExternalUsage = false;
                st.externalEvents = 0;
                st.lastExternalUsageAtMs = 0;
              }
            }
            const offsetRatio = Math.min(1, offsetPct / arrivedLocalPct);
            remainingLagCost = Math.max(0, effectiveDeltaCost - rawDeltaCost * offsetRatio);
          }
        }
        if (remainingLagCost > 1e-6) {
          // 尚未租约：暂存短时待配对成本，吸收 10~30s 记账延迟或小额步长累积
          st.pendingCostUsd = remainingLagCost;
          st.pendingCostAtMs = nowMs;
          st.pendingCostSinceMs =
            pendingValid && st.pendingCostSinceMs > 0 ? st.pendingCostSinceMs : nowMs;
          st.pendingModelCostsUsd =
            remainingLagCost >= effectiveDeltaCost - 1e-6 ? effectiveDeltaModelCosts : {};
          eventKind = 'lag_pending';
        } else {
          clearPendingCost();
          eventKind = 'normal';
        }
      }
    }

    function observeBufferedLeaseCost() {
      // 4C-2. 无新增花费但已跨过 25s 延迟观察窗且官方仍原地踏步：确认此前缓冲成本已在租约内消化
      qrConfirmAllLeases(st.activeLeases);
      const consumedPct = qrEstimateModelWeightedPct(
        st,
        st.pendingModelCostsUsd,
        st.pendingCostUsd,
        rate
      );
      expectedDeltaPct = consumedPct;
      excessPct = deltaOfficial - expectedDeltaPct;
      if (consumedPct > 0) {
        qrConsumeLeasesFifo(st.activeLeases, consumedPct);
      }
      for (let i = 0; i < st.activeLeases.length; i += 1) {
        st.activeLeases[i].lastTouchedMs = nowMs;
      }
      clearPendingCost();
      eventKind = 'consume';
    }

    function finalizeBucketObservation() {
      st.lastQuotaTs = safeFetchTs;
      st.lastOfficialUsedPct = safeUsed;
      st.lastCycleCostUsd = safeCost;
      st.lastCycleCalls = safeCalls;
      st.lastPricedTokens = safePricedTokens;
      st.lastModelCostsUsd = safeModelCosts;
      st.lastUnpricedCalls = safeUnpriced;

      // 5. 租约 TTL 超时兜底（试探租约到期后若存在未退还且超出本机容差的盈余，自动核销入非自用外部消耗）
      const pruneRes = qrPruneExpiredLeases(st, nowMs);
      const prunedExpiredLeases = pruneRes.prunedCount > 0;
      const tentativeAttributedPct =
        allowExternal && pruneRes.expiredTentativePct > 0
          ? qrReconcileExpiredTentativeLeases(st, {
              expiredTentativePct: pruneRes.expiredTentativePct,
              latestTentativeCreatedAtMs: pruneRes.latestTentativeCreatedAtMs,
              safeUsed,
              safeCost,
              safeModelCosts,
              safeUnpriced,
              localScanIncomplete,
              nowMs,
            })
          : 0;
      if (tentativeAttributedPct > 0 && eventKind === 'idle') {
        eventKind = 'external_usage';
      } else if (prunedExpiredLeases && eventKind === 'idle') {
        eventKind = 'expire';
      }

      const prevDensity = st.usdPerMTok;
      qrRefreshBucketDensities(st, safeCost, safePricedTokens, safeModelCosts, safeModelTokens);
      const extReconciled = qrReconcileExternalUsageBound(
        st,
        safeUsed,
        safeCost,
        safeModelCosts,
        nowMs,
        {
          localScanIncomplete,
          hasRunningLocalSession,
          suppressIdleExternal,
          peerHasExternalUsage,
          observedCycleSafetyPct,
          observedSafetyLatestMs,
          hasObservedSafetyAuthority,
          safeCalls,
          detectExternalUsage: allowExternal,
        }
      );
      const netLocalUsed = qrComputeNetLocalUsedPct(st, safeUsed);
      if (prunedExpiredLeases) {
        qrResetSlopeAnchor(st, netLocalUsed, safeCost, safeCalls, safeUnpriced);
      } else if (!skipSlopeUpdate) {
        qrUpdateSlopeSamples(st, netLocalUsed, safeCost, safeCalls, safeUnpriced);
      }

      if (
        !deferRecalCommit &&
        st.pendingRecalibration &&
        qrIsPendingRecalReady(st) &&
        qrCommitPendingRecalibration(st)
      ) {
        eventKind = 'recalibrate';
      }

      const out = qrFormatOutput(st, safeUsed);
      if (eventKind !== 'idle') {
        recordLog(eventKind, {
          deltaOfficial,
          rawDeltaCost,
          expectedDeltaPct,
          excessPct,
          ...out,
        });
      } else if (extReconciled) {
        persistIfNeeded('external_usage', nowMs);
      } else if (clearedDisabledExternal) {
        persistIfNeeded('normal', nowMs);
      } else if (prevDensity === null && st.usdPerMTok !== null) {
        persistIfNeeded('normal', nowMs);
      }
      return out;
    }
  }

  return observeBucket;
}
