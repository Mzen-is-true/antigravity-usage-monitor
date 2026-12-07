import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createMockDom } from './mock-dom.mjs';
import { CustomColorPicker } from '../src/components/ui/CustomColorPicker.js';
import { CustomDateTimePicker } from '../src/components/ui/CustomDateTimePicker.js';
import { HostI18nCard } from '../src/components/settings/HostI18nCard.js';
import { SettingsGeneralTab } from '../src/views/settings/SettingsGeneralTab.js';
import { SettingsOtherTab } from '../src/views/settings/SettingsOtherTab.js';
import { attachShadowStyles } from '../src/components/layout/overlayHostAnchors.js';
import {
  flushPendingSettingsWrites,
  saveSettingsPatch,
} from '../src/store/settingsActions.js';
import { stopAsyncTelemetryLoop } from '../src/store/telemetryActions.js';
import { telemetryStore } from '../src/store/telemetryState.js';
import { i18nStore, setI18nLanguage, t } from '../src/i18n/index.js';
import { SUPPORTED_LOCALE_ENTRIES } from '../shared/settings-normalization.mjs';

test('CustomColorPicker separates rAF-coalesced drag onPreview from single pointerup onChange commit', (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;

  const rafQueue = [];
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    requestAnimationFrame: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelAnimationFrame: () => {},
    addEventListener() {},
    removeEventListener() {},
  };

  let picker = null;
  t.after(() => {
    picker?.destroy();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const previews = [];
  const commits = [];
  picker = CustomColorPicker({
    value: '#3b82f6',
    onPreview: (hex) => previews.push(hex),
    onChange: (hex) => commits.push(hex),
  });
  document.body.appendChild(picker.el);

  const svPad = picker.el.querySelector('.cp-sv-pad');
  assert.ok(svPad, 'SV palette pad renders inside CustomColorPicker');
  svPad.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
  svPad.setPointerCapture = () => {};
  svPad.releasePointerCapture = () => {};

  // Pointerdown starts drag without committing
  svPad.dispatchEvent({
    type: 'pointerdown',
    pointerId: 1,
    clientX: 40,
    clientY: 20,
    preventDefault() {},
  });
  assert.equal(commits.length, 0, 'pointerdown must not commit immediately');

  // 50 rapid pointermove events on document -> zero commits, rAF coalesces previews
  for (let i = 1; i <= 50; i += 1) {
    document.dispatchEvent({
      type: 'pointermove',
      pointerId: 1,
      clientX: 40 + i * 2,
      clientY: 20 + (i % 60),
      preventDefault() {},
    });
  }
  assert.equal(commits.length, 0, '50 drag pointermove events must produce 0 onChange commits');
  assert.ok(rafQueue.length <= 2, 'rAF coalesces rapid drag moves without queuing 50 callbacks');
  while (rafQueue.length > 0) rafQueue.shift()();
  assert.ok(previews.length >= 1, 'onPreview fires with live dragged hex');

  // External setValue during active drag must not clobber user drag state
  const draggedHex = previews[previews.length - 1];
  picker.setValue('#112233');
  assert.equal(
    picker.el.querySelector('.cp-hex-input').value.toLowerCase(),
    draggedHex.toLowerCase(),
    'External setValue is ignored while pointer drag is active'
  );

  // Pointerup on document commits exactly once with the final dragged hex
  document.dispatchEvent({
    type: 'pointerup',
    pointerId: 1,
    clientX: 140,
    clientY: 70,
    preventDefault() {},
  });
  assert.equal(commits.length, 1, 'pointerup emits exactly 1 onChange commit');
  assert.equal(
    commits[0].toLowerCase(),
    picker.el.querySelector('.cp-hex-input').value.toLowerCase()
  );
});

test('saveSettingsPatch coalesces concurrent bursts into <=2 POSTs, skips no-ops, supports debounceMs, and rolls back cleanly', async (t) => {
  const prevWin = globalThis.window;
  const prevTel = telemetryStore.getState().telemetry;

  const baseSettings = {
    language: 'zh-CN',
    themeAccent: 'host',
    fontScale: 'md',
    windowMountMode: 'dual',
    enableWindowOverlay: true,
    metricStageRules: {},
  };
  const serverDisk = { ...baseSettings };
  telemetryStore.setState({ telemetry: { settings: { ...baseSettings } } }, { sync: true });

  let postCount = 0;
  const postedBodies = [];
  let releaseFirstPost = null;
  let failNextPost = false;

  globalThis.window = {
    location: { pathname: '/' },
    sidecar: {
      fetch: async (url, opts = {}) => {
        if (opts.method === 'POST' && url === '/api/settings') {
          postCount += 1;
          const body = JSON.parse(opts.body);
          postedBodies.push(body);
          if (failNextPost) {
            failNextPost = false;
            return { ok: false, status: 500, json: async () => ({ error: 'disk write failed' }) };
          }
          if (postCount === 1) {
            return new Promise((resolve) => {
              releaseFirstPost = () => {
                Object.assign(serverDisk, body);
                resolve({ ok: true, status: 200, json: async () => ({ ...serverDisk }) });
              };
            });
          }
          Object.assign(serverDisk, body);
          return { ok: true, status: 200, json: async () => ({ ...serverDisk }) };
        }
        return { ok: true, status: 200, json: async () => ({ settings: { ...serverDisk } }) };
      },
    },
    addEventListener() {},
    removeEventListener() {},
  };

  t.after(async () => {
    await flushPendingSettingsWrites();
    stopAsyncTelemetryLoop();
    telemetryStore.setState({ telemetry: prevTel }, { sync: true });
    globalThis.window = prevWin;
  });

  // 1. No-op dedupe: writing unchanged value sends 0 POSTs
  await saveSettingsPatch({ themeAccent: 'host' });
  assert.equal(postCount, 0, 'Unchanged setting value skips POST completely');

  // 2. Burst of 20 rapid writes while 1st POST is in-flight -> coalesces into <=2 POSTs total
  const burstPromises = [];
  for (let i = 0; i < 20; i += 1) {
    const accent = i % 2 === 0 ? 'blue' : 'violet';
    const scale = i === 19 ? 'lg' : 'sm';
    burstPromises.push(saveSettingsPatch({ themeAccent: accent, fontScale: scale }));
  }
  assert.equal(postCount, 1, 'Only 1 POST is in-flight during burst');
  assert.equal(typeof releaseFirstPost, 'function');
  releaseFirstPost();
  await Promise.all(burstPromises);

  assert.equal(postCount, 2, '20 concurrent writes coalesce into exactly 2 POSTs (in-flight + trailing)');
  assert.deepEqual(postedBodies[1], { themeAccent: 'violet', fontScale: 'lg' });
  assert.equal(telemetryStore.getState().telemetry.settings.themeAccent, 'violet');
  assert.equal(telemetryStore.getState().telemetry.settings.fontScale, 'lg');

  // 3. Debounced writes coalesce into a single POST and flushPendingSettingsWrites drains immediately
  const debounced = [];
  for (let i = 0; i < 10; i += 1) {
    debounced.push(saveSettingsPatch({ fontScale: i === 9 ? 'xl' : 'sm' }, { debounceMs: 500 }));
  }
  assert.equal(postCount, 2, 'Debounced writes do not fire immediately');
  await flushPendingSettingsWrites();
  await Promise.all(debounced);
  assert.equal(postCount, 3, '10 debounced writes flush as 1 single POST');
  assert.deepEqual(postedBodies[2], { fontScale: 'xl' });

  // 4. Rollback on failed write restores exact pre-failure telemetry reference
  const beforeFail = telemetryStore.getState().telemetry;
  failNextPost = true;
  await assert.rejects(saveSettingsPatch({ themeAccent: 'rose' }), /disk write failed/);
  assert.equal(telemetryStore.getState().telemetry, beforeFail);
  assert.equal(telemetryStore.getState().telemetry.settings.themeAccent, 'violet');
});

test('CustomDateTimePicker supports month/year grid, range ribbons, editable time inputs, time drawer, and footer shortcuts', (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLocale = i18nStore.getState().locale;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
  };
  setI18nLanguage('zh-CN');

  let picker = null;
  t.after(() => {
    picker?.destroy();
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const startMs = new Date(2026, 11, 6, 3, 55, 0, 0).getTime();
  const endMs = new Date(2026, 11, 10, 18, 30, 0, 0).getTime();
  const updates = [];

  picker = CustomDateTimePicker({
    modelValue: startMs,
    rangeStartMs: startMs,
    rangeEndMs: endMs,
    rangeRole: 'start',
    onUpdateModelValue: (ms) => updates.push(ms),
  });
  document.body.appendChild(picker.el);

  // Open popover
  picker.el.querySelector('.dt-trigger').dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(picker.el.classList.contains('is-open'), true);

  // 1. Range classes highlight start (6), interior (7,8,9), and end (10)
  const dayButtons = picker.el
    .querySelectorAll('.dt-day')
    .filter((btn) => !btn.classList.contains('is-outside'));
  const byDay = new Map(dayButtons.map((btn) => [Number(btn.textContent), btn]));
  assert.equal(byDay.get(6).classList.contains('is-range-start'), true);
  assert.equal(byDay.get(6).classList.contains('is-selected'), true);
  assert.equal(byDay.get(8).classList.contains('is-in-range'), true);
  assert.equal(byDay.get(10).classList.contains('is-range-end'), true);
  assert.equal(byDay.get(10).classList.contains('is-range-peer'), true);

  // 2. Year navigation arrows step +/- 1 year cleanly
  const headerToggle = picker.el.querySelector('.dt-month-toggle');
  const navBtns = picker.el.querySelectorAll('.dt-nav-btn');
  const prevYearBtn = navBtns[0];
  const nextYearBtn = navBtns[3];
  assert.equal(headerToggle.querySelector('.text-mono').textContent, '2026-12');
  prevYearBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(headerToggle.querySelector('.text-mono').textContent, '2025-12');
  nextYearBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(headerToggle.querySelector('.text-mono').textContent, '2026-12');

  // 3. Clicking month/year title opens 12-month quick grid and selecting April switches back to day grid
  headerToggle.dispatchEvent({ type: 'click', stopPropagation() {} });
  const monthGrid = picker.el.querySelector('.dt-month-grid');
  assert.equal(monthGrid.hasAttribute('hidden'), false);
  const monthBtns = monthGrid.querySelectorAll('.dt-month-cell');
  assert.equal(monthBtns.length, 12);
  monthBtns[3].dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(monthGrid.hasAttribute('hidden'), true);
  assert.equal(headerToggle.querySelector('.text-mono').textContent, '2026-04');

  // 4. Direct 2-digit editable hour/minute inputs & ArrowUp stepping
  const hourInput = picker.el.querySelector('.dt-time-input.is-hour');
  const minInput = picker.el.querySelector('.dt-time-input.is-minute');
  assert.equal(hourInput.value, '03');
  assert.equal(minInput.value, '55');
  hourInput.value = '14';
  hourInput.dispatchEvent({ type: 'input', target: hourInput });
  minInput.value = '35';
  minInput.dispatchEvent({ type: 'input', target: minInput });
  const latestAfterEdit = new Date(updates[updates.length - 1]);
  assert.equal(latestAfterEdit.getHours(), 14);
  assert.equal(latestAfterEdit.getMinutes(), 35);

  hourInput.dispatchEvent({ type: 'keydown', key: 'ArrowUp', preventDefault() {} });
  assert.equal(new Date(updates[updates.length - 1]).getHours(), 15);

  // 5. Expandable quick time grid drawer has 24 hour cells and 12 5-minute cells
  picker.el.querySelector('.dt-time-grid-toggle').dispatchEvent({ type: 'click', stopPropagation() {} });
  const drawer = picker.el.querySelector('.dt-time-drawer');
  assert.equal(drawer.hasAttribute('hidden'), false);
  const hourCells = drawer.querySelector('.dt-time-grid.is-hours').querySelectorAll('.dt-time-chip');
  const minCells = drawer.querySelector('.dt-time-grid.is-minutes').querySelectorAll('.dt-time-chip');
  assert.equal(hourCells.length, 24);
  assert.equal(minCells.length, 12);
  hourCells[9].dispatchEvent({ type: 'click', stopPropagation() {} });
  minCells[6].dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(new Date(updates[updates.length - 1]).getHours(), 9);
  assert.equal(new Date(updates[updates.length - 1]).getMinutes(), 30);

  // 6. Footer shortcuts (00:00, 23:59, Confirm)
  const quickBtns = picker.el.querySelectorAll('.dt-quick-btn');
  const btn00 = quickBtns.find((b) => b.textContent === '00:00');
  const btn2359 = quickBtns.find((b) => b.textContent === '23:59');
  const confirmBtn = picker.el.querySelector('.dt-confirm-btn');
  btn00.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(new Date(updates[updates.length - 1]).getHours(), 0);
  assert.equal(new Date(updates[updates.length - 1]).getMinutes(), 0);
  btn2359.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(new Date(updates[updates.length - 1]).getHours(), 23);
  assert.equal(new Date(updates[updates.length - 1]).getMinutes(), 59);
  confirmBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(picker.el.classList.contains('is-open'), false);
});

test('HostI18nCard hides collect button, pack bar, and collect result when target language is off', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLocale = i18nStore.getState().locale;
  const { document } = createMockDom();
  globalThis.document = document;

  let currentMockLocale = 'off';
  globalThis.window = {
    location: { pathname: '/' },
    sidecar: {
      fetch: async (url) => {
        if (String(url).includes('/api/host-i18n')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              locale: currentMockLocale,
              depth: 'shallow',
              packs: [
                {
                  locale: 'zh-CN',
                  nativeName: '简体中文',
                  installed: true,
                  installedVersion: '1.1.0',
                  remoteVersion: '1.1.0',
                },
              ],
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    },
    addEventListener() {},
    removeEventListener() {},
  };
  setI18nLanguage('zh-CN');

  let card = null;
  t.after(() => {
    card?.destroy();
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  card = HostI18nCard({});
  document.body.appendChild(card.el);

  // Initial / 'off' state: collectBtn, packBarEl, collectResultBoxEl all hidden
  assert.equal(card.refs.collectBtn.hasAttribute('hidden'), true);
  assert.equal(card.refs.packBarEl.hasAttribute('hidden'), true);
  await card.refs.load(true);
  assert.equal(card.refs.collectBtn.hasAttribute('hidden'), true);
  assert.equal(card.refs.packBarEl.hasAttribute('hidden'), true);
  assert.equal(card.refs.collectResultBoxEl.hasAttribute('hidden'), true);

  // Enabled locale ('zh-CN'): collectBtn & packBarEl visible
  currentMockLocale = 'zh-CN';
  await card.refs.load(true);
  assert.equal(card.refs.collectBtn.hasAttribute('hidden'), false);
  assert.equal(card.refs.packBarEl.hasAttribute('hidden'), false);

  // Returning to 'off': hides collectBtn, packBarEl, and collectResultBoxEl
  currentMockLocale = 'off';
  await card.refs.load(true);
  assert.equal(card.refs.collectBtn.hasAttribute('hidden'), true);
  assert.equal(card.refs.packBarEl.hasAttribute('hidden'), true);
  assert.equal(card.refs.collectResultBoxEl.hasAttribute('hidden'), true);
});

test('UX polish invariants: 608px popover, embedded FX select with auto-refresh, simplified copy, unified mount labels, and slimCapsule CSS', async (ctx) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLocale = i18nStore.getState().locale;
  const { document } = createMockDom();
  globalThis.document = document;

  let fxRefreshCalls = 0;
  globalThis.window = {
    location: { pathname: '/' },
    sidecar: {
      fetch: async (url, opts = {}) => {
        if (String(url).includes('/api/fx-sync') && opts.method === 'POST') {
          fxRefreshCalls += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              fxStatus: {
                source: 'er-api',
                date: '2026-12-06',
                fetchedAtMs: Date.now(),
                rates: { USD: 1, CNY: 6.69, JPY: 150.2 },
              },
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    },
    addEventListener() {},
    removeEventListener() {},
  };

  let genTab = null;
  let otherTab = null;
  ctx.after(() => {
    genTab?.destroy();
    otherTab?.destroy();
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  // 1. Compiled CSS has 608px popover height, zero [data-modern-ui="true"], unified primary .form-label, and slimCapsule drops settings/view CSS while retaining odometer
  const builtCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(builtCss, /\.wm-popover-panel\s*\{[^}]*height:\s*min\(608px,\s*calc\(100vh - 54px\)\);/s);
  assert.match(
    builtCss,
    /\.form-label\s*\{[^}]*font-size:\s*var\(--fs-base-sm\);[^}]*font-weight:\s*600;[^}]*color:\s*var\(--text-primary\);/s
  );
  assert.doesNotMatch(builtCss, /\[data-modern-ui="true"\]/);
  const fakeShadow = document.createElement('div');
  attachShadowStyles(fakeShadow, builtCss, { slimCapsule: true });
  const slimCss = fakeShadow.querySelector('style')?.textContent || '';
  assert.match(slimCss, /\.wm-od-track\s*\{/);
  assert.doesNotMatch(slimCss, /\.settings-developer-section/);

  // 2. Simplified copy & unified mount labels across all 9 locales
  setI18nLanguage('zh-CN');
  assert.equal(
    t('settings.oth.detectExternalQuotaDesc'),
    '检测同账号多设备或共享池的非本机额度消耗，在可用额度进度条中标出'
  );
  assert.equal(
    t('settings.oth.riskyFeaturesDesc'),
    '显示「账号」凭证管理与「模型上下文设置」入口；关闭后立即停用并重锁'
  );
  assert.equal(t('settings.str.mountDual'), '顶部栏');
  assert.equal(t('settings.str.mountComposer'), '输入框');
  for (const { code } of SUPPORTED_LOCALE_ENTRIES) {
    setI18nLanguage(code);
    assert.equal(
      t('settings.str.mountDual'),
      t('settings.str.mountVsCodeTopbar'),
      `mountDual matches mountVsCodeTopbar in ${code}`
    );
    assert.equal(
      t('settings.str.mountComposer'),
      t('settings.str.mountVsCodeComposer'),
      `mountComposer matches mountVsCodeComposer in ${code}`
    );
  }
  setI18nLanguage('zh-CN');

  // 3. SettingsGeneralTab embeds FX rate in Display Currency select and auto-refreshes builtin/stale FX silently
  genTab = SettingsGeneralTab({});
  document.body.appendChild(genTab.el);
  genTab.refs.renderSettings({
    language: 'zh-CN',
    displayCurrency: 'auto',
    themeAccent: 'host',
    fontScale: 'md',
    pluginUpdateMode: 'manual',
  });
  genTab.refs.renderFxStatus({
    source: 'builtin',
    stale: true,
    rates: { USD: 1, CNY: 7.25 },
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(fxRefreshCalls, 1, 'Builtin/stale FX status triggers silent background auto-refresh once');
  const currencyTrigger = genTab.refs.currencySelect.el.querySelector('.select-trigger');
  const currencyLabel = currencyTrigger.querySelector('.select-label').textContent;
  assert.match(currencyLabel, /1 USD ≈ 6\.69/, 'Display Currency select shows merged live FX rate inline');
  currencyTrigger.dispatchEvent({ type: 'click', stopPropagation() {} });
  const firstOptText = genTab.refs.currencySelect.el.querySelector('.select-option').textContent;
  assert.match(firstOptText, /1 USD ≈ 6\.69 CNY/, 'Dropdown option carries full FX rate line');
  assert.match(firstOptText, /ExchangeRate-API/, 'Dropdown option includes FX source metadata');
  currencyTrigger.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.ok(genTab.refs.presetBar, 'Layout preset dropdown is mounted inside General -> Appearance card');
  assert.equal(
    genTab.refs.presetBar.refs.triggerBtn.querySelector('.select-label')?.textContent,
    '默认',
    'Default settings auto-match Default layout preset'
  );
  assert.equal(
    genTab.el.querySelectorAll('.settings-inline-info > .settings-action-desc').length,
    5,
    'All 5 rows inside Interface & Appearance render descriptive subtitles'
  );

  // 4. SettingsOtherTab places Developer Options at the bottom of Cache & Reset card with inline context rows and omits redundant proxy subtitle
  otherTab = SettingsOtherTab({});
  document.body.appendChild(otherTab.el);
  assert.doesNotMatch(
    otherTab.el.textContent,
    /为监控插件与 Antigravity 宿主配置代理/,
    'Redundant Application Proxy card subtitle is removed'
  );
  const maintPanel = otherTab.refs.maintPanel;
  const devSection = otherTab.refs.developerSection;
  assert.ok(maintPanel && devSection);
  assert.equal(maintPanel.querySelector('.settings-developer-section'), devSection);
  assert.ok(devSection.querySelector('.settings-card-divider'));
  assert.equal(
    otherTab.el.children[otherTab.el.children.length - 1],
    maintPanel,
    'Cache & Reset (hosting Developer Options) remains the final card in Other tab'
  );
  assert.ok(
    otherTab.el.querySelectorAll('.settings-context-panel .settings-inline-row').length >= 4,
    'Model Context Settings rows use horizontal inline layout'
  );
});
