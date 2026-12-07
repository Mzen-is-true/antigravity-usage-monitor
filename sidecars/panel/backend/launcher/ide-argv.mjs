/** @fileoverview IDE/VS Code argv.json 路径、JSONC 保格式扫描与受管写入。 */

import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { writeTextFileAtomicSync } from '../core/fs-atomic.mjs';
import { VSCODE_HOST_VARIANTS, hasVsCodeAntigravitySupport } from '../host/vscode-support.mjs';

/**
 * 解析 Antigravity IDE 启动参数文件 `argv.json` 路径（兼容便携模式 `VSCODE_PORTABLE`）。
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @param {string} [homeDir=homedir()]
 * @returns {string}
 */
export function resolveIdeArgvPath(env = process.env, homeDir = homedir()) {
  const portableRoot = String(env?.VSCODE_PORTABLE || '').trim();
  if (portableRoot) {
    return join(portableRoot, 'argv.json');
  }
  return join(homeDir, '.antigravity-ide', 'argv.json');
}

/**
 * 词法扫描 JSONC 文本（支持 `//`、`/* ... * /` 注释与尾随逗号），提取纯 JSON 字符串及顶层键值坐标。
 *
 * @param {string} rawText
 */
function scanJsoncObject(rawText) {
  const text = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
  const offsetDelta = rawText.length - text.length;
  const tokens = [];
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < len && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const closeIdx = text.indexOf('*/', i + 2);
      if (closeIdx < 0) return null;
      i = closeIdx + 2;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < len) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      const rawToken = text.slice(start, i);
      let strVal = null;
      try {
        strVal = JSON.parse(rawToken);
      } catch {
        return null;
      }
      tokens.push({
        type: 'string',
        value: strVal,
        raw: rawToken,
        start: start + offsetDelta,
        end: i + offsetDelta,
      });
      continue;
    }
    if ('{}[]:,'.includes(ch)) {
      tokens.push({
        type: 'punct',
        raw: ch,
        start: i + offsetDelta,
        end: i + 1 + offsetDelta,
      });
      i += 1;
      continue;
    }
    const start = i;
    while (
      i < len &&
      !' \t\r\n{}[]:,"'.includes(text[i]) &&
      !(text[i] === '/' && (text[i + 1] === '/' || text[i + 1] === '*'))
    ) {
      i += 1;
    }
    tokens.push({
      type: 'primitive',
      raw: text.slice(start, i),
      start: start + offsetDelta,
      end: i + offsetDelta,
    });
  }

  if (tokens.length < 2 || tokens[0].raw !== '{' || tokens[tokens.length - 1].raw !== '}') {
    return null;
  }

  const cleanParts = [];
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];
    const nextTok = tokens[idx + 1];
    if (tok.raw === ',' && nextTok && (nextTok.raw === '}' || nextTok.raw === ']')) {
      continue;
    }
    cleanParts.push(tok.raw);
  }

  let parsed = null;
  try {
    parsed = JSON.parse(cleanParts.join(''));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const topProps = new Map();
  let depth = 0;
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];
    if (tok.raw === '{' || tok.raw === '[') {
      depth += 1;
      continue;
    }
    if (tok.raw === '}' || tok.raw === ']') {
      depth -= 1;
      continue;
    }
    if (depth === 1 && tok.type === 'string' && tokens[idx + 1]?.raw === ':') {
      const valFirst = tokens[idx + 2];
      if (!valFirst) break;
      let valLastIdx = idx + 2;
      if (valFirst.raw === '{' || valFirst.raw === '[') {
        let subDepth = 1;
        valLastIdx += 1;
        while (valLastIdx < tokens.length && subDepth > 0) {
          if (tokens[valLastIdx].raw === '{' || tokens[valLastIdx].raw === '[') subDepth += 1;
          else if (tokens[valLastIdx].raw === '}' || tokens[valLastIdx].raw === ']') subDepth -= 1;
          if (subDepth > 0) valLastIdx += 1;
        }
      }
      const valLast = tokens[valLastIdx] || valFirst;
      topProps.set(tok.value, {
        keyStart: tok.start,
        keyEnd: tok.end,
        valStart: valFirst.start,
        valEnd: valLast.end,
        prevCommaIdx: tokens[idx - 1]?.raw === ',' ? tokens[idx - 1].start : -1,
        nextCommaIdx: tokens[valLastIdx + 1]?.raw === ',' ? tokens[valLastIdx + 1].start : -1,
      });
      idx = valLastIdx;
    }
  }

  const closeTok = tokens[tokens.length - 1];
  const prevTok = tokens[tokens.length - 2];
  return {
    parsed,
    topProps,
    closeBraceIdx: closeTok.start,
    lastSigEndIdx: prevTok.end,
    lastSigRaw: prevTok.raw,
  };
}

const VSCODE_ARGV_MANAGED_COMMENT = '/* Added by Antigravity Usage Monitor */';
const VSCODE_ARGV_NUMERIC_PREFIX = '/* Original port before Usage Monitor normalization: ';
const VSCODE_ARGV_NUMERIC_COMMENT_RE =
  /^\s*\/\* Original port before Usage Monitor normalization: (-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?) \*\//i;

/**
 * 保留 JSONC 注释与缩进，并为宿主补齐字符串类型的 `"remote-debugging-port"`。
 * VS Code 使用归属注释标记新增的键，已有键由用户管理。
 *
 * @param {string} rawText
 * @returns {{ changed: boolean, valid: boolean, alreadyConfigured?: boolean, portValue?: string, reason?: string, text: string }}
 */
export function ensureRemoteDebuggingInArgvText(rawText, { enabled = true, managedVsCode = false } = {}) {
  const key = managedVsCode
    ? `"remote-debugging-port" ${VSCODE_ARGV_MANAGED_COMMENT}`
    : '"remote-debugging-port"';
  if (!enabled) {
    if (typeof rawText !== 'string' || !rawText.trim()) {
      return { changed: false, valid: true, text: String(rawText || '') };
    }
    const scanned = scanJsoncObject(rawText);
    if (!scanned) {
      return { changed: false, valid: false, reason: 'invalid_jsonc', text: rawText };
    }
    const existingVal = scanned.parsed['remote-debugging-port'];
    const propSpan = scanned.topProps.get('remote-debugging-port');
    const keySuffix = propSpan ? rawText.slice(propSpan.keyEnd, propSpan.valStart) : '';
    const numericComment = managedVsCode ? VSCODE_ARGV_NUMERIC_COMMENT_RE.exec(keySuffix) : null;
    if (numericComment && existingVal === String(Number(numericComment[1]))) {
      return {
        changed: true,
        valid: true,
        text:
          rawText.slice(0, propSpan.keyEnd) +
          keySuffix.slice(numericComment[0].length) +
          numericComment[1] +
          rawText.slice(propSpan.valEnd),
      };
    }
    const isManagedZero = managedVsCode
      ? existingVal === '0' &&
        keySuffix.trim().replace(/\s*:\s*$/, '') === VSCODE_ARGV_MANAGED_COMMENT
      : existingVal === 0 || (typeof existingVal === 'string' && existingVal.trim() === '0');
    if (!isManagedZero) {
      return {
        changed: false,
        valid: true,
        alreadyConfigured:
          (typeof existingVal === 'string' && existingVal.trim().length > 0) ||
          (typeof existingVal === 'number' &&
            Number.isInteger(existingVal) &&
            existingVal > 0 &&
            existingVal <= 65535),
        text: rawText,
      };
    }
    if (!propSpan) {
      return { changed: false, valid: true, text: rawText };
    }
    let lineStart = propSpan.keyStart;
    while (lineStart > 0 && (rawText[lineStart - 1] === ' ' || rawText[lineStart - 1] === '\t')) {
      lineStart -= 1;
    }
    const ownsLineStart =
      lineStart === 0 || rawText[lineStart - 1] === '\n' || rawText[lineStart - 1] === '\r';
    const delStart = ownsLineStart ? lineStart : propSpan.keyStart;

    let nextText = rawText;
    if (propSpan.nextCommaIdx >= 0) {
      let delEnd = propSpan.nextCommaIdx + 1;
      let cursor = delEnd;
      while (cursor < rawText.length && (rawText[cursor] === ' ' || rawText[cursor] === '\t')) {
        cursor += 1;
      }
      if (ownsLineStart && (rawText[cursor] === '\r' || rawText[cursor] === '\n')) {
        delEnd = rawText[cursor] === '\r' && rawText[cursor + 1] === '\n' ? cursor + 2 : cursor + 1;
      }
      nextText = rawText.slice(0, delStart) + rawText.slice(delEnd);
    } else if (propSpan.prevCommaIdx >= 0) {
      let delEnd = propSpan.valEnd;
      let cursor = delEnd;
      while (cursor < rawText.length && (rawText[cursor] === ' ' || rawText[cursor] === '\t')) {
        cursor += 1;
      }
      if (ownsLineStart && (rawText[cursor] === '\r' || rawText[cursor] === '\n')) {
        delEnd = rawText[cursor] === '\r' && rawText[cursor + 1] === '\n' ? cursor + 2 : cursor + 1;
      }
      const withoutProp = rawText.slice(0, delStart) + rawText.slice(delEnd);
      nextText =
        withoutProp.slice(0, propSpan.prevCommaIdx) + withoutProp.slice(propSpan.prevCommaIdx + 1);
    } else {
      let delEnd = propSpan.valEnd;
      let cursor = delEnd;
      while (cursor < rawText.length && (rawText[cursor] === ' ' || rawText[cursor] === '\t')) {
        cursor += 1;
      }
      if (ownsLineStart && (rawText[cursor] === '\r' || rawText[cursor] === '\n')) {
        delEnd = rawText[cursor] === '\r' && rawText[cursor + 1] === '\n' ? cursor + 2 : cursor + 1;
      }
      nextText = rawText.slice(0, delStart) + rawText.slice(delEnd);
    }

    const verifyOff = scanJsoncObject(nextText);
    if (!verifyOff || Object.prototype.hasOwnProperty.call(verifyOff.parsed, 'remote-debugging-port')) {
      return { changed: false, valid: false, reason: 'post_check_failed', text: rawText };
    }
    return { changed: nextText !== rawText, valid: true, removed: true, text: nextText };
  }

  if (typeof rawText !== 'string' || !rawText.trim()) {
    // Antigravity IDE 新建文件保持纯 JSON。VS Code 使用 JSONC 注释记录这个键的归属。
    const fresh = `{\n\t${key}: "0"\n}\n`;
    return { changed: true, valid: true, portValue: '0', text: fresh };
  }

  const scanned = scanJsoncObject(rawText);
  if (!scanned) {
    return { changed: false, valid: false, reason: 'invalid_jsonc', text: rawText };
  }

  const existingVal = scanned.parsed['remote-debugging-port'];
  if (typeof existingVal === 'string' && existingVal.trim().length > 0) {
    return {
      changed: false,
      valid: true,
      alreadyConfigured: true,
      portValue: existingVal.trim(),
      text: rawText,
    };
  }
  const propSpan = scanned.topProps.get('remote-debugging-port');
  const isValidNumericPort = typeof existingVal === 'number' &&
    Number.isInteger(existingVal) && existingVal >= 0 && existingVal <= 65535;
  if (managedVsCode && propSpan && !isValidNumericPort) {
    return { changed: false, valid: true, text: rawText };
  }

  const desiredPortStr = isValidNumericPort ? String(existingVal) : '0';

  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  const indentMatch = rawText.match(/^[ \t]+(?=")/m);
  const indent = indentMatch ? indentMatch[0] : '\t';

  let nextText = '';
  if (propSpan) {
    const originalPort = rawText.slice(propSpan.valStart, propSpan.valEnd);
    const marker = managedVsCode ? ' ' + VSCODE_ARGV_NUMERIC_PREFIX + originalPort + ' */' : '';
    nextText =
      rawText.slice(0, propSpan.keyEnd) +
      marker +
      rawText.slice(propSpan.keyEnd, propSpan.valStart) +
      JSON.stringify(desiredPortStr) +
      rawText.slice(propSpan.valEnd);
  } else {
    let working = rawText;
    let closeIdx = scanned.closeBraceIdx;
    if (scanned.lastSigRaw !== '{' && scanned.lastSigRaw !== ',') {
      working =
        working.slice(0, scanned.lastSigEndIdx) + ',' + working.slice(scanned.lastSigEndIdx);
      closeIdx += 1;
    }
    let insertPos = closeIdx;
    while (insertPos > 0 && (working[insertPos - 1] === ' ' || working[insertPos - 1] === '\t')) {
      insertPos -= 1;
    }
    const hasNewlineBeforeClose =
      insertPos > 0 && (working[insertPos - 1] === '\n' || working[insertPos - 1] === '\r');
    const insertion = hasNewlineBeforeClose
      ? `${indent}${key}: ${JSON.stringify(desiredPortStr)}${eol}`
      : `${eol}${indent}${key}: ${JSON.stringify(desiredPortStr)}${eol}`;
    nextText = working.slice(0, insertPos) + insertion + working.slice(insertPos);
  }

  const verifyScan = scanJsoncObject(nextText);
  if (!verifyScan || verifyScan.parsed['remote-debugging-port'] !== desiredPortStr) {
    return { changed: false, valid: false, reason: 'post_check_failed', text: rawText };
  }

  return {
    changed: true,
    valid: true,
    portValue: desiredPortStr,
    text: nextText,
  };
}

function patchSingleHostArgvFile(
  argvPath,
  { enabled = true, createDir = false, missingReason = 'dir_missing', managedVsCode = false } = {}
) {
  try {
    const dirPath = dirname(argvPath);
    if (!existsSync(dirPath)) {
      if (!createDir || !enabled) {
        return { checked: true, updated: false, reason: missingReason, argvPath };
      }
      mkdirSync(dirPath, { recursive: true });
    }
    if (!enabled && !existsSync(argvPath)) {
      return { checked: true, updated: false, alreadyConfigured: false, argvPath };
    }
    const rawText = existsSync(argvPath) ? readFileSync(argvPath, 'utf8') : '';
    const patched = ensureRemoteDebuggingInArgvText(rawText, { enabled, managedVsCode });
    if (!patched.valid) {
      return { checked: true, updated: false, reason: patched.reason || 'invalid_jsonc', argvPath };
    }
    if (!patched.changed) {
      return {
        checked: true,
        updated: false,
        alreadyConfigured: Boolean(patched.alreadyConfigured),
        portValue: patched.portValue,
        argvPath,
      };
    }
    writeTextFileAtomicSync(argvPath, patched.text);
    return {
      checked: true,
      updated: true,
      removed: Boolean(patched.removed),
      alreadyConfigured: Boolean(enabled),
      portValue: patched.portValue,
      argvPath,
    };
  } catch (err) {
    return {
      checked: true,
      updated: false,
      reason: err?.code || 'io_error',
      argvPath,
    };
  }
}

/**
 * 当本机存在 `~/.antigravity-ide` 配置目录且开启双栖模式时，自动补齐 `argv.json` 中的
 * `"remote-debugging-port": "0"`；显式关闭时剥离受管 `"0"` 端口并保留自定义配置与注释。
 *
 * @param {{ env?: Record<string, string|undefined>, homeDir?: string, enabled?: boolean }} [options]
 */
export function ensureIdeRemoteDebuggingArgv({
  env = process.env,
  homeDir = homedir(),
  enabled = true,
} = {}) {
  const argvPath = resolveIdeArgvPath(env, homeDir);
  return patchSingleHostArgvFile(argvPath, {
    enabled,
    createDir: false,
    missingReason: 'ide_dir_missing',
  });
}

/**
 * 独立维护标准 VS Code / VS Code Insiders 的 `~/.vscode/argv.json` 与 `~/.vscode-insiders/argv.json`：
 * - 开启时仅为已安装 Antigravity 扩展 / 本机 `agy` CLI 插件 /（在允许 Remote-SSH 时）Remote-SSH 的目录补齐 `"remote-debugging-port": "0"`；
 * - 关闭（如用户关闭 `autoConfigureLaunch`）时仅剥离带有归属标记的 `"0"` 端口；
 * - 与 Antigravity IDE / Desktop 状态分离，避免误触发桌面端重拉横幅。
 *
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   homeDir?: string,
 *   enabled?: boolean,
 *   enableRemoteSsh?: boolean,
 *   platform?: string,
 *   fsOps?: object|null,
 * }} [options]
 */
export function ensureVsCodeRemoteDebuggingArgv({
  env = process.env,
  homeDir = homedir(),
  enabled = true,
  enableRemoteSsh = true,
  stripUnsupported = false,
  platform = process.platform,
  fsOps = null,
} = {}) {
  let updated = false;
  let removed = false;
  let alreadyConfigured = false;
  const results = [];
  for (const variant of VSCODE_HOST_VARIANTS) {
    const root = join(homeDir, variant.rootName);
    const supported = enabled
      ? hasVsCodeAntigravitySupport(root, env, homeDir, fsOps, { enableRemoteSsh, platform })
      : false;
    if (enabled && !supported) {
      if (!stripUnsupported) {
        continue;
      }
      const stripRes = patchSingleHostArgvFile(join(root, 'argv.json'), {
        enabled: false,
        managedVsCode: true,
        createDir: false,
        missingReason: 'vscode_dir_missing',
      });
      results.push(stripRes);
      if (stripRes.updated) updated = true;
      if (stripRes.removed) removed = true;
      continue;
    }
    const res = patchSingleHostArgvFile(join(root, 'argv.json'), {
      enabled,
      managedVsCode: true,
      createDir: false,
      missingReason: 'vscode_dir_missing',
    });
    results.push(res);
    if (res.updated) updated = true;
    if (res.removed) removed = true;
    if (res.alreadyConfigured) alreadyConfigured = true;
  }
  return {
    checked: results.length > 0,
    updated,
    removed,
    alreadyConfigured,
    results,
  };
}
