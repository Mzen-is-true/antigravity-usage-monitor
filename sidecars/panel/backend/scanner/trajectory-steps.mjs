/** @fileoverview 轨迹步骤的上下文、撤回、账号归属、任务与子代理元数据处理。 */

import { extractLatestTaskSteps } from '../metrics/tool-summary.mjs';
import { parseIsoMs } from '../metrics/measurement.mjs';

export function normalizeScannerOwnerAccount(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/**
 * 为会话步骤维护细粒度账号归属：
 * - 已存在于旧缓存中的历史步骤保留原归属账号（兼容跨账号续聊同一会话）；
 * - 切换账号后在该会话中新产生的步骤写入当前活跃账号 `step.accountName`，仅供「可用额度」按账号隔离统计。
 */
const MAX_PRESERVED_BREAKDOWN_STEPS = 64;

function scaleStaticChannelDetails(rawDetails, scale = 1) {
  if (!rawDetails || typeof rawDetails !== 'object') return null;
  const effScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const out = {};
  for (const key of ['systemTools', 'mcpTools', 'skills', 'systemPrompt', 'userRules']) {
    const list = Array.isArray(rawDetails[key]) ? rawDetails[key] : null;
    if (!list || list.length === 0) continue;
    out[key] = list.map((item) => ({
      ...item,
      tokens:
        effScale === 1
          ? Math.max(0, Math.round(Number(item.tokens || 0)))
          : Math.max(Number(item.tokens || 0) > 0 ? 1 : 0, Math.round(Number(item.tokens || 0) * effScale)),
    }));
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function hasStaticContextBreakdownWithoutDetails(cached) {
  const steps = Array.isArray(cached?.steps) ? cached.steps : [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const cb = steps[i]?.contextBreakdown;
    if (!cb || typeof cb !== 'object') continue;
    if (cb.details && typeof cb.details === 'object') return false;
    const staticSum =
      Number(cb.systemToolsTokens || 0) +
      Number(cb.mcpToolsTokens || 0) +
      Number(cb.skillsTokens || 0) +
      Number(cb.systemPromptTokens || 0) +
      Number(cb.userRulesTokens || 0);
    return staticSum > 0;
  }
  return false;
}

function extractStaticContextFromStep(st) {
  const bd = st?.contextBreakdown;
  if (!bd || typeof bd !== 'object') return null;
  const sysPrompt = Math.max(0, Number(bd.systemPromptTokens || 0));
  const sysTools = Math.max(0, Number(bd.systemToolsTokens || 0));
  const mcpTools = Math.max(0, Number(bd.mcpToolsTokens || 0));
  const skills = Math.max(0, Number(bd.skillsTokens || 0));
  const userRules = Math.max(0, Number(bd.userRulesTokens || 0));
  const staticSum = sysPrompt + sysTools + mcpTools + skills + userRules;
  if (staticSum <= 0) return null;

  const rawTotal =
    Number(bd.totalTokens || 0) ||
    staticSum +
      Math.max(0, Number(bd.messagesTokens || 0)) ||
    staticSum +
      Math.max(0, Number(bd.userInputTokens || 0)) +
      Math.max(0, Number(bd.assistantTokens || 0)) +
      Math.max(0, Number(bd.toolResultsTokens || 0)) +
      Math.max(0, Number(bd.subagentTokens || 0)) +
      Math.max(0, Number(bd.checkpointTokens || 0));
  const promptTokens =
    Math.max(0, Number(st?.inputTokens || 0)) + Math.max(0, Number(st?.cacheReadTokens || 0));
  const scale =
    rawTotal > 0 && promptTokens >= rawTotal * 0.5 ? promptTokens / rawTotal : 1;
  const details = scaleStaticChannelDetails(bd.details, scale);

  return {
    systemPromptTokens: Math.round(sysPrompt * scale),
    systemToolsTokens: Math.round(sysTools * scale),
    mcpToolsTokens: Math.round(mcpTools * scale),
    skillsTokens: Math.round(skills * scale),
    userRulesTokens: Math.round(userRules * scale),
    ...(details ? { details } : {}),
  };
}

function isSameHistoricalStep(nextStep, prevStep) {
  if (!nextStep || !prevStep || typeof nextStep !== 'object' || typeof prevStep !== 'object') {
    return false;
  }
  if (Number(nextStep.stepIndex) !== Number(prevStep.stepIndex)) return false;
  if (Boolean(nextStep.isCompactionStep) !== Boolean(prevStep.isCompactionStep)) return false;
  if (
    Number(nextStep.inputTokens || 0) !== Number(prevStep.inputTokens || 0) ||
    Number(nextStep.cacheReadTokens || 0) !== Number(prevStep.cacheReadTokens || 0) ||
    Number(nextStep.outputTokens || 0) !== Number(prevStep.outputTokens || 0)
  ) {
    return false;
  }
  const nextTs = Number(nextStep.createdAtMs || 0);
  const prevTs = Number(prevStep.createdAtMs || 0);
  if (nextTs > 0 && prevTs > 0 && Math.abs(nextTs - prevTs) > 2000) {
    return false;
  }
  return true;
}

function isSameStepSlot(nextStep, prevStep) {
  if (!nextStep || !prevStep || typeof nextStep !== 'object' || typeof prevStep !== 'object') {
    return false;
  }
  if (Number(nextStep.stepIndex) !== Number(prevStep.stepIndex)) return false;
  if (Boolean(nextStep.isCompactionStep) !== Boolean(prevStep.isCompactionStep)) return false;
  if (Boolean(nextStep.isImageGenStep) !== Boolean(prevStep.isImageGenStep)) return false;
  const nextTs = Number(nextStep.createdAtMs || 0);
  const prevTs = Number(prevStep.createdAtMs || 0);
  if (nextTs > 0 && prevTs > 0) {
    if (Math.abs(nextTs - prevTs) > 2000) return false;
    if (
      nextTs !== prevTs &&
      prevStep.isComplete === true &&
      nextStep.isComplete === true &&
      (Number(nextStep.inputTokens || 0) !== Number(prevStep.inputTokens || 0) ||
        Number(nextStep.cacheReadTokens || 0) !== Number(prevStep.cacheReadTokens || 0) ||
        Number(nextStep.outputTokens || 0) !== Number(prevStep.outputTokens || 0))
    ) {
      return false;
    }
    return true;
  }
  const prevHasTokens =
    Number(prevStep.inputTokens || 0) +
      Number(prevStep.cacheReadTokens || 0) +
      Number(prevStep.outputTokens || 0) >
    0;
  if (
    prevHasTokens &&
    prevStep.isComplete !== false &&
    (Number(nextStep.inputTokens || 0) !== Number(prevStep.inputTokens || 0) ||
      Number(nextStep.cacheReadTokens || 0) !== Number(prevStep.cacheReadTokens || 0) ||
      Number(nextStep.outputTokens || 0) !== Number(prevStep.outputTokens || 0))
  ) {
    return false;
  }
  return true;
}

/**
 * 宿主执行「撤销到此处」回退对话分支时，保留已发生过的历史调用步骤并标记 `isReverted: true`，
 * 确保历史 Token / 费用 / 额度统计不回缩，同时支持回退后继续在同一 `stepIndex` 上分叉产生新步骤。
 */
export function mergeRetainedRevertedSteps(liveSteps, prev) {
  const safeLive = Array.isArray(liveSteps) ? liveSteps : [];
  if (!prev || prev.offlineTranscriptFallback) return safeLive;
  const isLegacySchemaPrev =
    !prev.contextLimitTelemetry ||
    !prev.speedClearedTelemetry ||
    !prev.turnRailTelemetry ||
    Number(prev.contextGroupsTelemetry || 0) < 3 ||
    Number(prev.anomalyTelemetry || 0) < 2 ||
    !prev.imageGenTelemetry;
  if (isLegacySchemaPrev) return safeLive;
  const prevSteps = Array.isArray(prev.steps) ? prev.steps : [];
  if (prevSteps.length === 0) return safeLive;

  const liveByIndex = new Map();
  for (const st of safeLive) {
    if (!st || typeof st !== 'object') continue;
    const idx = Number(st.stepIndex);
    if (Number.isFinite(idx)) {
      liveByIndex.set(idx, st);
    }
  }

  const retainedReverted = [];
  for (const ps of prevSteps) {
    if (!ps || typeof ps !== 'object' || ps.isFailedAttemptStep) continue;
    const idx = Number(ps.stepIndex);
    const liveMatch = Number.isFinite(idx) ? liveByIndex.get(idx) : null;
    if (ps.isReverted) {
      if (liveMatch && isSameHistoricalStep(liveMatch, ps)) {
        continue;
      }
      retainedReverted.push(ps);
      continue;
    }
    if (!liveMatch || !isSameStepSlot(liveMatch, ps)) {
      retainedReverted.push({ ...ps, isReverted: true });
    }
  }

  if (retainedReverted.length === 0) return safeLive;

  const merged = [...safeLive, ...retainedReverted];
  merged.sort((a, b) => {
    const ta = Number(a?.createdAtMs || 0);
    const tb = Number(b?.createdAtMs || 0);
    if (ta !== tb) return ta - tb;
    const ia = Number(a?.stepIndex ?? 0);
    const ib = Number(b?.stepIndex ?? 0);
    if (ia !== ib) return ia - ib;
    return (a?.isReverted ? 0 : 1) - (b?.isReverted ? 0 : 1);
  });
  return merged;
}

/**
 * 宿主只保留末尾一条完整 `gen_metadata` 并裁剪历史拆解；对话运行或回退重扫时，
 * 为当前活跃窗口内（最近压缩前锚点至末尾，最多保留 64 步）完全匹配的未变更历史步保留已缓存的 `contextBreakdown`，
 * 同时维护紧凑的 5 通道静态基线，确保回退到任意较早轮次后上下文窗口拆解不归零。
 */
export function preserveCachedContextTelemetry(steps, prev) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return {
      steps,
      lastKnownStaticContext: prev?.lastKnownStaticContext || null,
    };
  }

  let preservedSteps = steps;
  const prevSteps = Array.isArray(prev?.steps) ? prev.steps : [];
  if (prevSteps.length > 0) {
    const prevWithBdByIdx = new Map();
    for (const ps of prevSteps) {
      if (!ps || typeof ps !== 'object' || !ps.contextBreakdown) continue;
      const idx = Number(ps.stepIndex);
      if (Number.isFinite(idx) && (!ps.isReverted || !prevWithBdByIdx.has(idx))) {
        prevWithBdByIdx.set(idx, ps);
      }
    }

    if (prevWithBdByIdx.size > 0) {
      let lastCompIdx = -1;
      for (let i = steps.length - 1; i >= 0; i -= 1) {
        if (steps[i]?.isCompactionStep) {
          lastCompIdx = i;
          break;
        }
      }
      let keepStartIdx = Math.max(0, steps.length - MAX_PRESERVED_BREAKDOWN_STEPS);
      if (lastCompIdx >= 0) {
        const anchorIdx = Math.max(0, lastCompIdx - 1);
        keepStartIdx = Math.max(keepStartIdx, anchorIdx);
      }

      let mutated = false;
      const nextList = steps.map((st, pos) => {
        if (!st || st.isCompactionStep || st.contextBreakdown || pos < keepStartIdx) {
          return st;
        }
        const idx = Number(st.stepIndex);
        const matchedPrev = Number.isFinite(idx) ? prevWithBdByIdx.get(idx) : null;
        if (!matchedPrev || !isSameHistoricalStep(st, matchedPrev)) {
          return st;
        }
        mutated = true;
        return {
          ...st,
          contextBreakdown: matchedPrev.contextBreakdown,
          ...(!st.reportedContextLimitTokens && matchedPrev.reportedContextLimitTokens
            ? {
                reportedContextLimitTokens: matchedPrev.reportedContextLimitTokens,
                maxContextBudgetTokens: matchedPrev.maxContextBudgetTokens,
              }
            : {}),
        };
      });
      if (mutated) {
        preservedSteps = nextList;
      }
    }
  }

  let lastKnownStaticContext = null;
  for (let i = preservedSteps.length - 1; i >= 0; i -= 1) {
    const extracted = extractStaticContextFromStep(preservedSteps[i]);
    if (extracted) {
      lastKnownStaticContext = extracted;
      break;
    }
  }
  if (!lastKnownStaticContext && prev?.lastKnownStaticContext) {
    lastKnownStaticContext = prev.lastKnownStaticContext;
  }

  return { steps: preservedSteps, lastKnownStaticContext };
}

export function attachStepAccountOwners(steps, prev, currentAccountName, entryAccountName) {
  if (!Array.isArray(steps) || steps.length === 0) return steps;
  const activeOwner = normalizeScannerOwnerAccount(currentAccountName);
  const entryOwner = normalizeScannerOwnerAccount(entryAccountName);
  const prevOwner = normalizeScannerOwnerAccount(prev?.accountName);
  const prevSteps = Array.isArray(prev?.steps) ? prev.steps : [];

  if (prevSteps.length === 0) {
    const initialOwner = prevOwner || activeOwner || entryOwner;
    if (!initialOwner || initialOwner === entryOwner) return steps;
    return steps.map((s) => ({ ...s, accountName: initialOwner }));
  }

  const prevByIndex = new Map();
  let maxPrevStepIndex = -1;
  let maxPrevCreatedAtMs = 0;
  for (const ps of prevSteps) {
    if (!ps || typeof ps !== 'object') continue;
    const idx = Number(ps.stepIndex);
    if (Number.isFinite(idx)) {
      if (!ps.isReverted) {
        prevByIndex.set(idx, ps);
      }
      if (idx > maxPrevStepIndex) maxPrevStepIndex = idx;
    }
    const cMs = Number(ps.createdAtMs || 0);
    if (cMs > maxPrevCreatedAtMs) maxPrevCreatedAtMs = cMs;
  }

  let mutated = false;
  const out = steps.map((s) => {
    const idx = Number(s?.stepIndex);
    const candidatePrev = Number.isFinite(idx) ? prevByIndex.get(idx) : null;
    const matchedPrev = candidatePrev && isSameStepSlot(s, candidatePrev) ? candidatePrev : null;
    let stepOwner = '';
    if (matchedPrev) {
      stepOwner = normalizeScannerOwnerAccount(matchedPrev.accountName) || prevOwner;
    } else {
      const cMs = Number(s?.createdAtMs || 0);
      const hasComparableTs = cMs > 0 && maxPrevCreatedAtMs > 0;
      const isHistoricalBackfill = hasComparableTs
        ? cMs <= maxPrevCreatedAtMs
        : !candidatePrev && Number.isFinite(idx) && maxPrevStepIndex >= 0 && idx <= maxPrevStepIndex;
      stepOwner = isHistoricalBackfill ? prevOwner || activeOwner : activeOwner || prevOwner;
    }
    const storedAccount = stepOwner && stepOwner !== entryOwner ? stepOwner : undefined;
    if (s?.accountName === storedAccount) return s;
    mutated = true;
    if (storedAccount) {
      return { ...s, accountName: storedAccount };
    }
    const { accountName: _removed, ...rest } = s;
    return rest;
  });
  return mutated ? out : steps;
}
export function isUserInputRawStep(step) {
  if (!step || typeof step !== 'object') return false;
  const t = String(step.type || '').toUpperCase();
  return t.includes('USER_INPUT') || Boolean(step.userInput && typeof step.userInput === 'object');
}

export function resolveTurnTaskStepsFromRaw(rawSteps, prevTaskSteps = null) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    return prevTaskSteps || null;
  }
  let lastUserPos = -1;
  for (let i = rawSteps.length - 1; i >= 0; i -= 1) {
    if (isUserInputRawStep(rawSteps[i])) {
      lastUserPos = i;
      break;
    }
  }
  if (lastUserPos >= 0) {
    return extractLatestTaskSteps(rawSteps, lastUserPos + 1);
  }
  return extractLatestTaskSteps(rawSteps, 0) || prevTaskSteps || null;
}

export function mergeLiveStepsWithActiveBackgroundTasks(rawSteps, activeBackgroundTasks) {
  const base = Array.isArray(rawSteps) ? rawSteps : [];
  if (!Array.isArray(activeBackgroundTasks) || activeBackgroundTasks.length === 0) {
    return base;
  }
  if (base.length === 0) {
    return activeBackgroundTasks;
  }
  const existingIdx = new Set();
  for (const st of base) {
    const idx = Number(st?.idx ?? st?.metadata?.sourceTrajectoryStepInfo?.stepIndex);
    if (Number.isFinite(idx)) existingIdx.add(idx);
  }
  const missing = [];
  for (const bg of activeBackgroundTasks) {
    const idx = Number(bg?.idx ?? bg?.metadata?.sourceTrajectoryStepInfo?.stepIndex);
    if (!Number.isFinite(idx) || !existingIdx.has(idx)) {
      missing.push(bg);
    }
  }
  return missing.length > 0 ? [...missing, ...base] : base;
}

export function collectOrchestratorExecModelsFromRaw(rawSteps = [], generatorMeta = []) {
  const out = new Set();
  const collectPc = (pc) => {
    const execModel = pc?.planExecuteConfig?.executionModel;
    if (typeof execModel !== 'string' || !execModel.trim()) return;
    const cleanExec = execModel.trim();
    const cleanPlan = String(pc?.planModel || '').trim();
    if (
      /orchestrator|MODEL_PLACEHOLDER_M(?:667|681|537)\b/i.test(
        `${pc?.modelName || ''} ${cleanPlan}`
      ) ||
      (cleanPlan && cleanExec !== cleanPlan)
    ) {
      out.add(cleanExec);
    }
  };
  for (const gm of generatorMeta || []) {
    collectPc(gm?.plannerConfig);
  }
  for (const st of rawSteps || []) {
    const inlineList = st?.metadata?.generatorMetadata;
    if (Array.isArray(inlineList)) {
      for (const g of inlineList) collectPc(g?.plannerConfig);
    }
  }
  return Array.from(out);
}

export function findLastExplicitDonorStep(steps, maxCount) {
  const limit = Math.min(Array.isArray(steps) ? steps.length : 0, maxCount);
  for (let i = limit - 1; i >= 0; i -= 1) {
    const st = steps[i];
    if (
      st &&
      !st.isImageGenStep &&
      st.modelKey &&
      st.modelKey !== 'unknown' &&
      st.modelSource !== 'inferred_compaction' &&
      st.modelSource !== 'legacy_unverified'
    ) {
      return st;
    }
  }
  return null;
}

export function filterClonedTrajectorySteps(rawSteps, generatorMeta, targetCidLower) {
  if (!targetCidLower) {
    return { steps: rawSteps || [], generatorMeta: generatorMeta || [] };
  }
  const filteredSteps = (rawSteps || []).filter((s) => {
    const originCid = String(s?.metadata?.sourceTrajectoryStepInfo?.cascadeId || '')
      .trim()
      .toLowerCase();
    return !originCid || originCid === targetCidLower;
  });
  const filteredGen = (generatorMeta || []).filter((gm) => {
    const gmCid = String(gm?.chatModel?.customMetadata?.cascade_id || '')
      .trim()
      .toLowerCase();
    return !gmCid || gmCid === targetCidLower;
  });
  return { steps: filteredSteps, generatorMeta: filteredGen };
}

/**
 * 清洗并裁剪 `subagentSpec`，仅保留 UI 与分组所需的 `typeName` 和 `role`，
 * 剔除体积较大的 `initialPrompt`，避免膨胀 `trajectory_usage_cache.json`。
 *
 * @param {object|null|undefined} rawSpec
 * @returns {{ typeName: string, role: string } | null}
 */
export function sanitizeSubagentSpec(rawSpec) {
  if (!rawSpec || typeof rawSpec !== 'object') return null;
  const typeName = String(rawSpec.typeName || '').trim();
  const role = String(rawSpec.role || '').trim();
  if (!typeName && !role) return null;
  return { typeName, role };
}

/**
 * 按字段合并两个来源的 `subagentSpec`，避免仅含 `typeName` 的元数据覆盖掉父步骤中的 `role`。
 *
 * @param {object|null|undefined} primary
 * @param {object|null|undefined} secondary
 * @returns {{ typeName: string, role: string } | null}
 */
export function mergeSubagentSpecs(primary, secondary) {
  const a = sanitizeSubagentSpec(primary);
  const b = sanitizeSubagentSpec(secondary);
  if (!a && !b) return null;
  return {
    typeName: a?.typeName || b?.typeName || '',
    role: a?.role || b?.role || '',
  };
}

/**
 * 从主/父会话的原始轨迹步骤 (`CORTEX_STEP_TYPE_INVOKE_SUBAGENT`) 中提取派生子代理列表。
 *
 * @param {object[]} [rawSteps=[]]
 * @returns {Array<{ cascadeId: string, role: string, typeName: string, createdTimeMs: number, spawnOrder: number }>}
 */
export function extractSubagentRefsFromSteps(rawSteps = []) {
  const refsMap = new Map();
  let orderCounter = 0;
  for (const st of rawSteps || []) {
    const inv = st?.invokeSubagent;
    if (!inv) continue;
    let toolArgs = {};
    const argsJson = st?.metadata?.toolCall?.argumentsJson;
    if (typeof argsJson === 'string' && argsJson.trim()) {
      try {
        toolArgs = JSON.parse(argsJson);
      } catch {
        // 忽略非标准 JSON
      }
    }
    const subSpecs = Array.isArray(inv.subagents) ? inv.subagents : [];
    const results = Array.isArray(inv.results) ? inv.results : [];
    const createdTimeMs = parseIsoMs(st?.metadata?.createdAt) || 0;
    const count = Math.max(
      subSpecs.length,
      results.length,
      inv.conversationId || inv.subagentConversationId ? 1 : 0
    );
    for (let idx = 0; idx < count; idx++) {
      const resItem = results[idx] || {};
      const specItem = subSpecs[idx] || (subSpecs.length === 1 ? subSpecs[0] : {}) || {};
      const fallbackInvCid =
        idx === 0 || count === 1 ? inv.conversationId || inv.subagentConversationId || '' : '';
      const cid = String(
        resItem.conversationId ||
          resItem.subagentConversationId ||
          resItem.cascadeId ||
          specItem.conversationId ||
          specItem.subagentConversationId ||
          specItem.cascadeId ||
          fallbackInvCid
      )
        .trim()
        .toLowerCase();
      if (!cid) continue;
      const role = String(specItem.role || toolArgs.Role || toolArgs.role || '').trim();
      const typeName = String(
        specItem.typeName || toolArgs.TypeName || toolArgs.typeName || ''
      ).trim();
      const prev = refsMap.get(cid);
      refsMap.set(cid, {
        cascadeId: cid,
        role: role || prev?.role || '',
        typeName: typeName || prev?.typeName || '',
        createdTimeMs: createdTimeMs || prev?.createdTimeMs || 0,
        spawnOrder: prev ? prev.spawnOrder : orderCounter++,
      });
    }
  }
  return Array.from(refsMap.values());
}

/**
 * 从 `GetCascadeTrajectory` 响应的 `trajectory.metadata` 中提取子代理归属关系与角色元数据。
 *
 * @param {object} trajRes
 * @param {object} [fallback={}]
 */
export function extractTrajectorySubagentMeta(trajRes, fallback = {}) {
  const meta =
    trajRes?.trajectory?.metadata ||
    trajRes?.trajectory?.trajectoryMetadata ||
    trajRes?.trajectoryMetadata ||
    {};
  const parentConversationId = String(
    meta.parentConversationId || fallback.parentConversationId || ''
  )
    .trim()
    .toLowerCase();
  const rootConversationId = String(
    meta.rootConversationId || fallback.rootConversationId || parentConversationId || ''
  )
    .trim()
    .toLowerCase();
  const subagentSpec = mergeSubagentSpecs(meta.subagentSpec, fallback.subagentSpec);
  const agentScriptName = String(
    meta.agentScript?.name || fallback.agentScriptName || ''
  ).trim();
  const createdTimeMs =
    parseIsoMs(meta.createdAt || meta.createdTime) || fallback.createdTimeMs || 0;
  return {
    parentConversationId,
    rootConversationId,
    subagentSpec,
    agentScriptName,
    createdTimeMs,
  };
}


export function hasMissingTurnRailFields(cached) {
  if (cached?._stepFlags) {
    return Boolean(cached._stepFlags.hasMissingTurnRailFields);
  }
  const steps = cached?.steps || [];
  const lastCachedStep = steps[steps.length - 1];
  if (!lastCachedStep) return false;
  return !Object.prototype.hasOwnProperty.call(lastCachedStep, 'turnIndex');
}

export function hasDroppedContextGroups(cached) {
  const grpVer = Number(cached?.contextGroupsTelemetry || 0);
  if (grpVer >= 3) return false;
  const steps = cached?.steps || [];
  if (grpVer === 2) {
    if (cached?._stepFlags) {
      return steps.length > 0 && !cached._stepFlags.hasAnyContextBreakdown;
    }
    return steps.length > 0 && !steps.some((st) => Boolean(st?.contextBreakdown));
  }
  if (steps.some((st) => st?.isCompactionStep)) {
    return true;
  }
  if (cached?.contextGroupsTelemetry) return false;
  for (let i = steps.length - 1; i >= 0; i--) {
    const st = steps[i];
    if (!st || st.isCompactionStep) break;
    if (st.contextBreakdown) {
      const cb = st.contextBreakdown;
      const cbSum =
        Number(cb.totalTokens || 0) ||
        Number(cb.messagesTokens || 0) +
          Number(cb.systemToolsTokens || 0) +
          Number(cb.mcpToolsTokens || 0) +
          Number(cb.skillsTokens || 0) +
          Number(cb.systemPromptTokens || 0) +
          Number(cb.userRulesTokens || 0);
      return Number(st.estimatedContextTokens || 0) > cbSum;
    }
  }
  return false;
}

export function needsWakeupTurnRefresh(conv, cached) {
  if (!conv?.isSubagent || conv.isSideQuestion || cached?.wakeupTurnTelemetry) return false;
  if (cached?._stepFlags) {
    return (cached.steps?.length || 0) > 0 && !cached._stepFlags.hasAnyTurnIndex;
  }
  const steps = cached?.steps || [];
  return steps.length > 0 && steps.every((s) => !s?.turnIndex);
}
