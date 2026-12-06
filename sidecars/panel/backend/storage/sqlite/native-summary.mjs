/** @fileoverview 本地会话摘要读取与唯一摘要 Memo。 */

import { unescapePbtxtString } from '../proto-wire.mjs';
import { ANNOTATION_DIRS, PRODUCT_DATA_ROOTS } from '../../core/environment.mjs';
import { basename, join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { computeSqliteWalSig, getNodeSqliteDatabaseSync, normalizeSqliteIsoTime, withReadOnlySqliteDb } from './client.mjs';
import { decodeProtoCascadeTrajectorySummary } from './native-metadata.mjs';
import { parseIsoMs } from '../../metrics/measurement.mjs';
import { parseWorkspaceUrisColumn } from '../../../shared/workspace-uri.mjs';

export const UUID_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 从 `annotations/<cascadeId>.pbtxt` 文本内容中提取顶层 `title` 字段。
 *
 * @param {string} rawText
 * @returns {string}
 */
export function parseAnnotationPbtxtTitle(rawText) {
  if (typeof rawText !== 'string' || !rawText) return '';
  const dq = rawText.match(/(?:^|\r?\n)\s*title\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (dq) {
    return unescapePbtxtString(dq[1]).trim();
  }
  const sq = rawText.match(/(?:^|\r?\n)\s*title\s*:\s*'((?:\\.|[^'\\])*)'/);
  if (sq) {
    return unescapePbtxtString(sq[1]).trim();
  }
  return '';
}

/**
 * 按会话 ID 在各产品目录的 `annotations/<cascadeId>.pbtxt` 中查找标题。
 *
 * @param {string} cascadeId
 * @param {string[]} [annotationDirs=ANNOTATION_DIRS]
 * @returns {string}
 */
export function readAnnotationTitleForCascade(cascadeId, annotationDirs = ANNOTATION_DIRS) {
  const normId = String(cascadeId || '').trim().toLowerCase();
  if (!normId) return '';
  const dirs = Array.isArray(annotationDirs) ? annotationDirs : [];
  for (const dir of dirs) {
    if (!dir) continue;
    const filePath = join(dir, `${normId}.pbtxt`);
    if (!existsSync(filePath)) continue;
    try {
      const title = parseAnnotationPbtxtTitle(readFileSync(filePath, 'utf8'));
      if (title) return title;
    } catch {
      // 忽略单文件读取失败
    }
  }
  return '';
}

// ---------------------------------------------------------------------------
// 零依赖轻量 Protobuf Wire 解码器（按需提取指标字段，O(1) 跳过大体积载荷）
// ---------------------------------------------------------------------------

export function pickReadOnlySqliteOpts(options) {
  if (!options || typeof options !== 'object') return undefined;
  const out = {};
  if (options.busyTimeoutMs != null) out.busyTimeoutMs = options.busyTimeoutMs;
  if (options.maxAttempts != null) out.maxAttempts = options.maxAttempts;
  return Object.keys(out).length > 0 ? out : undefined;
}

function readLocalSummaryDb({ rootName, dbPath, summarySig }, sqliteOpts = undefined) {
  return withReadOnlySqliteDb(dbPath, (db) => {
    let rows = [];
    let reusable = true;
    try {
      try {
        rows = db
          .prepare(
            `SELECT
               conversation_id,
               title,
               preview,
               status,
               source,
               parent_conversation_id,
               nesting_depth,
               agent_name,
               not_fully_idle,
               killed,
               step_count,
               last_modified_time,
               app_data_dir,
               workspace_uris,
               raw_summary
             FROM conversation_summaries`
          )
          .all();
      } catch (err) {
        if (!/no such column/i.test(String(err?.message || ''))) reusable = false;
        rows = db
          .prepare(
            `SELECT
               conversation_id,
               title,
               preview,
               status,
               source,
               parent_conversation_id,
               nesting_depth,
               agent_name,
               not_fully_idle,
               killed,
               step_count,
               last_modified_time,
               app_data_dir,
               raw_summary
             FROM conversation_summaries`
          )
          .all();
      }
    } catch (err) {
      if (!/no such column/i.test(String(err?.message || ''))) reusable = false;
      rows = db
        .prepare(
          `SELECT
             conversation_id,
             title,
             status,
             parent_conversation_id,
             agent_name,
             not_fully_idle,
             killed,
             step_count,
             last_modified_time,
             app_data_dir
           FROM conversation_summaries`
        )
        .all();
    }
    let parentRows = [];
    try {
      parentRows = db
        .prepare('SELECT conversation_id, parent_id FROM conversation_parents')
        .all();
    } catch (err) {
      if (!/no such table/i.test(String(err?.message || ''))) reusable = false;
    }

    const summaries = [];
    for (const row of rows || []) {
      const cidLower = String(row?.conversation_id || '').trim().toLowerCase();
      if (!cidLower) continue;

      let decoded = null;
      if (row?.raw_summary) {
        try {
          decoded = decodeProtoCascadeTrajectorySummary(row.raw_summary);
        } catch {
          decoded = null;
        }
      }

      const appDataDir = String(row?.app_data_dir || '').trim().toLowerCase();
      const isNativeRootRow = Boolean(appDataDir && appDataDir === rootName);
      const sqlLastMod = normalizeSqliteIsoTime(row?.last_modified_time);
      const createdTime = String(
        decoded?.createdTime || decoded?.trajectoryMetadata?.createdAt || ''
      );
      const lastModifiedTime = String(decoded?.lastModifiedTime || sqlLastMod || createdTime || '');
      const lastModifiedMs = parseIsoMs(lastModifiedTime);
      const rawStatus = String(decoded?.status || row?.status || '').trim();
      const killed = Boolean(decoded?.killed ?? Number(row?.killed));
      const notFullyIdle = Boolean(decoded?.notFullyIdle ?? Number(row?.not_fully_idle) > 0);
      const isRunning =
        !killed &&
        (rawStatus === 'CASCADE_RUN_STATUS_RUNNING' ||
          (notFullyIdle && rawStatus !== 'CASCADE_RUN_STATUS_IDLE'));
      const effectiveStatus = isRunning
        ? 'CASCADE_RUN_STATUS_RUNNING'
        : rawStatus || 'CASCADE_RUN_STATUS_IDLE';

      const rawMeta = decoded?.trajectoryMetadata || null;
      const parentConversationId = String(
        rawMeta?.parentConversationId || row?.parent_conversation_id || ''
      )
        .trim()
        .toLowerCase();
      const rootConversationId = String(rawMeta?.rootConversationId || '').trim().toLowerCase();
      const agentName = String(
        rawMeta?.agentScript?.name || row?.agent_name || ''
      ).trim();
      const title = String(decoded?.annotations?.title || row?.title || '').trim();
      const stepCount = Math.max(
        0,
        Math.floor(Number(decoded?.stepCount ?? row?.step_count ?? 0) || 0)
      );
      const trajectoryType = Number(decoded?.trajectoryType || 0);
      const isSideQuestion = trajectoryType === 22;
      const forkParentConversationId = String(decoded?.forkParentConversationId || '')
        .trim()
        .toLowerCase();

      const sideQuestionIds = Array.isArray(decoded?.annotations?.sideQuestionCascadeIds)
        ? decoded.annotations.sideQuestionCascadeIds
        : [];
      const sideQuestionTitles = decoded?.annotations?.sideQuestionTitles || {};
      const workspaceUri = parseWorkspaceUrisColumn(row?.workspace_uris)[0] || '';

      const entry = {
        cascadeId: cidLower,
        title,
        status: effectiveStatus,
        parentConversationId,
        rootConversationId,
        agentName,
        subagentSpec: rawMeta?.subagentSpec || null,
        stepCount,
        lastModifiedTime,
        lastModifiedMs,
        createdTime,
        appDataDir,
        notFullyIdle,
        killed,
        isNativeRootRow,
        trajectoryType,
        isSideQuestion,
        forkParentConversationId,
        ...(workspaceUri ? { workspaceUri } : {}),
      };

      const summaryRpcShape = {
        summary: String(decoded?.summary || row?.preview || ''),
        stepCount,
        lastModifiedTime,
        createdTime,
        status: effectiveStatus,
        source: String(decoded?.source || row?.source || ''),
        appDataDir,
        notFullyIdle,
        killed,
        trajectoryType,
        isSideQuestion,
        forkParentConversationId,
        ...(workspaceUri
          ? { workspaces: [{ workspaceFolderAbsoluteUri: workspaceUri }] }
          : {}),
        annotations: {
          title,
          archived: Boolean(decoded?.annotations?.archived),
          sideQuestionCascadeIds: sideQuestionIds,
          sideQuestionTitles,
        },
        trajectoryMetadata: {
          createdAt: String(rawMeta?.createdAt || createdTime || ''),
          parentConversationId,
          rootConversationId,
          nestingDepth: Number(rawMeta?.nestingDepth ?? row?.nesting_depth ?? 0),
          subagentSpec: rawMeta?.subagentSpec || null,
          agentScript: agentName ? { name: agentName } : null,
        },
      };

      summaries.push([entry, summaryRpcShape]);
    }
    return { summarySig, summaries, parentRows, reusable };
  }, sqliteOpts);
}

/**
 * 读取并缓存各产品数据根目录（Desktop / IDE / CLI）下的 `conversation_summaries.db` 完整快照。
 * 使用 `.db` 与 `.db-wal` 复合签名缓存摘要，只有签名变化的默认根目录需要重新查询。
 *
 * @param {string[]} [productRoots=PRODUCT_DATA_ROOTS]
 * @param {{ forceRefresh?: boolean, busyTimeoutMs?: number, maxAttempts?: number }} [options={}]
 */
export function readLocalSummarySnapshot(
  productRoots = PRODUCT_DATA_ROOTS,
  { forceRefresh = false, busyTimeoutMs, maxAttempts } = {}
) {
  const sqliteOpts = pickReadOnlySqliteOpts({ busyTimeoutMs, maxAttempts });
  const DatabaseSync = getNodeSqliteDatabaseSync();
  if (!DatabaseSync) {
    return { available: false, sig: '', byId: new Map(), summariesObj: {}, sideQuestionParents: {} };
  }
  const useDefaultRoots = productRoots === PRODUCT_DATA_ROOTS;
  const roots = Array.isArray(productRoots) ? productRoots : [];
  const sigParts = [];
  const targets = [];

  for (const root of roots) {
    if (!root) continue;
    const dbPath = join(root, 'conversation_summaries.db');
    const walInfo = computeSqliteWalSig(dbPath);
    if (!walInfo.exists) continue;
    sigParts.push(`${dbPath}:${walInfo.sig}`);
    targets.push({ rootName: basename(root).toLowerCase(), dbPath, summarySig: walInfo.sig });
  }

  const rootsKey = roots
    .map((r) => String(r || '').trim())
    .filter(Boolean)
    .join('\n');

  if (targets.length === 0) {
    if (useDefaultRoots) {
      localSummaryMemo.sig = '';
      localSummaryMemo.byDbPath.clear();
      localSummaryMemo.byId.clear();
      localSummaryMemo.available = false;
      localSummaryMemo.summariesObj = {};
      localSummaryMemo.sideQuestionParents = {};
    }
    if (rootsKey && localSummaryMemo.byRootsKey instanceof Map) {
      localSummaryMemo.byRootsKey.delete(rootsKey);
    }
    return { available: false, sig: '', byId: new Map(), summariesObj: {}, sideQuestionParents: {} };
  }

  const sig = sigParts.join('||');
  if (!forceRefresh) {
    if (
      useDefaultRoots &&
      localSummaryMemo.sig === sig &&
      localSummaryMemo.available
    ) {
      return {
        available: true,
        sig,
        byId: localSummaryMemo.byId,
        summariesObj: localSummaryMemo.summariesObj || {},
        sideQuestionParents: localSummaryMemo.sideQuestionParents || {},
      };
    }
    if (rootsKey && localSummaryMemo.byRootsKey instanceof Map) {
      const cached = localSummaryMemo.byRootsKey.get(rootsKey);
      if (cached && cached.sig === sig && cached.available) {
        localSummaryMemo.byRootsKey.delete(rootsKey);
        localSummaryMemo.byRootsKey.set(rootsKey, cached);
        return {
          available: true,
          sig,
          byId: cached.byId,
          summariesObj: cached.summariesObj,
          sideQuestionParents: cached.sideQuestionParents,
        };
      }
    }
  }

  const nextMap = new Map();
  const nextSummariesObj = {};
  const nextSideQuestionParents = {};
  let anyDbSucceeded = false;

  const nextDbSnapshots = useDefaultRoots ? new Map() : null;
  for (const target of targets) {
    let snapshot = !forceRefresh && useDefaultRoots ? localSummaryMemo.byDbPath.get(target.dbPath) : null;
    if (snapshot?.summarySig !== target.summarySig) {
      try {
        snapshot = readLocalSummaryDb(target, sqliteOpts);
      } catch {
        // 忽略正在初始化或不可读的单个 SQLite 摘要库。
        continue;
      }
    }
    if (!snapshot) continue;
    anyDbSucceeded = true;
    if (snapshot.reusable) nextDbSnapshots?.set(target.dbPath, snapshot);
    for (const [entry, summaryRpcShape] of snapshot.summaries) {
      const { cascadeId: cidLower, title, isSideQuestion, forkParentConversationId } = entry;
      const { sideQuestionCascadeIds: sideQuestionIds, sideQuestionTitles } = summaryRpcShape.annotations;
      const prev = nextMap.get(cidLower);
      if (
        !prev ||
        (entry.isNativeRootRow && !prev.isNativeRootRow) ||
        (entry.isNativeRootRow === prev.isNativeRootRow &&
          entry.lastModifiedMs >= prev.lastModifiedMs)
      ) {
        nextMap.set(cidLower, entry);
        nextSummariesObj[cidLower] = summaryRpcShape;
      }

      if (isSideQuestion && forkParentConversationId) {
        const existingSq = nextSideQuestionParents[cidLower];
        nextSideQuestionParents[cidLower] = {
          parentConversationId: existingSq?.parentConversationId || forkParentConversationId,
          title: existingSq?.title || title || '',
        };
      }

      for (const sqId of sideQuestionIds) {
        const sqLower = String(sqId || '').trim().toLowerCase();
        if (!sqLower) continue;
        nextSideQuestionParents[sqLower] = {
          parentConversationId: cidLower,
          title: String(sideQuestionTitles[sqLower] || nextSideQuestionParents[sqLower]?.title || ''),
        };
      }
      for (const [sqKey, sqTitle] of Object.entries(sideQuestionTitles)) {
        const sqLower = String(sqKey || '').trim().toLowerCase();
        if (!sqLower) continue;
        const existingSq = nextSideQuestionParents[sqLower];
        nextSideQuestionParents[sqLower] = {
          parentConversationId: existingSq?.parentConversationId || cidLower,
          title: String(sqTitle || existingSq?.title || ''),
        };
      }
    }

    for (const pRow of snapshot.parentRows || []) {
      const sqLower = String(pRow?.conversation_id || '').trim().toLowerCase();
      const parentLower = String(pRow?.parent_id || '').trim().toLowerCase();
      if (!sqLower || !parentLower) continue;
      const childSummary = nextSummariesObj[sqLower];
      if (
        childSummary &&
        !childSummary.isSideQuestion &&
        (childSummary.trajectoryMetadata?.subagentSpec ||
          (Number(childSummary.trajectoryType) > 0 && Number(childSummary.trajectoryType) !== 22))
      ) {
        // 排除通过 fork 创建的蜂群工蜂或常规子代理，避免误归入旁路提问
        continue;
      }
      const parentSummary = nextSummariesObj[parentLower];
      const titleFromParent = String(
        parentSummary?.annotations?.sideQuestionTitles?.[sqLower] ||
          nextSideQuestionParents[sqLower]?.title ||
          ''
      );
      nextSideQuestionParents[sqLower] = {
        parentConversationId: parentLower,
        title: titleFromParent,
      };
    }
  }
  if (nextDbSnapshots) localSummaryMemo.byDbPath = nextDbSnapshots;

  if (!anyDbSucceeded) {
    return { available: false, sig: '', byId: new Map(), summariesObj: {}, sideQuestionParents: {} };
  }

  if (useDefaultRoots) {
    localSummaryMemo.sig = sig;
    localSummaryMemo.byId = nextMap;
    localSummaryMemo.available = true;
    localSummaryMemo.summariesObj = nextSummariesObj;
    localSummaryMemo.sideQuestionParents = nextSideQuestionParents;
    localSummaryMemo.refreshedAtMs = Date.now();
  } else if (rootsKey && localSummaryMemo.byRootsKey instanceof Map) {
    if (!localSummaryMemo.byRootsKey.has(rootsKey) && localSummaryMemo.byRootsKey.size >= 8) {
      localSummaryMemo.byRootsKey.delete(localSummaryMemo.byRootsKey.keys().next().value);
    }
    localSummaryMemo.byRootsKey.delete(rootsKey);
    localSummaryMemo.byRootsKey.set(rootsKey, {
      available: true,
      sig,
      byId: nextMap,
      summariesObj: nextSummariesObj,
      sideQuestionParents: nextSideQuestionParents,
    });
  }

  return {
    available: true,
    sig,
    byId: nextMap,
    summariesObj: nextSummariesObj,
    sideQuestionParents: nextSideQuestionParents,
  };
}

/**
 * 读取并缓存各产品数据根目录下的 `conversation_summaries.db` 摘要索引（返回 `Map`，保持向后兼容）。
 *
 * @param {string[]} [productRoots=PRODUCT_DATA_ROOTS]
 * @returns {Map<string, object>}
 */
export function readLocalSummaryIndex(productRoots = PRODUCT_DATA_ROOTS, options = {}) {
  return readLocalSummarySnapshot(productRoots, options).byId;
}

export const localSummaryMemo = {
  sig: '',
  byId: new Map(),
  available: false,
  summariesObj: {},
  sideQuestionParents: {},
  refreshedAtMs: 0,
  byRootsKey: new Map(),
  byDbPath: new Map(),
};
