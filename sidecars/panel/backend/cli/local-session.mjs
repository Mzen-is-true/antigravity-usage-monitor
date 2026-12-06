/** @fileoverview CLI 本地会话定位、短连接读取、Memo 和单次指标归约。 */

import { loadJson, saveJson } from '../storage/cache/json-files.mjs';
import { join } from 'node:path';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { computeSqliteWalSig } from '../storage/sqlite/client.mjs';
import { buildTranscriptFallbackTrajectory, resolveTranscriptPathInLogsDir } from '../sources/transcript-fallback.mjs';
import {
  findConversationIdByWorkspaceInRoot,
  readLocalSummaryIndex,
} from '../storage/sqlite/native-summary.mjs';
import { readLocalSqliteLiveTail, readLocalSqliteParentLink } from '../storage/sqlite/native-live.mjs';
import { DATA_DIR } from '../core/environment.mjs';
import { extractLiveActivity } from '../metrics/activity.mjs';
import { readLocalSqliteTrajectory } from '../storage/sqlite/native-trajectory.mjs';
import { extractModelSteps } from '../metrics/model-steps.mjs';
import { computeStepCost, createStepModelResolver } from '../pricing/model-pricing.mjs';
import { speedMetric, streamSpeedMetric, summarizeSpeed, summarizeTtft } from '../metrics/measurement.mjs';

const CLI_RUNNING_STALE_MS = 10 * 60 * 1000;

const CLI_TRAJ_MEMO_MAX_ENTRIES = 12;

const CLI_OTHER_WAITING_MAX_ENTRIES = 32;

const CLI_SQLITE_READ_OPTIONS = Object.freeze({ busyTimeoutMs: 150, maxAttempts: 1 });

function readCliTrajMemoEntry(prevMemo, cidKey, targetMemoKey) {
  if (!prevMemo || typeof prevMemo !== 'object' || !targetMemoKey) return null;
  const entries =
    prevMemo.entries && typeof prevMemo.entries === 'object' ? prevMemo.entries : null;
  if (entries && cidKey) {
    const entry = entries[cidKey];
    if (
      entry &&
      entry.targetKey === targetMemoKey &&
      entry.metrics &&
      typeof entry.metrics === 'object'
    ) {
      return entry.metrics;
    }
  }
  if (
    prevMemo.targetKey === targetMemoKey &&
    prevMemo.metrics &&
    typeof prevMemo.metrics === 'object'
  ) {
    return prevMemo.metrics;
  }
  return null;
}

function saveCliTrajMemoEntry(memoFile, cidKey, targetMemoKey, metrics, nextOtherCache, nowMs) {
  if (!targetMemoKey) return;
  const latestDisk = loadJson(memoFile, null);
  const prevEntries =
    latestDisk && latestDisk.entries && typeof latestDisk.entries === 'object'
      ? { ...latestDisk.entries }
      : {};
  if (
    Object.keys(prevEntries).length === 0 &&
    typeof latestDisk?.targetKey === 'string' &&
    latestDisk.metrics &&
    typeof latestDisk.metrics === 'object'
  ) {
    const legacyCid = String(latestDisk.targetKey.split('::')[1] || '').trim().toLowerCase();
    if (legacyCid) {
      prevEntries[legacyCid] = {
        targetKey: latestDisk.targetKey,
        metrics: latestDisk.metrics,
        updatedAtMs: 0,
      };
    }
  }
  const normKey =
    cidKey || String(targetMemoKey.split('::')[1] || 'default').trim().toLowerCase();
  prevEntries[normKey] = {
    targetKey: targetMemoKey,
    metrics,
    updatedAtMs: Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now(),
  };
  const prunedEntries = Object.fromEntries(
    Object.entries(prevEntries)
      .sort((a, b) => Number(b[1]?.updatedAtMs || 0) - Number(a[1]?.updatedAtMs || 0))
      .slice(0, CLI_TRAJ_MEMO_MAX_ENTRIES)
  );
  const diskOther =
    latestDisk && latestDisk.otherWaiting && typeof latestDisk.otherWaiting === 'object'
      ? latestDisk.otherWaiting
      : {};
  const mergedOther = { ...diskOther, ...nextOtherCache };
  const otherKeys = Object.keys(mergedOther);
  const prunedOther =
    otherKeys.length > CLI_OTHER_WAITING_MAX_ENTRIES
      ? Object.fromEntries(
          otherKeys.slice(-CLI_OTHER_WAITING_MAX_ENTRIES).map((k) => [k, mergedOther[k]])
        )
      : mergedOther;
  saveJson(memoFile, {
    version: 2,
    entries: prunedEntries,
    otherWaiting: prunedOther,
  });
}

function extractExplicitStdinConversationId(stdinData) {
  if (!stdinData || typeof stdinData !== 'object') return '';
  const direct = String(
    stdinData.conversation_id ||
      stdinData.conversationId ||
      stdinData.session_id ||
      stdinData.sessionId ||
      ''
  )
    .trim()
    .toLowerCase();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(direct)) {
    return direct;
  }
  const transcriptPath = String(stdinData.transcript_path || stdinData.transcriptPath || '');
  const m = transcriptPath.match(
    /[\\/]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[\\/]/i
  );
  return m ? m[1].toLowerCase() : '';
}

function extractConversationIdFromStdin(stdinData) {
  const fromStdin = extractExplicitStdinConversationId(stdinData);
  if (fromStdin) return fromStdin;
  const fromEnv = String(process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim().toLowerCase();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(fromEnv)) {
    return fromEnv;
  }
  return '';
}

/**
 * 判断 stdin 是否显式表明这是一个全新空会话：
 * - stdin 本身没有显式 `conversation_id` / `session_id` / `transcript_path` UUID（不受宿主终端继承的 `ANTIGRAVITY_CONVERSATION_ID` 干扰）；
 * - `context_window.used_percentage` 明确上报为 `0`（避免把未上报 `context_window` 的旧版 CLI 误判为空会话）；
 * - token 消耗与费用均为 0 或未上报。
 *
 * @param {object | null | undefined} stdinData
 * @returns {boolean}
 */
export function isExplicitEmptyStdinSession(stdinData) {
  if (!stdinData || typeof stdinData !== 'object') return false;
  if (extractExplicitStdinConversationId(stdinData)) return false;
  const cw = stdinData.context_window;
  if (!cw || typeof cw !== 'object') return false;
  const rawPct = cw.used_percentage;
  if (rawPct === undefined || rawPct === null || rawPct === '') return false;
  const usedPct = Number(rawPct);
  if (!Number.isFinite(usedPct) || usedPct !== 0) return false;
  const inTok = cw.total_input_tokens != null ? Number(cw.total_input_tokens) : 0;
  const outTok = cw.total_output_tokens != null ? Number(cw.total_output_tokens) : 0;
  const totalUsd = stdinData.cost?.total_usd != null ? Number(stdinData.cost.total_usd) : 0;
  if ((Number.isFinite(inTok) && inTok > 0) || (Number.isFinite(outTok) && outTok > 0)) {
    return false;
  }
  if (Number.isFinite(totalUsd) && totalUsd > 0) {
    return false;
  }
  return true;
}

function resolveCliTranscriptPath(cliRoot, cid) {
  if (!cliRoot || !cid) return '';
  return resolveTranscriptPathInLogsDir(join(cliRoot, 'brain', cid, '.system_generated', 'logs'));
}

/**
 * 解析当前 CLI 窗口对应的本地 `.db`（或降级 `.pb` + `transcript.jsonl`）会话轨迹并计算最新测速、延迟、缓存与成本指标。
 *
 * @param {{ cliRoot: string, stdinData?: object|null, nowMs?: number }} params
 */
export function resolveCliLocalSessionMetrics({
  cliRoot,
  stdinData = null,
  nowMs = Date.now(),
}) {
  const convDir = join(cliRoot, 'conversations');
  const summariesMap = existsSync(cliRoot)
    ? readLocalSummaryIndex([cliRoot], CLI_SQLITE_READ_OPTIONS)
    : new Map();

  let runningRootCount = 0;
  let runningSubCount = 0;
  const freshRunningRootIds = [];
  function collectRunningSessions() {
    for (const [cidKey, summary] of summariesMap.entries()) {
      const isFreshRunning =
        summary.status === 'CASCADE_RUN_STATUS_RUNNING' &&
        summary.lastModifiedMs > 0 &&
        nowMs - summary.lastModifiedMs <= CLI_RUNNING_STALE_MS;
      if (!isFreshRunning) continue;
      if (summary.parentConversationId) runningSubCount += 1;
      else {
        runningRootCount += 1;
        freshRunningRootIds.push(String(cidKey || '').toLowerCase());
      }
    }
  }
  collectRunningSessions();

  if (isExplicitEmptyStdinSession(stdinData)) {
    return {
      found: false,
      isFreshEmptySession: true,
      runningRootCount,
      runningSubCount,
    };
  }

  if (!existsSync(convDir)) {
    return {
      found: false,
      runningRootCount,
      runningSubCount,
    };
  }

  let targetCid = extractConversationIdFromStdin(stdinData);
  const effectiveCwd =
    stdinData?.cwd ||
    stdinData?.workspace?.current_dir ||
    stdinData?.workspace?.project_dir ||
    '';
  if (!targetCid && effectiveCwd) {
    const matchedCid = findConversationIdByWorkspaceInRoot(cliRoot, effectiveCwd, {
      nowMs,
      runningStaleMs: CLI_RUNNING_STALE_MS,
      sqliteOpts: CLI_SQLITE_READ_OPTIONS,
      requireConversationFile: true,
    });
    if (matchedCid) {
      targetCid = matchedCid;
    }
  }

  let dbPath = targetCid ? join(convDir, `${targetCid}.db`) : '';
  let pbPath = targetCid ? join(convDir, `${targetCid}.pb`) : '';
  function selectFallbackConversation() {
    if (!targetCid || (!existsSync(dbPath) && !existsSync(pbPath))) {
      let candidates = [];
      try {
        const byCid = new Map();
        for (const name of readdirSync(convDir)) {
          const isDb = name.endsWith('.db');
          const isPb = !isDb && name.endsWith('.pb');
          if (!isDb && !isPb) continue;
          const cid = name.slice(0, -3).toLowerCase();
          const full = join(convDir, name);
          let mtimeMs = 0;
          try {
            mtimeMs = statSync(full).mtimeMs || 0;
          } catch {
            // 忽略单文件 stat 异常
          }
          const existing = byCid.get(cid);
          if (!existing) {
            const summary = summariesMap.get(cid);
            byCid.set(cid, {
              cid,
              dbFull: isDb ? full : '',
              pbFull: isPb ? full : '',
              mtimeMs,
              isSubagent: Boolean(summary?.parentConversationId),
            });
          } else {
            if (isDb) existing.dbFull = full;
            if (isPb) existing.pbFull = full;
            if (mtimeMs > existing.mtimeMs) existing.mtimeMs = mtimeMs;
          }
        }
        candidates = Array.from(byCid.values()).sort((a, b) => b.mtimeMs - a.mtimeMs);
      } catch {
        candidates = [];
      }

      const picked = candidates.find((c) => !c.isSubagent) || candidates[0];
      if (picked) {
        targetCid = picked.cid;
        dbPath = picked.dbFull || join(convDir, `${picked.cid}.db`);
        pbPath = picked.pbFull || join(convDir, `${picked.cid}.pb`);
      }
    }
  }
  selectFallbackConversation();

  const hasDbFile = Boolean(dbPath && existsSync(dbPath));
  const hasPbFile = Boolean(pbPath && existsSync(pbPath));
  if (!hasDbFile && !hasPbFile) {
    return {
      found: false,
      runningRootCount,
      runningSubCount,
    };
  }

  function resolveParentConversation() {
    if (hasDbFile) {
      const parentLink = readLocalSqliteParentLink(dbPath, CLI_SQLITE_READ_OPTIONS);
      if (parentLink?.parentConversationId || parentLink?.rootConversationId) {
        const candidateRootId = parentLink.rootConversationId || parentLink.parentConversationId;
        const rootDb = join(convDir, `${candidateRootId}.db`);
        const rootPb = join(convDir, `${candidateRootId}.pb`);
        if (candidateRootId && (existsSync(rootDb) || existsSync(rootPb))) {
          targetCid = candidateRootId;
          dbPath = rootDb;
          pbPath = rootPb;
        }
      }
    } else {
      const summaryParent = summariesMap.get(targetCid)?.parentConversationId || '';
      if (summaryParent) {
        const rootDb = join(convDir, `${summaryParent}.db`);
        const rootPb = join(convDir, `${summaryParent}.pb`);
        if (existsSync(rootDb) || existsSync(rootPb)) {
          targetCid = summaryParent;
          dbPath = rootDb;
          pbPath = rootPb;
        }
      }
    }
  }
  resolveParentConversation();

  const walInfo = dbPath ? computeSqliteWalSig(dbPath) : { exists: false, mtimeMs: 0, sig: '' };
  let fallbackMtimeMs = 0;
  let fallbackSigPart = '';
  function collectTranscriptSignature() {
    if (!walInfo.exists || (pbPath && existsSync(pbPath))) {
      const fbParts = [];
      if (pbPath) {
        try {
          const pbSt = statSync(pbPath, { throwIfNoEntry: false });
          if (pbSt) {
            fallbackMtimeMs = Math.max(fallbackMtimeMs, Number(pbSt.mtimeMs || 0));
            fbParts.push(`p:${Math.floor(Number(pbSt.mtimeMs || 0))}:${Number(pbSt.size || 0)}`);
          }
        } catch {
          // 忽略 stat 异常
        }
      }
      const trPath = resolveCliTranscriptPath(cliRoot, targetCid);
      if (trPath) {
        try {
          const trSt = statSync(trPath, { throwIfNoEntry: false });
          if (trSt) {
            fallbackMtimeMs = Math.max(fallbackMtimeMs, Number(trSt.mtimeMs || 0));
            fbParts.push(`t:${Math.floor(Number(trSt.mtimeMs || 0))}:${Number(trSt.size || 0)}`);
          }
        } catch {
          // 忽略 stat 异常
        }
      }
      fallbackSigPart = fbParts.join(',');
    }
  }
  collectTranscriptSignature();
  const dbMtimeMs = Math.max(walInfo.mtimeMs || 0, fallbackMtimeMs);
  const targetLower = String(targetCid || '').toLowerCase();
  const targetIsRunning = freshRunningRootIds.includes(targetLower);

  const effectiveDataDir = String(process.env.USAGE_MONITOR_DATA_DIR || '').trim() || DATA_DIR;
  const cliTrajMemoFile = join(effectiveDataDir, 'cli-statusline-traj-memo.json');
  const combinedSig = [walInfo.sig, fallbackSigPart].filter(Boolean).join('~');
  const prevMemo = combinedSig ? loadJson(cliTrajMemoFile, null) : null;
  const prevOtherCache =
    prevMemo && typeof prevMemo.otherWaiting === 'object' && prevMemo.otherWaiting !== null
      ? prevMemo.otherWaiting
      : {};
  const nextOtherCache = {};
  let memoDirty = false;

  let otherLocalWaiting = false;
  let checkedOthers = 0;
  function collectOtherWaitingSessions() {
    for (const runCid of freshRunningRootIds) {
      if (!runCid || runCid === targetLower) continue;
      if (checkedOthers >= 3) break;
      const otherDb = join(convDir, `${runCid}.db`);
      const otherWal = computeSqliteWalSig(otherDb);
      if (!otherWal.exists) continue;
      checkedOthers += 1;
      const prevOther = prevOtherCache[otherDb];
      if (prevOther && prevOther.sig === otherWal.sig && typeof prevOther.waiting === 'boolean') {
        nextOtherCache[otherDb] = prevOther;
        if (prevOther.waiting) {
          otherLocalWaiting = true;
          break;
        }
        continue;
      }
      try {
        const otherTail = readLocalSqliteLiveTail(otherDb, 16, CLI_SQLITE_READ_OPTIONS);
        let isWaiting = false;
        if (otherTail && Array.isArray(otherTail.steps) && otherTail.steps.length > 0) {
          const otherAct = extractLiveActivity(otherTail.steps, true);
          isWaiting = Boolean(otherAct?.phase === 'waiting' || otherAct?.waitingApproval);
        }
        nextOtherCache[otherDb] = { sig: otherWal.sig, waiting: isWaiting };
        memoDirty = true;
        if (isWaiting) {
          otherLocalWaiting = true;
          break;
        }
      } catch {
        // 忽略单会话读取异常
      }
    }
  }
  collectOtherWaitingSessions();

  const targetMemoKey = combinedSig ? `v1::${targetCid}::${combinedSig}` : '';
  const cachedMetrics = readCliTrajMemoEntry(prevMemo, targetLower, targetMemoKey);
  if (cachedMetrics) {
    if (memoDirty) {
      saveCliTrajMemoEntry(
        cliTrajMemoFile,
        targetLower,
        targetMemoKey,
        cachedMetrics,
        { ...prevOtherCache, ...nextOtherCache },
        nowMs
      );
    }
    const m = cachedMetrics;
    if (!m.found) {
      return {
        found: false,
        cascadeId: targetCid,
        dbMtimeMs,
        runningRootCount,
        runningSubCount,
        targetIsRunning,
        targetIsWaiting: Boolean(m.targetIsWaiting),
        targetWaitingApprovalFresh: Boolean(
          m.waitingApproval && dbMtimeMs > 0 && nowMs - dbMtimeMs <= CLI_RUNNING_STALE_MS
        ),
        otherLocalWaiting,
      };
    }
    return {
      found: true,
      cascadeId: targetCid,
      dbMtimeMs,
      stepCount: m.stepCount,
      runningRootCount,
      runningSubCount,
      targetIsRunning,
      targetIsWaiting: Boolean(m.targetIsWaiting),
      targetWaitingApprovalFresh: Boolean(
        m.waitingApproval && dbMtimeMs > 0 && nowMs - dbMtimeMs <= CLI_RUNNING_STALE_MS
      ),
      otherLocalWaiting,
      tps: m.tps,
      streamTps: m.streamTps ?? null,
      avgTps: m.avgTps,
      ttft: m.ttft,
      stepCost: m.stepCost,
      sessionCost: m.sessionCost,
      cacheHitPct: m.cacheHitPct,
      latestPromptTokens: m.latestPromptTokens,
      sessionTokens: m.sessionTokens,
      latestAnomaly: m.latestAnomaly,
      sessionAnomalyCount: m.sessionAnomalyCount,
      latestModelHint: m.latestModelHint,
      hasReportedLimit: m.hasReportedLimit,
      usedPct: m.usedPct,
    };
  }

  let traj = walInfo.exists
    ? readLocalSqliteTrajectory(dbPath, {
        cascadeId: targetCid,
        isRunning: targetIsRunning,
        ...CLI_SQLITE_READ_OPTIONS,
      })
    : null;
  if (traj?.parentConversationId) {
    const rootCid = traj.rootConversationId || traj.parentConversationId;
    const rootDb = join(convDir, `${rootCid}.db`);
    const rootPb = join(convDir, `${rootCid}.pb`);
    if (rootCid && rootCid !== targetCid) {
      if (existsSync(rootDb)) {
        const rootTraj = readLocalSqliteTrajectory(rootDb, {
          isRunning: true,
          ...CLI_SQLITE_READ_OPTIONS,
        });
        if (rootTraj) {
          targetCid = rootCid;
          dbPath = rootDb;
          pbPath = rootPb;
          traj = rootTraj;
        } else if (existsSync(rootPb) || resolveCliTranscriptPath(cliRoot, rootCid)) {
          targetCid = rootCid;
          dbPath = rootDb;
          pbPath = rootPb;
          traj = null;
        }
      } else if (existsSync(rootPb) || resolveCliTranscriptPath(cliRoot, rootCid)) {
        targetCid = rootCid;
        dbPath = rootDb;
        pbPath = rootPb;
        traj = null;
      }
    }
  }
  if (!traj || !Array.isArray(traj.steps) || traj.steps.length === 0) {
    const fallbackTranscriptPath = resolveCliTranscriptPath(cliRoot, targetCid);
    traj = fallbackTranscriptPath
      ? buildTranscriptFallbackTrajectory(fallbackTranscriptPath, targetCid)
      : null;
  }

  if (!traj || !Array.isArray(traj.steps) || traj.steps.length === 0) {
    if (targetMemoKey) {
      saveCliTrajMemoEntry(
        cliTrajMemoFile,
        targetLower,
        targetMemoKey,
        { found: false, targetIsWaiting: false, waitingApproval: false },
        { ...prevOtherCache, ...nextOtherCache },
        nowMs
      );
    }
    return {
      found: false,
      cascadeId: targetCid,
      dbMtimeMs,
      runningRootCount,
      runningSubCount,
      targetIsRunning: freshRunningRootIds.includes(String(targetCid || '').toLowerCase()),
      targetIsWaiting: false,
      targetWaitingApprovalFresh: false,
      otherLocalWaiting,
    };
  }

  const targetLiveAct = extractLiveActivity(traj.steps, true);
  const targetIsWaiting = Boolean(
    targetLiveAct?.phase === 'waiting' || targetLiveAct?.waitingApproval
  );
  const waitingApproval = Boolean(targetLiveAct?.waitingApproval);
  const targetWaitingApprovalFresh = Boolean(
    waitingApproval &&
      dbMtimeMs > 0 &&
      nowMs - dbMtimeMs <= CLI_RUNNING_STALE_MS
  );

  const steps = extractModelSteps(traj.steps, traj.generatorMetadata || [], {
    executorMetadatas: traj.executorMetadatas || traj.trajectory?.executorMetadatas || [],
  });
  if (steps.length === 0) {
    if (targetMemoKey) {
      saveCliTrajMemoEntry(
        cliTrajMemoFile,
        targetLower,
        targetMemoKey,
        { found: false, targetIsWaiting, waitingApproval },
        { ...prevOtherCache, ...nextOtherCache },
        nowMs
      );
    }
    return {
      found: false,
      cascadeId: targetCid,
      dbMtimeMs,
      runningRootCount,
      runningSubCount,
      targetIsRunning,
      targetIsWaiting,
      targetWaitingApprovalFresh,
      otherLocalWaiting,
    };
  }

  const resolveStepModel = createStepModelResolver(new Map());
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let sessionCostUsd = 0;
  let hasPricedStep = false;
  let latestStepCostUsd = null;
  let latestCacheHitPct = null;
  let latestPromptTokens = null;
  let latestContextTokens = 0;
  let latestLimitTokens = 0;
  let hasReportedLimit = false;
  let latestTps = null;
  let latestStreamTps = null;
  let latestTtft = null;
  let sessionAnomalyCount = 0;
  let latestAnomaly = null;
  let latestModelHint = '';

  function reduceSessionMetrics() {
    for (const step of steps) {
      if (step.anomaly && Number(step.anomaly.count) > 0) {
        sessionAnomalyCount += Number(step.anomaly.count);
      }

      const modelInfo = resolveStepModel(step);
      if (modelInfo?.label || step.modelDisplayName || step.responseModel) {
        latestModelHint = String(
          modelInfo?.label || step.modelDisplayName || step.responseModel || ''
        ).trim();
      }

      if (step.isFailedAttemptStep) {
        continue;
      }

      const inTok = Math.max(0, Number(step.inputTokens || 0));
      const cacheTok = Math.max(0, Number(step.cacheReadTokens || 0));
      const outTok = Math.max(0, Number(step.outputTokens || 0));
      const promptTok = inTok + cacheTok;

      totalInputTokens += inTok;
      totalCacheReadTokens += cacheTok;
      totalOutputTokens += outTok;

      const stepUsd = computeStepCost(step, modelInfo?.pricing || null);
      if (stepUsd !== null && Number.isFinite(stepUsd)) {
        sessionCostUsd += stepUsd;
        latestStepCostUsd = stepUsd;
        hasPricedStep = true;
      } else {
        latestStepCostUsd = null;
      }

      if (promptTok > 0) {
        latestCacheHitPct = +((cacheTok / promptTok) * 100).toFixed(1);
      }
      latestPromptTokens = promptTok;
      if (step.isCompactionStep) {
        if (Number(step.estimatedContextTokens || 0) > 0) {
          latestContextTokens = Number(step.estimatedContextTokens);
        }
      } else if (promptTok > 0) {
        latestContextTokens = promptTok + outTok;
      } else if (Number(step.estimatedContextTokens || 0) > 0) {
        latestContextTokens = Number(step.estimatedContextTokens);
      }
      if (Number(step.reportedContextLimitTokens || 0) > 0) {
        latestLimitTokens = Number(step.reportedContextLimitTokens);
        hasReportedLimit = true;
      } else if (!step.isCompactionStep && !hasReportedLimit && Number(step.maxContextBudgetTokens || 0) > 0) {
        latestLimitTokens = Number(step.maxContextBudgetTokens);
      }

      if (!step.isCompactionStep) {
        const sm = speedMetric(step);
        if (sm.value !== null && Number.isFinite(sm.value)) {
          latestTps = +sm.value.toFixed(1);
        }
        const ssm = streamSpeedMetric(step);
        latestStreamTps =
          ssm.value !== null && Number.isFinite(ssm.value) ? +ssm.value.toFixed(1) : null;
        if (step.ttftSec !== null && Number.isFinite(step.ttftSec) && step.ttftSec >= 0) {
          latestTtft = step.ttftSec;
        }
      }
    }
  }
  reduceSessionMetrics();

  const lastStep = steps[steps.length - 1];
  if (lastStep?.anomaly && Number(lastStep.anomaly.count) > 0) {
    latestAnomaly = {
      primaryKind: String(lastStep.anomaly.primaryKind || 'error'),
      count: Number(lastStep.anomaly.count),
      severity: lastStep.anomaly.severity === 'danger' ? 'danger' : 'warn',
      totalDelaySec: Number(lastStep.anomaly.totalDelaySec || 0),
    };
  }

  const speedSum = summarizeSpeed(steps);
  const ttftSum = summarizeTtft(steps);
  const totalPromptAll = totalInputTokens + totalCacheReadTokens;
  const sessionCacheHitPct =
    totalPromptAll > 0 ? +((totalCacheReadTokens / totalPromptAll) * 100).toFixed(1) : null;

  const realStepCount = steps.reduce(
    (sum, step) => sum + (step && !step.isFailedAttemptStep ? 1 : 0),
    0
  );
  const resolvedUsedPct =
    latestLimitTokens > 0 && latestContextTokens > 0
      ? Math.min(100, +((latestContextTokens / latestLimitTokens) * 100).toFixed(1))
      : null;
  const computedMetrics = {
    found: true,
    stepCount: realStepCount,
    targetIsWaiting,
    waitingApproval,
    tps: latestTps,
    streamTps: latestStreamTps,
    avgTps: speedSum?.avgTokPerSec != null ? +speedSum.avgTokPerSec.toFixed(1) : null,
    ttft: latestTtft ?? ttftSum?.avgSec ?? null,
    stepCost: latestStepCostUsd,
    sessionCost: hasPricedStep ? sessionCostUsd : null,
    cacheHitPct: latestCacheHitPct ?? sessionCacheHitPct,
    latestPromptTokens,
    sessionTokens: totalInputTokens + totalCacheReadTokens + totalOutputTokens,
    latestAnomaly,
    sessionAnomalyCount,
    latestModelHint,
    hasReportedLimit,
    usedPct: resolvedUsedPct,
  };
  if (targetMemoKey) {
    saveCliTrajMemoEntry(
      cliTrajMemoFile,
      targetLower,
      targetMemoKey,
      computedMetrics,
      { ...prevOtherCache, ...nextOtherCache },
      nowMs
    );
  }

  return {
    found: true,
    cascadeId: targetCid,
    dbMtimeMs,
    stepCount: computedMetrics.stepCount,
    runningRootCount,
    runningSubCount,
    targetIsRunning,
    targetIsWaiting,
    targetWaitingApprovalFresh,
    otherLocalWaiting,
    tps: computedMetrics.tps,
    streamTps: computedMetrics.streamTps,
    avgTps: computedMetrics.avgTps,
    ttft: computedMetrics.ttft,
    stepCost: computedMetrics.stepCost,
    sessionCost: computedMetrics.sessionCost,
    cacheHitPct: computedMetrics.cacheHitPct,
    latestPromptTokens: computedMetrics.latestPromptTokens,
    sessionTokens: computedMetrics.sessionTokens,
    latestAnomaly: computedMetrics.latestAnomaly,
    sessionAnomalyCount: computedMetrics.sessionAnomalyCount,
    latestModelHint: computedMetrics.latestModelHint,
    hasReportedLimit: computedMetrics.hasReportedLimit,
    usedPct: computedMetrics.usedPct,
  };
}
