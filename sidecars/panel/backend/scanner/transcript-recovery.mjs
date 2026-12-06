/** @fileoverview transcript 流式回填、尾部读取与离线会话恢复。 */

import {
  MAX_TRANSCRIPT_MEMO_ENTRIES,
  UUID_RE,
  extractOfflineUserTitle,
  findBestSqliteDbPath,
  findTranscriptPath,
  inferConversationAppSource,
  readSwarmManifestForCascade,
} from './local-sources.mjs';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { extractModelSteps } from '../metrics/model-steps.mjs';
import { extractSubagentRefsFromSteps } from './trajectory-steps.mjs';
import { parseIsoMs } from '../metrics/measurement.mjs';
import { readAnnotationTitleForCascade } from '../storage/sqlite/native-summary.mjs';
import { readLocalSqliteTrajectory } from '../storage/sqlite/native-trajectory.mjs';
import { readTranscriptJsonlLines, synthesizeTranscriptModelStep } from '../sources/transcript-fallback.mjs';

const TRANSCRIPT_TAIL_MAX_BYTES = 96 * 1024;
export const transcriptTailMemo = new Map();
export const transcriptBackfillMemo = new Map();
const TRANSCRIPT_BACKFILL_STREAM_THRESHOLD_BYTES = 512 * 1024;
const TRANSCRIPT_BACKFILL_CHUNK_BYTES = 256 * 1024;

function parseTranscriptStepIndexFast(lineStr) {
  const keyPos = lineStr.indexOf('"step_index"');
  if (keyPos < 0) return null;
  let pos = keyPos + 12;
  const len = lineStr.length;
  while (pos < len && (lineStr.charCodeAt(pos) === 32 || lineStr.charCodeAt(pos) === 9 || lineStr.charCodeAt(pos) === 58)) {
    pos += 1;
  }
  if (pos >= len) return null;
  const start = pos;
  while (pos < len) {
    const ch = lineStr.charCodeAt(pos);
    if (ch >= 48 && ch <= 57) {
      pos += 1;
    } else {
      break;
    }
  }
  if (pos === start) return null;
  const n = Number(lineStr.slice(start, pos));
  return Number.isFinite(n) ? n : null;
}

function buildCompactTranscriptPatch(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const patch = {};
  let hasAny = false;
  if (typeof parsed.content === 'string' && parsed.content.length > 0) {
    patch.content = parsed.content.length > 4096 ? parsed.content.slice(0, 4096) : parsed.content;
    hasAny = true;
  }
  if (parsed.userInput && typeof parsed.userInput === 'object') {
    patch.userInput = parsed.userInput;
    hasAny = true;
  }
  if (Array.isArray(parsed.media) && parsed.media.length > 0) {
    patch.media = parsed.media;
    hasAny = true;
  }
  const fallbackModel = String(parsed.model || parsed.generator_model || '').trim();
  if (fallbackModel) {
    patch.model = fallbackModel;
    hasAny = true;
  }
  return hasAny ? patch : null;
}

function scanTranscriptBackfillLines(
  transcriptPath,
  { startOffset = 0, fileSize = 0, startLineOrdinal = 0, neededIdxSet, needFirstUserTitle }
) {
  let firstUserTitle = '';
  let lineOrdinal = startLineOrdinal;
  let maxScannedIdx = -1;
  let scannedBytes = startOffset;
  const patchesByIdx = new Map();

  const processLine = (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    const curOrd = lineOrdinal;
    lineOrdinal += 1;

    const fastIdx = parseTranscriptStepIndexFast(trimmed);
    const effectiveIdx = fastIdx !== null ? fastIdx : curOrd;
    if (effectiveIdx > maxScannedIdx) maxScannedIdx = effectiveIdx;

    const wantsIdx = neededIdxSet.has(effectiveIdx);
    const maybeUserTitle =
      needFirstUserTitle &&
      !firstUserTitle &&
      (trimmed.includes('USER_INPUT') || trimmed.includes('"userInput"'));
    if (!wantsIdx && !maybeUserTitle) {
      return;
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object') return;
      const parsedIdx = Number.isFinite(Number(parsed.step_index))
        ? Number(parsed.step_index)
        : curOrd;
      if (parsedIdx > maxScannedIdx) maxScannedIdx = parsedIdx;
      if (neededIdxSet.has(parsedIdx)) {
        const patch = buildCompactTranscriptPatch(parsed);
        if (patch) {
          patchesByIdx.set(parsedIdx, patch);
        }
      }
      if (needFirstUserTitle && !firstUserTitle) {
        const upperType = String(parsed.type || '').trim().toUpperCase();
        if (
          upperType === 'USER_INPUT' ||
          upperType === 'CORTEX_STEP_TYPE_USER_INPUT' ||
          (parsed.userInput && typeof parsed.userInput === 'object')
        ) {
          firstUserTitle = extractOfflineUserTitle(
            typeof parsed.content === 'string'
              ? parsed.content
              : parsed.userInput?.userResponse || ''
          );
        }
      }
    } catch {
      // 忽略损坏 JSON 行
    }
  };

  const useChunkedStream =
    fileSize > TRANSCRIPT_BACKFILL_STREAM_THRESHOLD_BYTES &&
    typeof openSync === 'function' &&
    typeof readSync === 'function' &&
    typeof closeSync === 'function';

  if (useChunkedStream) {
    const fd = openSync(transcriptPath, 'r');
    try {
      const chunkBuf = Buffer.allocUnsafe(TRANSCRIPT_BACKFILL_CHUNK_BYTES);
      let offset = startOffset;
      let remainder = null;
      while (offset < fileSize) {
        const toRead = Math.min(TRANSCRIPT_BACKFILL_CHUNK_BYTES, fileSize - offset);
        const bytesRead = readSync(fd, chunkBuf, 0, toRead, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
        let lineStart = 0;
        for (let i = 0; i < bytesRead; i += 1) {
          if (chunkBuf[i] !== 0x0a) continue;
          const slice = chunkBuf.subarray(lineStart, i);
          const lineStr = remainder
            ? Buffer.concat([remainder, slice]).toString('utf8')
            : slice.toString('utf8');
          remainder = null;
          processLine(lineStr);
          lineStart = i + 1;
        }
        if (lineStart < bytesRead) {
          const tail = Buffer.from(chunkBuf.subarray(lineStart, bytesRead));
          remainder = remainder ? Buffer.concat([remainder, tail]) : tail;
        }
      }
      if (remainder && remainder.length > 0) {
        // 仅在文件完整读至尾部时消费最后一行；保留完整已换行位置作为安全续读偏移
        scannedBytes = offset - remainder.length;
        processLine(remainder.toString('utf8'));
      } else {
        scannedBytes = offset;
      }
    } finally {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  } else {
    const raw = readFileSync(transcriptPath, 'utf8');
    if (typeof raw !== 'string' || !raw.trim()) {
      return { firstUserTitle: '', patchesByIdx, scannedBytes: fileSize, lineOrdinal, maxScannedIdx };
    }
    let pos = 0;
    while (pos <= raw.length) {
      const nl = raw.indexOf('\n', pos);
      if (nl < 0) {
        if (pos < raw.length) processLine(raw.slice(pos));
        break;
      }
      processLine(raw.slice(pos, nl));
      pos = nl + 1;
    }
    scannedBytes = fileSize;
  }

  return { firstUserTitle, patchesByIdx, scannedBytes, lineOrdinal, maxScannedIdx };
}

export function enrichSqliteStepsFromTranscriptIfNeeded(
  cidLower,
  sqliteSteps,
  { hasHumanUserStep = null } = {}
) {
  if (!cidLower || !Array.isArray(sqliteSteps) || sqliteSteps.length === 0) {
    return { firstUserTitle: '' };
  }
  const hasHuman =
    typeof hasHumanUserStep === 'boolean'
      ? hasHumanUserStep
      : sqliteSteps.some((s) => s?.type === 'CORTEX_STEP_TYPE_USER_INPUT');

  const neededIdxSet = new Set();
  for (const s of sqliteSteps) {
    const needsThis =
      (s?.type === 'CORTEX_STEP_TYPE_USER_INPUT' && !s.userInput) ||
      (!hasHuman && s?.type === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' && !s.content && !s.systemMessage) ||
      (s?.metadata?.modelUsage && !s.metadata.modelUsage.model);
    if (!needsThis) continue;
    const sIdx = Number(s?.metadata?.sourceTrajectoryStepInfo?.stepIndex ?? s?.idx);
    if (Number.isFinite(sIdx)) {
      neededIdxSet.add(sIdx);
    }
  }
  if (neededIdxSet.size === 0) {
    return { firstUserTitle: '' };
  }

  const transcriptPath = findTranscriptPath(cidLower);
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return { firstUserTitle: '' };
  }

  let mtimeMs = 0;
  let fileSize = 0;
  try {
    const st = statSync(transcriptPath);
    mtimeMs = Math.floor(Number(st?.mtimeMs || 0));
    fileSize = Math.max(0, Number(st?.size || 0));
  } catch {
    return { firstUserTitle: '' };
  }

  let memo = transcriptBackfillMemo.get(cidLower) || null;
  let allCovered = false;
  if (memo && memo.path === transcriptPath && fileSize >= memo.size) {
    if (memo.mtimeMs === mtimeMs && memo.size === fileSize) {
      allCovered = true;
      for (const idx of neededIdxSet) {
        if (!memo.coveredIndices.has(idx)) {
          allCovered = false;
          break;
        }
      }
    } else if (fileSize > memo.size) {
      allCovered = true;
      for (const idx of neededIdxSet) {
        if (!memo.coveredIndices.has(idx) || idx > memo.maxScannedIdx) {
          allCovered = false;
          break;
        }
      }
    }
  }

  if (!allCovered) {
    const canAppendOnly =
      Boolean(
        memo &&
          memo.path === transcriptPath &&
          fileSize > memo.size &&
          memo.scannedBytes > 0 &&
          memo.scannedBytes <= fileSize
      ) &&
      Array.from(neededIdxSet).every(
        (idx) => memo.coveredIndices.has(idx) || idx > memo.maxScannedIdx
      );

    try {
      if (canAppendOnly) {
        const missingNew = new Set();
        for (const idx of neededIdxSet) {
          if (!memo.coveredIndices.has(idx)) missingNew.add(idx);
        }
        const delta = scanTranscriptBackfillLines(transcriptPath, {
          startOffset: memo.scannedBytes,
          fileSize,
          startLineOrdinal: memo.lineOrdinal,
          neededIdxSet: missingNew,
          needFirstUserTitle: !memo.firstUserTitle,
        });
        for (const [k, v] of delta.patchesByIdx.entries()) {
          memo.patchesByIdx.set(k, v);
        }
        for (const idx of missingNew) {
          memo.coveredIndices.add(idx);
        }
        if (!memo.firstUserTitle && delta.firstUserTitle) {
          memo.firstUserTitle = delta.firstUserTitle;
        }
        memo.mtimeMs = mtimeMs;
        memo.size = fileSize;
        memo.scannedBytes = delta.scannedBytes;
        memo.lineOrdinal = delta.lineOrdinal;
        if (delta.maxScannedIdx > memo.maxScannedIdx) {
          memo.maxScannedIdx = delta.maxScannedIdx;
        }
      } else {
        const scanned = scanTranscriptBackfillLines(transcriptPath, {
          startOffset: 0,
          fileSize,
          startLineOrdinal: 0,
          neededIdxSet,
          needFirstUserTitle: true,
        });
        memo = {
          path: transcriptPath,
          mtimeMs,
          size: fileSize,
          scannedBytes: scanned.scannedBytes,
          lineOrdinal: scanned.lineOrdinal,
          maxScannedIdx: scanned.maxScannedIdx,
          firstUserTitle: scanned.firstUserTitle,
          patchesByIdx: scanned.patchesByIdx,
          coveredIndices: new Set(neededIdxSet),
        };
      }
      if (transcriptBackfillMemo.has(cidLower)) {
        transcriptBackfillMemo.delete(cidLower);
      } else if (transcriptBackfillMemo.size >= MAX_TRANSCRIPT_MEMO_ENTRIES) {
        const oldestKey = transcriptBackfillMemo.keys().next().value;
        if (oldestKey !== undefined) transcriptBackfillMemo.delete(oldestKey);
      }
      transcriptBackfillMemo.set(cidLower, memo);
    } catch {
      return { firstUserTitle: '' };
    }
  }

  const patchesByIdx = memo?.patchesByIdx;
  if (patchesByIdx && patchesByIdx.size > 0) {
    for (const sq of sqliteSteps) {
      const sIdx = Number(sq?.metadata?.sourceTrajectoryStepInfo?.stepIndex ?? sq?.idx);
      const tLine = patchesByIdx.get(sIdx);
      if (!tLine) continue;
      if (sq.type === 'CORTEX_STEP_TYPE_USER_INPUT' && !sq.userInput) {
        if (typeof tLine.content === 'string') sq.content = tLine.content;
        if (tLine.userInput) sq.userInput = tLine.userInput;
        if (Array.isArray(tLine.media)) sq.media = tLine.media;
      } else if (
        !hasHuman &&
        sq.type === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' &&
        !sq.content &&
        typeof tLine.content === 'string'
      ) {
        sq.content = tLine.content;
      } else if (sq.metadata?.modelUsage && !sq.metadata.modelUsage.model) {
        if (tLine.model) sq.metadata.modelUsage.model = tLine.model;
      }
    }
  }

  return { firstUserTitle: memo?.firstUserTitle || '' };
}

function unwrapOfflineToolArgString(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      // 忽略非标准二次转义
    }
  }
  return trimmed.replace(/^"+|"+$/g, '').trim();
}

function extractSubagentRefsFromTranscriptLines(transcriptLines = [], baseSteps = [], cidLower = '') {
  const refs = extractSubagentRefsFromSteps(baseSteps);
  const byCid = new Map(refs.map((r) => [r.cascadeId, r]));
  let nextOrder = refs.length;
  const pendingSpecs = [];
  const pendingByCallId = new Map();

  for (const line of transcriptLines || []) {
    if (!line || typeof line !== 'object') continue;
    const createdTimeMs = parseIsoMs(line.created_at || line.createdAt) || 0;
    const toolCalls = Array.isArray(line.tool_calls) ? line.tool_calls : [];
    for (const tc of toolCalls) {
      const name = String(tc?.name || tc?.tool_name || '').trim().toLowerCase();
      if (name === 'invoke_subagent' || name === 'default_api:invoke_subagent') {
        const args = tc?.args || tc?.arguments || {};
        const callId = String(tc?.id || tc?.call_id || tc?.tool_call_id || '').trim();
        const spec = {
          callId,
          role: unwrapOfflineToolArgString(args.Role ?? args.role ?? ''),
          typeName: unwrapOfflineToolArgString(args.TypeName ?? args.typeName ?? ''),
          createdTimeMs,
          consumed: false,
        };
        pendingSpecs.push(spec);
        if (callId) pendingByCallId.set(callId, spec);
      }
    }
    const content = typeof line.content === 'string' ? line.content : '';
    if (content && content.includes('Created the following subagent')) {
      const resultCallId = String(line.tool_call_id || line.call_id || '').trim();
      const matches = content.matchAll(
        /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi
      );
      for (const m of matches) {
        const subCid = String(m[1] || '').trim().toLowerCase();
        if (!subCid || subCid === cidLower) continue;
        let spec = null;
        if (resultCallId && pendingByCallId.has(resultCallId)) {
          const direct = pendingByCallId.get(resultCallId);
          if (direct && !direct.consumed) {
            direct.consumed = true;
            spec = direct;
          }
        }
        if (!spec) {
          while (pendingSpecs.length > 0 && pendingSpecs[0].consumed) {
            pendingSpecs.shift();
          }
          spec = pendingSpecs.shift() || null;
          if (spec) spec.consumed = true;
        }
        const prev = byCid.get(subCid);
        const merged = {
          cascadeId: subCid,
          role: spec?.role || prev?.role || '',
          typeName: spec?.typeName || prev?.typeName || '',
          createdTimeMs: createdTimeMs || spec?.createdTimeMs || prev?.createdTimeMs || 0,
          spawnOrder: prev ? prev.spawnOrder : nextOrder++,
        };
        byCid.set(subCid, merged);
      }
    }
  }

  const swarmManifest = cidLower ? readSwarmManifestForCascade(cidLower) : null;
  if (swarmManifest?.workerRefs?.length) {
    for (const wRef of swarmManifest.workerRefs) {
      if (wRef?.cascadeId && !byCid.has(wRef.cascadeId)) {
        byCid.set(wRef.cascadeId, wRef);
      }
    }
  }
  return Array.from(byCid.values());
}

/**
 * 当 Language Server RPC 离线、跨端不可达（如 `agy` CLI 独立会话目录）或本地 `.db` 因初始化锁冲突降级为 `.pb` 空壳时，
 * 优先融合本地可用 SQLite、`conversation_summaries.db`、`annotations/<id>.pbtxt` 与 `transcript.jsonl`
 * （及可选 `.deep_stats_cache.json`）恢复模型步骤、Token 消耗、轮次提问、派生子代理与真实标题。
 */
export function loadOfflineTranscriptConversation(
  conv,
  diskFiles,
  externalByLower,
  localSummary = null,
  { skipSqlite = false } = {}
) {
  const cidLower = String(conv?.cascadeId || '').trim().toLowerCase();
  if (!cidLower) return null;
  const extMatch = externalByLower?.get(cidLower) || null;
  const sqliteDbPath = skipSqlite ? '' : findBestSqliteDbPath(diskFiles);
  const sqliteTraj = sqliteDbPath
    ? readLocalSqliteTrajectory(sqliteDbPath, {
        cascadeId: cidLower,
        includeForeignStepBounds: true,
      })
    : null;
  const transcriptPath = findTranscriptPath(cidLower);

  const transcriptLines = transcriptPath ? readTranscriptJsonlLines(transcriptPath) : [];

  if (!sqliteTraj && transcriptLines.length === 0 && !extMatch) {
    return null;
  }

  let firstUserTitle = '';
  const transcriptByStepIdx = new Map();
  indexOfflineTranscriptRecords();

  let steps = [];
  let fromSqlite = false;

  if (sqliteTraj && (sqliteTraj.steps.length > 0 || sqliteTraj.hasForeignOriginSteps)) {
    fromSqlite = true;
    const sqliteRawSteps = [];
    let maxSqliteStepIdx = Number.isFinite(sqliteTraj.maxForeignOriginStepIndex)
      ? Number(sqliteTraj.maxForeignOriginStepIndex)
      : -1;
    let modelOrdinal = 0;

    for (const sq of sqliteTraj.steps) {
      const sIdx = Number(sq.metadata?.sourceTrajectoryStepInfo?.stepIndex ?? sq.idx);
      if (Number.isFinite(sIdx) && sIdx > maxSqliteStepIdx) {
        maxSqliteStepIdx = sIdx;
      }
      const tLine = transcriptByStepIdx.get(sIdx) || null;
      if (sq.type === 'CORTEX_STEP_TYPE_USER_INPUT') {
        sqliteRawSteps.push({
          type: sq.type,
          status: sq.status,
          ...(typeof tLine?.content === 'string' ? { content: tLine.content } : {}),
          ...(tLine?.userInput ? { userInput: tLine.userInput } : {}),
          ...(Array.isArray(tLine?.media) ? { media: tLine.media } : {}),
          metadata: sq.metadata,
        });
        continue;
      }
      if (sq.type === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE') {
        const sysText =
          typeof sq.content === 'string' && sq.content
            ? sq.content
            : typeof tLine?.content === 'string'
              ? tLine.content
              : '';
        if (sysText) {
          sqliteRawSteps.push({
            type: sq.type,
            status: sq.status,
            content: sysText,
            metadata: sq.metadata,
          });
        }
        continue;
      }
      if (sq.type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') {
        sqliteRawSteps.push({
          type: sq.type,
          status: sq.status,
          ...(sq.errorMessage ? { errorMessage: sq.errorMessage } : {}),
          ...(typeof tLine?.error === 'string' && tLine.error ? { error: tLine.error } : {}),
          ...(typeof tLine?.content === 'string' && tLine.content ? { content: tLine.content } : {}),
          metadata: sq.metadata,
        });
        continue;
      }

      const rawUsage = sq.metadata?.modelUsage || sq.metadata?.retryInfos?.[0]?.usage;
      if (rawUsage) {
        const deepStep = extMatch?.steps?.[modelOrdinal] || null;
        modelOrdinal += 1;
        const mu = { ...rawUsage };
        if (!mu.model) {
          const fallbackModel = String(
            tLine?.model || tLine?.generator_model || deepStep?.modelKey || ''
          ).trim();
          if (fallbackModel) mu.model = fallbackModel;
        }
        if (!mu.responseModel && (tLine?.response_model || deepStep?.responseModel)) {
          mu.responseModel = String(tLine?.response_model || deepStep?.responseModel).trim();
        }
        sqliteRawSteps.push({
          type: sq.type,
          status: sq.status,
          plannerResponse: {
            response: typeof tLine?.content === 'string' ? tLine.content : '',
            thinking: typeof tLine?.thinking === 'string' ? tLine.thinking : '',
            toolCalls: Array.isArray(tLine?.tool_calls) ? tLine.tool_calls : [],
          },
          metadata: {
            ...sq.metadata,
            modelUsage: mu,
          },
        });
      }
    }

    // 补充可能已刷入 transcript.jsonl 但尚未刷入 SQLite 的尾部步骤
    for (const [sIdx, line] of transcriptByStepIdx.entries()) {
      if (sIdx <= maxSqliteStepIdx) continue;
      const upperType = String(line.type || '').trim().toUpperCase();
      if (
        upperType === 'USER_INPUT' ||
        upperType === 'CORTEX_STEP_TYPE_USER_INPUT' ||
        (line.userInput && typeof line.userInput === 'object') ||
        upperType === 'SYSTEM_MESSAGE' ||
        upperType === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' ||
        upperType === 'ERROR_MESSAGE' ||
        upperType === 'CORTEX_STEP_TYPE_ERROR_MESSAGE'
      ) {
        sqliteRawSteps.push(line);
      } else if (
        line.input_tokens !== undefined ||
        line.cache_read_tokens !== undefined ||
        line.output_tokens !== undefined
      ) {
        const tailStatus = String(line.status || '').trim().toUpperCase();
        sqliteRawSteps.push({
          type:
            upperType === 'CHECKPOINT' || upperType === 'CORTEX_STEP_TYPE_CHECKPOINT'
              ? 'CORTEX_STEP_TYPE_CHECKPOINT'
              : String(line.type || 'PLANNER_RESPONSE'),
          status: /CANCEL/.test(tailStatus)
            ? 'CORTEX_STEP_STATUS_CANCELED'
            : /ERROR/.test(tailStatus)
              ? 'CORTEX_STEP_STATUS_ERROR'
              : /INTERRUPT/.test(tailStatus)
                ? 'CORTEX_STEP_STATUS_INTERRUPTED'
                : 'CORTEX_STEP_STATUS_DONE',
          plannerResponse: {
            response: typeof line.content === 'string' ? line.content : '',
            thinking: typeof line.thinking === 'string' ? line.thinking : '',
            toolCalls: Array.isArray(line.tool_calls) ? line.tool_calls : [],
          },
          metadata: {
            createdAt: String(line.created_at || line.createdAt || ''),
            sourceTrajectoryStepInfo: { stepIndex: sIdx },
            modelUsage: {
              model: String(line.model || line.generator_model || 'unknown').trim() || 'unknown',
              inputTokens: line.input_tokens ?? 0,
              cacheReadTokens: line.cache_read_tokens ?? 0,
              outputTokens: line.output_tokens ?? 0,
            },
          },
        });
      }
    }

    steps = extractModelSteps(sqliteRawSteps, sqliteTraj.generatorMetadata || [], {
      executorMetadatas:
        sqliteTraj.executorMetadatas || sqliteTraj.trajectory?.executorMetadatas || [],
    });
  }

  if (!fromSqlite && steps.length === 0 && transcriptLines.length > 0) {
    const syntheticSteps = [];
    let modelOrdinal = 0;

    for (let rawIdx = 0; rawIdx < transcriptLines.length; rawIdx++) {
      const line = transcriptLines[rawIdx];
      const rawType = String(line.type || '').trim();
      const upperType = rawType.toUpperCase();
      if (
        upperType === 'USER_INPUT' ||
        upperType === 'CORTEX_STEP_TYPE_USER_INPUT' ||
        (line.userInput && typeof line.userInput === 'object') ||
        upperType === 'SYSTEM_MESSAGE' ||
        upperType === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' ||
        upperType === 'ERROR_MESSAGE' ||
        upperType === 'CORTEX_STEP_TYPE_ERROR_MESSAGE'
      ) {
        syntheticSteps.push(line);
        continue;
      }

      if (line.metadata?.modelUsage) {
        syntheticSteps.push(line);
        modelOrdinal += 1;
        continue;
      }

      const hasTokenCounts =
        line.input_tokens !== undefined ||
        line.cache_read_tokens !== undefined ||
        line.output_tokens !== undefined;
      if (!hasTokenCounts) continue;

      const deepStep = extMatch?.steps?.[modelOrdinal] || null;
      modelOrdinal += 1;
      syntheticSteps.push(
        synthesizeTranscriptModelStep(line, { stepIndex: rawIdx, deepStep })
      );
    }

    steps = syntheticSteps.length > 0 ? extractModelSteps(syntheticSteps, []) : [];
  }

  if (steps.length === 0 && Array.isArray(extMatch?.steps) && extMatch.steps.length > 0) {
    const extSynthetic = extMatch.steps.map((ds, idx) => ({
      type: 'PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      plannerResponse: {
        ...(ds.thinkingTokens > 0 ? { thinkingTokens: ds.thinkingTokens } : {}),
        ...(ds.responseTokens !== undefined ? { responseTokens: ds.responseTokens } : {}),
      },
      metadata: {
        createdAt:
          ds.createdAt || (ds.createdAtMs > 0 ? new Date(ds.createdAtMs).toISOString() : ''),
        sourceTrajectoryStepInfo: { stepIndex: ds.stepIndex ?? idx + 1 },
        modelUsage: {
          model: ds.modelKey || 'unknown',
          ...(ds.responseModel ? { responseModel: ds.responseModel } : {}),
          ...(ds.apiProvider ? { apiProvider: ds.apiProvider } : {}),
          inputTokens: ds.inputTokens || 0,
          cacheReadTokens: ds.cacheReadTokens || 0,
          outputTokens: ds.outputTokens || 0,
          ...(ds.thinkingTokens > 0 ? { thinkingOutputTokens: ds.thinkingTokens } : {}),
          ...(ds.responseTokens !== undefined
            ? { responseOutputTokens: ds.responseTokens }
            : {}),
        },
        ...(ds.modelDisplayName
          ? { generatorMetadata: [{ chatModel: { modelDisplayName: ds.modelDisplayName } }] }
          : {}),
      },
    }));
    steps = extractModelSteps(extSynthetic, []);
  }

  const defaultShortId = cidLower.slice(0, 8);
  const nonShortTitle = (t) => {
    const clean = String(t || '').trim();
    return clean && clean.toLowerCase() !== defaultShortId ? clean : '';
  };
  const annotationTitle = nonShortTitle(readAnnotationTitleForCascade(cidLower));
  const summaryTitle = nonShortTitle(localSummary?.title);
  const currentTitle = nonShortTitle(conv.title);
  const extTitle = nonShortTitle(extMatch?.title);
  const resolvedTitle =
    annotationTitle ||
    summaryTitle ||
    currentTitle ||
    extTitle ||
    firstUserTitle ||
    String(conv.title || '').trim() ||
    conv.cascadeId.slice(0, 8);

  const parentConversationId = String(
    localSummary?.parentConversationId ||
      sqliteTraj?.parentConversationId ||
      conv.parentConversationId ||
      ''
  )
    .trim()
    .toLowerCase();
  const rawRootCid = String(sqliteTraj?.rootConversationId || conv.rootConversationId || '')
    .trim()
    .toLowerCase();
  const rootConversationId =
    rawRootCid && rawRootCid !== cidLower ? rawRootCid : parentConversationId;

  const lastStepMs = steps[steps.length - 1]?.createdAtMs || 0;
  const offlineSubagentRefs = extractSubagentRefsFromTranscriptLines(
    transcriptLines,
    sqliteTraj?.steps || [],
    cidLower
  );
  return {
    steps,
    fromSqlite,
    title: resolvedTitle,
    accountName: extMatch?.accountName || '',
    appSource: inferConversationAppSource(diskFiles, extMatch),
    parentConversationId,
    rootConversationId,
    lastModifiedMs: Math.max(
      conv.lastModifiedMs || 0,
      localSummary?.lastModifiedMs || 0,
      extMatch?.lastModifiedMs || 0,
      lastStepMs
    ),
    subagentRefs: offlineSubagentRefs,
  };

  function indexOfflineTranscriptRecords() {
    for (let rawIdx = 0; rawIdx < transcriptLines.length; rawIdx++) {
      const line = transcriptLines[rawIdx];
      const sIdx = Number.isFinite(Number(line.step_index)) ? Number(line.step_index) : rawIdx;
      transcriptByStepIdx.set(sIdx, line);
      const upperType = String(line.type || '').trim().toUpperCase();
      if (
        !firstUserTitle &&
        (upperType === 'USER_INPUT' ||
          upperType === 'CORTEX_STEP_TYPE_USER_INPUT' ||
          (line.userInput && typeof line.userInput === 'object'))
      ) {
        firstUserTitle = extractOfflineUserTitle(
          typeof line.content === 'string' ? line.content : line.userInput?.userResponse || ''
        );
      }
    }
  }
}

/**
 * 读取指定会话在本地 `brain/<cascadeId>/.system_generated/logs/transcript.jsonl` 的尾部步骤。
 * 采用 `mtimeMs + size` 签名缓存与尾部 96KB 定长切片读取，避免长会话大文件全量读取阻塞事件循环。
 *
 * @param {string} cascadeId
 * @param {number} [maxLines=24]
 * @returns {object[]}
 */
export function readTranscriptTailSteps(cascadeId, maxLines = 24) {
  if (!cascadeId) return [];
  const normId = String(cascadeId).trim().toLowerCase();
  if (!UUID_RE.test(normId)) return [];
  const transcriptPath = findTranscriptPath(normId);
  if (!transcriptPath) return [];
  try {
    const st = statSync(transcriptPath);
    const mtimeMs = Number(st?.mtimeMs || 0);
    const size = Number(st?.size || 0);
    const cached = transcriptTailMemo.get(normId);
    if (
      cached &&
      cached.path === transcriptPath &&
      cached.mtimeMs === mtimeMs &&
      cached.size === size &&
      size > 0
    ) {
      return cached.steps;
    }

    let raw = '';
    if (
      size > TRANSCRIPT_TAIL_MAX_BYTES &&
      typeof openSync === 'function' &&
      typeof readSync === 'function' &&
      typeof closeSync === 'function'
    ) {
      const fd = openSync(transcriptPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(TRANSCRIPT_TAIL_MAX_BYTES);
        const bytesRead = readSync(
          fd,
          buf,
          0,
          TRANSCRIPT_TAIL_MAX_BYTES,
          size - TRANSCRIPT_TAIL_MAX_BYTES
        );
        raw = buf.toString('utf8', 0, bytesRead);
        const trimmedRaw = raw.replace(/[\r\n]+$/, '');
        const firstNewline = trimmedRaw.indexOf('\n');
        if (firstNewline >= 0 && !trimmedRaw.trimStart().startsWith('{')) {
          raw = trimmedRaw.slice(firstNewline + 1);
        } else {
          raw = trimmedRaw;
        }
      } finally {
        try {
          closeSync(fd);
        } catch {
          // 忽略关闭异常
        }
      }
    } else {
      raw = readFileSync(transcriptPath, 'utf8');
    }

    if (typeof raw !== 'string' || !raw.trim()) {
      transcriptTailMemo.set(normId, { path: transcriptPath, mtimeMs, size, steps: [] });
      return [];
    }
    const lines = raw.trim().split(/\r?\n/);
    const tail = lines.slice(-maxLines);
    const steps = [];
    for (const line of tail) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') {
          steps.push(parsed);
        }
      } catch {
        // 忽略头部被截断或末尾正在写入的半行 JSON
      }
    }
    if (transcriptTailMemo.size >= MAX_TRANSCRIPT_MEMO_ENTRIES && !transcriptTailMemo.has(normId)) {
      const oldestKey = transcriptTailMemo.keys().next().value;
      if (oldestKey !== undefined) transcriptTailMemo.delete(oldestKey);
    }
    transcriptTailMemo.set(normId, { path: transcriptPath, mtimeMs, size, steps });
    return steps;
  } catch {
    return [];
  }
}
