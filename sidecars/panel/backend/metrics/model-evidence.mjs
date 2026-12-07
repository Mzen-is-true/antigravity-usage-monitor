/** @fileoverview 模型、异常、图片及压缩归因证据；纯计算，不持有业务状态。 */

import {
  duration,
} from './measurement.mjs';

export const ANOMALY_SEVERITY_PRIORITY = Object.freeze({
  rate_limit: 9,
  auth_or_model: 8,
  timeout: 7,
  capacity: 6,
  disconnect: 5,
  upstream: 4,
  model_output: 3,
  safety: 2,
  error: 1,
  canceled: 0,
});

/**
 * 将模型调用重试、超时或错误文本归类为标准化异常类型。
 *
 * @param {string} [rawError='']
 * @param {{ reasonCode?: number, errorCode?: number, isCanceled?: boolean }} [opts]
 * @returns {'timeout'|'rate_limit'|'capacity'|'disconnect'|'upstream'|'model_output'|'safety'|'auth_or_model'|'canceled'|'error'}
 */
export function classifyStepAnomalyError(
  rawError = '',
  { reasonCode = 0, errorCode = 0, isCanceled = false } = {}
) {
  const s = String(rawError || '').trim();
  if (isCanceled || /context canceled by user|stream reading error:\s*context canceled/i.test(s)) {
    return 'canceled';
  }
  if (reasonCode === 2 || /model output error|model produced invalid output|invalid tool call/i.test(s)) {
    return 'model_output';
  }
  if (
    errorCode === 429 ||
    /\b429\b|RESOURCE_EXHAUSTED|quota reached|rate.?limit/i.test(s)
  ) {
    return 'rate_limit';
  }
  if (
    /stream idle timeout|TLS handshake timeout|i\/o timeout|context deadline exceeded|\btimeout\b/i.test(
      s
    )
  ) {
    return 'timeout';
  }
  const isTransportDisconnect =
    /wsarecv|wsasend|forcibly closed|connection reset|broken pipe|ECONNRESET|unexpected EOF|:\s*EOF\b|The stream was interrupted|no such host|dial tcp|tls:|bad record MAC/i.test(
      s
    );
  // gRPC/Connect 的传输层失败同样带 `unavailable:` 前缀：仅当不含断连特征时才把 UNAVAILABLE 视为容量不足
  if (
    errorCode === 503 ||
    /\b503\b|No capacity available|overloaded|high demand/i.test(s) ||
    (/UNAVAILABLE/i.test(s) && !isTransportDisconnect)
  ) {
    return 'capacity';
  }
  if (isTransportDisconnect) {
    return 'disconnect';
  }
  if (/safety filter|content safety|sensitive words/i.test(s)) {
    return 'safety';
  }
  if (
    errorCode === 500 ||
    errorCode === 502 ||
    errorCode === 504 ||
    /\b(?:500|502|504)\b|\bINTERNAL\b|BAD_GATEWAY/i.test(s)
  ) {
    return 'upstream';
  }
  if (
    errorCode === 400 ||
    errorCode === 401 ||
    errorCode === 403 ||
    errorCode === 404 ||
    /\b(?:400|401|403|404)\b|PERMISSION_DENIED|UNAUTHENTICATED|FAILED_PRECONDITION|NOT_FOUND|unknown model|unsupported mime/i.test(
      s
    )
  ) {
    return 'auth_or_model';
  }
  return 'error';
}

function cleanAnomalyErrorExcerpt(rawText) {
  let s = String(rawText || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  s = s.replace(/^API error \(attempt \d+\):\s*/i, '');
  s = s.replace(/^agent executor error:\s*generating and executing:\s*/i, '');
  s = s.replace(/^request failed:\s*/i, '');
  return s.length > 180 ? `${s.slice(0, 179)}…` : s;
}

function isUsageMonitorHookReportMessage(rawText) {
  const cleaned = String(rawText || '').replace(/\x1b\[[0-9;]*m/g, '').trim();
  return /^Usage Monitor\s*(?:·|\||:)/i.test(cleaned);
}

function extractErrorStepPayload(step) {
  if (!step || typeof step !== 'object') return null;
  const em = step.errorMessage;
  const errObj = em?.error && typeof em.error === 'object' ? em.error : em;
  const shortErr = String(
    errObj?.shortError ||
      errObj?.message ||
      step.error ||
      ''
  ).trim();
  const userMsg = String(errObj?.userErrorMessage || errObj?.userMessage || '').trim();
  const fallbackContent =
    !shortErr && !userMsg && typeof step.content === 'string'
      ? step.content.replace(/^Error:\s*/i, '').trim()
      : '';
  const message = shortErr || userMsg || fallbackContent;
  if (!message || isUsageMonitorHookReportMessage(message)) return null;
  const errorCode = Number(errObj?.errorCode || 0) || 0;
  const terminal = Boolean(em?.shouldShowUser);
  return { message, userMsg, errorCode, terminal };
}

export function buildStepAnomalyRecord(step, meta, chat, pendingErrorSteps = []) {
  const retryInfosRaw = [
    ...(Array.isArray(chat?.retryInfos) ? chat.retryInfos : []),
    ...(Array.isArray(meta?.retryInfos) ? meta.retryInfos : []),
  ];
  const retryErrorEntries = [];
  for (let i = 0; i < retryInfosRaw.length; i += 1) {
    const ri = retryInfosRaw[i];
    if (!ri || typeof ri !== 'object') continue;
    const errText = String(ri.error || ri.errorMessage || '').trim();
    const reasonCode = Number(ri.reasonCode || 0) || 0;
    const delaySec = duration(ri.retryDelay);
    if (!errText && !(reasonCode > 0 && reasonCode !== 3)) continue;
    const kind = classifyStepAnomalyError(errText, { reasonCode });
    // 纯用户取消且无其他重试时不重复打告警微标（速度列已有「已取消」）
    if (kind === 'canceled') continue;
    retryErrorEntries.push({
      attempt: retryErrorEntries.length + 1,
      kind,
      delaySec: delaySec != null && delaySec > 0 ? +delaySec.toFixed(1) : 0,
      message: cleanAnomalyErrorExcerpt(errText),
      terminal: reasonCode === 3,
      source: 'retry',
    });
  }

  const events = [...retryErrorEntries];
  const declaredRetryCount = Math.max(0, Math.floor(Number(chat?.retryCount || 0)));

  // 合并同一轮前置 ERROR_MESSAGE 步骤（对已被 retryInfos 记录的同源重试做去重，保留断流续跑/安全过滤/离线日志补充）
  const usedRetryKinds = new Map();
  for (const ev of retryErrorEntries) {
    usedRetryKinds.set(ev.kind, (usedRetryKinds.get(ev.kind) || 0) + 1);
  }
  const matchedKindBudget = new Map(usedRetryKinds);

  for (const errStep of pendingErrorSteps || []) {
    const info = extractErrorStepPayload(errStep);
    if (!info) continue;
    const kind = classifyStepAnomalyError(info.message, { errorCode: info.errorCode });
    if (kind === 'canceled') continue;
    const isInterruptOrSafety =
      kind === 'safety' ||
      /The stream was interrupted/i.test(info.message) ||
      info.terminal;
    if (!isInterruptOrSafety) {
      const rem = matchedKindBudget.get(kind) || 0;
      if (rem > 0) {
        matchedKindBudget.set(kind, rem - 1);
        continue;
      }
    }
    events.push({
      attempt: events.length + 1,
      kind,
      delaySec: 0,
      message: cleanAnomalyErrorExcerpt(info.message),
      terminal: Boolean(info.terminal),
      source: 'error_step',
    });
  }

  const isStatusError = step?.status === 'CORTEX_STEP_STATUS_ERROR';
  const isStatusInterrupted = step?.status === 'CORTEX_STEP_STATUS_INTERRUPTED';
  if (events.length === 0 && (isStatusError || isStatusInterrupted)) {
    events.push({
      attempt: 1,
      kind: isStatusInterrupted ? 'disconnect' : 'error',
      delaySec: 0,
      message: '',
      terminal: isStatusError,
      source: 'status',
    });
  }

  const count = Math.max(events.length, declaredRetryCount);
  if (count <= 0) return null;

  if (events.length === 0 && declaredRetryCount > 0) {
    events.push({
      attempt: 1,
      kind: 'error',
      delaySec: 0,
      message: '',
      terminal: false,
      source: 'retry_count',
    });
  }

  const kinds = {};
  let totalDelaySec = 0;
  let hasDanger = isStatusError;
  for (const ev of events) {
    kinds[ev.kind] = (kinds[ev.kind] || 0) + 1;
    if (ev.delaySec > 0) totalDelaySec += ev.delaySec;
    if (ev.terminal || ev.kind === 'rate_limit' || ev.kind === 'auth_or_model') {
      hasDanger = true;
    }
  }
  // 归并主分类：按出现次数降序，同次数按严重度优先级决胜
  let primaryKind = events[0].kind;
  let bestCount = -1;
  let bestPrio = -1;
  for (const [k, c] of Object.entries(kinds)) {
    const prio = ANOMALY_SEVERITY_PRIORITY[k] ?? 1;
    if (c > bestCount || (c === bestCount && prio > bestPrio)) {
      primaryKind = k;
      bestCount = c;
      bestPrio = prio;
    }
  }

  const roundedDelay = totalDelaySec > 0 ? +totalDelaySec.toFixed(1) : 0;
  const severity = hasDanger ? 'danger' : 'warn';
  const compactEvents = events.slice(0, 6).map((ev, idx) => ({
    attempt: idx + 1,
    kind: ev.kind,
    ...(ev.delaySec > 0 ? { delaySec: ev.delaySec } : {}),
    ...(ev.message ? { message: ev.message } : {}),
    ...(ev.terminal ? { terminal: true } : {}),
  }));
  const kindSig = Object.entries(kinds)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
  const sig = `${primaryKind}:${count}:${severity}:${roundedDelay}:${kindSig}`;
  return {
    anomaly: {
      count,
      primaryKind,
      severity,
      totalDelaySec: roundedDelay,
      kinds,
      events: compactEvents,
    },
    anomalySig: sig,
  };
}

/**
 * 从原始轨迹步骤数组与生成器元数据中提取标准化模型步骤指标。
 *
 * 核心处理流程说明：
 * 1. **模型身份 5 级证据链优先级（由高到低）**：
 *    依次检查本请求自身的 5 个字段来源，取首个非空且非占位符（排除 `0`、`unknown`、`MODEL_UNSPECIFIED`、`MODEL_UNKNOWN`）的值：
 *    - 优先级 1：`usage.model`（步骤内 `modelUsage` 或 `retryInfos[0].usage` 记录的模型标识）
 *    - 优先级 2：`chat.usage.model`（关联 `generatorMetadata.chatModel.usage` 记录的模型标识）
 *    - 优先级 3：`chat.model`（`chatModel` 请求级模型标识）
 *    - 优先级 4：`metadata.generatorModel`（步骤 `metadata` 顶层记录的生成模型）
 *    - 优先级 5：`chat.responseModel`（上游返回的具体响应模型名）
 * 2. **测速过滤与排除原因（`timingReason` / `speedReason`）**：
 *    - `'canceled'`：生成已取消，保留用量但不参与测速；
 *    - `'incomplete_or_invalid_timing'`：没有完成生成的证据，或总耗时 `totalDurationSec` 缺失/非正数；
 *    - `'invalid_output_tokens'`：`outputTokens` 不是合法的非负安全整数；
 *    - `'short_timing'`：请求总耗时低于 `MIN_SPEED_DURATION_SECONDS`（0.5s），易受计时器粒度噪声干扰；
 *    - `'inconsistent_timing'`：原生首字延迟 `nativeTtftSec` 大于请求总耗时 `totalDurationSec + 0.01s`（时钟或元数据自相矛盾）；
 *    - `'compaction'` / `'short_sample'`：单步吞吐率可计算，但属于上下文压缩检查点步骤（`CORTEX_STEP_TYPE_CHECKPOINT`）
 *      或输出不足 `MIN_MEAN_OUTPUT_TOKENS`（50 Tokens），因此从平均速度样本（`speedSampleEligible`）中剔除。
 * 3. **末尾步骤上下文回填逻辑**：
 *    若轨迹最后一个模型步骤本身未携带 `contextBreakdown`（例如末尾步骤为轻量更新或缺少内联 `chatModel`），
 *    但整条轨迹的 `generatorMetadata` 中存在最近的 `latestBreakdownChat`，则将该上下文构成与最大预算回填至末尾步骤，
 *    确保面板展示的当前会话上下文水位不丢失。
 *
 * @param {Array<object>} [rawSteps=[]] 原始 Cortex 步骤数组
 * @param {Array<object>} [generatorMetadata=[]] 轨迹级生成器元数据列表
 * @returns {Array<object>} 标准化并完成压缩步骤模型推断的步骤指标列表
 */
const IMAGE_REF_INPUT_TOKENS = 560;

export function isGenerateImageStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (step.generateImage && typeof step.generateImage === 'object') return true;
  const t = String(step.type || '').trim().toUpperCase();
  if (t === 'CORTEX_STEP_TYPE_GENERATE_IMAGE' || t === 'GENERATE_IMAGE') return true;
  const toolName = String(step?.metadata?.toolCall?.name || '')
    .trim()
    .replace(/^default_api:/i, '')
    .toLowerCase();
  return toolName === 'generate_image';
}

function estimatePromptTextTokens(text) {
  const s = String(text || '').trim();
  if (!s) return 0;
  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) <= 0x7f) asciiChars += 1;
    else nonAsciiChars += 1;
  }
  return Math.max(1, Math.round(asciiChars * 0.25 + nonAsciiChars * 0.6));
}

function resolveImageGenResolutionTier(gi = {}, args = {}) {
  const w = Number(gi?.width || gi?.imageDimensions?.width) || 0;
  const h = Number(gi?.height || gi?.imageDimensions?.height) || 0;
  const maxDim = Math.max(w, h);
  const pixels = w > 0 && h > 0 ? w * h : 0;
  if (maxDim > 0) {
    if (maxDim <= 640 && (pixels === 0 || pixels <= 360_000)) return '0.5K';
    if (maxDim <= 1536 && (pixels === 0 || pixels <= 1_650_000)) return '1K';
    if (maxDim <= 2816 && (pixels === 0 || pixels <= 6_000_000)) return '2K';
    return '4K';
  }
  const rawSize = String(gi?.imageSize || args?.ImageSize || args?.imageSize || '')
    .trim()
    .toUpperCase();
  if (rawSize === '0.5K' || rawSize === '512' || rawSize === '512PX') return '0.5K';
  if (rawSize === '2K' || rawSize === '2048' || rawSize === '2048PX') return '2K';
  if (rawSize === '4K' || rawSize === '4096' || rawSize === '4096PX') return '4K';
  return '1K';
}

function resolveImageGenOutputTokens(modelId, resTier) {
  const m = String(modelId || '').toLowerCase();
  if (/2[._-]5[-_]flash[-_]image/.test(m)) {
    return 1290;
  }
  if (/3(?:[._-]\d+)?[-_]pro[-_]image/.test(m)) {
    return resTier === '4K' ? 2000 : 1120;
  }
  if (resTier === '0.5K') return 747;
  if (resTier === '2K') return 1680;
  if (resTier === '4K') return 2520;
  return 1120;
}

/**
 * 按 Google AI Studio 官方图片生成计费口径估算 `generate_image` 步骤的输入及输出等价 Token。
 *
 * @param {object} step
 * @param {boolean} hasGeneratedResult
 * @returns {{ modelName: string, inputTokens: number, outputTokens: number, aspectRatio: string, resolutionTier: string, imageName: string }}
 */
export function estimateImageGenStepUsage(step, hasGeneratedResult = true) {
  const gi = step?.generateImage && typeof step.generateImage === 'object' ? step.generateImage : {};
  let args = {};
  const rawArgs = step?.metadata?.toolCall?.argumentsJson;
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object') args = parsed;
    } catch {
      // 忽略半流式未闭合参数 JSON
    }
  } else if (rawArgs && typeof rawArgs === 'object') {
    args = rawArgs;
  }
  const modelName =
    String(gi.modelName || gi.model || args?.Model || args?.model || '').trim() ||
    'gemini-3.1-flash-image';
  const prompt = String(gi.prompt || args?.Prompt || args?.prompt || '').trim();
  const refImages = Array.isArray(args?.ImagePaths)
    ? args.ImagePaths.length
    : Array.isArray(args?.imagePaths)
      ? args.imagePaths.length
      : 0;
  const inputTokens = estimatePromptTextTokens(prompt) + refImages * IMAGE_REF_INPUT_TOKENS;
  const resolutionTier = resolveImageGenResolutionTier(gi, args);
  const outputTokens = hasGeneratedResult
    ? resolveImageGenOutputTokens(modelName, resolutionTier)
    : 0;
  const aspectRatio = String(gi.aspectRatio || args?.AspectRatio || args?.aspectRatio || '').trim();
  const imageName = String(gi.imageName || args?.ImageName || args?.imageName || '').trim();
  return {
    modelName,
    inputTokens,
    outputTokens,
    aspectRatio,
    resolutionTier,
    imageName,
  };
}

const INVALID_MODEL_VALUE_RE = /^(?:0|unknown|MODEL_(?:UNSPECIFIED|UNKNOWN))$/i;

export function isValidModelValue(value) {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !INVALID_MODEL_VALUE_RE.test(value.trim())
  );
}

function extractModelIdentityFromPlannerConfig(pc, sourcePrefix = 'plannerConfig') {
  if (!pc || typeof pc !== 'object') return null;
  const candidates = [
    [`${sourcePrefix}.planModel`, pc.planModel],
    [`${sourcePrefix}.requestedModel.model`, pc.requestedModel?.model],
    [`${sourcePrefix}.requestedModel.alias`, pc.requestedModel?.alias],
    [`${sourcePrefix}.modelName`, pc.modelName],
  ];
  const hit = candidates.find(([, v]) => isValidModelValue(v));
  if (!hit) return null;
  const modelKey = hit[1].trim();
  const rawModelName = isValidModelValue(pc.modelName) ? pc.modelName.trim() : '';
  const responseModel =
    rawModelName &&
    rawModelName !== modelKey &&
    !/^MODEL_PLACEHOLDER_/i.test(rawModelName)
      ? rawModelName
      : '';
  return {
    modelKey,
    modelSource: hit[0],
    responseModel,
    modelDisplayName: '',
    apiProvider: '',
  };
}

function extractModelIdentityFromGenMeta(gm, sourcePrefix = 'genMeta') {
  if (!gm || typeof gm !== 'object') return null;
  const chat = gm.chatModel;
  const customMeta = chat?.customMetadata || chat?.extraMeta || {};
  const candidates = [
    [`${sourcePrefix}.chat.usage.model`, chat?.usage?.model],
    [`${sourcePrefix}.chat.model`, chat?.model],
    [`${sourcePrefix}.chat.customMetadata.model_enum`, customMeta?.model_enum],
    [`${sourcePrefix}.chat.responseModel`, chat?.responseModel],
  ];
  const hit = candidates.find(([, v]) => isValidModelValue(v));
  const pcHit = extractModelIdentityFromPlannerConfig(
    gm.plannerConfig,
    `${sourcePrefix}.plannerConfig`
  );
  if (!hit && !pcHit) return null;

  const modelKey = hit ? hit[1].trim() : pcHit.modelKey;
  const modelSource = hit ? hit[0] : pcHit.modelSource;
  const modelDisplayName = String(chat?.modelDisplayName || '').trim();
  const explicitResp = isValidModelValue(chat?.responseModel) ? chat.responseModel.trim() : '';
  // 当上游已提供真实 modelDisplayName 时，避免用带档位后缀的 plannerConfig.modelName 干扰已知响应模型对齐
  const responseModel = explicitResp || (!modelDisplayName && pcHit?.responseModel ? pcHit.responseModel : '');
  const apiProvider = String(chat?.usage?.apiProvider || '').trim();
  return {
    modelKey,
    modelSource,
    responseModel,
    modelDisplayName,
    apiProvider,
  };
}

/**
 * 在首个 `PLANNER_RESPONSE` 产生 `modelUsage` 之前，按 5 级只读证据链还原失败轮次的目标模型：
 * 1. `gen_metadata` 按 `executionId` 精确关联（优先失败/未索引记录，包含 `modelDisplayName`）；
 * 2. `gen_metadata` 按 `last_step_index` 关联触发步；
 * 3. `USER_INPUT.userConfig.plannerConfig`（消息发出即落盘，早于构造 executor）；
 * 4. `executorMetadatas` 按 `executionId` 兜底；
 * 5. 错误文本中显式包含的 `MODEL_PLACEHOLDER_M*` 模型键。
 */
export function resolvePreErrorModelIdentity({
  turnStartSteps = [],
  errorSteps = [],
  genByExecutionId,
  genByLastStepIndex,
  execByExecutionId,
}) {
  const execIds = [];
  const seenExec = new Set();
  const pushExecId = (raw) => {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (id && !seenExec.has(id)) {
      seenExec.add(id);
      execIds.push(id);
    }
  };
  for (let i = errorSteps.length - 1; i >= 0; i -= 1) {
    pushExecId(errorSteps[i]?.metadata?.executionId);
  }
  for (let i = turnStartSteps.length - 1; i >= 0; i -= 1) {
    pushExecId(turnStartSteps[i]?.step?.metadata?.executionId);
  }

  for (const eid of execIds) {
    const gms = genByExecutionId.get(eid);
    if (!gms || gms.length === 0) continue;
    const ordered = [
      ...gms.filter((g) => Boolean(g?.error) || !Array.isArray(g?.stepIndices) || g.stepIndices.length === 0),
      ...gms.filter((g) => !g?.error && Array.isArray(g?.stepIndices) && g.stepIndices.length > 0),
    ];
    for (const gm of ordered) {
      const id = extractModelIdentityFromGenMeta(gm, 'pre_error.genMeta.execId');
      if (id) return id;
    }
  }

  for (let i = turnStartSteps.length - 1; i >= 0; i -= 1) {
    const startIdx = Number(turnStartSteps[i]?.stepIndex);
    if (!Number.isInteger(startIdx) || startIdx < 0) continue;
    const gms = genByLastStepIndex.get(startIdx);
    if (!gms || gms.length === 0) continue;
    for (let j = gms.length - 1; j >= 0; j -= 1) {
      const id = extractModelIdentityFromGenMeta(gms[j], 'pre_error.genMeta.stepIdx');
      if (id) return id;
    }
  }

  for (let i = turnStartSteps.length - 1; i >= 0; i -= 1) {
    const ui = turnStartSteps[i]?.step?.userInput;
    const pc = ui?.userConfig?.plannerConfig || ui?.cascadeConfig?.plannerConfig || null;
    const id = extractModelIdentityFromPlannerConfig(pc, 'pre_error.userInput');
    if (id) return id;
  }

  for (const eid of execIds) {
    const execMeta = execByExecutionId.get(eid);
    if (!execMeta) continue;
    const pc = execMeta.cascadeConfig?.plannerConfig || execMeta.plannerConfig || null;
    const id = extractModelIdentityFromPlannerConfig(pc, 'pre_error.executorMeta');
    if (id) return id;
  }

  for (let i = errorSteps.length - 1; i >= 0; i -= 1) {
    const payload = extractErrorStepPayload(errorSteps[i]);
    const match = String(payload?.message || '').match(/\b(MODEL_PLACEHOLDER_M\d+)\b/i);
    if (match && isValidModelValue(match[1])) {
      return {
        modelKey: match[1].toUpperCase(),
        modelSource: 'pre_error.errorMessage',
        responseModel: '',
        modelDisplayName: '',
        apiProvider: '',
      };
    }
  }

  return {
    modelKey: 'unknown',
    modelSource: 'unavailable',
    responseModel: '',
    modelDisplayName: '',
    apiProvider: '',
  };
}

/**
 * 为缺失显式模型标识的上下文压缩步骤（`isCompactionStep`）推断归属模型。
 *
 * 4 轮前后向邻居回退推断规则（仅选取拥有真实显式模型身份 `isExplicitDonor` 的步骤作为捐赠者）：
 * - **第 1 轮（前向同 Provider 优先）**：从当前位置向前（`idx - 1 -> 0`）查找首个 `apiProvider` 兼容的显式模型步骤；
 * - **第 2 轮（后向同 Provider 次之）**：若前向未找到，从当前位置向后（`idx + 1 -> steps.length - 1`）查找首个 `apiProvider` 兼容的显式模型步骤；
 * - **第 3 轮（前向任意显式模型回退）**：若仍未找到，忽略 Provider 限制，向前查找最近的任意显式模型步骤；
 * - **第 4 轮（后向任意显式模型兜底）**：最后向后查找最近的任意显式模型步骤。
 *
 * 命中后将 `modelKey` 补齐并将 `modelSource` 标记为 `'inferred_compaction'`，同时补齐同模型的 `responseModel` 与 `modelDisplayName`。
 *
 * @param {Array<object>} steps 已提取的步骤列表
 * @returns {Array<object>} 补齐压缩步骤模型归属后的步骤列表
 */
export function inferCompactionStepModels(steps) {
  if (!Array.isArray(steps) || steps.length < 2) {
    return steps;
  }

  const isExplicitDonor = (step) =>
    Boolean(
      step &&
        !step.isImageGenStep &&
        !step.isFailedAttemptStep &&
        step.modelKey &&
        step.modelKey !== 'unknown' &&
        step.modelSource !== 'inferred_compaction' &&
        step.modelSource !== 'legacy_unverified'
    );

  const isProviderCompatible = (target, donor) =>
    !target.apiProvider ||
    !donor.apiProvider ||
    target.apiProvider === donor.apiProvider;

  return steps.map((step, idx) => {
    if (!step?.isCompactionStep) {
      return step;
    }
    const needsModel = !step.modelKey || step.modelKey === 'unknown';
    const needsUpstream =
      step.modelSource === 'inferred_compaction' && !step.responseModel;
    if (!needsModel && !needsUpstream) {
      return step;
    }

    const canDonate = (cand) => {
      if (!isExplicitDonor(cand)) return false;
      if (!needsModel) {
        return cand.modelKey === step.modelKey && Boolean(cand.responseModel);
      }
      return true;
    };

    let donor = null;

    // 第 1 轮：前向查找同 API Provider 的最近显式模型步骤
    for (let j = idx - 1; j >= 0; j--) {
      if (canDonate(steps[j]) && isProviderCompatible(step, steps[j])) {
        donor = steps[j];
        break;
      }
    }
    // 第 2 轮：后向查找同 API Provider 的最近显式模型步骤
    if (!donor) {
      for (let j = idx + 1; j < steps.length; j++) {
        if (canDonate(steps[j]) && isProviderCompatible(step, steps[j])) {
          donor = steps[j];
          break;
        }
      }
    }
    // 第 3 轮：前向查找任意最近显式模型步骤
    if (!donor) {
      for (let j = idx - 1; j >= 0; j--) {
        if (canDonate(steps[j])) {
          donor = steps[j];
          break;
        }
      }
    }
    // 第 4 轮：后向查找任意最近显式模型步骤
    if (!donor) {
      for (let j = idx + 1; j < steps.length; j++) {
        if (canDonate(steps[j])) {
          donor = steps[j];
          break;
        }
      }
    }

    if (!donor) {
      return step;
    }

    const nextModelKey = needsModel ? donor.modelKey : step.modelKey;
    const nextModelSource = needsModel ? 'inferred_compaction' : step.modelSource;
    const donorSameModel = donor.modelKey === nextModelKey;
    const nextResponseModel =
      step.responseModel || (donorSameModel ? donor.responseModel || '' : '');
    const nextDisplayName =
      step.modelDisplayName || (donorSameModel ? donor.modelDisplayName || '' : '');
    const nextMaxBudget =
      !step.reportedContextLimitTokens && donor.maxContextBudgetTokens > 0
        ? donor.maxContextBudgetTokens
        : step.maxContextBudgetTokens;

    if (
      nextModelKey === step.modelKey &&
      nextModelSource === step.modelSource &&
      nextResponseModel === (step.responseModel || '') &&
      nextDisplayName === (step.modelDisplayName || '') &&
      nextMaxBudget === step.maxContextBudgetTokens
    ) {
      return step;
    }

    return {
      ...step,
      modelKey: nextModelKey,
      modelSource: nextModelSource,
      responseModel: nextResponseModel,
      modelDisplayName: nextDisplayName,
      maxContextBudgetTokens: nextMaxBudget,
    };
  });
}
