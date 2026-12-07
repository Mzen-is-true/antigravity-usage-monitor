/**
 * @fileoverview Zero-dependency frontend ownership, module, CSS and i18n checks.
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext, Script } from 'node:vm';
import { cssOrder, jsOrder, stripModuleSyntax } from './build-bundle.mjs';
import { SUPPORTED_LOCALES } from '../shared/settings-normalization.mjs';

const PANEL_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const slash = path => path.replace(/\\/g, '/');
const read = path => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]);
const hostColor = /--(?:vscode-[\w-]*(?:background|foreground|border)|background|foreground|muted-foreground|card|primary|destructive)\b/i;

/** Parse the project's flat CSS rules, retaining media/container/keyframe ancestry. */
export function parseCssDeclarations(source) {
  const declarations = [], stack = [];
  let chunk = '', quote = '', parentheses = 0;
  const emit = () => {
    const match = /^\s*([\w-]+)\s*:\s*([\s\S]+?)\s*$/.exec(chunk);
    if (match && stack.length) declarations.push({ selector: stack.join(' > '), property: match[1], value: match[2] });
    chunk = '';
  };
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      chunk += ch;
      if (ch === '\\') chunk += source[++i] || '';
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) throw new Error('Unterminated CSS comment');
      i = end + 1;
      chunk += ' ';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      chunk += ch;
    } else if (ch === '(' || ch === '[') {
      parentheses++;
      chunk += ch;
    } else if (ch === ')' || ch === ']') {
      parentheses--;
      chunk += ch;
    } else if (!parentheses && ch === '{') {
      stack.push(chunk.trim().replace(/\s+/g, ' '));
      chunk = '';
    } else if (!parentheses && ch === ';') {
      emit();
    } else if (!parentheses && ch === '}') {
      emit();
      stack.pop();
    } else {
      chunk += ch;
    }
  }
  if (quote || parentheses || stack.length) throw new Error('Unbalanced CSS syntax');
  return declarations;
}

function isInsideHPropsObject(tokens, styleIdx, source) {
  let depth = 0;
  for (let i = styleIdx - 1; i >= 0; i -= 1) {
    const tok = tokens[i];
    if (tok.kind !== 'punct') continue;
    if (tok.text === '}' || tok.text === ')' || tok.text === ']') {
      depth += 1;
    } else if (tok.text === '{') {
      if (depth === 0) {
        const tag = tokens[i - 1];
        const openParen = tokens[i - 2];
        const callee = tokens[i - 3];
        return Boolean(
          tag?.kind === 'string' &&
          openParen?.kind === 'punct' && openParen.text === '(' &&
          callee?.kind === 'identifier' && callee.text === 'h' &&
          /^\s*,\s*$/.test(source.slice(tag.end, tok.start))
        );
      }
      depth -= 1;
    } else if (tok.text === '(' || tok.text === '[') {
      if (depth === 0) return false;
      depth -= 1;
    }
  }
  return false;
}

function resolveOpeningBraceFunctionName(tokens, braceIdx) {
  const closeParen = tokens[braceIdx - 1];
  if (closeParen?.kind !== 'punct' || closeParen.text !== ')') return null;
  let parenDepth = 1;
  let openParenIdx = -1;
  for (let i = braceIdx - 2; i >= 0; i -= 1) {
    const tok = tokens[i];
    if (tok.kind !== 'punct') continue;
    if (tok.text === ')') parenDepth += 1;
    else if (tok.text === '(') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        openParenIdx = i;
        break;
      }
    }
  }
  if (openParenIdx < 2) return null;
  const nameTok = tokens[openParenIdx - 1];
  const fnTok = tokens[openParenIdx - 2];
  return fnTok?.kind === 'identifier' && fnTok.text === 'function' && nameTok?.kind === 'identifier'
    ? nameTok.text
    : null;
}

export function scanFrontendModule(source) {
  const imports = [], exports = new Set(), tokens = [], unsupported = [];
  const code = stripModuleSyntax(source, (specifier, clause) => imports.push({ specifier, clause }), name => exports.add(name), {
    stripComments: true,
    onModuleSyntax: syntax => unsupported.push(syntax),
    onToken: token => tokens.push(token),
  });
  return { imports, exports, tokens, unsupported, code };
}

export function checkFrontend(panelDir = PANEL_DIR) {
  const errors = [], modules = new Map(), usedExceptions = new Set();
  const exceptions = JSON.parse(read(join(panelDir, 'scripts/frontend-exceptions.json')));
  if (!Array.isArray(exceptions)) throw new Error('frontend-exceptions.json must be an array');
  for (const entry of exceptions) {
    for (const key of ['rule', 'file', 'symbol', 'reason', 'boundary', 'exit']) {
      if (typeof entry[key] !== 'string' || !entry[key].trim()) throw new Error(`Exception requires ${key}`);
    }
    if (/[?*]/.test(entry.file) || !existsSync(join(panelDir, entry.file))) throw new Error(`Exception must name an existing file: ${entry.file}`);
  }
  const exempt = (rule, file, symbol) => {
    const entry = exceptions.find(item => item.rule === rule && item.file === file && item.symbol === symbol);
    if (entry) usedExceptions.add(entry);
    return Boolean(entry);
  };
  const fail = (file, rule, message) => errors.push(`${file}: [${rule}] ${message}`);
  const checkOrder = (order, files, name) => {
    const registered = new Set();
    for (const file of order) {
      if (registered.has(file)) fail(file, 'MODULE', `duplicate ${name} entry`);
      if (!existsSync(join(panelDir, file))) fail(file, 'MODULE', `missing ${name} file`);
      registered.add(file);
    }
    for (const file of files) if (!registered.has(file)) fail(file, 'MODULE', `not registered in ${name}`);
  };
  const sourceFiles = walk(join(panelDir, 'src')).map(file => slash(relative(panelDir, file)));
  checkOrder(jsOrder, sourceFiles.filter(file => /\.m?js$/.test(file)), 'jsOrder');
  checkOrder(cssOrder, sourceFiles.filter(file => /\.css$/.test(file)), 'cssOrder');
  const pure = file => file.startsWith('src/domain/') || /ViewModel\.js$/.test(file) || ['src/store/telemetryReconcile.js', 'src/components/charts/stepChartMath.js'].includes(file);
  const transport = file => file.startsWith('src/api/') || file === 'src/core/httpClient.js' || file === 'src/core/hostI18nClient.js';
  const packageJson = JSON.parse(read(join(panelDir, 'package.json')));
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    if (Object.keys(packageJson[key] || {}).length) fail('package.json', 'DEPENDENCIES', `${key} must remain empty`);
  }

  for (const file of new Set(jsOrder)) {
    if (!existsSync(join(panelDir, file))) continue;
    const source = read(join(panelDir, file));
    const scanned = scanFrontendModule(source);
    modules.set(file, { ...scanned, source, dependencies: [] });
    new Script(scanned.code, { filename: file });
    for (const syntax of scanned.unsupported) fail(file, 'SYNTAX', `${syntax.kind} at line ${source.slice(0, syntax.offset).split('\n').length}; explicit syntax review required`);
    if (!file.startsWith('src/')) continue;
    const braceFnStack = [];
    for (let idx = 0; idx < scanned.tokens.length; idx += 1) {
      const token = scanned.tokens[idx];
      if (token.kind === 'punct') {
        if (token.text === '{') braceFnStack.push(resolveOpeningBraceFunctionName(scanned.tokens, idx));
        else if (token.text === '}' && braceFnStack.length) braceFnStack.pop();
        continue;
      }
      if (token.kind === 'identifier') {
        if (!transport(file) && (token.text === 'callSidecarApi' || token.text === 'callSidecarApiWithCompatibility')) fail(file, 'API', 'business requests belong to src/api/');
        if (!transport(file) && token.text === 'fetch' && /^\s*(?:\?\.\s*)?\(/.test(source.slice(token.end))) fail(file, 'API', 'direct fetch belongs to the transport boundary');
        if (pure(file) && ['document', 'window', 'fetch', 'XMLHttpRequest'].includes(token.text)) fail(file, 'PURE', `pure calculation reads ${token.text}`);
        if (token.text === 'style' && /^\s*:/.test(source.slice(token.end)) && isInsideHPropsObject(scanned.tokens, idx, source)) fail(file, 'STYLE', 'move static appearance declarations to the owning stylesheet');
        if (token.text === 'style') {
          const literal = /^\s*\.\s*(color|background(?:Color)?|fontSize|borderRadius)\s*=\s*(['"])([^'"\n]+)\2/.exec(source.slice(token.end));
          if (literal) fail(file, 'STYLE', `static ${literal[1]} belongs in CSS: ${literal[3]}`);
        }
      }
      if (['string', 'template'].includes(token.kind) && token.text.startsWith('/api/') && !transport(file) && !file.startsWith('src/i18n/')) fail(file, 'API', 'business URL literals belong to src/api/');
      if (token.kind === 'string' && hostColor.test(token.text) && /^(?:src\/components\/|src\/views\/|src\/features\/)/.test(file)) {
        let owner = '';
        for (let k = braceFnStack.length - 1; k >= 0; k -= 1) {
          if (braceFnStack[k]) { owner = braceFnStack[k]; break; }
        }
        if (!exempt('HOST_COLOR', file, owner)) fail(file, 'HOST_COLOR', `host colors must pass through tokens/appearance: ${token.text}`);
      }
    }
  }
  for (const [file, module] of modules) {
    for (const { specifier, clause } of module.imports) {
      if (!specifier.startsWith('.')) { fail(file, 'IMPORT', `only relative runtime imports are supported: ${specifier}`); continue; }
      const target = slash(relative(panelDir, resolve(panelDir, dirname(file), specifier)));
      module.dependencies.push(target);
      const dependency = modules.get(target);
      if (!dependency) { fail(file, 'IMPORT', `missing or unregistered module ${specifier}`); continue; }
      const binding = clause.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ').trim();
      const named = /^\{([^}]*)\}\s*from$/.exec(binding);
      if (binding && !named) fail(file, 'IMPORT', `unsupported import binding: ${binding}`);
      for (const item of named?.[1].split(',') || []) {
        const name = item.trim().split(/\s+as\s+/)[0];
        if (name && !dependency.exports.has(name)) fail(file, 'IMPORT', `${specifier} does not export ${name}`);
      }
      if (file.startsWith('src/components/ui/') && /^(?:src\/(?:store|api|features|views)\/|src\/components\/(?:widgets|layout)\/|src\/App\.js$)/.test(target)) fail(file, 'UI', `base UI cannot import ${target}`);
      if (pure(file)) {
        const importedNames = (named?.[1].split(',') || []).map(item => item.trim().split(/\s+as\s+/)[0]).filter(Boolean);
        const support = target === 'src/core/formatters.js' ||
          (target === 'src/i18n/index.js' && importedNames.length > 0 && importedNames.every(name => ['t', 'tForLocale', 'getEffectiveLocale', 'isEnglishLocale'].includes(name)));
        if (!pure(target) && !target.startsWith('shared/') && !support) fail(file, 'PURE', `pure calculation cannot import ${target}`);
      }
      if (!transport(file) && /\bcallSidecarApi(?:WithCompatibility)?\b/.test(binding)) fail(file, 'API', 'import business operations from src/api/');
    }
  }
  const visited = new Set(), active = [];
  const visit = file => {
    if (active.includes(file)) { fail(file, 'CYCLE', [...active.slice(active.indexOf(file)), file].join(' -> ')); return; }
    if (visited.has(file)) return;
    active.push(file);
    for (const dependency of modules.get(file)?.dependencies || []) visit(dependency);
    active.pop();
    visited.add(file);
  };
  for (const file of modules.keys()) visit(file);

  for (const file of cssOrder) {
    if (!existsSync(join(panelDir, file))) continue;
    for (const { selector, property, value } of parseCssDeclarations(read(join(panelDir, file)))) {
      const symbol = `${selector} | ${property}`;
      const valueCode = value.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '');
      if (file !== 'src/styles/tokens.css' && hostColor.test(valueCode) && !exempt('HOST_COLOR', file, symbol)) fail(file, 'HOST_COLOR', symbol);
      const paletteOwner = ['src/styles/tokens.css'].includes(file);
      const literalColor = /#[\da-f]{3,8}\b|\b(?:rgb|hsl)a?\(/i.test(valueCode) ||
        (/color|background|border|shadow|fill|stroke/.test(property) && /\b(?:white|black|red|blue|green|yellow|orange|purple|gr[ae]y)\b/i.test(valueCode));
      if (!paletteOwner && literalColor && !exempt('HOST_COLOR', file, symbol)) fail(file, 'COLOR', `${symbol}: use a semantic token`);
      if (property === 'font-size' && /\d(?:px|rem|em)\b/.test(valueCode) && !exempt('FIXED_FONT', file, symbol)) fail(file, 'FONT', `${symbol}: use a font token`);
      if (!/!important\s*$/.test(value)) continue;
      const finalSelector = selector.split(' > ').at(-1);
      const hidden = property === 'display' && value === 'none !important' && finalSelector.split(',').every(part => /\[hidden\]/.test(part) && !/:not\([^)]*\[hidden\]/.test(part));
      const scrollbar = /::-webkit-scrollbar$/.test(finalSelector) && ['width', 'height', 'display'].includes(property) && /^(?:0|none) !important$/.test(value);
      const reducedMotion = /@media\s*\(prefers-reduced-motion:\s*reduce\)/.test(selector) && ['transition', 'animation'].includes(property) && value === 'none !important';
      if (!hidden && !scrollbar && !reducedMotion && !exempt('IMPORTANT', file, symbol)) fail(file, 'IMPORTANT', symbol);
    }
  }

  const dictionaries = new Map();
  for (const locale of SUPPORTED_LOCALES) {
    const file = `src/i18n/${locale}.js`, module = modules.get(file);
    if (!module) continue;
    const keys = new Set();
    for (const token of module.tokens) {
      if (token.kind !== 'string' || !/^\s*:/.test(module.source.slice(token.end))) continue;
      if (keys.has(token.text)) fail(file, 'I18N', `duplicate key ${token.text}`);
      keys.add(token.text);
    }
    const exported = [...module.exports];
    if (exported.length !== 1) { fail(file, 'I18N', 'expected one dictionary export'); continue; }
    dictionaries.set(locale, runInNewContext(`${module.code}\n${exported[0]}`));
  }
  const base = dictionaries.get('en-US');
  if (base) {
    const placeholders = text => [...new Set(String(text).match(/\{\w+\}/g) || [])].sort().join(',');
    for (const [locale, dict] of dictionaries) {
      for (const key of new Set([...Object.keys(base), ...Object.keys(dict)])) {
        if (!(key in base) || !(key in dict)) fail(`src/i18n/${locale}.js`, 'I18N', `key set differs: ${key}`);
        else if (placeholders(base[key]) !== placeholders(dict[key])) fail(`src/i18n/${locale}.js`, 'I18N', `placeholder set differs: ${key}`);
      }
    }
    for (const [file, module] of modules) {
      if (!file.startsWith('src/') || file.startsWith('src/i18n/')) continue;
      const keyPrefix = /const key = \(name\) => `([^`$]+)\$\{name\}`;/.exec(module.source)?.[1];
      for (const token of module.tokens) {
        if (token.kind !== 'string') continue;
        const before = module.source.slice(Math.max(0, token.start - 110), token.start);
        if (/(?:\bt|\btr)\(\s*$/.test(before) || /\btForLocale\([^,\n]+,\s*$/.test(before) || /(?:labelKey|titleKey|tipKey|i18nKey)\s*:\s*$/.test(before)) {
          if (!(token.text in base)) fail(file, 'I18N', `unknown literal key ${token.text}`);
        }
        if (keyPrefix && /\bkey\(\s*$/.test(before) && !((keyPrefix + token.text) in base)) fail(file, 'I18N', `unknown enumerated key ${keyPrefix + token.text}`);
      }
    }
  }
  for (const entry of exceptions) if (!usedExceptions.has(entry)) fail(entry.file, 'EXCEPTION', `unused exception ${entry.rule}: ${entry.symbol}`);
  if (errors.length) throw new Error(errors.join('\n'));
  return { modules: modules.size, stylesheets: cssOrder.length, locales: dictionaries.size, exceptions: usedExceptions.size };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkFrontend();
  console.log(`Frontend checks passed: ${result.modules} modules, ${result.stylesheets} stylesheets, ${result.locales} locales, ${result.exceptions} scoped exceptions`);
}
