import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatchBridgeApiRequest } from '../backend/api/router.mjs';
import { invalidateSessionPages, shutdownSessionPages } from '../backend/sessions/pages.mjs';
import { createMockDom } from './mock-dom.mjs';

const sessionId = (index) => '00000000-0000-4000-8000-' + String(index).padStart(12, '0');

test('session stream previews bounded replayable pages, updates changed attachments and cancels readers', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'session-pages-'));
  t.after(async () => {
    invalidateSessionPages();
    await shutdownSessionPages();
    rmSync(root, { recursive: true, force: true });
  });
  const client = join(root, 'antigravity');
  const attachments = join(client, 'brain', sessionId(0), 'nested');
  const tooDeep = join(client, 'brain', sessionId(1), ...Array(15).fill('d'));
  mkdirSync(join(client, 'conversations'), { recursive: true });
  mkdirSync(attachments, { recursive: true });
  mkdirSync(tooDeep, { recursive: true });
  writeFileSync(join(tooDeep, 'excluded.bin'), 'excluded');
  const image = join(attachments, 'example.bin');
  writeFileSync(image, 'image');
  for (let i = 0; i < 120; i += 1) writeFileSync(join(client, 'conversations', `${sessionId(i)}.pb`), 'pb');
  const newest = new Date(Date.now() + 10000);
  utimesSync(join(client, 'conversations', `${sessionId(0)}.pb`), newest, newest);
  const options = {
    sessionOptions: {
      geminiDir: root,
      skipRecovery: true,
      runningClientsOverride: { checked: true, desktop: false, cli: false, ide_legacy: false },
      cacheStore: { listCachedTrajectoryEntries: () => [[sessionId(0), { steps: [{ inputTokens: 7 }] }]] },
    },
  };
  const request = (payload) =>
    dispatchBridgeApiRequest('/api/sessions/list', 'POST', { stream: true, ...payload }, options);
  async function read(scanId, index, includePreview = true) {
    for (;;) {
      const response = await request({ scanId, index, includePreview });
      assert.equal(response.status, 200, response.body);
      const page = JSON.parse(response.body);
      if (!page.pending) return page;
      scanId = page.scanId;
    }
  }
  async function collect(page) {
    const rows = [];
    while (!page.done) {
      assert.ok(page.sessions.length <= 96);
      if (!page.preview) rows.push(...page.sessions);
      page = await read(page.scanId, page.index + 1);
    }
    assert.equal(rows.length, page.catalog.counts.total);
    return { rows, counts: page.catalog.counts };
  }
  const first = await read(undefined, 0);
  assert.equal(first.preview, true);
  assert.equal(first.sessions.length, 96);
  assert.equal(first.sessions[0].sizePending, true);
  assert.deepEqual(await read(first.scanId, 0), first);
  const cold = await collect(first);
  assert.equal(cold.counts.total, 120);
  assert.equal(cold.counts.totalSizeBytes, 245);
  assert.equal(cold.rows.find((r) => r.sessionId === sessionId(0)).telemetry.totalTokens, 7);
  assert.equal(cold.rows.find((r) => r.sessionId === sessionId(1)).sizeTruncated, true);
  const warm = await collect(await read(undefined, 0));
  assert.deepEqual(warm, cold);
  writeFileSync(image, 'larger attachment');
  // OS notifications may arrive after the write has returned.
  let updated;
  const deadline = Date.now() + 5000;
  do {
    const refresh = await read(undefined, 0, false);
    assert.equal(refresh.preview, false);
    updated = await collect(refresh);
    if (updated.counts.totalSizeBytes === 257) break;
    await new Promise((resolve) => setTimeout(resolve, 30));
  } while (Date.now() < deadline);
  assert.equal(updated.counts.totalSizeBytes, 257);
  const abandoned = await read(undefined, 0);
  assert.equal((await request({ scanId: abandoned.scanId, cancel: true })).status, 200);
  assert.equal((await request({ scanId: abandoned.scanId, index: 1 })).status, 409);
});

test('a 3000-row session list supports streamed previews, in-flight ensureLoaded sharing, and range selection across virtual windows', async (t) => {
  const oldDoc = globalThis.document;
  const oldWindow = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = { document };
  t.after(() => {
    globalThis.document = oldDoc;
    globalThis.window = oldWindow;
  });
  const { SessionManagerCard } = await import('../src/components/settings/SessionManagerCard.js');
  const rows = Array.from({ length: 3000 }, (_, i) => ({
    sessionId: sessionId(i),
    clientId: 'desktop',
    title: `Session ${i}`,
    lastModifiedMs: 3000 - i,
    sizeBytes: i,
    canDelete: true,
  }));
  let finish;
  let loadCalls = 0;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const card = SessionManagerCard({
    async loadList({ onPage }) {
      loadCalls += 1;
      onPage({ preview: true, clientId: 'desktop', sessions: rows.slice(0, 96) });
      await gate;
      return { sessions: rows, counts: { total: 3000, byClient: { desktop: 3000 } } };
    },
  });
  const load1 = card.refs.ensureLoaded();
  const load2 = card.refs.ensureLoaded();
  let secondSettledEarly = false;
  void load2.then(() => {
    if (!card.refs.isLoaded()) secondSettledEarly = true;
  });
  const list = card.refs.listEl;
  const mounted = () => list.querySelectorAll('.smgr-item');
  assert.ok(mounted().length > 0 && mounted().length < 32);
  assert.ok(card.refs.toggleAllBtn.hasAttribute('disabled'));
  assert.equal(loadCalls, 1);
  finish();
  await Promise.all([load1, load2]);
  assert.equal(secondSettledEarly, false, 'Concurrent ensureLoaded awaits the active streamed scan');
  const first = mounted()[0];
  first.dispatchEvent({ type: 'click', target: first });
  list.scrollTop = rows.length * 78;
  list.dispatchEvent({ type: 'scroll', target: list });
  const last = mounted().at(-1);
  assert.ok(mounted().length < 32);
  assert.ok(last.getAttribute('data-session-key').endsWith(sessionId(2999)));
  last.dispatchEvent({ type: 'click', target: last, shiftKey: true, preventDefault() {} });
  assert.match(card.refs.batchDeleteBtn.textContent, /3000/);
  card.refs.searchInput.value = sessionId(2000);
  card.refs.searchInput.dispatchEvent({ type: 'input', target: card.refs.searchInput });
  assert.equal(mounted().length, 1);
  assert.ok(mounted()[0].classList.contains('is-checked'));
  card.destroy();
});
