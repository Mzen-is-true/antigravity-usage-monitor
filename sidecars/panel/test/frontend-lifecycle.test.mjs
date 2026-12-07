import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createMockDom } from './mock-dom.mjs';
import { SessionMigrationCard } from '../src/components/settings/SessionMigrationCard.js';
import { SessionManagerCard } from '../src/components/settings/SessionManagerCard.js';
import { HostI18nCard } from '../src/components/settings/HostI18nCard.js';
import { resetTelemetryForEndpointSwitch } from '../src/store/telemetryActions.js';
import { telemetryStore } from '../src/store/telemetryState.js';

test('frontend:F06: step table handles empty, threshold and ten-thousand-row sessions with bounded DOM', async (t) => {
  const { restore } = installDom(t);
  window.addEventListener = () => {};
  window.removeEventListener = () => {};
  const { StepTableWidget } = await import('../src/components/widgets/StepTableWidget.js');
  const table = StepTableWidget({});
  t.after(() => { table.destroy(); restore(); });
  const { stepsTablePane, stepsTableEl, stepsTbody, renderStepTable } = table.refs;
  stepsTablePane.clientHeight = 500;
  stepsTablePane.clientWidth = 520;
  for (const count of [0, 1, 80, 81, 10000, 0]) {
    const steps = Array.from({ length: count }, (_, index) => ({ stepIndex: count - index, modelShort: '4-neon', tokPerSec: 50, inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 100 }));
    renderStepTable(steps, `rows-${count}`, ['step', 'model', 'tps'], 'en-US', { allConversationSteps: steps, allowNewRowFade: false });
    const rows = stepsTbody.children.filter(row => !row.classList.contains('step-vspacer') && !row.classList.contains('step-vsizer'));
    assert.equal(stepsTableEl.classList.contains('is-virtualized'), count > 80);
    if (count <= 80) assert.equal(rows.length, count);
    else {
      assert.ok(rows.length > 0 && rows.length < 75, `${count} steps mounted ${rows.length} data rows`);
      assert.equal(rows[0].children[0].textContent, `#${count}`);
    }
  }
});

test('frontend:F04: twenty complete overlay and App lifecycles return owned resources to baseline', async (t) => {
  const { document, docListeners } = createMockDom();
  const previous = { document: globalThis.document, window: globalThis.window };
  const timers = new Map(), frames = new Map(), observers = new Set(), subscriptions = new Set(), listeners = new Map();
  let sequence = 0;
  const schedule = callback => { const id = ++sequence; timers.set(id, callback); return id; };
  t.mock.method(globalThis, 'setTimeout', schedule);
  t.mock.method(globalThis, 'setInterval', schedule);
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id));
  t.mock.method(globalThis, 'clearInterval', id => timers.delete(id));
  const oldGlobals = {};
  for (const name of ['requestAnimationFrame', 'cancelAnimationFrame', 'ResizeObserver', 'MutationObserver']) oldGlobals[name] = globalThis[name];
  globalThis.requestAnimationFrame = callback => { const id = ++sequence; frames.set(id, callback); return id; };
  globalThis.cancelAnimationFrame = id => frames.delete(id);
  class Observer {
    constructor(callback) { this.callback = callback; this.targets = new Set(); }
    observe(target) { this.targets.add(target); observers.add(this); }
    unobserve(target) { this.targets.delete(target); if (!this.targets.size) observers.delete(this); }
    disconnect() { this.targets.clear(); observers.delete(this); }
  }
  globalThis.ResizeObserver = Observer;
  globalThis.MutationObserver = Observer;
  globalThis.document = document;
  globalThis.window = {
    document, innerWidth: 1080, innerHeight: 900, location: { pathname: '/', search: '' },
    requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame,
    addEventListener(type, listener) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(listener); },
    removeEventListener(type, listener) { listeners.get(type)?.delete(listener); },
    getComputedStyle: () => ({ getPropertyValue: () => '', fontSize: '13px', fontFamily: 'sans-serif', lineHeight: '18px', transform: 'none', paddingLeft: '0px', paddingRight: '0px', display: 'block', position: 'static' }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  const { uiStore } = await import('../src/store/uiStore.js');
  const { i18nStore } = await import('../src/i18n/index.js');
  const { buildStructurePreviewTelemetry } = await import('../src/components/settings/structurePreviewMock.js');
  const { mountWindowOverlay } = await import('../src/components/layout/WindowOverlayShell.js');
  const stores = [telemetryStore, uiStore, i18nStore];
  const states = stores.map(store => store.getState());
  const data = buildStructurePreviewTelemetry({ language: 'zh-CN', modernUi: true });
  window.sidecar = { fetch: async url => ({ ok: true, status: 200, json: async () => String(url).includes('host-i18n') ? { ok: true, locale: 'off', depth: 'light', packs: [] } : data }) };
  for (const store of stores) {
    const subscribe = store.subscribe;
    t.mock.method(store, 'subscribe', (...args) => {
      const release = subscribe(...args);
      subscriptions.add(release);
      return () => { subscriptions.delete(release); release(); };
    });
  }
  t.after(() => {
    window.__AGUsageMonitorOverlay?.dispose();
    stores.forEach((store, index) => store.setState(states[index], { sync: true }));
    globalThis.document = previous.document;
    globalThis.window = previous.window;
    Object.assign(globalThis, oldGlobals);
  });
  telemetryStore.setState({ telemetry: data }, { sync: true });
  for (let cycle = 0; cycle < 20; cycle++) {
    const overlay = mountWindowOverlay();
    overlay.open();
    overlay.close();
    overlay.openMulti();
    overlay.closeMulti();
    overlay.dispose();
    overlay.dispose();
    await setImmediate();
    assert.equal(timers.size, 0, `cycle ${cycle}: timers`);
    assert.equal(frames.size, 0, `cycle ${cycle}: frames`);
    assert.equal(observers.size, 0, `cycle ${cycle}: observers`);
    assert.equal(subscriptions.size, 0, `cycle ${cycle}: subscriptions`);
    assert.equal([...listeners.values()].reduce((sum, set) => sum + set.size, 0), 0, `cycle ${cycle}: window listeners`);
    assert.equal([...docListeners.values()].reduce((sum, list) => sum + list.length, 0), 0, `cycle ${cycle}: document listeners`);
    assert.equal(document.getElementById('ag-usage-monitor-capsule'), null);
    assert.equal(document.getElementById('ag-usage-monitor-portal'), null);
  }
  const originalAdd = window.addEventListener;
  const startupFailure = new Error('window blur listener setup failed');
  window.addEventListener = function(type, listener) {
    if (type === 'blur') throw startupFailure;
    originalAdd.call(this, type, listener);
  };
  assert.throws(() => mountWindowOverlay(), error => error === startupFailure);
  await setImmediate();
  assert.equal(timers.size, 0);
  assert.equal(frames.size, 0);
  assert.equal(observers.size, 0);
  assert.equal(subscriptions.size, 0);
  assert.equal([...listeners.values()].reduce((sum, set) => sum + set.size, 0), 0);
  assert.equal([...docListeners.values()].reduce((sum, list) => sum + list.length, 0), 0);
  assert.equal(document.getElementById('ag-usage-monitor-capsule'), null);
  assert.equal(document.getElementById('ag-usage-monitor-portal'), null);
});

test('frontend:F04: a destroyed header reports the original update error without changing UI', async (t) => {
  const { restore } = installDom(t);
  const { TopSessionHeader } = await import('../src/components/layout/TopSessionHeader.js');
  const { uiStore } = await import('../src/store/uiStore.js');
  const previous = uiStore.getState();
  const request = deferred();
  const original = new TypeError('unexpected plugin update failure');
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args));
  window.sidecar = { fetch: () => request.promise };
  const header = TopSessionHeader();
  t.after(() => { header.destroy(); uiStore.setState(previous, { sync: true }); restore(); });
  const button = header.el.querySelector('.update-badge-btn');
  button.dispatchEvent({ type: 'click' });
  header.destroy();
  const text = button.textContent;
  uiStore.setState({ activeView: 'overview' }, { sync: true });
  request.reject(original);
  await setImmediate();
  assert.equal(uiStore.getState().activeView, 'overview');
  assert.equal(button.textContent, text);
  assert.equal(button.hasAttribute('disabled'), true);
  assert.equal(logged.length, 1);
  assert.equal(logged[0][1], original);
});

test('frontend:F04: unknown Shadow stylesheet errors propagate without a second mounting attempt', async (t) => {
  const { document, restore } = installDom(t);
  const previous = globalThis.CSSStyleSheet;
  const { attachShadowStyles } = await import('../src/components/layout/overlayHostAnchors.js');
  const original = new TypeError('unexpected stylesheet construction failure');
  globalThis.CSSStyleSheet = class { replaceSync() { throw original; } };
  const shadow = document.createElement('div');
  shadow.adoptedStyleSheets = [];
  t.after(() => { globalThis.CSSStyleSheet = previous; restore(); });
  assert.throws(() => attachShadowStyles(shadow, 'body { color: red; }'), error => error === original);
  assert.equal(shadow.children.length, 0);
});

test('frontend:F04: overlay panels cancel owned layout frames and ignore callbacks after disposal', async (t) => {
  const { document, restore } = installDom(t);
  const previous = { request: globalThis.requestAnimationFrame, cancel: globalThis.cancelAnimationFrame };
  const { uiStore } = await import('../src/store/uiStore.js');
  const ui = uiStore.getState();
  const frames = new Map();
  let id = 0, disposed = false, layouts = 0;
  globalThis.requestAnimationFrame = callback => { frames.set(++id, callback); return id; };
  globalThis.cancelAnimationFrame = frameId => frames.delete(frameId);
  const { createOverlayPanels } = await import('../src/components/layout/overlay/overlayPanels.js');
  const panels = createOverlayPanels({ capsuleBtn: document.createElement('button'), multiBtn: document.createElement('button'), topbarUpdateBtn: document.createElement('button'), carryOverPointer: null, isDisposed: () => disposed, positionFloatingElements: () => layouts++, renderCapsuleTelemetry() {}, inspectSessionInMonitor() {} });
  t.after(() => { panels.destroy(); globalThis.requestAnimationFrame = previous.request; globalThis.cancelAnimationFrame = previous.cancel; uiStore.setState(ui, { sync: true }); restore(); });
  panels.setMultiOpen(true);
  assert.equal(frames.size, 1);
  const callbacks = [...frames.values()];
  disposed = true;
  panels.destroy();
  assert.equal(frames.size, 0);
  const before = layouts;
  for (const callback of callbacks) callback();
  panels.setMultiOpen(true);
  assert.equal(layouts, before);
  assert.equal(frames.size, 0);
});

test('frontend:F04: failed overlay table measurement restores widths and preserves the original error', async (t) => {
  const { document, restore } = installDom(t);
  const { createOverlayPlacement } = await import('../src/components/layout/overlay/overlayPlacement.js');
  window.innerWidth = 1000;
  window.innerHeight = 800;
  const capsuleHost = document.createElement('div');
  const capsuleBtn = document.createElement('button');
  capsuleBtn.getBoundingClientRect = () => ({ left: 400, top: 10, right: 600, bottom: 34, width: 200, height: 24 });
  const popoverEl = document.createElement('div');
  const pane = document.createElement('div');
  pane.className = 'table-viewport is-step-table';
  const table = document.createElement('table');
  table.className = 'steps-data-table is-cols-locked';
  table.style.width = '120px';
  table.style.minWidth = '450px';
  const head = document.createElement('thead');
  const th = document.createElement('th');
  th.style.width = '120px';
  head.appendChild(th);
  table.appendChild(head);
  pane.appendChild(table);
  popoverEl.appendChild(pane);
  const original = new TypeError('original table measurement failure');
  table.getBoundingClientRect = () => { throw original; };
  const placement = createOverlayPlacement({ capsuleHost, portalHost: document.createElement('div'), capsuleBtn, multiBtn: document.createElement('button'), topbarUpdateBtn: document.createElement('button'), panels: { elements: { popoverEl, hoverTipEl: document.createElement('div'), multiPanelEl: document.createElement('div') }, popoverOpen: true, multiOpen: false, tooltipOpen: false, refreshActiveViewScrollbars() {} }, theme: { ensureWorkbenchThemeObserved() {} }, isDisposed: () => false, getTelemetry: () => ({ settings: { popoverWidthMode: 'auto', fontScale: 'md' } }), resolveEffectiveShowMulti: () => true });
  t.after(() => { placement.dispose(); restore(); });
  assert.throws(() => placement.positionFloatingElements(), error => error === original);
  assert.equal(table.style.width, '120px');
  assert.equal(table.style.minWidth, '450px');
  assert.equal(th.style.width, '120px');
  assert.equal(table.classList.contains('is-cols-locked'), true);
});

async function browserAvoidanceFixture(t) {
  const { document, restore } = installDom(t);
  const { createOverlayPlacement } = await import('../src/components/layout/overlay/overlayPlacement.js');
  const oldGlobals = {};
  const observers = [], frames = new Map();
  let frameId = 0, disposed = false;
  for (const name of ['ResizeObserver', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    oldGlobals[name] = globalThis[name];
  }
  class Observer {
    constructor(callback) { this.callback = callback; this.targets = new Set(); observers.push(this); }
    observe(el) { this.targets.add(el); }
    disconnect() { this.targets.clear(); }
  }
  globalThis.ResizeObserver = Observer;
  globalThis.MutationObserver = Observer;
  globalThis.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
  globalThis.cancelAnimationFrame = id => frames.delete(id);
  window.innerWidth = 1718;
  window.innerHeight = 1020;
  window.getComputedStyle = el => ({ display: el.style.display || 'block', visibility: el.style.visibility || 'visible', transform: 'none', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' });
  const rect = (left, width, top = 0, height = 900) => ({ left, right: left + width, top, bottom: top + height, width, height });
  const nav = document.createElement('div');
  nav.setAttribute('role', 'navigation');
  nav.getBoundingClientRect = () => rect(0, 256);
  document.body.appendChild(nav);
  const browserContainer = document.createElement('div');
  const browserPane = document.createElement('div');
  browserPane.setAttribute('data-testid', 'builtin-browser-pane');
  let boundary = 724;
  browserPane.getBoundingClientRect = () => rect(boundary, window.innerWidth - boundary - 8, 110, 900);
  browserContainer.appendChild(browserPane);
  const capsuleHost = document.createElement('div');
  const portalHost = document.createElement('div');
  document.body.appendChild(capsuleHost);
  document.body.appendChild(portalHost);
  const capsuleBtn = document.createElement('button');
  capsuleBtn.getBoundingClientRect = () => rect(600, 200, 6, 26);
  const topbarUpdateBtn = document.createElement('button');
  topbarUpdateBtn.setAttribute('hidden', '');
  const elements = {};
  for (const [name, width] of [['popoverEl', 540], ['hoverTipEl', 522], ['multiPanelEl', 522]]) {
    const el = document.createElement('div');
    el.naturalWidth = width;
    Object.defineProperty(el, 'offsetWidth', { get: () => Math.min(parseFloat(el.style.width) || el.naturalWidth, parseFloat(el.style.maxWidth) || Infinity) });
    el.getBoundingClientRect = () => rect(parseFloat(el.style.left) || 0, el.offsetWidth, 38, 320);
    elements[name] = el;
    portalHost.appendChild(el);
  }
  const settings = { fontScale: 'md', popoverWidthMode: 'auto' };
  let scrollbarRefreshes = 0;
  const panels = { elements, popoverOpen: true, tooltipOpen: false, multiOpen: false, refreshActiveViewScrollbars() { scrollbarRefreshes++; } };
  const placement = createOverlayPlacement({ capsuleHost, portalHost, capsuleBtn, multiBtn: capsuleBtn, topbarUpdateBtn, panels, theme: { ensureWorkbenchThemeObserved() {} }, isDisposed: () => disposed, getTelemetry: () => ({ settings }), resolveEffectiveShowMulti: () => true });
  t.after(() => {
    disposed = true;
    placement.dispose();
    for (const [name, value] of Object.entries(oldGlobals)) globalThis[name] = value;
    restore();
  });
  function flushFrames() {
    for (const [id, callback] of [...frames]) { frames.delete(id); callback(); }
  }
  function assertClear(el, edge = boundary) {
    const left = parseFloat(el.style.left);
    assert.ok(left >= 12, `left=${left} stays inside viewport`);
    assert.ok(left + el.offsetWidth <= edge - 10, `right=${left + el.offsetWidth} clears browser at ${edge}`);
  }
  return { document, placement, panels, elements, settings, capsuleHost, capsuleBtn, browserContainer, browserPane, observers, frames, flushFrames, assertClear, setBoundary(value) { boundary = value; }, getScrollbarRefreshes: () => scrollbarRefreshes, stop() { disposed = true; placement.dispose(); } };
}

test('frontend:F04: all floating panels avoid the native browser, including narrow and single-slot layouts', async (t) => {
  const f = await browserAvoidanceFixture(t);
  const { placement, elements, panels } = f;
  f.document.body.appendChild(f.browserContainer);
  for (const boundary of [912, 724, 500, 250]) {
    f.setBoundary(boundary);
    for (const name of ['popoverEl', 'hoverTipEl', 'multiPanelEl']) {
      panels.popoverOpen = name === 'popoverEl';
      panels.tooltipOpen = name === 'hoverTipEl';
      panels.multiOpen = name === 'multiPanelEl';
      for (const scale of ['md', 'lg']) {
        f.settings.fontScale = scale;
        placement.positionFloatingElements();
        f.assertClear(elements[name], boundary);
      }
    }
  }
  panels.multiOpen = false;
  panels.tooltipOpen = true;
  panels.isSingleSlotHover = () => true;
  panels.getHoverAnchorEl = () => ({ getBoundingClientRect: () => ({ left: 700, width: 60 }) });
  elements.hoverTipEl.naturalWidth = 244;
  placement.positionFloatingElements();
  f.assertClear(elements.hoverTipEl, 250);
});

test('frontend:F04: browser closing restores configured and auto table widths without changing settings', async (t) => {
  const f = await browserAvoidanceFixture(t);
  const { placement, elements, settings } = f;
  const pane = f.document.createElement('div');
  pane.className = 'table-viewport is-step-table';
  Object.defineProperty(pane, 'clientWidth', { get: () => elements.popoverEl.offsetWidth - 52 });
  const table = f.document.createElement('table');
  table.className = 'steps-data-table';
  table.getBoundingClientRect = () => ({ width: 820, height: 100 });
  table.scrollWidth = 820;
  pane.appendChild(table);
  elements.popoverEl.appendChild(pane);
  for (const mode of ['custom', 'auto']) {
    settings.popoverWidthMode = mode;
    settings.popoverWidth = 900;
    placement.positionFloatingElements();
    const preferredWidth = elements.popoverEl.offsetWidth;
    assert.ok(preferredWidth >= 820);
    f.document.body.appendChild(f.browserContainer);
    placement.syncHostLayout();
    f.assertClear(elements.popoverEl);
    assert.equal(elements.popoverEl.offsetWidth, 446);
    f.browserContainer.remove();
    placement.syncHostLayout();
    assert.equal(elements.popoverEl.offsetWidth, preferredWidth);
    assert.equal(settings.popoverWidth, 900);
  }
  assert.ok(f.getScrollbarRefreshes() >= 4, 'width transitions refresh active table scrollbars');
});

test('frontend:F04: browser open, drag, visibility and removal update layout and release observers', async (t) => {
  const f = await browserAvoidanceFixture(t);
  const { placement, elements } = f;
  placement.start();
  placement.positionFloatingElements();
  assert.equal(elements.popoverEl.offsetWidth, 540);
  f.document.body.appendChild(f.browserContainer);
  placement.syncHostLayout();
  assert.ok(f.observers.every(observer => observer.targets.has(f.browserPane)));
  assert.equal(f.observers[1].targets.has(f.document.body), false, 'attribute observer does not watch document.body');
  f.assertClear(elements.popoverEl);
  f.setBoundary(600);
  f.observers[0].callback([{ target: f.browserPane }]);
  f.observers[0].callback([{ target: f.browserPane }]);
  assert.equal(f.frames.size, 1, 'splitter updates coalesce within one animation frame');
  f.flushFrames();
  f.assertClear(elements.popoverEl, 600);
  f.browserContainer.style.visibility = 'hidden';
  f.observers[1].callback([{ target: f.browserContainer }]);
  f.flushFrames();
  assert.equal(elements.popoverEl.offsetWidth, 540, 'hidden ancestors do not reserve browser space');
  f.browserContainer.style.visibility = '';
  f.observers[1].callback([{ target: f.browserContainer }]);
  f.flushFrames();
  f.assertClear(elements.popoverEl, 600);
  f.browserContainer.remove();
  placement.syncHostLayout();
  assert.equal(elements.popoverEl.offsetWidth, 540);
  assert.ok(f.observers.every(observer => !observer.targets.has(f.browserPane)));
  f.observers[0].callback([]);
  assert.equal(f.frames.size, 1);
  f.stop();
  assert.equal(f.frames.size, 0);
  assert.ok(f.observers.every(observer => observer.targets.size === 0));
  f.observers[0].callback([]);
  f.observers[1].callback([]);
  assert.equal(f.frames.size, 0, 'late callbacks after disposal do not queue layout work');
});

test('frontend:F04: current browser sash and proxy selectors ignore hidden and detached bounds', async (t) => {
  const f = await browserAvoidanceFixture(t);
  const { getRightSidebarLeftEdge } = await import('../src/components/layout/overlayHostAnchors.js');
  for (const testId of ['side-panel-sash', 'aux-pane-sash', 'builtin-browser-pane', 'wcv-browser-proxy']) {
    f.browserPane.setAttribute('data-testid', testId);
    f.document.body.appendChild(f.browserContainer);
    assert.equal(getRightSidebarLeftEdge(1718), 724);
    f.browserPane.setAttribute('hidden', '');
    assert.equal(getRightSidebarLeftEdge(1718), 0);
    f.browserPane.removeAttribute('hidden');
    f.browserContainer.remove();
    assert.equal(getRightSidebarLeftEdge(1718), 0);
  }
});

test('frontend:F04: IDE titlebar keeps popover and hover tip under top-right capsule above DOM auxiliarybar while still avoiding native browser panes', async (t) => {
  const f = await browserAvoidanceFixture(t);
  const { placement, elements, panels, capsuleHost, capsuleBtn } = f;
  capsuleHost.setAttribute('data-dock', 'ide-titlebar');
  capsuleBtn.getBoundingClientRect = () => ({ left: 1460, right: 1680, top: 6, bottom: 32, width: 220, height: 26 });

  const workbench = f.document.createElement('div');
  workbench.className = 'monaco-workbench';
  const auxBar = f.document.createElement('div');
  auxBar.className = 'part auxiliarybar';
  auxBar.getBoundingClientRect = () => ({ left: 1260, right: 1718, top: 35, bottom: 1020, width: 458, height: 985 });
  workbench.appendChild(auxBar);
  f.document.body.appendChild(workbench);

  // Ordinary DOM auxiliarybar in IDE must NOT push popover or hover card away from top-right capsule
  panels.popoverOpen = true;
  panels.tooltipOpen = false;
  panels.multiOpen = false;
  placement.positionFloatingElements();
  assert.equal(parseFloat(elements.popoverEl.style.left), 1140, 'IDE popover stays anchored beneath top-right capsule');

  panels.popoverOpen = false;
  panels.tooltipOpen = true;
  panels.isSingleSlotHover = () => true;
  panels.getHoverAnchorEl = () => ({ getBoundingClientRect: () => ({ left: 1580, width: 60 }) });
  elements.hoverTipEl.naturalWidth = 244;
  placement.positionFloatingElements();
  assert.equal(parseFloat(elements.hoverTipEl.style.left), 1462, 'IDE single-slot hover card stays beneath top-right slot (clamped only to viewport right edge, not auxBar)');

  // Native browser pane still clamps IDE hover card clear of WebContentsView
  f.setBoundary(1200);
  f.document.body.appendChild(f.browserContainer);
  placement.syncHostLayout();
  f.assertClear(elements.hoverTipEl, 1200);
});

test('frontend:F04: syncHostLayout skips redundant table reflows when host bounds are unchanged during streaming mutations', async (t) => {
  const f = await browserAvoidanceFixture(t);
  const { placement, elements } = f;
  let tableMeasurements = 0;
  const pane = f.document.createElement('div');
  pane.className = 'table-viewport is-step-table';
  const table = f.document.createElement('table');
  table.className = 'steps-data-table';
  table.getBoundingClientRect = () => {
    tableMeasurements += 1;
    return { width: 640, height: 100 };
  };
  table.scrollWidth = 640;
  pane.appendChild(table);
  elements.popoverEl.appendChild(pane);

  placement.start();
  placement.positionFloatingElements();
  const baselineMeasurements = tableMeasurements;
  assert.ok(baselineMeasurements > 0);

  // Simulate repeated chat streaming DOM mutations with unchanged host bounds
  for (let i = 0; i < 20; i += 1) {
    placement.syncHostLayout();
  }
  assert.equal(tableMeasurements, baselineMeasurements, 'unchanged host bounds trigger zero extra step-table reflows');

  // Opening browser pane changes bounds and triggers exactly one relayout
  f.document.body.appendChild(f.browserContainer);
  placement.syncHostLayout();
  assert.equal(tableMeasurements, baselineMeasurements * 2, 'actual browser pane appearance triggers one relayout');
});

test('frontend:F04: consumption detail tracking releases its frame on hide and destroy', async (t) => {
  const { document, restore } = installDom(t);
  const frames = new Map();
  let frameId = 0;
  window.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
  window.cancelAnimationFrame = id => frames.delete(id);
  const { createConsumptionBreakdownPanel } = await import('../src/features/consumption/ConsumptionBreakdownPanel.js');
  const root = document.createElement('div');
  const panel = createConsumptionBreakdownPanel({ getRootEl: () => root, onDrillDown() {}, onSelectConversation() {} });
  t.after(() => { panel.destroy(); restore(); });
  root.appendChild(panel.monthlyPanel);
  document.body.appendChild(root);
  panel.render({ sourcesWithModels: [], sourcesTotalTok: 0, localeSig: 'en-US', modelColorMap: new Map(), monthlySeries: [{ totalTokens: 100, calls: 1 }], monthsMergedModels: [[]] }, { monthlyYear: 2026, currentMonthIdx: 0 });
  const month = panel.monthlyPanel.querySelector('.month-col');
  month.dispatchEvent({ type: 'mouseenter' });
  assert.equal(frames.size, 1);
  panel.hideBreakdownPopover();
  assert.equal(frames.size, 0);
  month.dispatchEvent({ type: 'mouseenter' });
  assert.equal(frames.size, 1);
  panel.destroy();
  assert.equal(frames.size, 0);
  assert.equal(panel.breakdownPopoverEl.hasAttribute('hidden'), true);
});

test('frontend:F04: a disposed metric grid ignores its queued sparkline microtask', async (t) => {
  const { restore } = installDom(t);
  const oldObserver = globalThis.ResizeObserver;
  const oldRaf = globalThis.requestAnimationFrame;
  let notify;
  globalThis.ResizeObserver = class { constructor(callback) { notify = callback; } observe() {} unobserve() {} disconnect() {} };
  globalThis.requestAnimationFrame = undefined;
  const { MetricMatrixWidget } = await import('../src/components/widgets/MetricMatrixWidget.js');
  let projections = 0;
  const widget = MetricMatrixWidget({ getCtxAgentId: () => { projections++; return 'main'; } });
  t.after(() => { widget.destroy(); globalThis.ResizeObserver = oldObserver; globalThis.requestAnimationFrame = oldRaf; restore(); });
  widget.refs.update({ data: { settings: { overviewMetrics: ['tps', 'ttft'], overviewMetricSizes: { tps: 'wide' } }, activeConversation: {} } });
  const wrap = widget.el.querySelector('.cell-sparkline-wrap');
  assert.ok(wrap);
  const queueMicrotask = globalThis.queueMicrotask;
  let queued = 0;
  t.mock.method(globalThis, 'queueMicrotask', callback => { queued++; queueMicrotask(callback); });
  notify([{ target: wrap, contentRect: { width: 240, height: 40 } }]);
  assert.equal(queued, 1);
  const before = projections;
  widget.destroy();
  await setImmediate();
  assert.equal(projections, before);
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function installDom(t) {
  const before = { document: globalThis.document, window: globalThis.window };
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = { document };
  return { document, restore() { globalThis.document = before.document; globalThis.window = before.window; } };
}

function migrationCatalog() {
  return {
    available: true,
    clients: ['cli', 'desktop', 'ide_legacy'].map(id => ({ id, exists: true, canBeSource: true, canBeTarget: true, sessionCount: id === 'cli' ? 51 : 0 })),
    sessionsByClient: { cli: Array.from({ length: 51 }, (_, i) => ({ cascadeId: 'session-' + i, title: 'Session ' + i, stepCount: 1, isRunning: false })) },
    desktopProjects: [{ projectId: 'repo', name: 'Repository' }, { projectId: 'other', name: 'Other repository' }],
  };
}

for (const stop of ['hide', 'destroy', 'stale', 'endpoint']) {
  test('frontend:F05: migration freezes all inputs and handles ' + stop + ' during its first batch', async (t) => {
    const { restore } = installDom(t);
    const oldState = telemetryStore.getState();
    t.after(() => telemetryStore.setState(oldState, { sync: true }));
    const first = deferred();
    const calls = [];
    const card = SessionMigrationCard({
      loadCatalog: async () => migrationCatalog(),
      runMigrate: async (payload, context) => {
        calls.push({ payload, context });
        if (calls.length === 1) await first.promise;
        return { ok: true, targetClient: payload.targetClient, targetProjectId: payload.targetProjectId, migratedCount: payload.cascadeIds.length, failedCount: 0, results: [] };
      },
    });
    t.after(() => { card.destroy(); restore(); });
    await card.refs.ensureLoaded();
    card.el.querySelector('.smig-toggle-all-btn').dispatchEvent({ type: 'click' });
    card.el.querySelector('.smig-migrate-btn').dispatchEvent({ type: 'click' });
    assert.equal(calls.length, 1);
    const selects = card.el.querySelectorAll('.custom-select');
    for (const select of selects) {
      const trigger = select.querySelector('.select-trigger');
      assert.equal(trigger.hasAttribute('disabled'), true);
      trigger.dispatchEvent({ type: 'click', stopPropagation() {} });
      trigger.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault() {} });
      assert.equal(select.querySelector('.select-menu').hasAttribute('hidden'), true);
    }
    for (const button of card.el.querySelectorAll('.smig-mode-seg .seg-btn')) {
      assert.equal(button.hasAttribute('disabled'), true);
      button.dispatchEvent({ type: 'click', stopPropagation() {} });
      button.dispatchEvent({ type: 'keydown', key: 'ArrowRight', preventDefault() {} });
    }
    if (stop === 'hide') card.el.setAttribute('hidden', '');
    if (stop === 'destroy') card.destroy();
    if (stop === 'stale') card.refs.markStale();
    if (stop === 'endpoint') resetTelemetryForEndpointSwitch();
    first.resolve();
    await setImmediate();
    assert.equal(calls.length, stop === 'hide' ? 2 : 1);
    for (const { payload } of calls) {
      assert.equal(payload.sourceClient, 'cli');
      assert.equal(payload.targetClient, 'desktop');
      assert.equal(payload.mode, 'move');
      assert.equal(payload.targetProjectId, 'repo');
    }
    if (stop === 'hide') {
      assert.equal(calls[0].payload.cascadeIds.length, 50);
      assert.deepEqual(calls[1].payload.cascadeIds, ['session-50']);
      assert.equal(selects[0].querySelector('.select-trigger').hasAttribute('disabled'), false);
      assert.match(card.el.querySelector('.smig-result').textContent, /51/);
    }
  });
}

const sessionId = '88888888-8888-4888-8888-888888888801';
function sessionCatalog() {
  return { ok: true, clients: [{ id: 'cli', exists: true, sessionCount: 1 }], runningClients: { cli: false, checked: true }, sessions: [{ clientId: 'cli', sessionId, cascadeId: sessionId, title: 'Saved session', canDelete: true, sizeBytes: 1024, indexOnly: false, lastModifiedMs: 1000 }], counts: { total: 1, byClient: { cli: 1 } }, warnings: [] };
}
for (const operation of ['load', 'preview', 'delete']) for (const fail of [false, true]) {
  test('frontend:F04: disposed session ' + operation + ' ignores late ' + (fail ? 'failure' : 'success'), async (t) => {
    const { document, restore } = installDom(t);
    const pending = deferred();
    let loads = 0, callbacks = 0;
    const errors = [];
    t.mock.method(console, 'error', (...args) => errors.push(args));
    const failure = new Error('original ' + operation + ' failure');
    const card = SessionManagerCard({
      loadList: () => { loads++; return operation === 'load' ? pending.promise : Promise.resolve(sessionCatalog()); },
      loadPreview: () => operation === 'preview' ? pending.promise : Promise.resolve({ ok: true, deletableCount: 1, blockedByRunning: [] }),
      runDelete: () => pending.promise,
      onCatalogLoaded: () => callbacks++,
      onLayoutChange: () => callbacks++,
    });
    t.after(() => { card.destroy(); restore(); });
    const loading = card.refs.reload();
    if (operation !== 'load') {
      await loading;
      card.refs.toggleAllBtn.dispatchEvent({ type: 'click' });
      card.refs.batchDeleteBtn.dispatchEvent({ type: 'click' });
      await setImmediate();
      if (operation === 'delete') {
        card.el.querySelector('.smgr-confirm-exec-btn').dispatchEvent({ type: 'click' });
        await setImmediate();
      }
    }
    card.destroy();
    const before = { callbacks, loads, text: card.el.textContent };
    let creations = 0;
    const createElement = document.createElement.bind(document);
    t.mock.method(document, 'createElement', (...args) => { creations++; return createElement(...args); });
    if (fail) pending.reject(failure);
    else pending.resolve(operation === 'load' ? sessionCatalog() : { ok: true, deletedCount: 1, deleted: [{ clientId: 'cli', sessionId }] });
    await loading;
    await setImmediate();
    assert.deepEqual({ callbacks, loads, text: card.el.textContent }, before);
    assert.equal(creations, 0);
    if (fail) assert.equal(errors.filter(args => args.includes(failure)).length, 1);
    else assert.equal(errors.length, 0);
  });
}

test('frontend:F10: failed host language loads retry once per visit, deduplicate and keep valid cache', async (t) => {
  const { restore } = installDom(t);
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  let requests = 0, next;
  globalThis.window.sidecar = { fetch: async () => { requests++; return next(); } };
  const card = HostI18nCard({});
  t.after(() => { card.destroy(); restore(); });
  const unavailable = new Error('host language status unavailable');
  next = async () => { throw unavailable; };
  await card.refs.beginVisit();
  await Promise.all(Array.from({ length: 12 }, () => card.refs.load(false)));
  assert.equal(requests, 1);
  assert.equal(errors[0][1], unavailable);
  next = async () => ({ ok: true, json: async () => null });
  await card.refs.beginVisit();
  assert.equal(requests, 2);
  await card.refs.load(false);
  assert.equal(requests, 2);
  assert.equal(errors.at(-1)[1] instanceof TypeError, true);
  const invalidJson = new SyntaxError('bad source JSON');
  next = async () => ({ ok: true, json: async () => { throw invalidJson; } });
  await card.refs.beginVisit();
  assert.equal(errors.at(-1)[1], invalidJson);
  const pending = deferred();
  next = () => pending.promise;
  const loading = card.refs.beginVisit();
  assert.equal(card.refs.load(false), loading);
  assert.equal(card.refs.beginVisit(), loading);
  pending.resolve({ ok: true, json: async () => ({ ok: true, locale: 'off', depth: 'light', packs: [], manifestError: 'offline snapshot retained' }) });
  await loading;
  const count = requests;
  await card.refs.beginVisit();
  assert.equal(requests, count);
  next = async () => ({ ok: true, json: async () => ({ ok: true, locale: 'off', depth: 'light', packs: [] }) });
  await card.refs.load(true);
  assert.equal(requests, count + 1);
});

test('frontend:F10: forced host language refresh replaces old results and disposal blocks late commits', async (t) => {
  const { restore } = installDom(t);
  const queue = [];
  globalThis.window.sidecar = { fetch: async () => { const task = deferred(); queue.push(task); return task.promise; } };
  let layouts = 0;
  const card = HostI18nCard({ onLayoutChange: () => layouts++ });
  t.after(() => { card.destroy(); restore(); });
  const old = card.refs.beginVisit();
  const current = card.refs.load(true);
  queue[1].resolve({ ok: true, json: async () => ({ ok: true, locale: 'off', depth: 'deep', packs: [] }) });
  await current;
  queue[0].resolve({ ok: true, json: async () => ({ ok: true, locale: 'zh-CN', depth: 'light', packs: [] }) });
  await old;
  assert.equal(card.refs.langSelect.el.querySelector('.select-label').textContent.includes('zh-CN'), false);
  assert.equal(layouts, 1);
  const late = card.refs.load(true);
  card.destroy();
  queue[2].resolve({ ok: true, json: async () => ({ ok: true, locale: 'ja-JP', depth: 'light', packs: [] }) });
  await late;
  assert.equal(layouts, 1);
});

test('frontend:F06: account endpoint changes preserve local warm cache and stop old quota batches', async (t) => {
  const { restore } = installDom(t);
  const previousState = telemetryStore.getState();
  const settings = { accountSwitchRiskAccepted: true, accountQuotaRefreshMinutes: 10 };
  telemetryStore.setState({ telemetry: { endpoint: { id: 'local' }, settings } }, { sync: true });
  const accountPosts = [];
  const pendingQuotas = [];
  let immediateQuota = false;
  const addresses = Array.from({ length: 7 }, (_, i) => 'saved-' + i + '@example.com');
  globalThis.window.sidecar = { fetch: async (path, options = {}) => {
    if (path === '/api/accounts') return { ok: true, json: async () => ({ supported: true, accounts: addresses, actionNonce: 'local-nonce', riskLocked: false, security: { enabled: false, unlocked: true } }) };
    const body = JSON.parse(options.body);
    accountPosts.push(body);
    assert.equal(body.action, 'quota');
    if (immediateQuota) return { ok: true, json: async () => ({ pools: [], actionNonce: 'fresh-local-nonce', fetchedAt: Date.now() }) };
    const pending = deferred(); pendingQuotas.push(pending); return pending.promise;
  } };
  const { SettingsAccountTab } = await import('../src/views/settings/SettingsAccountTab.js');
  const card = SettingsAccountTab({});
  let remoteCard;
  t.after(() => { card.destroy(); remoteCard?.destroy(); telemetryStore.setState(previousState, { sync: true }); restore(); });
  card.refs.renderAccount({ status: 'signedIn', email: 'active@example.com' }, { pools: [] }, settings);
  await card.refs.preload();
  assert.equal(accountPosts.length, 3);
  resetTelemetryForEndpointSwitch();
  telemetryStore.setState({ telemetry: { endpoint: { id: 'ssh:remote' }, settings } }, { sync: true });
  card.refs.markStale();
  remoteCard = SettingsAccountTab({});
  assert.equal(remoteCard.el.querySelectorAll('.settings-account-identity').some(node => node.textContent.startsWith('saved-')), false);
  for (const pending of pendingQuotas) pending.resolve({ ok: true, json: async () => ({ pools: [{ poolLabel: 'Stale remote quota', remainingPct: 100 }], actionNonce: 'stale-nonce', fetchedAt: Date.now() }) });
  await setImmediate();
  assert.equal(accountPosts.length, 3);
  remoteCard.destroy();
  resetTelemetryForEndpointSwitch();
  telemetryStore.setState({ telemetry: { endpoint: { id: 'local' }, settings } }, { sync: true });
  card.refs.markStale();
  card.refs.renderAccount({ status: 'signedIn', email: 'active@example.com' }, { pools: [] }, settings);
  assert.equal(card.el.querySelectorAll('.settings-account-identity').filter(node => node.textContent.startsWith('saved-')).length, 7);
  assert.equal(card.el.textContent.includes('Stale remote quota'), false);
  immediateQuota = true;
  card.el.querySelectorAll('.settings-account-load-quota').find(node => !node.hasAttribute('hidden')).dispatchEvent({ type: 'click' });
  await setImmediate();
  assert.equal(accountPosts.length, 4);
  assert.equal(accountPosts.at(-1).actionNonce, 'local-nonce');
});

test('frontend:F06: an expired account list cannot clear a newer operation or replace its result', async (t) => {
  const { restore } = installDom(t);
  const previousState = telemetryStore.getState();
  const settings = { accountSwitchRiskAccepted: true, accountQuotaRefreshMinutes: 0 };
  telemetryStore.setState({ telemetry: { endpoint: { id: 'local' }, settings } }, { sync: true });
  const queue = [];
  globalThis.window.sidecar = { fetch: async () => { const pending = deferred(); queue.push(pending); return pending.promise; } };
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  const { SettingsAccountTab } = await import('../src/views/settings/SettingsAccountTab.js');
  const card = SettingsAccountTab({});
  t.after(() => { card.destroy(); telemetryStore.setState(previousState, { sync: true }); restore(); });
  const reload = card.el.querySelector('.account-toolbar-right .settings-account-reload');
  reload.dispatchEvent({ type: 'click' });
  assert.equal(queue.length, 1);
  card.refs.markStale();
  reload.dispatchEvent({ type: 'click' });
  assert.equal(queue.length, 2);
  const original = new SyntaxError('original stale list parse failure');
  queue[0].reject(original);
  await setImmediate();
  assert.equal(reload.hasAttribute('disabled'), true);
  assert.equal(errors.filter(args => args.includes(original)).length, 1);
  queue[1].resolve({ ok: true, json: async () => ({ supported: true, riskLocked: false, accounts: ['current@example.com'], actionNonce: 'current-nonce' }) });
  await setImmediate();
  assert.equal(reload.hasAttribute('disabled'), false);
  assert.equal(card.el.querySelectorAll('.settings-account-identity').some(node => node.textContent === 'current@example.com'), true);
});

test('frontend:F06: extracted account vault preserves reset, password, unlock and import flows', async (t) => {
  const { restore } = installDom(t);
  const previousState = telemetryStore.getState();
  const settings = { accountSwitchRiskAccepted: true, accountQuotaRefreshMinutes: 0 };
  telemetryStore.setState({ telemetry: { endpoint: { id: 'local' }, settings } }, { sync: true });
  const actions = [];
  const failures = [];
  t.mock.method(console, 'error', (...args) => failures.push(args));
  let security = { enabled: true, unlocked: false };
  globalThis.window.sidecar = { fetch: async (path, options = {}) => {
    if (path !== '/api/accounts') {
      const body = JSON.parse(options.body);
      actions.push(body);
      if (body.action === 'resetVault' || body.action === 'disablePassword') security = { enabled: false, unlocked: true };
      if (body.action === 'setPassword' || body.action === 'unlockVault') security = { enabled: true, unlocked: true };
      if (body.action === 'lockVault') security = { enabled: true, unlocked: false };
    }
    return { ok: true, json: async () => ({ supported: true, riskLocked: false, accounts: [], security, actionNonce: 'vault-nonce' }) };
  } };
  const { SettingsAccountTab } = await import('../src/views/settings/SettingsAccountTab.js');
  const card = SettingsAccountTab({});
  t.after(() => { card.destroy(); telemetryStore.setState(previousState, { sync: true }); restore(); });
  const click = node => node.dispatchEvent({ type: 'click', stopPropagation() {} });
  const submit = node => node.dispatchEvent({ type: 'submit', preventDefault() {} });
  click(card.el.querySelector('.account-toolbar-right .settings-account-reload'));
  await setImmediate();
  click(card.el.querySelector('.settings-account-forgot-btn'));
  const reset = card.el.querySelector('.settings-account-reset-vault');
  assert.equal(reset.hasAttribute('hidden'), false);
  click(reset);
  assert.equal(actions.length, 0);
  click(reset);
  await setImmediate();
  assert.equal(actions.at(-1).action, 'resetVault');
  assert.equal(actions.at(-1).confirmReset, 'RESET');
  const passwordForm = card.el.querySelector('.settings-account-pwd-form');
  click(card.el.querySelector('.settings-account-pwd-toggle'));
  const next = card.el.querySelector('.settings-account-pwd-new');
  const confirm = card.el.querySelector('.settings-account-pwd-confirm');
  next.value = 'test-password'; confirm.value = 'different-password';
  submit(passwordForm);
  assert.equal(actions.length, 1);
  assert.equal(next.value, ''); assert.equal(confirm.value, '');
  next.value = confirm.value = 'test-password';
  submit(passwordForm);
  await setImmediate();
  assert.equal(actions.at(-1).action, 'setPassword');
  assert.equal(actions.at(-1).newPassword, 'test-password');
  assert.equal(passwordForm.hasAttribute('hidden'), true);
  click(card.el.querySelector('.settings-account-lock-now'));
  await setImmediate();
  const unlock = card.el.querySelector('.settings-account-unlock-input');
  unlock.value = 'test-password';
  submit(unlock.parentElement);
  await setImmediate();
  assert.equal(actions.at(-1).action, 'unlockVault');
  assert.equal(unlock.value, '');
  click(card.el.querySelector('.settings-account-pwd-toggle'));
  click(passwordForm.querySelectorAll('.seg-btn')[1]);
  card.el.querySelector('.settings-account-pwd-current').value = 'test-password';
  submit(passwordForm);
  await setImmediate();
  assert.equal(actions.at(-1).action, 'disablePassword');
  assert.equal(passwordForm.hasAttribute('hidden'), true);
  click(card.el.querySelector('.account-toolbar-left').querySelectorAll('.btn-secondary')[0]);
  const importForm = card.el.querySelector('.settings-account-form');
  const credential = importForm.querySelector('input');
  credential.value = 'synthetic-test-credential';
  submit(importForm);
  await setImmediate();
  assert.equal(actions.at(-1).action, 'save');
  assert.equal(credential.value, '');
  assert.equal(importForm.hasAttribute('hidden'), true);
  assert.deepEqual(failures, []);
});

test('frontend:F06: structure regions preserve overview-following and independent hover drafts', async (t) => {
  const { restore } = installDom(t);
  const { uiStore } = await import('../src/store/uiStore.js');
  const { SettingsStructureTab } = await import('../src/views/settings/SettingsStructureTab.js');
  const { buildStructurePreviewTelemetry } = await import('../src/components/settings/structurePreviewMock.js');
  const previousState = telemetryStore.getState();
  const previousUi = uiStore.getState();
  const data = buildStructurePreviewTelemetry({ language: 'en-US', hoverSyncOverviewMetrics: true });
  let settings = data.settings;
  const patches = [];
  globalThis.window.sidecar = { fetch: async (_path, options) => {
    const patch = JSON.parse(options.body); patches.push(patch); settings = { ...settings, ...patch };
    return { ok: true, json: async () => ({ ok: true, settings }) };
  } };
  telemetryStore.setState({ telemetry: { ...data, endpoint: { id: 'local' }, settings } }, { sync: true });
  uiStore.setState({ activeView: 'settings', settingsSubTab: 'structure', settingsStructureTab: 'overview' }, { sync: true });
  const card = SettingsStructureTab({});
  t.after(() => { card.destroy(); telemetryStore.setState(previousState, { sync: true }); uiStore.setState(previousUi, { sync: true }); restore(); });
  card.refs.renderSettings(settings);
  const choose = (control, index) => control.el.querySelectorAll('.seg-btn')[index].dispatchEvent({ type: 'click', stopPropagation() {} });
  choose(card.refs.overviewMetricRowsSwitch, 1);
  await setImmediate();
  choose(card.refs.overviewMetricRowsSwitch, 0);
  await setImmediate();
  assert.equal(settings.overviewMetricRows, 1);
  uiStore.setState({ settingsStructureTab: 'hover' }, { sync: true });
  choose(card.refs.hoverMetricRowsSwitch, 1);
  await setImmediate();
  assert.equal(patches.at(-1).overviewMetricRows, 2);
  assert.equal(settings.overviewMetricRows, 2);
  choose(card.refs.hoverSyncOverviewToggle, 1);
  await setImmediate();
  assert.equal(settings.hoverSyncOverviewMetrics, false);
  assert.equal(settings.hoverMetricRows, 2);
  choose(card.refs.hoverMetricRowsSwitch, 0);
  await setImmediate();
  assert.equal(patches.at(-1).hoverMetricRows, 1);
  assert.equal(settings.overviewMetricRows, 2);
  choose(card.refs.hoverSyncOverviewToggle, 0);
  await setImmediate();
  assert.equal(settings.hoverSyncOverviewMetrics, true);
  assert.equal(card.refs.hoverMetricRowsSwitch.el.querySelectorAll('.seg-btn')[1].classList.contains('is-active'), true);
  uiStore.setState({ settingsStructureTab: 'steps' }, { sync: true });
  choose(card.refs.stepAgentBadgeToggle, 1);
  await setImmediate();
  assert.equal(settings.showStepAgentBadge, false);
  assert.equal(card.refs.stepsSection.el.hasAttribute('hidden'), false);
  assert.equal(card.refs.overviewSection.el.hasAttribute('hidden'), true);
});

for (const page of ['general', 'other']) for (const fail of [false, true]) {
  test('frontend:F04: disposed ' + page + ' preferences keep global saves and suppress late UI ' + (fail ? 'errors' : 'updates'), async (t) => {
    const { document, restore } = installDom(t);
    const previousState = telemetryStore.getState();
    const pending = deferred();
    const settings = { language: 'en-US', fontScale: 'md', modelDisplayMode: 'short' };
    telemetryStore.setState({ telemetry: { endpoint: { id: 'local' }, settings } }, { sync: true });
    let sentPatch, layouts = 0;
    const errors = [];
    const original = new Error('original ' + page + ' save failure');
    t.mock.method(console, 'error', (...args) => errors.push(args));
    globalThis.window.sidecar = { fetch: async (path, options = {}) => {
      if (path === '/api/settings') { sentPatch = JSON.parse(options.body); return pending.promise; }
      return { ok: true, json: async () => ({ settings }) };
    } };
    const component = page === 'general'
      ? (await import('../src/views/settings/SettingsGeneralTab.js')).SettingsGeneralTab
      : (await import('../src/views/settings/SettingsOtherTab.js')).SettingsOtherTab;
    const card = component({ onLayoutChange: () => layouts++ });
    t.after(() => { card.destroy(); telemetryStore.setState(previousState, { sync: true }); restore(); });
    card.refs.renderSettings(settings);
    if (page === 'general') card.refs.fontScaleSwitch.el.querySelectorAll('.seg-btn')[0].dispatchEvent({ type: 'click', stopPropagation() {} });
    else {
      const select = card.refs.stepModelSelect;
      select.refs.triggerBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
      select.el.querySelectorAll('.select-option')[1].dispatchEvent({ type: 'click', stopPropagation() {} });
    }
    await setImmediate();
    assert.ok(sentPatch);
    card.destroy();
    const before = { layouts, text: card.el.textContent };
    let creations = 0;
    const createElement = document.createElement.bind(document);
    t.mock.method(document, 'createElement', (...args) => { creations++; return createElement(...args); });
    if (fail) pending.reject(original);
    else pending.resolve({ ok: true, json: async () => ({ ok: true, settings: { ...settings, ...sentPatch } }) });
    await setImmediate();
    assert.deepEqual({ layouts, text: card.el.textContent }, before);
    assert.equal(creations, 0);
    if (fail) assert.equal(errors.filter(args => args.includes(original)).length, 1);
    else {
      assert.equal(errors.length, 0);
      assert.equal(telemetryStore.getState().telemetry.settings[page === 'general' ? 'fontScale' : 'modelDisplayMode'], page === 'general' ? 'sm' : 'upstream');
    }
  });
}

test('frontend:R03: endpoint switches immediately revoke confirmation and recover A-B-A with no intermediate telemetry', async (t) => {
  const { restore } = installDom(t);
  const { uiStore } = await import('../src/store/uiStore.js');
  const { SettingsView } = await import('../src/views/SettingsView.js');
  const { buildStructurePreviewTelemetry } = await import('../src/components/settings/structurePreviewMock.js');
  const previous = telemetryStore.getState(), ui = uiStore.getState();
  const requests = [];
  let deletes = 0;
  window.addEventListener = () => {}; window.removeEventListener = () => {};
  window.sidecar = { fetch: async path => {
    if (path === '/api/sessions/list') {
      if (!requests.length) { requests.push(null); return { ok: true, json: async () => sessionCatalog() }; }
      const pending = deferred(); requests.push(pending); return pending.promise;
    }
    if (path === '/api/sessions/cleanup-preview') return { ok: true, json: async () => ({ ok: true, deletableCount: 1, blockedByRunning: [] }) };
    if (path === '/api/sessions/delete') { deletes++; return { ok: true, json: async () => ({ ok: true }) }; }
    assert.fail('unexpected request: ' + path);
  } };
  telemetryStore.setState({ telemetry: { ...buildStructurePreviewTelemetry({ language: 'en-US' }), endpoint: { id: 'A' } } }, { sync: true });
  uiStore.setState({ activeView: 'settings', settingsSubTab: 'sessions', monitorVisible: true }, { sync: true });
  const view = SettingsView();
  t.after(() => { view.destroy(); telemetryStore.setState(previous, { sync: true }); uiStore.setState(ui, { sync: true }); restore(); });
  await setImmediate();
  const card = view.refs.sessionsTab.refs.sessionManagerCard;
  card.refs.toggleAllBtn.dispatchEvent({ type: 'click' });
  card.refs.batchDeleteBtn.dispatchEvent({ type: 'click' });
  await setImmediate();
  const oldConfirm = card.el.querySelector('.smgr-confirm-exec-btn');
  assert.ok(oldConfirm);
  resetTelemetryForEndpointSwitch();
  await setImmediate();
  assert.equal(card.el.querySelector('.smgr-confirm-exec-btn'), null);
  oldConfirm.dispatchEvent({ type: 'click' });
  assert.equal(deletes, 0);
  resetTelemetryForEndpointSwitch();
  await setImmediate();
  assert.equal(requests.length, 3);
  for (const pending of requests.slice(1)) pending.resolve({ ok: true, json: async () => sessionCatalog() });
  await setImmediate();
  assert.equal(card.refs.isLoaded(), true);
  assert.equal(card.refs.refreshBtn.hasAttribute('disabled'), false);
  telemetryStore.setState({ telemetry: { endpoint: { id: 'A' } } }, { sync: true });
  assert.equal(requests.length, 3);
  telemetryStore.setState({ telemetry: { endpoint: { id: 'B' } } }, { sync: true });
  assert.equal(requests.length, 4);
  requests[3].resolve({ ok: true, json: async () => sessionCatalog() });
  await setImmediate();
  assert.equal(card.refs.isLoaded(), true);
});

test('frontend:R06: a shared migration rescan terminates after one list and one catalog failure', async (t) => {
  const { restore } = installDom(t);
  const { SettingsSessionsTab } = await import('../src/views/settings/SettingsSessionsTab.js');
  const calls = [], errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  window.sidecar = { fetch: async path => { calls.push(path); return { ok: false, status: 500, json: async () => ({ error: 'scan failed' }) }; } };
  const tab = SettingsSessionsTab();
  t.after(() => { tab.destroy(); restore(); });
  tab.refs.setActiveMode('migrate'); await setImmediate();
  calls.length = 0; errors.length = 0;
  tab.refs.rescanBtn.dispatchEvent({ type: 'click' });
  await setImmediate(); await setImmediate();
  assert.deepEqual(calls, ['/api/sessions/list', '/api/session-migration/catalog']);
  assert.equal(errors.length, 2);
  assert.equal(tab.refs.rescanBtn.hasAttribute('hidden'), false);
});

test('frontend:R13: actual host language capture buttons export collected JSON and use a text copy toast', async (t) => {
  const { restore } = installDom(t);
  const { uiStore } = await import('../src/store/uiStore.js');
  const { t: translate } = await import('../src/i18n/index.js');
  const before = uiStore.getState();
  const template = { locale: 'en-source', translations: { 'Captured example': '' } };
  const exported = [], copied = [];
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async text => copied.push(text) } } });
  window.sidecar = { fetch: async (path, options = {}) => {
    if (path === '/api/export-file') { exported.push(JSON.parse(options.body)); return { ok: true, json: async () => ({ ok: true, filePath: 'fake/captured.json' }) }; }
    assert.equal(path, '/api/host-i18n');
    if (options.method === 'POST') return { ok: true, json: async () => ({ ok: true, count: 1, template }) };
    return { ok: true, json: async () => ({ ok: true, locale: 'off', depth: 'light', packs: [] }) };
  } };
  const card = HostI18nCard();
  t.after(() => { card.destroy(); if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator); else delete globalThis.navigator; uiStore.setState(before, { sync: true }); restore(); });
  await card.refs.beginVisit();
  const button = key => card.el.querySelectorAll('button').find(el => el.textContent === translate(key));
  button('settings.hostI18n.collectBtn').dispatchEvent({ type: 'click' }); await setImmediate();
  button('settings.hostI18n.copyJsonBtn').dispatchEvent({ type: 'click' }); await setImmediate();
  assert.deepEqual(JSON.parse(copied[0]), template);
  assert.equal(uiStore.getState().toast.message, translate('export.copied'));
  button('settings.hostI18n.exportJsonBtn').dispatchEvent({ type: 'click' }); await setImmediate();
  assert.equal(exported[0].filename, 'host-i18n-missing-en-source.json');
  assert.equal(exported[0].mimeType, 'application/json');
  assert.deepEqual(JSON.parse(exported[0].content), template);
});

test('frontend:R17: old section saves cannot replace a newer saving state or clear its feedback', async (t) => {
  const { restore } = installDom(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { SettingsStructureTab } = await import('../src/views/settings/SettingsStructureTab.js');
  const { buildStructurePreviewTelemetry } = await import('../src/components/settings/structurePreviewMock.js');
  const { t: translate } = await import('../src/i18n/index.js');
  const before = telemetryStore.getState();
  const data = buildStructurePreviewTelemetry({ language: 'en-US' });
  const requests = [];
  window.sidecar = { fetch: () => { const pending = deferred(); requests.push(pending); return pending.promise; } };
  telemetryStore.setState({ telemetry: data }, { sync: true });
  const card = SettingsStructureTab();
  card.refs.renderSettings(data.settings);
  t.after(() => { card.destroy(); telemetryStore.setState(before, { sync: true }); restore(); });
  const buttons = card.refs.capsuleHoverModeToggle.el.querySelectorAll('.seg-btn');
  buttons[0].dispatchEvent({ type: 'click', stopPropagation() {} });
  buttons[2].dispatchEvent({ type: 'click', stopPropagation() {} });
  await setImmediate();
  const status = card.refs.mountSection.el.querySelector('.collapsible-status');
  requests[0].resolve({ ok: true, json: async () => ({ ok: true }) }); await setImmediate();
  assert.equal(status.textContent, translate('settings.saving'));
  t.mock.timers.tick(1500); await setImmediate();
  assert.equal(status.textContent, translate('settings.saving'));
  requests[1].resolve({ ok: true, json: async () => ({ ok: true }) }); await setImmediate();
  assert.equal(status.textContent, translate('settings.saved'));
});

test('frontend:R20: legacy capsule styles exclude shared control sections while portal styles stay complete', async (t) => {
  const { document, restore } = installDom(t);
  const { attachShadowStyles } = await import('../src/components/layout/overlayHostAnchors.js');
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const capsule = document.createElement('div'), portal = document.createElement('div');
  t.after(restore);
  attachShadowStyles(capsule, css, { slimCapsule: true });
  attachShadowStyles(portal, css);
  const slim = capsule.children[0].textContent;
  assert.equal(portal.children[0].textContent, css);
  assert.doesNotMatch(slim, /\/\* --- src\/styles\/(?:ui\/|popovers)/);
  assert.match(slim, /\.wm-capsule-btn/);
  assert.match(slim, /\.wm-seg-speed\[data-metric="stream_tps"\]\s*\{[^}]*width:\s*auto;/);
  assert.ok(Buffer.byteLength(slim) < Math.min(96000, Buffer.byteLength(css) * 0.35));
});

test('frontend:R22: widget reorder reuses instances and one destroy error does not block collection cleanup', async (t) => {
  const { document, restore } = installDom(t);
  const { createDynamicWidgetHost } = await import('../src/registries/widgetRegistry.js');
  const container = document.createElement('div');
  const host = createDynamicWidgetHost({ containerEl: container, preview: true, initialModuleKeys: ['context', 'quotas'] });
  const one = host.getInstance('context'), two = host.getInstance('quotas');
  const failure = new Error('widget cleanup failed'), errors = [];
  let destroys = 0;
  t.mock.method(console, 'error', (...args) => errors.push(args));
  const firstDestroy = one.destroy, secondDestroy = two.destroy;
  one.destroy = () => { destroys++; firstDestroy(); throw failure; };
  two.destroy = () => { destroys++; secondDestroy(); };
  host.update({ moduleKeys: ['quotas', 'context'] });
  assert.equal(host.getInstance('context'), one);
  assert.equal(host.getInstance('quotas'), two);
  host.update({ moduleKeys: ['quotas'] });
  host.destroy(); host.destroy();
  assert.equal(destroys, 2);
  assert.equal(container.children.length, 0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0][1], failure);
  restore();
});

test('frontend:R03: a standalone session confirmation keeps its preview endpoint ownership', async (t) => {
  const { restore } = installDom(t);
  const before = telemetryStore.getState();
  let writes = 0;
  const card = SessionManagerCard({
    loadList: async () => sessionCatalog(),
    loadPreview: async () => ({ ok: true, deletableCount: 1, blockedByRunning: [] }),
    runDelete: async () => { writes++; return { ok: true }; },
  });
  t.after(() => { card.destroy(); telemetryStore.setState(before, { sync: true }); restore(); });
  await card.refs.reload();
  card.refs.toggleAllBtn.dispatchEvent({ type: 'click' });
  card.refs.batchDeleteBtn.dispatchEvent({ type: 'click' }); await setImmediate();
  const execute = card.el.querySelector('.smgr-confirm-exec-btn');
  assert.ok(execute);
  resetTelemetryForEndpointSwitch();
  execute.dispatchEvent({ type: 'click' }); await setImmediate();
  assert.equal(writes, 0);
  assert.equal(card.el.querySelector('.smgr-confirm-exec-btn'), null);
});

test('frontend: multi-session subagent expand/collapse avoids double-morph twitch below topbar and defers to outer morph when is-above', async (t) => {
  const { document, restore } = installDom(t);
  const rafQueue = [];
  window.requestAnimationFrame = (fn) => {
    rafQueue.push(fn);
    return rafQueue.length;
  };
  window.cancelAnimationFrame = () => {};
  window.getComputedStyle = () => ({ getPropertyValue: () => '' });
  window.matchMedia = () => ({ matches: false });
  const { createOverlayPanels } = await import('../src/components/layout/overlay/overlayPanels.js');
  const capsuleBtn = document.createElement('button');
  const multiBtn = document.createElement('button');
  const topbarUpdateBtn = document.createElement('button');
  topbarUpdateBtn.setAttribute('hidden', '');
  capsuleBtn.getBoundingClientRect = () => ({ left: 820, right: 1080, top: 6, bottom: 32, width: 260, height: 26 });
  multiBtn.getBoundingClientRect = () => ({ left: 740, right: 816, top: 6, bottom: 32, width: 76, height: 26 });

  let panelHeight = 140;
  let positionCalls = 0;
  let panels;
  panels = createOverlayPanels({
    capsuleBtn,
    multiBtn,
    topbarUpdateBtn,
    carryOverPointer: null,
    isDisposed: () => false,
    positionFloatingElements: () => {
      positionCalls += 1;
      const el = panels.elements.multiPanelEl;
      el.style.left = '740px';
      el.style.top = el.classList.contains('is-above') ? `${700 - panelHeight}px` : '38px';
      panels.syncMultiStableRect();
    },
    renderCapsuleTelemetry: () => {},
    inspectSessionInMonitor: () => {},
  });
  t.after(() => {
    panels.destroy();
    restore();
  });

  const { multiPanelEl } = panels.elements;
  Object.defineProperty(multiPanelEl, 'offsetWidth', { configurable: true, get: () => 522 });
  Object.defineProperty(multiPanelEl, 'offsetHeight', { configurable: true, get: () => panelHeight });
  multiPanelEl.getBoundingClientRect = () => {
    const left = parseFloat(multiPanelEl.style.left) || 740;
    const top = parseFloat(multiPanelEl.style.top) || 38;
    const h = parseFloat(multiPanelEl.style.height) || panelHeight;
    return { left, top, right: left + 522, bottom: top + h, width: 522, height: h };
  };

  const runningItem = {
    cascadeId: 'sess-sub-twitch',
    title: 'Multi Subagent Test',
    isMainRunning: true,
    isRunning: true,
    subagentCount: 1,
    runningSubagentCount: 0,
    mainActivity: { phase: 'thinking', actionKey: 'thinking', label: 'Thinking', startedAtMs: Date.now() - 1000, signature: 'main-1' },
    subagents: [
      { cascadeId: 'sub-1', index: 1, role: 'Helper', isRunning: false, stepCount: 3, lastModifiedMs: Date.now() - 500 },
    ],
  };

  panels.setMultiOpen(true, { pinned: true, instant: true });
  panels.renderMultiRunningPanel([runningItem], 1, 0, '');
  const subToggleBtn = multiPanelEl.querySelector('.live-sub-toggle');
  const subHost = multiPanelEl.querySelector('.live-sub-scroll-host');
  assert.ok(subToggleBtn && subHost);

  let subHostHeight = 0;
  Object.defineProperty(subHost, 'offsetHeight', { configurable: true, get: () => subHostHeight });
  Object.defineProperty(subHost, 'scrollHeight', { configurable: true, get: () => 120 });

  // 1. Expand subagents below topbar: inner animation runs, finish does NOT trigger outer .is-morphing snap-back
  subHostHeight = 120;
  panelHeight = 260;
  const posBeforeExpand = positionCalls;
  subToggleBtn.onclick({ stopPropagation() {} });
  assert.equal(subHost.classList.contains('is-sub-animating'), true);
  assert.equal(multiPanelEl.classList.contains('is-morphing'), false);
  subHost.ontransitionend({ target: subHost, propertyName: 'height' });
  while (rafQueue.length) rafQueue.shift()(Date.now());
  assert.equal(multiPanelEl.classList.contains('is-morphing'), false, 'Expand settle must not replay outer morph');
  assert.equal(multiPanelEl.style.height, '', 'Multi panel height stays auto without snap-back');
  assert.ok(positionCalls > posBeforeExpand, 'Expand settle refreshes bounds and stable rect');

  // 2. Collapse subagents below topbar: inner collapse runs, finish does NOT trigger outer .is-morphing snap-back
  subHostHeight = 120;
  subToggleBtn.onclick({ stopPropagation() {} });
  assert.equal(subHost.classList.contains('is-sub-animating'), true);
  panelHeight = 140;
  subHostHeight = 0;
  subHost.ontransitionend({ target: subHost, propertyName: 'height' });
  while (rafQueue.length) rafQueue.shift()(Date.now());
  assert.equal(multiPanelEl.classList.contains('is-morphing'), false, 'Collapse settle must not replay outer morph');
  assert.equal(multiPanelEl.style.height, '', 'Multi panel height stays auto after collapse');

  // 3. Docked is-above (composer): defers to synchronized outer top+height morph instead of inner height animation
  multiPanelEl.classList.add('is-above');
  subHost.closest = (sel) => (String(sel).includes('.wm-multi-panel.is-above') ? multiPanelEl : null);
  subHostHeight = 120;
  panelHeight = 260;
  subToggleBtn.onclick({ stopPropagation() {} });
  assert.equal(subHost.classList.contains('is-sub-animating'), false, 'is-above skips competing inner animation');
  while (rafQueue.length) rafQueue.shift()(Date.now());
  assert.equal(multiPanelEl.classList.contains('is-morphing'), true, 'is-above uses single synchronized outer top+height morph');
  assert.equal(multiPanelEl.style.height, '260px');
});
