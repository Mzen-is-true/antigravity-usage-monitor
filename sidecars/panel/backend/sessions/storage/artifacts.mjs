/** @fileoverview 会话产物与存活 ID、迁移归档附件保护和关联源清理。 */

import {
  SESSION_CLIENT_DEFS,
  getSessionClientDef,
  normalizeSessionUuid,
  resolveGeminiDir,
  resolveMigrationBackupRoot,
  resolveNoFollowFile,
  resolveNoFollowPath,
} from './layout.mjs';
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { parseSummaryProtoIndexIds } from '../../storage/proto-wire.mjs';
import { withReadOnlySqliteDb } from '../../storage/sqlite/client.mjs';

/**
 * 收集单个客户端存储目录中的全部实体产物 UUID（`.db` / `.pb` / `brain/` / `annotations/` / `presence/`）。
 * 当传入 `excludeProtectedBrainOnlyIds` 时，仅剩受迁移归档保护 `brain/<id>` 媒体目录而无其他实体产物的条目
 * 不计入存活会话实体（该目录仅作为迁入端历史图片的静态附件池保留）。
 *
 * @param {string} clientRoot
 * @param {{ excludeProtectedBrainOnlyIds?: Set<string> | null }} [options={}]
 * @returns {Set<string>}
 */
// ---------------------------------------------------------------------------
// 存储产物、索引与迁移归档保护采集
// ---------------------------------------------------------------------------

export function collectStoreArtifactIds(clientRoot, { excludeProtectedBrainOnlyIds = null } = {}) {
  const ids = new Set();
  if (!clientRoot || !existsSync(clientRoot)) return ids;

  const convCheck = resolveNoFollowPath(clientRoot, ['conversations']);
  if (convCheck.ok && convCheck.exists && convCheck.stat?.isDirectory()) {
    try {
      for (const name of readdirSync(convCheck.path)) {
        const lower = name.toLowerCase();
        if (lower.endsWith('.db')) {
          const id = normalizeSessionUuid(lower.slice(0, -3));
          if (id) ids.add(id);
        } else if (lower.endsWith('.pb')) {
          const id = normalizeSessionUuid(lower.slice(0, -3));
          if (id) ids.add(id);
        }
      }
    } catch {
      // 忽略目录读取错误
    }
  }

  const annCheck = resolveNoFollowPath(clientRoot, ['annotations']);
  if (annCheck.ok && annCheck.exists && annCheck.stat?.isDirectory()) {
    try {
      for (const name of readdirSync(annCheck.path)) {
        const lower = name.toLowerCase();
        if (lower.endsWith('.pbtxt')) {
          const id = normalizeSessionUuid(lower.slice(0, -6));
          if (id) ids.add(id);
        }
      }
    } catch {
      // 忽略目录读取错误
    }
  }

  const presCheck = resolveNoFollowPath(clientRoot, ['presence']);
  if (presCheck.ok && presCheck.exists && presCheck.stat?.isDirectory()) {
    try {
      for (const name of readdirSync(presCheck.path)) {
        const lower = name.toLowerCase();
        if (lower.endsWith('.lock')) {
          const id = normalizeSessionUuid(lower.slice(0, -5));
          if (id) ids.add(id);
        }
      }
    } catch {
      // 忽略目录读取错误
    }
  }

  const brainCheck = resolveNoFollowPath(clientRoot, ['brain']);
  if (brainCheck.ok && brainCheck.exists && brainCheck.stat?.isDirectory()) {
    try {
      for (const name of readdirSync(brainCheck.path)) {
        const id = normalizeSessionUuid(name);
        if (!id) continue;
        if (excludeProtectedBrainOnlyIds?.has(id) && !ids.has(id)) {
          continue;
        }
        ids.add(id);
      }
    } catch {
      // 忽略目录读取错误
    }
  }

  return ids;
}

/**
 * 收集单个客户端存储目录中的全部索引 UUID（`conversation_summaries.db`、`.pb` 摘要索引及 `cache/*.json`）。
 *
 * @param {string} clientRoot
 * @param {typeof SESSION_CLIENT_DEFS[number]} clientDef
 * @returns {Set<string>}
 */
export function collectStoreIndexIds(clientRoot, clientDef) {
  const ids = new Set();
  if (!clientRoot || !existsSync(clientRoot)) return ids;

  // 1. conversation_summaries.db
  const sumCheck = resolveNoFollowFile(clientRoot, ['conversation_summaries.db']);
  if (sumCheck.ok && sumCheck.exists) {
    try {
      withReadOnlySqliteDb(sumCheck.path, (db) => {
        try {
          const rows = db.prepare('SELECT conversation_id FROM conversation_summaries').all();
          for (const row of rows || []) {
            const id = normalizeSessionUuid(row?.conversation_id);
            if (id) ids.add(id);
          }
        } catch {
          // 忽略缺表
        }
      });
    } catch {
      // 忽略只读异常
    }
  }

  // 2. Protobuf 摘要索引（agyhub / jetbox）
  const protoFiles = clientDef?.summaryProtoFile ? [clientDef.summaryProtoFile] : [];
  for (const pf of protoFiles) {
    const pfCheck = resolveNoFollowFile(clientRoot, [pf]);
    if (pfCheck.ok && pfCheck.exists) {
      try {
        const raw = readFileSync(pfCheck.path);
        const parsed = parseSummaryProtoIndexIds(raw, {
          isDesktop: Boolean(clientDef?.isDesktopProto),
          strict: false,
        });
        for (const id of parsed) ids.add(id);
      } catch {
        // 忽略读取异常
      }
    }
  }

  // 3. cache/conversation_metadata.json
  const metaCheck = resolveNoFollowFile(clientRoot, ['cache', 'conversation_metadata.json']);
  if (metaCheck.ok && metaCheck.exists) {
    try {
      const parsed = JSON.parse(readFileSync(metaCheck.path, 'utf8'));
      const convMap = parsed && typeof parsed === 'object' ? parsed.conversations : null;
      if (convMap && typeof convMap === 'object') {
        for (const key of Object.keys(convMap)) {
          const id = normalizeSessionUuid(key);
          if (id) ids.add(id);
        }
      }
    } catch {
      // 忽略 JSON 损坏
    }
  }

  // 4. cache/last_conversations.json
  const lastCheck = resolveNoFollowFile(clientRoot, ['cache', 'last_conversations.json']);
  if (lastCheck.ok && lastCheck.exists) {
    try {
      const parsed = JSON.parse(readFileSync(lastCheck.path, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const val of Object.values(parsed)) {
          const id = normalizeSessionUuid(val);
          if (id) ids.add(id);
        }
      }
    } catch {
      // 忽略 JSON 损坏
    }
  }

  return ids;
}

/**
 * 收集单个客户端存储目录中的全部存活 UUID（实体产物 ∪ 索引条目）。
 *
 * @param {string} clientRoot
 * @param {typeof SESSION_CLIENT_DEFS[number]} clientDef
 * @param {{ excludeProtectedBrainOnlyIds?: Set<string> | null }} [options={}]
 * @returns {Set<string>}
 */
export function collectStoreLiveIds(clientRoot, clientDef, options = {}) {
  const ids = collectStoreArtifactIds(clientRoot, options);
  for (const id of collectStoreIndexIds(clientRoot, clientDef)) {
    ids.add(id);
  }
  return ids;
}

/**
 * 判断 `geminiDir` 下是否存在至少一个本机客户端存储根目录（防止目录未挂载时误判全量已删）。
 *
 * @param {{ geminiDir?: string }} [options={}]
 * @returns {boolean}
 */
export function hasAnyClientStoreDir(options = {}) {
  const geminiDir = resolveGeminiDir(options.geminiDir);
  return SESSION_CLIENT_DEFS.some((def) => existsSync(join(geminiDir, def.dirName)));
}

/**
 * 汇总本机全部三端存储中的存活会话 UUID（用于外部 `app_storage.json` 清理和账本脱敏安全门槛）。
 * 默认排除「仅剩跨端迁移归档保护 `brain/<id>` 媒体目录而无任何会话文件/索引」的已迁出源 ID。
 *
 * @param {{ geminiDir?: string, backupDir?: string }} [options={}]
 * @returns {Set<string>}
 */
export function collectAllStoresLiveIds(options = {}) {
  const geminiDir = resolveGeminiDir(options.geminiDir);
  const backupDir = resolveMigrationBackupRoot(options.backupDir, options.geminiDir);
  const excludeIdsByClient = options.excludeIdsByClient instanceof Map ? options.excludeIdsByClient : null;
  const all = new Set();
  for (const def of SESSION_CLIENT_DEFS) {
    const root = join(geminiDir, def.dirName);
    if (!existsSync(root)) continue;
    const protectedMap = findProtectedMigrationArchives({
      backupDir,
      geminiDir: options.geminiDir,
      clientId: def.id,
      clientRoot: root,
    });
    const protectedIds = protectedMap.size > 0 ? new Set(protectedMap.keys()) : null;
    const clientExcluded = excludeIdsByClient?.get(def.id) || null;
    for (const id of collectStoreLiveIds(root, def, { excludeProtectedBrainOnlyIds: protectedIds })) {
      if (clientExcluded && clientExcluded.has(id)) continue;
      all.add(id);
    }
  }
  return all;
}

/**
 * 检测某个客户端中受「跨端完整迁移」归档保护的源会话：
 * 当 `DATA_DIR/session-migration-backups/archived-sources/<clientId>/<uuid>_*.db` 存在，
 * 且该客户端 `conversations/<uuid>.db` 已被移走时，说明该会话的 `brain/<uuid>/` 可能仍被迁入后的目标会话
 * 通过绝对图片路径引用，清理时需保护提醒。
 *
 * @param {{ backupDir?: string, geminiDir?: string, clientId: string, clientRoot: string }} params
 * @returns {Map<string, { archivePath: string, brainDir: string, hasBrain: boolean }>}
 */
export function findProtectedMigrationArchives({ backupDir = '', geminiDir = '', clientId, clientRoot }) {
  const protectedMap = new Map();
  const def = getSessionClientDef(clientId);
  if (!def || !clientRoot) return protectedMap;
  const archiveDir = join(resolveMigrationBackupRoot(backupDir, geminiDir), 'archived-sources', def.id);
  if (!existsSync(archiveDir)) return protectedMap;

  let entries = [];
  try {
    entries = readdirSync(archiveDir);
  } catch {
    return protectedMap;
  }

  for (const name of entries) {
    const lowerName = name.toLowerCase();
    let cid = '';
    if (lowerName.endsWith('.db')) {
      const match = name.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_/i);
      if (match) cid = match[1].toLowerCase();
    } else if (lowerName.endsWith('.protected.json')) {
      const match = name.match(
        /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.protected\.json$/i
      );
      if (match) cid = match[1].toLowerCase();
    }
    if (!cid || protectedMap.has(cid)) continue;
    const liveDbPath = join(clientRoot, 'conversations', `${cid}.db`);
    if (existsSync(liveDbPath)) continue;
    const brainDir = join(clientRoot, 'brain', cid);
    protectedMap.set(cid, {
      archivePath: join(archiveDir, name),
      brainDir,
      hasBrain: existsSync(brainDir),
    });
  }
  return protectedMap;
}

/**
 * 在跨端 `move` 迁移提交后写入源会话与目标新会话的保护关联标记，以便目标会话后续永久删除时同步清除源端归档明文与孤立附件。
 *
 * @param {{
 *   backupDir?: string,
 *   geminiDir?: string,
 *   sourceClientId: string,
 *   sourceSessionId: string,
 *   targetClientId: string,
 *   targetSessionId: string,
 * }} params
 */
export function recordMigrationProtectionLink({
  backupDir = '',
  geminiDir = '',
  sourceClientId,
  sourceSessionId,
  targetClientId,
  targetSessionId,
}) {
  const srcDef = getSessionClientDef(sourceClientId);
  const dstDef = getSessionClientDef(targetClientId);
  const srcCid = normalizeSessionUuid(sourceSessionId);
  const dstCid = normalizeSessionUuid(targetSessionId);
  if (!srcDef || !dstDef || !srcCid || !dstCid) return false;

  const archiveDir = join(resolveMigrationBackupRoot(backupDir, geminiDir), 'archived-sources', srcDef.id);
  if (!existsSync(archiveDir)) return false;
  const markerCheck = resolveNoFollowPath(archiveDir, [`${srcCid}.protected.json`]);
  if (!markerCheck.ok) return false;
  if (markerCheck.exists && markerCheck.stat && !markerCheck.stat.isFile()) return false;
  try {
    writeFileSync(
      markerCheck.path,
      `${JSON.stringify({
        cascadeId: srcCid,
        sourceClient: srcDef.id,
        targetClient: dstDef.id,
        targetCascadeId: dstCid,
        migratedAtMs: Date.now(),
      })}\n`,
      'utf8'
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * 当目标客户端删除已迁入会话时，反向查找其关联的源端归档记录，彻底清除源端 `archived-sources/<src>/<srcCid>_*.db`
 * 明文备份与孤立的 `brain/<srcCid>` 附件目录（若源客户端未在运行），杜绝隐私明文与孤儿文件残留。
 *
 * @param {{
 *   backupDir?: string,
 *   geminiDir?: string,
 *   deletedByClient: Map<string, Set<string>> | Record<string, Iterable<string>>,
 *   runningClients?: { desktop?: boolean, cli?: boolean, ide_legacy?: boolean, checked?: boolean } | null,
 *   allLiveIdsAfterDelete?: Set<string> | null,
 * }} params
 */
export function cleanupLinkedMigrationSourcesForDeletedTargets({
  backupDir = '',
  geminiDir = '',
  deletedByClient,
  runningClients = null,
  allLiveIdsAfterDelete = null,
}) {
  const resolvedGemini = resolveGeminiDir(geminiDir);
  const resolvedBackup = resolveMigrationBackupRoot(backupDir, geminiDir);
  const targetLookup = new Map();
  if (deletedByClient instanceof Map) {
    for (const [clientId, ids] of deletedByClient.entries()) {
      const set = new Set();
      for (const id of ids || []) {
        const norm = normalizeSessionUuid(id);
        if (norm) set.add(norm);
      }
      if (set.size > 0) targetLookup.set(clientId, set);
    }
  } else if (deletedByClient && typeof deletedByClient === 'object') {
    for (const [clientId, ids] of Object.entries(deletedByClient)) {
      const set = new Set();
      for (const id of ids || []) {
        const norm = normalizeSessionUuid(id);
        if (norm) set.add(norm);
      }
      if (set.size > 0) targetLookup.set(clientId, set);
    }
  }
  if (targetLookup.size === 0) {
    return { removedArchiveFiles: 0, removedSourceBrains: 0 };
  }

  let removedArchiveFiles = 0;
  let removedSourceBrains = 0;

  for (const srcDef of SESSION_CLIENT_DEFS) {
    const archiveDir = join(resolvedBackup, 'archived-sources', srcDef.id);
    if (!existsSync(archiveDir)) continue;
    let entries = [];
    try {
      entries = readdirSync(archiveDir);
    } catch {
      continue;
    }

    const purgeSrcCids = new Set();
    for (const name of entries) {
      if (!name.toLowerCase().endsWith('.protected.json')) continue;
      const markerCheck = resolveNoFollowFile(archiveDir, [name]);
      if (!markerCheck.ok || !markerCheck.exists) continue;
      try {
        const parsed = JSON.parse(readFileSync(markerCheck.path, 'utf8'));
        const srcCid = normalizeSessionUuid(parsed?.cascadeId || name.slice(0, -'.protected.json'.length));
        const dstClient = String(parsed?.targetClient || '').trim().toLowerCase();
        const dstCid = normalizeSessionUuid(parsed?.targetCascadeId);
        if (srcCid && dstClient && dstCid && targetLookup.get(dstClient)?.has(dstCid)) {
          purgeSrcCids.add(srcCid);
        }
      } catch {
        // 忽略损坏的标记文件
      }
    }

    if (purgeSrcCids.size === 0) continue;

    const cleanRes = cleanupProtectedMigrationArchives({
      backupDir: resolvedBackup,
      geminiDir: resolvedGemini,
      clientId: srcDef.id,
      sessionIds: purgeSrcCids,
      keepProtectionMarker: false,
    });
    removedArchiveFiles += cleanRes.removedFiles;

    const srcRunning = Boolean(runningClients && (!runningClients.checked || runningClients[srcDef.id]));
    if (!srcRunning) {
      const srcRoot = join(resolvedGemini, srcDef.dirName);
      for (const srcCid of purgeSrcCids) {
        if (allLiveIdsAfterDelete?.has(srcCid)) continue;
        const liveDbCheck = resolveNoFollowFile(srcRoot, ['conversations', `${srcCid}.db`]);
        if (!liveDbCheck.ok || liveDbCheck.exists) continue;
        const brainCheck = resolveNoFollowPath(srcRoot, ['brain', srcCid]);
        if (brainCheck.ok && brainCheck.exists) {
          try {
            rmSync(brainCheck.path, { recursive: true, force: true });
            removedSourceBrains += 1;
          } catch {
            // 忽略源端只读移除异常
          }
        }
      }
    }
  }

  return { removedArchiveFiles, removedSourceBrains };
}

/**
 * 补扫 `archived-sources/*` 中源会话与迁入目标会话均已不存在的陈旧明文 `.db` 备份。
 *
 * @param {{ backupDir?: string, geminiDir?: string, allLiveIds: Set<string> }} params
 */
export function sweepOrphanedMigrationArchiveDbs({ backupDir = '', geminiDir = '', allLiveIds }) {
  if (!(allLiveIds instanceof Set)) return { removedFiles: 0 };
  const resolvedBackup = resolveMigrationBackupRoot(backupDir, geminiDir);
  let removedFiles = 0;

  for (const srcDef of SESSION_CLIENT_DEFS) {
    const archiveDir = join(resolvedBackup, 'archived-sources', srcDef.id);
    if (!existsSync(archiveDir)) continue;
    let entries = [];
    try {
      entries = readdirSync(archiveDir);
    } catch {
      continue;
    }

    const markerTargetBySrc = new Map();
    for (const name of entries) {
      if (!name.toLowerCase().endsWith('.protected.json')) continue;
      const check = resolveNoFollowFile(archiveDir, [name]);
      if (!check.ok || !check.exists) continue;
      try {
        const parsed = JSON.parse(readFileSync(check.path, 'utf8'));
        const srcCid = normalizeSessionUuid(parsed?.cascadeId || name.slice(0, -'.protected.json'.length));
        const dstCid = normalizeSessionUuid(parsed?.targetCascadeId);
        if (srcCid) markerTargetBySrc.set(srcCid, dstCid || '');
      } catch {
        // ignore
      }
    }

    const deadSrcCids = new Set();
    for (const name of entries) {
      const dbMatch = name.match(
        /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_.*\.db$/i
      );
      if (!dbMatch) continue;
      const srcCid = dbMatch[1].toLowerCase();
      if (allLiveIds.has(srcCid)) continue;
      const linkedTarget = markerTargetBySrc.get(srcCid) || '';
      if (linkedTarget && allLiveIds.has(linkedTarget)) continue;
      if (!markerTargetBySrc.has(srcCid)) continue;
      deadSrcCids.add(srcCid);
    }

    if (deadSrcCids.size > 0) {
      const res = cleanupProtectedMigrationArchives({
        backupDir: resolvedBackup,
        geminiDir,
        clientId: srcDef.id,
        sessionIds: deadSrcCids,
        keepProtectionMarker: false,
      });
      removedFiles += res.removedFiles;
    }
  }

  return { removedFiles };
}

/**
 * 在删除受迁移保护的源会话时，清除 `archived-sources/<clientId>/<cid>_*.db` 明文数据库副本：
 * - `keepProtectionMarker === true`：写入不含任何对话明文的 `<cid>.protected.json` 轻量标记，
 *   确保保留下来的 `brain/<cid>` 媒体目录不会被误扫为僵尸会话；
 * - `keepProtectionMarker === false`：连同轻量标记一并彻底移除。
 *
 * @param {{
 *   backupDir?: string,
 *   geminiDir?: string,
 *   clientId: string,
 *   sessionIds: Iterable<string>,
 *   keepProtectionMarker?: boolean,
 * }} params
 */
export function cleanupProtectedMigrationArchives({
  backupDir = '',
  geminiDir = '',
  clientId,
  sessionIds = [],
  keepProtectionMarker = false,
}) {
  const def = getSessionClientDef(clientId);
  if (!def) return { removedFiles: 0 };
  const targetSet = new Set();
  for (const raw of sessionIds || []) {
    const norm = normalizeSessionUuid(raw);
    if (norm) targetSet.add(norm);
  }
  if (targetSet.size === 0) return { removedFiles: 0 };

  const archiveDir = join(resolveMigrationBackupRoot(backupDir, geminiDir), 'archived-sources', def.id);
  if (!existsSync(archiveDir)) return { removedFiles: 0 };

  let entries = [];
  try {
    entries = readdirSync(archiveDir);
  } catch {
    return { removedFiles: 0 };
  }

  let removedFiles = 0;
  const matchedCids = new Set();

  for (const name of entries) {
    const dbMatch = name.match(
      /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_.*\.db(?:-(?:wal|shm|journal))?$/i
    );
    if (dbMatch) {
      const cid = dbMatch[1].toLowerCase();
      if (targetSet.has(cid)) {
        matchedCids.add(cid);
        const check = resolveNoFollowFile(archiveDir, [name]);
        if (check.ok && check.exists) {
          try {
            rmSync(check.path, { force: true });
            removedFiles += 1;
          } catch {
            // 忽略归档清理异常
          }
        }
      }
      continue;
    }

    if (!keepProtectionMarker) {
      const markerMatch = name.match(
        /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.protected\.json$/i
      );
      if (markerMatch && targetSet.has(markerMatch[1].toLowerCase())) {
        const check = resolveNoFollowFile(archiveDir, [name]);
        if (check.ok && check.exists) {
          try {
            rmSync(check.path, { force: true });
            removedFiles += 1;
          } catch {
            // 忽略标记移除异常
          }
        }
      }
    }
  }

  if (keepProtectionMarker && matchedCids.size > 0) {
    for (const cid of matchedCids) {
      const markerCheck = resolveNoFollowPath(archiveDir, [`${cid}.protected.json`]);
      if (markerCheck.ok && !markerCheck.exists) {
        try {
          writeFileSync(
            markerCheck.path,
            `${JSON.stringify({ cascadeId: cid, scrubbedAtMs: Date.now() })}\n`,
            'utf8'
          );
        } catch {
          // 忽略只读目录异常
        }
      }
    }
  }

  return { removedFiles };
}
