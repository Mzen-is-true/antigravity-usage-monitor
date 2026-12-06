/**
 * @fileoverview 跨端会话按需迁移器 (`migrate.mjs`)。
 *
 * 支持两种显式模式：
 * 1. `move`（默认「完整迁移」）：为目标端分配独立的新 `cascade_id` / `trajectory_id`（避免撞上桌面端/CLI
 *    跨端摘要镜像同步导致被自动删行或覆盖），先将源 `.db` 一致性快照备份归档，再把目标库中属于源会话的步骤
 *    `sourceTrajectoryStepInfo.cascadeId` 及 `gen_metadata` 归属 ID 结构化改写为新 ID，随后安全移出源端
 *    `.db` 及摘要行——迁入后完整保留全部历史步序（#1/#3/#5…）、上下文和调用明细，且全局仅存一份天然零重复计费；
 * 2. `clone`（可选「克隆副本」）：生成全新 UUID，源端 100% 保持不动；保留历史步骤原有的 `originCascadeId`，
 *    由 `storage/sqlite/native-trajectory.mjs` 自动跳过克隆历史步，仅统计迁入后新产生的步骤（避免跨端双倍计费）。
 *
 * 支持方向：`CLI -> App / IDE`、`App / IDE -> CLI` 以及 `旧版 IDE (.db) -> App / CLI`。
 */

import {
  MIGRATOR_CLI_PROJECT_ID,
  MIGRATOR_OUTSIDE_PROJECT_ID,
  migratorExtractDesktopProjects,
  migratorInspectConversationDbLight,
  migratorParseWorkspaceUrisColumn,
  migratorReadAnnotationTitle,
  migratorReadClientSummaryMap,
  migratorToDesktopEncodedUri,
  migratorToRawFileUri,
} from './catalog.mjs';
import {
  SESSION_UUID_RE,
  getSessionClientDef,
  isDbLightSubagent,
  isSummarySubagent,
  resolveGeminiDir,
  resolveMigrationBackupRoot,
  resolveNoFollowFile,
  resolveNoFollowPath,
  resolveScopedTrajectoryCacheStore,
} from '../storage/layout.mjs';
import { acquireStoreLock } from '../cleanup/transaction.mjs';
import {
  cpSync,
  existsSync,
  mkdirSync,
  rmSync,
} from 'node:fs';
import { detectRunningClients } from '../storage/processes.mjs';
import { expandStoreCascadeTargets } from '../cleanup/family.mjs';
import { getLocalTrajectoryCacheStore } from '../../storage/cache/local-store.mjs';
import { hasBuiltinNodeSqlite, normalizeSqliteIsoTime } from '../../storage/sqlite/client.mjs';
import { join } from 'node:path';
import {
  migratorBackupSummaryDb,
  migratorBuildPatchedRawSummary,
  migratorCleanupMovedSourceIndexes,
  migratorCleanupTargetArtifacts,
  migratorCopyTargetBrainAndAnnotation,
  migratorFormatSqliteUtcTime,
  migratorInsertTargetSummaries,
  migratorIsFileLockError,
  migratorPruneArchivedSourceDbs,
  migratorRemoveMovedSourceArtifacts,
  migratorRewriteTargetDatabase,
  migratorSnapshotSourceDatabases,
} from './artifacts.mjs';
import { parseIsoMs } from '../../metrics/measurement.mjs';
import { randomUUID } from 'node:crypto';
import { recordMigrationProtectionLink } from '../storage/artifacts.mjs';

const MIGRATOR_MAX_BATCH_SIZE = 50;
/**
 * 将用户选定的单条或多条会话按选定模式（默认 `move` 完整迁移，可选 `clone` 新 UUID 克隆）迁移到目标端目录。
 *
 * @param {{
 *   sourceClient: string,
 *   targetClient: string,
 *   mode?: 'move' | 'clone',
 *   cascadeIds: string[],
 *   targetProjectId?: string,
 *   targetWorkspaceUri?: string,
 *   titlePrefix?: string,
 * }} params
 * @param {{
 *   geminiDir?: string,
 *   backupDir?: string,
 *   runningCascadeIds?: Iterable<string>,
 * }} [options={}]
 */
export function migrateSessions(params = {}, options = {}) {
  if (!hasBuiltinNodeSqlite()) {
    return { ok: false, status: 503, error: 'sqlite_unavailable', results: [] };
  }

  const mode = String(params.mode || '').trim().toLowerCase() === 'clone' ? 'clone' : 'move';
  const srcDef = getSessionClientDef(params.sourceClient);
  const dstDef = getSessionClientDef(params.targetClient);
  if (!srcDef || !dstDef || srcDef.id === dstDef.id || !dstDef.allowTarget) {
    return { ok: false, status: 400, error: 'invalid_client_direction', results: [] };
  }

  const rawIds = Array.isArray(params.cascadeIds) ? params.cascadeIds : [];
  const uniqueIds = [];
  const seenIds = new Set();
  for (const item of rawIds) {
    const cid = String(item || '').trim().toLowerCase();
    if (!SESSION_UUID_RE.test(cid) || seenIds.has(cid)) continue;
    seenIds.add(cid);
    uniqueIds.push(cid);
    if (uniqueIds.length >= MIGRATOR_MAX_BATCH_SIZE) break;
  }
  if (uniqueIds.length === 0) {
    return { ok: false, status: 400, error: 'no_sessions_selected', results: [] };
  }

  const geminiDir = resolveGeminiDir(options.geminiDir);
  const srcRoot = join(geminiDir, srcDef.dirName);
  const dstRoot = join(geminiDir, dstDef.dirName);
  const srcConvDir = join(srcRoot, 'conversations');
  const dstConvDir = join(dstRoot, 'conversations');
  const srcSumDbPath = join(srcRoot, 'conversation_summaries.db');
  const dstSumDbPath = join(dstRoot, 'conversation_summaries.db');

  if (!existsSync(srcConvDir) || !existsSync(dstRoot) || !existsSync(dstSumDbPath)) {
    return { ok: false, status: 400, error: 'client_storage_missing', results: [] };
  }

  // 移动模式进程守卫：真实本机目录或显式传入进程探测配置时，禁止从正在运行的源端直接拆走会话
  const shouldCheckProcesses = Boolean(
    options.runningClientsOverride ||
      typeof options.processListProvider === 'function' ||
      options.enforceRunningClients === true ||
      !options.geminiDir
  );
  if (mode === 'move' && shouldCheckProcesses) {
    const runningClients = detectRunningClients(options);
    if (runningClients.checked && runningClients[srcDef.id]) {
      return { ok: false, status: 409, error: 'source_locked', results: [] };
    }
    if (
      !runningClients.checked &&
      (options.runningClientsOverride || options.enforceRunningClients === true)
    ) {
      return { ok: false, status: 409, error: 'process_check_failed', results: [] };
    }
  }

  // 按规范字典序获取客户端目录互斥锁，防止与会话清理器或反向迁移并发交错/死锁
  const lockRoots = mode === 'move' ? [srcRoot, dstRoot].sort() : [dstRoot];
  const releaseLocks = [];
  try {
    for (const rootToLock of lockRoots) {
      releaseLocks.push(acquireStoreLock(rootToLock));
    }
  } catch (lockErr) {
    while (releaseLocks.length > 0) {
      releaseLocks.pop()?.();
    }
    return {
      ok: false,
      status: 409,
      error: lockErr?.code === 'STORE_LOCKED' ? 'store_locked' : lockErr?.message || 'store_locked',
      results: [],
    };
  }

  try {
    mkdirSync(dstConvDir, { recursive: true });

  const runningSet = new Set();
  if (options.runningCascadeIds) {
    for (const id of options.runningCascadeIds) {
      const norm = String(id || '').trim().toLowerCase();
      if (norm) runningSet.add(norm);
    }
  }

  const srcSummaryMap = migratorReadClientSummaryMap(srcRoot, srcDef.appDataDir).map;
  const dstSummaryMap = migratorReadClientSummaryMap(dstRoot, dstDef.appDataDir).map;
  const desktopProjects =
    dstDef.id === 'desktop' ? migratorExtractDesktopProjects(dstSummaryMap) : [];

  const requestedProjectId = String(params.targetProjectId || '').trim();
  const matchedProject =
    dstDef.id === 'desktop' && requestedProjectId
      ? desktopProjects.find((p) => p.projectId === requestedProjectId) || null
      : null;

  const resolvedProjectId =
    dstDef.id === 'cli'
      ? MIGRATOR_CLI_PROJECT_ID
      : matchedProject
        ? matchedProject.projectId
        : requestedProjectId || MIGRATOR_OUTSIDE_PROJECT_ID;

  const explicitTargetWsUri = String(params.targetWorkspaceUri || '').trim();
  const titlePrefix = String(params.titlePrefix || '').trim();

  // 写入目标摘要库前自动留存滚动备份（移动模式同时备份源摘要库）
  const backupRoot = resolveMigrationBackupRoot(options.backupDir, options.geminiDir);
  let backupPath = '';
  const warnings = [];
  try {
    backupPath = migratorBackupSummaryDb(dstSumDbPath, dstDef.id, backupRoot);
    if (mode === 'move' && existsSync(srcSumDbPath)) {
      migratorBackupSummaryDb(srcSumDbPath, srcDef.id, backupRoot);
    }
  } catch (bakErr) {
    backupPath = '';
    warnings.push(`summary_backup_failed: ${bakErr?.message || 'unknown'}`);
  }

  const archiveSrcDir = join(backupRoot, 'archived-sources', srcDef.id);
  if (mode === 'move') {
    mkdirSync(archiveSrcDir, { recursive: true });
  }

  mkdirSync(join(dstRoot, 'annotations'), { recursive: true });
  mkdirSync(join(dstRoot, 'brain'), { recursive: true });

  const results = [];
  const pendingSummaryInserts = [];
  const baseNowMs = Date.now();
  const batchStamp = new Date(baseNowMs).toISOString().replace(/[:.]/g, '-');

  for (let i = 0; i < uniqueIds.length; i += 1) {
    const srcCid = uniqueIds[i];
    const srcDbCheck = resolveNoFollowFile(srcRoot, ['conversations', `${srcCid}.db`]);
    if (!srcDbCheck.ok) {
      results.push({ ok: false, sourceCascadeId: srcCid, error: srcDbCheck.error || 'unsafe_source_path' });
      continue;
    }
    if (!srcDbCheck.exists) {
      results.push({ ok: false, sourceCascadeId: srcCid, error: 'source_not_found' });
      continue;
    }
    const srcAnnCheck = resolveNoFollowFile(srcRoot, ['annotations', `${srcCid}.pbtxt`]);
    if (!srcAnnCheck.ok) {
      results.push({ ok: false, sourceCascadeId: srcCid, error: srcAnnCheck.error || 'unsafe_source_path' });
      continue;
    }
    const srcBrainCheck = resolveNoFollowPath(srcRoot, ['brain', srcCid]);
    if (!srcBrainCheck.ok) {
      results.push({ ok: false, sourceCascadeId: srcCid, error: srcBrainCheck.error || 'unsafe_source_path' });
      continue;
    }
    const srcDbPath = srcDbCheck.path;

    const srcSummary = srcSummaryMap.get(srcCid) || null;
    const rawStatus = String(srcSummary?.status || '').trim();
    const killed = Boolean(Number(srcSummary?.killed || 0));
    const notFullyIdle = Boolean(Number(srcSummary?.not_fully_idle || 0));
    const isRunning =
      runningSet.has(srcCid) ||
      (!killed &&
        (rawStatus === 'CASCADE_RUN_STATUS_RUNNING' ||
          (notFullyIdle && rawStatus !== 'CASCADE_RUN_STATUS_IDLE')));
    if (isRunning) {
      results.push({ ok: false, sourceCascadeId: srcCid, error: 'session_running' });
      continue;
    }

    const annTitle = migratorReadAnnotationTitle(srcRoot, srcCid);
    const dbLight = migratorInspectConversationDbLight(srcDbPath, {
      needPromptTitle: !annTitle && !srcSummary?.title && !srcSummary?.preview,
    });
    if (isSummarySubagent(srcSummary) || isDbLightSubagent(dbLight)) {
      results.push({ ok: false, sourceCascadeId: srcCid, error: 'non_root_session' });
      continue;
    }
    const stepCount = Math.max(
      0,
      Number(srcSummary?.step_count ?? dbLight?.stepCount ?? 0)
    );
    if (stepCount === 0) {
      results.push({ ok: false, sourceCascadeId: srcCid, error: 'empty_session' });
      continue;
    }

    const baseTitle =
      annTitle ||
      String(srcSummary?.title || '').trim() ||
      String(srcSummary?.preview || '').trim() ||
      String(dbLight?.firstPromptTitle || '').trim() ||
      srcCid.slice(0, 8);
    const finalTitle = titlePrefix ? `${titlePrefix} ${baseTitle}`.trim() : baseTitle;

    const srcUris = srcSummary ? migratorParseWorkspaceUrisColumn(srcSummary.workspace_uris) : [];
    const srcPrimaryUri = srcUris[0] || String(dbLight?.workspaceUri || '').trim();

    let effectiveWsInput = '';
    if (dstDef.id === 'desktop') {
      if (resolvedProjectId === MIGRATOR_OUTSIDE_PROJECT_ID) {
        effectiveWsInput = explicitTargetWsUri || '';
      } else {
        effectiveWsInput = explicitTargetWsUri || matchedProject?.workspaceUri || srcPrimaryUri;
      }
    } else {
      effectiveWsInput = explicitTargetWsUri || srcPrimaryUri;
    }

    const rawUri = migratorToRawFileUri(effectiveWsInput);
    const encodedUri = migratorToDesktopEncodedUri(effectiveWsInput);

    // 两种模式统一分配全新 UUID：Antigravity 桌面端和 CLI 会互相镜像对方的 conversation_summaries.db，
    // 复用原 UUID 会在移除源摘要行时触发目标端 language_server 将同 ID 行反手删掉或覆盖回 CLI 镜像。
    const newCid = randomUUID();
    const newTid = randomUUID();
    const dstDbPath = join(dstConvDir, `${newCid}.db`);
    const itemNowMs = baseNowMs + i;
    const itemNowSql = migratorFormatSqliteUtcTime(itemNowMs);
    const dstBrainDir = join(dstRoot, 'brain', newCid);
    const dstBrainExistedBefore = existsSync(dstBrainDir);
    const dstAnnPath = join(dstRoot, 'annotations', `${newCid}.pbtxt`);
    const srcAnnPath = join(srcRoot, 'annotations', `${srcCid}.pbtxt`);
    const archivedSrcDbPath =
      mode === 'move' ? join(archiveSrcDir, `${srcCid}_${batchStamp}.db`) : '';
    const cascadeSubagentIds =
      mode === 'move'
        ? expandStoreCascadeTargets(srcRoot, new Set([srcCid])).cascadeSubagentIds
        : [];

    try {
      // 1. SQLite VACUUM INTO 一致性脱机快照（移动模式先留一份完整归档备份，再写入目标端）
      migratorSnapshotSourceDatabases({ srcDbPath, mode, archivedSrcDbPath, dstDbPath });

      // 2. 在目标库中改写 trajectory_meta 和 trajectory_metadata_blob；
      //    移动模式同步把属于源会话的历史步 metadata 及 gen_metadata 归属 ID 重写为 newCid，
      //    使迁入后的全部历史步序（#1/#3/#5…）在目标端完整连贯呈现且不撞跨端摘要镜像。
      const sourceMetaBlob = migratorRewriteTargetDatabase({
        dstDbPath,
        newTid,
        newCid,
        dstDef,
        rawUri,
        encodedUri,
        resolvedProjectId,
        mode,
        srcCid,
      });

      // 3. 拷贝 brain/<srcCid> -> brain/<newCid>（严格跳过任何嵌套符号链接）
      //    - move：完整拷贝至目标端，源端随后剥离整个 .system_generated 与 scratch，仅留媒体附件；
      //    - clone：仅拷贝媒体与人工制品，排除源会话 .system_generated / scratch，杜绝无归属 transcript 触发克隆双计费。
      migratorCopyTargetBrainAndAnnotation({
        srcBrainCheck,
        dstBrainDir,
        mode,
        dstDef,
        finalTitle,
        itemNowMs,
        dstAnnPath,
      });

      // 5. 移动模式下，在写入摘要库之前先移除源 `.db`（若被原端锁定则立即干净回滚，不留双份脑裂）
      if (mode === 'move') {
        try {
          migratorRemoveMovedSourceArtifacts({ srcDbPath, srcRoot, srcCid, srcAnnCheck });
        } catch (unlinkErr) {
          migratorCleanupTargetArtifacts({
            dstDbPath,
            dstAnnPath,
            dstBrainDir,
            removeBrain: !dstBrainExistedBefore,
          });
          if (archivedSrcDbPath && existsSync(archivedSrcDbPath)) {
            try {
              rmSync(archivedSrcDbPath, { force: true });
            } catch {
              // ignore
            }
          }
          results.push({
            ok: false,
            sourceCascadeId: srcCid,
            error: migratorIsFileLockError(unlinkErr)
              ? 'source_locked'
              : unlinkErr?.message || 'source_remove_failed',
          });
          continue;
        }
      }

      // 6. 准备摘要库写入记录
      const lastUserInputSql =
        String(srcSummary?.last_user_input_time || '').trim() || itemNowSql;
      const lastUserInputMs = parseIsoMs(normalizeSqliteIsoTime(lastUserInputSql)) || itemNowMs;
      const lastUserInputStepIndex =
        srcSummary?.last_user_input_step_index != null
          ? Number(srcSummary.last_user_input_step_index)
          : Number(dbLight?.lastUserInputStepIndex ?? -1);

      const patchedRawSummary = migratorBuildPatchedRawSummary({
        sourceRawSummary: srcSummary?.raw_summary || null,
        sourceMetaBlob,
        newCid,
        newTid,
        title: finalTitle,
        stepCount,
        nowMs: itemNowMs,
        createdMs: dbLight?.createdMs || lastUserInputMs,
        lastUserInputMs,
        lastUserInputStepIndex,
        trajectoryType: dbLight?.trajectoryType || 4,
        targetClientId: dstDef.id,
        targetProjectId: resolvedProjectId,
        rawUri,
        encodedUri,
      });

      const workspaceUrisCol =
        dstDef.id === 'cli'
          ? rawUri
            ? JSON.stringify([rawUri])
            : '[]'
          : encodedUri
            ? JSON.stringify([encodedUri])
            : '';

      pendingSummaryInserts.push({
        srcCid,
        newCid,
        newTid,
        title: finalTitle,
        stepCount,
        nowSql: itemNowSql,
        workspaceUrisCol,
        projectId: resolvedProjectId,
        lastUserInputSql,
        lastUserInputStepIndex,
        appDataDir: dstDef.appDataDir,
        patchedRawSummary,
        srcDbPath,
        archivedSrcDbPath,
        cascadeSubagentIds,
        dstDbPath,
        dstBrainDir,
        dstBrainExistedBefore,
        dstAnnPath,
      });
    } catch (err) {
      migratorCleanupTargetArtifacts({
        dstDbPath,
        dstAnnPath,
        dstBrainDir,
        removeBrain: !dstBrainExistedBefore,
      });
      results.push({
        ok: false,
        sourceCascadeId: srcCid,
        error: err?.message || 'migrate_failed',
      });
    }
  }

  // 7. 在单事务中把成功迁移的会话摘要写入目标 conversation_summaries.db（移动模式同步从源摘要库移除）
  if (pendingSummaryInserts.length > 0) {
    try {
      migratorInsertTargetSummaries({ dstSumDbPath, pendingSummaryInserts });

      if (mode === 'move') {
        const allCascadeSubs = [];
        for (const item of pendingSummaryInserts) {
          if (Array.isArray(item.cascadeSubagentIds)) {
            allCascadeSubs.push(...item.cascadeSubagentIds);
          }
        }
        migratorCleanupMovedSourceIndexes(
          srcRoot,
          srcDef,
          pendingSummaryInserts.map((item) => item.srcCid),
          allCascadeSubs,
          warnings
        );
        for (const item of pendingSummaryInserts) {
          recordMigrationProtectionLink({
            backupDir: backupRoot,
            geminiDir,
            sourceClientId: srcDef.id,
            sourceSessionId: item.srcCid,
            targetClientId: dstDef.id,
            targetSessionId: item.newCid,
          });
        }
        migratorPruneArchivedSourceDbs(archiveSrcDir);

        const ledgerStore = resolveScopedTrajectoryCacheStore(options, getLocalTrajectoryCacheStore);
        if (ledgerStore && typeof ledgerStore.rekeyConversations === 'function') {
          try {
            ledgerStore.rekeyConversations(
              pendingSummaryInserts.map((item) => ({
                fromCascadeId: item.srcCid,
                toCascadeId: item.newCid,
                patchMeta: { title: item.title, archived: false },
              }))
            );
          } catch (rekeyErr) {
            warnings.push(`ledger_rekey_failed: ${rekeyErr?.message || 'unknown'}`);
          }
        }
      }

      for (const item of pendingSummaryInserts) {
        results.push({
          ok: true,
          mode,
          sourceCascadeId: item.srcCid,
          newCascadeId: item.newCid,
          title: item.title,
          stepCount: item.stepCount,
          projectId: item.projectId,
          ...(item.archivedSrcDbPath ? { archivedSourcePath: item.archivedSrcDbPath } : {}),
          ...(dstDef.id === 'cli' ? { resumeCommand: `agy --conversation ${item.newCid}` } : {}),
        });
      }
    } catch (sumErr) {
      // 摘要库写入失败时完整回滚本批次已创建的副本文件，并在移动模式下恢复源 `.db`
      for (const item of pendingSummaryInserts) {
        migratorCleanupTargetArtifacts({
          dstDbPath: item.dstDbPath,
          dstAnnPath: item.dstAnnPath,
          dstBrainDir: item.dstBrainDir,
          removeBrain: !item.dstBrainExistedBefore,
        });
        if (mode === 'move' && item.archivedSrcDbPath && existsSync(item.archivedSrcDbPath)) {
          try {
            cpSync(item.archivedSrcDbPath, item.srcDbPath, { force: true });
          } catch {
            // 忽略恢复异常（归档备份仍保留在 backupDir）
          }
        }
        results.push({
          ok: false,
          sourceCascadeId: item.srcCid,
          error: sumErr?.message || 'summary_write_failed',
        });
      }
    }
  }

  const migratedCount = results.filter((r) => r.ok).length;
  const failedCount = results.length - migratedCount;
  const firstError = migratedCount === 0 ? results.find((r) => !r.ok)?.error || 'migrate_failed' : '';
    return {
      ok: migratedCount > 0,
      status: migratedCount > 0 ? 200 : 400,
      ...(firstError ? { error: firstError } : {}),
      mode,
      sourceClient: srcDef.id,
      targetClient: dstDef.id,
      targetProjectId: resolvedProjectId,
      migratedCount,
      failedCount,
      backupPath,
      ...(warnings.length > 0 ? { warnings } : {}),
      needsWindowReload: dstDef.id === 'desktop' && migratedCount > 0,
      results,
    };
  } finally {
    while (releaseLocks.length > 0) {
      releaseLocks.pop()?.();
    }
  }
}
