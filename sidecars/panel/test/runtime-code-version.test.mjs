import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { stripModuleSyntax } from '../scripts/build-bundle.mjs';

function versionFixture(t, { noWatch = false, watchError = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'um-runtime-version-'));
  const panel = join(root, 'sidecars', 'panel');
  const nested = join(panel, 'backend', 'core');
  mkdirSync(nested, { recursive: true });
  mkdirSync(join(panel, 'shared'));
  const tracked = join(nested, 'sample.mjs');
  const metricFile = join(panel, 'backend', 'metrics', 'measurement.mjs');
  mkdirSync(dirname(metricFile), { recursive: true });
  writeFileSync(tracked, 'export const sample = 1;');
  writeFileSync(join(root, 'pricing-catalog.json'), '{}');
  writeFileSync(metricFile, 'export const metric = 1;');
  let now = 1000, reads = 0, stats = 0;
  const watchers = [];
  const context = {
    HERE: panel, LOCAL_CATALOG_FILE: join(root, 'pricing-catalog.json'), basename, join, dirname, existsSync,
    Date: { now: () => now },
    readdirSync: (...args) => { reads++; return readdirSync(...args); },
    statSync: (...args) => { stats++; return statSync(...args); },
  };
  if (!noWatch) context.watch = (dir, options, listener) => {
    assert.equal(options.persistent, false);
    if (watchError) throw new Error('watch unavailable');
    const watcher = new EventEmitter();
    Object.assign(watcher, { dir, options, listener, closed: false, unreferenced: false,
      close() { this.closed = true; }, unref() { this.unreferenced = true; } });
    watchers.push(watcher);
    return watcher;
  };
  const source = readFileSync(new URL('../backend/core/runtime-version.mjs', import.meta.url), 'utf8');
  const runtime = runInNewContext(stripModuleSyntax(source) + '\n({ computeRuntimeCodeVersion });', context);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, panel, nested, tracked, metricFile, watchers, compute: runtime.computeRuntimeCodeVersion,
    advance: ms => { now += ms; }, counts: () => ({ reads, stats }) };
}

test('runtime version computes real stable FNV, caches without I/O, and force reads actual nested candidates', t => {
  const f = versionFixture(t);
  const first = f.compute();
  assert.match(first, /^\d+-3-[0-9a-f]{8}$/);
  const initial = f.counts();
  for (let i = 0; i < 50; i++) assert.equal(f.compute(), first);
  assert.deepEqual(f.counts(), initial);
  assert.equal(f.compute({ force: true }), first);
  assert.ok(f.counts().reads > initial.reads);
  writeFileSync(f.tracked, 'export const sample = 1000000;');
  assert.equal(f.compute(), first);
  assert.notEqual(f.compute({ force: true }), first);
  const active = f.watchers.filter(w => !w.closed);
  assert.equal(new Set(active.map(w => w.dir)).size, active.length);
  assert.ok(active.every(w => w.unreferenced));
  assert.ok(active.some(w => w.dir === f.nested));
  assert.ok(active.some(w => w.dir === f.root));
});

test('runtime version invalidates on a filename-free event and refreshes replaced/created directories', t => {
  const f = versionFixture(t);
  const first = f.compute();
  const oldWatcher = f.watchers.find(w => w.dir === f.nested);
  renameSync(f.nested, f.nested + '-old');
  mkdirSync(f.nested);
  writeFileSync(f.tracked, 'export const recreated = true;');
  oldWatcher.listener('rename', undefined);
  assert.notEqual(f.compute(), first);
  assert.equal(oldWatcher.closed, true);
  const replacement = f.watchers.find(w => w.dir === f.nested && !w.closed);
  assert.ok(replacement);
  const child = join(f.nested, 'child');
  mkdirSync(child);
  writeFileSync(join(child, 'new.mjs'), 'export const nested = true;');
  replacement.listener('rename', 'child');
  f.compute();
  assert.ok(f.watchers.some(w => w.dir === child && !w.closed));
  rmSync(child, { recursive: true });
  f.advance(30000);
  f.compute();
  assert.ok(f.watchers.filter(w => w.dir === child).every(w => w.closed));
});

test('runtime version uses the real 30s TTL without watch and isolates watch failures', t => {
  for (const options of [{ noWatch: true }, { watchError: true }]) {
    const f = versionFixture(t, options);
    const first = f.compute(), initial = f.counts();
    writeFileSync(f.tracked, 'export const changedWithoutEvent = true;');
    f.advance(29999);
    assert.equal(f.compute(), first);
    assert.deepEqual(f.counts(), initial);
    f.advance(1);
    assert.notEqual(f.compute(), first);
  }
});

test('runtime version watcher errors close only that watcher and mark the next call dirty', t => {
  const f = versionFixture(t);
  const first = f.compute();
  const watcher = f.watchers.find(w => w.dir === f.nested);
  writeFileSync(f.tracked, 'export const afterError = true;');
  watcher.emit('error', new Error('directory unavailable'));
  assert.equal(watcher.closed, true);
  assert.notEqual(f.compute(), first);
});

test('runtime version ignores unrelated filenames without scanning or rebuilding directory watchers', t => {
  const f = versionFixture(t);
  const first = f.compute(), initial = f.counts(), watcherCount = f.watchers.length;
  for (const dir of [f.panel, f.root, f.nested]) {
    const watcher = f.watchers.find(w => w.dir === dir && !w.closed);
    for (const eventType of ['change', 'rename']) {
      for (const filename of ['.data', '.git', '.worktrees', 'data', 'test', 'src', 'node_modules', 'dist', 'plan', 'README.md', 'helper.ps1', 'aux.json', 'file.tmp', 'file.bak', 'file.sqlite']) {
        watcher.listener(eventType, filename);
        assert.equal(f.compute(), first);
        assert.deepEqual(f.counts(), initial, dir + ' ' + filename);
        assert.equal(f.watchers.length, watcherCount);
        assert.ok(f.watchers.every(w => !w.closed));
      }
    }
  }
});

test('runtime version still scans for missing filenames, catalog changes, code and child directory events', t => {
  const f = versionFixture(t);
  f.compute();
  for (const [dir, eventType, filename] of [
    [f.panel, 'change', undefined],
    [f.root, 'change', undefined],
    [f.nested, 'change', undefined],
    [f.root, 'change', 'pricing-catalog.json'],
    [f.root, 'rename', Buffer.from('pricing-catalog.json')],
    [f.panel, 'change', 'main.mjs'],
    [f.panel, 'change', 'app.js'],
    [f.panel, 'rename', 'backend'],
    [f.panel, 'rename', 'shared'],
    [f.nested, 'change', Buffer.from('sample.mjs')],
    [f.nested, 'rename', 'child'],
    [f.nested, 'rename', 'child.v2'],
  ]) {
    const watcher = f.watchers.find(w => w.dir === dir && !w.closed);
    const before = f.counts();
    watcher.listener(eventType, filename);
    f.compute();
    assert.ok(f.counts().reads > before.reads, dir + ' ' + String(filename));
    assert.equal(watcher.closed, true);
  }
});

test('runtime version ignores JSON/PS1 and does not traverse runtime data or symlinks', t => {
  const f = versionFixture(t);
  const first = f.compute();
  writeFileSync(join(f.nested, 'aux.json'), '{}');
  writeFileSync(join(f.nested, 'helper.ps1'), 'exit 0');
  mkdirSync(join(f.nested, 'data'));
  writeFileSync(join(f.nested, 'data', 'not-runtime.mjs'), 'irrelevant');
  const external = join(f.root, 'external');
  mkdirSync(external);
  writeFileSync(join(external, 'not-shipped.mjs'), 'irrelevant');
  symlinkSync(external, join(f.nested, 'linked'), 'junction');
  assert.equal(f.compute({ force: true }), first);
  writeFileSync(f.metricFile, 'export const metric = 10000;');
  assert.notEqual(f.compute({ force: true }), first);
});

test('runtime version native ESM observes real directory events and unreferenced watchers allow exit', async t => {
  const f = versionFixture(t);
  for (const name of ['paths.mjs', 'runtime-version.mjs']) {
    writeFileSync(join(f.nested, name), readFileSync(new URL(`../backend/core/${name}`, import.meta.url)));
  }
  const script = `
    import { appendFileSync } from 'node:fs';
    import { computeRuntimeCodeVersion } from ${JSON.stringify(pathToFileURL(join(f.nested, 'runtime-version.mjs')).href)};
    const before = computeRuntimeCodeVersion();
    appendFileSync(${JSON.stringify(f.tracked)}, '\\nexport const changed = true;');
    let after = before;
    for (let i = 0; i < 100 && after === before; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      after = computeRuntimeCodeVersion();
    }
    console.log(JSON.stringify({ before, after }));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { timeout: 5000 });
  const result = JSON.parse(stdout.trim());
  assert.notEqual(result.after, result.before);
});
