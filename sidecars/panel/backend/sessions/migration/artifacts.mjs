/** @fileoverview 迁移 source/target 产物快照、索引改写、brain、注释和摘要 SQL。 */

import {
  MAX_SIDECAR_LOG_BYTES,
  filterHistoryJsonlBuffer,
  filterLogLinesContainingIds,
  findMatchingSidecarEventRelPaths,
} from '../cleanup/artifacts.mjs';
import { basename, join } from 'node:path';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {
  deleteConversationParentsByIds,
  normalizeSessionUuid,
  resolveNoFollowFile,
  resolveNoFollowPath,
} from '../storage/layout.mjs';
import {
  encodeProtoBytesField,
  encodeProtoStringField,
  encodeProtoTimestamp,
  encodeProtoVarintField,
  filterSummaryProtoIndex,
  patchProtoMessageFields,
  splitProtoRawFields,
  toUint8Array,
} from '../../storage/proto-wire.mjs';
import { withReadOnlySqliteDb, withWritableSqliteDb } from '../../storage/sqlite/client.mjs';
import { writeJsonAtomicSync } from '../../core/fs-atomic.mjs';

const MIGRATOR_MAX_BACKUPS = 5;

const MIGRATOR_MAX_ARCHIVED_SOURCES = 20;

export function migratorFormatSqliteUtcTime(epochMs) {
  const date = new Date(Number.isFinite(Number(epochMs)) && Number(epochMs) > 0 ? Number(epochMs) : Date.now());
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}.` +
    `${pad(date.getUTCMilliseconds(), 3)}0000+00:00`
  );
}

function migratorEscapePbtxtString(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function migratorWriteBufferAtomic(filePath, buf) {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  let renamed = false;
  try {
    writeFileSync(tmpPath, buf);
    renameSync(tmpPath, filePath);
    renamed = true;
  } catch {
    if (!renamed) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // 忽略临时文件清理异常
      }
    }
    writeFileSync(filePath, buf);
  }
}

export function migratorIsFileLockError(err) {
  const code = String(err?.code || '').toUpperCase();
  const msg = String(err?.message || '');
  return (
    code === 'EBUSY' ||
    code === 'EPERM' ||
    code === 'EACCES' ||
    /EBUSY|EPERM|resource busy|locked/i.test(msg)
  );
}

// ---------------------------------------------------------------------------
// source：归档快照、移出产物与原索引清理
// ---------------------------------------------------------------------------

export function migratorPruneArchivedSourceDbs(archiveSrcDir) {
  if (!archiveSrcDir || !existsSync(archiveSrcDir)) return;
  let dbFiles = [];
  try {
    dbFiles = readdirSync(archiveSrcDir)
      .filter((name) => name.toLowerCase().endsWith('.db'))
      .map((name) => {
        const full = join(archiveSrcDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = Number(statSync(full).mtimeMs || 0);
        } catch {
          mtimeMs = 0;
        }
        return { name, full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  } catch {
    return;
  }
  if (dbFiles.length <= MIGRATOR_MAX_ARCHIVED_SOURCES) return;
  for (const oldItem of dbFiles.slice(MIGRATOR_MAX_ARCHIVED_SOURCES)) {
    const cidMatch = oldItem.name.match(
      /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_/i
    );
    if (cidMatch) {
      const cid = cidMatch[1].toLowerCase();
      const markerPath = join(archiveSrcDir, `${cid}.protected.json`);
      if (!existsSync(markerPath)) {
        try {
          writeFileSync(
            markerPath,
            `${JSON.stringify({ cascadeId: cid, prunedAtMs: Date.now() })}\n`,
            'utf8'
          );
        } catch {
          // 忽略标记写入异常
        }
      }
    }
    try {
      rmSync(oldItem.full, { force: true });
    } catch {
      // 忽略超额归档淘汰异常
    }
  }
}

/**
 * 在 `move` 模式下彻底清理源端残留索引、级联嵌套子代理、CLI 历史与 sidecar 事件，
 * 防止源客户端列表出现「仅索引」幽灵条目或失去父会话折叠的孤儿嵌套子代理。
 * 故意保留源端主会话 `brain/<cid>/` 媒体目录及 `archived-sources/` 归档保护。
 *
 * @param {string} srcRoot
 * @param {typeof SESSION_CLIENT_DEFS[number]} srcDef
 * @param {string[]} movedIds
 * @param {string[]} cascadeSubagentIds
 * @param {string[]} warnings
 */
export function migratorCleanupMovedSourceIndexes(
  srcRoot,
  srcDef,
  movedIds,
  cascadeSubagentIds,
  warnings
) {
  if (!srcRoot || !srcDef || !Array.isArray(movedIds) || movedIds.length === 0) return;
  const movedSet = new Set();
  for (const id of movedIds) {
    const norm = normalizeSessionUuid(id);
    if (norm) movedSet.add(norm);
  }
  const subSet = new Set();
  for (const subId of cascadeSubagentIds || []) {
    const norm = normalizeSessionUuid(subId);
    if (norm && !movedSet.has(norm)) subSet.add(norm);
  }
  const allRemovedSet = new Set([...movedSet, ...subSet]);
  if (allRemovedSet.size === 0) return;

  // 0. 清理失去父会话的同源嵌套子代理实体文件（绝不触碰 /fork 独立会话）
  for (const subCid of subSet) {
    for (const relSegs of [
      ['conversations', `${subCid}.db`],
      ['conversations', `${subCid}.db-wal`],
      ['conversations', `${subCid}.db-shm`],
      ['conversations', `${subCid}.db-journal`],
      ['conversations', `${subCid}.pb`],
      ['annotations', `${subCid}.pbtxt`],
      ['presence', `${subCid}.lock`],
    ]) {
      const fCheck = resolveNoFollowFile(srcRoot, relSegs);
      if (fCheck.ok && fCheck.exists) {
        try {
          rmSync(fCheck.path, { force: true });
        } catch {
          // 忽略子代理文件移除异常
        }
      }
    }
    const subBrainCheck = resolveNoFollowPath(srcRoot, ['brain', subCid]);
    if (subBrainCheck.ok && subBrainCheck.exists) {
      try {
        rmSync(subBrainCheck.path, { recursive: true, force: true });
      } catch {
        // 忽略子代理 brain 移除异常
      }
    }
  }

  // 1. 清理源端 conversation_summaries.db（含 conversation_parents + FTS5 rebuild）
  const srcSumDbPath = join(srcRoot, 'conversation_summaries.db');
  if (existsSync(srcSumDbPath)) {
    try {
      withWritableSqliteDb(srcSumDbPath, (srcSumDb) => {
        const delSum = srcSumDb.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?');
        let delFts = null;
        try {
          delFts = srcSumDb.prepare('DELETE FROM conversations_fts WHERE conversation_id = ?');
        } catch {
          delFts = null;
        }
        srcSumDb.exec('BEGIN IMMEDIATE');
        try {
          for (const cid of allRemovedSet) {
            delSum.run(cid);
            if (delFts) delFts.run(cid);
          }
          deleteConversationParentsByIds(srcSumDb, allRemovedSet);
          if (delFts) {
            try {
              srcSumDb.exec("INSERT INTO conversations_fts(conversations_fts) VALUES ('rebuild')");
            } catch {
              // 非 FTS5 表或无 rebuild 触发时忽略
            }
          }
          srcSumDb.exec('COMMIT');
        } catch (txErr) {
          try {
            srcSumDb.exec('ROLLBACK');
          } catch {
            // 忽略回滚异常
          }
          throw txErr;
        }
      });
    } catch (err) {
      warnings.push(`source_summary_cleanup_failed: ${err?.message || 'unknown'}`);
    }
  }

  // 2. 清理 presence/<cid>.lock
  for (const cid of movedSet) {
    const lockCheck = resolveNoFollowFile(srcRoot, ['presence', `${cid}.lock`]);
    if (lockCheck.ok && lockCheck.exists) {
      try {
        rmSync(lockCheck.path, { force: true });
      } catch {
        // 忽略锁文件移除异常
      }
    }
  }

  // 3. 过滤源端 .pb 摘要索引（agyhub_summaries_proto.pb / jetbox_summaries_proto.pb）
  if (srcDef.summaryProtoFile) {
    const protoCheck = resolveNoFollowFile(srcRoot, [srcDef.summaryProtoFile]);
    if (protoCheck.ok && protoCheck.exists) {
      try {
        const rawBuf = readFileSync(protoCheck.path);
        const filtered = filterSummaryProtoIndex(rawBuf, allRemovedSet, {
          isDesktop: Boolean(srcDef.isDesktopProto),
        });
        if (filtered.changed) {
          migratorWriteBufferAtomic(protoCheck.path, filtered.buffer);
        }
      } catch (err) {
        warnings.push(`source_proto_cleanup_failed: ${err?.message || 'unknown'}`);
      }
    }
  }

  // 4. 清理 cache/last_conversations.json
  const lastConvCheck = resolveNoFollowFile(srcRoot, ['cache', 'last_conversations.json']);
  if (lastConvCheck.ok && lastConvCheck.exists) {
    try {
      const parsed = JSON.parse(readFileSync(lastConvCheck.path, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        let changed = false;
        const nextObj = {};
        for (const [wsKey, val] of Object.entries(parsed)) {
          const normId = normalizeSessionUuid(val);
          if (normId && allRemovedSet.has(normId)) {
            changed = true;
            continue;
          }
          nextObj[wsKey] = val;
        }
        if (changed) {
          writeJsonAtomicSync(lastConvCheck.path, nextObj);
        }
      }
    } catch (err) {
      warnings.push(`source_last_conversations_cleanup_failed: ${err?.message || 'unknown'}`);
    }
  }

  // 5. 清理 cache/conversation_metadata.json
  const metaCacheCheck = resolveNoFollowFile(srcRoot, ['cache', 'conversation_metadata.json']);
  if (metaCacheCheck.ok && metaCacheCheck.exists) {
    try {
      const parsed = JSON.parse(readFileSync(metaCacheCheck.path, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.conversations && typeof parsed.conversations === 'object') {
        let changed = false;
        const nextConvs = {};
        for (const [k, v] of Object.entries(parsed.conversations)) {
          const normId = normalizeSessionUuid(k);
          if (normId && allRemovedSet.has(normId)) {
            changed = true;
            continue;
          }
          nextConvs[k] = v;
        }
        if (changed) {
          writeJsonAtomicSync(metaCacheCheck.path, { ...parsed, conversations: nextConvs });
        }
      }
    } catch (err) {
      warnings.push(`source_metadata_cache_cleanup_failed: ${err?.message || 'unknown'}`);
    }
  }

  // 6. 清理源端 history.jsonl（如 CLI 明文历史提问）
  const histCheck = resolveNoFollowFile(srcRoot, ['history.jsonl']);
  if (histCheck.ok && histCheck.exists) {
    try {
      const rawHist = readFileSync(histCheck.path);
      const filteredHist = filterHistoryJsonlBuffer(rawHist, allRemovedSet);
      if (filteredHist.changed) {
        migratorWriteBufferAtomic(histCheck.path, filteredHist.buffer);
      }
    } catch (err) {
      warnings.push(`source_history_cleanup_failed: ${err?.message || 'unknown'}`);
    }
  }

  // 7. 清理源端归属已迁出会话及嵌套子代理的 sidecar_data 事件（自动保护 /fork）
  for (const relSegments of findMatchingSidecarEventRelPaths(srcRoot, allRemovedSet)) {
    const evtCheck = resolveNoFollowFile(srcRoot, relSegments);
    if (evtCheck.ok && evtCheck.exists) {
      try {
        rmSync(evtCheck.path, { force: true });
      } catch {
        // 忽略事件文件移除异常
      }
    }
  }

  // 8. 过滤源端 logs/sidecar.log 中的残留会话 ID 行
  const logCheck = resolveNoFollowFile(srcRoot, ['logs', 'sidecar.log']);
  if (logCheck.ok && logCheck.exists && Number(logCheck.stat?.size || 0) <= MAX_SIDECAR_LOG_BYTES) {
    try {
      const rawLog = readFileSync(logCheck.path);
      const filteredLog = filterLogLinesContainingIds(rawLog, Array.from(allRemovedSet));
      if (filteredLog.changed) {
        migratorWriteBufferAtomic(logCheck.path, filteredLog.buffer);
      }
    } catch {
      // 忽略日志行过滤异常
    }
  }
}

export function migratorSnapshotSourceDatabases({ srcDbPath, mode, archivedSrcDbPath, dstDbPath }) {
  withReadOnlySqliteDb(srcDbPath, (srcDb) => {
    if (mode === 'move' && archivedSrcDbPath) {
      const escapedArchive = archivedSrcDbPath.replace(/'/g, "''");
      srcDb.exec(`VACUUM INTO '${escapedArchive}'`);
    }
    const escapedDst = dstDbPath.replace(/'/g, "''");
    srcDb.exec(`VACUUM INTO '${escapedDst}'`);
  });
}

export function migratorRemoveMovedSourceArtifacts({ srcDbPath, srcRoot, srcCid, srcAnnCheck }) {
  rmSync(srcDbPath, { force: true });
  for (const suffix of ['.db-wal', '.db-shm', '.db-journal']) {
    const scCheck = resolveNoFollowFile(srcRoot, ['conversations', `${srcCid}${suffix}`]);
    if (scCheck.ok && scCheck.exists) {
      rmSync(scCheck.path, { force: true });
    }
  }
  if (srcAnnCheck.exists) {
    try {
      rmSync(srcAnnCheck.path, { force: true });
    } catch {
      // 忽略源注释清理失败
    }
  }
  // 移动模式下日志与运行产物已完整拷入目标端 brain/<newCid>，逐级防软链移除源端整个 .system_generated 与 scratch 明文目录
  for (const subSeg of ['.system_generated', 'scratch']) {
    const subCheck = resolveNoFollowPath(srcRoot, ['brain', srcCid, subSeg]);
    if (subCheck.ok && subCheck.exists) {
      try {
        rmSync(subCheck.path, { recursive: true, force: true });
      } catch {
        // 忽略源临时运行目录清理异常
      }
    }
  }
}

// ---------------------------------------------------------------------------
// target：备份、元数据改写、brain/注释与摘要提交
// ---------------------------------------------------------------------------

export function migratorBackupSummaryDb(targetSumDbPath, targetClientId, backupRoot) {
  if (!existsSync(targetSumDbPath)) return '';
  mkdirSync(backupRoot, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baseName = `conversation_summaries_${targetClientId}_${stamp}.db`;
  const dstPath = join(backupRoot, baseName);
  cpSync(targetSumDbPath, dstPath, { force: true });
  const walPath = `${targetSumDbPath}-wal`;
  if (existsSync(walPath)) {
    try {
      cpSync(walPath, `${dstPath}-wal`, { force: true });
    } catch {
      // 忽略瞬时 WAL 拷贝异常
    }
  }

  // 滚动清理超出上限的旧备份，防止磁盘无限增长
  try {
    const prefix = `conversation_summaries_${targetClientId}_`;
    const backupFiles = readdirSync(backupRoot)
      .filter((name) => name.startsWith(prefix) && name.endsWith('.db'))
      .sort()
      .reverse();
    for (const stale of backupFiles.slice(MIGRATOR_MAX_BACKUPS)) {
      const staleDb = join(backupRoot, stale);
      try {
        rmSync(staleDb, { force: true });
        rmSync(`${staleDb}-wal`, { force: true });
      } catch {
        // 忽略旧备份删除异常
      }
    }
  } catch {
    // 忽略备份目录列举异常
  }

  return dstPath;
}

function migratorBuildWorkspaceSubmessage(rawUri, targetClientId) {
  if (!rawUri) return Buffer.alloc(0);
  if (targetClientId === 'cli') {
    return Buffer.concat([encodeProtoStringField(1, rawUri), encodeProtoStringField(3, '')]);
  }
  return Buffer.concat([encodeProtoStringField(1, rawUri), encodeProtoStringField(2, rawUri)]);
}

function migratorBuildSummaryMetaBlob(
  sourceMetaBlob,
  { newCid, targetClientId, targetProjectId, rawUri, encodedUri }
) {
  const wsBytes = migratorBuildWorkspaceSubmessage(rawUri, targetClientId);
  const primaryUri = targetClientId === 'cli' ? rawUri : encodedUri;
  const replacements = new Map([
    [1, wsBytes.length > 0 ? encodeProtoBytesField(1, wsBytes) : null],
    [6, encodeProtoStringField(6, newCid)],
    [7, primaryUri ? encodeProtoStringField(7, primaryUri) : null],
    [15, null], // 摘要中的 trajectoryMetadata 不必携带庞大实验配置块
    [18, encodeProtoStringField(18, targetProjectId)],
  ]);
  if (sourceMetaBlob && sourceMetaBlob.byteLength > 0) {
    return patchProtoMessageFields(sourceMetaBlob, replacements);
  }
  const parts = [];
  if (wsBytes.length > 0) parts.push(encodeProtoBytesField(1, wsBytes));
  parts.push(encodeProtoStringField(6, newCid));
  if (primaryUri) parts.push(encodeProtoStringField(7, primaryUri));
  parts.push(encodeProtoStringField(18, targetProjectId));
  return Buffer.concat(parts);
}

/**
 * 在「完整迁移」模式下，仅定向改写单步 `metadata` 中的 `sourceTrajectoryStepInfo`（`fn 20`）
 * 的 `cascadeId`（`fn 4`）及 `trajectoryId`（`fn 1`），绝不触碰工具参数路径或外部父会话 ID。
 *
 * @param {Uint8Array | Buffer} rawBlob
 * @param {{ srcCid: string, newCid: string, srcTid?: string, newTid?: string }} ids
 * @returns {Buffer | null} 若无需改写则返回 `null`
 */
function migratorPatchStepMetadataOwnership(rawBlob, { srcCid, newCid, srcTid = '', newTid = '' }) {
  const u8 = toUint8Array(rawBlob);
  if (!u8 || u8.byteLength === 0) return null;
  const buf = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
  const hasCid = srcCid && buf.includes(srcCid);
  const hasTid = srcTid && newTid && buf.includes(srcTid);
  if (!hasCid && !hasTid) return null;

  const topFields = splitProtoRawFields(buf);
  const fn20 = topFields.find((f) => f.fn === 20 && f.wt === 2);
  if (!fn20) return null;

  const subFields = splitProtoRawFields(fn20.payload);
  const subReplacements = new Map();
  for (const sf of subFields) {
    if (sf.fn === 4 && sf.wt === 2 && srcCid) {
      if (sf.payload.toString('utf8').trim().toLowerCase() === srcCid) {
        subReplacements.set(4, encodeProtoStringField(4, newCid));
      }
    } else if (sf.fn === 1 && sf.wt === 2 && srcTid && newTid) {
      if (sf.payload.toString('utf8').trim().toLowerCase() === srcTid) {
        subReplacements.set(1, encodeProtoStringField(1, newTid));
      }
    }
  }
  if (subReplacements.size === 0) return null;

  const patchedSub = patchProtoMessageFields(fn20.payload, subReplacements);
  return patchProtoMessageFields(buf, new Map([[20, encodeProtoBytesField(20, patchedSub)]]));
}

/**
 * 在「完整迁移」模式下，仅定向改写 `gen_metadata.data` 中 `chatModel`（`fn 1`）的 `extraMeta`
 * 重复映射字段（`fn 20`）里 `cascade_id` / `root_cascade_id` 等于 `srcCid` 的值，保留其余全部字段和提示词原文。
 *
 * @param {Uint8Array | Buffer} rawBlob
 * @param {string} srcCid
 * @param {string} newCid
 * @returns {Buffer | null} 若无需改写则返回 `null`
 */
function migratorPatchGenMetadataOwnership(rawBlob, srcCid, newCid) {
  const u8 = toUint8Array(rawBlob);
  if (!u8 || u8.byteLength === 0 || !srcCid) return null;
  const buf = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
  if (!buf.includes(srcCid)) return null;

  const topFields = splitProtoRawFields(buf);
  let topChanged = false;
  const rebuiltTop = [];

  for (const field of topFields) {
    if (field.fn === 1 && field.wt === 2 && field.payload.includes(srcCid)) {
      const chatFields = splitProtoRawFields(field.payload);
      let chatChanged = false;
      const rebuiltChat = [];
      for (const cf of chatFields) {
        if (cf.fn === 20 && cf.wt === 2 && cf.payload.includes(srcCid)) {
          const kvFields = splitProtoRawFields(cf.payload);
          const keyField = kvFields.find((item) => item.fn === 1 && item.wt === 2);
          const valField = kvFields.find((item) => item.fn === 2 && item.wt === 2);
          const keyStr = keyField ? keyField.payload.toString('utf8').trim() : '';
          const valStr = valField ? valField.payload.toString('utf8').trim().toLowerCase() : '';
          if (
            (keyStr === 'cascade_id' || keyStr === 'root_cascade_id') &&
            valStr === srcCid
          ) {
            const patchedEntry = patchProtoMessageFields(
              cf.payload,
              new Map([[2, encodeProtoStringField(2, newCid)]])
            );
            rebuiltChat.push(encodeProtoBytesField(20, patchedEntry));
            chatChanged = true;
            continue;
          }
        }
        rebuiltChat.push(cf.raw);
      }
      if (chatChanged) {
        rebuiltTop.push(encodeProtoBytesField(1, Buffer.concat(rebuiltChat)));
        topChanged = true;
        continue;
      }
    }
    rebuiltTop.push(field.raw);
  }

  return topChanged ? Buffer.concat(rebuiltTop) : null;
}

export function migratorBuildPatchedRawSummary({
  sourceRawSummary,
  sourceMetaBlob,
  newCid,
  newTid,
  title,
  stepCount,
  nowMs,
  createdMs,
  lastUserInputMs,
  lastUserInputStepIndex,
  trajectoryType,
  targetClientId,
  targetProjectId,
  rawUri,
  encodedUri,
}) {
  const wsBytes = migratorBuildWorkspaceSubmessage(rawUri, targetClientId);
  const nowTsBytes = encodeProtoTimestamp(nowMs);
  const annSub = Buffer.concat([
    encodeProtoStringField(1, title),
    ...(targetClientId === 'desktop' ? [encodeProtoBytesField(7, nowTsBytes)] : []),
  ]);

  if (sourceRawSummary && sourceRawSummary.byteLength > 0) {
    const rawFields = splitProtoRawFields(sourceRawSummary);
    const fn17 = rawFields.find((f) => f.fn === 17 && f.wt === 2);
    const patchedFn17 = migratorBuildSummaryMetaBlob(fn17?.payload || sourceMetaBlob, {
      newCid,
      targetClientId,
      targetProjectId,
      rawUri,
      encodedUri,
    });
    return patchProtoMessageFields(
      sourceRawSummary,
      new Map([
        [1, encodeProtoStringField(1, title)],
        [2, encodeProtoVarintField(2, stepCount)],
        [3, encodeProtoBytesField(3, nowTsBytes)],
        [4, encodeProtoStringField(4, newTid)],
        [5, encodeProtoVarintField(5, 1)], // CASCADE_RUN_STATUS_IDLE
        [9, wsBytes.length > 0 ? encodeProtoBytesField(9, wsBytes) : null],
        [15, encodeProtoBytesField(15, annSub)],
        [17, encodeProtoBytesField(17, patchedFn17)],
        [20, null], // 清除来源覆盖标记，交由目标端原生识别
        [21, null], // 清除未空闲标志
        [23, null], // 清除终止标志
        [26, null], // 清除运行中附加状态标志
      ])
    );
  }

  // 源端不含 conversation_summaries.db（如旧版 antigravity-ide）时从实体库元数据合成标准 raw_summary
  const createdTsBytes = encodeProtoTimestamp(createdMs || nowMs);
  const lastUiTsBytes = encodeProtoTimestamp(lastUserInputMs || nowMs);
  const synthMeta = migratorBuildSummaryMetaBlob(sourceMetaBlob, {
    newCid,
    targetClientId,
    targetProjectId,
    rawUri,
    encodedUri,
  });
  const parts = [
    encodeProtoStringField(1, title),
    encodeProtoVarintField(2, stepCount),
    encodeProtoBytesField(3, nowTsBytes),
    encodeProtoStringField(4, newTid),
    encodeProtoVarintField(5, 1),
    encodeProtoBytesField(7, createdTsBytes),
  ];
  if (wsBytes.length > 0) {
    parts.push(encodeProtoBytesField(9, wsBytes));
  }
  parts.push(
    encodeProtoBytesField(10, lastUiTsBytes),
    encodeProtoBytesField(15, annSub),
    ...(lastUserInputStepIndex >= 0 ? [encodeProtoVarintField(16, lastUserInputStepIndex)] : []),
    encodeProtoBytesField(17, synthMeta),
    encodeProtoVarintField(22, trajectoryType || 4),
    encodeProtoVarintField(28, 4)
  );
  return Buffer.concat(parts);
}

export function migratorCleanupTargetArtifacts({ dstDbPath, dstAnnPath, dstBrainDir, removeBrain = true }) {
  for (const cleanupPath of [dstDbPath, `${dstDbPath}-wal`, `${dstDbPath}-shm`, dstAnnPath]) {
    try {
      if (cleanupPath && existsSync(cleanupPath)) rmSync(cleanupPath, { force: true });
    } catch {
      // 忽略清理异常
    }
  }
  if (removeBrain && dstBrainDir) {
    try {
      if (existsSync(dstBrainDir)) rmSync(dstBrainDir, { recursive: true, force: true });
    } catch {
      // 忽略目录清理异常
    }
  }
}

export function migratorRewriteTargetDatabase({
  dstDbPath,
  newTid,
  newCid,
  dstDef,
  rawUri,
  encodedUri,
  resolvedProjectId,
  mode,
  srcCid,
}) {
  let sourceMetaBlob = null;
  withWritableSqliteDb(dstDbPath, (dstDb) => {
    const origMeta = dstDb.prepare('SELECT trajectory_id FROM trajectory_meta LIMIT 1').get();
    const srcTid = String(origMeta?.trajectory_id || '').trim().toLowerCase();

    dstDb.exec('BEGIN IMMEDIATE');
    try {
      dstDb
        .prepare('UPDATE trajectory_meta SET trajectory_id = ?, cascade_id = ?, source = ?')
        .run(newTid, newCid, dstDef.trajectorySourceNum);

      const metaRow = dstDb
        .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1")
        .get();
      if (metaRow?.data) {
        sourceMetaBlob = Buffer.from(metaRow.data);
        const wsBytes = migratorBuildWorkspaceSubmessage(rawUri, dstDef.id);
        const primaryMetaUri = dstDef.id === 'cli' ? rawUri : encodedUri;
        const metaReplacements = new Map([
          [1, wsBytes.length > 0 ? encodeProtoBytesField(1, wsBytes) : null],
          [6, encodeProtoStringField(6, newCid)],
          [7, primaryMetaUri ? encodeProtoStringField(7, primaryMetaUri) : null],
          [18, encodeProtoStringField(18, resolvedProjectId)],
        ]);
        const patchedMeta = patchProtoMessageFields(sourceMetaBlob, metaReplacements);
        dstDb
          .prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'")
          .run(patchedMeta);
      }

      if (mode === 'move') {
        try {
          const stepRows = dstDb
            .prepare('SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL')
            .all();
          const updStep = dstDb.prepare('UPDATE steps SET metadata = ? WHERE idx = ?');
          for (const row of stepRows || []) {
            const patched = migratorPatchStepMetadataOwnership(row.metadata, {
              srcCid,
              newCid,
              srcTid,
              newTid,
            });
            if (patched) {
              updStep.run(patched, row.idx);
            }
          }
        } catch {
          // 兼容不含 steps 表的最小结构
        }

        try {
          const genRows = dstDb
            .prepare('SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL')
            .all();
          const updGen = dstDb.prepare('UPDATE gen_metadata SET data = ?, size = ? WHERE idx = ?');
          for (const row of genRows || []) {
            const patched = migratorPatchGenMetadataOwnership(row.data, srcCid, newCid);
            if (patched) {
              updGen.run(patched, patched.length, row.idx);
            }
          }
        } catch {
          // 兼容不含 gen_metadata 表的最小结构
        }
      }

      dstDb.exec('COMMIT');
    } catch (txErr) {
      try {
        dstDb.exec('ROLLBACK');
      } catch {
        // 忽略回滚异常
      }
      throw txErr;
    }
  });
  return sourceMetaBlob;
}

export function migratorCopyTargetBrainAndAnnotation({
  srcBrainCheck,
  dstBrainDir,
  mode,
  dstDef,
  finalTitle,
  itemNowMs,
  dstAnnPath,
}) {
  const srcBrainDir = srcBrainCheck.path;
  if (srcBrainCheck.exists && srcBrainCheck.stat?.isDirectory()) {
    cpSync(srcBrainDir, dstBrainDir, {
      recursive: true,
      force: true,
      filter: (srcPath) => {
        try {
          if (lstatSync(srcPath).isSymbolicLink()) return false;
        } catch {
          return false;
        }
        if (mode === 'clone') {
          const leaf = basename(srcPath);
          return leaf !== '.system_generated' && leaf !== 'scratch';
        }
        return true;
      },
    });
  }

  // 4. 写入 annotations/<newCid>.pbtxt，保障标题立即可见
  const escapedTitle = migratorEscapePbtxtString(finalTitle);
  const annContent =
    dstDef.id === 'desktop'
      ? `title:"${escapedTitle}" last_user_view_time:{seconds:${Math.floor(itemNowMs / 1000)} nanos:0}\n`
      : `title:"${escapedTitle}"\n`;
  writeFileSync(dstAnnPath, annContent, 'utf8');
}

export function migratorInsertTargetSummaries({ dstSumDbPath, pendingSummaryInserts }) {
  withWritableSqliteDb(dstSumDbPath, (dstSumDb) => {
    const tableCols = new Set(
      (dstSumDb.prepare('PRAGMA table_info(conversation_summaries)').all() || []).map((c) =>
        String(c?.name || '').trim().toLowerCase()
      )
    );
    const allColBuilders = [
      ['conversation_id', (it) => it.newCid],
      ['title', (it) => it.title],
      ['preview', (it) => it.title],
      ['step_count', (it) => it.stepCount],
      ['last_modified_time', (it) => it.nowSql],
      ['workspace_uris', (it) => it.workspaceUrisCol],
      ['status', () => 'CASCADE_RUN_STATUS_IDLE'],
      ['source', () => ''],
      ['project_id', (it) => it.projectId],
      ['agent_name', () => ''],
      ['parent_conversation_id', () => ''],
      ['nesting_depth', () => 0],
      ['battle_id', () => ''],
      ['winning_conversation_id', () => ''],
      ['not_fully_idle', () => 0],
      ['killed', () => 0],
      ['last_user_input_time', (it) => it.lastUserInputSql],
      ['last_user_input_step_index', (it) => it.lastUserInputStepIndex],
      ['app_data_dir', (it) => it.appDataDir],
      ['raw_summary', (it) => it.patchedRawSummary],
      ['group_id', () => ''],
    ];
    const activeBuilders =
      tableCols.size > 0
        ? allColBuilders.filter(([col]) => tableCols.has(col))
        : allColBuilders;
    const colSql = activeBuilders.map(([col]) => col).join(', ');
    const placeholdersSql = activeBuilders.map(() => '?').join(', ');
    const insertStmt = dstSumDb.prepare(
      `INSERT OR REPLACE INTO conversation_summaries (${colSql}) VALUES (${placeholdersSql})`
    );
    dstSumDb.exec('BEGIN IMMEDIATE');
    try {
      for (const item of pendingSummaryInserts) {
        insertStmt.run(...activeBuilders.map(([, getVal]) => getVal(item)));
      }
      dstSumDb.exec('COMMIT');
    } catch (txErr) {
      try {
        dstSumDb.exec('ROLLBACK');
      } catch {
        // 忽略回滚异常
      }
      throw txErr;
    }
  });
}
