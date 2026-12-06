/** @fileoverview 会话候选资料读取及 brain、数据库、转录、注释和摘要五类缓存。 */

import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
} from 'node:fs';
import { clearSessionArtifactIndex } from './artifact-index.mjs';
import {
  computeSqliteWalSig,
  hasBuiltinNodeSqlite,
  normalizeSqliteIsoTime,
  withReadOnlySqliteDb,
} from '../storage/sqlite/client.mjs';
import {
  decodeMetaBlobLight,
  decodeSummaryRelationsLight,
  normalizeSessionUuid,
  readConversationParentsMap,
  resolveNoFollowFile,
  walkVerifiedDirBytes,
} from './storage/layout.mjs';
import { extractShortPromptTitle } from '../../shared/prompt-clean.mjs';
import { parseAnnotationPbtxtTitle } from '../storage/sqlite/native-summary.mjs';
import { parseIsoMs } from '../metrics/measurement.mjs';
import { parseWorkspaceUrisColumn } from '../../shared/workspace-uri.mjs';
import {
  readProtoString,
  readProtoVarint,
  readSubEnd,
  skipProtoField,
  toUint8Array,
} from '../storage/proto-wire.mjs';

// ---------------------------------------------------------------------------
// 轻量磁盘/SQLite 读取辅助
// ---------------------------------------------------------------------------

const TITLE_TRANSCRIPT_HEAD_BYTES = 128 * 1024;
const MAX_SESSION_META_CACHE = 4096;
const MAX_SUMMARY_SNAPSHOT_CACHE = 16;
const sessionIndexFileMemo = new Map();
const sessionRowsByClient = new Map();
const dbLightMemo = new Map(); // absDbPath -> { sig: string, hasPromptTitle: boolean, data: object | null }
const transcriptTitleMemo = new Map(); // absTranscriptPath -> { sig: string, title: string }
const annotationTitleMemo = new Map(); // absAnnPath -> { sig: string, title: string }
const summarySnapshotMemo = new Map(); // `${dbPath}|${expectedAppDataDir}` -> { sig, snapshot }
function lruGet(map, key) {
  const hit = map.get(key);
  if (hit === undefined) return undefined;
  map.delete(key);
  map.set(key, hit);
  return hit;
}

function lruSet(map, key, val, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function getSessionRowsForClient(clientRoot) {
  return sessionRowsByClient.get(clientRoot);
}

export function setSessionRowsForClient(clientRoot, nextRows) {
  lruSet(sessionRowsByClient, clientRoot, nextRows, MAX_SUMMARY_SNAPSHOT_CACHE);
}

export function clearSessionManagerScanCaches() {
  clearSessionArtifactIndex();
  sessionIndexFileMemo.clear();
  sessionRowsByClient.clear();
  dbLightMemo.clear();
  transcriptTitleMemo.clear();
  annotationTitleMemo.clear();
  summarySnapshotMemo.clear();
}

export function lstatVerifiedChild(verifiedParentDir, childName, { expectFile = false, expectDir = false } = {}) {
  const seg = String(childName || '');
  if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
    return { ok: false, path: '', exists: false, stat: null };
  }
  const fullPath = join(verifiedParentDir, seg);
  try {
    const st = lstatSync(fullPath, { throwIfNoEntry: false });
    if (!st) return { ok: true, path: fullPath, exists: false, stat: null };
    if (st.isSymbolicLink()) return { ok: false, path: fullPath, exists: true, stat: st };
    if (expectFile && !st.isFile()) return { ok: false, path: fullPath, exists: true, stat: st };
    if (expectDir && !st.isDirectory()) return { ok: false, path: fullPath, exists: true, stat: st };
    return { ok: true, path: fullPath, exists: true, stat: st };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, path: fullPath, exists: false, stat: null };
    return { ok: false, path: fullPath, exists: false, stat: null };
  }
}

function lstatMtimeAndSizeSig(filePath) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) return 'sym';
    return `${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return '0';
  }
}

export function sessionFileStamp(stat) {
  return [stat.dev, stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size].join(':');
}

export function readSessionIndexFile(check, parse, empty) {
  if (!check.ok || !check.stat) return empty;
  const sig = sessionFileStamp(check.stat);
  const hit = lruGet(sessionIndexFileMemo, check.path);
  if (hit?.sig === sig) return hit.value;
  try {
    const value = parse(readFileSync(check.path), hit?.value);
    lruSet(sessionIndexFileMemo, check.path, { sig, value }, MAX_SUMMARY_SNAPSHOT_CACHE);
    return value;
  } catch {
    return empty;
  }
}

export function* inspectBrainDirInfoChunks(brainPath) {
  const logsDir = join(brainPath, '.system_generated', 'logs');
  const full = join(logsDir, 'transcript_full.jsonl');
  const short = join(logsDir, 'transcript.jsonl');
  const fullKey = process.platform === 'win32' ? full.toLowerCase() : full;
  const shortKey = process.platform === 'win32' ? short.toLowerCase() : short;
  let transcriptPath = '';
  let transcriptStat;
  const size = yield* walkVerifiedDirBytes(brainPath, {
    onFile(filePath, stat) {
      const key = process.platform === 'win32' ? filePath.toLowerCase() : filePath;
      if (key === fullKey || (key === shortKey && !transcriptPath)) {
        transcriptPath = filePath;
        transcriptStat = stat;
      }
    },
  });
  if (size.truncated) {
    for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const file = resolveNoFollowFile(brainPath, ['.system_generated', 'logs', name]);
      if (file.ok && file.exists) {
        transcriptPath = file.path;
        transcriptStat = file.stat;
        break;
      }
    }
  }
  return { ...size, hasTranscript: Boolean(transcriptPath), transcriptPath, transcriptStat };
}

export function readAnnotationTitleCached(annPath, annStat) {
  const sig = annStat ? sessionFileStamp(annStat) : lstatMtimeAndSizeSig(annPath);
  if (sig && sig !== '0' && sig !== 'sym') {
    const cached = lruGet(annotationTitleMemo, annPath);
    if (cached && cached.sig === sig) return cached.title;
  }
  let title = '';
  try {
    title = parseAnnotationPbtxtTitle(readFileSync(annPath, 'utf8'));
  } catch {
    title = '';
  }
  if (sig && sig !== '0' && sig !== 'sym') {
    lruSet(annotationTitleMemo, annPath, { sig, title }, MAX_SESSION_META_CACHE);
  }
  return title;
}

function readTranscriptHeadText(filePath, maxBytes = TITLE_TRANSCRIPT_HEAD_BYTES) {
  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    if (bytesRead <= 0) return '';
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function isHiddenTranscriptStepStatus(rawStatus) {
  if (rawStatus === undefined || rawStatus === null || rawStatus === '') return false;
  const num = Number(rawStatus);
  if (num === 4 || num === 5 || num === 6) return true;
  const upper = String(rawStatus).trim().toUpperCase();
  return (
    upper === 'CLEARED' ||
    upper === 'INVALID' ||
    upper === 'CANCELED' ||
    upper === 'CANCELLED' ||
    upper === 'CORTEX_STEP_STATUS_CLEARED' ||
    upper === 'CORTEX_STEP_STATUS_INVALID' ||
    upper === 'CORTEX_STEP_STATUS_CANCELED'
  );
}

function extractTranscriptTextContent(entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (typeof entry.content === 'string') return entry.content;
  if (typeof entry.text === 'string') return entry.text;
  if (typeof entry.message === 'string') return entry.message;
  if (Array.isArray(entry.content)) {
    const parts = [];
    for (const block of entry.content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (block && typeof block === 'object') {
        if (block.thought === true || block.type === 'thinking') continue;
        if (typeof block.text === 'string') parts.push(block.text);
      }
    }
    return parts.join('\n');
  }
  return '';
}

export function extractFirstUserTitleFromTranscriptFile(filePath, fileStat = null, clientRoot = '', cid = '') {
  const sig = fileStat
    ? sessionFileStamp(fileStat)
    : lstatMtimeAndSizeSig(filePath);
  if (sig && sig !== '0' && sig !== 'sym') {
    const cached = lruGet(transcriptTitleMemo, filePath);
    if (cached && cached.sig === sig) {
      return cached.title;
    }
  }
  let targetPath = filePath;
  if (clientRoot && cid) {
    const verified = resolveNoFollowFile(clientRoot, ['brain', cid, '.system_generated', 'logs', basename(filePath)]);
    if (!verified.ok || !verified.exists) return '';
    targetPath = verified.path;
  }
  const chunk = readTranscriptHeadText(targetPath, TITLE_TRANSCRIPT_HEAD_BYTES);
  let title = '';
  if (chunk) {
    for (const rawLine of chunk.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (isHiddenTranscriptStepStatus(parsed?.status)) continue;
        const role = String(parsed?.role || '').trim().toLowerCase();
        const type = String(parsed?.type || '').trim().toUpperCase();
        if (role === 'user' || type === 'USER_INPUT' || type === 'CORTEX_STEP_TYPE_USER_INPUT') {
          const rawText = extractTranscriptTextContent(parsed);
          const candidate = extractShortPromptTitle(rawText, 76, { firstLineOnly: true });
          if (candidate) {
            title = candidate;
            break;
          }
        }
      } catch {
        // 忽略截断末行或损坏 JSON
      }
    }
  }
  if (sig && sig !== '0' && sig !== 'sym') {
    lruSet(transcriptTitleMemo, filePath, { sig, title }, MAX_SESSION_META_CACHE);
  }
  return title;
}

function decodeUserPromptFromStepPayload(rawBlob) {
  const buf = toUint8Array(rawBlob);
  if (!buf || buf.byteLength === 0) return '';
  const state = { off: 0 };
  const end = buf.byteLength;
  while (state.off < end) {
    const tag = Number(BigInt.asUintN(32, readProtoVarint(buf, state, end)));
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 19 && wt === 2) {
      const uiEnd = readSubEnd(buf, state, end);
      let query = '';
      let userResponse = '';
      const items = [];
      while (state.off < uiEnd) {
        const uTag = Number(BigInt.asUintN(32, readProtoVarint(buf, state, uiEnd)));
        const uFn = uTag >>> 3;
        const uWt = uTag & 7;
        if (uFn === 1 && uWt === 2) {
          query = readProtoString(buf, state, uiEnd);
        } else if (uFn === 2 && uWt === 2) {
          userResponse = readProtoString(buf, state, uiEnd);
        } else if (uFn === 3 && uWt === 2) {
          const itEnd = readSubEnd(buf, state, uiEnd);
          while (state.off < itEnd) {
            const iTag = Number(BigInt.asUintN(32, readProtoVarint(buf, state, itEnd)));
            if ((iTag >>> 3) === 1 && (iTag & 7) === 2) {
              const txt = readProtoString(buf, state, itEnd);
              if (txt) items.push(txt);
            } else {
              skipProtoField(buf, state, iTag & 7, itEnd);
            }
          }
          state.off = itEnd;
        } else {
          skipProtoField(buf, state, uWt, uiEnd);
        }
      }
      state.off = uiEnd;
      return userResponse || items.join('\n') || query || '';
    }
    skipProtoField(buf, state, wt, end);
  }
  return '';
}

export function inspectConversationDbLight(
  dbPath,
  { needPromptTitle = false, dbStat = null, walStat = null, clientRoot = '' } = {}
) {
  const dbSig = dbStat
    ? sessionFileStamp(dbStat)
    : lstatMtimeAndSizeSig(dbPath);
  const walSize = Number(walStat?.size || 0);
  const walSig = walSize > 0 ? sessionFileStamp(walStat) : '0';
  const sig = `${dbSig}|${walSig}`;
  if (dbSig && dbSig !== '0' && dbSig !== 'sym') {
    const cached = lruGet(dbLightMemo, dbPath);
    if (cached && cached.sig === sig && (!needPromptTitle || cached.hasPromptTitle)) {
      return cached.data;
    }
  }

  if (clientRoot) {
    const name = basename(dbPath);
    const dbCheck = resolveNoFollowFile(clientRoot, ['conversations', name]);
    const walCheck = resolveNoFollowFile(clientRoot, ['conversations', `${name}-wal`]);
    if (!dbCheck.ok || !dbCheck.exists || !walCheck.ok) return null;
  }

  let result = null;
  try {
    result = withReadOnlySqliteDb(
      dbPath,
      (db) => {
        let trajectoryType = 0;
        let sourceNum = 0;
        try {
          const mr = db.prepare('SELECT trajectory_type, source FROM trajectory_meta LIMIT 1').get();
          trajectoryType = Number(mr?.trajectory_type || 0);
          sourceNum = Number(mr?.source || 0);
        } catch {
          // ignore
        }

        let stepCount = 0;
        let genCount = 0;
        let firstPromptTitle = '';
        try {
          const cRow = db.prepare('SELECT count(*) AS cnt FROM steps').get();
          stepCount = Math.max(0, Number(cRow?.cnt || 0));
          if (needPromptTitle && stepCount > 0) {
            const uiRows = db
              .prepare('SELECT step_payload FROM steps WHERE step_type = 14 ORDER BY idx ASC LIMIT 3')
              .all();
            for (const r of uiRows || []) {
              if (!r?.step_payload) continue;
              const raw = decodeUserPromptFromStepPayload(r.step_payload);
              const title = extractShortPromptTitle(raw, 76, { firstLineOnly: true });
              if (title) {
                firstPromptTitle = title;
                break;
              }
            }
          }
        } catch {
          // ignore
        }
        try {
          const gRow = db.prepare('SELECT count(*) AS cnt FROM gen_metadata').get();
          genCount = Math.max(0, Number(gRow?.cnt || 0));
        } catch {
          // ignore
        }

        let metaBlobInfo = {
          workspaceUri: '',
          projectId: '',
          parentConversationId: '',
          rootConversationId: '',
          nestingDepth: 0,
          hasSubagentSpec: false,
          createdMs: 0,
        };
        try {
          const br = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1").get();
          if (br?.data) metaBlobInfo = decodeMetaBlobLight(br.data);
        } catch {
          // ignore
        }

        return {
          trajectoryType,
          sourceNum,
          stepCount,
          genCount,
          firstPromptTitle,
          ...metaBlobInfo,
        };
      },
      { busyTimeoutMs: 120, maxAttempts: 1, dbStat, walStat, skipWalStat: walStat === null && dbStat !== null }
    );
  } catch {
    return null;
  }

  if (result && dbSig && dbSig !== '0' && dbSig !== 'sym') {
    lruSet(
      dbLightMemo,
      dbPath,
      { sig, hasPromptTitle: Boolean(needPromptTitle), data: result },
      MAX_SESSION_META_CACHE
    );
  }
  return result;
}

export function readClientSummarySnapshot(clientRoot, expectedAppDataDir) {
  const sumCheck = resolveNoFollowFile(clientRoot, ['conversation_summaries.db']);
  const summaryMap = new Map();
  let parentTableMap = new Map();
  const sideQuestionParentMap = new Map();
  if (!sumCheck.ok || !sumCheck.exists || !hasBuiltinNodeSqlite()) {
    return { hasSummaryDb: Boolean(sumCheck.exists), summaryMap, parentTableMap, sideQuestionParentMap };
  }
  const walSig = computeSqliteWalSig(sumCheck.path);
  const sig = `${sessionFileStamp(sumCheck.stat)}|${walSig.sig}`;
  const cacheKey = `${sumCheck.path}|${expectedAppDataDir || ''}`;
  const cached = lruGet(summarySnapshotMemo, cacheKey);
  if (walSig.exists && cached?.sig === sig) {
    return cached.snapshot;
  }
  let readSucceeded = false;
  try {
    withReadOnlySqliteDb(sumCheck.path, (db) => {
      let rows = [];
      try {
        rows = db
          .prepare(
            `SELECT
              conversation_id, title, preview, step_count, last_modified_time,
              workspace_uris, status, source, project_id, parent_conversation_id,
              nesting_depth, not_fully_idle, killed, app_data_dir, raw_summary
            FROM conversation_summaries`
          )
          .all();
      } catch {
        try {
          rows = db
            .prepare(
              `SELECT
                conversation_id, title, step_count, last_modified_time,
                workspace_uris, status, project_id, parent_conversation_id,
                nesting_depth, app_data_dir
              FROM conversation_summaries`
            )
            .all();
        } catch {
          return;
        }
      }

      for (const row of rows || []) {
        const cid = normalizeSessionUuid(row?.conversation_id);
        if (!cid) continue;
        const rowDir = String(row?.app_data_dir || '').trim().toLowerCase();
        const isNative = !rowDir || rowDir === expectedAppDataDir;
        const prev = summaryMap.get(cid);
        if (!prev || (isNative && !prev._isNative)) {
          const oldRow = cached?.snapshot.summaryMap.get(cid);
          const same =
            oldRow &&
            oldRow._isNative === isNative &&
            Object.keys(row).every((key) => isDeepStrictEqual(row[key], oldRow[key])) &&
            Object.keys(oldRow).length === Object.keys(row).length + 2;
          const entry = same ? oldRow : { ...row, _isNative: isNative, _relations: decodeSummaryRelationsLight(row) };
          summaryMap.set(cid, entry);
          for (const sqId of entry._relations.sideQuestionChildren) {
            if (sqId !== cid) {
              sideQuestionParentMap.set(sqId, cid);
            }
          }
        }
      }

      parentTableMap = readConversationParentsMap(db);
      readSucceeded = true;
    });
  } catch {
    // 忽略读取异常
  }
  const snapshot = { hasSummaryDb: true, summaryMap, parentTableMap, sideQuestionParentMap };
  if (readSucceeded && walSig.exists && walSig.sig) {
    lruSet(summarySnapshotMemo, cacheKey, { sig, snapshot }, MAX_SUMMARY_SNAPSHOT_CACHE);
  }
  return snapshot;
}

export function readClientMetadataCache(clientRoot) {
  const map = new Map();
  const check = resolveNoFollowFile(clientRoot, ['cache', 'conversation_metadata.json']);
  return readSessionIndexFile(
    check,
    (bytes, previous) => {
      const parsed = JSON.parse(bytes.toString('utf8'));
      const convs = parsed?.conversations;
      if (convs && typeof convs === 'object') {
        for (const [rawId, val] of Object.entries(convs)) {
          const cid = normalizeSessionUuid(rawId);
          if (!cid || !val || typeof val !== 'object') continue;
          const sum = val.summary && typeof val.summary === 'object' ? val.summary : val;
          const record = {
            title: String(sum.Title || sum.title || '').trim(),
            preview: String(sum.Preview || sum.preview || '').trim(),
            workspaceUris: Array.isArray(sum.WorkspaceURIs)
              ? sum.WorkspaceURIs
              : parseWorkspaceUrisColumn(sum.workspace_uris || ''),
            updatedAtMs:
              parseIsoMs(sum.UpdatedAt || sum.updated_at || normalizeSqliteIsoTime(sum.last_modified_time)) || 0,
          };
          const old = previous?.get(cid);
          map.set(cid, old && isDeepStrictEqual(old, record) ? old : record);
        }
      }
      return map;
    },
    map
  );
}
