/** @fileoverview 配额档位、池费率、安全审查归因与外部消耗估计。 */

import {
  QR_COLD_RATIO_5H_MIN_COST_USD,
  QR_COLD_RATIO_5H_PCT,
  QR_COLD_RATIO_MIN_CALLS,
  QR_COLD_RATIO_SOLO_MIN_CALLS,
  QR_COLD_RATIO_SOLO_PCT,
  QR_COLD_RATIO_WK_MIN_COST_USD,
  QR_COLD_RATIO_WK_PCT,
  QR_CO_MOVE_MAX_USD_RATIO,
  QR_CO_MOVE_MIN_RATE_RATIO,
  QR_CO_MOVE_MIN_USD_RATIO,
  QR_CO_MOVE_SHARED_MIN_5H_EXCESS_PCT,
  QR_CO_MOVE_SHARED_MIN_WK_EXCESS_PCT,
  QR_CO_MOVE_SOLO_MIN_5H_EXCESS_PCT,
  QR_CO_MOVE_SOLO_MIN_EXCESS_RATIO,
  QR_CO_MOVE_SOLO_MIN_WK_EXCESS_PCT,
  QR_EXTERNAL_ACTIVE_WINDOW_MS,
  QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD,
  QR_EXTERNAL_BASELINE_USED_PCT,
  QR_EXTERNAL_HIGH_COVERAGE_MAX_UNCAL_SHARE,
  QR_EXTERNAL_MODEL_UNCERT_MULT,
  QR_EXTERNAL_PEER_RESIDUAL_MIN_PCT,
  QR_EXTERNAL_RECONCILE_DEADBAND_PCT,
  QR_EXTERNAL_RESIDUAL_MIN_SAMPLES,
  QR_EXTERNAL_SOLO_DRIFT_FLOOR_PCT,
  QR_EXTERNAL_SOLO_DRIFT_RATIO,
  QR_MIN_DISPLAY_RESERVED_PCT,
  QR_MODEL_RATE_MIN_UI_SAMPLES,
  QR_PENDING_COST_TTL_MS,
  QR_RECAL_MAX_RATE_SHIFT_RATIO,
  QR_SAFETY_CHARS_PER_TOKEN_EST,
  QR_SAFETY_EVENT_MATCH_WINDOW_MS,
  QR_SAFETY_EVENT_MAX_LOOKBACK_MS,
  QR_SAFETY_FLASH_LITE_EST_USD_PER_CALL,
  QR_SAFETY_MAX_USD_PER_HEAVY_EVENT,
  QR_SAFETY_SONAR_INPUT_USD_PER_MTOK,
  QR_SLOPE_MIN_DELTA_COST_USD,
  QR_SLOPE_UNLOCK_5H_PCT,
  QR_SLOPE_UNLOCK_MIN_CALLS,
  QR_SLOPE_UNLOCK_WK_PCT,
  qrClamp,
  qrClampRate,
  qrClearBucketExternalUsage,
  qrComputeMedian,
  qrComputeTheilSenSlope,
  qrDeriveEqFullTokens,
  qrDetectBucketReset,
  qrEstimateModelWeightedPct,
  qrFormatOutput,
  qrResolveLocalCoverTolerance,
  qrResolveSoloDriftTolerance,
  qrSanitizeModelCosts,
  qrSumLeases,
} from './reservation-math.mjs';
import { summarizeSafetyMonitorForAccountQuota } from '../safety/log-format.mjs';

function qrResolveBucketDisplayRate(st, win) {
  if (!st || typeof st !== 'object') return null;
  const cleanWin = Array.isArray(st.rateWindow) ? st.rateWindow : [];
  const calibratedSamples = cleanWin.length > 0 ? cleanWin.length : st.rateSamples;
  if (calibratedSamples >= QR_MODEL_RATE_MIN_UI_SAMPLES && Number.isFinite(st.ratePctPerUsd)) {
    return {
      rate: st.ratePctPerUsd,
      source: 'calibrated',
      isPreliminary: false,
      samples: Math.max(cleanWin.length, st.rateSamples),
    };
  }

  let tier2Rate = null;
  const slopePts = Array.isArray(st.slopeSamples) ? st.slopeSamples : [];
  if (slopePts.length >= 2) {
    const first = slopePts[0];
    const last = slopePts[slopePts.length - 1];
    const spanPct = last.u - first.u;
    const spanCost = last.c - first.c;
    const spanCalls = last.n - first.n;
    const minSpanPct = win === '5h' ? QR_SLOPE_UNLOCK_5H_PCT : QR_SLOPE_UNLOCK_WK_PCT;
    if (
      spanPct >= minSpanPct &&
      spanCost >= QR_SLOPE_MIN_DELTA_COST_USD &&
      spanCalls >= QR_SLOPE_UNLOCK_MIN_CALLS
    ) {
      tier2Rate = qrComputeTheilSenSlope(slopePts);
    }
  }

  let tier3Rate = null;
  if (!st.hasExternalUsage && (st.lastUnpricedCalls || 0) === 0 && st.lastOfficialUsedPct !== null) {
    const out = qrFormatOutput(st, st.lastOfficialUsedPct);
    const netUsedPct = Math.max(
      0,
      st.lastOfficialUsedPct -
        out.reservedPct -
        (Number(st.externalUsedPct) || 0) -
        (Number(st.safetyReviewUsedPct) || 0)
    );
    const calls = Math.max(0, Number(st.lastCycleCalls) || 0);
    const cost = Math.max(0, Number(st.lastCycleCostUsd) || 0);
    const minCost = win === '5h' ? QR_COLD_RATIO_5H_MIN_COST_USD : QR_COLD_RATIO_WK_MIN_COST_USD;
    const minPct = win === '5h' ? QR_COLD_RATIO_5H_PCT : QR_COLD_RATIO_WK_PCT;
    const unlocked =
      cost >= minCost &&
      ((netUsedPct >= minPct && calls >= QR_COLD_RATIO_MIN_CALLS) ||
        (netUsedPct >= QR_COLD_RATIO_SOLO_PCT && calls >= QR_COLD_RATIO_SOLO_MIN_CALLS));
    if (unlocked) {
      tier3Rate = qrClampRate(netUsedPct / cost);
    }
  }

  const prelimRate = tier2Rate ?? tier3Rate;
  if (prelimRate === null) return null;
  const prelimSource = tier2Rate !== null ? 'anchor_slope' : 'cycle_ratio';
  if (cleanWin.length > 0) {
    const cleanMed = qrComputeMedian(cleanWin);
    if (cleanMed !== null) {
      const w = cleanWin.length / (cleanWin.length + QR_MODEL_RATE_MIN_UI_SAMPLES);
      const blended = qrClampRate(cleanMed * w + prelimRate * (1 - w));
      if (blended !== null) {
        return {
          rate: blended,
          source: prelimSource,
          isPreliminary: true,
          samples: cleanWin.length,
        };
      }
    }
  }
  return {
    rate: prelimRate,
    source: prelimSource,
    isPreliminary: true,
    samples: 0,
  };
}

export function qrNormalizePlanTier(raw) {
  const s = String(raw || '')
    .trim()
    .toLowerCase();
  if (!s) return '';
  if (s === 'ultra-20x' || s === 'ultra-5x' || s === 'ultra' || s === 'pro' || s === 'free') {
    return s;
  }
  if (/ultra/.test(s)) {
    if (/(?:^|[-_\s])5x(?:$|[-_\s])|lite/.test(s)) return 'ultra-5x';
    if (/(?:^|[-_\s])20x(?:$|[-_\s])/.test(s)) return 'ultra-20x';
    return 'ultra';
  }
  if (/\bfree\b|standard/.test(s)) return 'free';
  if (/\bpro\b/.test(s)) return 'pro';
  return s.replace(/\s+/g, '-').slice(0, 32);
}

export function qrArePlanTiersIncompatible(prevTier, nextTier) {
  const prev = qrNormalizePlanTier(prevTier);
  const next = qrNormalizePlanTier(nextTier);
  if (!prev || !next || prev === next) return false;
  // 允许 'ultra' <-> 'ultra-5x'/'ultra-20x' 的精度细化（不误判为跨档切换）
  if (
    (prev === 'ultra' && (next === 'ultra-5x' || next === 'ultra-20x')) ||
    (next === 'ultra' && (prev === 'ultra-5x' || prev === 'ultra-20x'))
  ) {
    return false;
  }
  return true;
}

export function qrMergeCompatiblePlanTier(prevTier, nextTier) {
  const prev = qrNormalizePlanTier(prevTier);
  const next = qrNormalizePlanTier(nextTier);
  if (!next) return prev;
  if (!prev) return next;
  if (prev === 'ultra' && (next === 'ultra-5x' || next === 'ultra-20x')) return next;
  if (next === 'ultra' && (prev === 'ultra-5x' || prev === 'ultra-20x')) return prev;
  return next;
}

export function qrResetBucketForRegimeChange(st, { nextPlanTier = '', resetBaseline = false } = {}) {
  if (!st || typeof st !== 'object') return;
  st.planTier = qrNormalizePlanTier(nextPlanTier);
  if (resetBaseline) {
    st.lastOfficialUsedPct = null;
    st.lastQuotaTs = 0;
  }
  st.slopeSamples = [];
  st.pendingCostUsd = 0;
  st.pendingCostAtMs = 0;
  st.pendingCostSinceMs = 0;
  st.pendingModelCostsUsd = {};
  st.ratePctPerUsd = null;
  st.rateSamples = 0;
  st.rateWindow = [];
  st.rateOutlierSide = 0;
  st.rateOutlierBuf = [];
  st.modelRates = {};
  st.pendingRecalibration = null;
  st.activeLeases = [];
  st.pendingDrop = null;
  st.hasExternalUsage = false;
  st.lastExternalUsageAtMs = 0;
  st.externalUsedPct = 0;
  st.externalEvents = 0;
  st.safetyReviewUsedPct = 0;
  st.safetyReviewEvents = 0;
  st.lastSafetyReviewAtMs = 0;
  st.lastAttributedSafetyEventMs = 0;
  st.idleUnexplainedAccumPct = 0;
}

export function qrDetectCrossWindowRateInversion(st5h, stWk) {
  if (!st5h || !stWk) return false;
  if (st5h.pendingRecalibration || stWk.pendingRecalibration) return false;
  // 1. 同模型跨窗物理倒挂：同一模型 5h 每美元消耗占比绝不可能比周限低 >= 2x（否则等价 5h 额度 > 2x 周限）
  const models5 = st5h.modelRates && typeof st5h.modelRates === 'object' ? st5h.modelRates : null;
  const modelsW = stWk.modelRates && typeof stWk.modelRates === 'object' ? stWk.modelRates : null;
  if (models5 && modelsW) {
    for (const [mKey, m5] of Object.entries(models5)) {
      const mw = modelsW[mKey];
      if (!m5 || !mw) continue;
      if (
        (Number(m5.rateSamples) || 0) >= QR_MODEL_RATE_MIN_UI_SAMPLES &&
        (Number(mw.rateSamples) || 0) >= QR_MODEL_RATE_MIN_UI_SAMPLES &&
        Number(m5.ratePctPerUsd) > 0 &&
        Number(mw.ratePctPerUsd) > Number(m5.ratePctPerUsd) * 2.0
      ) {
        return true;
      }
    }
  }
  // 2. 池级跨窗物理倒挂（双桶均已校准且周限每美元消耗占比 > 2x 5h，典型为降档后周限先漂移、5h 死锁旧档位）
  const r5 = Number(st5h.ratePctPerUsd) || 0;
  const rW = Number(stWk.ratePctPerUsd) || 0;
  const s5 = Math.max(st5h.rateWindow?.length || 0, Number(st5h.rateSamples) || 0);
  const sW = Math.max(stWk.rateWindow?.length || 0, Number(stWk.rateSamples) || 0);
  if (r5 > 0 && rW > 0 && s5 >= QR_MODEL_RATE_MIN_UI_SAMPLES && sW >= QR_MODEL_RATE_MIN_UI_SAMPLES) {
    if (rW > r5 * 2.0) return true;
  }
  return false;
}

export function qrDetectStaleFiveHRateDeadlock(
  st5h,
  stWk,
  { used5hExact = null, cost5hUsd = 0, calls5h = 0, unpriced5h = 0, safety5hPct = 0 } = {}
) {
  if (!st5h || !stWk || st5h.pendingRecalibration) return false;
  const r5 = Number(st5h.ratePctPerUsd) || 0;
  if (r5 <= 0 || !st5h.hasExternalUsage) return false;
  const out5 = qrFormatOutput(st5h, used5hExact ?? st5h.lastOfficialUsedPct ?? 0);
  const attributedNonLocal5h = (Number(st5h.externalUsedPct) || 0) + (Number(out5.reservedPct) || 0);
  if (attributedNonLocal5h < 4.0) return false;
  // 仅当同池周限桶明确无外部消耗时，才能排除真实家庭组共享并确认是 5h 旧低费率导致的误判死锁
  if (
    stWk.lastOfficialUsedPct === null ||
    stWk.hasExternalUsage ||
    (Number(stWk.externalUsedPct) || 0) > 0.1
  ) {
    return false;
  }
  if (used5hExact === null || cost5hUsd < 1.0 || calls5h < 3 || unpriced5h > 0) {
    return false;
  }
  const observedNet5hRate = Math.max(0, used5hExact - Math.max(0, Number(safety5hPct) || 0)) / cost5hUsd;
  return observedNet5hRate >= r5 * 2.2;
}

export function qrBuildPoolRateEstimate(
  st5h,
  stWk,
  nowMs = Date.now(),
  { out5h = null, outWk = null, detectExternalUsage = true } = {}
) {
  const resolved5h = qrResolveBucketDisplayRate(st5h, '5h');
  const resolvedWk = qrResolveBucketDisplayRate(stWk, 'weekly');
  let raw5hPool = resolved5h ? resolved5h.rate : null;
  const rawWkPool = resolvedWk ? resolvedWk.rate : null;
  if (raw5hPool !== null && rawWkPool !== null && rawWkPool > raw5hPool * 1.5) {
    raw5hPool = null;
  }
  const rate5hPool = raw5hPool !== null ? +raw5hPool.toFixed(4) : null;
  const rateWkPool = rawWkPool !== null ? +rawWkPool.toFixed(4) : null;
  const fallbackPoolDensity = stWk?.usdPerMTok ?? st5h?.usdPerMTok ?? null;
  const density5hPool = st5h?.usdPerMTok ?? fallbackPoolDensity;
  const densityWkPool = stWk?.usdPerMTok ?? fallbackPoolDensity;

  const modelKeys = new Set([
    ...Object.keys(st5h?.modelRates || {}),
    ...Object.keys(stWk?.modelRates || {}),
  ]);
  const models = [];
  for (const model of modelKeys) {
    const m5 = st5h?.modelRates?.[model] || null;
    const mw = stWk?.modelRates?.[model] || null;
    let rawR5 =
      m5 && m5.rateSamples >= QR_MODEL_RATE_MIN_UI_SAMPLES && Number.isFinite(m5.ratePctPerUsd)
        ? m5.ratePctPerUsd
        : null;
    const rawRw =
      mw && mw.rateSamples >= QR_MODEL_RATE_MIN_UI_SAMPLES && Number.isFinite(mw.ratePctPerUsd)
        ? mw.ratePctPerUsd
        : null;
    if (rawR5 !== null && rawRw !== null && rawRw > rawR5 * 1.5) {
      rawR5 = null;
    }
    if (rawR5 === null && rawRw === null) continue;
    const rawEq5hUsd = rawR5 ? 100 / rawR5 : null;
    const rawEqWkUsd = rawRw ? 100 / rawRw : null;
    const modelDensity5h =
      st5h?.modelUsdPerMTok?.[model] ?? stWk?.modelUsdPerMTok?.[model] ?? density5hPool;
    const modelDensityWk =
      stWk?.modelUsdPerMTok?.[model] ?? st5h?.modelUsdPerMTok?.[model] ?? densityWkPool;
    const eq5hTok = qrDeriveEqFullTokens(rawEq5hUsd, modelDensity5h);
    const eqWkTok = qrDeriveEqFullTokens(rawEqWkUsd, modelDensityWk);
    models.push({
      model,
      rate5hPctPerUsd: rawR5 !== null ? +rawR5.toFixed(4) : null,
      rateWeeklyPctPerUsd: rawRw !== null ? +rawRw.toFixed(4) : null,
      eqFull5hUsd: rawEq5hUsd ? +rawEq5hUsd.toFixed(1) : null,
      eqFullWeeklyUsd: rawEqWkUsd ? +rawEqWkUsd.toFixed(1) : null,
      ...(eq5hTok !== null ? { eqFull5hTokens: eq5hTok } : {}),
      ...(eqWkTok !== null ? { eqFullWeeklyTokens: eqWkTok } : {}),
      multiplier: null,
      samples: Math.max(m5?.rateSamples || 0, mw?.rateSamples || 0),
      _rawR5: rawR5,
      _rawRw: rawRw,
    });
  }

  if (models.length >= 2) {
    const allHave5h = models.every((m) => m._rawR5 !== null);
    const allHaveWk = models.every((m) => m._rawRw !== null);
    const basisList = allHave5h
      ? models.map((m) => m._rawR5)
      : allHaveWk
        ? models.map((m) => m._rawRw)
        : null;
    if (basisList) {
      const minBasis = Math.min(...basisList);
      if (minBasis > 0) {
        for (let i = 0; i < models.length; i += 1) {
          models[i].multiplier = +(basisList[i] / minBasis).toFixed(1);
        }
      }
    }
  }

  models.sort(
    (a, b) =>
      (b.multiplier ?? 0) - (a.multiplier ?? 0) ||
      (b._rawR5 ?? b._rawRw ?? 0) - (a._rawR5 ?? a._rawRw ?? 0) ||
      b.samples - a.samples ||
      a.model.localeCompare(b.model)
  );
  for (const m of models) {
    delete m._rawR5;
    delete m._rawRw;
  }

  const extDetected = Boolean(
    detectExternalUsage && (st5h?.hasExternalUsage || stWk?.hasExternalUsage)
  );
  const lastExtAtMs = Math.max(
    Number(st5h?.lastExternalUsageAtMs) || 0,
    Number(stWk?.lastExternalUsageAtMs) || 0
  );
  const extActiveRecently =
    lastExtAtMs > 0 && nowMs >= lastExtAtMs && nowMs - lastExtAtMs <= QR_EXTERNAL_ACTIVE_WINDOW_MS;
  const ext5hPct =
    out5h && Number.isFinite(Number(out5h.externalUsedPct))
      ? +Number(out5h.externalUsedPct).toFixed(1)
      : +(Number(st5h?.externalUsedPct) || 0).toFixed(1);
  const extWkPct =
    outWk && Number.isFinite(Number(outWk.externalUsedPct))
      ? +Number(outWk.externalUsedPct).toFixed(1)
      : +(Number(stWk?.externalUsedPct) || 0).toFixed(1);
  const extEvents = (Number(st5h?.externalEvents) || 0) + (Number(stWk?.externalEvents) || 0);
  const externalUsage = extDetected
    ? {
        detected: true,
        activeRecently: extActiveRecently,
        used5hPct: ext5hPct,
        usedWeeklyPct: extWkPct,
        events: extEvents,
        lastSeenAtMs: lastExtAtMs || null,
      }
    : null;

  if (models.length === 0 && rate5hPool === null && rateWkPool === null && !externalUsage) {
    return null;
  }

  const rawPoolEq5hUsd = raw5hPool ? 100 / raw5hPool : null;
  const rawPoolEqWkUsd = rawWkPool ? 100 / rawWkPool : null;
  const poolEq5hTok = qrDeriveEqFullTokens(rawPoolEq5hUsd, density5hPool);
  const poolEqWkTok = qrDeriveEqFullTokens(rawPoolEqWkUsd, densityWkPool);

  return {
    rate5hPctPerUsd: rate5hPool,
    rateWeeklyPctPerUsd: rateWkPool,
    eqFull5hUsd: rawPoolEq5hUsd ? +rawPoolEq5hUsd.toFixed(1) : null,
    eqFullWeeklyUsd: rawPoolEqWkUsd ? +rawPoolEqWkUsd.toFixed(1) : null,
    ...(poolEq5hTok !== null ? { eqFull5hTokens: poolEq5hTok } : {}),
    ...(poolEqWkTok !== null ? { eqFullWeeklyTokens: poolEqWkTok } : {}),
    samples5h: resolved5h ? resolved5h.samples : st5h?.rateSamples || 0,
    samplesWeekly: resolvedWk ? resolvedWk.samples : stWk?.rateSamples || 0,
    source5h: resolved5h ? resolved5h.source : null,
    sourceWeekly: resolvedWk ? resolvedWk.source : null,
    isPreliminary5h: Boolean(resolved5h?.isPreliminary),
    isPreliminaryWeekly: Boolean(resolvedWk?.isPreliminary),
    models,
    ...(externalUsage ? { externalUsage } : {}),
  };
}

export function qrIsSafetyReviewEligiblePool(poolKey, poolObj) {
  const pk = String(poolKey || '').trim().toLowerCase();
  if (pk === 'gemini') return true;
  const fam = String(poolObj?.family || '').trim().toLowerCase();
  return fam === 'gemini' && pk !== 'carbon' && pk !== 'argon';
}

/**
 * 解析安全审查（Sonar / Flash Lite）在所属配额池中的稳定基础费率（%/USD）：
 * 当同池存在多个已校准模型（如 Neon 1x 与 Carbon 3x）时，固定采用最低已校准基准费率，
 * 避免切换到高倍率模型后把历史安全审查占比凭空放大 3 倍并侵占非自用区间。
 *
 * @param {object|null|undefined} st
 * @param {number|null} [fallbackRate=null]
 * @returns {number}
 */
export function qrResolveSafetyBillingRate(st, fallbackRate = null) {
  const modelRates = st?.modelRates && typeof st.modelRates === 'object' ? st.modelRates : null;
  let minCalibratedRate = Infinity;
  if (modelRates) {
    for (const mr of Object.values(modelRates)) {
      if (
        mr &&
        (Number(mr.rateSamples) || 0) >= 2 &&
        Number.isFinite(mr.ratePctPerUsd) &&
        mr.ratePctPerUsd > 0 &&
        mr.ratePctPerUsd < minCalibratedRate
      ) {
        minCalibratedRate = Number(mr.ratePctPerUsd);
      }
    }
  }
  if (Number.isFinite(minCalibratedRate) && minCalibratedRate > 0) {
    return minCalibratedRate;
  }
  const fb = Number(fallbackRate);
  if (Number.isFinite(fb) && fb > 0) return fb;
  const stRate = Number(st?.ratePctPerUsd);
  return Number.isFinite(stRate) && stRate > 0 ? stRate : 0;
}

export function qrCollectUnmatchedHeavySafetyEvents(
  st,
  safetyMonitor,
  safeFetchTs,
  nowMs,
  { accountScope = '' } = {}
) {
  const events = Array.isArray(safetyMonitor?.recentHeavyEvents)
    ? safetyMonitor.recentHeavyEvents
    : null;
  if (!events || events.length === 0) {
    return { count: 0, latestTsMs: 0, totalChars: 0 };
  }
  const normalizedScope = String(accountScope || '').trim().toLowerCase();
  const lastAttributed = Number(st?.lastAttributedSafetyEventMs) || 0;
  const refHigh = Math.max(Number(safeFetchTs) || 0, Number(nowMs) || 0) + 5_000;
  const prevQuotaTs = Number(st?.lastQuotaTs) || 0;
  const minWindowFloor = Math.max(0, nowMs - QR_SAFETY_EVENT_MAX_LOOKBACK_MS);
  const rawLower =
    prevQuotaTs > 0
      ? Math.min(prevQuotaTs - 15_000, nowMs - QR_SAFETY_EVENT_MATCH_WINDOW_MS)
      : nowMs - QR_SAFETY_EVENT_MATCH_WINDOW_MS;
  const lowerBound = Math.max(lastAttributed, minWindowFloor, rawLower);

  let count = 0;
  let latestTsMs = 0;
  let totalChars = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev || ev.tsMs <= lowerBound) break;
    if (ev.tsMs > refHigh) continue;
    const evAcct = String(ev.acct || '').trim().toLowerCase();
    if (evAcct && normalizedScope && evAcct !== normalizedScope) continue;
    count += 1;
    totalChars += Number(ev.trajChars) || 0;
    if (ev.tsMs > latestTsMs) latestTsMs = ev.tsMs;
  }
  return { count, latestTsMs, totalChars };
}

export function qrComputeObservedCycleSafetyPct(
  st,
  safetyMonitor,
  win,
  safeResetMs,
  nowMs,
  fallbackRate,
  { accountScope = '', allowUntagged = true, cycleCalls = null, cycleCostUsd = null } = {}
) {
  if (!safetyMonitor || typeof safetyMonitor !== 'object') {
    return { estPct: 0, latestEventMs: 0, heavyCalls: 0 };
  }
  const effCalls =
    cycleCalls !== null && cycleCalls !== undefined
      ? Math.max(0, Number(cycleCalls) || 0)
      : Math.max(0, Number(st?.lastCycleCalls) || 0);
  const effCost =
    cycleCostUsd !== null && cycleCostUsd !== undefined
      ? Math.max(0, Number(cycleCostUsd) || 0)
      : Math.max(0, Number(st?.lastCycleCostUsd) || 0);
  // 本机当前周期在该账号上无任何本地调用时，不可能由本机触发该账号的安全审查消耗
  if (effCalls <= 0 && effCost < QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD) {
    return { estPct: 0, latestEventMs: 0, heavyCalls: 0 };
  }
  const rate = qrResolveSafetyBillingRate(st, fallbackRate);
  if (rate <= 0) {
    return { estPct: 0, latestEventMs: 0, heavyCalls: 0 };
  }
  const winMs = win === 'weekly' ? 7 * 24 * 60 * 60 * 1000 : 5 * 60 * 60 * 1000;
  const cycleStartMs =
    safeResetMs > 0 ? Math.max(0, safeResetMs - winMs) : Math.max(0, nowMs - winMs);
  const summary = summarizeSafetyMonitorForAccountQuota(
    safetyMonitor.minuteBuckets,
    safetyMonitor.recentHeavyEvents,
    cycleStartMs,
    nowMs,
    { accountScope, allowUntagged }
  );
  if (!summary || (summary.heavyCalls <= 0 && summary.flashLiteCalls <= 0)) {
    return { estPct: 0, latestEventMs: 0, heavyCalls: 0 };
  }
  const heavyUsd =
    summary.heavyTrajChars > 0
      ? (summary.heavyTrajChars / 1_000_000 / QR_SAFETY_CHARS_PER_TOKEN_EST) *
        QR_SAFETY_SONAR_INPUT_USD_PER_MTOK
      : summary.heavyCalls * 0.14;
  const flashLiteUsd = summary.flashLiteCalls * QR_SAFETY_FLASH_LITE_EST_USD_PER_CALL;
  const estPct = (heavyUsd + flashLiteUsd) * rate;
  const latestEventMs =
    allowUntagged !== false
      ? Math.max(
          Number(summary.latestEventMs) || 0,
          Number(safetyMonitor.lastHeavyEventAtMs) || 0,
          Number(safetyMonitor.lastAnyMonitorAtMs) || 0
        )
      : Number(summary.latestEventMs) || 0;
  return {
    estPct: Number.isFinite(estPct) && estPct > 0 ? estPct : 0,
    latestEventMs,
    heavyCalls: summary.heavyCalls,
  };
}

export function qrComputeCycleUnexplained(st, safeUsed, safeCost, safeModelCosts, safeUnpriced = 0) {
  const leaseSum = qrSumLeases(st?.activeLeases || [], { includeTentative: true });
  const safetyReviewPct = Math.max(0, Number(st?.safetyReviewUsedPct) || 0);
  const cleanWin = Array.isArray(st?.rateWindow) ? st.rateWindow : [];
  const isCalibrated = Boolean(
    st &&
      cleanWin.length >= QR_MODEL_RATE_MIN_UI_SAMPLES &&
      safeUnpriced === 0 &&
      Number.isFinite(st.ratePctPerUsd) &&
      st.ratePctPerUsd > 0
  );
  if (!isCalibrated) {
    return {
      isCalibrated: false,
      leaseSum,
      safetyReviewPct,
      localExpectedPct: 0,
      unexplainedPct: null,
      localCoverTolerance: QR_EXTERNAL_SOLO_DRIFT_FLOOR_PCT,
      soloTolerance: QR_EXTERNAL_SOLO_DRIFT_FLOOR_PCT,
    };
  }
  const localExpectedPct = qrEstimateModelWeightedPct(
    st,
    safeModelCosts,
    safeCost,
    st.ratePctPerUsd
  );
  const unexplainedPct = Math.max(0, safeUsed - leaseSum - safetyReviewPct - localExpectedPct);
  return {
    isCalibrated: true,
    leaseSum,
    safetyReviewPct,
    localExpectedPct,
    unexplainedPct,
    localCoverTolerance: qrResolveLocalCoverTolerance(localExpectedPct),
    soloTolerance: qrResolveSoloDriftTolerance(localExpectedPct),
  };
}

function qrComputeBucketDeltaPreview(
  st,
  {
    officialUsedPct,
    resetTimeMs,
    quotaFetchedAtMs,
    cycleCostUsd,
    modelCostsUsd,
    unpricedCalls = 0,
    nowMs,
  },
  win = ''
) {
  if (!st || st.lastOfficialUsedPct === null || st.pendingDrop) return null;
  if (officialUsedPct === null || !Number.isFinite(officialUsedPct)) return null;
  const safeUsed = qrClamp(Number(officialUsedPct), 0, 100);
  const safeCost = Math.max(0, Number(cycleCostUsd) || 0);
  const safeUnpriced = Math.max(0, Number(unpricedCalls) || 0);
  if (safeUnpriced > (Number(st.lastUnpricedCalls) || 0)) return null;
  const safeResetMs = Number(resetTimeMs) > 0 ? Number(resetTimeMs) : 0;
  const safeFetchTs = Number(quotaFetchedAtMs) > 0 ? Number(quotaFetchedAtMs) : nowMs;
  if (qrDetectBucketReset(st, safeUsed, safeResetMs, win).isReset) return null;
  const isFreshSample =
    safeFetchTs !== st.lastQuotaTs || Math.abs(safeUsed - st.lastOfficialUsedPct) > 1e-4;
  if (!isFreshSample) return null;

  const rate = st.ratePctPerUsd;
  const cleanWinLen = Array.isArray(st.rateWindow) ? st.rateWindow.length : 0;
  if (
    rate === null ||
    !Number.isFinite(rate) ||
    rate <= 0 ||
    Math.max(cleanWinLen, st.rateSamples || 0) < QR_MODEL_RATE_MIN_UI_SAMPLES
  ) {
    return null;
  }
  const deltaOfficial = safeUsed - st.lastOfficialUsedPct;
  if (deltaOfficial <= 1e-3) return null;

  const rawDeltaCost = Math.max(0, safeCost - st.lastCycleCostUsd);
  const safeModelCosts = qrSanitizeModelCosts(modelCostsUsd);
  const cycleInfo = qrComputeCycleUnexplained(st, safeUsed, safeCost, safeModelCosts, safeUnpriced);
  if (cycleInfo.isCalibrated && safeCost > 0 && cycleInfo.unexplainedPct <= cycleInfo.localCoverTolerance) {
    // 累计官方已用仍完全被本机已落盘周期花费覆盖（如上游延迟补账），不视为外部同涨
    return null;
  }
  const prevModelCosts = st.lastModelCostsUsd && typeof st.lastModelCostsUsd === 'object' ? st.lastModelCostsUsd : {};
  const hasValidPrevModelBaseline =
    st.lastCycleCostUsd <= 1e-6 || Object.keys(prevModelCosts).length > 0;
  const rawDeltaModelCosts = {};
  if (hasValidPrevModelBaseline) {
    for (const [mKey, curModelCost] of Object.entries(safeModelCosts)) {
      const dModel = curModelCost - (Number(prevModelCosts[mKey]) || 0);
      if (dModel > 1e-6) rawDeltaModelCosts[mKey] = dModel;
    }
  }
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
  const expectedDeltaPct = qrEstimateModelWeightedPct(
    st,
    effectiveDeltaModelCosts,
    effectiveDeltaCost,
    rate
  );
  const excessPct = deltaOfficial - expectedDeltaPct;
  return { rate, deltaOfficial, expectedDeltaPct, excessPct, effectiveDeltaCost };
}

export function qrDetectProportionalExternalJump(
  st5h,
  stWk,
  params5h,
  paramsWk,
  { hasRunningLocalSession = false, externalActiveRecently = false, localScanIncomplete = false } = {}
) {
  if (localScanIncomplete) return false;
  const p5 = qrComputeBucketDeltaPreview(st5h, params5h, '5h');
  const pw = qrComputeBucketDeltaPreview(stWk, paramsWk, 'weekly');
  if (!p5 || !pw) return false;
  if (
    (st5h?.pendingRecalibration || stWk?.pendingRecalibration) &&
    p5.effectiveDeltaCost >= 0.04 &&
    pw.effectiveDeltaCost >= 0.04 &&
    p5.deltaOfficial / p5.effectiveDeltaCost <= p5.rate * QR_RECAL_MAX_RATE_SHIFT_RATIO &&
    pw.deltaOfficial / pw.effectiveDeltaCost <= pw.rate * QR_RECAL_MAX_RATE_SHIFT_RATIO
  ) {
    // 周重置影子重校准期间，官方降额度导致的双窗本地同步抬升属于合法新倍率样本，不误判为外部同涨
    return false;
  }
  if (
    hasRunningLocalSession &&
    !externalActiveRecently &&
    p5.effectiveDeltaCost <= 1e-6 &&
    pw.effectiveDeltaCost <= 1e-6
  ) {
    // 本机会话正在运行且本地账单尚未落盘时，官方先扣费导致的 5h/周限同涨属于扫描延迟而非外部消耗
    return false;
  }
  if (p5.rate / pw.rate < QR_CO_MOVE_MIN_RATE_RATIO) return false;
  const min5hExcess = externalActiveRecently
    ? QR_CO_MOVE_SHARED_MIN_5H_EXCESS_PCT
    : QR_CO_MOVE_SOLO_MIN_5H_EXCESS_PCT;
  const minWkExcess = externalActiveRecently
    ? QR_CO_MOVE_SHARED_MIN_WK_EXCESS_PCT
    : QR_CO_MOVE_SOLO_MIN_WK_EXCESS_PCT;
  if (p5.excessPct < min5hExcess) return false;
  if (pw.excessPct < minWkExcess) return false;
  if (!externalActiveRecently) {
    if (
      p5.effectiveDeltaCost > 0 &&
      p5.expectedDeltaPct > 0 &&
      p5.excessPct < p5.expectedDeltaPct * QR_CO_MOVE_SOLO_MIN_EXCESS_RATIO
    ) {
      return false;
    }
    if (
      pw.effectiveDeltaCost > 0 &&
      pw.expectedDeltaPct > 0 &&
      pw.excessPct < pw.expectedDeltaPct * QR_CO_MOVE_SOLO_MIN_EXCESS_RATIO
    ) {
      return false;
    }
  }
  const impliedUsd5h = p5.excessPct / p5.rate;
  const impliedUsdWk = pw.excessPct / pw.rate;
  if (!Number.isFinite(impliedUsd5h) || !Number.isFinite(impliedUsdWk) || impliedUsdWk <= 1e-6) {
    return false;
  }
  const usdRatio = impliedUsd5h / impliedUsdWk;
  return usdRatio >= QR_CO_MOVE_MIN_USD_RATIO && usdRatio <= QR_CO_MOVE_MAX_USD_RATIO;
}

export function qrComputeBaselineExternalPct(st, safeUsed, safeCost, safeModelCosts, safeUnpriced = 0) {
  if (safeUsed < QR_EXTERNAL_BASELINE_USED_PCT) return 0;
  if (
    st &&
    safeCost > 0 &&
    safeUnpriced === 0 &&
    Number.isFinite(st.ratePctPerUsd) &&
    st.ratePctPerUsd > 0
  ) {
    const localExpected = qrEstimateModelWeightedPct(st, safeModelCosts, safeCost, st.ratePctPerUsd);
    const unexplained = Math.max(0, safeUsed - localExpected);
    return unexplained >= QR_MIN_DISPLAY_RESERVED_PCT ? qrClamp(unexplained, 0, safeUsed) : 0;
  }
  return qrClamp(safeUsed, 0, 100);
}

export function qrReconcileExpiredTentativeLeases(
  st,
  {
    expiredTentativePct = 0,
    latestTentativeCreatedAtMs = 0,
    safeUsed = 0,
    safeCost = 0,
    safeModelCosts = null,
    safeUnpriced = 0,
    localScanIncomplete = false,
    nowMs = Date.now(),
  } = {}
) {
  if (
    !st ||
    expiredTentativePct < QR_MIN_DISPLAY_RESERVED_PCT ||
    localScanIncomplete ||
    st.pendingDrop !== null ||
    safeUnpriced > 0
  ) {
    return 0;
  }
  const remainingLeaseSum = qrSumLeases(st.activeLeases || [], { includeTentative: true });
  const curExtPct = Math.max(0, Number(st.externalUsedPct) || 0);
  let attrPct = 0;

  if (st.ratePctPerUsd !== null && Number.isFinite(st.ratePctPerUsd) && st.ratePctPerUsd > 0) {
    const localExpectedPct = qrEstimateModelWeightedPct(
      st,
      safeModelCosts,
      safeCost,
      st.ratePctPerUsd
    );
    const safetyReviewPct = Math.max(0, Number(st.safetyReviewUsedPct) || 0);
    const unexplainedTotal = Math.max(
      0,
      safeUsed - remainingLeaseSum - safetyReviewPct - localExpectedPct
    );
    const soloTol = qrResolveSoloDriftTolerance(localExpectedPct);
    const maxAddable = Math.max(
      0,
      safeUsed - remainingLeaseSum - safetyReviewPct - localExpectedPct - curExtPct
    );
    if (unexplainedTotal > soloTol && maxAddable >= QR_MIN_DISPLAY_RESERVED_PCT) {
      attrPct = Math.min(expiredTentativePct, maxAddable);
    }
  } else if (st.hasExternalUsage && safeCost < QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD) {
    const safetyReviewPct = Math.max(0, Number(st.safetyReviewUsedPct) || 0);
    const maxAddable = Math.max(0, safeUsed - remainingLeaseSum - safetyReviewPct - curExtPct);
    if (maxAddable >= QR_MIN_DISPLAY_RESERVED_PCT) {
      attrPct = Math.min(expiredTentativePct, maxAddable);
    }
  }

  if (attrPct < QR_MIN_DISPLAY_RESERVED_PCT) {
    return 0;
  }
  const eventTs =
    latestTentativeCreatedAtMs > 0 ? Math.min(nowMs, latestTentativeCreatedAtMs) : nowMs;
  st.hasExternalUsage = true;
  st.externalUsedPct = qrClamp(curExtPct + attrPct, 0, Math.max(0, safeUsed - remainingLeaseSum));
  st.externalEvents = (Number(st.externalEvents) || 0) + 1;
  st.lastExternalUsageAtMs = Math.max(Number(st.lastExternalUsageAtMs) || 0, eventTs);
  return attrPct;
}

function qrComputeModelUncertainty(st, safeCost, safeModelCosts) {
  const fallbackRate = st?.ratePctPerUsd;
  if (!st || !Number.isFinite(fallbackRate) || fallbackRate <= 0 || safeCost <= 0) {
    return { uncalibratedCostShare: 0, modelUncertPct: 0 };
  }
  const modelCosts = safeModelCosts && typeof safeModelCosts === 'object' ? safeModelCosts : null;
  if (!modelCosts) {
    return { uncalibratedCostShare: 0, modelUncertPct: 0 };
  }
  const entries = Object.entries(modelCosts);
  if (entries.length === 0) {
    return { uncalibratedCostShare: 0, modelUncertPct: 0 };
  }
  const modelRates = st.modelRates && typeof st.modelRates === 'object' ? st.modelRates : {};
  let attributedCost = 0;
  let uncalibratedCost = 0;
  let calibratedModelCount = 0;
  for (const [mKey, costVal] of entries) {
    const c = Number(costVal) || 0;
    if (c <= 0) continue;
    attributedCost += c;
    const mr = modelRates[mKey];
    if (mr && mr.rateSamples >= 2 && Number.isFinite(mr.ratePctPerUsd) && mr.ratePctPerUsd > 0) {
      calibratedModelCount += 1;
    } else {
      uncalibratedCost += c;
    }
  }
  if (attributedCost <= 0) {
    return { uncalibratedCostShare: 0, modelUncertPct: 0 };
  }
  if (calibratedModelCount === 0 && entries.length === 1) {
    return { uncalibratedCostShare: 0, modelUncertPct: 0 };
  }
  const missingCost = Math.max(0, safeCost - attributedCost);
  const totalUncalibratedCost = uncalibratedCost + missingCost;
  const uncalibratedCostShare = qrClamp(
    totalUncalibratedCost / Math.max(safeCost, attributedCost),
    0,
    1
  );
  const modelUncertPct = totalUncalibratedCost * fallbackRate * QR_EXTERNAL_MODEL_UNCERT_MULT;
  return { uncalibratedCostShare, modelUncertPct };
}

export function qrReconcileExternalUsageBound(
  st,
  safeUsed,
  safeCost,
  safeModelCosts,
  nowMs,
  {
    localScanIncomplete = false,
    hasRunningLocalSession = false,
    suppressIdleExternal = false,
    peerHasExternalUsage = false,
    observedCycleSafetyPct = 0,
    observedSafetyLatestMs = 0,
    hasObservedSafetyAuthority = false,
    safeCalls = null,
    detectExternalUsage = true,
  } = {}
) {
  if (!st) return false;
  let mutated = false;
  const leaseSum0 = qrSumLeases(st.activeLeases || [], { includeTentative: true });
  const hasAnyValidRate =
    (st.lastUnpricedCalls || 0) === 0 &&
    Number.isFinite(st.ratePctPerUsd) &&
    st.ratePctPerUsd > 0;
  const effLocalExp = hasAnyValidRate
    ? qrEstimateModelWeightedPct(st, safeModelCosts, safeCost, st.ratePctPerUsd)
    : null;
  const effCalls =
    safeCalls !== null && safeCalls !== undefined
      ? Math.max(0, Number(safeCalls) || 0)
      : Math.max(0, Number(st.lastCycleCalls) || 0);
  const isZeroLocalCycle =
    !localScanIncomplete && effCalls <= 0 && safeCost < QR_EXTERNAL_BASELINE_MAX_LOCAL_COST_USD;

  let curSafetyPct = Math.max(0, Number(st.safetyReviewUsedPct) || 0);
  const maxSafetyPhysical =
    effLocalExp !== null
      ? Math.max(0, safeUsed - leaseSum0 - effLocalExp * (1 - QR_EXTERNAL_SOLO_DRIFT_RATIO))
      : Math.max(0, safeUsed - leaseSum0);
  if (curSafetyPct > maxSafetyPhysical + 1e-3) {
    const clampedSafety =
      maxSafetyPhysical < QR_MIN_DISPLAY_RESERVED_PCT ? 0 : maxSafetyPhysical;
    if (Math.abs(curSafetyPct - clampedSafety) > 1e-3) {
      st.safetyReviewUsedPct = clampedSafety;
      curSafetyPct = clampedSafety;
      mutated = true;
    }
  }

  // 双向自愈：零本地调用周期或历史被全局串号/高倍率模型放大的安全审查占比，自动回调并归还给非自用
  if (curSafetyPct > 0 && isZeroLocalCycle) {
    const released = curSafetyPct;
    st.safetyReviewUsedPct = 0;
    st.safetyReviewEvents = 0;
    st.lastSafetyReviewAtMs = 0;
    curSafetyPct = 0;
    if (detectExternalUsage && (st.hasExternalUsage || (Number(st.externalUsedPct) || 0) > 0)) {
      st.externalUsedPct = qrClamp(
        (Number(st.externalUsedPct) || 0) + released,
        0,
        Math.max(0, safeUsed - leaseSum0)
      );
    }
    mutated = true;
  } else if (curSafetyPct > 0 && hasObservedSafetyAuthority && !localScanIncomplete) {
    const safetyRate = qrResolveSafetyBillingRate(st, st.ratePctPerUsd);
    const evCount = Math.max(0, Number(st.safetyReviewEvents) || 0);
    const maxLiveMatchedPct =
      evCount > 0
        ? safetyRate > 0
          ? evCount * QR_SAFETY_MAX_USD_PER_HEAVY_EVENT * safetyRate
          : evCount * 2.2
        : 0;
    const obsVal = Math.max(0, Number(observedCycleSafetyPct) || 0);
    const maxObservedCap = obsVal > 0 ? obsVal * 1.25 + 0.15 : 0;
    const maxAuthoritativeSafety = Math.max(maxLiveMatchedPct, maxObservedCap);
    if (curSafetyPct > maxAuthoritativeSafety + QR_EXTERNAL_RECONCILE_DEADBAND_PCT) {
      const nextSafety =
        maxAuthoritativeSafety < QR_MIN_DISPLAY_RESERVED_PCT ? 0 : maxAuthoritativeSafety;
      const released = Math.max(0, curSafetyPct - nextSafety);
      st.safetyReviewUsedPct = nextSafety;
      if (nextSafety === 0 && evCount === 0) {
        st.lastSafetyReviewAtMs = 0;
      }
      curSafetyPct = nextSafety;
      if (
        released > 0 &&
        detectExternalUsage &&
        (st.hasExternalUsage || (Number(st.externalUsedPct) || 0) > 0)
      ) {
        st.externalUsedPct = qrClamp(
          (Number(st.externalUsedPct) || 0) + released,
          0,
          Math.max(0, safeUsed - leaseSum0 - nextSafety)
        );
      }
      mutated = true;
    }
  }

  let promotedFromExternal = 0;
  if (
    !isZeroLocalCycle &&
    !localScanIncomplete &&
    !suppressIdleExternal &&
    st.pendingDrop === null &&
    Number(observedCycleSafetyPct) > 0 &&
    effLocalExp !== null
  ) {
    const rawResidualBeforeSafety = Math.max(0, safeUsed - leaseSum0 - effLocalExp);
    const backedSafetyTarget = Math.min(rawResidualBeforeSafety, Number(observedCycleSafetyPct));
    const curSafetyNow = Math.max(0, Number(st.safetyReviewUsedPct) || 0);
    if (backedSafetyTarget > curSafetyNow + QR_EXTERNAL_RECONCILE_DEADBAND_PCT) {
      const deltaPromote = backedSafetyTarget - curSafetyNow;
      st.safetyReviewUsedPct =
        backedSafetyTarget < QR_MIN_DISPLAY_RESERVED_PCT ? 0 : backedSafetyTarget;
      if (observedSafetyLatestMs > 0) {
        st.lastSafetyReviewAtMs = Math.max(
          Number(st.lastSafetyReviewAtMs) || 0,
          observedSafetyLatestMs
        );
      }
      const curExtBeforePromote = Math.max(0, Number(st.externalUsedPct) || 0);
      if (curExtBeforePromote > 0) {
        promotedFromExternal = Math.min(curExtBeforePromote, deltaPromote);
        const nextExt = Math.max(0, curExtBeforePromote - promotedFromExternal);
        st.externalUsedPct = nextExt < QR_MIN_DISPLAY_RESERVED_PCT ? 0 : nextExt;
      }
      mutated = true;
    }
  }

  if (!detectExternalUsage) {
    if (qrClearBucketExternalUsage(st)) {
      mutated = true;
    }
    return mutated;
  }

  const curExtPct = Number(st.externalUsedPct) || 0;
  const hasExistingExternal = Boolean(st.hasExternalUsage || curExtPct > 0);
  const cycleInfo = qrComputeCycleUnexplained(
    st,
    safeUsed,
    safeCost,
    safeModelCosts,
    st.lastUnpricedCalls || 0
  );

  if (!hasExistingExternal && !cycleInfo.isCalibrated) {
    return mutated;
  }

  const maxResidualCap = Math.max(0, safeUsed - cycleInfo.leaseSum - cycleInfo.safetyReviewPct);

  if (hasExistingExternal) {
    // 本周期累计外部消耗物理上不可能超过（官方累计已用 - 活跃租约 - 本机安全审查 - 已校准本机下界）
    const maxExternalBound = cycleInfo.isCalibrated
      ? Math.max(
          0,
          safeUsed -
            cycleInfo.leaseSum -
            cycleInfo.safetyReviewPct -
            cycleInfo.localExpectedPct * (1 - QR_EXTERNAL_SOLO_DRIFT_RATIO)
        )
      : maxResidualCap;
    if (curExtPct > maxExternalBound + 1e-3) {
      const clamped = maxExternalBound < QR_MIN_DISPLAY_RESERVED_PCT ? 0 : maxExternalBound;
      if (Math.abs(curExtPct - clamped) > 1e-3) {
        st.externalUsedPct = clamped;
        mutated = true;
      }
    }
    const recentExt =
      (Number(st.lastExternalUsageAtMs) || 0) > 0 &&
      nowMs >= st.lastExternalUsageAtMs &&
      nowMs - st.lastExternalUsageAtMs <= QR_EXTERNAL_ACTIVE_WINDOW_MS;
    const fullyExplainedByLocal =
      cycleInfo.isCalibrated &&
      safeCost > 0 &&
      safeUsed >= 0.05 &&
      cycleInfo.unexplainedPct < QR_MIN_DISPLAY_RESERVED_PCT;
    const explainedWithinSoloDrift =
      cycleInfo.isCalibrated &&
      safeCost > 0 &&
      safeUsed >= 0.05 &&
      !recentExt &&
      cycleInfo.unexplainedPct <= cycleInfo.soloTolerance;
    const effResidualAfterSafety =
      effLocalExp !== null
        ? Math.max(
            0,
            safeUsed - leaseSum0 - (Number(st.safetyReviewUsedPct) || 0) - effLocalExp
          )
        : null;
    const effSoloTol = effLocalExp !== null ? qrResolveSoloDriftTolerance(effLocalExp) : 0;
    const healedByObservedSafety =
      effResidualAfterSafety !== null &&
      (Number(st.safetyReviewUsedPct) || 0) >= QR_MIN_DISPLAY_RESERVED_PCT &&
      effResidualAfterSafety <= effSoloTol &&
      (promotedFromExternal > 0 ||
        (Number(st.externalUsedPct) || 0) < QR_MIN_DISPLAY_RESERVED_PCT) &&
      (observedSafetyLatestMs <= 0 ||
        (Number(st.lastExternalUsageAtMs) || 0) <= observedSafetyLatestMs + 60_000);
    const pollutedUncalibratedColdStart =
      !cycleInfo.isCalibrated &&
      st.ratePctPerUsd === null &&
      (st.lastUnpricedCalls || 0) === 0 &&
      !recentExt &&
      safeCost >= 1.0 &&
      safeUsed >= 1.0 &&
      (Number(st.externalEvents) || 0) <= 1 &&
      (Number(st.externalUsedPct) || 0) > 0 &&
      (Number(st.externalUsedPct) || 0) <= safeUsed * 0.1;
    if (
      fullyExplainedByLocal ||
      explainedWithinSoloDrift ||
      healedByObservedSafety ||
      pollutedUncalibratedColdStart
    ) {
      if (
        st.hasExternalUsage ||
        (Number(st.externalUsedPct) || 0) > 0 ||
        (Number(st.externalEvents) || 0) > 0 ||
        (Number(st.lastExternalUsageAtMs) || 0) > 0
      ) {
        st.hasExternalUsage = false;
        st.externalUsedPct = 0;
        st.externalEvents = 0;
        st.lastExternalUsageAtMs = 0;
        mutated = true;
      }
      return mutated;
    }
  }

  // 已校准周期总账闭环对齐：修复升级前存量、离线/切号期间、活跃期小步并发外部消耗及租约过期导致的非自用漏算
  if (
    cycleInfo.isCalibrated &&
    !localScanIncomplete &&
    !suppressIdleExternal &&
    st.pendingDrop === null &&
    maxResidualCap >= QR_MIN_DISPLAY_RESERVED_PCT
  ) {
    const { uncalibratedCostShare, modelUncertPct } = qrComputeModelUncertainty(
      st,
      safeCost,
      safeModelCosts
    );
    const upwardGuardTol = cycleInfo.soloTolerance + modelUncertPct;
    const highCoverage = uncalibratedCostShare <= QR_EXTERNAL_HIGH_COVERAGE_MAX_UNCAL_SHARE;

    if (st.hasExternalUsage) {
      if (cycleInfo.unexplainedPct > upwardGuardTol) {
        const currentAfterClamp = Number(st.externalUsedPct) || 0;
        const targetExtPct = highCoverage
          ? qrClamp(cycleInfo.unexplainedPct, 0, maxResidualCap)
          : qrClamp(
              Math.max(currentAfterClamp, cycleInfo.unexplainedPct - modelUncertPct),
              0,
              maxResidualCap
            );
        if (Math.abs(currentAfterClamp - targetExtPct) >= QR_EXTERNAL_RECONCILE_DEADBAND_PCT) {
          st.externalUsedPct =
            targetExtPct < QR_MIN_DISPLAY_RESERVED_PCT ? 0 : targetExtPct;
          mutated = true;
        }
      }
    } else {
      const peerCorroborated =
        peerHasExternalUsage &&
        cycleInfo.unexplainedPct >= Math.max(QR_EXTERNAL_PEER_RESIDUAL_MIN_PCT, upwardGuardTol);
      const standaloneConfirmed =
        !peerHasExternalUsage &&
        (Number(st.rateSamples) || 0) >= QR_EXTERNAL_RESIDUAL_MIN_SAMPLES &&
        (!hasRunningLocalSession ||
          cycleInfo.unexplainedPct >= Math.max(5.0, upwardGuardTol * 1.5)) &&
        cycleInfo.unexplainedPct >=
          Math.max(QR_EXTERNAL_BASELINE_USED_PCT, upwardGuardTol * 1.25);
      if (peerCorroborated || standaloneConfirmed) {
        const targetExtPct = qrClamp(
          highCoverage
            ? cycleInfo.unexplainedPct
            : Math.max(0, cycleInfo.unexplainedPct - modelUncertPct),
          0,
          maxResidualCap
        );
        if (targetExtPct >= QR_MIN_DISPLAY_RESERVED_PCT) {
          st.hasExternalUsage = true;
          st.externalUsedPct = targetExtPct;
          mutated = true;
        }
      }
    }
  }

  return mutated;
}
