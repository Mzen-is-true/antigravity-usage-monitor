import test from 'node:test';
import assert from 'node:assert/strict';
import { stripModuleSyntax } from '../scripts/build-bundle.mjs';
import { buildBundle, checkBundle, generateBundle } from '../scripts/build-bundle.mjs';
import { checkFrontend, parseCssDeclarations, scanFrontendModule } from '../scripts/check-frontend.mjs';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { I18N_DICTIONARIES, i18nStore, setI18nLanguage, tForLocale } from '../src/i18n/index.js';
import { getCapsuleMetricOptions, getOverviewMetricOptions } from '../src/registries/metricRegistry.js';
import { getOverviewModuleOptions } from '../src/registries/widgetRegistry.js';
import { formatCustomTokenComboHeader } from '../src/registries/stepColumnRegistry.js';
import { formatAnomalyKindLabel, formatAnomalyTagText } from '../src/domain/stepDiagnostics.js';
import { formatLiveActivityLabel } from '../src/domain/agentPresentation.js';
import { resolveLocalizedRangeLabel } from '../src/reports/exportCommon.js';
import { ACCOUNT_ERROR_CODES } from '../src/features/accounts/accountController.js';

test('frontend:F14: module callbacks cover side effects, multiline imports and named re-exports', () => {
  const imports = [], exports = [];
  const source = [
    "import './effect.js';",
    "import { first,\n second as local } from './values.js';",
    "export { first as publicName } from './values.js';",
    'export const own = 1;',
    'export { own as alias };',
    'const text = `import "./fake.js"; export { fake };`;',
    'const pattern = /import.*export/;',
  ].join('\n');
  const stripped = stripModuleSyntax(source, (specifier, clause) => imports.push([specifier, clause.trim()]), (name, isClause, local = name) => exports.push([name, isClause, local]));
  assert.deepEqual(imports, [['./effect.js', ''], ['./values.js', '{ first,\n second as local } from'], ['./values.js', '{  first as publicName  } from']]);
  assert.deepEqual(exports, [['publicName', true, 'publicName'], ['own', false, 'own'], ['alias', true, 'own']]);
  assert.match(stripped, /import "\.\/fake.js"/);
  assert.match(stripped, /const pattern = \/import\.\*export\//);
});

test('frontend:F14: star re-exports and dynamic imports are distinct from static named imports', () => {
  const imports = [];
  const stripped = stripModuleSyntax("export * from './values.js';\nasync function load() { return import('./lazy.js'); }", (specifier, clause) => imports.push([specifier, clause]));
  assert.deepEqual(imports, [['./values.js', '']]);
  assert.match(stripped, /import\('\.\/lazy.js'\)/);
});

test('frontend:F14: unsupported module syntax is reported even inside template expressions', () => {
  const result = scanFrontendModule([
    "export * from './a.js';",
    'export default function entry() {}',
    "const load = `${import('./lazy.js')}`;",
    'const url = import.meta.url;',
    'const fake = "import(\'fake\')"; // export default 1;',
  ].join('\n'));
  assert.deepEqual(result.unsupported.map(item => item.kind), ['star-export', 'default-export', 'dynamic-import', 'import-meta']);
});

test('frontend:F14: CSS scanning ignores delimiters inside comments, strings and functions', () => {
  assert.deepEqual(parseCssDeclarations('@media (width > 1px) { .a, .b { content: "}; !important"; color: var(--text-primary); /* } */ } }'), [
    { selector: '@media (width > 1px) > .a, .b', property: 'content', value: '"}; !important"' },
    { selector: '@media (width > 1px) > .a, .b', property: 'color', value: 'var(--text-primary)' },
  ]);
  assert.throws(() => parseCssDeclarations('.a { color: red;'), /Unbalanced CSS/);
});

test('frontend:F14: dynamic translation families resolve across all nine locales', (t) => {
  const before = i18nStore.getState();
  t.after(() => i18nStore.setState(before, { sync: true }));
  for (const [locale, dict] of Object.entries(I18N_DICTIONARIES)) {
    setI18nLanguage(locale);
    for (const [prefix, options] of [
      ['capMetric', getCapsuleMetricOptions({ selectedSlots: ['argon_weekly'] })],
      ['ovMetric', getOverviewMetricOptions()],
      ['module', getOverviewModuleOptions()],
    ]) for (const option of options) assert.equal(option.label, dict[`${prefix}.${option.value}`], `${locale}: ${prefix}.${option.value}`);
    for (const kind of ['rate_limit', 'timeout', 'capacity', 'disconnect', 'upstream', 'model_output', 'safety', 'auth_or_model', 'error']) {
      assert.equal(formatAnomalyKindLabel(kind), dict[`steps.anomalyKind.${kind}`]);
      assert.doesNotMatch(formatAnomalyTagText(kind, 2), /steps\.anomalyTag\.|\{n\}/);
    }
    assert.equal(formatAnomalyKindLabel('unrecognized'), dict['steps.anomalyKind.error']);
    for (const key of Object.keys(dict).filter(key => key.startsWith('live.act.') && !['live.act.awaitingApproval', 'live.act.compactionResuming'].includes(key))) {
      assert.equal(formatLiveActivityLabel({ actionKey: key.slice('live.act.'.length) }), dict[key]);
    }
    assert.equal(formatLiveActivityLabel({ actionKey: 'unrecognized', label: 'Custom activity' }), 'Custom activity');
    for (const range of ['5h', 'today', '24h', 'week', '7d', '14d', '30d', 'all', 'cycle', 'custom']) assert.equal(resolveLocalizedRangeLabel({ key: range }, locale), dict[`report.range.${range}`]);
    for (const hint of ['ctxNoModels', 'ctxMixedHint', 'ctxNoOptions', 'ctxBaselineHint']) assert.ok(dict[`settings.oth.${hint}`]);
    for (const code of ACCOUNT_ERROR_CODES) assert.ok(dict[`settings.account.${code}`], `${locale}: account error ${code}`);
    assert.doesNotMatch(formatCustomTokenComboHeader('context/in/cache/out/think/resp'), /steps\.tokSeg\./);
    assert.equal(tForLocale(locale, 'steps.chipAnomaly', { count: 3 }).includes('{count}'), false);
    assert.equal(tForLocale(locale, 'live.act.awaitingApproval', { label: 'Task' }).includes('{label}'), false);
  }
});

function fixture(t) {
  const dir = mkdtempSync(fileURLToPath(new URL('./.frontend-test-', import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  for (const name of ['src', 'shared']) cpSync(new URL(`../${name}/`, import.meta.url), join(dir, name), { recursive: true });
  mkdirSync(join(dir, 'scripts'));
  for (const name of ['scripts/frontend-exceptions.json', 'package.json', 'index.html', 'app.js', 'styles.css']) cpSync(new URL(`../${name}`, import.meta.url), join(dir, name));
  return dir;
}

test('frontend:F14: ownership gates reject concrete violations and accept existing boundaries', async (t) => {
  const dir = fixture(t);
  assert.equal(checkFrontend(dir).locales, Object.keys(I18N_DICTIONARIES).length);
  assert.equal(checkFrontend(dir).locales, 10);
  const cases = [
    ['src/components/ui/Panel.js', "import { uiStore } from '../../store/uiStore.js';\n", /\[UI\]/],
    ['src/components/ui/Panel.js', "import '../../views/SettingsView.js';\n", /\[UI\]/],
    ['src/domain/telemetrySelectors.js', "import { telemetryStore } from '../store/telemetryState.js';\n", /\[PURE\]/],
    ['src/domain/telemetrySelectors.js', "import { h } from '../core/domPatch.js';\n", /\[PURE\]/],
    ['src/App.js', "import { callSidecarApi as request } from './core/httpClient.js';\n", /\[API\]/],
    ['src/App.js', "const businessUrl = '/api/settings';\n", /\[API\]/],
    ['src/components/ui/Panel.js', 'window.fetch?.(`/api/telemetry`);\n', /\[API\]/],
    ['src/App.js', "import './missing.js';\n", /\[IMPORT\].*missing/],
    ['src/store/uiStore.js', "import '../main.js';\n", /\[CYCLE\]/],
    ['src/App.js', "const forbidden = h('div', { style: { color: 'red' } });\n", /\[STYLE\]/],
    ['src/App.js', "const nestedForbidden = h('div', { onClick: () => {}, style: { color: 'red' } });\n", /\[STYLE\]/],
    ['src/App.js', "document.body.style.color = 'red';\n", /\[STYLE\]/],
    ['src/features/accounts/AccountList.js', "const rawHostColor = '--vscode-editor-foreground';\n", /\[HOST_COLOR\]/],
    ['src/components/layout/overlay/overlayTheme.js', "function trailingLeak() { return '--vscode-editor-foreground'; }\n", /\[HOST_COLOR\]/],
    ['src/App.js', "const loadLater = () => import('./App.js');\n", /\[SYNTAX\].*dynamic-import/],
    ['src/App.js', "const badLabel = { labelKey: 'missing.frontend.key' };\n", /\[I18N\]/],
    ['src/styles/views-overview.css', '.forbidden { opacity: 1 !important; }\n', /\[IMPORTANT\]/],
    ['src/styles/views-overview.css', '.forbidden:not([hidden]) { display: none !important; }\n', /\[IMPORTANT\]/],
    ['src/styles/views-overview.css', '.forbidden { color: red; }\n', /\[COLOR\]/],
    ['src/styles/views-overview.css', '.forbidden { font-size: 12px; }\n', /\[FONT\]/],
    ['src/styles/views-overview.css', '.forbidden { color: var(--vscode-editor-foreground); }\n', /\[HOST_COLOR\]/],
    ['src/i18n/zh-CN.js', 'export const DUPLICATE = 1;\n', /\[I18N\].*one dictionary/],
  ];
  for (const [file, prefix, error] of cases) await t.test(`${file}: ${error}`, () => {
    const path = join(dir, file), original = readFileSync(path, 'utf8');
    try {
      writeFileSync(path, prefix + original);
      assert.throws(() => checkFrontend(dir), error);
    } finally { writeFileSync(path, original); }
  });
  const overlayThemePath = join(dir, 'src/components/layout/overlay/overlayTheme.js');
  const originalOverlayTheme = readFileSync(overlayThemePath, 'utf8');
  try {
    writeFileSync(overlayThemePath, originalOverlayTheme + "\nfunction afterSyncLeak() { return '--vscode-editor-foreground'; }\n");
    assert.throws(() => checkFrontend(dir), /\[HOST_COLOR\]/);
  } finally {
    writeFileSync(overlayThemePath, originalOverlayTheme);
  }
  const fake = join(dir, 'src/components/ui/Panel.js');
  writeFileSync(fake, readFileSync(fake, 'utf8') + '\nconst example = "t(\'missing.fake\') and element.style.color = \'red\'";\n// import("missing");\n');
  const css = join(dir, 'src/styles/views-overview.css');
  writeFileSync(css, readFileSync(css, 'utf8') + '\n.example::before { content: "var(--vscode-editor-background); !important"; }\n');
  writeFileSync(fake, readFileSync(fake, 'utf8') + '\nconst cliOptions = { style: \'bar\' };\n');
  assert.doesNotThrow(() => checkFrontend(dir));
  writeFileSync(join(dir, 'src/unregistered.js'), 'export const unused = true;');
  assert.throws(() => checkFrontend(dir), /unregistered\.js.*\[MODULE\]/);
});

test('frontend:F14: dictionary keys, placeholders, dependencies and stale exceptions are enforced', (t) => {
  const dir = fixture(t);
    for (const [file, change, error] of [
      ['src/i18n/zh-CN.js', text => text.replace("'app.title':", "'app.title': 'duplicate',\n  'app.title':"), /duplicate key app.title/],
      ['src/i18n/zh-CN.js', text => text.replace("'app.title':", "'app.title.extra':"), /key set differs/],
      ['src/i18n/zh-CN.js', text => text.replace("'app.title': '", "'app.title': '{newPlaceholder}"), /placeholder set differs/],
      ['package.json', text => JSON.stringify({ ...JSON.parse(text), devDependencies: { forbidden: '1' } }), /\[DEPENDENCIES\]/],
      ['scripts/frontend-exceptions.json', text => JSON.stringify([...JSON.parse(text), { rule: 'IMPORTANT', file: 'src/styles/base.css', symbol: '.unused | display', reason: 'test', boundary: 'test', exit: 'test' }]), /unused exception/],
    ]) {
      const path = join(dir, file), original = readFileSync(path, 'utf8');
      try { writeFileSync(path, change(original)); assert.throws(() => checkFrontend(dir), error); }
      finally { writeFileSync(path, original); }
    }
});

test('frontend:F14: bundle check compares content without writing or changing cache versions', (t) => {
  const dir = fixture(t);
  buildBundle(dir);
  const outputs = ['app.js', 'styles.css', 'index.html'];
  const before = outputs.map(file => ({ file, contents: readFileSync(join(dir, file)), modified: statSync(join(dir, file)).mtimeMs }));
  assert.doesNotThrow(() => checkBundle(dir));
  for (const { file, contents, modified } of before) {
    assert.deepEqual(readFileSync(join(dir, file)), contents);
    assert.equal(statSync(join(dir, file)).mtimeMs, modified);
  }
  const generated = generateBundle(dir, { version: 12345 });
  assert.match(generated.html, /styles\.css\?v=12345/);
  assert.match(generated.html, /app\.js\?v=12345/);
  for (const file of ['app.js', 'styles.css']) {
    const path = join(dir, file), original = readFileSync(path);
    writeFileSync(path, Buffer.concat([original, Buffer.from('\n/* stale */')]));
    const changed = readFileSync(path), modified = statSync(path).mtimeMs;
    assert.throws(() => checkBundle(dir), new RegExp(`${file.replace('.', '\\.')}.*generated content differs`));
    assert.deepEqual(readFileSync(path), changed);
    assert.equal(statSync(path).mtimeMs, modified);
    writeFileSync(path, original);
  }
  const htmlPath = join(dir, 'index.html');
  const html = readFileSync(htmlPath, 'utf8');
  for (const broken of [html.replace('/app.js?v=', '/different.js?v='), html.replace(/(\/app\.js\?v=)\d+/, '$199')]) {
    writeFileSync(htmlPath, broken);
    assert.throws(() => checkBundle(dir), /index.html: expected/);
    assert.equal(readFileSync(htmlPath, 'utf8'), broken);
  }
  writeFileSync(htmlPath, html);
  assert.deepEqual(readFileSync(htmlPath), before[2].contents);
  assert.equal(statSync(join(dir, 'styles.css')).size, before[1].contents.length);
});


test('frontend:R18: an aliased re-export cannot reuse a different outer binding', (t) => {
  const dir = fixture(t);
  const a = join(dir, 'src/core/reactive.js');
  const b = join(dir, 'src/core/appearance.js');
  writeFileSync(a, readFileSync(a, 'utf8') + "\nexport const auditCorrect = 'correct'; export const auditWrong = 'wrong';\n");
  writeFileSync(b, readFileSync(b, 'utf8') + "\nimport { auditCorrect as auditWrong } from './reactive.js'; export { auditWrong };\n");
  assert.throws(() => generateBundle(dir), /aliased re-export 'auditWrong' conflicts/);
});
