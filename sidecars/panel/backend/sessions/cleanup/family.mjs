/** @fileoverview 父子、旁问、摘要关系和 BFS 级联目标展开。 */

import {
  decodeMetaBlobLight,
  decodeSummaryRelationsLight,
  isDbLightSubagent,
  normalizeSessionUuid,
  readConversationParentsMap,
  resolveNoFollowFile,
  resolveNoFollowPath,
} from '../storage/layout.mjs';
import { readdirSync } from 'node:fs';
import { withReadOnlySqliteDb } from '../../storage/sqlite/client.mjs';

// ---------------------------------------------------------------------------
// 级联子代理收集（严禁包含 /fork）
// ---------------------------------------------------------------------------

/**
 * 收集给定存储中，属于 `rootIds` 的同源嵌套子代理与旁路提问（递归级联，但绝不包含 `/fork`）。
 *
 * @param {string} clientRoot
 * @param {Set<string>} rootIds
 * @returns {{ expandedIds: Set<string>, cascadeSubagentIds: string[] }}
 */
export function expandStoreCascadeTargets(clientRoot, rootIds) {
  const expanded = new Set();
  for (const id of rootIds || []) {
    const norm = normalizeSessionUuid(id);
    if (norm) expanded.add(norm);
  }
  if (!clientRoot || expanded.size === 0) {
    return { expandedIds: expanded, cascadeSubagentIds: [] };
  }

  // 构建 parentId -> childId[]（仅限嵌套子代理 / 旁路提问，绝不包含 nesting_depth === 0 的 /fork）
  const childrenByParent = new Map();
  const addEdge = (parentId, childId) => {
    const p = normalizeSessionUuid(parentId);
    const c = normalizeSessionUuid(childId);
    if (!p || !c || p === c) return;
    if (!childrenByParent.has(p)) childrenByParent.set(p, new Set());
    childrenByParent.get(p).add(c);
  };

  const inspectConvDbIsSubagent = (cid) => {
    const dbFile = resolveNoFollowFile(clientRoot, ['conversations', `${cid}.db`]);
    if (!dbFile.ok || !dbFile.exists) return false;
    try {
      return Boolean(
        withReadOnlySqliteDb(dbFile.path, (cdb) => {
          let trajectoryType = 0;
          let sourceNum = 0;
          try {
            const mr = cdb.prepare('SELECT trajectory_type, source FROM trajectory_meta LIMIT 1').get();
            trajectoryType = Number(mr?.trajectory_type || 0);
            sourceNum = Number(mr?.source || 0);
          } catch {
            // ignore
          }
          let metaInfo = { nestingDepth: 0, hasSubagentSpec: false };
          try {
            const br = cdb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1").get();
            if (br?.data) metaInfo = decodeMetaBlobLight(br.data);
          } catch {
            // ignore
          }
          return isDbLightSubagent({ trajectoryType, sourceNum, ...metaInfo });
        })
      );
    } catch {
      return false;
    }
  };

  const sumRelById = new Map();
  const sumCheck = resolveNoFollowFile(clientRoot, ['conversation_summaries.db']);
  if (sumCheck.ok && sumCheck.exists) {
    try {
      withReadOnlySqliteDb(sumCheck.path, (db) => {
        let rows = [];
        try {
          rows = db
            .prepare(
              'SELECT conversation_id, parent_conversation_id, nesting_depth, source, raw_summary FROM conversation_summaries'
            )
            .all();
        } catch {
          try {
            rows = db
              .prepare(
                'SELECT conversation_id, parent_conversation_id, nesting_depth FROM conversation_summaries'
              )
              .all();
          } catch {
            rows = [];
          }
        }
        for (const row of rows || []) {
          const cid = normalizeSessionUuid(row?.conversation_id);
          if (!cid) continue;
          sumRelById.set(cid, decodeSummaryRelationsLight(row));
        }

        const isChildCascadeEligible = (cid) => {
          const rel = sumRelById.get(cid);
          if (rel) return rel.isSubagent;
          return inspectConvDbIsSubagent(cid);
        };

        for (const [cid, rel] of sumRelById.entries()) {
          if (rel.isSubagent) {
            const pid =
              rel.parentConversationId ||
              (rel.rootConversationId && rel.rootConversationId !== cid ? rel.rootConversationId : '');
            if (pid) addEdge(pid, cid);
          }
          for (const sqId of rel.sideQuestionChildren) {
            if (isChildCascadeEligible(sqId)) {
              addEdge(cid, sqId);
            }
          }
        }

        // conversation_parents（生产列名 parent_id，兼容 parent_conversation_id）同样必须校验非 /fork
        const parentMap = readConversationParentsMap(db);
        for (const [cid, pid] of parentMap.entries()) {
          if (isChildCascadeEligible(cid)) {
            addEdge(pid, cid);
          }
        }
      });
    } catch {
      // 忽略只读异常
    }
  }

  // 补充扫描未写入 conversation_summaries.db（或旧版无摘要库）的 conversations/*.db，找出孤立/脱机嵌套子代理关系
  const convCheck = resolveNoFollowPath(clientRoot, ['conversations']);
  if (convCheck.ok && convCheck.exists && convCheck.stat?.isDirectory()) {
    try {
      for (const name of readdirSync(convCheck.path)) {
        if (!name.toLowerCase().endsWith('.db')) continue;
        const cid = normalizeSessionUuid(name.slice(0, -3));
        if (!cid || sumRelById.has(cid)) continue;
        const dbFile = resolveNoFollowFile(clientRoot, ['conversations', name]);
        if (!dbFile.ok || !dbFile.exists) continue;
        try {
          withReadOnlySqliteDb(dbFile.path, (cdb) => {
            let trajectoryType = 0;
            let sourceNum = 0;
            try {
              const mr = cdb.prepare('SELECT trajectory_type, source FROM trajectory_meta LIMIT 1').get();
              trajectoryType = Number(mr?.trajectory_type || 0);
              sourceNum = Number(mr?.source || 0);
            } catch {
              // ignore
            }
            const br = cdb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1").get();
            if (!br?.data) return;
            const metaInfo = decodeMetaBlobLight(br.data);
            if (isDbLightSubagent({ trajectoryType, sourceNum, ...metaInfo })) {
              if (metaInfo.parentConversationId) {
                addEdge(metaInfo.parentConversationId, cid);
              } else if (metaInfo.rootConversationId && metaInfo.rootConversationId !== cid) {
                addEdge(metaInfo.rootConversationId, cid);
              }
            }
          });
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  const cascadeSubagentIds = [];
  const queue = Array.from(expanded);
  while (queue.length > 0) {
    const cur = queue.shift();
    const children = childrenByParent.get(cur);
    if (!children) continue;
    for (const childId of children) {
      if (expanded.has(childId)) continue;
      expanded.add(childId);
      cascadeSubagentIds.push(childId);
      queue.push(childId);
    }
  }

  return { expandedIds: expanded, cascadeSubagentIds };
}
