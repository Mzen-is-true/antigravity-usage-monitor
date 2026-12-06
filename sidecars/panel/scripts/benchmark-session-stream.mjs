// Run with: node sidecars/panel/scripts/benchmark-session-stream.mjs (Node 22.13+).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = mkdtempSync(join(tmpdir(), 'session-stream-bench-'));
const client = join(root, 'antigravity');
const conversations = join(client, 'conversations');
const sessionId = (i) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
const attachmentDir = (i) => join(client, 'brain', sessionId(i), 'scratch', 'attachments');
const blob = Buffer.alloc(1024);
const count = 3000;
const hotChild = 5;
const extraFiles = 12000;
const totalBytes = count * 4 + (count * 4 + extraFiles) * blob.length;

function createCluster() {
  mkdirSync(conversations, { recursive: true });
  const db = new DatabaseSync(join(client, 'conversation_summaries.db'));
  try {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER, parent_conversation_id TEXT,
      nesting_depth INTEGER, last_modified_time TEXT, workspace_uris TEXT, status TEXT, project_id TEXT, app_data_dir TEXT
    ); BEGIN`);
    const insert = db.prepare(`INSERT INTO conversation_summaries
      (conversation_id, title, step_count, parent_conversation_id, nesting_depth)
      VALUES (?, ?, 1, ?, ?)`);
    for (let i = 0; i < count; i += 1) {
      const child = i % 6 === 5;
      insert.run(sessionId(i), `Cluster ${i}`, child ? sessionId(i - 5) : '', child ? 1 : 0);
      writeFileSync(join(conversations, `${sessionId(i)}.pb`), 'data');
      const dir = attachmentDir(i);
      mkdirSync(dir, { recursive: true });
      for (let k = 0; k < 4; k += 1) writeFileSync(join(dir, `${k}.bin`), blob);
    }
    for (let i = 0; i < extraFiles; i += 1) {
      const dir = join(attachmentDir(hotChild), `group-${Math.floor(i / 250)}`);
      if (i % 250 === 0) mkdirSync(dir);
      writeFileSync(join(dir, `${i}.bin`), blob);
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

let shutdownSessionPages = null;
try {
  process.env.USAGE_MONITOR_APP_DATA_DIR = join(root, 'sidecar');
  createCluster();
  const [{ dispatchBridgeApiRequest }, pagesMod] = await Promise.all([
    import('../backend/api/router.mjs'),
    import('../backend/sessions/pages.mjs'),
  ]);
  shutdownSessionPages = pagesMod.shutdownSessionPages;
  const options = {
    sessionOptions: {
      geminiDir: root,
      skipRecovery: true,
      runningClientsOverride: { checked: true, desktop: false, cli: false, ide_legacy: false },
    },
  };
  async function measure(label, extraBytes = 0) {
    const start = performance.now();
    let previous = start;
    let maxGap = 0;
    function heartbeat() {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - previous);
      previous = now;
    }
    const timer = setInterval(heartbeat, 10);
    let scanId;
    let firstPageMs;
    const includePreview = label === 'cold';
    let index = 0;
    let previewRows = 0;
    let visible = 0;
    let parent;
    try {
      for (;;) {
        const response = await dispatchBridgeApiRequest(
          '/api/sessions/list',
          'POST',
          { scanId, index, includePreview },
          options
        );
        assert.equal(response.status, 200, response.body);
        const page = JSON.parse(response.body);
        scanId = page.scanId;
        if (page.pending) continue;
        if (page.done) {
          assert.equal(visible, 2500);
          assert.equal(page.catalog.counts.totalSizeBytes, totalBytes + extraBytes);
          assert.equal(parent.subagentCount, 1);
          assert.equal(parent.sizeBytes, 8 + (8 + extraFiles) * blob.length + extraBytes);
          heartbeat();
          console.log(
            JSON.stringify({
              label,
              visible,
              previewRows,
              totalBytes: page.catalog.counts.totalSizeBytes,
              firstPageMs: Math.round(firstPageMs),
              elapsedMs: Math.round(performance.now() - start),
              maxHeartbeatGapMs: Math.round(maxGap),
            })
          );
          break;
        }
        if (page.sessions.length && firstPageMs === undefined) firstPageMs = performance.now() - start;
        if (page.preview) previewRows += page.sessions.length;
        else {
          visible += page.sessions.length;
          parent ??= page.sessions.find((r) => r.sessionId === sessionId(0));
        }
        index += 1;
      }
    } finally {
      clearInterval(timer);
    }
  }
  await measure('cold');
  for (let round = 1; round <= 3; round += 1) await measure(`warm-${round}`);
  writeFileSync(join(attachmentDir(hotChild), 'added.bin'), blob);
  // Give native directory notifications time to arrive before measuring the refresh.
  await new Promise((resolve) => setTimeout(resolve, 100));
  await measure('one-changed-child', blob.length);
} finally {
  await shutdownSessionPages?.();
  rmSync(root, { recursive: true, force: true });
}
