import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { clearSessionManagerScanCaches } from '../backend/sessions/readers.mjs';
import { scanLocalSessions } from '../backend/sessions/scan.mjs';

test('Session Hub reuses disk entries and refreshes only the notified sessions', (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), 'hub-incremental-'));
  const client = join(root, 'antigravity');
  const brain = join(client, 'brain');
  const annotations = join(client, 'annotations');
  const conversations = join(client, 'conversations');
  const first = '00000000-0000-4000-8000-000000000001';
  const second = '00000000-0000-4000-8000-000000000002';
  const notes = join(brain, first, 'scratch', 'nested', 'notes.txt');
  const titleFile = join(annotations, `${first}.pbtxt`);
  const watchers = new Map();
  const visits = [];
  const realReaddir = fs.readdirSync;
  const realRead = fs.readFileSync;
  const realLstat = fs.lstatSync;
  let watchesAvailable = true;
  t.mock.method(fs, 'watch', (dir, options, notify) => {
    if (!watchesAvailable) throw new Error('unsupported');
    const handle = new EventEmitter();
    handle.close = () => handle.emit('close');
    watchers.set(dir, { notify, handle, options });
    return handle;
  });
  t.mock.method(fs, 'readdirSync', (p, ...args) => {
    visits.push(String(p));
    return realReaddir(p, ...args);
  });
  t.mock.method(fs, 'readFileSync', (p, ...args) => {
    visits.push(String(p));
    return realRead(p, ...args);
  });
  t.mock.method(fs, 'lstatSync', (p, ...args) => {
    visits.push(String(p));
    return realLstat(p, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    clearSessionManagerScanCaches();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  });

  fs.mkdirSync(join(brain, first, 'scratch', 'nested'), { recursive: true });
  fs.mkdirSync(annotations);
  fs.mkdirSync(conversations);
  fs.writeFileSync(notes, 'a');
  for (const id of [first, second]) {
    fs.writeFileSync(join(conversations, `${id}.pb`), 'pb');
    fs.writeFileSync(join(annotations, `${id}.pbtxt`), 'title: "Original"');
  }
  const opts = {
    geminiDir: root,
    skipRecovery: true,
    runningClientsOverride: { checked: true, desktop: false, cli: false, ide_legacy: false },
  };
  const scan = () => scanLocalSessions(opts);
  const pick = (result) => result.sessions.find((row) => row.sessionId === first);
  const cold = scan();
  assert.equal(cold.sessions.length, 2);
  assert.equal(pick(cold).brainSizeBytes, 1);
  assert.equal(watchers.get(brain).options.recursive, true);

  visits.length = 0;
  assert.deepEqual(scan(), cold);
  assert.equal(visits.some((p) => p.includes(first) || p.includes(second)), false);

  fs.writeFileSync(notes, 'longer');
  fs.writeFileSync(titleFile, 'title: "Modified"');
  watchers.get(brain).notify('change', join(first, 'scratch', 'nested', 'notes.txt'));
  watchers.get(annotations).notify('change', `${first}.pbtxt`);
  visits.length = 0;
  const updated = scan();
  assert.equal(pick(updated).title, 'Modified');
  assert.equal(pick(updated).brainSizeBytes, 6);
  assert.equal(visits.some((p) => p.includes(second)), false);

  // Registry and permission changes are independent of a disk notification.
  opts.runningClientsOverride.desktop = true;
  assert.equal(pick(scan()).canDelete, false);
  opts.runningClientsOverride.desktop = false;
  fs.rmSync(join(conversations, `${second}.pb`));
  fs.rmSync(join(annotations, `${second}.pbtxt`));
  watchers.get(conversations).notify('rename', `${second}.pb`);
  watchers.get(annotations).notify('rename', `${second}.pbtxt`);
  assert.deepEqual(scan().sessions.map((row) => row.sessionId), [first]);

  fs.writeFileSync(notes, 'unknown filename');
  watchers.get(brain).notify('change', null);
  assert.equal(pick(scan()).brainSizeBytes, 16);
  watchesAvailable = false;
  watchers.get(brain).handle.emit('error', new Error('lost watch'));
  fs.writeFileSync(notes, 'poll');
  assert.equal(pick(scan()).brainSizeBytes, 4);
  fs.writeFileSync(notes, 'poll again');
  assert.equal(pick(scan()).brainSizeBytes, 10);
});

test('cached rows follow summary WAL edits, subagent moves and ledger-only changes', (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), 'hub-summary-'));
  const client = join(root, 'antigravity');
  fs.mkdirSync(join(client, 'conversations'), { recursive: true });
  const db = new DatabaseSync(join(client, 'conversation_summaries.db'));
  t.after(() => {
    db.close();
    clearSessionManagerScanCaches();
    fs.rmSync(root, { recursive: true, force: true });
  });
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER, last_modified_time TEXT,
      workspace_uris TEXT, status TEXT, project_id TEXT, parent_conversation_id TEXT,
      nesting_depth INTEGER, app_data_dir TEXT
    );
  `);
  const first = '00000000-0000-4000-8000-000000000001';
  const second = '00000000-0000-4000-8000-000000000002';
  const child = '00000000-0000-4000-8000-000000000003';
  const insert = db.prepare(
    'INSERT INTO conversation_summaries (conversation_id, title, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?)'
  );
  for (const id of [first, second, child]) {
    insert.run(id, id, id === child ? first : '', id === child ? 1 : 0);
    fs.writeFileSync(join(client, 'conversations', `${id}.pb`), 'data');
  }
  let entries = [[first, { steps: [{ inputTokens: 2 }] }]];
  const options = {
    geminiDir: root,
    skipRecovery: true,
    cacheStore: { listCachedTrajectoryEntries: () => entries },
    runningClientsOverride: { checked: true, desktop: false, cli: false, ide_legacy: false },
  };
  const rows = () => new Map(scanLocalSessions(options).sessions.map((row) => [row.sessionId, row]));
  const cold = rows();
  assert.equal(cold.size, 2);
  assert.equal(cold.get(first).sizeBytes, 8);
  assert.equal(cold.get(first).telemetry.totalTokens, 2);
  const warm = rows();
  assert.equal(warm.get(first).subagentCount, 1);
  assert.equal(warm.get(first).sizeBytes, 8);
  db.prepare('UPDATE conversation_summaries SET parent_conversation_id=? WHERE conversation_id=?').run(second, child);
  db.prepare('UPDATE conversation_summaries SET title=? WHERE conversation_id=?').run('Renamed', first);
  entries = [[first, { steps: [{ inputTokens: 5 }] }]];
  const changed = rows();
  assert.equal(changed.get(first).sizeBytes, 4);
  assert.equal(changed.get(first).title, 'Renamed');
  assert.equal(changed.get(first).subagentCount, 0);
  assert.equal(changed.get(first).telemetry.totalTokens, 5);
  assert.equal(changed.get(second).sizeBytes, 8);
  assert.equal(changed.get(second).subagentCount, 1);
});
