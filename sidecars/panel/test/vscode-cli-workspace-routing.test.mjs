/**
 * @fileoverview Issue #108 回归测试：
 * 1. 本地 VS Code 工作区路径规范化（macOS `/private`、软链、拒绝远程 URI 与 `.code-workspace`）；
 * 2. `findConversationIdByWorkspaceInRoot` 摘要优先 + 运行态优先 + 排除子代理/旁路提问 + FTS 兜底；
 * 3. VS Code 桥接目标分类与无活跃聊天 webview 时的本地 `agy` CLI 工作区自动匹配及端点隔离；
 * 4. 顶部胶囊 `lastKnownTokPerSec` 防闪烁兜底；
 * 5. CLI statusLine 窄终端优先裁右侧附属文字与全新空会话防串台。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import { getNodeSqliteDatabaseSync } from '../backend/storage/sqlite/client.mjs';
import {
  canonicalizePathForWorkspaceMatch,
  findConversationIdByWorkspaceInRoot,
} from '../backend/storage/sqlite/native-summary.mjs';
import {
  buildIdeClassifyExpression,
} from '../backend/bridge/page-scripts.mjs';
import {
  classifyWindowTargetEndpoint,
} from '../backend/bridge/targets.mjs';
import {
  registerClassifiedEndpoints,
} from '../backend/bridge/window-rpc.mjs';
import {
  createWindowOverlayPass,
} from '../backend/bridge/overlay-sync.mjs';
import {
  isExplicitEmptyStdinSession,
  resolveCliLocalSessionMetrics,
} from '../backend/cli/local-session.mjs';
import {
  buildMergedCliCapsuleContext,
} from '../backend/cli/statusline.mjs';
import {
  formatCliStatusLineCapsule,
} from '../backend/cli/render.mjs';
import {
  findLastValidStepTokPerSec,
} from '../backend/telemetry/steps.mjs';
import {
  isLocalWorkspaceUriOrPath,
  normalizePathForWorkspaceMatch,
} from '../shared/workspace-uri.mjs';
import { LOCAL_ENDPOINT_ID } from '../shared/window-bridge-protocol.mjs';
import { buildCapsuleSlotContext } from '../src/components/widgets/CapsuleBarWidget.js';

function stripAnsi(str) {
  return String(str || '').replace(/\x1b\[[0-9;]*m/g, '');
}

test('workspace-uri and canonicalizePathForWorkspaceMatch normalize macOS /private, symlinks, and reject remote URIs', () => {
  assert.equal(isLocalWorkspaceUriOrPath('file:///Users/dev/project'), true);
  assert.equal(isLocalWorkspaceUriOrPath('C:\\Users\\dev\\project'), true);
  assert.equal(isLocalWorkspaceUriOrPath('/tmp/demo'), true);

  assert.equal(isLocalWorkspaceUriOrPath('vscode-remote://ssh-remote+prod/home/dev/app'), false);
  assert.equal(isLocalWorkspaceUriOrPath('vscode-remote://wsl+Ubuntu/home/dev/app'), false);
  assert.equal(isLocalWorkspaceUriOrPath('vscode-vfs://github/org/repo'), false);
  assert.equal(isLocalWorkspaceUriOrPath('https://example.com/repo'), false);
  assert.equal(isLocalWorkspaceUriOrPath('ssh-remote+prod'), false);
  assert.equal(isLocalWorkspaceUriOrPath('wsl+Ubuntu'), false);
  assert.equal(isLocalWorkspaceUriOrPath('dev-container+abc'), false);
  assert.equal(isLocalWorkspaceUriOrPath('file:///Users/dev/app.code-workspace'), false);
  assert.equal(isLocalWorkspaceUriOrPath('C:\\Users\\dev\\app.code-workspace'), false);

  assert.equal(
    normalizePathForWorkspaceMatch('file:///private/tmp/work-a/', 'darwin'),
    '/tmp/work-a'
  );
  assert.equal(
    normalizePathForWorkspaceMatch('/private/var/folders/abc/repo', 'darwin'),
    '/var/folders/abc/repo'
  );
  assert.equal(
    normalizePathForWorkspaceMatch('/private/etc/conf', 'darwin'),
    '/etc/conf'
  );
  // 非系统软链前缀不应误删
  assert.equal(
    normalizePathForWorkspaceMatch('/private/custom/repo', 'darwin'),
    '/private/custom/repo'
  );
  // 非 macOS 平台不剥离 /private
  assert.equal(
    normalizePathForWorkspaceMatch('/private/tmp/work-a', 'linux'),
    '/private/tmp/work-a'
  );
  // Windows 路径大小写折叠
  assert.equal(
    normalizePathForWorkspaceMatch('file:///C:/Users/Dev/MyRepo/', 'win32'),
    'c:/users/dev/myrepo'
  );

  const fakeRealpath = (p) => {
    if (p === '/Users/dev/link-repo') return '/private/var/real/repo';
    return p;
  };
  assert.equal(
    canonicalizePathForWorkspaceMatch('file:///Users/dev/link-repo', {
      platform: 'darwin',
      realpathSyncFn: fakeRealpath,
    }),
    '/var/real/repo'
  );
  assert.equal(
    canonicalizePathForWorkspaceMatch('vscode-remote://ssh-remote+box/Users/dev/link-repo', {
      platform: 'darwin',
      realpathSyncFn: fakeRealpath,
    }),
    ''
  );
});

test('findConversationIdByWorkspaceInRoot prioritizes running root, excludes subagents/sideQuestions, and falls back to FTS', () => {
  const DatabaseSync = getNodeSqliteDatabaseSync();
  assert.ok(DatabaseSync, 'node:sqlite DatabaseSync must be available');

  const tmpRoot = mkdtempSync(join(tmpdir(), 'um-ws-match-'));
  const cliRoot = join(tmpRoot, 'antigravity-cli');
  const convDir = join(cliRoot, 'conversations');
  mkdirSync(convDir, { recursive: true });

  const cidRunning = '11111111-1111-4111-8111-111111111111';
  const cidNewerIdle = '22222222-2222-4222-8222-222222222222';
  const cidSubagent = '33333333-3333-4333-8333-333333333333';
  const cidSideQ = '44444444-4444-4444-8444-444444444444';
  const cidNoFile = '55555555-5555-4555-8555-555555555555';
  const cidOtherWs = '66666666-6666-4666-8666-666666666666';
  const cidFtsOnly = '77777777-7777-4777-8777-777777777777';

  for (const cid of [cidRunning, cidNewerIdle, cidSubagent, cidSideQ, cidOtherWs, cidFtsOnly]) {
    writeFileSync(join(convDir, `${cid}.db`), '');
  }

  const nowMs = Date.parse('2026-12-06T12:00:00.000Z');
  const dbPath = join(cliRoot, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        status TEXT,
        source TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        agent_name TEXT,
        not_fully_idle INTEGER,
        killed INTEGER,
        step_count INTEGER,
        last_modified_time TEXT,
        app_data_dir TEXT,
        workspace_uris TEXT,
        raw_summary BLOB
      );
      CREATE TABLE conversation_parents (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT
      );
      CREATE TABLE conversations_fts (
        conversation_id TEXT,
        workspace TEXT,
        last_modified_time INTEGER,
        chunk_index INTEGER
      );
    `);

    const ins = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, status, source, parent_conversation_id,
        nesting_depth, agent_name, not_fully_idle, killed, step_count,
        last_modified_time, app_data_dir, workspace_uris, raw_summary
      ) VALUES (?, ?, '', ?, 'CORTEX_TRAJECTORY_SOURCE_CLI', ?, 0, '', 0, 0, 5, ?, 'antigravity-cli', ?, NULL)
    `);

    // 1. 同工作区运行中根会话（3 分钟前更新，比 IDLE 更早但应优先命中）
    ins.run(
      cidRunning,
      'Running Root',
      'CASCADE_RUN_STATUS_RUNNING',
      '',
      '2026-12-06T11:57:00.000Z',
      JSON.stringify(['file:///private/tmp/my-repo'])
    );
    // 2. 同工作区更新的 IDLE 根会话（1 分钟前更新）
    ins.run(
      cidNewerIdle,
      'Newer Idle Root',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      '2026-12-06T11:59:00.000Z',
      JSON.stringify(['file:///tmp/my-repo'])
    );
    // 3. 同工作区更新的 RUNNING 子代理（应排除）
    ins.run(
      cidSubagent,
      'Subagent',
      'CASCADE_RUN_STATUS_RUNNING',
      cidRunning,
      '2026-12-06T11:59:50.000Z',
      JSON.stringify(['file:///tmp/my-repo'])
    );
    // 4. 同工作区更新的 RUNNING sideQuestion（经 conversation_parents 标记，应排除）
    ins.run(
      cidSideQ,
      'Side Question',
      'CASCADE_RUN_STATUS_RUNNING',
      '',
      '2026-12-06T11:59:55.000Z',
      JSON.stringify(['file:///tmp/my-repo'])
    );
    db.prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)').run(
      cidSideQ,
      cidRunning
    );
    // 5. 同工作区更新但缺失本地 .db/.pb 文件（requireConversationFile: true 时应跳过）
    ins.run(
      cidNoFile,
      'Missing File',
      'CASCADE_RUN_STATUS_RUNNING',
      '',
      '2026-12-06T11:59:59.000Z',
      JSON.stringify(['file:///tmp/my-repo'])
    );
    // 6. 其他工作区
    ins.run(
      cidOtherWs,
      'Other Workspace',
      'CASCADE_RUN_STATUS_RUNNING',
      '',
      '2026-12-06T11:59:59.000Z',
      JSON.stringify(['file:///tmp/other-repo'])
    );
    // 7. 摘要表未填 workspace_uris，仅存于 conversations_fts
    ins.run(
      cidFtsOnly,
      'FTS Only',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      '2026-12-06T11:58:00.000Z',
      ''
    );
    db.prepare(
      'INSERT INTO conversations_fts (conversation_id, workspace, last_modified_time, chunk_index) VALUES (?, ?, ?, -1)'
    ).run(cidFtsOnly, '/private/var/fts-repo', 1796558280000000000n);
  } finally {
    db.close();
  }

  try {
    // 优先命中同工作区近 10 分钟内 RUNNING 的根会话（并验证 macOS /private/tmp 与 /tmp 等价）
    assert.equal(
      findConversationIdByWorkspaceInRoot(cliRoot, 'file:///tmp/my-repo', {
        nowMs,
        platform: 'darwin',
        realpathSyncFn: (p) => p,
      }),
      cidRunning
    );

    // 若 RUNNING 超过 10 分钟（已过期），则回落到同工作区最新的根会话
    assert.equal(
      findConversationIdByWorkspaceInRoot(cliRoot, 'file:///tmp/my-repo', {
        nowMs: nowMs + 15 * 60 * 1000,
        platform: 'darwin',
        realpathSyncFn: (p) => p,
      }),
      cidNewerIdle
    );

    // 不强制要求本地文件时可命中最新无文件记录
    assert.equal(
      findConversationIdByWorkspaceInRoot(cliRoot, 'file:///tmp/my-repo', {
        nowMs,
        requireConversationFile: false,
        platform: 'darwin',
        realpathSyncFn: (p) => p,
      }),
      cidNoFile
    );

    // 摘要表缺少 workspace_uris 时回退到 conversations_fts（含软链与 macOS /private 规范化）
    assert.equal(
      findConversationIdByWorkspaceInRoot(cliRoot, 'file:///Users/dev/fts-link', {
        nowMs,
        platform: 'darwin',
        realpathSyncFn: (p) => (p === '/Users/dev/fts-link' ? '/var/fts-repo' : p),
      }),
      cidFtsOnly
    );

    // 远程 URI 一律返回空
    assert.equal(
      findConversationIdByWorkspaceInRoot(cliRoot, 'vscode-remote://ssh-remote+host/tmp/my-repo', {
        nowMs,
        platform: 'darwin',
        realpathSyncFn: (p) => p,
      }),
      ''
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('VS Code bridge classification exposes ideFolderUri and overlay-sync falls back to local CLI workspace safely', async () => {
  // 0. 验证 buildIdeClassifyExpression 能正确提取现代 VS Code 的 workspace.uri（含中文百分号编码路径与无 _formatted 降级）
  const classifyExpr = buildIdeClassifyExpression('null');
  const winChineseProbe = runInNewContext(classifyExpr, {
    window: {
      vscode: {
        context: {
          configuration: () => ({
            remoteAuthority: '',
            workspace: {
              id: '0fd2fc92',
              uri: {
                scheme: 'file',
                authority: '',
                path: '/f:/免费区',
                _formatted: 'file:///f%3A/%E5%85%8D%E8%B4%B9%E5%8C%BA',
                _fsPath: 'f:\\免费区',
              },
            },
          }),
        },
      },
    },
    document: { title: '免费区 - Visual Studio Code' },
  });
  assert.equal(winChineseProbe.ideFolderUri, 'file:///f%3A/%E5%85%8D%E8%B4%B9%E5%8C%BA');
  assert.equal(
    normalizePathForWorkspaceMatch(winChineseProbe.ideFolderUri, 'win32'),
    normalizePathForWorkspaceMatch('file:///F:/%E5%85%8D%E8%B4%B9%E5%8C%BA', 'win32')
  );

  const remoteUriProbe = runInNewContext(classifyExpr, {
    window: {
      vscode: {
        context: {
          configuration: () => ({
            remoteAuthority: 'ssh-remote+prod',
            workspace: {
              uri: {
                scheme: 'vscode-remote',
                authority: 'ssh-remote+prod',
                path: '/home/dev/app',
              },
            },
          }),
        },
      },
    },
    document: { title: 'app [SSH: prod] - Visual Studio Code' },
  });
  assert.equal(remoteUriProbe.ideFolderUri, 'vscode-remote://ssh-remote+prod/home/dev/app');
  assert.equal(remoteUriProbe.ideRemoteAuthority, 'ssh-remote+prod');

  const localVsCodeUrl =
    'vscode-file://vscode-app/Applications/Visual%20Studio%20Code.app/Contents/Resources/app/out/vs/code/electron-browser/workbench/workbench.html';
  const localTarget = {
    isIdeWorkbench: true,
    isVsCodeHost: true,
    vsCodeVariant: 'stable',
    url: localVsCodeUrl,
    title: 'my-repo - Visual Studio Code',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/local-1',
    ideChatTargets: [],
  };

  const localCls = classifyWindowTargetEndpoint({
    target: localTarget,
    probedInfo: { ideFolderUri: 'file:///Users/dev/my-repo' },
    defaultHubOrigin: 'http://127.0.0.1:42100',
    enableRemoteSsh: true,
  });
  assert.equal(localCls.isRemote, false);
  assert.equal(localCls.ideFolderUri, 'file:///Users/dev/my-repo');

  const devContainerTarget = {
    isIdeWorkbench: true,
    isVsCodeHost: true,
    vsCodeVariant: 'stable',
    url: localVsCodeUrl,
    title: 'my-repo [Dev Container: node] - Visual Studio Code',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/dc-1',
    ideChatTargets: [],
  };
  const devContainerCls = classifyWindowTargetEndpoint({
    target: devContainerTarget,
    probedInfo: {
      ideRemoteAuthority: 'dev-container+7b2270617468223a222f617070227d',
      ideFolderUri: 'vscode-remote://dev-container+7b2270617468223a222f617070227d/workspace',
    },
    defaultHubOrigin: 'http://127.0.0.1:42100',
    enableRemoteSsh: true,
  });
  assert.equal(devContainerCls.isRemote, false);
  assert.equal(devContainerCls.isNonSshRemote, true);

  registerClassifiedEndpoints({
    attachmentState: {},
    ideSshGroupsByHostKey: new Map(),
    ideSshCoordinator: { disposeHost: () => {} },
    classifiedTargets: [
      { target: localTarget, wsUrl: localTarget.webSocketDebuggerUrl, cls: localCls, disabledSshRemote: false },
      { target: devContainerTarget, wsUrl: devContainerTarget.webSocketDebuggerUrl, cls: devContainerCls, disabledSshRemote: false },
    ],
    probedByWsUrl: new Map(),
    defaultHubPort: 42100,
    localHubInfo: null,
    localVsCodeSupport: {
      hasLocalExt: false,
      hasLocalExtByVariant: { stable: false, insiders: false },
      hasLocalCliPlugin: true,
    },
    activeRemoteWsUrls: new Set(),
  });
  assert.equal(localTarget.ideFolderUri, 'file:///Users/dev/my-repo');
  assert.equal(localTarget.isNonSshRemote, false);
  assert.equal(localTarget.forceTopbarMode, true);
  assert.equal(localTarget.skipOverlayInjection, false);
  assert.equal(devContainerTarget.isNonSshRemote, true);
  assert.equal(devContainerTarget.skipOverlayInjection, true);

  // 验证 overlay-sync 在无活跃聊天会话时回退到本地 CLI 工作区会话，且保持 LOCAL_ENDPOINT_ID
  const cliMatchedCid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const activeChatCid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const evaluatedCalls = [];
  const fallbackQueries = [];

  const pass = createWindowOverlayPass({
    attachmentState: { hadInjectedTargets: false, hadRouteWatchers: false },
    injectedChatFrameWsUrls: new Set(),
    targetInjectBackoffMap: new Map(),
    INJECT_BACKOFF_STEPS_MS: [1000],
    evaluateOnTarget: async (wsUrl, expr) => {
      evaluatedCalls.push({ wsUrl, expr });
      if (wsUrl.includes('/chat/idle')) {
        return { result: { result: { value: { routeCascadeId: '' } } } };
      }
      if (wsUrl.includes('/chat/active')) {
        return { result: { result: { value: { routeCascadeId: activeChatCid } } } };
      }
      if (String(expr).includes('bundleVersion')) {
        return {
          result: {
            result: {
              value: {
                alive: true,
                bundleVersion: 'v-test',
                bridgePort: 20878,
                hasToken: true,
                endpointId: 'remote:vscode-local-127.0.0.1-53000',
                endpointLabel: '',
                isVsCodeHost: true,
                forceTopbarMode: false,
                hostRouteCascadeId: '',
              },
            },
          },
        };
      }
      return { result: { result: { value: true } } };
    },
    evaluateScriptOnTarget: async () => ({ result: { result: { value: true } } }),
    invokeApiHandler: async () => ({}),
    executeRpcBatch: async () => [],
    deliverRpcResultsToTarget: async () => {},
    readAssetFn: () => '',
    onVersionDrift: null,
    platform: 'darwin',
    cdpTimeoutMs: 1000,
    forceReinject: false,
    bundleVersion: 'v-test',
    port: 20878,
    token: 'tok-test',
    mountMode: 'dual',
    vsCodeMountMode: 'dual',
    enabled: true,
    disposeSingleTarget: async () => {},
    resolveLocalCliWorkspaceRouteId: (folderUri) => {
      fallbackQueries.push(folderUri);
      return cliMatchedCid;
    },
  });

  // Case 1: 本地 VS Code 窗口仅有空闲聊天子视图（routeCascadeId === ''），
  // 应触发本地 CLI 兜底，且重绑 endpointId 为 local（不被空闲 chat.endpointId 覆盖）
  const idleChatWindow = {
    isIdeWorkbench: true,
    isVsCodeHost: true,
    isRemoteEndpoint: false,
    isNonSshRemote: false,
    forceTopbarMode: false,
    endpointId: LOCAL_ENDPOINT_ID,
    ideFolderUri: 'file:///Users/dev/my-repo',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/win-idle-chat',
    ideChatTargets: [
      {
        webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/chat/idle',
        endpointId: 'remote:vscode-local-127.0.0.1-53000',
      },
    ],
  };

  // Case 2: 本地 VS Code 窗口已有活跃聊天会话，应优先使用活跃聊天 routeId，不查 CLI 兜底
  const activeChatWindow = {
    isIdeWorkbench: true,
    isVsCodeHost: true,
    isRemoteEndpoint: false,
    isNonSshRemote: false,
    forceTopbarMode: false,
    endpointId: LOCAL_ENDPOINT_ID,
    ideFolderUri: 'file:///Users/dev/active-chat-repo',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/win-active-chat',
    ideChatTargets: [
      {
        webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/chat/active',
        endpointId: 'remote:vscode-local-127.0.0.1-53000',
      },
    ],
  };

  // Case 3: Remote-SSH 窗口即使无聊天会话也绝不查本地 CLI 工作区
  const remoteWindow = {
    isIdeWorkbench: true,
    isVsCodeHost: true,
    isRemoteEndpoint: true,
    isNonSshRemote: false,
    forceTopbarMode: true,
    endpointId: 'remote:ssh-prod',
    endpointLabel: 'prod',
    ideFolderUri: 'file:///Users/dev/remote-should-not-query',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/win-remote',
    ideChatTargets: [],
  };

  await pass.syncTargets([idleChatWindow, activeChatWindow, remoteWindow]);

  assert.deepEqual(fallbackQueries, ['file:///Users/dev/my-repo']);

  const idleCalls = evaluatedCalls
    .filter((c) => c.wsUrl === idleChatWindow.webSocketDebuggerUrl)
    .map((c) => c.expr);
  assert.ok(
    idleCalls.some((e) => e.includes(cliMatchedCid)),
    'idle VS Code window must route overlay to local CLI workspace session'
  );
  assert.ok(
    idleCalls.some((e) => e.includes(`"${LOCAL_ENDPOINT_ID}"`) && !e.includes('remote:vscode-local-127.0.0.1-53000')),
    'local CLI workspace fallback must keep LOCAL_ENDPOINT_ID instead of idle chat endpointId'
  );

  const activeCalls = evaluatedCalls
    .filter((c) => c.wsUrl === activeChatWindow.webSocketDebuggerUrl)
    .map((c) => c.expr);
  assert.ok(
    activeCalls.some((e) => e.includes(activeChatCid)),
    'active chat webview must keep priority over local CLI fallback'
  );

  // 验证 vsCodeMountMode = 'composer' 也能与本地 CLI 顶栏自动共存：
  // 1) 无活跃聊天且命中本地 CLI 会话 -> 自动以 forceTopbarMode + dual 挂载顶栏并锁定该 CLI 会话；
  // 2) 无活跃聊天且未命中本地 CLI 会话 -> 卸载顶栏保持干净；
  // 3) 扩展聊天输入框已挂载（chatComposerActive）-> 卸载顶栏避免重复。
  const composerEvalCalls = [];
  const composerDisposed = [];
  const composerPass = createWindowOverlayPass({
    attachmentState: { hadInjectedTargets: false, hadRouteWatchers: false },
    injectedChatFrameWsUrls: new Set(),
    targetInjectBackoffMap: new Map(),
    INJECT_BACKOFF_STEPS_MS: [1000],
    evaluateOnTarget: async (wsUrl, expr) => {
      composerEvalCalls.push({ wsUrl, expr });
      if (wsUrl.includes('/chat/visible')) {
        return {
          result: {
            result: {
              value: {
                alive: true,
                visible: true,
                dockKind: 'composer',
                bundleVersion: 'v-test',
                bridgePort: 20878,
                hasToken: true,
                endpointId: LOCAL_ENDPOINT_ID,
                endpointLabel: '',
                isVsCodeHost: true,
                forceTopbarMode: false,
                hostRouteCascadeId: activeChatCid,
              },
            },
          },
        };
      }
      if (String(expr).includes('bundleVersion')) {
        return {
          result: {
            result: {
              value: {
                alive: true,
                visible: true,
                dockKind: 'topbar',
                bundleVersion: 'v-test',
                bridgePort: 20878,
                hasToken: true,
                endpointId: LOCAL_ENDPOINT_ID,
                endpointLabel: '',
                isVsCodeHost: true,
                forceTopbarMode: false,
                hostRouteCascadeId: '',
              },
            },
          },
        };
      }
      return { result: { result: { value: true } } };
    },
    evaluateScriptOnTarget: async () => ({ result: { result: { value: true } } }),
    invokeApiHandler: async () => ({}),
    executeRpcBatch: async () => [],
    deliverRpcResultsToTarget: async () => {},
    readAssetFn: () => '',
    onVersionDrift: null,
    platform: 'win32',
    cdpTimeoutMs: 1000,
    forceReinject: false,
    bundleVersion: 'v-test',
    port: 20878,
    token: 'tok-test',
    mountMode: 'dual',
    vsCodeMountMode: 'composer',
    enabled: true,
    disposeSingleTarget: async (wsUrl) => {
      composerDisposed.push(wsUrl);
    },
    resolveLocalCliWorkspaceRouteId: (folderUri) =>
      folderUri.includes('with-cli') ? cliMatchedCid : '',
  });

  const composerWithCliWin = {
    isIdeWorkbench: true,
    isVsCodeHost: true,
    isRemoteEndpoint: false,
    isNonSshRemote: false,
    forceTopbarMode: false,
    endpointId: LOCAL_ENDPOINT_ID,
    ideFolderUri: 'file:///F:/work/with-cli',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/composer-with-cli',
    ideChatTargets: [],
  };
  const composerNoCliWin = {
    isIdeWorkbench: true,
    isVsCodeHost: true,
    isRemoteEndpoint: false,
    isNonSshRemote: false,
    forceTopbarMode: false,
    endpointId: LOCAL_ENDPOINT_ID,
    ideFolderUri: 'file:///F:/work/no-cli',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/composer-no-cli',
    ideChatTargets: [],
  };
  const composerChatOpenWin = {
    isIdeWorkbench: true,
    isVsCodeHost: true,
    isRemoteEndpoint: false,
    isNonSshRemote: false,
    forceTopbarMode: false,
    endpointId: LOCAL_ENDPOINT_ID,
    ideFolderUri: 'file:///F:/work/with-cli',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/composer-chat-open',
    ideChatTargets: [
      {
        webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/chat/visible',
        cascadeId: activeChatCid,
        endpointId: LOCAL_ENDPOINT_ID,
      },
    ],
  };

  const composerRes = await composerPass.syncTargets([
    composerWithCliWin,
    composerNoCliWin,
    composerChatOpenWin,
  ]);
  assert.equal(composerRes.hasActiveVsCodeAttachment, true);
  assert.ok(
    !composerDisposed.includes(composerWithCliWin.webSocketDebuggerUrl),
    'composer mode must auto-mount topbar when local workspace matches a CLI session'
  );
  const composerCliCalls = composerEvalCalls
    .filter((c) => c.wsUrl === composerWithCliWin.webSocketDebuggerUrl)
    .map((c) => c.expr);
  assert.ok(
    composerCliCalls.some((e) => e.includes(cliMatchedCid)),
    'composer mode CLI topbar fallback must route to matched CLI session'
  );
  assert.ok(
    composerDisposed.includes(composerNoCliWin.webSocketDebuggerUrl),
    'composer mode must keep topbar clean when workspace has no CLI session'
  );
  assert.ok(
    composerDisposed.includes(composerChatOpenWin.webSocketDebuggerUrl),
    'composer mode must dispose topbar when extension chat composer is active'
  );
});

test('capsule TPS anti-flicker preserves lastKnownTokPerSec across tool/compaction/failed steps', () => {
  const steps = [
    { stepIndex: 0, tokPerSec: 42.5 },
    { stepIndex: 1, tokPerSec: 88.2, isCompactionStep: true },
    { stepIndex: 2, tokPerSec: 99.9, isImageGenStep: true },
    { stepIndex: 3, tokPerSec: 77.7, isReverted: true },
    { stepIndex: 4, tokPerSec: 66.6, isFailedAttemptStep: true },
    { stepIndex: 5, tokPerSec: null },
  ];
  assert.equal(findLastValidStepTokPerSec(steps), 42.5);
  assert.equal(findLastValidStepTokPerSec([{ stepIndex: 0, tokPerSec: null }]), null);

  // 最新步 tokPerSec 为 null 时，buildCapsuleSlotContext 回退到 lastKnownTokPerSec
  const slotWithLastKnown = buildCapsuleSlotContext(
    {
      activeConversation: {
        cascadeId: 'conv-1',
        stepCount: 6,
        usedPct: 24,
        latestTokPerSec: null,
        lastKnownTokPerSec: 42.5,
      },
      globalStats: {},
    },
    {},
    {}
  );
  assert.equal(slotWithLastKnown.tps, 42.5);

  // 未传 lastKnownTokPerSec 时也能从 recentSteps 跳过非法步回退
  const slotFromRecent = buildCapsuleSlotContext(
    {
      activeConversation: {
        cascadeId: 'conv-2',
        stepCount: 4,
        usedPct: 18,
        latestTokPerSec: null,
        recentSteps: [
          { stepIndex: 3, tokPerSec: null },
          { stepIndex: 2, tokPerSec: 120, isCompactionStep: true },
          { stepIndex: 1, tokPerSec: 53.8 },
        ],
      },
      globalStats: {},
    },
    {},
    {}
  );
  assert.equal(slotFromRecent.tps, 53.8);

  // 全新无速度步会话不凭空编造 TPS
  const slotFresh = buildCapsuleSlotContext(
    {
      activeConversation: {
        cascadeId: 'conv-fresh',
        stepCount: 0,
        usedPct: 0,
        latestTokPerSec: null,
        lastKnownTokPerSec: null,
        recentSteps: [],
      },
      globalStats: {},
    },
    {},
    {}
  );
  assert.equal(slotFresh.tps, null);
});

test('CLI statusLine narrow terminal drops right-side auxiliary text before shedding context/tps', () => {
  const rendered = formatCliStatusLineCapsule(
    {
      hasTelemetry: true,
      usedPct: 37,
      tps: 64.2,
      cost: 0.42,
      ttft: 1.8,
      quotaLabel: 'G',
      quotaPct: 85,
      quotaTone: 'ok',
      quotaPool: 'gemini',
    },
    {
      slots: ['context', 'tps', 'cost', 'quota'],
      terminalWidth: 48,
      language: 'zh-CN',
      color: false,
      cycleMode: 'Planning',
      modelDisplayName: 'Gemini 2.5 Pro Experimental Long Name',
      modelEffort: 'High',
    }
  );
  const plain = stripAnsi(rendered);
  assert.ok(plain.includes('37%'), `expected context percentage to survive narrow width, got: ${plain}`);
  assert.ok(plain.includes('64.2'), `expected tps to survive narrow width, got: ${plain}`);
  assert.ok(!plain.includes('Gemini 2.5 Pro'), `expected right-side model text to drop first, got: ${plain}`);
});

test('CLI statusLine guards fresh empty stdin sessions without breaking legacy stdin without context_window', () => {
  // 明确上报 used_percentage === 0 且无 conversation_id / token / cost -> 判定为空会话
  assert.equal(
    isExplicitEmptyStdinSession({
      cwd: '/tmp/my-repo',
      context_window: { used_percentage: 0, total_input_tokens: 0, total_output_tokens: 0 },
      cost: { total_usd: 0 },
    }),
    true
  );
  // 有显式 conversation_id -> 不是空会话
  assert.equal(
    isExplicitEmptyStdinSession({
      conversation_id: '11111111-1111-4111-8111-111111111111',
      context_window: { used_percentage: 0 },
    }),
    false
  );
  // 旧版 CLI 未上报 context_window -> 不误判为空会话
  assert.equal(isExplicitEmptyStdinSession({ cwd: '/tmp/my-repo' }), false);
  // 已有 token 或 used_percentage > 0 -> 不是空会话
  assert.equal(
    isExplicitEmptyStdinSession({
      context_window: { used_percentage: 0, total_input_tokens: 120 },
    }),
    false
  );
  assert.equal(
    isExplicitEmptyStdinSession({
      context_window: { used_percentage: 5 },
    }),
    false
  );

  // 端到端验证：即使磁盘已有旧会话与最新桌面快照，空会话也不串台，同时保留 runningCount / 配额
  const DatabaseSync = getNodeSqliteDatabaseSync();
  const tmpRoot = mkdtempSync(join(tmpdir(), 'um-cli-empty-'));
  const cliRoot = join(tmpRoot, 'antigravity-cli');
  const convDir = join(cliRoot, 'conversations');
  mkdirSync(convDir, { recursive: true });
  const oldCid = '99999999-9999-4999-8999-999999999999';
  writeFileSync(join(convDir, `${oldCid}.db`), '');

  const nowMs = Date.parse('2026-12-06T12:00:00.000Z');
  const sumDb = new DatabaseSync(join(cliRoot, 'conversation_summaries.db'));
  try {
    sumDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT,
        parent_conversation_id TEXT, agent_name TEXT, not_fully_idle INTEGER,
        killed INTEGER, step_count INTEGER, last_modified_time TEXT,
        app_data_dir TEXT, workspace_uris TEXT
      );
    `);
    sumDb
      .prepare(
        `INSERT INTO conversation_summaries VALUES (?, 'Old Session', 'CASCADE_RUN_STATUS_RUNNING', '', '', 0, 0, 12, '2026-12-06T11:59:00.000Z', 'antigravity-cli', ?)`
      )
      .run(oldCid, JSON.stringify(['file:///tmp/my-repo']));
  } finally {
    sumDb.close();
  }

  try {
    const localMetrics = resolveCliLocalSessionMetrics({
      stdinData: {
        cwd: '/tmp/my-repo',
        context_window: { used_percentage: 0, total_input_tokens: 0, total_output_tokens: 0 },
        cost: { total_usd: 0 },
      },
      cliRoot,
      nowMs,
    });
    assert.equal(localMetrics.found, false);
    assert.equal(localMetrics.isFreshEmptySession, true);
    assert.equal(localMetrics.runningRootCount, 1);

    const merged = buildMergedCliCapsuleContext({
      stdinData: {
        cwd: '/tmp/my-repo',
        model: { display_name: 'Gemini 2.5 Pro' },
        context_window: { used_percentage: 0, total_input_tokens: 0, total_output_tokens: 0 },
        cost: { total_usd: 0 },
      },
      localMetrics,
      snapshot: {
        updatedAtMs: nowMs,
        runningCount: 2,
        quotas: [{ pool: 'gemini', remainingPercentage: 90 }],
        activeConversation: {
          cascadeId: oldCid,
          usedPct: 78,
          latestTokPerSec: 55.5,
          lastKnownTokPerSec: 55.5,
          latestStepCostUsd: 0.15,
          sessionCostUsd: 1.23,
          totalTokens: 54321,
        },
      },
      nowMs,
    });
    assert.equal(merged.usedPct, 0);
    assert.equal(merged.sessionCost, null);
    assert.equal(merged.stepCost, null);
    assert.equal(merged.tps, null);
    assert.equal(merged.runningCount, 2);

    // 无桌面快照时，空会话仍保留本地统计的 runningRootCount 且不串台
    const mergedNoSnap = buildMergedCliCapsuleContext({
      stdinData: {
        cwd: '/tmp/my-repo',
        context_window: { used_percentage: 0, total_input_tokens: 0, total_output_tokens: 0 },
      },
      localMetrics,
      snapshot: null,
      nowMs,
    });
    assert.equal(mergedNoSnap.usedPct, 0);
    assert.equal(mergedNoSnap.tps, null);
    assert.equal(mergedNoSnap.runningCount, 1);

    // 非空会话且 latestTokPerSec 为空时，应从 snapActive.lastKnownTokPerSec 兜底
    const mergedWithFallbackTps = buildMergedCliCapsuleContext({
      stdinData: {
        conversation_id: oldCid,
        model: { display_name: 'Gemini 2.5 Pro' },
      },
      localMetrics: { found: true, cascadeId: oldCid, usedPct: 45, hasReportedLimit: true, tps: null },
      snapshot: {
        updatedAtMs: nowMs,
        activeConversation: {
          cascadeId: oldCid,
          usedPct: 45,
          latestTokPerSec: null,
          lastKnownTokPerSec: 61.4,
        },
      },
      nowMs,
    });
    assert.equal(mergedWithFallbackTps.tps, 61.4);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
