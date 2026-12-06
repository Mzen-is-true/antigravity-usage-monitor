/**
 * @fileoverview 本地 Antigravity 三端会话存储共享安全底座 (`layout.mjs`)。
 *
 * 为会话扫描、清理与迁移提供单一事实来源（进程守卫和产物保护分别位于 `processes.mjs` / `artifacts.mjs`）：
 * 1. 统一三端注册表（Desktop App `antigravity`、CLI `antigravity-cli`、旧版 IDE `antigravity-ide`）；
 * 2. 严格 36 位 UUID 校验与逐级 `lstatSync` 不跟随符号链接的路径安全原语；
 * 3. 跨平台按客户端进程守卫（运行中客户端保守阻断删除，无法枚举时安全失败）；
 * 4. 统一嵌套子代理 / 旁路提问 vs `/fork` 独立会话判定；
 * 5. 存储产物/索引/全量存活 ID 采集及跨端迁移归档保护检测。
 */

import { DATA_DIR } from '../../core/environment.mjs';
import {
  decodeWorkspaceFileUriToPath,
  parseWorkspaceDisplayLabel,
  parseWorkspaceUrisColumn,
} from '../../../shared/workspace-uri.mjs';
import { getAntigravityDesktopAppDataDir } from '../../core/paths.mjs';
import { homedir } from 'node:os';
import {
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { lstatSync, opendirSync, readdirSync } from 'node:fs';
import { normalizeSqliteIsoTime } from '../../storage/sqlite/client.mjs';
import { parseIsoMs } from '../../metrics/measurement.mjs';
import { readProtoVarint, splitProtoRawFields } from '../../storage/proto-wire.mjs';

export const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SESSION_CLIENT_DEFS = Object.freeze([
  Object.freeze({
    id: 'desktop',
    dirName: 'antigravity',
    appDataDir: 'antigravity',
    trajectorySourceNum: 1,
    allowTarget: true,
    summaryProtoFile: 'agyhub_summaries_proto.pb',
    isDesktopProto: true,
    hasHistoryJsonl: false,
    hasAppStorage: true,
  }),
  Object.freeze({
    id: 'cli',
    dirName: 'antigravity-cli',
    appDataDir: 'antigravity-cli',
    trajectorySourceNum: 17,
    allowTarget: true,
    summaryProtoFile: 'jetbox_summaries_proto.pb',
    isDesktopProto: false,
    hasHistoryJsonl: true,
    hasAppStorage: false,
  }),
  Object.freeze({
    id: 'ide_legacy',
    dirName: 'antigravity-ide',
    appDataDir: 'antigravity-ide',
    trajectorySourceNum: 1,
    allowTarget: false,
    summaryProtoFile: 'agyhub_summaries_proto.pb',
    isDesktopProto: true,
    hasHistoryJsonl: false,
    hasAppStorage: false,
  }),
]);

export const MIGRATION_OUTSIDE_PROJECT_ID = 'outside-of-project';
export const MIGRATION_CLI_PROJECT_ID = 'default-cli-project';

/**
 * 从桌面端 `conversation_summaries` 映射表提取可供跨端迁移绑定的项目列表（与 `sessions/scan` / `sessions/migration/catalog` 共用）。
 *
 * @param {Map<string, object>} summaryMap
 * @returns {Array<object>}
 */
export function extractDesktopProjectsFromSummaryMap(summaryMap) {
  const byProjectId = new Map();
  if (summaryMap && typeof summaryMap.values === 'function') {
    for (const row of summaryMap.values()) {
      const source = String(row?.source || '').trim();
      const projectId = String(row?.project_id || '').trim();
      if (source === 'CORTEX_TRAJECTORY_SOURCE_CLI') continue;
      if (
        !projectId ||
        projectId === MIGRATION_CLI_PROJECT_ID ||
        projectId === MIGRATION_OUTSIDE_PROJECT_ID
      ) {
        continue;
      }
      const uris = parseWorkspaceUrisColumn(row?.workspace_uris);
      const primaryUri = uris[0] || '';
      const lastModifiedMs = parseIsoMs(normalizeSqliteIsoTime(row?.last_modified_time)) || 0;
      const prev = byProjectId.get(projectId);
      if (!prev) {
        const { name, displayPath } = parseWorkspaceDisplayLabel(primaryUri);
        byProjectId.set(projectId, {
          projectId,
          name: name || projectId.slice(0, 8),
          workspaceUri: primaryUri,
          workspacePath: displayPath,
          conversationCount: 1,
          lastModifiedMs,
        });
      } else {
        prev.conversationCount += 1;
        if (lastModifiedMs > prev.lastModifiedMs) {
          prev.lastModifiedMs = lastModifiedMs;
          if (primaryUri) {
            const { name, displayPath } = parseWorkspaceDisplayLabel(primaryUri);
            prev.workspaceUri = primaryUri;
            prev.workspacePath = displayPath;
            if (name) prev.name = name;
          }
        }
      }
    }
  }
  const sorted = [...byProjectId.values()].sort(
    (a, b) => b.lastModifiedMs - a.lastModifiedMs || b.conversationCount - a.conversationCount
  );
  sorted.push({
    projectId: MIGRATION_OUTSIDE_PROJECT_ID,
    name: '',
    workspaceUri: '',
    workspacePath: '',
    conversationCount: 0,
    lastModifiedMs: 0,
    isOutsideProject: true,
  });
  return sorted;
}

export function getSessionClientDef(clientId) {
  const id = String(clientId || '').trim().toLowerCase();
  return SESSION_CLIENT_DEFS.find((item) => item.id === id) || null;
}

export function isValidSessionUuid(rawId) {
  return typeof rawId === 'string' && SESSION_UUID_RE.test(rawId.trim());
}

export function normalizeSessionUuid(rawId) {
  const str = String(rawId || '').trim().toLowerCase();
  return SESSION_UUID_RE.test(str) ? str : '';
}

export function resolveGeminiDir(explicitGeminiDir) {
  const override = String(explicitGeminiDir || '').trim();
  if (override) return resolve(override);
  const envDir = String(process.env.ANTIGRAVITY_GEMINI_DIR || '').trim();
  return resolve(envDir || join(homedir(), '.gemini'));
}

export function resolveMigrationBackupRoot(explicitBackupDir, explicitGeminiDir = '') {
  const override = String(explicitBackupDir || '').trim();
  if (override) return resolve(override);
  const geminiOverride = String(explicitGeminiDir || '').trim();
  if (geminiOverride) {
    return resolve(join(geminiOverride, '.um-session-migration-backups'));
  }
  return resolve(join(DATA_DIR, 'session-migration-backups'));
}

export function resolveScopedTrajectoryCacheStore(options = {}, fallbackGetter = null) {
  if (options && options.cacheStore !== undefined) {
    return options.cacheStore;
  }
  if (options && String(options.geminiDir || '').trim()) {
    return null;
  }
  return typeof fallbackGetter === 'function' ? fallbackGetter() : null;
}

export function resolveClientRoot(clientId, explicitGeminiDir) {
  const def = typeof clientId === 'object' && clientId ? clientId : getSessionClientDef(clientId);
  if (!def) return '';
  return join(resolveGeminiDir(explicitGeminiDir), def.dirName);
}

/**
 * 解析 Antigravity Desktop 的 Electron 应用数据目录（承载 `app_storage.json`、`Cache`、`Code Cache`）。
 * 当显式指定了隔离的 `explicitGeminiDir` 而未显式传入 `explicitAppDataDir` 时返回空串，绝不越界触碰宿主真实目录。
 *
 * @param {{
 *   platform?: string,
 *   homeDir?: string,
 *   appDataEnv?: string,
 *   xdgConfigHome?: string,
 *   explicitAppDataDir?: string,
 *   explicitGeminiDir?: string,
 * }} [options={}]
 * @returns {string}
 */
export function resolveElectronAppDataDir({
  platform = process.platform,
  homeDir = homedir(),
  appDataEnv = process.env.APPDATA || '',
  xdgConfigHome = process.env.XDG_CONFIG_HOME || '',
  explicitAppDataDir = '',
  explicitGeminiDir = '',
} = {}) {
  const override = String(explicitAppDataDir || '').trim();
  if (override) return resolve(override);
  if (String(explicitGeminiDir || '').trim()) {
    return '';
  }
  const dir = getAntigravityDesktopAppDataDir({
    platform,
    homeDir,
    env: { APPDATA: appDataEnv, XDG_CONFIG_HOME: xdgConfigHome },
  });
  return dir ? resolve(dir) : '';
}

// ---------------------------------------------------------------------------
// 符号链接与路径穿越防护原语
// ---------------------------------------------------------------------------

/**
 * 判断候选路径是否严格位于受控根目录之内（支持 Windows 大小写不敏感匹配）。
 *
 * @param {string} candidatePath
 * @param {string} rootPath
 * @param {string} [platform=process.platform]
 * @returns {boolean}
 */
export function isPathInsideRoot(candidatePath, rootPath, platform = process.platform) {
  const absCand = resolve(String(candidatePath || ''));
  const absRoot = resolve(String(rootPath || ''));
  if (!absCand || !absRoot) return false;
  const cmpCand = platform === 'win32' ? absCand.toLowerCase() : absCand;
  const cmpRoot = platform === 'win32' ? absRoot.toLowerCase() : absRoot;
  if (cmpCand === cmpRoot) return true;
  const rel = relative(cmpRoot, cmpCand);
  return Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * 在给定根目录下逐级校验相对路径段，严禁路径穿越、空段与任意一级符号链接。
 * 注意：仅对 `rootDir` 自身及内部各级 `segments` 执行 `lstatSync`，避免在 macOS `/var -> /private/var`
 * 临时目录祖先软链下误报。
 *
 * @param {string} rootDir
 * @param {string[]} relSegments
 * @returns {{ ok: boolean, path: string, exists: boolean, stat: import('node:fs').Stats | null, error?: string }}
 */
export function resolveNoFollowPath(rootDir, relSegments = []) {
  const absRoot = resolve(String(rootDir || ''));
  if (!absRoot) {
    return { ok: false, path: '', exists: false, stat: null, error: 'invalid_root' };
  }
  try {
    const rootStat = lstatSync(absRoot);
    if (rootStat.isSymbolicLink()) {
      return { ok: false, path: absRoot, exists: true, stat: rootStat, error: 'symlink_not_allowed' };
    }
    if (!rootStat.isDirectory()) {
      return { ok: false, path: absRoot, exists: true, stat: rootStat, error: 'root_not_directory' };
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: false, path: absRoot, exists: false, stat: null, error: 'root_missing' };
    }
    return { ok: false, path: absRoot, exists: false, stat: null, error: err?.message || 'lstat_failed' };
  }

  let current = absRoot;
  let lastStat = null;
  let exists = true;

  for (const rawSeg of relSegments) {
    const seg = String(rawSeg ?? '');
    if (
      !seg ||
      seg === '.' ||
      seg === '..' ||
      seg.includes('/') ||
      seg.includes('\\') ||
      seg.includes('\0')
    ) {
      return { ok: false, path: '', exists: false, stat: null, error: 'invalid_path_segment' };
    }
    const next = join(current, seg);
    if (!isPathInsideRoot(next, absRoot)) {
      return { ok: false, path: '', exists: false, stat: null, error: 'path_escape' };
    }
    if (exists) {
      try {
        const st = lstatSync(next);
        if (st.isSymbolicLink()) {
          return { ok: false, path: next, exists: true, stat: st, error: 'symlink_not_allowed' };
        }
        lastStat = st;
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          exists = false;
          lastStat = null;
        } else {
          return { ok: false, path: next, exists: false, stat: null, error: err?.message || 'lstat_failed' };
        }
      }
    }
    current = next;
  }

  return { ok: true, path: current, exists, stat: lastStat };
}

/**
 * 逐级校验不跟随符号链接的普通文件路径（存在时必须为常规文件，非目录、非符号链接）。
 *
 * @param {string} rootDir
 * @param {string[]} relSegments
 * @returns {{ ok: boolean, path: string, exists: boolean, stat: import('node:fs').Stats | null, error?: string }}
 */
export function resolveNoFollowFile(rootDir, relSegments = []) {
  const res = resolveNoFollowPath(rootDir, relSegments);
  if (!res.ok) return res;
  if (res.exists && res.stat && !res.stat.isFile()) {
    return { ok: false, path: res.path, exists: true, stat: res.stat, error: 'not_a_regular_file' };
  }
  return res;
}

// ---------------------------------------------------------------------------
// 统一根会话 / 嵌套子代理 / /fork 判定
// ---------------------------------------------------------------------------

export function decodeMetaBlobLight(rawBlob) {
  const fields = splitProtoRawFields(rawBlob);
  let workspaceUri = '';
  let projectId = '';
  let parentConversationId = '';
  let rootConversationId = '';
  let nestingDepth = 0;
  let hasSubagentSpec = false;
  let createdMs = 0;
  for (const field of fields) {
    if (field.fn === 7 && field.wt === 2 && !workspaceUri) {
      workspaceUri = field.payload.toString('utf8').trim();
    } else if (field.fn === 1 && field.wt === 2 && !workspaceUri) {
      const wsFields = splitProtoRawFields(field.payload);
      const fn1 = wsFields.find((item) => item.fn === 1 && item.wt === 2);
      if (fn1) workspaceUri = fn1.payload.toString('utf8').trim();
    } else if (field.fn === 18 && field.wt === 2) {
      projectId = field.payload.toString('utf8').trim();
    } else if (field.fn === 5 && field.wt === 2) {
      parentConversationId = field.payload.toString('utf8').trim().toLowerCase();
    } else if (field.fn === 6 && field.wt === 2) {
      rootConversationId = field.payload.toString('utf8').trim().toLowerCase();
    } else if (field.fn === 8 && field.wt === 2 && field.payload.length > 0) {
      const specFields = splitProtoRawFields(field.payload);
      if (
        specFields.some(
          (sf) =>
            (sf.fn === 1 || sf.fn === 2) &&
            sf.wt === 2 &&
            sf.payload.toString('utf8').trim().length > 0
        )
      ) {
        hasSubagentSpec = true;
      }
    } else if (field.fn === 17 && field.wt === 0) {
      const st = { off: 0 };
      const depth = Number(BigInt.asIntN(32, readProtoVarint(field.payload, st, field.payload.length)));
      if (Number.isFinite(depth) && depth > 0) nestingDepth = depth;
    } else if (field.fn === 2 && field.wt === 2 && !createdMs) {
      const tsFields = splitProtoRawFields(field.payload);
      const secField = tsFields.find((item) => item.fn === 1 && item.wt === 0);
      if (secField) {
        const st = { off: 0 };
        const sec = Number(BigInt.asIntN(64, readProtoVarint(secField.payload, st, secField.payload.length)));
        if (Number.isFinite(sec) && sec > 0) createdMs = sec * 1000;
      }
    }
  }
  return {
    workspaceUri,
    projectId,
    parentConversationId,
    rootConversationId,
    nestingDepth,
    hasSubagentSpec,
    createdMs,
  };
}

/**
 * 判断实体 `.db` 轻量元数据是否属于嵌套子代理或旁路提问。
 * 注意：`/fork` 会话虽带有 `parentConversationId`，但 `nestingDepth === 0` 且无子代理标记，
 * 属于独立一等根会话，此处返回 `false`。
 *
 * @param {object | null | undefined} dbLight
 * @returns {boolean}
 */
export function isDbLightSubagent(dbLight) {
  if (!dbLight) return false;
  return Boolean(
    dbLight.trajectoryType === 22 ||
      dbLight.sourceNum === 16 ||
      Number(dbLight.nestingDepth || 0) > 0 ||
      dbLight.hasSubagentSpec
  );
}

/**
 * 将 `workspace_uris` 条目安全解析为本机绝对目录路径；严格拒绝 `vscode-remote://` 等远程协议及 `.` / `..` 相对路径。
 *
 * @param {unknown} rawWorkspaceUri
 * @returns {string}
 */
export function resolveLocalWorkspaceProjectDir(rawWorkspaceUri) {
  const raw = String(rawWorkspaceUri || '').trim();
  if (!raw) return '';
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) &&
    !/^file:\/\//i.test(raw) &&
    !/^[a-zA-Z]:[\\/]/.test(raw)
  ) {
    return '';
  }
  const decoded = decodeWorkspaceFileUriToPath(raw);
  if (!decoded || decoded.startsWith('//')) return '';
  if (!/^[a-zA-Z]:\//.test(decoded) && !decoded.startsWith('/')) {
    return '';
  }
  return decoded;
}

/**
 * 动态探测 `conversation_parents` 表中的父会话列名（生产库为 `parent_id`，兼容旧测试 `parent_conversation_id`）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {'parent_id' | 'parent_conversation_id' | ''}
 */
export function resolveConversationParentsColumn(db) {
  try {
    const cols = db.prepare('PRAGMA table_info(conversation_parents)').all();
    if (!Array.isArray(cols) || cols.length === 0) return '';
    const names = new Set(cols.map((c) => String(c?.name || '').trim().toLowerCase()));
    if (names.has('parent_id')) return 'parent_id';
    if (names.has('parent_conversation_id')) return 'parent_conversation_id';
  } catch {
    // 表不存在或不可读
  }
  return '';
}

/**
 * 读取 `conversation_summaries.db` 中 `conversation_parents` 表的 `childCid -> parentCid` 映射。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {Map<string, string>}
 */
export function readConversationParentsMap(db) {
  const map = new Map();
  const parentCol = resolveConversationParentsColumn(db);
  if (!parentCol) return map;
  try {
    const rows = db.prepare(`SELECT conversation_id, ${parentCol} AS parent_val FROM conversation_parents`).all();
    for (const row of rows || []) {
      const cid = normalizeSessionUuid(row?.conversation_id);
      const pid = normalizeSessionUuid(row?.parent_val);
      if (cid && pid && cid !== pid) {
        map.set(cid, pid);
      }
    }
  } catch {
    // 忽略查询异常
  }
  return map;
}

/**
 * 从 `conversation_parents` 表中删除与目标会话集合关联的父子记录（自适应 `parent_id` / `parent_conversation_id`）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Iterable<string>} targetIds
 */
export function deleteConversationParentsByIds(db, targetIds) {
  const parentCol = resolveConversationParentsColumn(db);
  if (!parentCol) return;
  const stmt = db.prepare(
    `DELETE FROM conversation_parents WHERE conversation_id = ? OR ${parentCol} = ?`
  );
  for (const rawId of targetIds || []) {
    const cid = normalizeSessionUuid(rawId);
    if (cid) {
      stmt.run(cid, cid);
    }
  }
}

/**
 * 单遍轻量提取 `conversation_summaries` 行的子代理/旁路提问判定、父级/根级 UUID 及旁路提问子会话列表。
 *
 * @param {object | null | undefined} summary
 * @returns {{
 *   isSubagent: boolean,
 *   nestingDepth: number,
 *   parentConversationId: string,
 *   rootConversationId: string,
 *   forkParentId: string,
 *   sideQuestionChildren: string[],
 * }}
 */
export function decodeSummaryRelationsLight(summary) {
  if (!summary || typeof summary !== 'object') {
    return {
      isSubagent: false,
      nestingDepth: 0,
      parentConversationId: '',
      rootConversationId: '',
      forkParentId: '',
      sideQuestionChildren: [],
    };
  }
  const sqlParentId = normalizeSessionUuid(summary.parent_conversation_id);
  const sqlDepth = Math.max(0, Number(summary.nesting_depth || 0));
  const sourceStr = String(summary.source || '').trim();

  let trajectoryType = 0;
  let sourceNum = 0;
  let forkParentId = '';
  let metaParentId = '';
  let metaRootId = '';
  let metaDepth = 0;
  let hasSubagentSpec = false;
  const sideQuestionChildren = [];

  if (summary.raw_summary) {
    const rawFields = splitProtoRawFields(summary.raw_summary);
    for (const f of rawFields) {
      if (f.fn === 22 && f.wt === 0) {
        const st = { off: 0 };
        trajectoryType = Number(BigInt.asUintN(32, readProtoVarint(f.payload, st, f.payload.length)));
      } else if (f.fn === 20 && f.wt === 0) {
        const st = { off: 0 };
        sourceNum = Number(BigInt.asUintN(32, readProtoVarint(f.payload, st, f.payload.length)));
      } else if (f.fn === 24 && f.wt === 2) {
        forkParentId = normalizeSessionUuid(f.payload.toString('utf8'));
      } else if (f.fn === 17 && f.wt === 2) {
        const sumMeta = decodeMetaBlobLight(f.payload);
        metaParentId = normalizeSessionUuid(sumMeta.parentConversationId);
        metaRootId = normalizeSessionUuid(sumMeta.rootConversationId);
        metaDepth = Math.max(metaDepth, Number(sumMeta.nestingDepth || 0));
        if (sumMeta.hasSubagentSpec) hasSubagentSpec = true;
      } else if (f.fn === 15 && f.wt === 2 && f.payload.length > 0) {
        const annFields = splitProtoRawFields(f.payload);
        for (const af of annFields) {
          if (af.fn === 17 && af.wt === 2) {
            const sqId = normalizeSessionUuid(af.payload.toString('utf8'));
            if (sqId) sideQuestionChildren.push(sqId);
          } else if (af.fn === 18 && af.wt === 2 && af.payload.length > 0) {
            const entryFields = splitProtoRawFields(af.payload);
            const kField = entryFields.find((ef) => ef.fn === 1 && ef.wt === 2);
            if (kField) {
              const sqId = normalizeSessionUuid(kField.payload.toString('utf8'));
              if (sqId) sideQuestionChildren.push(sqId);
            }
          }
        }
      }
    }
  }

  const nestingDepth = Math.max(sqlDepth, metaDepth);
  const isSubagent = Boolean(
    nestingDepth > 0 ||
      sourceStr === 'CORTEX_TRAJECTORY_SOURCE_SUBAGENT' ||
      trajectoryType === 22 ||
      sourceNum === 16 ||
      hasSubagentSpec
  );
  const parentConversationId = sqlParentId || metaParentId || forkParentId || '';

  return {
    isSubagent,
    nestingDepth,
    parentConversationId,
    rootConversationId: metaRootId,
    forkParentId,
    sideQuestionChildren,
  };
}

/**
 * 判断 `conversation_summaries.db` 摘要行是否属于嵌套子代理或旁路提问（放行 `/fork`）。
 *
 * @param {object | null | undefined} summary
 * @returns {boolean}
 */
export function isSummarySubagent(summary) {
  return Boolean(summary && decodeSummaryRelationsLight(summary).isSubagent);
}

/**
 * 判断是否属于 `/fork` 派生独立会话（具有父会话 ID，但非嵌套子代理且 `nestingDepth === 0`）。
 *
 * @param {{ parentConversationId?: string, nestingDepth?: number, isSubagent?: boolean }} info
 * @returns {boolean}
 */
export function isForkSession({ parentConversationId = '', nestingDepth = 0, isSubagent = false } = {}) {
  return Boolean(String(parentConversationId || '').trim() && !isSubagent && Number(nestingDepth || 0) === 0);
}


const DEFAULT_MAX_DIR_WALK_DEPTH = 12;
const DEFAULT_MAX_DIR_WALK_ENTRIES = 20000;

/**
 * 递归统计已校验目录树内所有常规文件的真实磁盘占用字节数：
 * - 使用显式栈迭代，避免深层目录递归爆栈；
 * - 逐项以 `dirent.isSymbolicLink()` + `lstatSync` 双重拦截符号链接与 NTFS 联接点，永不跟随软链；
 * - 对最大深度与最大遍历条目数做安全上界，防止畸形目录树拖死扫描。
 *
 * @param {string} rootDir
 * @param {{ maxDepth?: number, maxEntries?: number, onFile?: (path: string, stat: import('node:fs').Stats) => void }} [options={}]
 * @returns {{ sizeBytes: number, truncated: boolean }}
 */
export function sumVerifiedDirTreeBytes(rootDir, options) {
  const walk = walkVerifiedDirBytes(rootDir, options);
  let result = walk.next();
  while (!result.done) result = walk.next();
  return result.value;
}

/**
 * 可协作让出（每 128 项 yield 一次）的已校验目录树体积遍历生成器。
 * 每次让出恢复后通过 `generation` 重新校验祖先链，防止遍历暂停期间目录被替换为符号链接。
 *
 * @param {string} rootDir
 * @param {{ maxDepth?: number, maxEntries?: number, onFile?: (path: string, stat: import('node:fs').Stats) => void }} [options={}]
 */
export function* walkVerifiedDirBytes(
  rootDir,
  { maxDepth = DEFAULT_MAX_DIR_WALK_DEPTH, maxEntries = DEFAULT_MAX_DIR_WALK_ENTRIES, onFile } = {}
) {
  const cleanRoot = String(rootDir || '').trim();
  if (!cleanRoot) return { sizeBytes: 0, truncated: false };
  try {
    const rootStat = lstatSync(cleanRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { sizeBytes: 0, truncated: false };
    }
  } catch (error) {
    return { sizeBytes: 0, truncated: error?.code !== 'ENOENT' };
  }

  const depthLimit = Math.max(0, Number(maxDepth) || 0);
  const entryLimit = Math.max(1, Number(maxEntries) || DEFAULT_MAX_DIR_WALK_ENTRIES);
  let generation = 0;
  const stack = [{ dirPath: cleanRoot, depth: 0, generation }];
  function stillVerifiedDirectory(dirPath) {
    const rel = relative(cleanRoot, dirPath);
    const check = resolveNoFollowPath(cleanRoot, rel ? rel.split(sep) : []);
    return check.ok && check.exists && (!rel || check.stat?.isDirectory());
  }
  let sizeBytes = 0;
  let visitedEntries = 0;
  let truncated = false;

  while (stack.length > 0) {
    const frame = stack.pop();
    const { dirPath, depth } = frame;
    if (frame.generation !== generation && !stillVerifiedDirectory(dirPath)) {
      truncated = true;
      continue;
    }
    let directory;
    try {
      directory = opendirSync(dirPath, { bufferSize: 64 });
      let entry;
      while ((entry = directory.readSync())) {
        if (visitedEntries >= entryLimit) {
          truncated = true;
          return { sizeBytes, truncated };
        }
        visitedEntries += 1;
        if (visitedEntries % 128 === 0) {
          yield;
          generation += 1;
          // 暂停期间被入队的目录可能被替换为软链，恢复前重新校验整条祖先链
          if (!stillVerifiedDirectory(dirPath)) {
            truncated = true;
            break;
          }
        }
        if (!entry || entry.isSymbolicLink()) continue;
        const name = String(entry.name || '');
        if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) {
          continue;
        }
        const childPath = join(dirPath, name);
        let st = null;
        try {
          st = lstatSync(childPath);
        } catch (error) {
          if (error?.code !== 'ENOENT') truncated = true;
          continue;
        }
        if (!st || st.isSymbolicLink()) continue;
        if (st.isFile()) {
          sizeBytes += Number(st.size || 0);
          onFile?.(childPath, st);
        } else if (st.isDirectory()) {
          if (depth < depthLimit) {
            stack.push({ dirPath: childPath, depth: depth + 1, generation });
          } else {
            truncated = true;
          }
        }
      }
    } catch {
      truncated = true;
    } finally {
      directory?.closeSync();
    }
  }

  return { sizeBytes, truncated };
}
