/**
 * @fileoverview 本机三端会话扫描、遥测融合、迁移目录投影与受控路径授权模块 (`scan.mjs`)。
 *
 * 本文件持有扫描投影与授权集合；预览和删除编排分别位于 `preview.mjs` / `api/session-commands.mjs`。
 * 所属 Usage Monitor 原生「会话中心（Session Hub）」提供以下后端服务：
 * 1. 四路合并扫描本机 Desktop / CLI / 旧版 IDE 会话，融合本插件账本的 Token/费用/步数遥测，
 *    并在单次扫描内零重复读取地同步投影跨端迁移目录 (`migrationCatalog`)；
 * 2. 删除前精准影响面预览（按端运行态/在线接口能力、实时运行态核验、级联子代理、跨源仅索引、迁移归档保护）；
 * 3. 双通道删除（离线两阶段事务清理 + 运行中官方 `DeleteConversation` 在线删除）与历史已删会话账本隐私补扫。
 */

import {
  SESSION_CLIENT_DEFS,
  decodeSummaryRelationsLight,
  extractDesktopProjectsFromSummaryMap,
  getSessionClientDef,
  isDbLightSubagent,
  isForkSession,
  normalizeSessionUuid,
  resolveGeminiDir,
  resolveLocalWorkspaceProjectDir,
  resolveMigrationBackupRoot,
  resolveNoFollowFile,
  resolveNoFollowPath,
  resolveScopedTrajectoryCacheStore,
} from './storage/layout.mjs';
import { computeStepCost, createStepModelResolver } from '../pricing/model-pricing.mjs';
import { detectOnlineDeleteClientsAsync } from './online-delete.mjs';
import { detectRunningClients, detectRunningClientsAsync } from './storage/processes.mjs';
import { evaluateSessionDeleteCapability, resolveSyncOnlineDeleteClients } from './preview.mjs';
import {
  existsSync,
  readFileSync,
  readdirSync,
} from 'node:fs';
import {
  extractFirstUserTitleFromTranscriptFile,
  inspectBrainDirInfo,
  inspectConversationDbLight,
  lstatVerifiedChild,
  readAnnotationTitleCached,
  readClientMetadataCache,
  readClientSummarySnapshot,
} from './readers.mjs';
import { findProtectedMigrationArchives } from './storage/artifacts.mjs';
import { getLocalTrajectoryCacheStore } from '../storage/cache/local-store.mjs';
import {
  hasBuiltinNodeSqlite,
  normalizeSqliteIsoTime,
  withReadOnlySqliteDb,
} from '../storage/sqlite/client.mjs';
import { join } from 'node:path';
import { parseIsoMs } from '../metrics/measurement.mjs';
import { parseSummaryProtoIndexIds } from '../storage/proto-wire.mjs';
import { parseWorkspaceDisplayLabel, parseWorkspaceUrisColumn } from '../../shared/workspace-uri.mjs';
import { recoverPendingCleanups } from './cleanup/transaction.mjs';

const MAX_COLD_DB_INSPECTS_PER_CLIENT = 160;

// 最近扫描授权的项目目录白名单（供受控 reveal 校验使用）
const authorizedProjectDirs = new Set();

function rememberAuthorizedProjectDir(dirPath) {
  const clean = String(dirPath || '').trim();
  if (!clean) return;
  authorizedProjectDirs.add(clean);
  if (authorizedProjectDirs.size > 2000) {
    const first = authorizedProjectDirs.values().next().value;
    if (first) authorizedProjectDirs.delete(first);
  }
}

export function getAuthorizedRevealSnapshot() {
  return new Set(authorizedProjectDirs);
}


const ledgerEntrySummaryMemo = new WeakMap(); // entry -> { stepsRef, stepCount, archived, summary }

function buildLedgerTelemetryLookup(cacheStore, warnings = null) {
  const map = new Map();
  if (!cacheStore || typeof cacheStore.listCachedTrajectoryEntries !== 'function') {
    return map;
  }
  let entries = [];
  try {
    entries = cacheStore.listCachedTrajectoryEntries();
  } catch (err) {
    if (Array.isArray(warnings)) {
      warnings.push(`ledger_telemetry_unavailable: ${err?.message || 'read_failed'}`);
    }
    return map;
  }
  let resolveStepModel = null;
  try {
    resolveStepModel = createStepModelResolver();
  } catch {
    resolveStepModel = null;
  }

  for (const [rawId, entry] of entries) {
    const cid = normalizeSessionUuid(rawId);
    if (!cid || !entry || typeof entry !== 'object') continue;
    const steps = Array.isArray(entry.steps) ? entry.steps : [];
    const archived = Boolean(entry.archived);
    let summary = null;
    const cached = ledgerEntrySummaryMemo.get(entry);
    if (
      cached &&
      cached.stepsRef.deref() === steps &&
      cached.stepCount === steps.length &&
      cached.archived === archived
    ) {
      summary = cached.summary;
    } else {
      let totalTokens = 0;
      let costUsd = 0;
      for (const st of steps) {
        if (!st || typeof st !== 'object') continue;
        const inTok = Math.max(0, Number(st.inputTokens || 0));
        const cacheTok = Math.max(0, Number(st.cacheReadTokens || 0));
        const outTok = Math.max(0, Number(st.outputTokens || 0));
        totalTokens += inTok + cacheTok + outTok;
        if (resolveStepModel) {
          try {
            const mInfo = resolveStepModel(st);
            const c = computeStepCost(st, mInfo?.pricing);
            if (Number.isFinite(c) && c > 0) costUsd += c;
          } catch {
            // ignore
          }
        }
      }
      summary = {
        recorded: true,
        stepCount: steps.length,
        totalTokens,
        costUsd: +costUsd.toFixed(4),
        archived,
        hasUsage: steps.length > 0 || totalTokens > 0,
      };
      ledgerEntrySummaryMemo.set(entry, {
        stepsRef: new WeakRef(steps),
        stepCount: steps.length,
        archived,
        summary,
      });
    }
    const prev = map.get(cid);
    if (!prev || summary.stepCount > prev.stepCount) {
      map.set(cid, summary);
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// 四路扫描 + 账本遥测融合
// ---------------------------------------------------------------------------

function scanSingleClientSessions(
  def,
  {
    geminiDir,
    rawGeminiOverride,
    backupDir,
    runningClients,
    onlineDeleteClients,
    telemetryLookup,
    options,
    warnings,
  }
) {
  const clientRoot = join(geminiDir, def.dirName);
  const rootExists = existsSync(clientRoot);
  const isClientRunning = Boolean(runningClients[def.id]);
  const onlineDeleteSupported = Boolean(isClientRunning && onlineDeleteClients?.[def.id]);

  // 仅在进程枚举可信且该客户端未运行时尝试崩溃恢复
  if (rootExists && !options.skipRecovery && runningClients.checked && !isClientRunning) {
    const rec = recoverPendingCleanups(clientRoot, def, {
      geminiDir: rawGeminiOverride || geminiDir,
      backupDir,
      electronAppDataDir: options.electronAppDataDir,
      runningClients,
    });
    warnings.push(...rec.warnings);
  }

  if (!rootExists) {
    return {
      clientInfo: {
        id: def.id,
        dirName: def.dirName,
        rootPath: clientRoot,
        exists: false,
        running: isClientRunning,
        onlineDeleteSupported,
        sessionCount: 0,
        indexOnlyCount: 0,
        totalSizeBytes: 0,
      },
      sessions: [],
      migrationInfo: {
        clientInfo: {
          id: def.id,
          dirName: def.dirName,
          rootPath: clientRoot,
          exists: false,
          hasSummaryDb: false,
          canBeSource: false,
          canBeTarget: false,
          sessionCount: 0,
        },
        sessions: [],
        desktopProjects: def.id === 'desktop' ? extractDesktopProjectsFromSummaryMap(new Map()) : null,
      },
    };
  }

  const { hasSummaryDb, summaryMap, parentTableMap, sideQuestionParentMap } =
    readClientSummarySnapshot(clientRoot, def.appDataDir);
  const metadataCacheMap = readClientMetadataCache(clientRoot);
  const protectedArchives = findProtectedMigrationArchives({
    backupDir,
    geminiDir: rawGeminiOverride,
    clientId: def.id,
    clientRoot,
  });

  // 读取 .pb 摘要索引 UUID
  const protoIds = new Set();
  if (def.summaryProtoFile) {
    const pfCheck = resolveNoFollowFile(clientRoot, [def.summaryProtoFile]);
    if (pfCheck.ok && pfCheck.exists) {
      try {
        const parsed = parseSummaryProtoIndexIds(readFileSync(pfCheck.path), {
          isDesktop: Boolean(def.isDesktopProto),
          strict: false,
        });
        for (const id of parsed) protoIds.add(id);
      } catch {
        // ignore
      }
    }
  }

  // 扫描实体产物目录（仅对目录祖先做一次 no-follow 校验，热循环内仅校验单段子项）
  const dbFileSet = new Set();
  const pbFileSet = new Set();
  const walFileSet = new Set();
  const shmFileSet = new Set();
  const convCheck = resolveNoFollowPath(clientRoot, ['conversations']);
  const verifiedConvDir =
    convCheck.ok && convCheck.exists && convCheck.stat?.isDirectory() ? convCheck.path : '';
  if (verifiedConvDir) {
    try {
      for (const name of readdirSync(verifiedConvDir)) {
        const lower = name.toLowerCase();
        if (lower.endsWith('.db')) {
          const id = normalizeSessionUuid(lower.slice(0, -3));
          if (id) dbFileSet.add(id);
        } else if (lower.endsWith('.pb')) {
          const id = normalizeSessionUuid(lower.slice(0, -3));
          if (id) pbFileSet.add(id);
        } else if (lower.endsWith('.db-wal')) {
          walFileSet.add(lower);
        } else if (lower.endsWith('.db-shm')) {
          shmFileSet.add(lower);
        }
      }
    } catch {
      // ignore
    }
  }

  const brainSet = new Set();
  const brainCheck = resolveNoFollowPath(clientRoot, ['brain']);
  const verifiedBrainDir =
    brainCheck.ok && brainCheck.exists && brainCheck.stat?.isDirectory() ? brainCheck.path : '';
  if (verifiedBrainDir) {
    try {
      for (const name of readdirSync(verifiedBrainDir)) {
        const id = normalizeSessionUuid(name);
        if (id) brainSet.add(id);
      }
    } catch {
      // ignore
    }
  }

  const annSet = new Set();
  const annCheck = resolveNoFollowPath(clientRoot, ['annotations']);
  const verifiedAnnDir =
    annCheck.ok && annCheck.exists && annCheck.stat?.isDirectory() ? annCheck.path : '';
  if (verifiedAnnDir) {
    try {
      for (const name of readdirSync(verifiedAnnDir)) {
        const lower = name.toLowerCase();
        if (lower.endsWith('.pbtxt')) {
          const id = normalizeSessionUuid(lower.slice(0, -6));
          if (id) annSet.add(id);
        }
      }
    } catch {
      // ignore
    }
  }

  // 合并四路全部候选 ID
  const candidateIds = new Set([
    ...summaryMap.keys(),
    ...metadataCacheMap.keys(),
    ...protoIds,
    ...dbFileSet,
    ...pbFileSet,
    ...brainSet,
    ...annSet,
  ]);

  const rawRecords = new Map();
  const prelimCandidates = [];
  let coldTitleInspectCount = 0;
  let coldMetaInspectCount = 0;
  const MAX_COLD_META_INSPECTS_PER_CLIENT = 2500;

  for (const cid of candidateIds) {
    const summary = summaryMap.get(cid) || null;
    const metaCache = metadataCacheMap.get(cid) || null;
    const hasDb = dbFileSet.has(cid);
    const hasPb = pbFileSet.has(cid);
    const hasBrain = brainSet.has(cid);
    const hasAnn = annSet.has(cid);
    const hasIndex = Boolean(summary || metaCache || protoIds.has(cid));
    const protection = protectedArchives.get(cid) || null;

    // 仅剩跨端迁移归档保护 brain/<cid> 媒体目录、本地已无任何会话文件或索引时，属于已迁出静态附件池而非会话
    if (!hasDb && !hasPb && !hasAnn && !hasIndex && protection) {
      continue;
    }

    const indexOnly = hasIndex && !hasDb && !hasPb && !hasBrain && !hasAnn;

    // 精确统计磁盘体积与文件修改时间（涵盖 .db / .db-wal / .db-shm / .pb / brain/<cid> / annotations）
    let sizeBytes = 0;
    let dbSizeBytes = 0;
    let brainSizeBytes = 0;
    let fileMtimeMs = 0;
    let hasNonEmptyWal = false;
    let primaryFilePath = '';
    let dbStat = null;
    let walStat = null;
    let dbFilesSig = '';

    if (hasDb && verifiedConvDir) {
      const dbCheck = lstatVerifiedChild(verifiedConvDir, `${cid}.db`, { expectFile: true });
      if (dbCheck.ok && dbCheck.exists && dbCheck.stat) {
        dbStat = dbCheck.stat;
        primaryFilePath = dbCheck.path;
        const dbBytes = Number(dbCheck.stat.size || 0);
        sizeBytes += dbBytes;
        dbSizeBytes += dbBytes;
        fileMtimeMs = Math.max(fileMtimeMs, Number(dbCheck.stat.mtimeMs || 0));
        let walSigPart = '0';
        let shmSigPart = '0';
        if (walFileSet.has(`${cid}.db-wal`)) {
          const walCheck = lstatVerifiedChild(verifiedConvDir, `${cid}.db-wal`, { expectFile: true });
          if (walCheck.ok && walCheck.exists && walCheck.stat) {
            walStat = walCheck.stat;
            const ws = Number(walCheck.stat.size || 0);
            sizeBytes += ws;
            dbSizeBytes += ws;
            walSigPart = `${Math.trunc(walCheck.stat.mtimeMs)}:${ws}`;
            if (ws > 0) {
              hasNonEmptyWal = true;
              fileMtimeMs = Math.max(fileMtimeMs, Number(walCheck.stat.mtimeMs || 0));
            }
          }
        }
        if (shmFileSet.has(`${cid}.db-shm`)) {
          const shmCheck = lstatVerifiedChild(verifiedConvDir, `${cid}.db-shm`, { expectFile: true });
          if (shmCheck.ok && shmCheck.exists && shmCheck.stat) {
            const ss = Number(shmCheck.stat.size || 0);
            sizeBytes += ss;
            dbSizeBytes += ss;
            shmSigPart = `${Math.trunc(shmCheck.stat.mtimeMs)}:${ss}`;
          }
        }
        dbFilesSig = `${Math.trunc(dbCheck.stat.mtimeMs)}:${dbBytes}:${walSigPart}:${shmSigPart}`;
      }
    }
    if (hasPb && verifiedConvDir) {
      const pbCheck = lstatVerifiedChild(verifiedConvDir, `${cid}.pb`, { expectFile: true });
      if (pbCheck.ok && pbCheck.exists && pbCheck.stat) {
        if (!primaryFilePath) primaryFilePath = pbCheck.path;
        sizeBytes += Number(pbCheck.stat.size || 0);
        fileMtimeMs = Math.max(fileMtimeMs, Number(pbCheck.stat.mtimeMs || 0));
      }
    }

    let brainPath = '';
    let brainInfo = null;
    if (hasBrain && verifiedBrainDir) {
      const brCheck = lstatVerifiedChild(verifiedBrainDir, cid, { expectDir: true });
      if (brCheck.ok && brCheck.exists && brCheck.stat) {
        brainPath = brCheck.path;
        brainInfo = inspectBrainDirInfo(brCheck.path, brCheck.stat, dbFilesSig);
        brainSizeBytes = Number(brainInfo.sizeBytes || 0);
        sizeBytes += brainSizeBytes;
        if (!primaryFilePath) primaryFilePath = brCheck.path;
        fileMtimeMs = Math.max(fileMtimeMs, Number(brCheck.stat.mtimeMs || 0));
      }
    }

    let annTitle = '';
    if (hasAnn && verifiedAnnDir) {
      const annFile = lstatVerifiedChild(verifiedAnnDir, `${cid}.pbtxt`, { expectFile: true });
      if (annFile.ok && annFile.exists && annFile.stat) {
        sizeBytes += Number(annFile.stat.size || 0);
        if (!primaryFilePath) primaryFilePath = annFile.path;
        annTitle = readAnnotationTitleCached(annFile.path, annFile.stat);
      }
    }

    const summaryLastModMs = summary
      ? parseIsoMs(normalizeSqliteIsoTime(summary.last_modified_time)) || 0
      : 0;
    const cacheUpdatedMs = metaCache?.updatedAtMs || 0;
    const effectiveLastModMs =
      summaryLastModMs > 0
        ? hasNonEmptyWal
          ? Math.max(summaryLastModMs, fileMtimeMs)
          : summaryLastModMs
        : Math.max(cacheUpdatedMs, fileMtimeMs);

    prelimCandidates.push({
      cid,
      summary,
      metaCache,
      hasDb,
      hasPb,
      hasBrain,
      hasAnn,
      hasIndex,
      indexOnly,
      protection,
      sizeBytes,
      dbSizeBytes,
      brainSizeBytes,
      primaryFilePath,
      brainPath,
      brainInfo,
      dbStat,
      walStat,
      annTitle,
      effectiveLastModMs,
    });
  }

  // 按有效修改时间降序分配 .db 冷启动探测配额，确保最新会话始终优先解析标题与工作区
  prelimCandidates.sort((a, b) => (b.effectiveLastModMs || 0) - (a.effectiveLastModMs || 0));

  const sqliteSupported = hasBuiltinNodeSqlite();
  const migrationSessions = [];
  const MIGRATION_MAX_SESSIONS = 5000;

  for (const item of prelimCandidates) {
    const {
      cid,
      summary,
      metaCache,
      hasDb,
      hasPb,
      hasBrain,
      hasAnn,
      hasIndex,
      indexOnly,
      protection,
      sizeBytes,
      dbSizeBytes,
      brainSizeBytes,
      primaryFilePath,
      brainInfo,
      dbStat,
      walStat,
      annTitle,
      effectiveLastModMs,
    } = item;

    const sumTitle = String(summary?.title || '').trim();
    const sumPreview = String(summary?.preview || '').trim();
    const cacheTitle = String(metaCache?.title || '').trim();
    const cachePreview = String(metaCache?.preview || '').trim();
    const missingAllTitles = !annTitle && !sumTitle && !cacheTitle && !sumPreview && !cachePreview;

    let dbLight = null;
    if (hasDb && hasBuiltinNodeSqlite() && (!summary || missingAllTitles)) {
      const allowPromptProbe = missingAllTitles && coldTitleInspectCount < MAX_COLD_DB_INSPECTS_PER_CLIENT;
      const allowMetaProbe = !summary && coldMetaInspectCount < MAX_COLD_META_INSPECTS_PER_CLIENT;
      if (allowPromptProbe || allowMetaProbe) {
        if (allowPromptProbe) coldTitleInspectCount += 1;
        if (!summary) coldMetaInspectCount += 1;
        dbLight = inspectConversationDbLight(join(verifiedConvDir || join(clientRoot, 'conversations'), `${cid}.db`), {
          needPromptTitle: allowPromptProbe,
          dbStat,
          walStat,
        });
      }
    }

    // 过滤无索引、无 brain 且 steps 与 gen_metadata 均为空的空壳 .db
    if (
      hasDb &&
      !hasIndex &&
      !hasBrain &&
      !hasAnn &&
      dbLight &&
      dbLight.stepCount === 0 &&
      dbLight.genCount === 0
    ) {
      continue;
    }

    let transcriptTitle = '';
    if (missingAllTitles && brainInfo?.hasTranscript && brainInfo.transcriptPath) {
      transcriptTitle = extractFirstUserTitleFromTranscriptFile(
        brainInfo.transcriptPath,
        brainInfo.transcriptStat
      );
    }

    const title =
      annTitle ||
      sumTitle ||
      cacheTitle ||
      sumPreview ||
      cachePreview ||
      transcriptTitle ||
      String(dbLight?.firstPromptTitle || '').trim() ||
      cid.slice(0, 8);

    const uris = summary
      ? parseWorkspaceUrisColumn(summary.workspace_uris)
      : metaCache?.workspaceUris || [];
    const workspaceUri = uris[0] || String(dbLight?.workspaceUri || '').trim();
    const { name: workspaceName, displayPath: workspacePath } = parseWorkspaceDisplayLabel(workspaceUri);
    const projectDir = resolveLocalWorkspaceProjectDir(workspaceUri);
    if (projectDir) rememberAuthorizedProjectDir(projectDir);

    const sumRel = summary?._relations || (summary ? decodeSummaryRelationsLight(summary) : null);
    const nestingDepth = Math.max(
      Number(sumRel?.nestingDepth ?? summary?.nesting_depth ?? 0),
      Number(dbLight?.nestingDepth || 0)
    );
    const isSubagent = Boolean(sumRel?.isSubagent) || isDbLightSubagent(dbLight);
    const directParentId =
      sumRel?.parentConversationId ||
      normalizeSessionUuid(parentTableMap.get(cid)) ||
      (isSubagent ? normalizeSessionUuid(sideQuestionParentMap.get(cid)) : '') ||
      normalizeSessionUuid(dbLight?.parentConversationId) ||
      '';
    const fallbackRootId =
      isSubagent && !directParentId
        ? normalizeSessionUuid(sumRel?.rootConversationId || dbLight?.rootConversationId)
        : '';
    const parentConversationId =
      directParentId || (fallbackRootId && fallbackRootId !== cid ? fallbackRootId : '');
    const isFork = isForkSession({ parentConversationId, nestingDepth, isSubagent });

    const rawStatus = String(summary?.status || '').trim();
    const killed = Boolean(Number(summary?.killed || 0));
    const notFullyIdle = Boolean(Number(summary?.not_fully_idle || 0));
    const sessionRunning =
      !killed &&
      (rawStatus === 'CASCADE_RUN_STATUS_RUNNING' ||
        (notFullyIdle && rawStatus !== 'CASCADE_RUN_STATUS_IDLE'));

    const hasTranscript = Boolean(brainInfo?.hasTranscript);

    const ledgerTelemetry = telemetryLookup.get(cid) || null;

    const deleteCap = evaluateSessionDeleteCapability({
      runningClients,
      onlineDeleteClients,
      clientId: def.id,
      sessionRunning,
      indexOnly,
    });

    const dbStepCount = summary
      ? Math.max(0, Number(summary.step_count || 0))
      : Math.max(0, Number(dbLight?.stepCount || 0));
    const projectId = String(summary?.project_id || dbLight?.projectId || '').trim();
    if (
      sqliteSupported &&
      hasDb &&
      !isSubagent &&
      dbStepCount > 0 &&
      migrationSessions.length < MIGRATION_MAX_SESSIONS
    ) {
      migrationSessions.push({
        cascadeId: cid,
        clientId: def.id,
        title,
        stepCount: dbStepCount,
        lastModifiedMs: effectiveLastModMs,
        workspaceUri,
        workspaceName,
        workspacePath,
        projectId,
        sizeBytes,
        dbSizeBytes,
        hasBrain,
        isRunning: sessionRunning,
      });
    }

    rawRecords.set(cid, {
      sessionId: cid,
      cascadeId: cid,
      clientId: def.id,
      title,
      preview: sumPreview || cachePreview || '',
      workspaceUri,
      workspaceName,
      workspacePath,
      projectDir,
      sizeBytes,
      dbSizeBytes,
      brainSizeBytes,
      subagentSizeBytes: 0,
      lastModifiedMs: effectiveLastModMs,
      stepCount: Math.max(
        0,
        Number(summary?.step_count ?? dbLight?.stepCount ?? ledgerTelemetry?.stepCount ?? 0)
      ),
      indexOnly,
      hasDb,
      hasPb,
      hasBrain,
      hasTranscript,
      canReadMessages: Boolean(hasTranscript || hasDb),
      isSubagent,
      isFork,
      parentConversationId,
      nestingDepth,
      subagentCount: 0,
      sessionRunning,
      clientRunning: isClientRunning,
      canDelete: deleteCap.canDelete,
      deleteMode: deleteCap.deleteMode,
      deleteBlockedReason: deleteCap.deleteBlockedReason,
      protectedByMigration: Boolean(protection),
      primaryFilePath,
      telemetry: ledgerTelemetry || {
        recorded: false,
        stepCount: 0,
        totalTokens: 0,
        costUsd: 0,
        archived: false,
        hasUsage: false,
      },
    });
  }

  // 将同源有效父会话下的嵌套子代理（含多级嵌套）隐藏并累加父会话的 subagentCount 与占用存储体积（/fork 保持独立可见）
  const hiddenSubagents = new Set();
  for (const [cid, rec] of rawRecords.entries()) {
    if (!rec.isSubagent || !rec.parentConversationId) continue;
    const directParentExists = rawRecords.has(rec.parentConversationId);
    let cursor = rec.parentConversationId;
    let hops = 0;
    let rootParent = null;
    const seen = new Set([cid]);
    while (cursor && hops < 8 && !seen.has(cursor)) {
      seen.add(cursor);
      const anc = rawRecords.get(cursor);
      if (!anc) break;
      if (!anc.isSubagent) {
        rootParent = anc;
        break;
      }
      cursor = anc.parentConversationId;
      hops += 1;
    }
    if (rootParent) {
      const subBytes = Number(rec.sizeBytes || 0);
      rootParent.subagentCount += 1;
      rootParent.sizeBytes += subBytes;
      rootParent.dbSizeBytes += Number(rec.dbSizeBytes || 0);
      rootParent.brainSizeBytes += Number(rec.brainSizeBytes || 0);
      rootParent.subagentSizeBytes += subBytes;
      hiddenSubagents.add(cid);
    } else if (directParentExists) {
      hiddenSubagents.add(cid);
    }
  }

  for (const migItem of migrationSessions) {
    const rec = rawRecords.get(migItem.cascadeId);
    if (rec) {
      migItem.sizeBytes = Number(rec.sizeBytes || 0);
    }
  }

  let visibleCount = 0;
  let indexOnlyCount = 0;
  let totalSizeBytes = 0;
  const clientSessions = [];
  for (const [cid, rec] of rawRecords.entries()) {
    if (hiddenSubagents.has(cid)) continue;
    visibleCount += 1;
    if (rec.indexOnly) indexOnlyCount += 1;
    totalSizeBytes += Number(rec.sizeBytes || 0);
    clientSessions.push(rec);
  }

  const convExists = Boolean(verifiedConvDir);
  const migHasUsableData = convExists && (hasSummaryDb || migrationSessions.length > 0);
  const migCanBeTarget = Boolean(def.allowTarget && rootExists && convExists && hasSummaryDb);
  const migCanBeSource = Boolean(convExists && migrationSessions.length > 0);

  return {
    clientInfo: {
      id: def.id,
      dirName: def.dirName,
      rootPath: clientRoot,
      exists: true,
      running: isClientRunning,
      onlineDeleteSupported,
      sessionCount: visibleCount,
      indexOnlyCount,
      totalSizeBytes,
    },
    sessions: clientSessions,
    migrationInfo: {
      clientInfo: {
        id: def.id,
        dirName: def.dirName,
        rootPath: clientRoot,
        exists: migHasUsableData,
        hasSummaryDb,
        canBeSource: migCanBeSource,
        canBeTarget: migCanBeTarget,
        sessionCount: migrationSessions.length,
      },
      sessions: migrationSessions,
      desktopProjects: def.id === 'desktop' ? extractDesktopProjectsFromSummaryMap(summaryMap) : null,
    },
  };
}

function finalizeLocalSessionsScan(
  clients,
  allSessions,
  runningClients,
  onlineDeleteClients,
  warnings,
  migrationParts = []
) {
  allSessions.sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0));
  const byClientSizeBytes = {
    desktop: clients.find((c) => c.id === 'desktop')?.totalSizeBytes || 0,
    cli: clients.find((c) => c.id === 'cli')?.totalSizeBytes || 0,
    ide_legacy: clients.find((c) => c.id === 'ide_legacy')?.totalSizeBytes || 0,
  };
  const totalSizeBytes = allSessions.reduce((sum, s) => sum + Number(s.sizeBytes || 0), 0);
  const counts = {
    total: allSessions.length,
    indexOnly: allSessions.filter((s) => s.indexOnly).length,
    totalSizeBytes,
    byClient: {
      desktop: clients.find((c) => c.id === 'desktop')?.sessionCount || 0,
      cli: clients.find((c) => c.id === 'cli')?.sessionCount || 0,
      ide_legacy: clients.find((c) => c.id === 'ide_legacy')?.sessionCount || 0,
    },
    byClientSizeBytes,
  };

  const sqliteSupported = hasBuiltinNodeSqlite();
  const migClients = [];
  const migSessionsByClient = {};
  let desktopProjects = [];
  for (const part of migrationParts) {
    if (!part?.clientInfo) continue;
    migClients.push(part.clientInfo);
    migSessionsByClient[part.clientInfo.id] = Array.isArray(part.sessions) ? part.sessions : [];
    if (part.clientInfo.id === 'desktop' && Array.isArray(part.desktopProjects)) {
      desktopProjects = part.desktopProjects;
    }
  }
  const detectedMigClients = migClients.filter((c) => c.exists);
  const hasAnyMigTarget = detectedMigClients.some((c) => c.canBeTarget);
  const migrationCatalog = {
    available: Boolean(sqliteSupported && detectedMigClients.length >= 2 && hasAnyMigTarget),
    sqliteSupported,
    clients: migClients,
    sessionsByClient: migSessionsByClient,
    desktopProjects,
  };

  return {
    ok: true,
    clients,
    runningClients,
    onlineDeleteClients: onlineDeleteClients || { desktop: false, cli: false, ide_legacy: false },
    sessions: allSessions,
    counts,
    migrationCatalog,
    warnings,
  };
}

/**
 * 扫描本机全部三个 Antigravity 客户端（Desktop / CLI / 旧版 IDE）会话，合并四路候选并融合本插件遥测账本。
 */
export function scanLocalSessions(options = {}) {
  const rawGeminiOverride = String(options.geminiDir || '').trim();
  const geminiDir = resolveGeminiDir(options.geminiDir);
  const backupDir = resolveMigrationBackupRoot(options.backupDir, rawGeminiOverride);
  const runningClients = detectRunningClients(options);
  const onlineDeleteClients = resolveSyncOnlineDeleteClients(runningClients, options);
  const warnings = [];
  if (!runningClients.checked) {
    warnings.push(`process_detection_unavailable: ${runningClients.error || 'unknown'}`);
  }
  const telemetryLookup = buildLedgerTelemetryLookup(
    resolveScopedTrajectoryCacheStore(options, getLocalTrajectoryCacheStore),
    warnings
  );
  const clients = [];
  const allSessions = [];
  const migrationParts = [];
  const ctx = {
    geminiDir,
    rawGeminiOverride,
    backupDir,
    runningClients,
    onlineDeleteClients,
    telemetryLookup,
    options,
    warnings,
  };
  for (const def of SESSION_CLIENT_DEFS) {
    const out = scanSingleClientSessions(def, ctx);
    clients.push(out.clientInfo);
    if (out.migrationInfo) migrationParts.push(out.migrationInfo);
    for (const s of out.sessions) allSessions.push(s);
  }
  return finalizeLocalSessionsScan(
    clients,
    allSessions,
    runningClients,
    onlineDeleteClients,
    warnings,
    migrationParts
  );
}

const yieldMacrotask = () => new Promise((resolve) => setImmediate(resolve));

/**
 * 异步非阻塞版三端扫描（专供 Worker HTTP API 使用）：异步探测运行态进程与在线删除端点，
 * 并在各客户端间让出事件循环，避免同步进程枚举或大规模本地扫描阻塞 `/api/telemetry` 与 RPC 心跳。
 */
export async function scanLocalSessionsAsync(options = {}) {
  const rawGeminiOverride = String(options.geminiDir || '').trim();
  const geminiDir = resolveGeminiDir(options.geminiDir);
  const backupDir = resolveMigrationBackupRoot(options.backupDir, rawGeminiOverride);
  // 与账本加载并行发起异步进程探测，隐藏 Windows WMI/tasklist 子进程等待时间
  const runningClientsPromise = detectRunningClientsAsync(options);
  const warnings = [];
  await yieldMacrotask();
  const telemetryLookup = buildLedgerTelemetryLookup(
    resolveScopedTrajectoryCacheStore(options, getLocalTrajectoryCacheStore),
    warnings
  );
  const runningClients = await runningClientsPromise;
  if (!runningClients.checked) {
    warnings.push(`process_detection_unavailable: ${runningClients.error || 'unknown'}`);
  }
  const onlineDeleteClients = await detectOnlineDeleteClientsAsync(runningClients, options);
  const clients = [];
  const allSessions = [];
  const migrationParts = [];
  const ctx = {
    geminiDir,
    rawGeminiOverride,
    backupDir,
    runningClients,
    onlineDeleteClients,
    telemetryLookup,
    options,
    warnings,
  };
  for (const def of SESSION_CLIENT_DEFS) {
    await yieldMacrotask();
    const out = scanSingleClientSessions(def, ctx);
    clients.push(out.clientInfo);
    if (out.migrationInfo) migrationParts.push(out.migrationInfo);
    for (const s of out.sessions) allSessions.push(s);
  }
  return finalizeLocalSessionsScan(
    clients,
    allSessions,
    runningClients,
    onlineDeleteClients,
    warnings,
    migrationParts
  );
}

/**
 * 在 Sidecar 重启或消息缓存 LRU 淘汰后，按需为单个指定本地会话重新采集授权的项目目录与消息内 `file://` 路径白名单。
 *
 * @param {{ clientId: string, sessionId: string }} params
 * @param {{ geminiDir?: string }} [options={}]
 * @returns {Set<string>}
 */
export function authorizeSessionPathsForReveal({ clientId, sessionId } = {}, options = {}) {
  const def = getSessionClientDef(clientId);
  const cid = normalizeSessionUuid(sessionId);
  if (!def || !cid) return getAuthorizedRevealSnapshot();

  const geminiDir = resolveGeminiDir(options.geminiDir);
  const clientRoot = join(geminiDir, def.dirName);
  if (!existsSync(clientRoot)) return getAuthorizedRevealSnapshot();

  let workspaceUri = '';
  const sumCheck = resolveNoFollowFile(clientRoot, ['conversation_summaries.db']);
  if (sumCheck.ok && sumCheck.exists && hasBuiltinNodeSqlite()) {
    try {
      withReadOnlySqliteDb(sumCheck.path, (db) => {
        const row = db
          .prepare('SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1')
          .get(cid);
        const uris = parseWorkspaceUrisColumn(row?.workspace_uris);
        if (uris.length > 0) workspaceUri = uris[0];
      });
    } catch {
      // ignore
    }
  }
  if (!workspaceUri) {
    const metaCache = readClientMetadataCache(clientRoot).get(cid);
    if (metaCache?.workspaceUris?.length) {
      workspaceUri = metaCache.workspaceUris[0];
    }
  }
  if (!workspaceUri) {
    const dbCheck = resolveNoFollowFile(clientRoot, ['conversations', `${cid}.db`]);
    if (dbCheck.ok && dbCheck.exists && hasBuiltinNodeSqlite()) {
      const dbLight = inspectConversationDbLight(dbCheck.path, { needPromptTitle: false });
      if (dbLight?.workspaceUri) workspaceUri = dbLight.workspaceUri;
    }
  }
  const projectDir = resolveLocalWorkspaceProjectDir(workspaceUri);
  if (projectDir) rememberAuthorizedProjectDir(projectDir);

  return getAuthorizedRevealSnapshot();
}

// ---------------------------------------------------------------------------
// 清理影响面预览、双通道删除编排与账本补扫
// ---------------------------------------------------------------------------
