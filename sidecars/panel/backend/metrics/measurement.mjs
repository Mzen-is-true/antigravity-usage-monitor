/** @fileoverview 版本、数值、时间、速度与原始步骤访问；纯计算，不持有业务状态。 */


/** 速度测量口径版本号；当耗时或样本过滤算法变更时递增，用于触发旧版缓存测量字段失效重算 */
export const MEASUREMENT_VERSION = 4;

/** 模型身份归因版本号；当模型识别优先级或占位符清洗策略变更时递增 */
export const MODEL_IDENTITY_VERSION = 1;

/** 纳入有效测速的最小请求总耗时阈值（0.5 秒），过滤极短请求因时钟抖动导致的速率失真 */
export const MIN_SPEED_DURATION_SECONDS = 0.5;

/** 纳入平均吞吐率（Mean TPS）统计的最小输出 Token 数阈值（50 Tokens），避免短回复被首字延迟主导 */
export const MIN_MEAN_OUTPUT_TOKENS = 50;

/**
 * 解析 ISO-8601 时间戳字符串为亚毫秒精度的浮点毫秒时间戳。
 * 标准 `Date.parse` 仅保留到整数毫秒，本函数额外提取小数部分以保留亚毫秒精度。
 *
 * @param {unknown} value ISO-8601 时间戳字符串
 * @returns {number} 毫秒时间戳（含小数部分），解析失败时返回 0
 */
export function parseIsoMs(value) {
  if (typeof value !== 'string' || !value) {
    return 0;
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    return 0;
  }
  const fraction = value.match(/\.(\d+)(?:Z|[+-]\d{2}:?\d{2})$/i);
  if (!fraction) {
    return ms;
  }
  return Math.floor(ms / 1000) * 1000 + Number(`0.${fraction[1]}`) * 1000;
}

/**
 * 解析 Protobuf Duration 格式字符串（如 `"0.85s"`）为非负秒数。
 *
 * @param {unknown} value 原始耗时字符串
 * @returns {number | null} 非负秒数（浮点数），无效时返回 null
 */
export function duration(value) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?s$/.test(value)) {
    return null;
  }
  const n = Number(value.slice(0, -1));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * 校验输入值是否为合法的非负安全整数计数值（支持数字或纯数字字符串）。
 *
 * @param {unknown} value 待校验的 Token 计数值
 * @returns {boolean} 是否为合法非负安全整数
 */
export function validCount(value) {
  const isNumericType =
    typeof value === 'number' ||
    (typeof value === 'string' && /^\d+$/.test(value));
  if (!isNumericType) {
    return false;
  }
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 0;
}

/**
 * 将原始 Token 计数值安全归一化为非负整数；对负数、NaN、Infinity、空数组/对象或非法字符串统一回退为 0。
 *
 * @param {unknown} value
 * @returns {number}
 */
export function safeTokenCount(value) {
  if (validCount(value)) {
    return Number(value);
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const num = Number(value.trim());
    if (Number.isFinite(num) && num >= 0) {
      return Math.floor(num);
    }
  }
  return 0;
}

/**
 * 将 ISO-8601 时间戳解析为纳秒级 `BigInt` 时间戳。
 *
 * 为什么必须使用 `BigInt` 纳秒而非 `Number` 浮点数：
 * Unix 纪元纳秒时间戳数量级约为 `1.7e18`，已超出 IEEE-754 双精度浮点数 `Number.MAX_SAFE_INTEGER`（`9e15`）的精确表示范围。
 * 若直接转为 `Number` 或在毫秒级做四舍五入，原本 `499,999,999 ns`（499.999999ms）的请求会被舍入为 `0.500s`，
 * 从而错误跨过 `MIN_SPEED_DURATION_SECONDS`（0.5s）的有效性阈值。先以 `BigInt` 精确存储纳秒并做差，再将小差值转为 `Number`，可彻底消除精度丢失。
 *
 * @param {unknown} value ISO-8601 时间戳字符串
 * @returns {bigint | null} 纳秒级 BigInt 时间戳，格式不合法时返回 null
 */
function timestampNs(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const match = value.match(
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/
  );
  if (!match) {
    return null;
  }
  const ms = Date.parse(match[1] + match[3]);
  if (!Number.isFinite(ms)) {
    return null;
  }
  const nanosPart = BigInt((match[2] || '').padEnd(9, '0'));
  return BigInt(ms) * 1_000_000n + nanosPart;
}

/**
 * 计算请求开始与结束时间戳之间的精确秒数耗时。
 * 先在 `BigInt` 纳秒域内执行减法（`end - start`），再除以 `1e9` 转为浮点秒数，防止毫秒级舍入把 499.999ms 请求误判跨过 0.5s 阈值。
 *
 * @param {unknown} startValue 请求开始时间（`createdAt`）
 * @param {unknown} endValue 请求结束时间（`finishedGeneratingAt` 或 `completedAt`）
 * @returns {number | null} 精确到纳秒的请求耗时秒数，时间戳缺失或倒挂时返回 null
 */
export function requestDuration(startValue, endValue) {
  const start = timestampNs(startValue);
  const end = timestampNs(endValue);
  if (start === null || end === null || start <= 0n || end < start) {
    return null;
  }
  return Number(end - start) / 1e9;
}

/**
 * 计算两个毫秒时间戳之间的経過秒数。
 *
 * @param {number} start 起始毫秒时间戳
 * @param {number} end 结束毫秒时间戳
 * @returns {number | null} 経過秒数，无效时返回 null
 */
export function elapsed(start, end) {
  return start > 0 && end >= start ? (end - start) / 1000 : null;
}

/**
 * 基于 UTF-8 字节长度估算文本的 Token 数量（经验比例：约每 3 个 UTF-8 字节折合 1 个 Token，向上取整）。
 *
 * @param {unknown} text 待估算的原始文本
 * @returns {number} 估算的 Token 数量
 */
export function estimateUtf8Tokens(text) {
  if (typeof text !== 'string' || !text) {
    return 0;
  }
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3);
}

/**
 * 规范化并迁移从磁盘缓存加载的历史步骤对象。
 *
 * 迁移与歧义清理规则：
 * 1. **旧版 `v9` 缓存 `MODEL_PLACEHOLDER_M418` 歧义清理**：
 *    旧版 `v9` 缓存既把真实的 Argon 模型请求记为 `MODEL_PLACEHOLDER_M418`，又把缺失模型元数据的默认回退值硬编码为 `MODEL_PLACEHOLDER_M418`。
 *    在缺乏原始轨迹证据时两者无法区分，因此迁移时保留 Token 用量与时间信息，将 `MODEL_PLACEHOLDER_M418`（及空模型名）
 *    统一重置为 `modelKey: 'unknown'`、`modelSource: 'legacy_unverified'`，并把原值保存在 `legacyModelKey` 中，交由后续全量重载从原始轨迹恢复真实身份。
 * 2. **跨测量版本速度字段失效保护**：
 *    若缓存步骤的 `measurementVersion` 与当前 `MEASUREMENT_VERSION` 不一致，保留计费 Token 数据以防重载失败丢失账单，
 *    但将所有派生速度与阶段耗时字段清空并标记 `speedReason: 'legacy_cache'`，防止旧口径算出的失真速率混入当前统计。
 *
 * @param {object} step 缓存中的步骤对象
 * @returns {object} 迁移并清洗后的步骤对象
 */
export function normalizeCachedStep(step) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) {
    return null;
  }
  if (step.modelIdentityVersion !== MODEL_IDENTITY_VERSION) {
    const ambiguous =
      !step.modelKey || step.modelKey === 'MODEL_PLACEHOLDER_M418';
    step = {
      ...step,
      modelIdentityVersion: MODEL_IDENTITY_VERSION,
      ...(ambiguous
        ? {
            legacyModelKey: step.modelKey || null,
            modelKey: 'unknown',
            modelDisplayName: '',
            modelSource: 'legacy_unverified',
          }
        : { modelSource: 'legacy_explicit' }),
    };
  }

  const DEAD_V3_KEYS = [
    'phaseDurationSec',
    'phaseTokPerSec',
    'phaseReason',
    'answerStartDelaySec',
    'streamDurationSec',
    'streamTokens',
    'streamTokPerSec',
  ];
  const hasDeadV3Key = DEAD_V3_KEYS.some((k) => Object.prototype.hasOwnProperty.call(step, k));
  if (hasDeadV3Key) {
    step = { ...step };
    for (const k of DEAD_V3_KEYS) {
      delete step[k];
    }
  }

  const safeIn = safeTokenCount(step.inputTokens);
  const safeCache = safeTokenCount(step.cacheReadTokens);
  const safeOut = safeTokenCount(step.outputTokens);
  const safeThink = safeTokenCount(step.thinkingTokens);
  const safeResp =
    step.responseTokens !== undefined && step.responseTokens !== null
      ? safeTokenCount(step.responseTokens)
      : Math.max(0, safeOut - safeThink);

  if (
    step.inputTokens !== safeIn ||
    step.cacheReadTokens !== safeCache ||
    step.outputTokens !== safeOut ||
    step.thinkingTokens !== safeThink ||
    step.responseTokens !== safeResp
  ) {
    step = {
      ...step,
      inputTokens: safeIn,
      cacheReadTokens: safeCache,
      outputTokens: safeOut,
      thinkingTokens: safeThink,
      responseTokens: safeResp,
    };
  }

  if (step.measurementVersion === MEASUREMENT_VERSION) {
    return step;
  }

  return {
    ...step,
    measurementVersion: null,
    isComplete: false,
    nativeTtftSec: null,
    nativeStreamSec: null,
    viewableDelaySec: null,
    ttftSec: null,
    ttftSource: 'unavailable',
    thinkingDurationSec: null,
    totalDurationSec: null,
    totalTokPerSec: null,
    speedBasis: 'unavailable',
    speedSampleEligible: false,
    speedReason: 'legacy_cache',
  };
}

/**
 * 提取单个步骤的速度度量摘要及其是否具备纳入平均速度统计的资格。
 *
 * @param {object} step 标准化步骤对象
 * @returns {{ value: number | null, tokens: number, seconds: number, eligible: boolean, reason: string | null }}
 */
export function speedMetric(step) {
  const missing = (reason) => ({
    value: null,
    tokens: 0,
    seconds: 0,
    eligible: false,
    reason,
  });

  if (step.measurementVersion !== MEASUREMENT_VERSION) {
    return missing('legacy_cache');
  }
  if (
    !step.isComplete ||
    !Number.isFinite(step.totalTokPerSec) ||
    !(step.totalDurationSec >= MIN_SPEED_DURATION_SECONDS)
  ) {
    const reason = step.speedReason || 'incomplete_or_invalid_timing';
    return missing(step.isCompactionStep && reason === 'incomplete_or_invalid_timing'
      ? 'compaction_timing_unavailable'
      : reason);
  }

  return {
    value: step.totalTokPerSec,
    tokens: step.outputTokens,
    seconds: step.totalDurationSec,
    eligible:
      step.speedSampleEligible === true &&
      !step.isCompactionStep &&
      !step.isImageGenStep,
    reason: step.speedReason,
  };
}

/**
 * 提取单个步骤的首字后流式输出速度（`outputTokens / nativeStreamSec`）。
 * 仅作可选单步辅助指标展示，不影响全请求 TPS 与会话加权均速；
 * 复用 `MIN_SPEED_DURATION_SECONDS` (0.5s) 物理时长下限过滤缓冲整包返回的畸高样本。
 *
 * @param {object} step 标准化步骤对象
 * @returns {{ value: number | null, tokens: number, thinkingTokens: number, seconds: number, bufferedHint: boolean, reason: string | null }}
 */
export function streamSpeedMetric(step) {
  const missing = (reason) => ({
    value: null,
    tokens: 0,
    thinkingTokens: 0,
    seconds: 0,
    bufferedHint: false,
    reason,
  });

  if (!step || step.measurementVersion !== MEASUREMENT_VERSION) {
    return missing('legacy_cache');
  }
  if (step.isImageGenStep) {
    return missing('stream_timing_unavailable');
  }
  const hardReason = step.speedReason;
  if (
    hardReason === 'canceled' ||
    hardReason === 'error' ||
    hardReason === 'interrupted' ||
    hardReason === 'invalid_output_tokens' ||
    hardReason === 'inconsistent_timing'
  ) {
    return missing(hardReason);
  }
  if (!step.isComplete || !Number.isFinite(step.totalDurationSec) || !(step.totalDurationSec > 0)) {
    const reason = hardReason || 'incomplete_or_invalid_timing';
    return missing(
      step.isCompactionStep && reason === 'incomplete_or_invalid_timing'
        ? 'compaction_timing_unavailable'
        : reason
    );
  }
  if (!validCount(step.outputTokens)) {
    return missing('invalid_output_tokens');
  }
  const streamSec = step.nativeStreamSec;
  if (streamSec === null || streamSec === undefined || !Number.isFinite(streamSec) || streamSec < 0) {
    return missing('stream_timing_unavailable');
  }
  if (streamSec < MIN_SPEED_DURATION_SECONDS) {
    return missing('short_stream_timing');
  }
  if (
    streamSec > step.totalDurationSec + 0.01 ||
    (step.nativeTtftSec !== null &&
      Number.isFinite(step.nativeTtftSec) &&
      step.nativeTtftSec > step.totalDurationSec + 0.01)
  ) {
    return missing('inconsistent_timing');
  }

  const thinkingTokens = validCount(step.thinkingTokens) ? Number(step.thinkingTokens) : 0;
  const bufferedHint = Boolean(
    step.hasToolCalls &&
      thinkingTokens > 0 &&
      Number.isFinite(step.thinkingDurationSec) &&
      step.thinkingDurationSec > streamSec + 0.5
  );

  return {
    value: step.outputTokens / streamSec,
    tokens: step.outputTokens,
    thinkingTokens,
    seconds: streamSec,
    bufferedHint,
    reason: null,
  };
}

/**
 * 创建用于聚合多步骤吞吐率的累加器初始状态。
 *
 * @returns {{ tokens: number, seconds: number, sampleCount: number, excludedCount: number, excludedReasons: Record<string, number> }}
 */
export function createSpeedAccumulator() {
  return {
    tokens: 0,
    seconds: 0,
    sampleCount: 0,
    excludedCount: 0,
    excludedReasons: {},
  };
}

/**
 * 将单个步骤的速度指标累加到汇总累加器中（自动跳过上下文压缩步骤）。
 *
 * @param {ReturnType<typeof createSpeedAccumulator>} acc 速度累加器
 * @param {object} step 标准化步骤对象
 */
export function accumulateSpeed(acc, step) {
  if (step.isCompactionStep || step.isImageGenStep || step.isFailedAttemptStep) {
    return;
  }
  const metric = speedMetric(step);
  if (metric.eligible) {
    acc.tokens += metric.tokens;
    acc.seconds += metric.seconds;
    acc.sampleCount++;
  } else {
    acc.excludedCount++;
    acc.excludedReasons[metric.reason] =
      (acc.excludedReasons[metric.reason] || 0) + 1;
  }
}

/**
 * 完成速度累加并计算加权平均吞吐率（`总输出 Tokens / 总有效耗时秒数`）。
 *
 * @param {ReturnType<typeof createSpeedAccumulator>} acc 速度累加器
 * @returns {ReturnType<typeof createSpeedAccumulator> & { avgTokPerSec: number | null }}
 */
export function finishSpeed(acc) {
  return {
    ...acc,
    avgTokPerSec: acc.seconds > 0 ? acc.tokens / acc.seconds : null,
  };
}

/**
 * 一次性汇总一组步骤的整体吞吐率指标。
 *
 * @param {Array<object>} steps 步骤列表
 * @returns {ReturnType<typeof finishSpeed>}
 */
export function summarizeSpeed(steps) {
  const acc = createSpeedAccumulator();
  for (const step of steps) {
    accumulateSpeed(acc, step);
  }
  return finishSpeed(acc);
}

/**
 * 汇总一组步骤的平均原生首字延迟（TTFT）。
 * 仅纳入非压缩、当前测量版本、已完成且 `0 <= nativeTtftSec <= totalDurationSec + 0.01` 的有效样本。
 *
 * @param {Array<object>} steps 步骤列表
 * @returns {{ sampleCount: number, avgSec: number | null }}
 */
export function summarizeTtft(steps) {
  const values = steps
    .filter(
      (s) =>
        !s.isCompactionStep &&
        !s.isImageGenStep &&
        !s.isFailedAttemptStep &&
        s.measurementVersion === MEASUREMENT_VERSION &&
        s.isComplete &&
        Number.isFinite(s.totalDurationSec) &&
        Number.isFinite(s.nativeTtftSec) &&
        s.nativeTtftSec >= 0 &&
        s.nativeTtftSec <= s.totalDurationSec + 0.01
    )
    .map((s) => s.nativeTtftSec);

  const avgSec = values.length
    ? values.reduce((a, b) => a + b, 0) / values.length
    : null;

  return {
    sampleCount: values.length,
    avgSec,
  };
}

/** 标志着原始轨迹步骤已进入终态的状态枚举集合（兼容 Connect RPC 与 transcript.jsonl） */
export const LIVE_TERMINAL_STATUSES = new Set([
  'CORTEX_STEP_STATUS_DONE',
  'CORTEX_STEP_STATUS_CLEARED',
  'CORTEX_STEP_STATUS_ERROR',
  'CORTEX_STEP_STATUS_CANCELED',
  'CORTEX_STEP_STATUS_CANCELLED',
  'CORTEX_STEP_STATUS_INTERRUPTED',
  'CORTEX_STEP_STATUS_INVALID',
  'DONE',
  'CLEARED',
  'ERROR',
  'CANCELED',
  'CANCELLED',
  'INTERRUPTED',
  'INVALID',
]);

/**
 * 判断原始步骤状态是否属于等待人工确认或审批状态。
 *
 * @param {unknown} status
 * @returns {boolean}
 */
export function isWaitingStepStatus(status) {
  const s = String(status || '').toUpperCase();
  return (
    s.includes('WAIT') ||
    s.includes('CONFIRM') ||
    s.includes('APPROV') ||
    s.includes('BLOCKED')
  );
}

/**
 * 判断单个原始轨迹步骤是否已执行完毕。
 *
 * @param {object} step
 * @returns {boolean}
 */
export function isRawStepComplete(step) {
  if (!step || typeof step !== 'object') return true;
  if (typeof step.status === 'string' && step.status.trim()) {
    return LIVE_TERMINAL_STATUSES.has(step.status.trim().toUpperCase());
  }
  return Boolean(
    step.metadata?.completedAt ||
      step.metadata?.finishedGeneratingAt ||
      step.completed_at ||
      step.completedAt
  );
}

export function getRawStepStartMs(step) {
  const m = step?.metadata || {};
  return Math.floor(
    parseIsoMs(m.createdAt || m.viewableAt || step?.created_at || step?.createdAt) || 0
  );
}

export function getRawStepFinishMs(step) {
  const m = step?.metadata || {};
  const explicitEnd = parseIsoMs(
    m.completedAt || m.finishedGeneratingAt || step?.completed_at || step?.completedAt
  );
  if (explicitEnd > 0) return Math.floor(explicitEnd);
  if (typeof step?.content === 'string') {
    const mCompleted = step.content.match(/^Completed At:\s*(\S+)/m);
    if (mCompleted && mCompleted[1]) {
      const parsed = parseIsoMs(mCompleted[1]);
      if (parsed > 0) return Math.floor(parsed);
    }
  }
  return 0;
}

export function getRawStepEndMs(step) {
  const finishMs = getRawStepFinishMs(step);
  if (finishMs > 0) return finishMs;
  const m = step?.metadata || {};
  return Math.floor(
    parseIsoMs(m.viewableAt || m.createdAt || step?.created_at || step?.createdAt) || 0
  );
}

export function getStepStableId(step, fallbackIdx) {
  const idx =
    step?.step_index ??
    step?.stepIndex ??
    step?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
  return idx !== undefined && idx !== null ? idx : fallbackIdx;
}

export function getStepPlannerToolCalls(step) {
  if (Array.isArray(step?.plannerResponse?.toolCalls)) {
    return step.plannerResponse.toolCalls;
  }
  if (Array.isArray(step?.tool_calls)) {
    return step.tool_calls;
  }
  if (Array.isArray(step?.toolCalls)) {
    return step.toolCalls;
  }
  return [];
}

export function getStepResponseText(step) {
  const p = step?.plannerResponse || {};
  return String(p.modifiedResponse || p.response || step?.content || '').trim();
}

export function getStepThinkingText(step) {
  const p = step?.plannerResponse || {};
  return String(p.rawThinking || p.thinking || step?.thinking || '').trim();
}

export function isPlannerStep(step) {
  const t = String(step?.type || '').toUpperCase();
  return (
    t === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' ||
    t === 'PLANNER_RESPONSE' ||
    Boolean(step?.plannerResponse) ||
    Array.isArray(step?.tool_calls)
  );
}

export function isCheckpointStep(step) {
  const t = String(step?.type || '').toUpperCase();
  if (
    t === 'CORTEX_STEP_TYPE_CHECKPOINT' ||
    t === 'CHECKPOINT' ||
    t.includes('CHECKPOINT') ||
    Boolean(step?.checkpoint && typeof step.checkpoint === 'object')
  ) {
    return true;
  }
  if (t.includes('SYSTEM') && typeof step?.content === 'string') {
    return /^\s*#\s*Resuming from a compaction\b/i.test(step.content);
  }
  return false;
}

export function isAuxiliaryMetaStep(step) {
  const t = String(step?.type || '').toUpperCase();
  return t.includes('MEMENTO') || t.includes('EPHEMERAL');
}

/**
 * 将浮点指标保留 1 位小数；非有限数值返回 `null`。
 *
 * @param {number} value
 * @returns {number|null}
 */
export function roundMetric(value) {
  return Number.isFinite(value) ? +value.toFixed(1) : null;
}
