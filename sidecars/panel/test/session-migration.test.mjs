import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import {
  encodeProtoBytesField,
  encodeProtoStringField,
  encodeProtoTimestamp,
  encodeProtoVarintField,
  parseSummaryProtoIndexIds,
  splitProtoRawFields,
} from '../backend/storage/proto-wire.mjs';
import {
  getSessionMigrationCatalog,
  migratorParseWorkspaceLabel,
  migratorToDesktopEncodedUri,
  migratorToRawFileUri,
} from '../backend/sessions/migration/catalog.mjs';
import {
  migrateSessions,
} from '../backend/sessions/migration/migrate.mjs';
import { readLocalSqliteTrajectory } from '../backend/storage/sqlite/native-trajectory.mjs';
import { createMockDom } from './mock-dom.mjs';

function initSummaryDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT "",
      source text NOT NULL DEFAULT "",
      project_id text NOT NULL DEFAULT "",
      agent_name text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0,
      battle_id text NOT NULL DEFAULT "",
      winning_conversation_id text NOT NULL DEFAULT "",
      not_fully_idle numeric NOT NULL DEFAULT false,
      killed numeric NOT NULL DEFAULT false,
      last_user_input_time datetime NOT NULL,
      last_user_input_step_index integer NOT NULL DEFAULT -1,
      app_data_dir text NOT NULL DEFAULT "",
      raw_summary blob,
      group_id text NOT NULL DEFAULT ""
    );
  `);
  return db;
}

function createConvDb(
  dbPath,
  {
    cid,
    tid,
    trajectoryType = 4,
    source = 17,
    projectId = 'default-cli-project',
    wsUri = 'file:///C:/Users/Test',
    promptText = 'hello from cli',
    stepCount = 2,
    preserveTag15 = true,
    parentConversationId = '',
    rootConversationId = '',
    nestingDepth = 0,
    subagentSpec = null,
  }
) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_meta (
      trajectory_id text PRIMARY KEY,
      cascade_id text,
      trajectory_type integer,
      source integer
    );
    CREATE TABLE steps (
      idx integer PRIMARY KEY,
      step_type integer NOT NULL DEFAULT 0,
      status integer NOT NULL DEFAULT 0,
      has_subtrajectory numeric NOT NULL DEFAULT false,
      metadata blob,
      error_details blob,
      permissions blob,
      task_details blob,
      render_info blob,
      step_payload blob,
      step_format integer NOT NULL DEFAULT 0
    );
    CREATE TABLE gen_metadata (
      idx integer PRIMARY KEY,
      data blob,
      size integer NOT NULL DEFAULT 0
    );
    CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);
    CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);
    CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY DEFAULT "main", data blob);
    CREATE TABLE battle_mode_infos (idx integer PRIMARY KEY, data blob);
  `);

  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, ?)').run(
    tid,
    cid,
    trajectoryType,
    source
  );

  const wsSub = Buffer.concat([encodeProtoStringField(1, wsUri), encodeProtoStringField(3, '')]);
  const metaParts = [
    encodeProtoBytesField(1, wsSub),
    encodeProtoBytesField(2, encodeProtoTimestamp(1795000000000)),
  ];
  if (parentConversationId) {
    metaParts.push(encodeProtoStringField(5, parentConversationId));
  }
  metaParts.push(
    encodeProtoStringField(6, rootConversationId || parentConversationId || cid),
    encodeProtoStringField(7, wsUri)
  );
  if (subagentSpec && (subagentSpec.typeName || subagentSpec.role)) {
    const specParts = [];
    if (subagentSpec.typeName) specParts.push(encodeProtoStringField(1, subagentSpec.typeName));
    if (subagentSpec.role) specParts.push(encodeProtoStringField(2, subagentSpec.role));
    metaParts.push(encodeProtoBytesField(8, Buffer.concat(specParts)));
  }
  if (nestingDepth > 0) {
    metaParts.push(encodeProtoVarintField(17, nestingDepth));
  }
  metaParts.push(encodeProtoStringField(18, projectId));
  if (preserveTag15) {
    metaParts.push(encodeProtoBytesField(15, Buffer.from([0xde, 0xad, 0xbe, 0xef])));
  }
  db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(
    Buffer.concat(metaParts)
  );

  for (let i = 0; i < stepCount; i++) {
    const isUser = i % 2 === 0;
    const srcInfo = Buffer.concat([
      encodeProtoStringField(1, tid),
      encodeProtoVarintField(2, i),
      encodeProtoStringField(4, cid),
    ]);
    // 模拟真实步骤：在 fn 4 (toolCall.argumentsJson) 中携带含源 cid 的文件路径，验证改写归属时绝不误伤路径
    const toolCallSub = Buffer.concat([
      encodeProtoStringField(1, `tc-${i}`),
      encodeProtoStringField(2, 'read_file'),
      encodeProtoStringField(3, `{"Path":"C:/Users/Test/.gemini/antigravity-cli/brain/${cid}/note.md"}`),
    ]);
    const stepMeta = Buffer.concat([
      encodeProtoBytesField(4, toolCallSub),
      encodeProtoBytesField(20, srcInfo),
    ]);
    const stepPayload = isUser
      ? encodeProtoBytesField(19, encodeProtoStringField(2, promptText))
      : encodeProtoBytesField(20, encodeProtoStringField(1, 'ok reply'));
    db.prepare(
      'INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, 3, ?, ?)'
    ).run(i, isUser ? 14 : 15, stepMeta, stepPayload);
  }

  // 写入带重复 fn 20 extraMeta 映射和含源 cid 路径提示词的 gen_metadata，验证定向改写归属 ID 而不破坏其他 map 项
  if (stepCount > 0) {
    const mapEntry = (k, v) =>
      encodeProtoBytesField(
        20,
        Buffer.concat([encodeProtoStringField(1, k), encodeProtoStringField(2, v)])
      );
    const chatModelSub = Buffer.concat([
      encodeProtoStringField(1, `prompt referencing brain/${cid}/shot.png`),
      mapEntry('model_enum', 'MODEL_PLACEHOLDER_M37'),
      mapEntry('cascade_id', cid),
      mapEntry('root_cascade_id', cid),
      mapEntry('used_claude', 'false'),
    ]);
    const genBlob = Buffer.concat([
      encodeProtoBytesField(1, chatModelSub),
      encodeProtoVarintField(2, 1),
    ]);
    db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (0, ?, ?)').run(
      genBlob,
      genBlob.length
    );
  }
  db.close();
}

test('Cross-client session migration clones CLI/Legacy-IDE/Desktop SQLite sessions safely with fork dedup and rolling backups', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-mig-test-'));
  const geminiDir = join(tempRoot, '.gemini');
  const backupDir = join(tempRoot, 'backups');

  try {
    // URI helper checks
    assert.equal(
      migratorToRawFileUri('file:///f%3A/ppt/1111/antigravity-usage-monitor'),
      'file:///f:/ppt/1111/antigravity-usage-monitor'
    );
    assert.equal(
      migratorToDesktopEncodedUri('file:///F:/ppt/1111/antigravity-usage-monitor'),
      'file:///f%3A/ppt/1111/antigravity-usage-monitor'
    );
    assert.deepEqual(
      migratorParseWorkspaceLabel('file:///f%3A/ppt/1111/antigravity-usage-monitor'),
      { name: 'antigravity-usage-monitor', displayPath: 'f:/ppt/1111/antigravity-usage-monitor' }
    );

    // 1. Single client only -> available must be false
    const deskRoot = join(geminiDir, 'antigravity');
    mkdirSync(join(deskRoot, 'conversations'), { recursive: true });
    mkdirSync(join(deskRoot, 'annotations'), { recursive: true });
    mkdirSync(join(deskRoot, 'brain'), { recursive: true });

    const deskCid = '11111111-1111-4111-8111-111111111111';
    const deskTid = '11111111-1111-4111-8111-111111111112';
    const projId = '99a28d35-a873-4c32-b8d1-81a62e23c33d';
    const projWsEnc = 'file:///f%3A/ppt/1111/antigravity-usage-monitor';

    createConvDb(join(deskRoot, 'conversations', `${deskCid}.db`), {
      cid: deskCid,
      tid: deskTid,
      source: 1,
      projectId: projId,
      wsUri: 'file:///f:/ppt/1111/antigravity-usage-monitor',
      promptText: 'desktop session prompt',
      stepCount: 4,
    });
    writeFileSync(join(deskRoot, 'annotations', `${deskCid}.pbtxt`), 'title:"Desktop Main Chat"\n', 'utf8');

    const deskSum = initSummaryDb(join(deskRoot, 'conversation_summaries.db'));
    deskSum
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, source, project_id, last_user_input_time,
          last_user_input_step_index, app_data_dir, raw_summary
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        deskCid,
        'Desktop Main Chat',
        'Desktop Main Chat',
        4,
        '2026-11-21 10:00:00.000000+00:00',
        JSON.stringify([projWsEnc]),
        'CASCADE_RUN_STATUS_IDLE',
        '',
        projId,
        '2026-11-21 09:59:00.000000+00:00',
        2,
        'antigravity',
        Buffer.concat([
          encodeProtoStringField(1, 'Desktop Main Chat'),
          encodeProtoVarintField(2, 4),
          encodeProtoStringField(4, deskTid),
          encodeProtoVarintField(5, 1),
          encodeProtoVarintField(22, 4),
        ])
      );
    deskSum.close();

    const singleCat = getSessionMigrationCatalog({ geminiDir });
    assert.equal(singleCat.available, false, 'Single client hides migration feature');

    // 2. Add CLI client (1 idle untitled, 1 running, 1 subagent, 1 empty 0-step) + Legacy IDE client
    const cliRoot = join(geminiDir, 'antigravity-cli');
    mkdirSync(join(cliRoot, 'conversations'), { recursive: true });
    mkdirSync(join(cliRoot, 'annotations'), { recursive: true });
    mkdirSync(join(cliRoot, 'brain'), { recursive: true });

    const cliIdleCid = '22222222-2222-4222-8222-222222222221';
    const cliRunCid = '22222222-2222-4222-8222-222222222222';
    const cliSubCid = '22222222-2222-4222-8222-222222222223';
    const cliEmptyCid = '22222222-2222-4222-8222-222222222224';

    createConvDb(join(cliRoot, 'conversations', `${cliIdleCid}.db`), {
      cid: cliIdleCid,
      tid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      source: 17,
      promptText: '<USER_REQUEST>Fix Braille progress bar width</USER_REQUEST>',
      stepCount: 6,
    });
    mkdirSync(join(cliRoot, 'brain', cliIdleCid, '.user_uploaded'), { recursive: true });
    writeFileSync(join(cliRoot, 'brain', cliIdleCid, '.user_uploaded', 'shot.png'), 'pngdata', 'utf8');

    createConvDb(join(cliRoot, 'conversations', `${cliRunCid}.db`), {
      cid: cliRunCid,
      tid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      source: 17,
      stepCount: 4,
    });
    createConvDb(join(cliRoot, 'conversations', `${cliSubCid}.db`), {
      cid: cliSubCid,
      tid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
      source: 17,
      stepCount: 2,
    });
    createConvDb(join(cliRoot, 'conversations', `${cliEmptyCid}.db`), {
      cid: cliEmptyCid,
      tid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
      source: 17,
      stepCount: 0,
    });

    const cliSum = initSummaryDb(join(cliRoot, 'conversation_summaries.db'));
    const insertCliSum = cliSum.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, project_id, parent_conversation_id,
        nesting_depth, not_fully_idle, killed, last_user_input_time,
        last_user_input_step_index, app_data_dir, raw_summary
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    insertCliSum.run(
      cliIdleCid,
      '',
      '',
      6,
      '2026-11-21 12:00:00.000000+00:00',
      '["file:///C:/Users/Administrator"]',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      'default-cli-project',
      '',
      0,
      0,
      0,
      '2026-11-21 11:58:00.000000+00:00',
      4,
      'antigravity-cli',
      Buffer.concat([
        encodeProtoVarintField(2, 6),
        encodeProtoStringField(4, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'),
        encodeProtoVarintField(5, 1),
        encodeProtoVarintField(20, 17), // CLI source tag that must be stripped
        encodeProtoVarintField(22, 4),
      ])
    );
    insertCliSum.run(
      cliRunCid,
      'Active CLI Task',
      'Active CLI Task',
      4,
      '2026-11-21 12:05:00.000000+00:00',
      '["file:///C:/Users/Administrator"]',
      'CASCADE_RUN_STATUS_RUNNING',
      '',
      'default-cli-project',
      '',
      0,
      1,
      0,
      '2026-11-21 12:04:00.000000+00:00',
      2,
      'antigravity-cli',
      null
    );
    insertCliSum.run(
      cliSubCid,
      'Subagent Child',
      '',
      2,
      '2026-11-21 11:50:00.000000+00:00',
      '["file:///C:/Users/Administrator"]',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      'default-cli-project',
      cliIdleCid,
      1,
      0,
      0,
      '2026-11-21 11:50:00.000000+00:00',
      0,
      'antigravity-cli',
      null
    );
    insertCliSum.run(
      cliEmptyCid,
      '',
      '',
      0,
      '0001-01-01 00:00:00+00:00',
      '["file:///C:/Users/Administrator"]',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      'default-cli-project',
      '',
      0,
      0,
      0,
      '0001-01-01 00:00:00+00:00',
      -1,
      'antigravity-cli',
      null
    );
    cliSum.close();

    // Legacy IDE (.db without conversation_summaries.db), including a /fork session (allowed) and subagent & side-question .db files (excluded)
    const legacyRoot = join(geminiDir, 'antigravity-ide');
    mkdirSync(join(legacyRoot, 'conversations'), { recursive: true });
    const legacyCid = '33333333-3333-4333-8333-333333333331';
    const legacyForkCid = '33333333-3333-4333-8333-333333333332';
    const legacySubFn8Cid = '33333333-3333-4333-8333-333333333333';
    const legacySubFn17Cid = '33333333-3333-4333-8333-333333333334';
    const legacySubSrc16Cid = '33333333-3333-4333-8333-333333333335';
    const legacySideQCid = '33333333-3333-4333-8333-333333333336';
    const cliOrphanSubCid = '22222222-2222-4222-8222-222222222225';
    const cliRawMetaSubCid = '22222222-2222-4222-8222-222222222226';

    createConvDb(join(legacyRoot, 'conversations', `${legacyCid}.db`), {
      cid: legacyCid,
      tid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      source: 1,
      projectId: '',
      wsUri: 'file:///e:/legacy-app',
      promptText: 'Refactor legacy sidebar',
      stepCount: 4,
    });
    createConvDb(join(legacyRoot, 'conversations', `${legacyForkCid}.db`), {
      cid: legacyForkCid,
      tid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
      source: 1,
      parentConversationId: legacyCid,
      nestingDepth: 0,
      promptText: 'Forked session via fn=5 parentConversationId with nestingDepth=0',
      stepCount: 2,
    });
    createConvDb(join(legacyRoot, 'conversations', `${legacySubFn8Cid}.db`), {
      cid: legacySubFn8Cid,
      tid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
      source: 1,
      subagentSpec: { typeName: 'research', role: 'Codebase Auditor' },
      promptText: 'Subagent via fn=8 subagentSpec',
      stepCount: 2,
    });
    createConvDb(join(legacyRoot, 'conversations', `${legacySubFn17Cid}.db`), {
      cid: legacySubFn17Cid,
      tid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4',
      source: 1,
      nestingDepth: 1,
      promptText: 'Subagent via fn=17 nestingDepth',
      stepCount: 2,
    });
    createConvDb(join(legacyRoot, 'conversations', `${legacySubSrc16Cid}.db`), {
      cid: legacySubSrc16Cid,
      tid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb5',
      source: 16,
      promptText: 'Subagent via source=16 CORTEX_TRAJECTORY_SOURCE_SUBAGENT',
      stepCount: 2,
    });
    createConvDb(join(legacyRoot, 'conversations', `${legacySideQCid}.db`), {
      cid: legacySideQCid,
      tid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb6',
      trajectoryType: 22,
      source: 1,
      promptText: 'Side question via trajectory_type=22',
      stepCount: 2,
    });
    // Orphan subagent .db missing from CLI conversation_summaries.db
    createConvDb(join(cliRoot, 'conversations', `${cliOrphanSubCid}.db`), {
      cid: cliOrphanSubCid,
      tid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5',
      source: 17,
      parentConversationId: cliIdleCid,
      subagentSpec: { typeName: 'research', role: 'Orphan Explorer' },
      nestingDepth: 1,
      promptText: 'Orphan CLI subagent without summary row',
      stepCount: 2,
    });
    // Summary row with blank SQL parent_conversation_id/nesting_depth but subagentSpec in raw_summary.fn17
    createConvDb(join(cliRoot, 'conversations', `${cliRawMetaSubCid}.db`), {
      cid: cliRawMetaSubCid,
      tid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6',
      source: 17,
      subagentSpec: { typeName: 'browser', role: 'Page Inspector' },
      promptText: 'CLI subagent flagged in raw_summary.fn17',
      stepCount: 2,
    });
    const cliSumExtra = new DatabaseSync(join(cliRoot, 'conversation_summaries.db'));
    cliSumExtra
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, source, project_id, parent_conversation_id,
          nesting_depth, not_fully_idle, killed, last_user_input_time,
          last_user_input_step_index, app_data_dir, raw_summary
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        cliRawMetaSubCid,
        'Browser Helper',
        'Browser Helper',
        2,
        '2026-11-21 11:55:00.000000+00:00',
        '["file:///C:/Users/Administrator"]',
        'CASCADE_RUN_STATUS_IDLE',
        '',
        'default-cli-project',
        '',
        0,
        0,
        0,
        '2026-11-21 11:55:00.000000+00:00',
        0,
        'antigravity-cli',
        Buffer.concat([
          encodeProtoVarintField(2, 2),
          encodeProtoBytesField(
            17,
            encodeProtoBytesField(
              8,
              Buffer.concat([
                encodeProtoStringField(1, 'browser'),
                encodeProtoStringField(2, 'Page Inspector'),
              ])
            )
          ),
        ])
      );
    cliSumExtra.close();

    const cat = getSessionMigrationCatalog({ geminiDir });
    assert.equal(cat.available, true, 'Multi-client setup exposes migration catalog');
    assert.equal(
      cat.sessionsByClient.cli.length,
      2,
      'Excludes summary-flagged, raw_summary.fn17-flagged, orphan .db subagent, and 0-step CLI sessions'
    );
    const idleItem = cat.sessionsByClient.cli.find((s) => s.cascadeId === cliIdleCid);
    const runItem = cat.sessionsByClient.cli.find((s) => s.cascadeId === cliRunCid);
    assert.equal(idleItem.title, 'Fix Braille progress bar width', 'Falls back to cleaned first user prompt title');
    assert.equal(idleItem.isRunning, false);
    assert.equal(runItem.isRunning, true);
    assert.equal(
      cat.sessionsByClient.ide_legacy.length,
      2,
      'Allows /fork session (parentConversationId with nestingDepth=0) while excluding fn=8, fn=17, source=16 subagents and trajectory_type=22 side-questions'
    );
    const legacyRootItem = cat.sessionsByClient.ide_legacy.find((s) => s.cascadeId === legacyCid);
    const legacyForkItem = cat.sessionsByClient.ide_legacy.find((s) => s.cascadeId === legacyForkCid);
    assert.ok(legacyRootItem && legacyForkItem);
    assert.equal(legacyRootItem.title, 'Refactor legacy sidebar');

    // Direct migrateSessions call rejects non-root subagent / side-question IDs even without summary DB
    const nonRootMigRes = migrateSessions(
      {
        sourceClient: 'ide_legacy',
        targetClient: 'desktop',
        mode: 'clone',
        cascadeIds: [legacySubFn8Cid, legacySubFn17Cid, legacySubSrc16Cid, legacySideQCid],
      },
      { geminiDir, backupDir }
    );
    assert.equal(nonRootMigRes.ok, false);
    assert.equal(nonRootMigRes.migratedCount, 0);
    assert.equal(nonRootMigRes.results.length, 4);
    for (const r of nonRootMigRes.results) {
      assert.equal(r.ok, false);
      assert.equal(r.error, 'non_root_session');
    }

    // /fork session migrates cleanly instead of being rejected as a subagent
    const forkMigRes = migrateSessions(
      {
        sourceClient: 'ide_legacy',
        targetClient: 'desktop',
        mode: 'clone',
        cascadeIds: [legacyForkCid],
        targetProjectId: 'outside-of-project',
      },
      { geminiDir, backupDir }
    );
    assert.equal(forkMigRes.ok, true);
    assert.equal(forkMigRes.migratedCount, 1);
    assert.ok(cat.desktopProjects.some((p) => p.projectId === projId && p.name === 'antigravity-usage-monitor'));
    assert.ok(cat.desktopProjects.some((p) => p.projectId === 'outside-of-project' && p.isOutsideProject));

    // 3. Default FULL MOVE mode: CLI -> Desktop (1 idle + 1 running -> idle moves with isolated fresh UUID & ALL historical steps!)
    const migRes = migrateSessions(
      {
        sourceClient: 'cli',
        targetClient: 'desktop',
        cascadeIds: [cliIdleCid, cliRunCid],
        targetProjectId: projId,
      },
      { geminiDir, backupDir }
    );
    assert.equal(migRes.ok, true);
    assert.equal(migRes.mode, 'move');
    assert.equal(migRes.migratedCount, 1);
    assert.equal(migRes.failedCount, 1);
    assert.equal(migRes.needsWindowReload, true);
    assert.ok(migRes.backupPath && existsSync(migRes.backupPath), 'Creates backup before modifying target summary DB');

    const okItem = migRes.results.find((r) => r.ok);
    const runErr = migRes.results.find((r) => !r.ok);
    assert.equal(runErr.error, 'session_running');
    assert.notEqual(
      okItem.newCascadeId,
      cliIdleCid,
      'Full move assigns a fresh target cascadeId to avoid Desktop/CLI cross-mirror summary deletion'
    );
    assert.ok(
      okItem.archivedSourcePath && existsSync(okItem.archivedSourcePath),
      'Archives source DB snapshot before removing from source client'
    );

    // Verify source CLI .db removed & summary deleted, while brain media remains readable
    assert.equal(existsSync(join(cliRoot, 'conversations', `${cliIdleCid}.db`)), false);
    assert.ok(existsSync(join(cliRoot, 'brain', cliIdleCid, '.user_uploaded', 'shot.png')));
    const checkCliSumDb = new DatabaseSync(join(cliRoot, 'conversation_summaries.db'), { readOnly: true });
    assert.equal(
      checkCliSumDb
        .prepare('SELECT count(*) as c FROM conversation_summaries WHERE conversation_id = ?')
        .get(cliIdleCid).c,
      0,
      'Removes moved session from source client summary DB'
    );
    checkCliSumDb.close();

    // Verify moved Desktop artifacts
    const movedDbPath = join(deskRoot, 'conversations', `${okItem.newCascadeId}.db`);
    assert.ok(existsSync(movedDbPath));
    assert.ok(existsSync(join(deskRoot, 'brain', okItem.newCascadeId, '.user_uploaded', 'shot.png')));
    const annText = readFileSync(join(deskRoot, 'annotations', `${okItem.newCascadeId}.pbtxt`), 'utf8');
    assert.ok(annText.includes('Fix Braille progress bar width'));

    // Inspect moved DB metadata, ownership rewrite, tool-path preservation, & unknown field 15 preservation
    const movedDb = new DatabaseSync(movedDbPath, { readOnly: true });
    const metaRow = movedDb.prepare('SELECT * FROM trajectory_meta').get();
    assert.equal(metaRow.cascade_id, okItem.newCascadeId);
    assert.notEqual(metaRow.trajectory_id, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    assert.equal(metaRow.source, 1);
    const blobRow = movedDb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
    const blobFields = splitProtoRawFields(blobRow.data);
    assert.equal(blobFields.find((f) => f.fn === 6)?.payload.toString('utf8'), okItem.newCascadeId);
    assert.equal(blobFields.find((f) => f.fn === 7)?.payload.toString('utf8'), projWsEnc);
    assert.equal(blobFields.find((f) => f.fn === 18)?.payload.toString('utf8'), projId);
    assert.deepEqual(
      blobFields.find((f) => f.fn === 15)?.payload,
      Buffer.from([0xde, 0xad, 0xbe, 0xef]),
      'Preserves unknown protobuf fields byte-for-byte'
    );

    // Verify step toolCall file path still references original brain/<cliIdleCid> while fn20.fn4 is rewritten to newCascadeId
    const step0Meta = movedDb.prepare('SELECT metadata FROM steps WHERE idx = 0').get().metadata;
    const step0Fields = splitProtoRawFields(step0Meta);
    const step0ToolStr = step0Fields.find((f) => f.fn === 4)?.payload.toString('utf8') || '';
    assert.ok(
      step0ToolStr.includes(`brain/${cliIdleCid}/note.md`),
      'Does not corrupt historical file paths inside toolCall arguments'
    );
    const step0SrcInfo = splitProtoRawFields(step0Fields.find((f) => f.fn === 20).payload);
    assert.equal(step0SrcInfo.find((f) => f.fn === 4)?.payload.toString('utf8'), okItem.newCascadeId);
    assert.equal(step0SrcInfo.find((f) => f.fn === 1)?.payload.toString('utf8'), metaRow.trajectory_id);

    // Verify gen_metadata preserves prompt text path + other map entries while rewriting cascade_id/root_cascade_id
    const gen0Blob = movedDb.prepare('SELECT data FROM gen_metadata WHERE idx = 0').get().data;
    const gen0Chat = splitProtoRawFields(splitProtoRawFields(gen0Blob).find((f) => f.fn === 1).payload);
    assert.equal(
      gen0Chat.find((f) => f.fn === 1)?.payload.toString('utf8'),
      `prompt referencing brain/${cliIdleCid}/shot.png`
    );
    const extraEntries = new Map();
    for (const cf of gen0Chat.filter((f) => f.fn === 20)) {
      const kv = splitProtoRawFields(cf.payload);
      extraEntries.set(
        kv.find((x) => x.fn === 1)?.payload.toString('utf8'),
        kv.find((x) => x.fn === 2)?.payload.toString('utf8')
      );
    }
    assert.equal(extraEntries.get('model_enum'), 'MODEL_PLACEHOLDER_M37');
    assert.equal(extraEntries.get('used_claude'), 'false');
    assert.equal(extraEntries.get('cascade_id'), okItem.newCascadeId);
    assert.equal(extraEntries.get('root_cascade_id'), okItem.newCascadeId);
    movedDb.close();

    // Verify ALL historical steps (#0..#5, including #1/#3/#5 planner responses) and gen_metadata stay intact in telemetry!
    const decodedMoved = readLocalSqliteTrajectory(movedDbPath, { cascadeId: okItem.newCascadeId });
    assert.ok(decodedMoved, 'Moved session decodes cleanly via cli-sqlite-reader');
    assert.equal(decodedMoved.numTotalSteps, 6, 'All 6 historical steps (#0..#5) stay intact after full move');
    assert.equal(decodedMoved.generatorMetadata.length, 1, 'Rewritten gen_metadata remains owned by target session');
    assert.deepEqual(
      decodedMoved.steps.map((s) => s.idx),
      [0, 1, 2, 3, 4, 5],
      'Historical step numbering remains continuous without jumping'
    );

    // Verify target summary DB row under newCascadeId & stripped fn 20 CLI source tag
    const checkSumDb = new DatabaseSync(join(deskRoot, 'conversation_summaries.db'), { readOnly: true });
    const sumRow = checkSumDb
      .prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?')
      .get(okItem.newCascadeId);
    assert.equal(sumRow.project_id, projId);
    assert.equal(sumRow.source, '');
    assert.equal(sumRow.app_data_dir, 'antigravity');
    assert.equal(sumRow.workspace_uris, JSON.stringify([projWsEnc]));
    const rawSumFields = splitProtoRawFields(sumRow.raw_summary);
    assert.equal(rawSumFields.some((f) => f.fn === 20), false, 'Strips CLI source enum from raw_summary');
    assert.equal(rawSumFields.some((f) => f.fn === 26), false, 'Strips running state flag from raw_summary');
    checkSumDb.close();

    // 4. Optional CLONE mode: Desktop -> CLI (fresh UUID, source untouched, zero double-billing)
    const revRes = migrateSessions(
      {
        sourceClient: 'desktop',
        targetClient: 'cli',
        mode: 'clone',
        cascadeIds: [deskCid],
      },
      { geminiDir, backupDir }
    );
    assert.equal(revRes.ok, true);
    assert.equal(revRes.mode, 'clone');
    assert.equal(revRes.needsWindowReload, false);
    const cliClone = revRes.results[0];
    assert.notEqual(cliClone.newCascadeId, deskCid, 'Clone mode assigns fresh UUID');
    assert.ok(existsSync(join(deskRoot, 'conversations', `${deskCid}.db`)), 'Clone mode leaves source untouched');
    assert.equal(cliClone.resumeCommand, `agy --conversation ${cliClone.newCascadeId}`);
    const cliCloneDbPath = join(cliRoot, 'conversations', `${cliClone.newCascadeId}.db`);
    const cliCloneDb = new DatabaseSync(cliCloneDbPath, { readOnly: true });
    assert.equal(cliCloneDb.prepare('SELECT source FROM trajectory_meta').get().source, 17);
    cliCloneDb.close();
    assert.equal(
      readLocalSqliteTrajectory(cliCloneDbPath, { cascadeId: cliClone.newCascadeId }),
      null,
      'Clone mode deduplicates cloned historical steps so global billing never double-counts'
    );

    // 5. Legacy IDE (no summary DB) -> Desktop App in clone mode synthesizes valid raw_summary
    const legRes = migrateSessions(
      {
        sourceClient: 'ide_legacy',
        targetClient: 'desktop',
        mode: 'clone',
        cascadeIds: [legacyCid],
        targetProjectId: 'outside-of-project',
      },
      { geminiDir, backupDir }
    );
    assert.equal(legRes.ok, true);
    const legSumDb = new DatabaseSync(join(deskRoot, 'conversation_summaries.db'), { readOnly: true });
    const legSumRow = legSumDb
      .prepare('SELECT project_id, title, raw_summary FROM conversation_summaries WHERE conversation_id = ?')
      .get(legRes.results[0].newCascadeId);
    assert.equal(legSumRow.project_id, 'outside-of-project');
    assert.equal(legSumRow.title, 'Refactor legacy sidebar');
    assert.ok(legSumRow.raw_summary.byteLength > 20);
    legSumDb.close();

    // 6. Rolling backups stay capped at <= 5
    for (let k = 0; k < 6; k++) {
      migrateSessions(
        {
          sourceClient: 'ide_legacy',
          targetClient: 'desktop',
          mode: 'clone',
          cascadeIds: [legacyCid],
          targetProjectId: 'outside-of-project',
        },
        { geminiDir, backupDir }
      );
    }
    const deskBackups = readdirSync(backupDir).filter(
      (n) => n.startsWith('conversation_summaries_desktop_') && n.endsWith('.db')
    );
    assert.ok(deskBackups.length <= 5, `Rolling backup cap enforced (got ${deskBackups.length})`);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('SessionMigrationCard stays hidden for single-client hosts and renders multi-select migration workflow', async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document: doc } = createMockDom();
  globalThis.document = doc;
  globalThis.window = { document: doc };

  try {
    const { SessionMigrationCard } = await import(
      '../src/components/settings/SessionMigrationCard.js'
    );

    // 1. Single client -> hidden
    const hiddenCard = SessionMigrationCard({
      loadCatalog: async () => ({
        available: false,
        clients: [{ id: 'desktop', exists: true, canBeTarget: true, sessionCount: 5 }],
        sessionsByClient: { desktop: [] },
        desktopProjects: [],
      }),
    });
    assert.equal(hiddenCard.el.hasAttribute('hidden'), true);
    await hiddenCard.refs.ensureLoaded();
    assert.equal(hiddenCard.el.hasAttribute('hidden'), true);
    hiddenCard.destroy();

    // 2. Multi-client -> visible, selects CLI session, migrates to Desktop project
    let capturedPayload = null;
    const card = SessionMigrationCard({
      loadCatalog: async () => ({
        available: true,
        clients: [
          { id: 'desktop', exists: true, canBeSource: true, canBeTarget: true, sessionCount: 2 },
          { id: 'cli', exists: true, canBeSource: true, canBeTarget: true, sessionCount: 2 },
        ],
        sessionsByClient: {
          cli: [
            {
              cascadeId: '22222222-2222-4222-8222-222222222221',
              title: 'CLI Debug Session',
              stepCount: 12,
              lastModifiedMs: Date.now() - 120000,
              workspaceName: 'Administrator',
              workspacePath: 'C:/Users/Administrator',
              isRunning: false,
            },
            {
              cascadeId: '22222222-2222-4222-8222-222222222222',
              title: 'Live Active Session',
              stepCount: 4,
              lastModifiedMs: Date.now(),
              workspaceName: 'Administrator',
              workspacePath: 'C:/Users/Administrator',
              isRunning: true,
            },
          ],
          desktop: [],
        },
        desktopProjects: [
          {
            projectId: '99a28d35-a873-4c32-b8d1-81a62e23c33d',
            name: 'antigravity-usage-monitor',
            workspaceUri: 'file:///f%3A/ppt/1111/antigravity-usage-monitor',
            workspacePath: 'f:/ppt/1111/antigravity-usage-monitor',
          },
          {
            projectId: 'outside-of-project',
            name: '',
            isOutsideProject: true,
          },
        ],
      }),
      runMigrate: async (payload) => {
        capturedPayload = payload;
        return {
          ok: true,
          sourceClient: payload.sourceClient,
          targetClient: payload.targetClient,
          targetProjectId: payload.targetProjectId,
          migratedCount: payload.cascadeIds.length,
          failedCount: 0,
          needsWindowReload: true,
          results: [
            {
              ok: true,
              sourceCascadeId: payload.cascadeIds[0],
              newCascadeId: '99999999-9999-4999-8999-999999999999',
              title: 'CLI Debug Session',
            },
          ],
        };
      },
    });

    await card.refs.ensureLoaded();
    assert.equal(card.el.hasAttribute('hidden'), false, 'Card becomes visible when >=2 clients detected');

    // Verify Modern UI & design-system alignment: zero native checkboxes, pill form-row selects, SegmentedControl
    assert.equal(
      card.el.querySelectorAll('input[type="checkbox"]').length,
      0,
      'Must use bespoke .select-checkbox instead of native browser checkbox'
    );
    assert.equal(card.el.querySelectorAll('.form-row > .custom-select').length, 3);
    assert.ok(card.el.querySelector('.smig-mode-seg.segmented'));
    assert.ok(card.el.querySelector('.smig-scroll-host.custom-scroll-host'));

    const rows = card.el.querySelectorAll('.smig-item');
    assert.equal(rows.length, 2);
    const migrateBtn = card.el.querySelector('.smig-migrate-btn');
    assert.equal(migrateBtn.hasAttribute('disabled'), true);

    // Clicking running session does not select it
    rows[1].dispatchEvent({ type: 'click', target: rows[1] });
    assert.equal(migrateBtn.hasAttribute('disabled'), true);

    // Clicking idle session selects it, checks bespoke checkbox, and enables Migrate button
    rows[0].dispatchEvent({ type: 'click', target: rows[0] });
    assert.equal(migrateBtn.hasAttribute('disabled'), false);
    const updatedRow0 = card.el.querySelectorAll('.smig-item')[0];
    assert.equal(updatedRow0.getAttribute('aria-checked'), 'true');
    assert.ok(updatedRow0.querySelector('.select-checkbox.is-checked'));

    // Trigger migration (defaults to full move mode)
    await migrateBtn.dispatchEvent({ type: 'click', target: migrateBtn });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(capturedPayload, {
      sourceClient: 'cli',
      targetClient: 'desktop',
      mode: 'move',
      cascadeIds: ['22222222-2222-4222-8222-222222222221'],
      targetProjectId: '99a28d35-a873-4c32-b8d1-81a62e23c33d',
    });

    // Switch to clone mode via SegmentedControl and verify payload reflects mode: 'clone'
    const modeBtns = card.el.querySelectorAll('.smig-mode-seg .seg-btn');
    assert.equal(modeBtns.length, 2);
    modeBtns[1].dispatchEvent({ type: 'click', target: modeBtns[1], stopPropagation() {} });
    const rows2 = card.el.querySelectorAll('.smig-item');
    rows2[0].dispatchEvent({ type: 'click', target: rows2[0] });
    await migrateBtn.dispatchEvent({ type: 'click', target: migrateBtn });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(capturedPayload.mode, 'clone');

    const resultBox = card.el.querySelector('.smig-result');
    assert.equal(resultBox.hasAttribute('hidden'), false);
    assert.ok(resultBox.textContent.includes('Ctrl+R'));
    card.destroy();

    // Verify built CSS contains zero undefined --border-default / --metric-good tokens and has modern-ui rules
    const builtCss = readFileSync(
      new URL('../styles.css', import.meta.url),
      'utf8'
    );
    assert.equal(builtCss.includes('--border-default'), false, 'Zero undefined --border-default tokens');
    assert.equal(builtCss.includes('--metric-good'), false, 'Zero undefined --metric-good tokens');
    assert.match(builtCss, /\[data-modern-ui="true"\]\s+\.smig-scroll-host/);
    assert.match(builtCss, /\[data-modern-ui="true"\]\s+\.smig-item:hover:not\(:disabled\)/);

    // Verify large catalog (>200 sessions) paginates at 100 items, searches full catalog, and chunks >50 batch migrations
    const largeSessions = Array.from({ length: 245 }, (_, idx) => {
      const hex = String(idx + 1).padStart(12, '0');
      return {
        cascadeId: `33333333-3333-4333-8333-${hex}`,
        clientId: 'desktop',
        title: idx === 244 ? 'Ancient Legacy Task 245' : `Session #${idx + 1}`,
        stepCount: 4,
        lastModifiedMs: Date.now() - idx * 60000,
        workspaceName: 'repo',
        workspacePath: 'F:/repo',
        projectId: '99a28d35-a873-4c32-b8d1-81a62e23c33d',
        sizeBytes: 4096,
        hasBrain: false,
        isRunning: false,
      };
    });
    const chunkSizes = [];
    const bigCard = SessionMigrationCard({
      loadCatalog: async () => ({
        available: true,
        clients: [
          { id: 'desktop', exists: true, canBeSource: true, canBeTarget: true, sessionCount: 245 },
          { id: 'cli', exists: true, canBeSource: false, canBeTarget: true, sessionCount: 0 },
        ],
        desktopProjects: [{ projectId: 'outside-of-project', isOutsideProject: true }],
        sessionsByClient: { desktop: largeSessions, cli: [] },
      }),
      runMigrate: async (payload) => {
        chunkSizes.push(payload.cascadeIds.length);
        return {
          ok: true,
          mode: payload.mode,
          sourceClient: payload.sourceClient,
          targetClient: payload.targetClient,
          migratedCount: payload.cascadeIds.length,
          failedCount: 0,
          results: payload.cascadeIds.map((id) => ({ ok: true, sourceCascadeId: id, newCascadeId: id })),
        };
      },
    });
    await bigCard.refs.ensureLoaded();
    assert.equal(bigCard.el.querySelectorAll('.smig-item').length, 100, 'Initial DOM renders first 100 sessions');
    const loadMoreBtn = bigCard.el.querySelector('.smig-load-more-btn');
    assert.ok(loadMoreBtn, 'Load More button rendered when total > 100');
    loadMoreBtn.dispatchEvent({ type: 'click', target: loadMoreBtn });
    assert.equal(bigCard.el.querySelectorAll('.smig-item').length, 200, 'Clicking Load More appends next 100');

    // Full-catalog search immediately locates item #245 beyond initial page
    const searchEl = bigCard.el.querySelector('.smig-search-input');
    searchEl.value = 'Ancient Legacy Task 245';
    searchEl.dispatchEvent({ type: 'input', target: searchEl });
    assert.equal(bigCard.el.querySelectorAll('.smig-item').length, 1);
    assert.equal(bigCard.el.querySelector('.smig-item-title').textContent, 'Ancient Legacy Task 245');
    searchEl.value = '';
    searchEl.dispatchEvent({ type: 'input', target: searchEl });

    // Select all 245 sessions and verify handleMigrate chunks into 50-item batches (50+50+50+50+45)
    const toggleAll = bigCard.el.querySelector('.smig-toggle-all-btn');
    toggleAll.dispatchEvent({ type: 'click', target: toggleAll });
    const bigMigrateBtn = bigCard.el.querySelector('.smig-migrate-btn');
    await bigMigrateBtn.dispatchEvent({ type: 'click', target: bigMigrateBtn });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(chunkSizes, [50, 50, 50, 50, 45]);
    bigCard.destroy();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('getSessionMigrationCatalog ignores 0-byte .db-wal mtime noise and respects summary last_modified_time', () => {
  const tmpGemini = mkdtempSync(join(tmpdir(), 'ag-smig-wal-mtime-'));
  try {
    const deskRoot = join(tmpGemini, 'antigravity');
    const ideRoot = join(tmpGemini, 'antigravity-ide');
    mkdirSync(join(deskRoot, 'conversations'), { recursive: true });
    mkdirSync(join(ideRoot, 'conversations'), { recursive: true });

    const deskCid = '11111111-1111-4111-8111-111111111111';
    const ideOldCid = '22222222-2222-4222-8222-222222222222';
    const ideActiveCid = '33333333-3333-4333-8333-333333333333';

    createConvDb(join(deskRoot, 'conversations', `${deskCid}.db`), {
      cid: deskCid,
      tid: 'aaaaaaaa-1111-4111-8111-111111111111',
      source: 1,
      projectId: 'proj-1',
      wsUri: 'file:///f%3A/repo',
      promptText: 'Desktop older summary',
      stepCount: 6,
    });
    const deskSumDb = initSummaryDb(join(deskRoot, 'conversation_summaries.db'));
    deskSumDb
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
          status, source, project_id, last_user_input_time, last_user_input_step_index, app_data_dir
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        deskCid,
        'Desktop older summary',
        '',
        6,
        '2026-08-15 10:00:00.0000000+00:00',
        '["file:///f%3A/repo"]',
        'CASCADE_RUN_STATUS_IDLE',
        'CORTEX_TRAJECTORY_SOURCE_CASCADE',
        'proj-1',
        '2026-08-15 10:00:00.0000000+00:00',
        4,
        'antigravity'
      );
    deskSumDb.close();

    // 0-byte .db-wal with current mtime must NOT override Desktop summary last_modified_time
    const deskWalPath = join(deskRoot, 'conversations', `${deskCid}.db-wal`);
    writeFileSync(deskWalPath, Buffer.alloc(0));

    const ideOldDb = join(ideRoot, 'conversations', `${ideOldCid}.db`);
    createConvDb(ideOldDb, {
      cid: ideOldCid,
      tid: 'bbbbbbbb-2222-4222-8222-222222222222',
      source: 1,
      promptText: 'Legacy August session',
      stepCount: 4,
    });
    const oldDate = new Date('2026-08-20T12:00:00.000Z');
    utimesSync(ideOldDb, oldDate, oldDate);
    // 0-byte .db-wal touched 14 days ago must NOT override the August .db mtime
    const ideOldWal = `${ideOldDb}-wal`;
    writeFileSync(ideOldWal, Buffer.alloc(0));
    const sweepDate = new Date('2026-11-11T03:22:00.000Z');
    utimesSync(ideOldWal, sweepDate, sweepDate);

    // Non-empty .db-wal (>0 bytes) DOES represent real uncommitted writes and advances mtime
    const ideActiveDb = join(ideRoot, 'conversations', `${ideActiveCid}.db`);
    createConvDb(ideActiveDb, {
      cid: ideActiveCid,
      tid: 'cccccccc-3333-4333-8333-333333333333',
      source: 1,
      promptText: 'Legacy active WAL session',
      stepCount: 4,
    });
    utimesSync(ideActiveDb, oldDate, oldDate);
    const ideActiveWal = `${ideActiveDb}-wal`;
    writeFileSync(ideActiveWal, Buffer.alloc(64, 1));
    const activeWalDate = new Date('2026-11-24T08:00:00.000Z');
    utimesSync(ideActiveWal, activeWalDate, activeWalDate);

    const cat = getSessionMigrationCatalog({ geminiDir: tmpGemini });
    const deskSession = cat.sessionsByClient.desktop.find((s) => s.cascadeId === deskCid);
    assert.ok(deskSession);
    assert.equal(
      deskSession.lastModifiedMs,
      Date.parse('2026-08-15T10:00:00.000Z'),
      'Desktop session uses authoritative summary last_modified_time when WAL is empty'
    );

    const ideOld = cat.sessionsByClient.ide_legacy.find((s) => s.cascadeId === ideOldCid);
    const ideActive = cat.sessionsByClient.ide_legacy.find((s) => s.cascadeId === ideActiveCid);
    assert.ok(ideOld && ideActive);
    assert.ok(
      Math.abs(ideOld.lastModifiedMs - oldDate.getTime()) < 2000,
      '0-byte .db-wal must not flatten legacy session mtime'
    );
    assert.ok(
      Math.abs(ideActive.lastModifiedMs - activeWalDate.getTime()) < 2000,
      'Non-empty .db-wal advances legacy session mtime'
    );
    assert.equal(
      cat.sessionsByClient.ide_legacy[0].cascadeId,
      ideActiveCid,
      'Active session sorts before August session'
    );
  } finally {
    rmSync(tmpGemini, { recursive: true, force: true });
  }
});

test('move mode cleans source FTS5, conversation_parents, proto index, cache JSONs, presence lock, and migrates /fork summary rows', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-mig-move-clean-'));
  const geminiDir = join(tempRoot, '.gemini');
  const backupDir = join(tempRoot, 'backups');

  try {
    const cliRoot = join(geminiDir, 'antigravity-cli');
    const deskRoot = join(geminiDir, 'antigravity');
    for (const r of [cliRoot, deskRoot]) {
      mkdirSync(join(r, 'conversations'), { recursive: true });
      mkdirSync(join(r, 'annotations'), { recursive: true });
      mkdirSync(join(r, 'brain'), { recursive: true });
      mkdirSync(join(r, 'cache'), { recursive: true });
      mkdirSync(join(r, 'presence'), { recursive: true });
    }

    const parentCid = '44444444-4444-4444-8444-444444444441';
    const forkCid = '44444444-4444-4444-8444-444444444442';
    const keepCid = '44444444-4444-4444-8444-444444444443';

    createConvDb(join(cliRoot, 'conversations', `${forkCid}.db`), {
      cid: forkCid,
      tid: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      source: 17,
      parentConversationId: parentCid,
      nestingDepth: 0,
      promptText: 'Forked CLI investigation',
      stepCount: 4,
    });
    createConvDb(join(cliRoot, 'conversations', `${keepCid}.db`), {
      cid: keepCid,
      tid: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
      source: 17,
      promptText: 'Remaining CLI chat',
      stepCount: 2,
    });

    mkdirSync(join(cliRoot, 'brain', forkCid), { recursive: true });
    writeFileSync(join(cliRoot, 'brain', forkCid, 'diagram.png'), 'img', 'utf8');
    writeFileSync(join(cliRoot, 'presence', `${forkCid}.lock`), 'locked', 'utf8');
    writeFileSync(join(cliRoot, 'presence', `${keepCid}.lock`), 'locked', 'utf8');

    // Summary DB with FTS5 + conversation_parents
    const cliSum = initSummaryDb(join(cliRoot, 'conversation_summaries.db'));
    cliSum.exec(`
      CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, title, preview);
      CREATE TABLE conversation_parents (
        conversation_id text PRIMARY KEY,
        parent_id text NOT NULL
      );
    `);
    const insCli = cliSum.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, project_id, parent_conversation_id,
        nesting_depth, last_user_input_time, last_user_input_step_index, app_data_dir
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    insCli.run(
      forkCid,
      'Forked CLI investigation',
      'SecretForkToken123',
      4,
      '2026-11-22 10:00:00.000000+00:00',
      '["file:///C:/repo"]',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      'default-cli-project',
      parentCid,
      0,
      '2026-11-22 10:00:00.000000+00:00',
      2,
      'antigravity-cli'
    );
    insCli.run(
      keepCid,
      'Remaining CLI chat',
      'KeepToken456',
      2,
      '2026-11-22 09:00:00.000000+00:00',
      '["file:///C:/repo"]',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      'default-cli-project',
      '',
      0,
      '2026-11-22 09:00:00.000000+00:00',
      0,
      'antigravity-cli'
    );
    cliSum
      .prepare('INSERT INTO conversations_fts (conversation_id, title, preview) VALUES (?, ?, ?)')
      .run(forkCid, 'Forked CLI investigation', 'SecretForkToken123');
    cliSum
      .prepare('INSERT INTO conversations_fts (conversation_id, title, preview) VALUES (?, ?, ?)')
      .run(keepCid, 'Remaining CLI chat', 'KeepToken456');
    cliSum
      .prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)')
      .run(forkCid, parentCid);
    cliSum.close();

    // CLI jetbox_summaries_proto.pb containing both forkCid & keepCid
    const makeMapEntry = (id) =>
      encodeProtoBytesField(
        1,
        Buffer.concat([encodeProtoStringField(1, id), encodeProtoBytesField(2, Buffer.from([0x0a, 0x01, 0x41]))])
      );
    writeFileSync(
      join(cliRoot, 'jetbox_summaries_proto.pb'),
      Buffer.concat([makeMapEntry(forkCid), makeMapEntry(keepCid)])
    );

    // Cache JSON files referencing forkCid & keepCid
    writeFileSync(
      join(cliRoot, 'cache', 'last_conversations.json'),
      JSON.stringify({ '/repo/a': forkCid, '/repo/b': keepCid }, null, 2),
      'utf8'
    );
    writeFileSync(
      join(cliRoot, 'cache', 'conversation_metadata.json'),
      JSON.stringify(
        {
          conversations: {
            [forkCid]: { summary: { Title: 'Forked CLI investigation' } },
            [keepCid]: { summary: { Title: 'Remaining CLI chat' } },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const deskSum = initSummaryDb(join(deskRoot, 'conversation_summaries.db'));
    deskSum.close();

    // Catalog includes /fork session
    const cat = getSessionMigrationCatalog({ geminiDir });
    assert.ok(cat.sessionsByClient.cli.some((s) => s.cascadeId === forkCid));

    const moveRes = migrateSessions(
      {
        sourceClient: 'cli',
        targetClient: 'desktop',
        mode: 'move',
        cascadeIds: [forkCid],
        targetProjectId: 'outside-of-project',
      },
      { geminiDir, backupDir }
    );
    assert.equal(moveRes.ok, true);
    assert.equal(moveRes.migratedCount, 1);

    // Verify source FTS5, conversation_parents, proto index, caches, and presence lock are all cleaned
    assert.equal(existsSync(join(cliRoot, 'presence', `${forkCid}.lock`)), false);
    assert.equal(existsSync(join(cliRoot, 'presence', `${keepCid}.lock`)), true);
    assert.equal(existsSync(join(cliRoot, 'brain', forkCid, 'diagram.png')), true, 'Preserves source brain media');

    const verifySum = new DatabaseSync(join(cliRoot, 'conversation_summaries.db'), { readOnly: true });
    assert.equal(
      verifySum.prepare('SELECT count(*) AS c FROM conversation_parents WHERE conversation_id = ?').get(forkCid).c,
      0
    );
    assert.equal(
      verifySum.prepare("SELECT count(*) AS c FROM conversations_fts WHERE conversations_fts MATCH 'SecretForkToken123'").get().c,
      0
    );
    assert.equal(
      verifySum.prepare("SELECT count(*) AS c FROM conversations_fts WHERE conversations_fts MATCH 'KeepToken456'").get().c,
      1
    );
    verifySum.close();

    const remainingProtoIds = parseSummaryProtoIndexIds(
      readFileSync(join(cliRoot, 'jetbox_summaries_proto.pb')),
      { isDesktop: false, strict: true }
    );
    assert.equal(remainingProtoIds.has(forkCid), false);
    assert.equal(remainingProtoIds.has(keepCid), true);

    const lastConv = JSON.parse(readFileSync(join(cliRoot, 'cache', 'last_conversations.json'), 'utf8'));
    assert.equal(lastConv['/repo/a'], undefined);
    assert.equal(lastConv['/repo/b'], keepCid);

    const metaCache = JSON.parse(readFileSync(join(cliRoot, 'cache', 'conversation_metadata.json'), 'utf8'));
    assert.equal(metaCache.conversations[forkCid], undefined);
    assert.ok(metaCache.conversations[keepCid]);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Session migration re-keys permanent SQLite ledger, blocks running/locked stores, and cascades source subagents/history/sidecar cleanup', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-mig-hardening-'));
  const geminiDir = join(tempRoot, 'gemini');
  const backupDir = join(tempRoot, 'backups');

  try {
    const { createTrajectoryCacheStore } = await import('../backend/storage/cache/store.mjs');
    const { acquireStoreLock } = await import('../backend/sessions/cleanup/transaction.mjs');
    const { scanLocalSessions } = await import('../backend/sessions/scan.mjs');

    const cliRoot = join(geminiDir, 'antigravity-cli');
    const deskRoot = join(geminiDir, 'antigravity');
    for (const r of [cliRoot, deskRoot]) {
      mkdirSync(join(r, 'conversations'), { recursive: true });
      mkdirSync(join(r, 'annotations'), { recursive: true });
      mkdirSync(join(r, 'brain'), { recursive: true });
      mkdirSync(join(r, 'sidecar_data', 'p', 'panel', 'events'), { recursive: true });
      const sdb = initSummaryDb(join(r, 'conversation_summaries.db'));
      sdb.close();
    }

    const parentCid = 'b1111111-1111-4111-8111-111111111101';
    const subCid = 'b1111111-1111-4111-8111-111111111102';
    const cloneSrcCid = 'b1111111-1111-4111-8111-111111111103';

    createConvDb(join(cliRoot, 'conversations', `${parentCid}.db`), {
      cid: parentCid,
      tid: parentCid,
      source: 17,
      promptText: 'Parent CLI session',
      stepCount: 2,
    });
    createConvDb(join(cliRoot, 'conversations', `${subCid}.db`), {
      cid: subCid,
      tid: subCid,
      source: 16,
      parentConversationId: parentCid,
      rootConversationId: parentCid,
      nestingDepth: 1,
      promptText: 'Nested CLI subagent',
      stepCount: 2,
    });
    createConvDb(join(cliRoot, 'conversations', `${cloneSrcCid}.db`), {
      cid: cloneSrcCid,
      tid: cloneSrcCid,
      source: 17,
      promptText: 'Clone CLI session',
      stepCount: 2,
    });

    mkdirSync(join(cliRoot, 'brain', cloneSrcCid, '.system_generated', 'logs'), { recursive: true });
    writeFileSync(join(cliRoot, 'brain', cloneSrcCid, 'diagram.png'), 'IMG', 'utf8');
    writeFileSync(
      join(cliRoot, 'brain', cloneSrcCid, '.system_generated', 'logs', 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 5000, output_tokens: 500, content: 'ok' })}\n`,
      'utf8'
    );
    writeFileSync(
      join(cliRoot, 'history.jsonl'),
      `${JSON.stringify({ conversationId: parentCid, prompt: 'secret' })}\n${JSON.stringify({ conversationId: cloneSrcCid, prompt: 'keep' })}\n`,
      'utf8'
    );
    writeFileSync(
      join(cliRoot, 'sidecar_data', 'p', 'panel', 'events', 'evt-parent.json'),
      JSON.stringify({ conversationId: parentCid }),
      'utf8'
    );

    const ledgerStore = createTrajectoryCacheStore({
      sqliteFilePath: join(tempRoot, 'ledger.sqlite'),
      enableSqlite: true,
    });
    ledgerStore.setCachedTrajectory(parentCid, {
      title: 'Parent CLI session',
      appSource: 'cli',
      steps: [{ stepIndex: 1, createdAtMs: 1795000000000, inputTokens: 12000, outputTokens: 3000, isComplete: true }],
    });
    ledgerStore.flushTrajectoryCacheNow();

    // 1. Source running guard blocks move mode with 409 source_locked
    const blockedRun = migrateSessions(
      { sourceClient: 'cli', targetClient: 'desktop', mode: 'move', cascadeIds: [parentCid] },
      {
        geminiDir,
        backupDir,
        runningClientsOverride: { desktop: true, cli: true, ide_legacy: false, checked: true },
      }
    );
    assert.equal(blockedRun.ok, false);
    assert.equal(blockedRun.status, 409);
    assert.equal(blockedRun.error, 'source_locked');

    // 2. Store lock guard blocks concurrent move with 409 store_locked
    const releaseCliLock = acquireStoreLock(cliRoot);
    const blockedLock = migrateSessions(
      { sourceClient: 'cli', targetClient: 'desktop', mode: 'move', cascadeIds: [parentCid] },
      { geminiDir, backupDir }
    );
    releaseCliLock();
    assert.equal(blockedLock.ok, false);
    assert.equal(blockedLock.status, 409);
    assert.equal(blockedLock.error, 'store_locked');

    // 3. Move parentCid -> Desktop while Desktop is open and CLI is idle: re-keys ledger & cleans nested subagent + history + sidecar
    const moveRes = migrateSessions(
      { sourceClient: 'cli', targetClient: 'desktop', mode: 'move', cascadeIds: [parentCid] },
      {
        geminiDir,
        backupDir,
        cacheStore: ledgerStore,
        runningClientsOverride: { desktop: true, cli: false, ide_legacy: false, checked: true },
      }
    );
    assert.equal(moveRes.ok, true);
    const newParentCid = moveRes.results[0].newCascadeId;
    assert.equal(ledgerStore.getCachedTrajectory(parentCid), undefined);
    assert.ok(ledgerStore.getCachedTrajectory(newParentCid));
    ledgerStore.clearCache({ liveCascadeIds: [newParentCid] });
    assert.equal(ledgerStore.listCachedTrajectoryEntries().length, 0);

    assert.equal(existsSync(join(cliRoot, 'conversations', `${subCid}.db`)), false, 'Cascades nested subagent DB cleanup');
    assert.equal(readFileSync(join(cliRoot, 'history.jsonl'), 'utf8').includes(parentCid), false);
    assert.equal(existsSync(join(cliRoot, 'sidecar_data', 'p', 'panel', 'events', 'evt-parent.json')), false);

    const afterScan = scanLocalSessions({
      geminiDir,
      backupDir,
      runningClientsOverride: { desktop: false, cli: false, ide_legacy: false, checked: true },
    });
    assert.equal(afterScan.sessions.some((s) => s.sessionId === subCid), false);

    // 4. Clone cloneSrcCid -> Desktop excludes .system_generated logs and exposes foreign step bounds
    const cloneRes = migrateSessions(
      { sourceClient: 'cli', targetClient: 'desktop', mode: 'clone', cascadeIds: [cloneSrcCid] },
      { geminiDir, backupDir }
    );
    assert.equal(cloneRes.ok, true);
    const clonedCid = cloneRes.results[0].newCascadeId;
    assert.equal(existsSync(join(deskRoot, 'brain', clonedCid, 'diagram.png')), true);
    assert.equal(existsSync(join(deskRoot, 'brain', clonedCid, '.system_generated')), false);
    const clonedDbPath = join(deskRoot, 'conversations', `${clonedCid}.db`);
    assert.equal(readLocalSqliteTrajectory(clonedDbPath, { cascadeId: clonedCid }), null);
    const withBounds = readLocalSqliteTrajectory(clonedDbPath, {
      cascadeId: clonedCid,
      includeForeignStepBounds: true,
    });
    assert.equal(withBounds?.hasForeignOriginSteps, true);
    assert.ok(Number(withBounds?.maxForeignOriginStepIndex) >= 1);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
