/** @fileoverview 用量来源收集、排名与按端点复用的弱引用快照。 */

import {
  accumulateStepIntoModelMap,
  finalizeModelBreakdownMap,
  resolveStepQuotaBillingMs,
} from './calculation.mjs';
import { decodeWorkspaceFileUriToPath } from '../../shared/workspace-uri.mjs';
import { getEndpointCacheStore } from '../upstream/endpoints.mjs';
import { loadExternalDeepStatsCache } from '../sources/external-stats.mjs';

export const MAX_USAGE_SNAPSHOT_ENDPOINTS = 8;
export const lastUsageSnapshotsByEndpoint = new Map();
export let usageSnapshotRevisionSeq = 0;
const stepsTimeBoundsCache = new WeakMap();
export const USAGE_SOURCE_LABELS = {
  standalone: 'Antigravity App',
  ide: 'Antigravity IDE',
  cli: 'Antigravity CLI',
  ssh: 'Antigravity SSH',
};

export function clearUsageAggregatorMemo(endpointId = null) {
  if (endpointId) {
    lastUsageSnapshotsByEndpoint.delete(String(endpointId));
  } else {
    lastUsageSnapshotsByEndpoint.clear();
  }
  usageSnapshotRevisionSeq += 1;
}

export function getStepsTimeBounds(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { minMs: Infinity, maxMs: 0 };
  }
  const cached = stepsTimeBoundsCache.get(steps);
  if (cached) return cached;
  let minMs = Infinity;
  let maxMs = 0;
  for (let i = 0; i < steps.length; i++) {
    const tMs = Number(steps[i]?.createdAtMs);
    if (tMs > 0) {
      if (tMs < minMs) minMs = tMs;
      if (tMs > maxMs) maxMs = tMs;
    }
  }
  const bounds = { minMs, maxMs };
  stepsTimeBoundsCache.set(steps, bounds);
  return bounds;
}

export function collectUsageEntriesToAggregate(familySet, endpoint = null) {
  const isRemote = Boolean(endpoint && endpoint.isRemote);
  const cacheStore = getEndpointCacheStore(endpoint);

  // 构建大小写归一化的内存缓存与跨端深层缓存索引，彻底杜绝 `${appSource}:${cascadeId}` 键不匹配导致的双倍重复计费
  const allLiveByLower = new Map();
  for (const [rawId, entry] of cacheStore.listCachedTrajectoryEntries({ shared: true })) {
    const cidLower = String(rawId || '').toLowerCase();
    if (!cidLower || !entry || typeof entry !== 'object') continue;
    const prev = allLiveByLower.get(cidLower);
    if (!prev || (entry.steps?.length || 0) > (prev.steps?.length || 0)) {
      allLiveByLower.set(cidLower, entry);
    }
  }

  const externalConvos = isRemote
    ? new Map()
    : loadExternalDeepStatsCache({ coveredByLive: allLiveByLower });

  const externalByCid = new Map();
  for (const ext of externalConvos.values()) {
    const extCidLower = String(ext?.cascadeId || '').toLowerCase();
    if (!extCidLower) continue;
    const prevExt = externalByCid.get(extCidLower);
    if (!prevExt || (ext.steps?.length || 0) > (prevExt.steps?.length || 0)) {
      externalByCid.set(extCidLower, ext);
    }
  }

  const allEntriesToAggregate = [];

  for (const [cidLower, entry] of allLiveByLower.entries()) {
    const extMatch = externalByCid.get(cidLower);
    if (extMatch && (extMatch.steps?.length || 0) > (entry?.steps?.length || 0)) {
      continue;
    }
    const groupCascadeId = String(
      entry?.rootConversationId || entry?.parentConversationId || cidLower
    ).toLowerCase();
    const rootLive = allLiveByLower.get(groupCascadeId);
    const entryTitle = String(
      rootLive?.title || entry?.title || extMatch?.title || ''
    ).trim();
    const entryWorkspaceUri = String(
      rootLive?.workspaceUri || entry?.workspaceUri || extMatch?.workspaceUri || ''
    ).trim();
    allEntriesToAggregate.push({
      cascadeId: groupCascadeId,
      title: entryTitle,
      appSource: isRemote ? 'ssh' : entry?.appSource || 'standalone',
      accountName: entry?.accountName || extMatch?.accountName || '',
      workspaceUri: entryWorkspaceUri,
      steps: entry?.steps || [],
      accountingRev: Number(entry?._accountingRev || 0),
      isCurrentConv: familySet.has(cidLower),
    });
  }

  for (const [extCidLower, ext] of externalByCid.entries()) {
    const liveEntry = allLiveByLower.get(extCidLower);
    if (liveEntry && (liveEntry.steps?.length || 0) >= (ext.steps?.length || 0)) {
      continue;
    }
    allEntriesToAggregate.push({
      cascadeId: extCidLower,
      title: String(ext.title || liveEntry?.title || '').trim(),
      appSource: ext.appSource || 'ide',
      accountName: ext.accountName || liveEntry?.accountName || '',
      workspaceUri: String(ext.workspaceUri || liveEntry?.workspaceUri || '').trim(),
      steps: ext.steps || [],
      isCurrentConv: familySet.has(extCidLower),
    });
  }

  return allEntriesToAggregate;
}

export const MAX_TOP_CONVERSATIONS_LIMIT = 10;
const MAX_TOP_WORKSPACES_LIMIT = 12;
const UNBOUND_WORKSPACE_KEY = '__unbound__';

/**
 * 将 `file://` URI 或本地文件系统路径归一化为稳定的工作区聚合键、项目短名及可读路径。
 *
 * @param {string} rawUri
 * @returns {{ workspaceKey: string, label: string, workspacePath: string }|null}
 */
export function normalizeWorkspaceBucket(rawUri) {
  const decoded = decodeWorkspaceFileUriToPath(rawUri);
  if (!decoded) return null;
  const parts = decoded.split('/').filter(Boolean);
  const label = parts.length > 0 ? parts[parts.length - 1] : decoded;
  return {
    workspaceKey: decoded.toLowerCase(),
    label,
    workspacePath: decoded,
  };
}

export function accumulateStepIntoWorkspaceMap(
  perWorkspaceMap,
  entry,
  norm,
  stepUsage,
  tMs,
  st = null,
  mInfo = null,
  stepCost = null
) {
  const key = norm ? norm.workspaceKey : UNBOUND_WORKSPACE_KEY;
  let acc = perWorkspaceMap.get(key);
  if (!acc) {
    acc = {
      workspaceKey: key,
      label: norm ? norm.label : '',
      workspacePath: norm ? norm.workspacePath : '',
      isUnbound: !norm,
      sessionIds: new Set(),
      calls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      responseTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      unpricedCalls: 0,
      lastTimestampMs: 0,
      latestCascadeId: '',
      perModelStats: new Map(),
    };
    perWorkspaceMap.set(key, acc);
  }
  const cid = String(entry?.cascadeId || '').trim();
  if (cid) acc.sessionIds.add(cid);
  acc.calls += 1;
  acc.inputTokens += stepUsage.inTok;
  acc.cacheReadTokens += stepUsage.cacheTok;
  acc.responseTokens += stepUsage.respTok;
  acc.thinkingTokens += stepUsage.thinkTok;
  acc.totalTokens += stepUsage.stepTotalTokens;
  acc.costUsd += stepUsage.resolvedCost;
  acc.unpricedCalls += stepUsage.unpriced;
  if (tMs >= acc.lastTimestampMs) {
    acc.lastTimestampMs = tMs;
    if (cid) acc.latestCascadeId = cid;
  }
  if (st && mInfo) {
    accumulateStepIntoModelMap(acc.perModelStats, st, mInfo, stepCost);
  }
}

export function finalizeTopWorkspacesMap(perWorkspaceMap, maxItems = MAX_TOP_WORKSPACES_LIMIT) {
  let hasRealWorkspace = false;
  for (const w of perWorkspaceMap.values()) {
    if (!w.isUnbound && (w.totalTokens > 0 || w.calls > 0)) {
      hasRealWorkspace = true;
      break;
    }
  }
  if (!hasRealWorkspace) return [];
  return Array.from(perWorkspaceMap.values())
    .filter((w) => w.totalTokens > 0 || w.calls > 0)
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || b.calls - a.calls)
    .slice(0, maxItems)
    .map((w) => {
      const promptTokens = w.inputTokens + w.cacheReadTokens;
      return {
        workspaceKey: w.workspaceKey,
        label: w.label,
        workspacePath: w.workspacePath,
        isUnbound: w.isUnbound,
        sessionCount: w.sessionIds.size,
        calls: w.calls,
        inputTokens: w.inputTokens,
        cacheReadTokens: w.cacheReadTokens,
        responseTokens: w.responseTokens,
        thinkingTokens: w.thinkingTokens,
        totalTokens: w.totalTokens,
        costUsd: +w.costUsd.toFixed(6),
        unpricedCalls: w.unpricedCalls,
        cacheHitPct: promptTokens > 0 ? +((w.cacheReadTokens / promptTokens) * 100).toFixed(1) : 0,
        lastTimestampMs: w.lastTimestampMs,
        latestCascadeId: w.latestCascadeId,
        models: finalizeModelBreakdownMap(w.perModelStats),
      };
    });
}

export function accumulateStepIntoConversationMap(
  perConvMap,
  entry,
  srcKey,
  srcName,
  stepUsage,
  tMs,
  st = null,
  mInfo = null,
  stepCost = null
) {
  const cid = String(entry?.cascadeId || '').trim();
  if (!cid) return;
  let acc = perConvMap.get(cid);
  if (!acc) {
    acc = {
      cascadeId: cid,
      title: String(entry?.title || '').trim(),
      appSource: srcKey,
      sourceName: srcName,
      calls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      responseTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      unpricedCalls: 0,
      lastTimestampMs: 0,
      perModelStats: new Map(),
    };
    perConvMap.set(cid, acc);
  }
  if (!acc.title && entry?.title) {
    acc.title = String(entry.title).trim();
  }
  acc.calls += 1;
  acc.inputTokens += stepUsage.inTok;
  acc.cacheReadTokens += stepUsage.cacheTok;
  acc.responseTokens += stepUsage.respTok;
  acc.thinkingTokens += stepUsage.thinkTok;
  acc.totalTokens += stepUsage.stepTotalTokens;
  acc.costUsd += stepUsage.resolvedCost;
  acc.unpricedCalls += stepUsage.unpriced;
  if (tMs > acc.lastTimestampMs) {
    acc.lastTimestampMs = tMs;
  }
  if (st && mInfo) {
    accumulateStepIntoModelMap(acc.perModelStats, st, mInfo, stepCost);
  }
}

export function finalizeTopConversationsMap(
  perConvMap,
  maxItems = MAX_TOP_CONVERSATIONS_LIMIT,
  activeCascadeId = null
) {
  const valid = Array.from(perConvMap.values()).filter(
    (c) => c.totalTokens > 0 || c.calls > 0
  );
  if (valid.length === 0) return [];

  const byCost = [...valid]
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || b.calls - a.calls)
    .slice(0, maxItems);
  const byTokens = [...valid]
    .sort((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd || b.calls - a.calls)
    .slice(0, maxItems);
  const byRecent = [...valid]
    .sort(
      (a, b) =>
        (b.lastTimestampMs || 0) - (a.lastTimestampMs || 0) ||
        b.costUsd - a.costUsd ||
        b.totalTokens - a.totalTokens
    )
    .slice(0, maxItems);

  const activeLower = String(activeCascadeId || '').trim().toLowerCase();
  const activeEntry = activeLower
    ? valid.find((c) => String(c.cascadeId || '').toLowerCase() === activeLower) || null
    : null;

  const cap = Math.max(maxItems, 20);
  const selected = new Map();
  const addEntry = (c, force = false) => {
    if (!c) return;
    const key = String(c.cascadeId || '').toLowerCase();
    if (!key || selected.has(key)) return;
    if (!force && selected.size >= cap) return;
    selected.set(key, c);
  };

  if (activeEntry) addEntry(activeEntry, true);
  for (const c of byCost) addEntry(c);
  for (const c of byRecent) addEntry(c);
  for (const c of byTokens) addEntry(c);

  return Array.from(selected.values())
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || b.calls - a.calls)
    .map((c) => {
      const promptTokens = c.inputTokens + c.cacheReadTokens;
      return {
        cascadeId: c.cascadeId,
        title: c.title,
        appSource: c.appSource,
        sourceName: c.sourceName,
        calls: c.calls,
        inputTokens: c.inputTokens,
        cacheReadTokens: c.cacheReadTokens,
        responseTokens: c.responseTokens,
        thinkingTokens: c.thinkingTokens,
        totalTokens: c.totalTokens,
        costUsd: +c.costUsd.toFixed(6),
        unpricedCalls: c.unpricedCalls,
        cacheHitPct: promptTokens > 0 ? +((c.cacheReadTokens / promptTokens) * 100).toFixed(1) : 0,
        lastTimestampMs: c.lastTimestampMs,
        models: finalizeModelBreakdownMap(c.perModelStats),
      };
    });
}

export function snapshotUsageEntries(entries) {
  return entries.map(({ steps, accountingRev, cascadeId, appSource, accountName, workspaceUri }) => {
    const isStepArray = Array.isArray(steps);
    return {
      accountingRev,
      cascadeId,
      appSource,
      accountName,
      workspaceUri,
      stepsRef: isStepArray ? new WeakRef(steps) : null,
      stepsLength: isStepArray ? steps.length : null,
      steps: isStepArray ? null : steps,
    };
  });
}

export function sameUsageEntries(previous, current) {
  return previous.length === current.length && current.every((entry, index) => {
    const before = previous[index];
    const sameSteps =
      entry.steps === (before.stepsRef ? before.stepsRef.deref() : before.steps) ||
      (entry.accountingRev > 0 &&
        entry.accountingRev === before.accountingRev &&
        Array.isArray(entry.steps) &&
        entry.steps.length === before.stepsLength);
    return sameSteps && entry.cascadeId === before.cascadeId &&
      entry.appSource === before.appSource && entry.accountName === before.accountName &&
      entry.workspaceUri === before.workspaceUri;
  });
}

export function buildFamilySig(familySet) {
  if (!(familySet instanceof Set) || familySet.size === 0) return '';
  return Array.from(familySet).sort().join(',');
}

export function sortedUsageTimestamps(entries) {
  const dates = new Float64Array(entries.reduce((sum, entry) => sum + entry.steps.length, 0));
  let count = 0;
  for (const { steps } of entries) {
    for (const step of steps) {
      if (step?.isFailedAttemptStep) continue;
      const date = Number(step?.createdAtMs);
      if (date > 0) dates[count++] = date;
    }
  }
  return dates.subarray(0, count).sort();
}

function usageTimestampBoundary(dates, value, inclusive) {
  let start = 0;
  let end = dates.length;
  while (start < end) {
    const i = (start + end) >>> 1;
    if (dates[i] < value || (inclusive && dates[i] === value)) start = i + 1;
    else end = i;
  }
  return start;
}

export function sortedQuotaBillingTimestamps(entries, nowMs) {
  const dates = new Float64Array(entries.reduce((sum, entry) => sum + entry.steps.length, 0));
  let count = 0;
  for (const { steps } of entries) {
    for (let i = 0; i < steps.length; i++) {
      if (steps[i]?.isFailedAttemptStep) continue;
      const qMs = resolveStepQuotaBillingMs(steps[i], steps[i + 1] || null, nowMs);
      if (qMs > 0) dates[count++] = qMs;
    }
  }
  return dates.subarray(0, count).sort();
}

function isQuotaAnchoredWindowKey(key) {
  return key === '5h' || key === 'week' || key === 'cycle' || String(key || '').includes(':');
}

export function sameUsageWindows(previous, current, dates, quotaDates = dates) {
  return previous.length === current.length && current.every((window, index) => {
    const before = previous[index];
    const refDates = isQuotaAnchoredWindowKey(window.key) ? quotaDates : dates;
    return before.key === window.key && before.label === window.label &&
      (before.startMs === window.startMs ||
        usageTimestampBoundary(refDates, before.startMs, false) ===
          usageTimestampBoundary(refDates, window.startMs, false)) &&
      (before.endMs === window.endMs ||
        usageTimestampBoundary(refDates, before.endMs, true) ===
          usageTimestampBoundary(refDates, window.endMs, true));
  });
}


export function nextUsageSnapshotRevision() {
  return ++usageSnapshotRevisionSeq;
}
