/**
 * @fileoverview 会话级配额分组消耗台账（v3 周期隔离实时归因 + 当期未追踪历史保守估算）。
 *
 * 原则：
 * 1. 基于 `resolveStepQuotaPoolKey` 对活跃根会话及其全部子代理的步骤按配额池聚合 Tokens、调用次数与等效费用；
 * 2. 在侧栏轮询获得非缓存官方配额快照 (`!fromCache`) 且配额已用比例增长时，
 *    将新增消耗权重归因至该区间内活跃产生新步骤的根会话，并持久化至 `DATA_DIR/session_quota_ledger.json`；
 * 3. 严格按周期隔离（v3）：`5h` 与 `weekly` 窗口分别绑定各自当前 `resetTime` 锚点与周期内步数/工作量，
 *    周期重置后立即归零，绝不将上个周期的已用百分比带入新周期；
 * 4. 区分「换周期重置」与「同周期租约退还/漂移」：`<= 30min` 重置时间漂移不误清零，
 *    同周期官方已用下降时按比例守恒收敛而不抹除当期实测记录；
 * 5. 读侧同步执行过期与窗口不匹配校验，并强制 `poolGlobalUsed === 0 -> usedPct === 0` 与 `usedPct <= poolGlobalUsed` 硬不变量。
 */

import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { parseIsoMs } from '../metrics/measurement.mjs';
import { SESSION_QUOTA_LEDGER_FILE } from '../core/environment.mjs';
import { loadJson, saveJson } from '../storage/cache/json-files.mjs';
import { computeStepCost, resolveModelInfo } from '../pricing/model-pricing.mjs';
import { POOL_PRIORITY_ORDER, resolveStepQuotaPoolKey } from './pools.mjs';

const SESSION_QUOTA_LEDGER_VERSION = 3;
const LEDGER_PENDING_WORK_TTL_MS = 180_000;
const LEDGER_RESET_SHIFT_TOLERANCE_MS = 30 * 60_000;
const LEDGER_WINDOW_EXPIRED_GRACE_MS = 60_000;
const LEDGER_FIVE_HOUR_MS = 5 * 3600_000;
const LEDGER_SEVEN_DAY_MS = 7 * 24 * 3600_000;

function ledgerSafeTok(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function ledgerNormalizeOwnerAccount(val) {
  return typeof val === 'string' ? val.trim().toLowerCase() : '';
}

function ledgerRoundCostVal(val) {
  if (!Number.isFinite(val) || val <= 0) return 0;
  return val < 0.01 ? +val.toFixed(4) : +val.toFixed(2);
}

function ledgerCreateEmptyPoolAcc() {
  return {
    calls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    unpricedCalls: 0,
    weightedWork: 0,
    lastStepMs: 0,
    win5h: { calls: 0, tokens: 0, costUsd: 0, weightedWork: 0 },
    winWeekly: { calls: 0, tokens: 0, costUsd: 0, weightedWork: 0 },
  };
}

function ledgerCreateEmptyLedger() {
  return { version: SESSION_QUOTA_LEDGER_VERSION, accounts: {} };
}

function ledgerCreateEmptyWindowRecord(resetTime = '') {
  return {
    observedWinPct: 0,
    resetTime: String(resetTime || ''),
    trackedWinSteps: 0,
    trackedWinWork: 0,
    settledZeroWinSteps: 0,
    settledZeroWinWork: 0,
  };
}

function ledgerIsSameResetWindow(aIso, bIso) {
  if (!aIso || !bIso) return true;
  const aMs = parseIsoMs(aIso);
  const bMs = parseIsoMs(bIso);
  if (!aMs || !bMs) return String(aIso) === String(bIso);
  return Math.abs(aMs - bMs) <= LEDGER_RESET_SHIFT_TOLERANCE_MS;
}

/**
 * 判断某条会话窗口记录相对当前时刻或当前官方重置锚点是否已过期/跨周期。
 *
 * @param {string} recResetTime
 * @param {string} currResetTime
 * @param {number} nowMs
 * @returns {boolean}
 */
function ledgerIsWindowRecordStale(recResetTime, currResetTime, nowMs) {
  const recStr = String(recResetTime || '').trim();
  const currStr = String(currResetTime || '').trim();
  const recMs = parseIsoMs(recStr);
  if (recMs > 0 && nowMs >= recMs + LEDGER_WINDOW_EXPIRED_GRACE_MS) {
    return true;
  }
  if (recStr && currStr) {
    const currMs = parseIsoMs(currStr);
    if (recMs > 0 && currMs > 0) {
      return Math.abs(currMs - recMs) > LEDGER_RESET_SHIFT_TOLERANCE_MS;
    }
    return recStr !== currStr;
  }
  return false;
}

function ledgerEnsureAccountState(ledger, scopeKey, nowMs) {
  if (!ledger.accounts || typeof ledger.accounts !== 'object') {
    ledger.accounts = {};
  }
  if (!ledger.accounts[scopeKey]) {
    ledger.accounts[scopeKey] = {
      startedTrackingAtMs: nowMs,
      snapshots: {},
      convWorkBaseline: {},
      pendingByWindow: { '5h': {}, weekly: {} },
      sessions: {},
    };
  }
  const acct = ledger.accounts[scopeKey];
  if (!acct.startedTrackingAtMs) acct.startedTrackingAtMs = nowMs;
  if (!acct.snapshots) acct.snapshots = {};
  if (!acct.convWorkBaseline) acct.convWorkBaseline = {};
  if (!acct.pendingByWindow) acct.pendingByWindow = { '5h': {}, weekly: {} };
  if (!acct.pendingByWindow['5h']) acct.pendingByWindow['5h'] = {};
  if (!acct.pendingByWindow.weekly) acct.pendingByWindow.weekly = {};
  if (!acct.sessions) acct.sessions = {};
  return acct;
}

function ledgerEnsureSessionWindowRecord(acctState, cidLower, poolKey, winKey, resetTime = '') {
  if (!acctState.sessions[cidLower]) {
    acctState.sessions[cidLower] = {};
  }
  if (!acctState.sessions[cidLower][poolKey]) {
    acctState.sessions[cidLower][poolKey] = {
      w5h: ledgerCreateEmptyWindowRecord(),
      wWeekly: ledgerCreateEmptyWindowRecord(),
    };
  }
  const poolRec = acctState.sessions[cidLower][poolKey];
  const subKey = winKey === '5h' ? 'w5h' : 'wWeekly';
  if (!poolRec[subKey] || typeof poolRec[subKey] !== 'object') {
    poolRec[subKey] = ledgerCreateEmptyWindowRecord(resetTime);
  }
  return poolRec[subKey];
}

let sessionQuotaLedgerMemoryCache = null;

/** 重置内存台账缓存（仅供单元测试在独立沙箱中调用）。 */
export function resetSessionQuotaLedgerCache() {
  sessionQuotaLedgerMemoryCache = null;
}

function ledgerGetOrLoadQuotaLedger() {
  if (sessionQuotaLedgerMemoryCache) return sessionQuotaLedgerMemoryCache;
  const loaded = loadJson(SESSION_QUOTA_LEDGER_FILE, null);
  if (
    loaded &&
    typeof loaded === 'object' &&
    loaded.accounts &&
    loaded.version === SESSION_QUOTA_LEDGER_VERSION
  ) {
    sessionQuotaLedgerMemoryCache = loaded;
  } else {
    sessionQuotaLedgerMemoryCache = ledgerCreateEmptyLedger();
  }
  return sessionQuotaLedgerMemoryCache;
}

/**
 * 更新实时配额扣减台账并构建当前活跃会话（主代理+子代理）的「已使用额度」分分组汇总。
 * 由 `telemetry` 域注入聚合条目 (`accountConversationEntries`)，确保 `quota` 域保持零 `usage` 依赖。
 *
 * @param {{
 *   endpoint?: object|null,
 *   endpointId?: string,
 *   activeCascadeId?: string|null,
 *   activeFamilyCascadeIds?: Set<string>|null,
 *   currentAccountName?: string|null,
 *   quotaPoolsMap?: Map<string, object>,
 *   officialQuotaInfo?: { fromCache?: boolean, refreshFailed?: boolean }|null,
 *   dynamicModelMap?: Map<string, object>,
 *   resolveStepModel?: ((step: object) => object)|null,
 *   accountConversationEntries?: Array<object>,
 *   nowMs?: number
 * }} params
 * @returns {{
 *   cascadeId: string|null,
 *   pools: Array<object>,
 *   totalCalls: number,
 *   totalTokens: number,
 *   totalCostUsd: number,
 *   unpricedCalls: number,
 *   unknownPoolCalls: number,
 *   unknownPoolTokens: number
 * }}
 */
export function updateLedgerAndBuildSessionUsedQuota({
  endpoint = null,
  endpointId = '',
  activeCascadeId = null,
  activeFamilyCascadeIds = null,
  currentAccountName = '',
  quotaPoolsMap = new Map(),
  officialQuotaInfo = null,
  dynamicModelMap = new Map(),
  resolveStepModel = null,
  accountConversationEntries = [],
  nowMs = Date.now(),
} = {}) {
  const activeLower = String(activeCascadeId || '').trim().toLowerCase();

  // 为各可用池计算当前 5h 与每周窗口起始时间，供当期步数统计与未追踪占比估算使用
  const windowBoundsByPool = new Map();
  for (const [pk, pInfo] of quotaPoolsMap.entries()) {
    const reset5hMs = parseIsoMs(pInfo?.resetTime);
    const resetWkMs = parseIsoMs(pInfo?.weeklyResetTime);
    windowBoundsByPool.set(pk, {
      start5hMs: reset5hMs > 0 ? reset5hMs - LEDGER_FIVE_HOUR_MS : 0,
      end5hMs: reset5hMs > 0 ? Math.max(nowMs, reset5hMs) : nowMs,
      startWkMs: resetWkMs > 0 ? resetWkMs - LEDGER_SEVEN_DAY_MS : 0,
      endWkMs: resetWkMs > 0 ? Math.max(nowMs, resetWkMs) : nowMs,
    });
  }

  // 1. 全量扫描当前账号所有根会话（已归并子代理）在各配额池中的工作量与当前活跃会话分池消耗
  const normalizedQuotaAccount =
    currentAccountName === null ? null : ledgerNormalizeOwnerAccount(currentAccountName);
  const entries = Array.isArray(accountConversationEntries) ? accountConversationEntries : [];
  const poolStatsByConv = new Map();
  let activeUnknownPoolCalls = 0;
  let activeUnknownPoolTokens = 0;

  for (const entry of entries) {
    const cidLower = String(entry?.cascadeId || '').toLowerCase();
    if (!cidLower) continue;
    const entryOwner = ledgerNormalizeOwnerAccount(entry.accountName);
    let convMap = poolStatsByConv.get(cidLower);
    if (!convMap) {
      convMap = new Map();
      poolStatsByConv.set(cidLower, convMap);
    }

    for (const st of entry.steps || []) {
      if (!st || typeof st !== 'object') continue;
      const stepOwner = ledgerNormalizeOwnerAccount(st.accountName) || entryOwner;
      const includeInQuotaPools =
        normalizedQuotaAccount === null
          ? false
          : normalizedQuotaAccount === ''
            ? true
            : stepOwner === normalizedQuotaAccount;
      if (!includeInQuotaPools) continue;

      const inTok = ledgerSafeTok(st.inputTokens);
      const cacheTok = ledgerSafeTok(st.cacheReadTokens);
      const outTok = ledgerSafeTok(st.outputTokens);
      const stepTotalTokens = inTok + cacheTok + outTok;

      const pk = resolveStepQuotaPoolKey(st, dynamicModelMap, quotaPoolsMap, resolveStepModel);
      if (!pk) {
        if (cidLower === activeLower) {
          activeUnknownPoolCalls += 1;
          activeUnknownPoolTokens += stepTotalTokens;
        }
        continue;
      }

      const mInfo =
        typeof resolveStepModel === 'function'
          ? resolveStepModel(st)
          : resolveModelInfo(
              st.modelKey,
              dynamicModelMap,
              st.apiProvider,
              st.modelDisplayName,
              st.responseModel,
              st.createdAtMs || st.createdAt || 0
            );
      const stepCost = computeStepCost(st, mInfo.pricing);
      const resolvedCost = Number.isFinite(stepCost) ? stepCost : 0;
      const workWeight =
        Number.isFinite(stepCost) && stepCost > 0
          ? stepCost
          : Math.max(0.0001, (inTok * 2 + cacheTok * 0.2 + outTok * 10) / 1_000_000);
      const tMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;

      let acc = convMap.get(pk);
      if (!acc) {
        acc = ledgerCreateEmptyPoolAcc();
        convMap.set(pk, acc);
      }
      acc.calls += 1;
      acc.inputTokens += inTok;
      acc.cacheReadTokens += cacheTok;
      acc.outputTokens += outTok;
      acc.totalTokens += stepTotalTokens;
      acc.costUsd += resolvedCost;
      if (stepCost === null) acc.unpricedCalls += 1;
      acc.weightedWork += workWeight;
      if (tMs > acc.lastStepMs) acc.lastStepMs = tMs;

      const bounds = windowBoundsByPool.get(pk);
      if (bounds && tMs > 0) {
        if (bounds.start5hMs > 0 && tMs >= bounds.start5hMs && tMs <= bounds.end5hMs + 60_000) {
          acc.win5h.calls += 1;
          acc.win5h.tokens += stepTotalTokens;
          acc.win5h.costUsd += resolvedCost;
          acc.win5h.weightedWork += workWeight;
        }
        if (bounds.startWkMs > 0 && tMs >= bounds.startWkMs && tMs <= bounds.endWkMs + 60_000) {
          acc.winWeekly.calls += 1;
          acc.winWeekly.tokens += stepTotalTokens;
          acc.winWeekly.costUsd += resolvedCost;
          acc.winWeekly.weightedWork += workWeight;
        }
      }
    }
  }

  // 2. 仅当官方配额池存在有效实时数据且未失败时，运行实时差值追踪与归因
  const hasAnyAvailablePool = Array.from(quotaPoolsMap.values()).some(
    (p) => Boolean(p?.isAvailable) && (Boolean(p?.has5h) || Boolean(p?.hasWeekly))
  );
  const canInspectLiveQuotas = hasAnyAvailablePool && !officialQuotaInfo?.refreshFailed;
  const isFreshQuotaResponse = canInspectLiveQuotas && officialQuotaInfo?.fromCache === false;

  const accountKey = normalizedQuotaAccount || '__default__';
  const effEndpointId = String(endpointId || endpoint?.id || LOCAL_ENDPOINT_ID).trim() || LOCAL_ENDPOINT_ID;
  const scopeKey =
    effEndpointId === LOCAL_ENDPOINT_ID ? accountKey : `${effEndpointId}::${accountKey}`;

  const ledger = canInspectLiveQuotas ? ledgerGetOrLoadQuotaLedger() : null;
  const acctState = ledger ? ledgerEnsureAccountState(ledger, scopeKey, nowMs) : null;
  let ledgerDirty = false;

  if (acctState && canInspectLiveQuotas) {
    const appendPendingForWindow = (winKey, pk, cid, deltaSteps, deltaWork, lastStepMs) => {
      if (!acctState.pendingByWindow[winKey][pk]) {
        acctState.pendingByWindow[winKey][pk] = {};
      }
      const curP = acctState.pendingByWindow[winKey][pk][cid] || {
        weight: 0,
        stepsAdded: 0,
        lastStepMs: 0,
        updatedAtMs: nowMs,
      };
      curP.weight += deltaWork;
      curP.stepsAdded += deltaSteps;
      curP.lastStepMs = Math.max(curP.lastStepMs, lastStepMs || nowMs);
      curP.updatedAtMs = nowMs;
      acctState.pendingByWindow[winKey][pk][cid] = curP;
    };

    for (const [pk, poolInfo] of quotaPoolsMap.entries()) {
      if (!poolInfo?.isAvailable) continue;
      if (!acctState.pendingByWindow['5h'][pk]) acctState.pendingByWindow['5h'][pk] = {};
      if (!acctState.pendingByWindow.weekly[pk]) acctState.pendingByWindow.weekly[pk] = {};

      const prevSnap = acctState.snapshots[pk];
      if (!prevSnap) {
        // 首次建基线：记录全局配额起点及现有会话步骤基线，绝不把历史累计误算为瞬时新增
        acctState.snapshots[pk] = {
          used5hPct: poolInfo.has5h ? poolInfo.usedPct : null,
          reset5hTime: poolInfo.has5h ? poolInfo.resetTime || '' : '',
          usedWeeklyPct: poolInfo.hasWeekly ? poolInfo.weeklyUsedPct : null,
          resetWeeklyTime: poolInfo.hasWeekly ? poolInfo.weeklyResetTime || '' : '',
          updatedAtMs: nowMs,
        };
        for (const [cid, convMap] of poolStatsByConv.entries()) {
          const pStats = convMap.get(pk);
          if (!pStats || pStats.calls <= 0) continue;
          if (!acctState.convWorkBaseline[cid]) acctState.convWorkBaseline[cid] = {};
          acctState.convWorkBaseline[cid][pk] = {
            stepCount: pStats.calls,
            weightedWork: pStats.weightedWork,
          };
        }
        ledgerDirty = true;
        continue;
      }

      // 检测自上次基线以来每个根会话在该池产生的新步骤工作量
      for (const [cid, convMap] of poolStatsByConv.entries()) {
        const pStats = convMap.get(pk);
        if (!pStats || pStats.calls <= 0) continue;
        if (!acctState.convWorkBaseline[cid]) acctState.convWorkBaseline[cid] = {};
        const prevB = acctState.convWorkBaseline[cid][pk];
        if (!prevB) {
          const isPostTrackingStep =
            pStats.lastStepMs >= acctState.startedTrackingAtMs - 15_000 ||
            (pStats.lastStepMs > 0 && nowMs - pStats.lastStepMs <= 120_000);
          if (isPostTrackingStep) {
            if (poolInfo.has5h) {
              appendPendingForWindow('5h', pk, cid, pStats.calls, pStats.weightedWork, pStats.lastStepMs);
            }
            if (poolInfo.hasWeekly) {
              appendPendingForWindow('weekly', pk, cid, pStats.calls, pStats.weightedWork, pStats.lastStepMs);
            }
          }
          acctState.convWorkBaseline[cid][pk] = {
            stepCount: pStats.calls,
            weightedWork: pStats.weightedWork,
          };
          ledgerDirty = true;
        } else if (
          pStats.calls > prevB.stepCount ||
          pStats.weightedWork > prevB.weightedWork + 1e-6
        ) {
          const dSteps = Math.max(0, pStats.calls - prevB.stepCount);
          const dWork = Math.max(0.0001, pStats.weightedWork - prevB.weightedWork);
          if (poolInfo.has5h) {
            appendPendingForWindow('5h', pk, cid, dSteps, dWork, pStats.lastStepMs);
          }
          if (poolInfo.hasWeekly) {
            appendPendingForWindow('weekly', pk, cid, dSteps, dWork, pStats.lastStepMs);
          }
          acctState.convWorkBaseline[cid][pk] = {
            stepCount: pStats.calls,
            weightedWork: pStats.weightedWork,
          };
          ledgerDirty = true;
        }
      }

      if (!isFreshQuotaResponse) {
        continue;
      }

      const processWindowDelta = (winKey) => {
        const is5h = winKey === '5h';
        const hasWin = is5h ? Boolean(poolInfo.has5h) : Boolean(poolInfo.hasWeekly);
        const currUsed = is5h ? poolInfo.usedPct : poolInfo.weeklyUsedPct;
        if (!hasWin || currUsed == null || !Number.isFinite(Number(currUsed))) return;

        const currUsedNum = Math.max(0, Number(currUsed));
        const currReset = (is5h ? poolInfo.resetTime : poolInfo.weeklyResetTime) || '';
        const prevUsedRaw = is5h ? prevSnap.used5hPct : prevSnap.usedWeeklyPct;
        const prevReset = (is5h ? prevSnap.reset5hTime : prevSnap.resetWeeklyTime) || '';
        const snapUsedField = is5h ? 'used5hPct' : 'usedWeeklyPct';
        const snapResetField = is5h ? 'reset5hTime' : 'resetWeeklyTime';
        const subKey = is5h ? 'w5h' : 'wWeekly';

        const winQueue = acctState.pendingByWindow[winKey][pk] || {};

        // 过期未触发配额波动的 pendingWork 记为当期零扣减已观察
        for (const [cid, pEntry] of Object.entries(winQueue)) {
          if (nowMs - (pEntry?.updatedAtMs || 0) > LEDGER_PENDING_WORK_TTL_MS) {
            const wRec = ledgerEnsureSessionWindowRecord(acctState, cid, pk, winKey, currReset);
            if (ledgerIsWindowRecordStale(wRec.resetTime, currReset, nowMs)) {
              acctState.sessions[cid][pk][subKey] = ledgerCreateEmptyWindowRecord(currReset);
            }
            const curRec = acctState.sessions[cid][pk][subKey];
            if (!curRec.resetTime && currReset) curRec.resetTime = currReset;
            curRec.settledZeroWinSteps =
              Number(curRec.settledZeroWinSteps || 0) + Number(pEntry.stepsAdded || 0);
            curRec.settledZeroWinWork =
              Number(curRec.settledZeroWinWork || 0) + Number(pEntry.weight || 0);
            delete winQueue[cid];
            ledgerDirty = true;
          }
        }

        const prevResetMs = parseIsoMs(prevReset);
        const currResetMs = parseIsoMs(currReset);
        const resetByTimeAdvance =
          prevResetMs > 0 && currResetMs > prevResetMs + LEDGER_RESET_SHIFT_TOLERANCE_MS;
        const resetByPrevExpired =
          prevResetMs > 0 &&
          nowMs >= prevResetMs + LEDGER_WINDOW_EXPIRED_GRACE_MS &&
          (!currResetMs ||
            currResetMs > prevResetMs + LEDGER_RESET_SHIFT_TOLERANCE_MS ||
            currUsedNum <= Number(prevUsedRaw ?? 0));
        const resetByDropToZero =
          prevUsedRaw != null &&
          Number(prevUsedRaw) >= 1 &&
          currUsedNum === 0 &&
          (currResetMs === 0 ||
            prevResetMs === 0 ||
            currResetMs > prevResetMs + LEDGER_RESET_SHIFT_TOLERANCE_MS ||
            nowMs >= prevResetMs - 5 * 60_000);
        const didReset = resetByTimeAdvance || resetByPrevExpired || resetByDropToZero;

        if (didReset) {
          // 换周期重置：彻底清空该池下所有会话的对应窗口记录，防止上周期百分比残留
          for (const sPools of Object.values(acctState.sessions)) {
            if (sPools?.[pk]) {
              sPools[pk][subKey] = ledgerCreateEmptyWindowRecord(currReset);
            }
          }

          // 仅保留确实属于新周期的步骤权重，彻底抛弃旧周期残留 pendingWork
          const winDurMs = is5h ? LEDGER_FIVE_HOUR_MS : LEDGER_SEVEN_DAY_MS;
          const newWinStartMs =
            currResetMs > 0
              ? currResetMs - winDurMs
              : prevResetMs > 0
                ? prevResetMs
                : nowMs;
          const minStepMsForNewCycle = newWinStartMs - LEDGER_WINDOW_EXPIRED_GRACE_MS;

          const newCyclePending = [];
          for (const [cid, pEntry] of Object.entries(winQueue)) {
            const pStepMs = Number(pEntry?.lastStepMs || 0);
            if (pStepMs >= minStepMsForNewCycle) {
              newCyclePending.push([cid, pEntry]);
            }
          }
          const newCycleWeight = newCyclePending.reduce(
            (sum, [, p]) => sum + Math.max(0, Number(p?.weight || 0)),
            0
          );

          if (currUsedNum > 0 && newCycleWeight > 0) {
            for (const [cid, pEntry] of newCyclePending) {
              const wRec = ledgerEnsureSessionWindowRecord(acctState, cid, pk, winKey, currReset);
              const share = +(currUsedNum * (pEntry.weight / newCycleWeight)).toFixed(3);
              wRec.observedWinPct = +(Number(wRec.observedWinPct || 0) + share).toFixed(3);
              wRec.resetTime = currReset;
              wRec.trackedWinSteps =
                Number(wRec.trackedWinSteps || 0) + Number(pEntry.stepsAdded || 0);
              wRec.trackedWinWork =
                Number(wRec.trackedWinWork || 0) + Number(pEntry.weight || 0);
            }
          }
          acctState.pendingByWindow[winKey][pk] = {};
          prevSnap[snapUsedField] = currUsedNum;
          prevSnap[snapResetField] = currReset;
          prevSnap.updatedAtMs = nowMs;
          ledgerDirty = true;
          return;
        }

        const pendingEntries = Object.entries(winQueue);
        const totalPendingWeight = pendingEntries.reduce(
          (sum, [, p]) => sum + Math.max(0, Number(p?.weight || 0)),
          0
        );

        if (prevUsedRaw != null && Number.isFinite(Number(prevUsedRaw))) {
          const deltaPct = +(currUsedNum - Number(prevUsedRaw)).toFixed(2);
          if (deltaPct > 0) {
            if (totalPendingWeight > 0) {
              for (const [cid, pEntry] of pendingEntries) {
                let wRec = ledgerEnsureSessionWindowRecord(acctState, cid, pk, winKey, currReset);
                if (ledgerIsWindowRecordStale(wRec.resetTime, currReset, nowMs)) {
                  acctState.sessions[cid][pk][subKey] = ledgerCreateEmptyWindowRecord(currReset);
                  wRec = acctState.sessions[cid][pk][subKey];
                }
                const share = +(deltaPct * (pEntry.weight / totalPendingWeight)).toFixed(3);
                wRec.observedWinPct = +(Number(wRec.observedWinPct || 0) + share).toFixed(3);
                if (currReset) wRec.resetTime = currReset;
                wRec.trackedWinSteps =
                  Number(wRec.trackedWinSteps || 0) + Number(pEntry.stepsAdded || 0);
                wRec.trackedWinWork =
                  Number(wRec.trackedWinWork || 0) + Number(pEntry.weight || 0);
              }
              acctState.pendingByWindow[winKey][pk] = {};
            }
            prevSnap[snapUsedField] = currUsedNum;
            if (currReset) prevSnap[snapResetField] = currReset;
            prevSnap.updatedAtMs = nowMs;
            ledgerDirty = true;
          } else if (deltaPct < -0.5) {
            // 同周期租约退还/回调：不清零周期实测记录，先清理过期条目，再对超额部分按比例收敛至 <= currUsedNum
            let sumCurrentWinPct = 0;
            const activeRecords = [];
            for (const sPools of Object.values(acctState.sessions)) {
              if (!sPools?.[pk]?.[subKey]) continue;
              const rec = sPools[pk][subKey];
              if (ledgerIsWindowRecordStale(rec.resetTime, currReset, nowMs)) {
                sPools[pk][subKey] = ledgerCreateEmptyWindowRecord(currReset);
                continue;
              }
              const val = Math.max(0, Number(rec.observedWinPct || 0));
              if (val > 0) {
                sumCurrentWinPct += val;
                activeRecords.push(rec);
              }
            }
            if (currUsedNum <= 0) {
              for (const rec of activeRecords) rec.observedWinPct = 0;
            } else if (sumCurrentWinPct > currUsedNum && sumCurrentWinPct > 0) {
              const scale = currUsedNum / sumCurrentWinPct;
              for (const rec of activeRecords) {
                rec.observedWinPct = +(Number(rec.observedWinPct || 0) * scale).toFixed(3);
              }
            }
            prevSnap[snapUsedField] = currUsedNum;
            if (currReset) prevSnap[snapResetField] = currReset;
            prevSnap.updatedAtMs = nowMs;
            ledgerDirty = true;
          } else if (currReset && currReset !== prevReset) {
            prevSnap[snapResetField] = currReset;
            ledgerDirty = true;
          }
        } else {
          prevSnap[snapUsedField] = currUsedNum;
          prevSnap[snapResetField] = currReset;
          prevSnap.updatedAtMs = nowMs;
          ledgerDirty = true;
        }
      };

      processWindowDelta('5h');
      processWindowDelta('weekly');
    }

    if (ledgerDirty) {
      saveJson(SESSION_QUOTA_LEDGER_FILE, ledger);
    }
  }

  // 3. 组装当前活跃会话（含子代理）在各已使用配额分组中的消耗明细（严格当期窗口口径）
  const activeConvPoolMap = poolStatsByConv.get(activeLower) || new Map();
  const usedPools = [];
  let grandTotalCalls = 0;
  let grandTotalTokens = 0;
  let grandTotalCostUsd = 0;
  let grandUnpricedCalls = 0;

  const sortedPoolKeys = Array.from(activeConvPoolMap.keys()).sort((a, b) => {
    const ia = POOL_PRIORITY_ORDER.indexOf(a);
    const ib = POOL_PRIORITY_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return String(a).localeCompare(String(b));
  });

  const buildWindowMetrics = (pk, poolInfo, activeStats, winKey) => {
    const is5h = winKey === '5h';
    const hasWindow = is5h ? Boolean(poolInfo?.has5h) : Boolean(poolInfo?.hasWeekly);
    const winStats = is5h ? activeStats.win5h : activeStats.winWeekly;
    if (!hasWindow) {
      return {
        usedPct: null,
        observedPct: 0,
        estimatedPct: 0,
        source: 'none',
        windowCalls: winStats.calls,
        windowTokens: winStats.tokens,
        windowCostUsd: ledgerRoundCostVal(winStats.costUsd),
      };
    }

    const poolGlobalUsedRaw = is5h ? poolInfo?.usedPct : poolInfo?.weeklyUsedPct;
    const poolGlobalUsed =
      poolGlobalUsedRaw != null && Number.isFinite(Number(poolGlobalUsedRaw))
        ? Math.max(0, Number(poolGlobalUsedRaw))
        : null;
    const currReset = (is5h ? poolInfo?.resetTime : poolInfo?.weeklyResetTime) || '';
    const bounds = windowBoundsByPool.get(pk);
    const winStartMs = is5h ? bounds?.start5hMs || 0 : bounds?.startWkMs || 0;
    const subKey = is5h ? 'w5h' : 'wWeekly';

    // 读侧双保险：若台账窗口记录已过期或与当前周期锚点不匹配，直接视为当期归零
    const rawSessRec = acctState?.sessions?.[activeLower]?.[pk]?.[subKey] || null;
    const sessRec =
      rawSessRec && !ledgerIsWindowRecordStale(rawSessRec.resetTime, currReset, nowMs)
        ? rawSessRec
        : null;

    const rawPending = acctState?.pendingByWindow?.[winKey]?.[pk]?.[activeLower] || null;
    const pendingEntry =
      rawPending &&
      (winStartMs <= 0 || Number(rawPending.lastStepMs || 0) >= winStartMs - LEDGER_WINDOW_EXPIRED_GRACE_MS)
        ? rawPending
        : null;

    // 硬不变量：官方当期全局已用为 0% 时，当前会话当期已用必定为 0.0%
    if (poolGlobalUsed === 0) {
      return {
        usedPct: 0,
        observedPct: 0,
        estimatedPct: 0,
        source: 'observed',
        windowCalls: winStats.calls,
        windowTokens: winStats.tokens,
        windowCostUsd: ledgerRoundCostVal(winStats.costUsd),
      };
    }

    const rawObsWin = Math.max(0, Number(sessRec?.observedWinPct || 0));
    const cappedObsWin =
      poolGlobalUsed !== null ? Math.min(poolGlobalUsed, rawObsWin) : rawObsWin;
    const obsWin = +cappedObsWin.toFixed(1);

    // 若本会话在当前重置周期内无任何调用且无当期观测值，当期已用严格为 0.0%
    if (winStats.calls <= 0 && obsWin === 0) {
      return {
        usedPct: 0,
        observedPct: 0,
        estimatedPct: 0,
        source: 'observed',
        windowCalls: 0,
        windowTokens: 0,
        windowCostUsd: 0,
      };
    }

    const trackedCoverageCount =
      Number(sessRec?.trackedWinSteps || 0) +
      Number(sessRec?.settledZeroWinSteps || 0) +
      Number(pendingEntry?.stepsAdded || 0);
    const isFullyObserved =
      Boolean(acctState) && winStats.calls > 0 && trackedCoverageCount >= winStats.calls;

    if (isFullyObserved) {
      return {
        usedPct: obsWin,
        observedPct: obsWin,
        estimatedPct: 0,
        source: 'observed',
        windowCalls: winStats.calls,
        windowTokens: winStats.tokens,
        windowCostUsd: ledgerRoundCostVal(winStats.costUsd),
      };
    }

    if (poolGlobalUsed === null || winStats.calls <= 0 || winStats.weightedWork <= 0) {
      return {
        usedPct: obsWin > 0 ? obsWin : null,
        observedPct: obsWin,
        estimatedPct: 0,
        source: obsWin > 0 ? 'observed' : 'untracked',
        windowCalls: winStats.calls,
        windowTokens: winStats.tokens,
        windowCostUsd: ledgerRoundCostVal(winStats.costUsd),
      };
    }

    const sessTrackedWork =
      Number(sessRec?.trackedWinWork || 0) +
      Number(sessRec?.settledZeroWinWork || 0) +
      Number(pendingEntry?.weight || 0);
    const activeUntrackedWinWork = Math.max(0, winStats.weightedWork - sessTrackedWork);

    let sumAllObservedWinPct = 0;
    let sumAllUntrackedWinWork = 0;
    for (const [cid, convMap] of poolStatsByConv.entries()) {
      const cStats = convMap.get(pk);
      if (!cStats) continue;
      const cWin = is5h ? cStats.win5h : cStats.winWeekly;
      const rawCRec = acctState?.sessions?.[cid]?.[pk]?.[subKey] || null;
      const cRec =
        rawCRec && !ledgerIsWindowRecordStale(rawCRec.resetTime, currReset, nowMs) ? rawCRec : null;
      const rawCPending = acctState?.pendingByWindow?.[winKey]?.[pk]?.[cid] || null;
      const cPending =
        rawCPending &&
        (winStartMs <= 0 || Number(rawCPending.lastStepMs || 0) >= winStartMs - LEDGER_WINDOW_EXPIRED_GRACE_MS)
          ? rawCPending
          : null;

      if (cRec) {
        sumAllObservedWinPct += Math.max(0, Number(cRec.observedWinPct || 0));
      }

      if (cWin.weightedWork > 0) {
        const cCoveredWork =
          Number(cRec?.trackedWinWork || 0) +
          Number(cRec?.settledZeroWinWork || 0) +
          Number(cPending?.weight || 0);
        sumAllUntrackedWinWork += Math.max(0, cWin.weightedWork - cCoveredWork);
      }
    }

    const remainingUnattributed = Math.max(0, poolGlobalUsed - sumAllObservedWinPct);
    const rawEstPct =
      sumAllUntrackedWinWork > 0 && activeUntrackedWinWork > 0
        ? remainingUnattributed * (activeUntrackedWinWork / sumAllUntrackedWinWork)
        : 0;
    const estPct = +Math.min(Math.max(0, poolGlobalUsed - obsWin), rawEstPct).toFixed(1);
    const combinedPct = +Math.min(poolGlobalUsed, obsWin + estPct).toFixed(1);
    const source =
      obsWin > 0 && estPct > 0
        ? 'mixed'
        : estPct > 0
          ? 'estimated'
          : obsWin > 0
            ? 'observed'
            : 'untracked';

    return {
      usedPct: combinedPct,
      observedPct: obsWin,
      estimatedPct: estPct,
      source,
      windowCalls: winStats.calls,
      windowTokens: winStats.tokens,
      windowCostUsd: ledgerRoundCostVal(winStats.costUsd),
    };
  };

  for (const pk of sortedPoolKeys) {
    const pStats = activeConvPoolMap.get(pk);
    if (!pStats || pStats.calls <= 0) continue;

    const poolInfo = quotaPoolsMap.get(pk) || null;
    const poolLabel =
      poolInfo?.poolLabel ||
      (pk === 'Argon' ? 'Gemini 4 Argon' : pk === 'Carbon' ? 'Gemini 4 Carbon' : pk);

    const w5h = buildWindowMetrics(pk, poolInfo, pStats, '5h');
    const wWk = buildWindowMetrics(pk, poolInfo, pStats, 'weekly');

    grandTotalCalls += pStats.calls;
    grandTotalTokens += pStats.totalTokens;
    grandTotalCostUsd += pStats.costUsd;
    grandUnpricedCalls += pStats.unpricedCalls;

    usedPools.push({
      poolKey: pk,
      poolLabel,
      family: pk,
      calls: pStats.calls,
      inputTokens: pStats.inputTokens,
      cacheReadTokens: pStats.cacheReadTokens,
      outputTokens: pStats.outputTokens,
      totalTokens: pStats.totalTokens,
      costUsd: ledgerRoundCostVal(pStats.costUsd),
      unpricedCalls: pStats.unpricedCalls,
      has5h: Boolean(poolInfo?.has5h),
      hasWeekly: Boolean(poolInfo?.hasWeekly),
      used5hPct: w5h.usedPct,
      observed5hPct: w5h.observedPct,
      estimated5hPct: w5h.estimatedPct,
      source5h: w5h.source,
      win5hTokens: w5h.windowTokens,
      win5hCostUsd: w5h.windowCostUsd,
      win5hCalls: w5h.windowCalls,
      usedWeeklyPct: wWk.usedPct,
      observedWeeklyPct: wWk.observedPct,
      estimatedWeeklyPct: wWk.estimatedPct,
      sourceWeekly: wWk.source,
      winWeeklyTokens: wWk.windowTokens,
      winWeeklyCostUsd: wWk.windowCostUsd,
      winWeeklyCalls: wWk.windowCalls,
    });
  }

  for (const p of usedPools) {
    p.shareOfSessionTokensPct =
      grandTotalTokens > 0 ? +((p.totalTokens / grandTotalTokens) * 100).toFixed(1) : 0;
  }

  return {
    cascadeId: activeCascadeId || null,
    pools: usedPools,
    totalCalls: grandTotalCalls,
    totalTokens: grandTotalTokens,
    totalCostUsd: ledgerRoundCostVal(grandTotalCostUsd),
    unpricedCalls: grandUnpricedCalls,
    unknownPoolCalls: activeUnknownPoolCalls,
    unknownPoolTokens: activeUnknownPoolTokens,
  };
}
