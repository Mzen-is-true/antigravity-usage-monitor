/** @fileoverview 删除能力、目标规范化、在线保护探测和双通道清理预览。 */

import {
  SESSION_CLIENT_DEFS,
  getSessionClientDef,
  normalizeSessionUuid,
  resolveGeminiDir,
  resolveMigrationBackupRoot,
  resolveNoFollowPath,
} from './storage/layout.mjs';
import {
  collectStoreArtifactIds,
  collectStoreIndexIds,
  findProtectedMigrationArchives,
} from './storage/artifacts.mjs';
import {
  detectOnlineDeleteClientsAsync,
  getConversationLiveState,
  resolveClientOnlineDeleteEndpoint,
} from './online-delete.mjs';
import { detectRunningClients, detectRunningClientsAsync } from './storage/processes.mjs';
import { existsSync } from 'node:fs';
import { expandStoreCascadeTargets } from './cleanup/family.mjs';
import {
  inspectBrainDirInfo,
  lstatVerifiedChild,
  readClientSummarySnapshot,
} from './readers.mjs';
import { join } from 'node:path';

export function resolveSyncOnlineDeleteClients(runningClients, options = {}) {
  const out = { desktop: false, cli: false, ide_legacy: false };
  if (!runningClients?.checked) return out;
  const ov = options?.onlineDeleteClientsOverride;
  if (ov && typeof ov === 'object') {
    out.desktop = Boolean(runningClients.desktop && ov.desktop);
    out.cli = Boolean(runningClients.cli && ov.cli);
  }
  return out;
}

export function evaluateSessionDeleteCapability({
  runningClients,
  onlineDeleteClients,
  clientId,
  sessionRunning,
  indexOnly,
}) {
  if (!runningClients?.checked) {
    return { canDelete: false, deleteMode: 'blocked', deleteBlockedReason: 'process_check_failed' };
  }
  if (!runningClients[clientId]) {
    return { canDelete: true, deleteMode: 'offline', deleteBlockedReason: '' };
  }
  if (!onlineDeleteClients?.[clientId]) {
    return { canDelete: false, deleteMode: 'blocked', deleteBlockedReason: 'client_running' };
  }
  if (sessionRunning) {
    return { canDelete: false, deleteMode: 'blocked', deleteBlockedReason: 'session_running' };
  }
  if (indexOnly) {
    return { canDelete: false, deleteMode: 'blocked', deleteBlockedReason: 'index_only_online' };
  }
  return { canDelete: true, deleteMode: 'online', deleteBlockedReason: '' };
}

const MAX_LIVE_PREVIEW_PROBES = 10;

export function parseNormalizedTargetsByClient(targets) {
  const byClient = new Map();
  const dedupSeen = new Set();
  for (const item of Array.isArray(targets) ? targets : []) {
    const def = getSessionClientDef(item?.clientId);
    const cid = normalizeSessionUuid(item?.sessionId);
    if (!def || !cid) continue;
    const key = `${def.id}:${cid}`;
    if (dedupSeen.has(key)) continue;
    dedupSeen.add(key);
    if (!byClient.has(def.id)) byClient.set(def.id, []);
    byClient.get(def.id).push(cid);
  }
  return { byClient, dedupSeen };
}

function isSummaryRowRunning(summary) {
  if (!summary) return false;
  const rawStatus = String(summary.status || '').trim();
  const killed = Boolean(Number(summary.killed || 0));
  const notFullyIdle = Boolean(Number(summary.not_fully_idle || 0));
  return (
    !killed &&
    (rawStatus === 'CASCADE_RUN_STATUS_RUNNING' ||
      (notFullyIdle && rawStatus !== 'CASCADE_RUN_STATUS_IDLE'))
  );
}

/**
 * 针对指定目标 ID 轻量读取本地运行态与实体产物存在性（O(k)，无需扫描整个目录），
 * 用于在线删除预览与执行阶段的 `sessionRunning` / `indexOnly` 守卫。
 */
export function inspectTargetSessionsForOnlineGuards(def, clientRoot, idList) {
  const map = new Map();
  if (!existsSync(clientRoot) || !Array.isArray(idList) || idList.length === 0) {
    return map;
  }
  const { summaryMap } = readClientSummarySnapshot(clientRoot, def.appDataDir);
  const convCheck = resolveNoFollowPath(clientRoot, ['conversations']);
  const verifiedConvDir =
    convCheck.ok && convCheck.exists && convCheck.stat?.isDirectory() ? convCheck.path : '';
  const brainCheck = resolveNoFollowPath(clientRoot, ['brain']);
  const verifiedBrainDir =
    brainCheck.ok && brainCheck.exists && brainCheck.stat?.isDirectory() ? brainCheck.path : '';
  const annCheck = resolveNoFollowPath(clientRoot, ['annotations']);
  const verifiedAnnDir =
    annCheck.ok && annCheck.exists && annCheck.stat?.isDirectory() ? annCheck.path : '';

  for (const cid of idList) {
    const summary = summaryMap.get(cid) || null;
    const hasDb = Boolean(
      verifiedConvDir && lstatVerifiedChild(verifiedConvDir, `${cid}.db`, { expectFile: true }).exists
    );
    const hasPb = Boolean(
      verifiedConvDir && lstatVerifiedChild(verifiedConvDir, `${cid}.pb`, { expectFile: true }).exists
    );
    const hasBrain = Boolean(
      verifiedBrainDir && lstatVerifiedChild(verifiedBrainDir, cid, { expectDir: true }).exists
    );
    const hasAnn = Boolean(
      verifiedAnnDir && lstatVerifiedChild(verifiedAnnDir, `${cid}.pbtxt`, { expectFile: true }).exists
    );
    const indexOnly = !hasDb && !hasPb && !hasBrain && !hasAnn;
    map.set(cid, {
      sessionRunning: isSummaryRowRunning(summary),
      indexOnly,
    });
  }
  return map;
}

function computeClientTargetsDiskSizeBytes(clientRoot, idIterable) {
  const uniqueIds = Array.from(new Set(idIterable || [])).filter(Boolean);
  if (uniqueIds.length === 0 || !existsSync(clientRoot)) return 0;

  const convCheck = resolveNoFollowPath(clientRoot, ['conversations']);
  const verifiedConvDir =
    convCheck.ok && convCheck.exists && convCheck.stat?.isDirectory() ? convCheck.path : '';
  const brainCheck = resolveNoFollowPath(clientRoot, ['brain']);
  const verifiedBrainDir =
    brainCheck.ok && brainCheck.exists && brainCheck.stat?.isDirectory() ? brainCheck.path : '';
  const annCheck = resolveNoFollowPath(clientRoot, ['annotations']);
  const verifiedAnnDir =
    annCheck.ok && annCheck.exists && annCheck.stat?.isDirectory() ? annCheck.path : '';

  let total = 0;
  for (const cid of uniqueIds) {
    let dbFilesSig = '';
    if (verifiedConvDir) {
      const dbCheck = lstatVerifiedChild(verifiedConvDir, `${cid}.db`, { expectFile: true });
      if (dbCheck.ok && dbCheck.exists && dbCheck.stat) {
        const dbBytes = Number(dbCheck.stat.size || 0);
        total += dbBytes;
        let walSigPart = '0';
        let shmSigPart = '0';
        const walCheck = lstatVerifiedChild(verifiedConvDir, `${cid}.db-wal`, { expectFile: true });
        if (walCheck.ok && walCheck.exists && walCheck.stat) {
          const ws = Number(walCheck.stat.size || 0);
          total += ws;
          walSigPart = `${Math.trunc(walCheck.stat.mtimeMs)}:${ws}`;
        }
        const shmCheck = lstatVerifiedChild(verifiedConvDir, `${cid}.db-shm`, { expectFile: true });
        if (shmCheck.ok && shmCheck.exists && shmCheck.stat) {
          const ss = Number(shmCheck.stat.size || 0);
          total += ss;
          shmSigPart = `${Math.trunc(shmCheck.stat.mtimeMs)}:${ss}`;
        }
        dbFilesSig = `${Math.trunc(dbCheck.stat.mtimeMs)}:${dbBytes}:${walSigPart}:${shmSigPart}`;
      }
      const pbCheck = lstatVerifiedChild(verifiedConvDir, `${cid}.pb`, { expectFile: true });
      if (pbCheck.ok && pbCheck.exists && pbCheck.stat) {
        total += Number(pbCheck.stat.size || 0);
      }
    }
    if (verifiedBrainDir) {
      const brCheck = lstatVerifiedChild(verifiedBrainDir, cid, { expectDir: true });
      if (brCheck.ok && brCheck.exists && brCheck.stat) {
        total += Number(inspectBrainDirInfo(brCheck.path, brCheck.stat, dbFilesSig).sizeBytes || 0);
      }
    }
    if (verifiedAnnDir) {
      const annCheckFile = lstatVerifiedChild(verifiedAnnDir, `${cid}.pbtxt`, { expectFile: true });
      if (annCheckFile.ok && annCheckFile.exists && annCheckFile.stat) {
        total += Number(annCheckFile.stat.size || 0);
      }
    }
  }
  return total;
}

function previewSessionCleanupCore({ targets = [], runningClients, onlineDeleteClients, options = {} }) {
  const rawGeminiOverride = String(options.geminiDir || '').trim();
  const geminiDir = resolveGeminiDir(options.geminiDir);
  const backupDir = resolveMigrationBackupRoot(options.backupDir, rawGeminiOverride);

  const { byClient, dedupSeen } = parseNormalizedTargetsByClient(targets);

  const blockedByRunning = [];
  const deletableTargets = [];
  const allDeletableIds = new Set();
  let offlineDeletableCount = 0;
  let onlineDeletableCount = 0;
  let protectedMigrationOnlineCount = 0;
  let cascadeSubagentCount = 0;
  let reclaimableSizeBytes = 0;
  let protectedOnlineSizeBytes = 0;
  const protectedMigrationItems = [];

  for (const [clientId, idList] of byClient.entries()) {
    const def = getSessionClientDef(clientId);
    const clientRoot = join(geminiDir, def.dirName);

    if (!runningClients.checked) {
      for (const cid of idList) {
        blockedByRunning.push({ clientId, sessionId: cid, reason: 'process_check_failed' });
      }
      continue;
    }

    const isRunning = Boolean(runningClients[clientId]);
    const isOnlineCapable = Boolean(isRunning && onlineDeleteClients?.[clientId]);
    if (isRunning && !isOnlineCapable) {
      for (const cid of idList) {
        blockedByRunning.push({ clientId, sessionId: cid, reason: 'client_running' });
      }
      continue;
    }

    const protectedMap = findProtectedMigrationArchives({
      backupDir,
      geminiDir: rawGeminiOverride,
      clientId,
      clientRoot,
    });

    if (!isRunning) {
      const { cascadeSubagentIds } = expandStoreCascadeTargets(clientRoot, new Set(idList));
      cascadeSubagentCount += cascadeSubagentIds.length;
      reclaimableSizeBytes += computeClientTargetsDiskSizeBytes(clientRoot, [
        ...idList,
        ...cascadeSubagentIds,
      ]);

      for (const cid of idList) {
        deletableTargets.push({ clientId, sessionId: cid, mode: 'offline' });
        offlineDeletableCount += 1;
        allDeletableIds.add(cid);
        const prot = protectedMap.get(cid);
        if (prot) {
          protectedMigrationItems.push({
            clientId,
            sessionId: cid,
            hasBrain: prot.hasBrain,
            mode: 'offline',
          });
        }
      }
      continue;
    }

    // 运行中客户端且支持在线删除：逐条检查运行中会话 / 仅索引残留 / 迁移归档保护
    const localGuards = inspectTargetSessionsForOnlineGuards(def, clientRoot, idList);
    const allowedOnlineIds = [];
    const protectedOnlineIds = [];
    for (const cid of idList) {
      const guard = localGuards.get(cid);
      if (guard?.sessionRunning) {
        blockedByRunning.push({ clientId, sessionId: cid, reason: 'session_running' });
        continue;
      }
      if (guard?.indexOnly) {
        blockedByRunning.push({ clientId, sessionId: cid, reason: 'index_only_online' });
        continue;
      }
      allowedOnlineIds.push(cid);
      deletableTargets.push({ clientId, sessionId: cid, mode: 'online' });
      onlineDeletableCount += 1;
      allDeletableIds.add(cid);
      const prot = protectedMap.get(cid);
      if (prot) {
        protectedMigrationOnlineCount += 1;
        protectedOnlineIds.push(cid);
        protectedMigrationItems.push({
          clientId,
          sessionId: cid,
          hasBrain: prot.hasBrain,
          mode: 'online',
        });
      }
    }
    if (allowedOnlineIds.length > 0) {
      const { cascadeSubagentIds } = expandStoreCascadeTargets(clientRoot, new Set(allowedOnlineIds));
      cascadeSubagentCount += cascadeSubagentIds.length;
      const clientAllBytes = computeClientTargetsDiskSizeBytes(clientRoot, [
        ...allowedOnlineIds,
        ...cascadeSubagentIds,
      ]);
      reclaimableSizeBytes += clientAllBytes;
      if (protectedOnlineIds.length > 0) {
        const nonProtectedIds = allowedOnlineIds.filter((cid) => !protectedMap.has(cid));
        const nonProtCascade =
          nonProtectedIds.length > 0
            ? expandStoreCascadeTargets(clientRoot, new Set(nonProtectedIds)).cascadeSubagentIds
            : [];
        const nonProtBytes = computeClientTargetsDiskSizeBytes(clientRoot, [
          ...nonProtectedIds,
          ...nonProtCascade,
        ]);
        protectedOnlineSizeBytes += Math.max(0, clientAllBytes - nonProtBytes);
      }
    }
  }

  // 收集其他未运行客户端中的同 ID 仅索引匹配，以及全量未运行客户端中的历史孤立索引
  const crossSourceIndexMatches = [];
  const orphanIndexMatches = [];
  const selectedKeySet = new Set(deletableTargets.map((t) => `${t.clientId}:${t.sessionId}`));

  if (runningClients.checked) {
    for (const def of SESSION_CLIENT_DEFS) {
      if (runningClients[def.id]) continue;
      const root = join(geminiDir, def.dirName);
      if (!existsSync(root)) continue;
      const artifactIds = collectStoreArtifactIds(root);
      const indexIds = collectStoreIndexIds(root, def);
      for (const idxId of indexIds) {
        if (artifactIds.has(idxId)) continue;
        const key = `${def.id}:${idxId}`;
        if (selectedKeySet.has(key)) continue;
        if (allDeletableIds.has(idxId)) {
          crossSourceIndexMatches.push({ clientId: def.id, sessionId: idxId });
        } else {
          orphanIndexMatches.push({ clientId: def.id, sessionId: idxId });
        }
      }
    }
  }

  return {
    ok: true,
    runningClients,
    onlineDeleteClients,
    requestedCount: dedupSeen.size,
    deletableCount: deletableTargets.length,
    offlineDeletableCount,
    onlineDeletableCount,
    protectedMigrationOnlineCount,
    reclaimableSizeBytes,
    protectedOnlineSizeBytes,
    blockedByRunning,
    cascadeSubagentCount,
    crossSourceIndexMatches,
    orphanIndexMatches,
    protectedMigrationItems,
    _deletableTargets: deletableTargets,
  };
}

/**
 * 预览删除指定目标时的完整影响面（同步离线版，保持向后兼容）：
 * 按端运行态拦截、级联子代理数、同 ID 跨源仅索引、历史孤立索引及受迁移归档保护提示。
 *
 * @param {{ targets: Array<{ clientId: string, sessionId: string }> }} params
 * @param {object} [options={}]
 */
export function previewSessionCleanup({ targets = [] } = {}, options = {}) {
  const runningClients = detectRunningClients(options);
  const onlineDeleteClients = resolveSyncOnlineDeleteClients(runningClients, options);
  const res = previewSessionCleanupCore({ targets, runningClients, onlineDeleteClients, options });
  delete res._deletableTargets;
  return res;
}

/**
 * 异步双通道清理影响面预览（供 HTTP API 使用）：支持自动探测运行中客户端的官方在线删除端点，
 * 并对少量在线删除目标实时复核 `GetConversation` 运行态与存在性。
 */
export async function previewSessionCleanupAsync({ targets = [] } = {}, options = {}) {
  const runningClients = await detectRunningClientsAsync(options);
  const onlineDeleteClients = await detectOnlineDeleteClientsAsync(runningClients, options);
  const res = previewSessionCleanupCore({ targets, runningClients, onlineDeleteClients, options });

  const onlineTargets = (res._deletableTargets || []).filter((t) => t.mode === 'online');
  const skipLiveProbeForMockClientsOnly = Boolean(
    options.onlineDeleteClientsOverride && !options.onlineEndpointsOverride
  );
  if (
    onlineTargets.length > 0 &&
    onlineTargets.length <= MAX_LIVE_PREVIEW_PROBES &&
    !skipLiveProbeForMockClientsOnly
  ) {
    const endpointByClient = new Map();
    const uniqueClients = Array.from(new Set(onlineTargets.map((t) => t.clientId)));
    await Promise.all(
      uniqueClients.map(async (cid) => {
        const ep = await resolveClientOnlineDeleteEndpoint(cid, options);
        if (ep) endpointByClient.set(cid, ep);
      })
    );

    const liveBlockedKeys = new Map(); // `${clientId}:${sessionId}` -> reason
    await Promise.all(
      onlineTargets.map(async (item) => {
        const ep = endpointByClient.get(item.clientId);
        if (!ep) {
          liveBlockedKeys.set(`${item.clientId}:${item.sessionId}`, 'client_running');
          return;
        }
        const live = await getConversationLiveState(ep, item.sessionId, options);
        if (live.ok && !live.found) {
          liveBlockedKeys.set(`${item.clientId}:${item.sessionId}`, 'not_found_in_running_client');
        } else if (live.ok && live.running) {
          liveBlockedKeys.set(`${item.clientId}:${item.sessionId}`, 'session_running');
        }
      })
    );

    if (liveBlockedKeys.size > 0) {
      const geminiDir = resolveGeminiDir(options.geminiDir);
      const keptTargets = [];
      for (const item of res._deletableTargets) {
        const key = `${item.clientId}:${item.sessionId}`;
        const blockReason = liveBlockedKeys.get(key);
        if (blockReason) {
          res.blockedByRunning.push({
            clientId: item.clientId,
            sessionId: item.sessionId,
            reason: blockReason,
          });
          res.onlineDeletableCount = Math.max(0, res.onlineDeletableCount - 1);
          res.deletableCount = Math.max(0, res.deletableCount - 1);
        } else {
          keptTargets.push(item);
        }
      }
      res.protectedMigrationItems = res.protectedMigrationItems.filter(
        (item) => !liveBlockedKeys.has(`${item.clientId}:${item.sessionId}`)
      );
      res.protectedMigrationOnlineCount = res.protectedMigrationItems.filter(
        (item) => item.mode === 'online'
      ).length;

      // 重算受影响的级联子代理总数与可释放磁盘空间
      let recalculatedCascade = 0;
      let recalculatedReclaimableBytes = 0;
      let recalculatedProtectedOnlineBytes = 0;
      const keptByClient = new Map();
      const protectedOnlineKeySet = new Set(
        res.protectedMigrationItems
          .filter((item) => item.mode === 'online')
          .map((item) => `${item.clientId}:${item.sessionId}`)
      );
      for (const item of keptTargets) {
        if (!keptByClient.has(item.clientId)) keptByClient.set(item.clientId, []);
        keptByClient.get(item.clientId).push(item.sessionId);
      }
      for (const [clientId, ids] of keptByClient.entries()) {
        const def = getSessionClientDef(clientId);
        if (!def) continue;
        const root = join(geminiDir, def.dirName);
        if (!existsSync(root)) continue;
        const { cascadeSubagentIds } = expandStoreCascadeTargets(root, new Set(ids));
        recalculatedCascade += cascadeSubagentIds.length;
        const clientAllBytes = computeClientTargetsDiskSizeBytes(root, [...ids, ...cascadeSubagentIds]);
        recalculatedReclaimableBytes += clientAllBytes;
        const clientProtectedOnline = ids.filter((cid) => protectedOnlineKeySet.has(`${clientId}:${cid}`));
        if (clientProtectedOnline.length > 0) {
          const nonProtIds = ids.filter((cid) => !protectedOnlineKeySet.has(`${clientId}:${cid}`));
          const nonProtCascade =
            nonProtIds.length > 0
              ? expandStoreCascadeTargets(root, new Set(nonProtIds)).cascadeSubagentIds
              : [];
          const nonProtBytes = computeClientTargetsDiskSizeBytes(root, [
            ...nonProtIds,
            ...nonProtCascade,
          ]);
          recalculatedProtectedOnlineBytes += Math.max(0, clientAllBytes - nonProtBytes);
        }
      }
      res.cascadeSubagentCount = recalculatedCascade;
      res.reclaimableSizeBytes = recalculatedReclaimableBytes;
      res.protectedOnlineSizeBytes = recalculatedProtectedOnlineBytes;

      // 若被拦截的目标在离线客户端有跨源索引匹配，从 crossSourceIndexMatches 降级移除
      const remainingIds = new Set(keptTargets.map((item) => item.sessionId));
      res.crossSourceIndexMatches = res.crossSourceIndexMatches.filter((m) =>
        remainingIds.has(m.sessionId)
      );
    }
  }

  delete res._deletableTargets;
  return res;
}
