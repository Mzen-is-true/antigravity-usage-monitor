/** @fileoverview 跨端 deepstats 读取与覆盖 Memo。 */

import { DEEP_STATS_CACHE_CANDIDATES, DEEP_STATS_COVERAGE_MEMO_FILE } from '../core/environment.mjs';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadJson, saveJson } from '../storage/cache/json-files.mjs';
import { PLACEHOLDER_MAP } from '../pricing/catalog.mjs';
import { formatGenericModelSlug, getBaseModelLabel } from '../pricing/model-pricing.mjs';

export const externalDeepStatsMemo = {
  sig: '',
  loaded: false,
  pruned: false,
  coveredPairs: null,
  convos: new Map(),
};

function isVirtualDeepStatsMemoPath(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/');
  return !norm || norm.startsWith('/test/') || norm.startsWith('/test-home/');
}

export function isDeepStatsCoveragePairsSatisfied(coveredPairs, coveredByLive) {
  if (!(coveredByLive instanceof Map) || !Array.isArray(coveredPairs)) return false;
  for (let i = 0; i < coveredPairs.length; i += 1) {
    const rec = coveredPairs[i];
    if (!Array.isArray(rec) || rec.length < 2) return false;
    const cid = rec[0];
    const minSteps = Number(rec[1]) || 0;
    const needsAcc = rec[2] === 1;
    const needsTitle = rec[3] === 1;
    const live = coveredByLive.get(cid);
    if (!live || (live.steps?.length || 0) < minSteps) return false;
    if (needsAcc && !live.accountName) return false;
    if (needsTitle && !live.title) return false;
  }
  return true;
}

function computeDeepStatsFilesSig(candidateList = DEEP_STATS_CACHE_CANDIDATES) {
  const sigParts = [];
  const existingFiles = [];
  for (const candidate of candidateList) {
    if (!existsSync(candidate)) continue;
    try {
      const st = statSync(candidate);
      sigParts.push(`${candidate}:${st.mtimeMs || 0}:${st.size || 0}`);
      existingFiles.push(candidate);
    } catch {
      // 忽略 stat 异常
    }
  }
  return { sig: sigParts.join('|'), existingFiles };
}

export function findCoveredPairMinSteps(coveredPairs, cidLower) {
  if (!Array.isArray(coveredPairs) || !cidLower) return -1;
  for (let i = 0; i < coveredPairs.length; i += 1) {
    const rec = coveredPairs[i];
    if (Array.isArray(rec) && rec[0] === cidLower) {
      return Number(rec[1]) || 0;
    }
  }
  return -1;
}

/**
 * 加载并解析跨端（IDE / Standalone / JetBrains）写入的 `.deep_stats_cache.json` 缓存。
 * 使用文件签名 (`mtimeMs + size`) 进行 Memoize；当传入 `coveredByLive`（常规聚合路径）时，
 * 自动剪枝已被本地 SQLite 账本完整覆盖的旧会话，并在 100% 覆盖时持久化轻量校验签名以避免下次冷启动整文件读入。
 * 当传入 `targetCascadeId` 时，仅解析目标单会话且不污染全局 `externalDeepStatsMemo`。
 *
 * @param {{ coveredByLive?: Map<string, object> | null, targetCascadeId?: string, candidates?: string[] | null }} [options={}]
 * @returns {Map<string, {cascadeId: string, appSource: string, accountName: string, title: string, lastModifiedMs: number, steps: object[]}>}
 */
export function loadExternalDeepStatsCache({
  coveredByLive = null,
  targetCascadeId = '',
  candidates = null,
} = {}) {
  const useCustomCandidates = Array.isArray(candidates);
  const candidateList = useCustomCandidates ? candidates : DEEP_STATS_CACHE_CANDIDATES;
  const { sig, existingFiles } = computeDeepStatsFilesSig(candidateList);
  if (existingFiles.length === 0) {
    return new Map();
  }
  const targetCidLower = String(targetCascadeId || '').trim().toLowerCase();
  const isSingleTargetLookup = Boolean(targetCidLower);
  const allowPrune = !useCustomCandidates && !isSingleTargetLookup && coveredByLive instanceof Map;

  if (
    !useCustomCandidates &&
    !isSingleTargetLookup &&
    externalDeepStatsMemo.sig === sig &&
    externalDeepStatsMemo.loaded
  ) {
    if (!externalDeepStatsMemo.pruned) {
      return externalDeepStatsMemo.convos;
    }
    if (
      allowPrune &&
      isDeepStatsCoveragePairsSatisfied(externalDeepStatsMemo.coveredPairs, coveredByLive)
    ) {
      return externalDeepStatsMemo.convos;
    }
  }

  // 常规聚合冷启动快路径：若上次已验证 100% 会话都被本地账本覆盖且本次逐条校验仍满足，直接跳过整文件 JSON 读取
  if (allowPrune && !isVirtualDeepStatsMemoPath(DEEP_STATS_COVERAGE_MEMO_FILE)) {
    const persisted = loadJson(DEEP_STATS_COVERAGE_MEMO_FILE, null);
    if (
      persisted &&
      persisted.version === 1 &&
      persisted.sig === sig &&
      Array.isArray(persisted.coveredPairs) &&
      isDeepStatsCoveragePairsSatisfied(persisted.coveredPairs, coveredByLive)
    ) {
      externalDeepStatsMemo.sig = sig;
      externalDeepStatsMemo.loaded = true;
      externalDeepStatsMemo.pruned = true;
      externalDeepStatsMemo.coveredPairs = persisted.coveredPairs;
      externalDeepStatsMemo.convos = new Map();
      return externalDeepStatsMemo.convos;
    }
  }

  const convos = new Map();
  const coveredPairs = allowPrune ? [] : null;
  const coveredMap = allowPrune ? new Map() : null;
  const runtimeDisplayMap = new Map();
  const extStringPool = new Map();
  const internExtStr = (val) => {
    if (typeof val !== 'string' || val.length === 0) return '';
    if (val.length > 96) return val;
    const hit = extStringPool.get(val);
    if (hit !== undefined) return hit;
    if (extStringPool.size >= 4096) extStringPool.clear();
    extStringPool.set(val, val);
    return val;
  };

  for (const filePath of existingFiles) {
    const raw = loadJson(filePath, null);
    if (!raw || typeof raw.perConvo !== 'object' || !raw.perConvo) continue;
    const fileAccountName = internExtStr(String(raw.accountName || raw.email || '').trim());

    for (const item of Object.values(raw.perConvo)) {
      for (const e of item?.entries || []) {
        const runtimeId = e?.modelRuntimeId;
        const model = e?.model;
        const needsRuntimeLabel = runtimeId && !runtimeDisplayMap.has(runtimeId);
        const needsModelLabel = model && !runtimeDisplayMap.has(model);
        if (!needsRuntimeLabel && !needsModelLabel) continue;
        const intrinsicDisplay =
          PLACEHOLDER_MAP[runtimeId]?.label ||
          formatGenericModelSlug(e?.modelCanonicalId || model);
        const isSessionDisplayAgg = /^session-display:/i.test(String(e?.modelAggregationId || ''));
        const usableDisplayHint =
          e?.modelDisplayName &&
          !(
            isSessionDisplayAgg &&
            intrinsicDisplay &&
            getBaseModelLabel(e.modelDisplayName) !== getBaseModelLabel(intrinsicDisplay)
          )
            ? e.modelDisplayName
            : '';
        const display =
          usableDisplayHint ||
          intrinsicDisplay ||
          formatGenericModelSlug(e?.modelAggregationId);
        if (!display) continue;
        const base = internExtStr(getBaseModelLabel(display));
        if (needsRuntimeLabel) runtimeDisplayMap.set(runtimeId, base);
        if (needsModelLabel) runtimeDisplayMap.set(model, base);
      }
    }

    const titleMap = raw.titleMap || {};
    for (const [fullKey, item] of Object.entries(raw.perConvo)) {
      const rawEntries = item?.entries;
      if (!Array.isArray(rawEntries) || rawEntries.length === 0) continue;
      const colonIdx = fullKey.indexOf(':');
      const appSource = internExtStr(
        item?.appSource || (colonIdx > 0 ? fullKey.slice(0, colonIdx) : 'ide')
      );
      const cascadeId = (colonIdx > 0 ? fullKey.slice(colonIdx + 1) : fullKey).toLowerCase();
      if (isSingleTargetLookup && cascadeId !== targetCidLower) continue;
      const mapKey = `${appSource}:${cascadeId}`;
      const existing = convos.get(mapKey);
      if (existing && existing.steps.length >= rawEntries.length) continue;

      const itemAccountName = internExtStr(
        String(item?.accountName || item?.email || fileAccountName || '').trim()
      );
      const resolvedTitle = titleMap[fullKey] || titleMap[cascadeId] || cascadeId.slice(0, 8);

      // 若本地账本已持有 >= 该条目全部有效步骤，则跳过构建重型 steps 数组
      if (allowPrune) {
        const liveEntry = coveredByLive.get(cascadeId);
        const liveLen = liveEntry?.steps?.length || 0;
        if (liveEntry && liveLen > 0) {
          let validStepCount = 0;
          for (let idx = 0; idx < rawEntries.length; idx += 1) {
            const e = rawEntries[idx];
            const inp = Math.max(0, Math.floor(Number(e?.inp) || 0));
            const cache = Math.max(0, Math.floor(Number(e?.cache) || 0));
            const out =
              Math.max(0, Math.floor(Number(e?.out) || 0)) +
              Math.max(0, Math.floor(Number(e?.reasoning) || 0));
            if (inp > 0 || cache > 0 || out > 0) validStepCount += 1;
          }
          if (validStepCount === 0) continue;
          if (liveLen >= validStepCount) {
            const needsAcc = Boolean(itemAccountName);
            const needsTitle = Boolean(resolvedTitle && resolvedTitle !== cascadeId.slice(0, 8));
            if ((!needsAcc || liveEntry.accountName) && (!needsTitle || liveEntry.title)) {
              const prevRec = coveredMap.get(cascadeId);
              if (!prevRec) {
                coveredMap.set(cascadeId, [
                  cascadeId,
                  validStepCount,
                  needsAcc ? 1 : 0,
                  needsTitle ? 1 : 0,
                ]);
              } else {
                if (validStepCount > prevRec[1]) prevRec[1] = validStepCount;
                if (needsAcc) prevRec[2] = 1;
                if (needsTitle) prevRec[3] = 1;
              }
              continue;
            }
            // 步骤已覆盖但本地缺 accountName / title：仅保留零步骤的轻量元数据存根
            if (!existing) {
              convos.set(mapKey, {
                cascadeId,
                appSource,
                accountName: itemAccountName,
                title: resolvedTitle,
                lastModifiedMs: 0,
                steps: [],
              });
            }
            continue;
          }
        }
      }

      const steps = [];
      let lastModifiedMs = 0;
      for (let idx = 0; idx < rawEntries.length; idx++) {
        const e = rawEntries[idx];
        const inputTokens = Math.max(0, Math.floor(Number(e?.inp) || 0));
        const cacheReadTokens = Math.max(0, Math.floor(Number(e?.cache) || 0));
        const responseTokens = Math.max(0, Math.floor(Number(e?.out) || 0));
        const thinkingTokens = Math.max(0, Math.floor(Number(e?.reasoning) || 0));
        const outputTokens = responseTokens + thinkingTokens;
        if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) continue;
        const createdAtMs = e?.ts ? Date.parse(e.ts) || 0 : 0;
        if (createdAtMs > lastModifiedMs) lastModifiedMs = createdAtMs;
        const stepIntrinsicLabel =
          PLACEHOLDER_MAP[e?.modelRuntimeId]?.label ||
          formatGenericModelSlug(e?.modelCanonicalId || e?.model);
        const isSessionDisplayAgg = /^session-display:/i.test(String(e?.modelAggregationId || ''));
        const safeStepDisplayName =
          e?.modelDisplayName &&
          !(
            isSessionDisplayAgg &&
            stepIntrinsicLabel &&
            getBaseModelLabel(e.modelDisplayName) !== getBaseModelLabel(stepIntrinsicLabel)
          )
            ? e.modelDisplayName
            : '';
        const resolvedDisplay = internExtStr(
          safeStepDisplayName ||
            stepIntrinsicLabel ||
            runtimeDisplayMap.get(e?.model) ||
            runtimeDisplayMap.get(e?.modelRuntimeId) ||
            formatGenericModelSlug(e?.modelAggregationId) ||
            ''
        );
        const rawUpstreamCandidate = String(e?.model || e?.modelCanonicalId || '').trim();
        const inferredResponseModel =
          /^session:/i.test(String(e?.modelAggregationId || '')) &&
          rawUpstreamCandidate &&
          !/^MODEL_/i.test(rawUpstreamCandidate) &&
          !/\s/.test(rawUpstreamCandidate)
            ? internExtStr(rawUpstreamCandidate)
            : '';
        steps.push({
          stepIndex: idx + 1,
          createdAtMs,
          modelKey: internExtStr(
            e?.modelCanonicalId || e?.model || e?.modelRuntimeId || 'unknown'
          ),
          modelDisplayName: resolvedDisplay,
          ...(inferredResponseModel ? { responseModel: inferredResponseModel } : {}),
          apiProvider: internExtStr(e?.provider || ''),
          appSource,
          inputTokens,
          cacheReadTokens,
          outputTokens,
          thinkingTokens,
          responseTokens,
        });
      }
      if (steps.length > 0) {
        convos.set(mapKey, {
          cascadeId,
          appSource,
          accountName: itemAccountName,
          title: resolvedTitle,
          lastModifiedMs,
          steps,
        });
      }
    }
  }

  if (useCustomCandidates || isSingleTargetLookup) {
    return convos;
  }

  if (allowPrune) {
    for (const rec of coveredMap.values()) {
      coveredPairs.push(rec);
    }
  }

  externalDeepStatsMemo.sig = sig;
  externalDeepStatsMemo.loaded = true;
  externalDeepStatsMemo.pruned = allowPrune;
  externalDeepStatsMemo.coveredPairs = coveredPairs;
  externalDeepStatsMemo.convos = convos;

  if (
    allowPrune &&
    convos.size === 0 &&
    coveredPairs.length > 0 &&
    !isVirtualDeepStatsMemoPath(DEEP_STATS_COVERAGE_MEMO_FILE)
  ) {
    try {
      saveJson(DEEP_STATS_COVERAGE_MEMO_FILE, {
        version: 1,
        sig,
        coveredPairs,
      });
    } catch {
      // 忽略覆盖跳过缓存落盘异常
    }
  }

  return convos;
}
