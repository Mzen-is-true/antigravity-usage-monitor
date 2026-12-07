/** @fileoverview 双通道会话删除、跨端残留清理和账本隐私脱敏编排。 */

import { DEFAULT_REDACTED_SESSION_TITLE } from '../storage/ledger/codec.mjs';
import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import {
  SESSION_CLIENT_DEFS,
  getSessionClientDef,
  normalizeSessionUuid,
  resolveElectronAppDataDir,
  resolveGeminiDir,
  resolveMigrationBackupRoot,
  resolveScopedTrajectoryCacheStore,
} from '../sessions/storage/layout.mjs';
import { cleanClientSessionsBatch } from '../sessions/cleanup/transaction.mjs';
import {
  cleanupLinkedMigrationSourcesForDeletedTargets,
  collectAllStoresLiveIds,
  collectStoreArtifactIds,
  collectStoreIndexIds,
  findProtectedMigrationArchives,
  hasAnyClientStoreDir,
  sweepOrphanedMigrationArchiveDbs,
} from '../sessions/storage/artifacts.mjs';
import { clearElectronBrowserCachesIfIdle } from '../sessions/cleanup/artifacts.mjs';
import { clearSessionManagerScanCaches } from '../sessions/readers.mjs';
import { clearUsageAggregatorMemo } from '../usage/snapshots.mjs';
import {
  deleteConversationOnline,
  detectOnlineDeleteClientsAsync,
  getConversationLiveState,
  invalidateOnlineDeleteEndpointCache,
  resolveClientOnlineDeleteEndpoint,
} from '../sessions/online-delete.mjs';
import { detectRunningClients, detectRunningClientsAsync } from '../sessions/storage/processes.mjs';
import { existsSync } from 'node:fs';
import { expandStoreCascadeTargets } from '../sessions/cleanup/family.mjs';
import { getLocalTrajectoryCacheStore } from '../storage/cache/local-store.mjs';
import {
  inspectTargetSessionsForOnlineGuards,
  parseNormalizedTargetsByClient,
  previewSessionCleanup,
} from '../sessions/preview.mjs';
import { join } from 'node:path';

function finalizeDeletedSessionsPostCleanup({
  params,
  options,
  byClient,
  runningClients,
  geminiDir,
  rawGeminiOverride,
  backupDir,
  electronAppDataDir,
  deleted,
  failed,
  allDeletedIds,
  deletedByClientMap,
  onlineDeletedByClientMap = null,
  warnings,
  cascadeSubagentCount,
  protectedBrainKept,
  onlineDeletedCount = 0,
  offlineDeletedCount = 0,
}) {
  const redactLedger = params.redactLedger !== false;
  const clearBrowserCache = Boolean(params.clearBrowserCache);
  const includeOrphanIndexes = Boolean(params.includeOrphanIndexes);

  // 若勾选清理浏览器缓存但本批删的不是 desktop（例如只删了 CLI/旧 IDE），且 desktop 未运行，补充执行缓存清理
  if (clearBrowserCache && !byClient.has('desktop') && deleted.length > 0 && !runningClients.desktop) {
    const cacheRes = clearElectronBrowserCachesIfIdle({
      electronAppDataDir,
      geminiDir: rawGeminiOverride,
      runningClients,
    });
    warnings.push(...cacheRes.warnings);
  }

  // 跨端联动清理其他未运行客户端中的同 ID 仅索引，以及可选的历史孤立索引
  let extraOrphans = Array.isArray(params.orphanIndexTargets) ? params.orphanIndexTargets : [];
  if (includeOrphanIndexes && extraOrphans.length === 0 && runningClients.checked) {
    const prev = previewSessionCleanup(
      { targets: deleted },
      { geminiDir: rawGeminiOverride || geminiDir, backupDir, runningClientsOverride: runningClients }
    );
    extraOrphans = prev.orphanIndexMatches || [];
  }

  let crossOrphanCleanedCount = 0;
  if (allDeletedIds.size > 0 || extraOrphans.length > 0) {
    const crossRes = cleanupCrossClientIndexOnlyResiduals({
      deletedIds: allDeletedIds,
      extraOrphanTargets: extraOrphans,
      runningClients,
      geminiDir: rawGeminiOverride || geminiDir,
      backupDir,
      electronAppDataDir,
    });
    crossOrphanCleanedCount = crossRes.cleanedCount;
    warnings.push(...crossRes.warnings);
  }

  // 若删除的是由跨端 move 迁入的目标会话，同步清除其关联的源端明文归档备份及孤立源端 brain 媒体目录（仅未运行源端）
  if (deletedByClientMap.size > 0) {
    cleanupLinkedMigrationSourcesForDeletedTargets({
      backupDir,
      geminiDir: rawGeminiOverride || geminiDir,
      deletedByClient: deletedByClientMap,
      runningClients,
    });
  }

  // 在线账本隐私脱敏（作用于插件自有 SQLite 账本，Desktop 运行中亦可安全实时执行）
  let ledgerRedaction = {
    enabled: redactLedger,
    redactedConversations: 0,
    redactedSteps: 0,
    redactedBakConversations: 0,
  };
  if (redactLedger && allDeletedIds.size > 0) {
    const redRes = redactDeletedLedgerSessions({
      targetIds: allDeletedIds,
      sweepAllDeleted: false,
      geminiDir: rawGeminiOverride,
      backupDir,
      onlineDeletedByClient: onlineDeletedByClientMap,
      cacheStore: options.cacheStore,
      placeholderTitle: options.placeholderTitle,
    });
    ledgerRedaction = {
      enabled: true,
      redactedConversations: redRes.redactedConversations || 0,
      redactedSteps: redRes.redactedSteps || 0,
      redactedBakConversations: redRes.redactedBakConversations || 0,
    };
  }

  if (deleted.length > 0 || crossOrphanCleanedCount > 0) {
    clearSessionManagerScanCaches();
  }

  const deletedCount = deleted.length;
  const failedCount = failed.length;
  const firstError = deletedCount === 0 ? failed[0]?.error || 'delete_failed' : '';
  const conflictErrors = new Set([
    'client_running',
    'session_running',
    'protected_migration_online',
  ]);

  return {
    ok: deletedCount > 0,
    status: deletedCount > 0 ? 200 : conflictErrors.has(firstError) ? 409 : 400,
    ...(firstError ? { error: firstError } : {}),
    deletedCount,
    onlineDeletedCount,
    offlineDeletedCount,
    failedCount,
    cascadeSubagentCount,
    crossOrphanCleanedCount,
    protectedBrainKept,
    ledgerRedaction,
    deleted,
    failed,
    warnings,
  };
}

/**
 * 执行本地会话删除（同步离线版：按端运行态守卫 + 两阶段事务清理 + 跨源仅索引联动 + 账本脱敏）。
 *
 * @param {object} params
 * @param {object} [options={}]
 */
export function deleteLocalSessions(params = {}, options = {}) {
  const rawGeminiOverride = String(options.geminiDir || '').trim();
  const geminiDir = resolveGeminiDir(options.geminiDir);
  const backupDir = resolveMigrationBackupRoot(options.backupDir, rawGeminiOverride);
  const electronAppDataDir = resolveElectronAppDataDir({
    explicitAppDataDir: options.electronAppDataDir || '',
    explicitGeminiDir: rawGeminiOverride,
  });
  const runningClients = detectRunningClients({ ...options, forceRefresh: true });

  const clearBrowserCache = Boolean(params.clearBrowserCache);
  const preserveProtectedBrain = params.preserveProtectedBrain !== false;
  const { byClient, dedupSeen } = parseNormalizedTargetsByClient(params.targets);

  if (dedupSeen.size === 0) {
    return {
      ok: false,
      status: 400,
      error: 'no_sessions_selected',
      deletedCount: 0,
      onlineDeletedCount: 0,
      offlineDeletedCount: 0,
      failedCount: 0,
      deleted: [],
      failed: [],
      warnings: [],
    };
  }

  const deleted = [];
  const failed = [];
  const allDeletedIds = new Set();
  const deletedByClientMap = new Map();
  const warnings = [];
  let cascadeSubagentCount = 0;
  let offlineDeletedCount = 0;
  const protectedBrainKept = [];

  for (const [clientId, idList] of byClient.entries()) {
    const def = getSessionClientDef(clientId);
    const clientRoot = join(geminiDir, def.dirName);

    if (!runningClients.checked) {
      for (const cid of idList) {
        failed.push({ clientId, sessionId: cid, error: 'process_check_failed' });
      }
      continue;
    }
    if (runningClients[clientId]) {
      for (const cid of idList) {
        failed.push({ clientId, sessionId: cid, error: 'client_running' });
      }
      continue;
    }

    const protectedMap = findProtectedMigrationArchives({
      backupDir,
      geminiDir: rawGeminiOverride,
      clientId,
      clientRoot,
    });
    const protectedIds = new Set(protectedMap.keys());

    const batchRes = cleanClientSessionsBatch({
      clientDef: def,
      clientRoot,
      requestedIds: idList,
      protectedIds,
      preserveProtectedBrain,
      geminiDir: rawGeminiOverride || geminiDir,
      backupDir,
      electronAppDataDir,
      clearBrowserCache: clearBrowserCache && def.id === 'desktop',
      runningClients,
    });

    if (batchRes.succeeded.length > 0) {
      if (!deletedByClientMap.has(clientId)) deletedByClientMap.set(clientId, new Set());
      const clientSet = deletedByClientMap.get(clientId);
      for (const sid of batchRes.succeeded) {
        deleted.push({ clientId, sessionId: sid, mode: 'offline' });
        offlineDeletedCount += 1;
        allDeletedIds.add(sid);
        clientSet.add(sid);
      }
      for (const subId of batchRes.cascadeSubagentIds) {
        allDeletedIds.add(subId);
        clientSet.add(subId);
      }
    } else {
      for (const subId of batchRes.cascadeSubagentIds) {
        allDeletedIds.add(subId);
      }
    }
    cascadeSubagentCount += batchRes.cascadeSubagentIds.length;
    failed.push(...batchRes.failed);
    protectedBrainKept.push(...batchRes.protectedBrainKept);
    warnings.push(...batchRes.warnings);
  }

  return finalizeDeletedSessionsPostCleanup({
    params,
    options,
    byClient,
    runningClients,
    geminiDir,
    rawGeminiOverride,
    backupDir,
    electronAppDataDir,
    deleted,
    failed,
    allDeletedIds,
    deletedByClientMap,
    warnings,
    cascadeSubagentCount,
    protectedBrainKept,
    onlineDeletedCount: 0,
    offlineDeletedCount,
  });
}

/**
 * 异步双通道本地会话删除（供 HTTP API 使用）：
 * - 客户端未运行时走两阶段离线深度清理（`sessions/cleanup/transaction.mjs`）；
 * - 客户端运行中且存在已验证的本端 `product.v1.ConversationService` 时，经实时状态核验后通过官方
 *   `DeleteConversation` RPC 安全在线删除，并在完成后立即对本插件账本执行在线隐私脱敏。
 *
 * @param {object} params
 * @param {object} [options={}]
 */
export async function deleteLocalSessionsAsync(params = {}, options = {}) {
  const rawGeminiOverride = String(options.geminiDir || '').trim();
  const geminiDir = resolveGeminiDir(options.geminiDir);
  const backupDir = resolveMigrationBackupRoot(options.backupDir, rawGeminiOverride);
  const electronAppDataDir = resolveElectronAppDataDir({
    explicitAppDataDir: options.electronAppDataDir || '',
    explicitGeminiDir: rawGeminiOverride,
  });

  const clearBrowserCache = Boolean(params.clearBrowserCache);
  const preserveProtectedBrain = params.preserveProtectedBrain !== false;
  const { byClient, dedupSeen } = parseNormalizedTargetsByClient(params.targets);

  if (dedupSeen.size === 0) {
    return {
      ok: false,
      status: 400,
      error: 'no_sessions_selected',
      deletedCount: 0,
      onlineDeletedCount: 0,
      offlineDeletedCount: 0,
      failedCount: 0,
      deleted: [],
      failed: [],
      warnings: [],
    };
  }

  const runningClients = await detectRunningClientsAsync({ ...options, forceRefresh: true });
  const onlineDeleteClients = await detectOnlineDeleteClientsAsync(runningClients, {
    ...options,
    forceRefresh: true,
  });

  const deleted = [];
  const failed = [];
  const allDeletedIds = new Set();
  const deletedByClientMap = new Map();
  const onlineDeletedByClientMap = new Map();
  const warnings = [];
  let cascadeSubagentCount = 0;
  let onlineDeletedCount = 0;
  let offlineDeletedCount = 0;
  const protectedBrainKept = [];

  for (const [clientId, idList] of byClient.entries()) {
    const def = getSessionClientDef(clientId);
    const clientRoot = join(geminiDir, def.dirName);

    if (!runningClients.checked) {
      for (const cid of idList) {
        failed.push({ clientId, sessionId: cid, error: 'process_check_failed' });
      }
      continue;
    }

    const protectedMap = findProtectedMigrationArchives({
      backupDir,
      geminiDir: rawGeminiOverride,
      clientId,
      clientRoot,
    });

    // 通道 A：客户端未运行 -> 两阶段离线深度清理
    if (!runningClients[clientId]) {
      const batchRes = cleanClientSessionsBatch({
        clientDef: def,
        clientRoot,
        requestedIds: idList,
        protectedIds: new Set(protectedMap.keys()),
        preserveProtectedBrain,
        geminiDir: rawGeminiOverride || geminiDir,
        backupDir,
        electronAppDataDir,
        clearBrowserCache: clearBrowserCache && def.id === 'desktop',
        runningClients,
      });

      if (batchRes.succeeded.length > 0) {
        if (!deletedByClientMap.has(clientId)) deletedByClientMap.set(clientId, new Set());
        const clientSet = deletedByClientMap.get(clientId);
        for (const sid of batchRes.succeeded) {
          deleted.push({ clientId, sessionId: sid, mode: 'offline' });
          offlineDeletedCount += 1;
          allDeletedIds.add(sid);
          clientSet.add(sid);
        }
        for (const subId of batchRes.cascadeSubagentIds) {
          allDeletedIds.add(subId);
          clientSet.add(subId);
        }
      } else {
        for (const subId of batchRes.cascadeSubagentIds) {
          allDeletedIds.add(subId);
        }
      }
      cascadeSubagentCount += batchRes.cascadeSubagentIds.length;
      failed.push(...batchRes.failed);
      protectedBrainKept.push(...batchRes.protectedBrainKept);
      warnings.push(...batchRes.warnings);
      continue;
    }

    // 通道 B：客户端运行中 -> 仅允许通过已验证的本端官方 ConversationService RPC 删除
    if (!onlineDeleteClients[clientId]) {
      for (const cid of idList) {
        failed.push({ clientId, sessionId: cid, error: 'client_running' });
      }
      continue;
    }

    const endpoint = await resolveClientOnlineDeleteEndpoint(clientId, options);
    if (!endpoint) {
      for (const cid of idList) {
        failed.push({ clientId, sessionId: cid, error: 'client_running' });
      }
      continue;
    }

    const localGuards = inspectTargetSessionsForOnlineGuards(def, clientRoot, idList);
    if (!deletedByClientMap.has(clientId)) deletedByClientMap.set(clientId, new Set());
    if (!onlineDeletedByClientMap.has(clientId)) onlineDeletedByClientMap.set(clientId, new Set());
    const clientSet = deletedByClientMap.get(clientId);
    const onlineClientSet = onlineDeletedByClientMap.get(clientId);

    for (const cid of idList) {
      const guard = localGuards.get(cid);
      if (guard?.sessionRunning) {
        failed.push({ clientId, sessionId: cid, error: 'session_running' });
        continue;
      }
      if (guard?.indexOnly) {
        failed.push({ clientId, sessionId: cid, error: 'index_only_online' });
        continue;
      }
      // 在线官方接口会直接移除 brain/<cid>，若受迁移归档保护且未显式勾选彻底清理，拒绝静默销毁
      if (protectedMap.has(cid) && preserveProtectedBrain) {
        protectedBrainKept.push(cid);
        failed.push({ clientId, sessionId: cid, error: 'protected_migration_online' });
        continue;
      }

      // 实时核验运行态与存在性（防止列表加载后刚刚开始生成或仅存未加载的本地幽灵文件）
      const liveState = await getConversationLiveState(endpoint, cid, options);
      if (liveState.ok && !liveState.found) {
        failed.push({ clientId, sessionId: cid, error: 'not_found_in_running_client' });
        continue;
      }
      if (liveState.ok && liveState.running) {
        failed.push({ clientId, sessionId: cid, error: 'session_running' });
        continue;
      }
      if (!liveState.ok && !liveState.unimplemented) {
        if (liveState.authError || liveState.code === 'unavailable') {
          invalidateOnlineDeleteEndpointCache(clientId, rawGeminiOverride);
        }
        failed.push({
          clientId,
          sessionId: cid,
          error: liveState.authError
            ? 'online_auth_failed'
            : liveState.code === 'unavailable'
              ? 'online_endpoint_unavailable'
              : `online_check_failed:${liveState.error}`,
        });
        continue;
      }

      // 删除父会话前先采集嵌套子代理（/fork 保持独立不受级联）
      const { cascadeSubagentIds } = existsSync(clientRoot)
        ? expandStoreCascadeTargets(clientRoot, new Set([cid]))
        : { cascadeSubagentIds: [] };

      const delRes = await deleteConversationOnline(endpoint, cid, options);
      if (!delRes.ok) {
        if (delRes.authError || delRes.code === 'unavailable') {
          invalidateOnlineDeleteEndpointCache(clientId, rawGeminiOverride);
        }
        const errCode = delRes.notFound
          ? 'not_found_in_running_client'
          : delRes.unimplemented
            ? 'online_delete_unsupported'
            : delRes.authError
              ? 'online_auth_failed'
              : delRes.code === 'unavailable'
                ? 'online_endpoint_unavailable'
                : delRes.error || 'online_delete_failed';
        failed.push({ clientId, sessionId: cid, error: errCode });
        continue;
      }

      deleted.push({ clientId, sessionId: cid, mode: 'online' });
      onlineDeletedCount += 1;
      allDeletedIds.add(cid);
      clientSet.add(cid);
      onlineClientSet.add(cid);

      // 若宿主未自动级联移除嵌套子代理，顺带通过官方接口安全清理空闲子代理
      for (const subId of cascadeSubagentIds) {
        if (subId === cid || allDeletedIds.has(subId)) continue;
        const subLive = await getConversationLiveState(endpoint, subId, options);
        if (subLive.ok && !subLive.found) {
          cascadeSubagentCount += 1;
          allDeletedIds.add(subId);
          clientSet.add(subId);
          onlineClientSet.add(subId);
        } else if (subLive.ok && subLive.found && !subLive.running) {
          const subDel = await deleteConversationOnline(endpoint, subId, options);
          if (subDel.ok) {
            cascadeSubagentCount += 1;
            allDeletedIds.add(subId);
            clientSet.add(subId);
            onlineClientSet.add(subId);
          } else {
            warnings.push(`online_subagent_delete_skipped(${subId.slice(0, 8)}): ${subDel.error}`);
          }
        } else if (subLive.ok && subLive.running) {
          warnings.push(`online_subagent_running_kept(${subId.slice(0, 8)})`);
        }
      }
    }

    if (clientSet.size === 0) {
      deletedByClientMap.delete(clientId);
    }
    if (onlineClientSet.size === 0) {
      onlineDeletedByClientMap.delete(clientId);
    }
  }

  return finalizeDeletedSessionsPostCleanup({
    params,
    options,
    byClient,
    runningClients,
    geminiDir,
    rawGeminiOverride,
    backupDir,
    electronAppDataDir,
    deleted,
    failed,
    allDeletedIds,
    deletedByClientMap,
    onlineDeletedByClientMap,
    warnings,
    cascadeSubagentCount,
    protectedBrainKept,
    onlineDeletedCount,
    offlineDeletedCount,
  });
}

/**
 * 补扫本插件账本中所有已在本机三端删除的历史会话并执行在线隐私脱敏。
 *
 * @param {object} [options={}]
 */
export function sweepLedgerPrivacy(options = {}) {
  const res = redactDeletedLedgerSessions({
    sweepAllDeleted: true,
    geminiDir: options.geminiDir,
    backupDir: options.backupDir,
    extraLiveIds: options.extraLiveIds,
    cacheStore: options.cacheStore,
    placeholderTitle: options.placeholderTitle,
  });
  return {
    ok: Boolean(res.ok),
    status: res.ok ? 200 : 500,
    ...(res.error ? { error: res.error } : {}),
    redactedConversations: res.redactedConversations || 0,
    redactedSteps: res.redactedSteps || 0,
    redactedBakConversations: res.redactedBakConversations || 0,
    changedIds: res.changedIds || [],
  };
}

/**
 * 联动清理其他未运行客户端中与 `deletedIds` 同 UUID 的仅索引残留，或用户显式确认的历史孤立索引。
 *
 * @param {{
 *   deletedIds: Iterable<string>,
 *   extraOrphanTargets?: Array<{ clientId: string, sessionId: string }>,
 *   runningClients: { desktop: boolean, cli: boolean, ide_legacy: boolean, checked: boolean },
 *   geminiDir?: string,
 *   electronAppDataDir?: string,
 * }} params
 */
export function cleanupCrossClientIndexOnlyResiduals({
  deletedIds = [],
  extraOrphanTargets = [],
  runningClients,
  geminiDir = '',
  backupDir = '',
  electronAppDataDir = '',
}) {
  const warnings = [];
  let cleanedCount = 0;
  if (!runningClients?.checked) {
    return { cleanedCount, warnings };
  }

  const baseGemini = resolveGeminiDir(geminiDir);
  const deletedSet = new Set();
  for (const raw of deletedIds) {
    const id = normalizeSessionUuid(raw);
    if (id) deletedSet.add(id);
  }

  const byClient = new Map();
  for (const def of SESSION_CLIENT_DEFS) {
    if (runningClients[def.id]) continue;
    const root = join(baseGemini, def.dirName);
    if (!existsSync(root)) continue;
    const artifactIds = collectStoreArtifactIds(root);
    const indexIds = collectStoreIndexIds(root, def);

    for (const id of deletedSet) {
      if (indexIds.has(id) && !artifactIds.has(id)) {
        if (!byClient.has(def.id)) byClient.set(def.id, new Set());
        byClient.get(def.id).add(id);
      }
    }
  }

  for (const item of extraOrphanTargets || []) {
    const def = getSessionClientDef(item?.clientId);
    const id = normalizeSessionUuid(item?.sessionId);
    if (!def || !id || runningClients[def.id]) continue;
    const root = join(baseGemini, def.dirName);
    if (!existsSync(root)) continue;
    const artifactIds = collectStoreArtifactIds(root);
    const indexIds = collectStoreIndexIds(root, def);
    if (indexIds.has(id) && !artifactIds.has(id)) {
      if (!byClient.has(def.id)) byClient.set(def.id, new Set());
      byClient.get(def.id).add(id);
    }
  }

  for (const [clientId, idSet] of byClient.entries()) {
    if (idSet.size === 0) continue;
    const def = getSessionClientDef(clientId);
    const root = join(baseGemini, def.dirName);
    const res = cleanClientSessionsBatch({
      clientDef: def,
      clientRoot: root,
      requestedIds: idSet,
      geminiDir: baseGemini,
      backupDir,
      electronAppDataDir,
      clearBrowserCache: false,
      runningClients,
    });
    cleanedCount += res.succeeded.length;
    warnings.push(...res.warnings);
    for (const f of res.failed) {
      warnings.push(`orphan_index_cleanup_failed(${clientId}/${f.sessionId}): ${f.error}`);
    }
  }

  return { cleanedCount, warnings };
}

// ---------------------------------------------------------------------------
// 原生账本在线隐私脱敏
// ---------------------------------------------------------------------------

/**
 * 针对已从全部本机客户端彻底消失的本地会话，在插件进程内实时脱敏 SQLite 账本与内存缓存。
 * 绝不触碰仍在任意客户端存活的会话，也绝不触碰远端 SSH 会话，且 100% 保留 Token/费用统计。
 *
 * @param {{
 *   targetIds?: Iterable<string>,
 *   sweepAllDeleted?: boolean,
 *   geminiDir?: string,
 *   cacheStore?: ReturnType<import('../storage/cache/store.mjs').createTrajectoryCacheStore>,
 *   placeholderTitle?: string,
 * }} [options={}]
 */
export function redactDeletedLedgerSessions({
  targetIds = [],
  sweepAllDeleted = false,
  geminiDir = '',
  backupDir = '',
  extraLiveIds = null,
  onlineDeletedByClient = null,
  cacheStore = undefined,
  placeholderTitle = DEFAULT_REDACTED_SESSION_TITLE,
} = {}) {
  const store = resolveScopedTrajectoryCacheStore(
    { geminiDir, cacheStore },
    getLocalTrajectoryCacheStore
  );
  if (!store) {
    if (String(geminiDir || '').trim() && cacheStore === undefined) {
      return {
        ok: true,
        skippedUnscoped: true,
        redactedConversations: 0,
        redactedSteps: 0,
        redactedBakConversations: 0,
        skippedLiveCount: 0,
        changedIds: [],
      };
    }
    return {
      ok: false,
      error: 'ledger_store_unavailable',
      redactedConversations: 0,
      redactedSteps: 0,
      redactedBakConversations: 0,
      skippedLiveCount: 0,
    };
  }
  if (typeof store.redactConversations !== 'function') {
    return {
      ok: false,
      error: 'ledger_store_unavailable',
      redactedConversations: 0,
      redactedSteps: 0,
      redactedBakConversations: 0,
      skippedLiveCount: 0,
    };
  }

  if (sweepAllDeleted && !hasAnyClientStoreDir({ geminiDir })) {
    return {
      ok: true,
      redactedConversations: 0,
      redactedSteps: 0,
      redactedBakConversations: 0,
      skippedLiveCount: 0,
      changedIds: [],
    };
  }

  const allLiveIds = collectAllStoresLiveIds({
    geminiDir,
    backupDir,
    excludeIdsByClient: !sweepAllDeleted ? onlineDeletedByClient : null,
  });
  if (extraLiveIds) {
    for (const raw of extraLiveIds) {
      const norm = normalizeSessionUuid(raw);
      if (norm) allLiveIds.add(norm);
    }
  }
  if (sweepAllDeleted) {
    sweepOrphanedMigrationArchiveDbs({ backupDir, geminiDir, allLiveIds });
  }

  const cachedEntries = store.listCachedTrajectoryEntries();
  if (sweepAllDeleted && allLiveIds.size > 0) {
    // 沿存活父会话的 subagentRefs 及子代理/旁路提问归属边做不动点闭包（排除独立已删 /fork）
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const [rawId, entry] of cachedEntries) {
        const norm = normalizeSessionUuid(rawId);
        if (!norm) continue;
        if (allLiveIds.has(norm)) {
          for (const ref of entry?.subagentRefs || []) {
            const refId = normalizeSessionUuid(ref?.cascadeId);
            if (refId && !allLiveIds.has(refId)) {
              allLiveIds.add(refId);
              expanded = true;
            }
          }
        } else {
          const parentId = normalizeSessionUuid(entry?.parentConversationId || entry?.parentCascadeId);
          const isChildSubagent = Boolean(
            entry?.isSubagent ||
              entry?.isSideQuestion ||
              entry?.subagentSpec
          );
          if (isChildSubagent && parentId && allLiveIds.has(parentId)) {
            allLiveIds.add(norm);
            expanded = true;
          }
        }
      }
    }
  }

  const eligible = new Set();
  let skippedLiveCount = 0;

  if (sweepAllDeleted) {
    for (const [rawId, entry] of cachedEntries) {
      const norm = normalizeSessionUuid(rawId);
      if (!norm) continue;
      if (String(entry?.appSource || '').toLowerCase() === 'ssh') continue;
      if (allLiveIds.has(norm)) continue;
      eligible.add(norm);
    }
  } else {
    for (const raw of targetIds || []) {
      const norm = normalizeSessionUuid(raw);
      if (!norm) continue;
      if (allLiveIds.has(norm)) {
        skippedLiveCount += 1;
        continue;
      }
      eligible.add(norm);
    }
  }

  if (eligible.size === 0) {
    return {
      ok: true,
      redactedConversations: 0,
      redactedSteps: 0,
      redactedBakConversations: 0,
      skippedLiveCount,
      changedIds: [],
    };
  }

  const res = store.redactConversations(eligible, { placeholderTitle });
  if ((res.redactedConversations || 0) > 0 || (res.redactedSteps || 0) > 0) {
    clearUsageAggregatorMemo(LOCAL_ENDPOINT_ID);
  }
  return {
    ...res,
    skippedLiveCount,
  };
}
