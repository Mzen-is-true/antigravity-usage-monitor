/** @fileoverview 迁移候选目录和迁移专用数据库、摘要与注释读取策略。 */

import {
  SESSION_CLIENT_DEFS,
  SESSION_UUID_RE,
  decodeMetaBlobLight,
  extractDesktopProjectsFromSummaryMap,
  isDbLightSubagent,
  isSummarySubagent,
  resolveGeminiDir,
  resolveNoFollowFile,
  resolveNoFollowPath,
  sumVerifiedDirTreeBytes,
} from '../storage/layout.mjs';
import {
  existsSync,
  readFileSync,
  readdirSync,
} from 'node:fs';
import { extractShortPromptTitle } from '../../../shared/prompt-clean.mjs';
import {
  hasBuiltinNodeSqlite,
  normalizeSqliteIsoTime,
  withReadOnlySqliteDb,
} from '../../storage/sqlite/client.mjs';
import { join } from 'node:path';
import { parseAnnotationPbtxtTitle } from '../../storage/sqlite/native-summary.mjs';
import { parseIsoMs } from '../../metrics/measurement.mjs';
import {
  parseWorkspaceDisplayLabel,
  parseWorkspaceUrisColumn,
  toDesktopEncodedWorkspaceUri,
  toRawWorkspaceFileUri,
} from '../../../shared/workspace-uri.mjs';
import {
  readProtoString,
  readProtoVarint,
  readSubEnd,
  skipProtoField,
  toUint8Array,
} from '../../storage/proto-wire.mjs';

const MIGRATOR_MAX_SESSIONS_PER_CLIENT = 5000;
const MIGRATOR_MAX_COLD_DB_INSPECTS = 120;
export const MIGRATOR_OUTSIDE_PROJECT_ID = 'outside-of-project';
export const MIGRATOR_CLI_PROJECT_ID = 'default-cli-project';

/**
 * 将 `file://` URI 或本地路径规整为未转义冒号的原始 `file:///` URI（供 Workspace `fn 1`/`fn 2` 及 CLI 摘要使用）。
 *
 * @param {string} rawInput
 * @returns {string}
 */
export function migratorToRawFileUri(rawInput) {
  return toRawWorkspaceFileUri(rawInput);
}

export function migratorToDesktopEncodedUri(rawInput) {
  return toDesktopEncodedWorkspaceUri(rawInput);
}

export function migratorParseWorkspaceLabel(rawUri) {
  return parseWorkspaceDisplayLabel(rawUri);
}

export function migratorParseWorkspaceUrisColumn(rawVal) {
  return parseWorkspaceUrisColumn(rawVal);
}

function migratorCleanPromptTitle(rawText, maxChars = 72) {
  return extractShortPromptTitle(rawText, maxChars);
}

function migratorDecodeUserPromptFromStepPayload(rawBlob) {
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
      const merged = userResponse || items.join(' ') || query;
      if (merged) return migratorCleanPromptTitle(merged);
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  return '';
}

export function migratorInspectConversationDbLight(dbPath, { needPromptTitle = false } = {}) {
  try {
    return withReadOnlySqliteDb(dbPath, (db) => {
      let trajectoryType = 0;
      let sourceNum = 0;
      try {
        const metaRow = db
          .prepare('SELECT trajectory_type, source FROM trajectory_meta LIMIT 1')
          .get();
        trajectoryType = Number(metaRow?.trajectory_type || 0);
        sourceNum = Number(metaRow?.source || 0);
      } catch {
        // 兼容最小表结构
      }

      let stepCount = 0;
      let lastUserInputStepIndex = -1;
      let firstPromptTitle = '';
      try {
        const cntRow = db.prepare('SELECT count(*) AS cnt FROM steps').get();
        stepCount = Math.max(0, Number(cntRow?.cnt || 0));
        const lastUiRow = db
          .prepare('SELECT max(idx) AS max_idx FROM steps WHERE step_type = 14')
          .get();
        if (lastUiRow && lastUiRow.max_idx != null) {
          lastUserInputStepIndex = Number(lastUiRow.max_idx);
        }
        if (needPromptTitle && stepCount > 0) {
          const uiRows = db
            .prepare('SELECT step_payload FROM steps WHERE step_type = 14 ORDER BY idx ASC LIMIT 3')
            .all();
          for (const row of uiRows || []) {
            if (!row?.step_payload) continue;
            const extracted = migratorDecodeUserPromptFromStepPayload(row.step_payload);
            if (extracted) {
              firstPromptTitle = extracted;
              break;
            }
          }
        }
      } catch {
        // 忽略步骤读取异常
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
        const blobRow = db
          .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1")
          .get();
        if (blobRow?.data) {
          metaBlobInfo = decodeMetaBlobLight(blobRow.data);
        }
      } catch {
        // 忽略 blob 缺失
      }

      return {
        trajectoryType,
        sourceNum,
        stepCount,
        lastUserInputStepIndex,
        firstPromptTitle,
        ...metaBlobInfo,
      };
    });
  } catch {
    return null;
  }
}

export function migratorReadClientSummaryMap(clientRoot, expectedAppDataDir) {
  const sumDbPath = join(clientRoot, 'conversation_summaries.db');
  const map = new Map();
  if (!existsSync(sumDbPath)) {
    return { hasSummaryDb: false, map };
  }
  try {
    withReadOnlySqliteDb(sumDbPath, (db) => {
      let rows = [];
      try {
        rows = db
          .prepare(
            `SELECT
               conversation_id,
               title,
               preview,
               step_count,
               last_modified_time,
               workspace_uris,
               status,
               source,
               project_id,
               agent_name,
               parent_conversation_id,
               nesting_depth,
               not_fully_idle,
               killed,
               last_user_input_time,
               last_user_input_step_index,
               app_data_dir,
               raw_summary
             FROM conversation_summaries`
          )
          .all();
      } catch {
        rows = db
          .prepare(
            `SELECT
               conversation_id,
               title,
               step_count,
               last_modified_time,
               workspace_uris,
               status,
               project_id,
               parent_conversation_id,
               nesting_depth,
               not_fully_idle,
               killed,
               app_data_dir
             FROM conversation_summaries`
          )
          .all();
      }
      for (const row of rows || []) {
        const cid = String(row?.conversation_id || '').trim().toLowerCase();
        if (!cid || !SESSION_UUID_RE.test(cid)) continue;
        const rowDir = String(row?.app_data_dir || '').trim().toLowerCase();
        const isNative = !rowDir || rowDir === expectedAppDataDir;
        const prev = map.get(cid);
        if (!prev || (isNative && !prev._isNative)) {
          map.set(cid, { ...row, _isNative: isNative });
        }
      }
    });
    return { hasSummaryDb: true, map };
  } catch {
    return { hasSummaryDb: true, map };
  }
}

export function migratorExtractDesktopProjects(summaryMap) {
  return extractDesktopProjectsFromSummaryMap(summaryMap);
}

export function migratorReadAnnotationTitle(clientRoot, cid) {
  const annCheck = resolveNoFollowFile(clientRoot, ['annotations', `${cid}.pbtxt`]);
  if (!annCheck.ok || !annCheck.exists) return '';
  try {
    return parseAnnotationPbtxtTitle(readFileSync(annCheck.path, 'utf8'));
  } catch {
    return '';
  }
}

function migratorComputeDbFileInfo(clientRoot, cid, walSet = null, shmSet = null) {
  const dbCheck = resolveNoFollowFile(clientRoot, ['conversations', `${cid}.db`]);
  if (!dbCheck.ok || !dbCheck.exists || !dbCheck.stat) return null;
  const dbPath = dbCheck.path;
  try {
    const dbStat = dbCheck.stat;
    let dbSizeBytes = Number(dbStat.size || 0);
    let mtimeMs = Number(dbStat.mtimeMs || 0);
    let hasNonEmptyWal = false;
    const hasWal = walSet ? walSet.has(`${cid}.db-wal`) : existsSync(`${dbPath}-wal`);
    if (hasWal) {
      const walCheck = resolveNoFollowFile(clientRoot, ['conversations', `${cid}.db-wal`]);
      if (walCheck.ok && walCheck.exists && walCheck.stat) {
        const walSize = Number(walCheck.stat.size || 0);
        dbSizeBytes += walSize;
        // 0 字节的空 .db-wal 仅由只读打开/checkpoint 残留，不含真实写入，忽略其 mtime 避免拉平老会话时间
        if (walSize > 0) {
          hasNonEmptyWal = true;
          mtimeMs = Math.max(mtimeMs, Number(walCheck.stat.mtimeMs || 0));
        }
      }
    }
    const hasShm = shmSet ? shmSet.has(`${cid}.db-shm`) : existsSync(`${dbPath}-shm`);
    if (hasShm) {
      const shmCheck = resolveNoFollowFile(clientRoot, ['conversations', `${cid}.db-shm`]);
      if (shmCheck.ok && shmCheck.exists && shmCheck.stat) {
        dbSizeBytes += Number(shmCheck.stat.size || 0);
      }
    }
    return { dbPath, dbSizeBytes, sizeBytes: dbSizeBytes, mtimeMs, hasNonEmptyWal };
  } catch {
    return null;
  }
}

function migratorReadDirNameSet(dirPath) {
  const set = new Set();
  try {
    for (const name of readdirSync(dirPath)) {
      set.add(String(name).toLowerCase());
    }
  } catch {
    // 目录不存在或不可读时返回空集合
  }
  return set;
}

function migratorListClientSessions(clientDef, clientRoot, summaryMap, runningSet) {
  const convDir = join(clientRoot, 'conversations');
  if (!existsSync(convDir)) return [];
  let entries = [];
  try {
    entries = readdirSync(convDir);
  } catch {
    return [];
  }

  const walSet = new Set();
  const shmSet = new Set();
  for (const name of entries) {
    const lower = name.toLowerCase();
    if (lower.endsWith('.db-wal')) {
      walSet.add(lower);
    } else if (lower.endsWith('.db-shm')) {
      shmSet.add(lower);
    }
  }
  const brainIdSet = migratorReadDirNameSet(join(clientRoot, 'brain'));
  const annFileSet = migratorReadDirNameSet(join(clientRoot, 'annotations'));

  const dbCandidates = [];
  for (const name of entries) {
    if (!name.endsWith('.db')) continue;
    const cid = name.slice(0, -3).toLowerCase();
    if (!SESSION_UUID_RE.test(cid)) continue;
    const info = migratorComputeDbFileInfo(clientRoot, cid, walSet, shmSet);
    if (!info) continue;
    const summary = summaryMap.get(cid) || null;
    const summaryLastModMs = summary
      ? parseIsoMs(normalizeSqliteIsoTime(summary.last_modified_time)) || 0
      : 0;
    const effectiveLastModMs =
      summaryLastModMs > 0
        ? info.hasNonEmptyWal
          ? Math.max(summaryLastModMs, info.mtimeMs)
          : summaryLastModMs
        : info.mtimeMs;
    dbCandidates.push({
      cid,
      summary,
      info,
      sortMs: effectiveLastModMs,
    });
  }

  dbCandidates.sort((a, b) => b.sortMs - a.sortMs);

  const sessions = [];
  let coldDbInspectCount = 0;
  for (const cand of dbCandidates) {
    if (sessions.length >= MIGRATOR_MAX_SESSIONS_PER_CLIENT) break;
    const { cid, summary, info } = cand;

    if (isSummarySubagent(summary)) continue;

    const annTitle = annFileSet.has(`${cid}.pbtxt`)
      ? migratorReadAnnotationTitle(clientRoot, cid)
      : '';
    const sumTitle = String(summary?.title || '').trim();
    const sumPreview = String(summary?.preview || '').trim();
    const summaryStepCount = summary ? Math.max(0, Number(summary.step_count || 0)) : -1;
    if (summary && summaryStepCount === 0 && !runningSet.has(cid)) {
      continue;
    }

    const needDbInspect = !summary || (!annTitle && !sumTitle && !sumPreview);
    let dbLight = null;
    if (needDbInspect && coldDbInspectCount < MIGRATOR_MAX_COLD_DB_INSPECTS) {
      coldDbInspectCount += 1;
      dbLight = migratorInspectConversationDbLight(info.dbPath, {
        needPromptTitle: !annTitle && !sumTitle && !sumPreview,
      });
    }

    if (isDbLightSubagent(dbLight)) continue;

    const stepCount =
      summaryStepCount >= 0 ? summaryStepCount : Math.max(0, Number(dbLight?.stepCount || 0));
    if (stepCount === 0) continue;

    const title =
      annTitle ||
      sumTitle ||
      sumPreview ||
      String(dbLight?.firstPromptTitle || '').trim() ||
      cid.slice(0, 8);

    const uris = summary ? migratorParseWorkspaceUrisColumn(summary.workspace_uris) : [];
    const workspaceUri = uris[0] || String(dbLight?.workspaceUri || '').trim();
    const { name: workspaceName, displayPath: workspacePath } =
      migratorParseWorkspaceLabel(workspaceUri);

    const rawStatus = String(summary?.status || '').trim();
    const killed = Boolean(Number(summary?.killed || 0));
    const notFullyIdle = Boolean(Number(summary?.not_fully_idle || 0));
    const isRunning =
      runningSet.has(cid) ||
      (!killed &&
        (rawStatus === 'CASCADE_RUN_STATUS_RUNNING' ||
          (notFullyIdle && rawStatus !== 'CASCADE_RUN_STATUS_IDLE')));

    const hasBrain = brainIdSet.has(cid);
    let totalSizeBytes = Number(info.dbSizeBytes || info.sizeBytes || 0);
    if (hasBrain) {
      const brCheck = resolveNoFollowPath(clientRoot, ['brain', cid]);
      if (brCheck.ok && brCheck.exists && brCheck.stat?.isDirectory()) {
        totalSizeBytes += sumVerifiedDirTreeBytes(brCheck.path).sizeBytes;
      }
    }
    if (annFileSet.has(`${cid}.pbtxt`)) {
      const annCheck = resolveNoFollowFile(clientRoot, ['annotations', `${cid}.pbtxt`]);
      if (annCheck.ok && annCheck.exists && annCheck.stat) {
        totalSizeBytes += Number(annCheck.stat.size || 0);
      }
    }

    sessions.push({
      cascadeId: cid,
      clientId: clientDef.id,
      title,
      stepCount,
      lastModifiedMs: cand.sortMs,
      workspaceUri,
      workspaceName,
      workspacePath,
      projectId: String(summary?.project_id || dbLight?.projectId || '').trim(),
      sizeBytes: totalSizeBytes,
      dbSizeBytes: Number(info.dbSizeBytes || info.sizeBytes || 0),
      hasBrain,
      isRunning,
    });
  }

  return sessions;
}

/**
 * 探测本机多端 Antigravity 目录、各端可迁移根会话列表及桌面端目标项目列表。
 *
 * @param {{
 *   geminiDir?: string,
 *   runningCascadeIds?: Iterable<string>,
 * }} [options={}]
 */
export function getSessionMigrationCatalog(options = {}) {
  const sqliteSupported = hasBuiltinNodeSqlite();
  const geminiDir = resolveGeminiDir(options.geminiDir);
  const runningSet = new Set();
  if (options.runningCascadeIds) {
    for (const id of options.runningCascadeIds) {
      const norm = String(id || '').trim().toLowerCase();
      if (norm) runningSet.add(norm);
    }
  }

  const clients = [];
  const sessionsByClient = {};
  let desktopProjects = [];

  for (const def of SESSION_CLIENT_DEFS) {
    const root = join(geminiDir, def.dirName);
    const convDir = join(root, 'conversations');
    const sumDbPath = join(root, 'conversation_summaries.db');
    const rootExists = existsSync(root);
    const convExists = rootExists && existsSync(convDir);
    const hasSummaryDb = rootExists && existsSync(sumDbPath);

    let summaryMap = new Map();
    if (sqliteSupported && hasSummaryDb) {
      summaryMap = migratorReadClientSummaryMap(root, def.appDataDir).map;
    }

    if (def.id === 'desktop') {
      desktopProjects = migratorExtractDesktopProjects(summaryMap);
    }

    const sessions =
      sqliteSupported && convExists
        ? migratorListClientSessions(def, root, summaryMap, runningSet)
        : [];

    const hasUsableData = convExists && (hasSummaryDb || sessions.length > 0);
    const canBeTarget = Boolean(def.allowTarget && rootExists && convExists && hasSummaryDb);
    const canBeSource = Boolean(convExists && sessions.length > 0);

    sessionsByClient[def.id] = sessions;
    clients.push({
      id: def.id,
      dirName: def.dirName,
      rootPath: root,
      exists: hasUsableData,
      hasSummaryDb,
      canBeSource,
      canBeTarget,
      sessionCount: sessions.length,
    });
  }

  const detectedClients = clients.filter((c) => c.exists);
  const hasAnyTarget = detectedClients.some((c) => c.canBeTarget);
  const available = Boolean(sqliteSupported && detectedClients.length >= 2 && hasAnyTarget);

  return {
    available,
    sqliteSupported,
    clients,
    sessionsByClient,
    desktopProjects,
  };
}
