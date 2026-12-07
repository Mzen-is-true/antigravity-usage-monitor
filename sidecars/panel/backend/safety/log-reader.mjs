/** @fileoverview 安全审查日志发现、原始记录解析与分块读取；聚合写入交回 scanner。 */

import { homedir } from 'node:os';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { getAntigravityDesktopLogFiles, resolveAntigravityGeminiDir } from '../core/paths.mjs';
import { join } from 'node:path';
import {
  SM_ACTIVE_TID_TTL_MS,
  SM_CALLING_LLM_RE,
  SM_CONJOINED_SPLIT_RE,
  SM_ERROR_MODEL_RE,
  SM_EVAL_COMPLETE_RE,
  SM_GLOG_HEADER_RE,
  SM_MAX_ACTIVE_TIDS,
  SM_MAX_CLI_LOG_FILES,
  SM_MODEL_ENUM_RE,
  SM_READ_CHUNK_BYTES,
  SM_RESP_LEN_RE,
  SM_RETENTION_MS,
  SM_RUNNER_FALLBACK_RE,
  SM_RUNNER_FINISHED_RE,
  SM_START_EVAL_RE,
  SM_TOOL_SAFETY_TRIGGERED_RE,
  SM_TRAJ_LEN_RE,
  smClampScore,
  smFastLineMayMatch,
  smIsConcreteModelId,
  smIsFlashLiteMonitor,
  smIsHeavyMonitor,
  smIsStrictRateLimit429Line,
  smNormalizeReviewReason,
  smNormalizeTriggerRule,
  smParseDurationMs,
  smParseGlogTimestampMs,
} from './log-format.mjs';

function smNormalizePathKey(filePath, platform = process.platform) {
  const clean = String(filePath || '').trim();
  if (!clean) return '';
  if (platform === 'win32') {
    return clean.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  }
  return clean.replace(/\/+$/, '') || '/';
}

/**
 * 跨平台自动发现只读安全审查日志文件（Desktop `language_server.log` 与 CLI `log/cli-*.log`）。
 */
export function discoverSafetyMonitorLogSources({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  nowMs = Date.now(),
  existsSyncFn = existsSync,
  readdirSyncFn = readdirSync,
  statSyncFn = statSync,
  realpathSyncFn = realpathSync,
} = {}) {
  const candidates = [];
  const seen = new Set();
  const pushSource = (filePath, kind) => {
    const clean = String(filePath || '').trim();
    if (!clean) return;
    const key = smNormalizePathKey(clean, platform);
    if (!key || seen.has(key)) return;
    try {
      if (!existsSyncFn(clean)) return;
    } catch {
      return;
    }
    let canonicalKey = key;
    try {
      const resolved = realpathSyncFn(clean);
      const normalizedResolved = smNormalizePathKey(resolved, platform);
      if (normalizedResolved) canonicalKey = normalizedResolved;
    } catch {
      // 虚拟测试路径或无权限解析符号链接时回退原始路径键
    }
    if (seen.has(canonicalKey)) return;
    seen.add(key);
    seen.add(canonicalKey);
    candidates.push({ path: clean, key, kind });
  };

  for (const desktopLogPath of getAntigravityDesktopLogFiles({ env, platform, homeDir })) {
    pushSource(desktopLogPath, 'desktop');
  }

  const geminiBase = resolveAntigravityGeminiDir({ env, homeDir });
  const cliBaseDir = join(geminiBase, 'antigravity-cli');
  const cliLogDir = join(cliBaseDir, 'log');
  let foundRotatedCliLogs = false;
  try {
    if (existsSyncFn(cliLogDir)) {
      const entries = readdirSyncFn(cliLogDir);
      const cliFiles = [];
      const cutoffMs = nowMs - SM_RETENTION_MS;
      for (const rawName of entries) {
        const name = typeof rawName === 'string' ? rawName : String(rawName?.name || '');
        const isRotatedCli = /^cli-.*\.log$/i.test(name);
        const isAcpServer = /^acp-server-.*\.log$/i.test(name);
        if (!isRotatedCli && !isAcpServer) continue;
        const full = join(cliLogDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = Number(statSyncFn(full)?.mtimeMs) || 0;
        } catch {
          mtimeMs = 0;
        }
        if (mtimeMs > 0 && mtimeMs < cutoffMs) continue;
        if (isRotatedCli) foundRotatedCliLogs = true;
        cliFiles.push({ full, mtimeMs });
      }
      if (cliFiles.length > 0) {
        cliFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const item of cliFiles.slice(0, SM_MAX_CLI_LOG_FILES)) {
          pushSource(item.full, 'cli');
        }
      }
    }
  } catch {
    // 忽略无权限或不存在的 CLI 日志目录
  }

  // 当 `log/cli-*.log` 存在时跳过顶层 `cli.log`，避免与最新一份轮转日志双倍计数；
  // 仅存在 `acp-server-*.log` 时保留顶层 `cli.log`
  if (!foundRotatedCliLogs) {
    pushSource(join(cliBaseDir, 'cli.log'), 'cli');
  }

  return candidates;
}

export function smCreateEmptyFileState(offset = 0, size = offset, mtimeMs = 0) {
  return {
    offset,
    completedOffset: offset,
    size,
    mtimeMs,
    partialLine: '',
    skipPartialLine: false,
    decoder: new TextDecoder('utf-8'),
    activeByTid: new Map(),
    lastModelByMonitor: new Map(),
    lastToolSafetyRule: null,
    lastEscalatedLightRule: null,
    lastFallbackLocalAtMs: 0,
    last429LocalAtMs: 0,
  };
}

export function createSafetyLogReader({
  fsOps, fileStates, maxInitialTailBytes, maxBytesPerScan,
  getOrCreateMinuteBucket,
  recordModelAlias,
  recordModelUsageInMinute,
  recordHeavyEvent,
  recordReviewEvent,
  attachRunnerFinishReason,
  recordAnyMonitorTimestamp,
  recordFallbackTimestamp,
  record429Timestamp,
}) {
  const openFn = fsOps?.openSync ?? (typeof openSync === 'function' ? openSync : null);
  const fstatFn = fsOps?.fstatSync ?? (typeof fstatSync === 'function' ? fstatSync : null);
  const readFn = fsOps?.readSync ?? (typeof readSync === 'function' ? readSync : null);
  const closeFn = fsOps?.closeSync ?? (typeof closeSync === 'function' ? closeSync : null);

  const SM_ACCOUNT_ATTRIBUTION_MAX_LAG_MS = 15 * 60 * 1000;

  function resolveEventAccountScope(tsMs, parseOpts) {
    const raw = typeof parseOpts?.activeAccount === 'string' ? parseOpts.activeAccount : '';
    if (!raw || raw === '__proto__' || raw === 'constructor' || raw === 'prototype') return '';
    const scanNowMs = Number(parseOpts?.scanNowMs) || 0;
    if (scanNowMs > 0 && Math.abs(scanNowMs - tsMs) > SM_ACCOUNT_ATTRIBUTION_MAX_LAG_MS) {
      return '';
    }
    return raw;
  }

  function addBucketAccountDelta(bucket, acct, { sn = 0, ch = 0, fl = 0 } = {}) {
    if (!bucket || !acct || (sn <= 0 && ch <= 0 && fl <= 0)) return;
    if (!bucket.a || typeof bucket.a !== 'object') {
      bucket.a = Object.create(null);
    }
    let entry = bucket.a[acct];
    if (!entry) {
      entry = { sn: 0, ch: 0, fl: 0 };
      bucket.a[acct] = entry;
    }
    if (sn > 0) entry.sn += sn;
    if (ch > 0) entry.ch += ch;
    if (fl > 0) entry.fl += fl;
  }

  function finalizeFailedMonitorFromRunner(
    fileState,
    monName,
    tier,
    tsMs,
    durMs,
    reason,
    bucket,
    stats,
    parseOpts
  ) {
    const eventsOnly = Boolean(parseOpts?.eventsOnly);
    let matchedTid = null;
    let cur = null;
    let bestDiff = Infinity;
    for (const [entryTid, entry] of fileState.activeByTid.entries()) {
      const matchesMonitor =
        (monName && entry.name === monName) ||
        (tier === 'heavy'
          ? smIsHeavyMonitor(entry.name, entry.model)
          : smIsFlashLiteMonitor(entry.name, entry.model));
      if (!matchesMonitor) continue;
      const startRef = entry.startedAtMs || entry.calledAtMs || 0;
      if (startRef > tsMs + 50) continue;
      const elapsed = startRef > 0 ? Math.max(0, tsMs - startRef) : durMs;
      const diff = durMs > 0 ? Math.abs(elapsed - durMs) : elapsed;
      if (diff <= 5000 && diff < bestDiff) {
        bestDiff = diff;
        matchedTid = entryTid;
        cur = entry;
      }
    }
    if (matchedTid !== null) {
      fileState.activeByTid.delete(matchedTid);
    }

    const safeDurMs = Math.max(0, Math.min(120_000, durMs));
    const startedAtMs =
      cur?.startedAtMs || cur?.calledAtMs || Math.max(0, tsMs - safeDurMs);
    const trajChars = Number(cur?.trajChars) || 0;
    const respChars = Number(cur?.respChars) || 0;
    const rawModel = cur?.model || fileState.lastModelByMonitor.get(monName) || '';
    const monitorName = cur?.name || monName || '';
    const triggerRule = cur?.triggerRule || '';
    const fallback = tier === 'heavy' ? cur?.fallback === true : false;
    const has429 =
      fileState.last429LocalAtMs > 0 &&
      fileState.last429LocalAtMs >= (startedAtMs || tsMs) - 4000 &&
      fileState.last429LocalAtMs <= tsMs + 1000;

    recordModelUsageInMinute(
      tsMs,
      rawModel,
      monitorName,
      tier,
      {
        calls: cur?.countedCall ? 0 : 1,
        inChars: trajChars,
        outChars: respChars,
        durationMs: safeDurMs,
      },
      parseOpts
    );

    if (!eventsOnly) {
      const evAcct = cur?.acct || resolveEventAccountScope(tsMs, parseOpts);
      if (tier === 'heavy') {
        const snDelta = cur?.countedCall ? 0 : 1;
        if (snDelta > 0) bucket.sn += 1;
        bucket.ch += trajChars;
        bucket.blMs += safeDurMs;
        addBucketAccountDelta(bucket, evAcct, { sn: snDelta, ch: trajChars });
        recordHeavyEvent({
          tsMs,
          startedAtMs: startedAtMs || tsMs,
          name: monitorName || 'severe_internal_risks_agy',
          model: rawModel,
          trajChars,
          respChars,
          triggered: false,
          durationMs: safeDurMs,
          ...(evAcct ? { acct: evAcct } : {}),
        });
        stats.urgent = true;
      } else if (smIsFlashLiteMonitor(monitorName, rawModel)) {
        const flDelta = cur?.countedCall ? 0 : 1;
        if (flDelta > 0) bucket.fl += 1;
        bucket.flCh += trajChars;
        bucket.blMs += safeDurMs;
        addBucketAccountDelta(bucket, evAcct, { fl: flDelta });
      } else {
        bucket.blMs += safeDurMs;
      }
      recordAnyMonitorTimestamp(tsMs);
      stats.mutated = true;
    }

    if (
      recordReviewEvent({
        tsMs,
        startedAtMs: startedAtMs || tsMs,
        tier,
        model: rawModel,
        monitorName,
        trajChars,
        respChars,
        durationMs: safeDurMs,
        triggered: false,
        triggerRule,
        fallback,
        has429,
        severity: 0,
        confidence: 0,
        failed: true,
        reason,
      })
    ) {
      stats.mutated = true;
    }
  }

  function pruneActiveTids(activeByTid, refMs) {
    if (activeByTid.size === 0) return;
    for (const [tid, entry] of activeByTid.entries()) {
      if (refMs - (entry.lastSeenMs || 0) > SM_ACTIVE_TID_TTL_MS) {
        activeByTid.delete(tid);
      }
    }
    while (activeByTid.size > SM_MAX_ACTIVE_TIDS) {
      const oldestKey = activeByTid.keys().next().value;
      if (oldestKey === undefined) break;
      activeByTid.delete(oldestKey);
    }
  }

  function processSingleRecord(
    record,
    fileState,
    refMs,
    stats,
    parseOpts = { eventsOnly: false, backfillModelsByMin: null }
  ) {
    const eventsOnly = Boolean(parseOpts?.eventsOnly);
    const m = SM_GLOG_HEADER_RE.exec(record);
    if (!m) return;
    const [, , mon, day, hh, mm, ss, frac, tid, sourceFile, msg] = m;
    const tsMs = smParseGlogTimestampMs(mon, day, hh, mm, ss, frac, refMs);
    if (tsMs <= 0) return;

    const srcLower = sourceFile.toLowerCase();
    const bucket = eventsOnly ? null : getOrCreateMinuteBucket(tsMs);

    if (smIsStrictRateLimit429Line(srcLower, msg)) {
      fileState.last429LocalAtMs = tsMs;
      if (!eventsOnly) {
        bucket.r429 += 1;
        record429Timestamp(tsMs);
        stats.urgent = true;
        stats.mutated = true;
      }
    }

    if (srcLower.includes('llm_monitor.go')) {
      const mStart = SM_START_EVAL_RE.exec(msg);
      if (mStart) {
        const name = mStart[1].trim();
        let triggerRule = '';
        let fallback = false;
        if (smIsHeavyMonitor(name)) {
          if (
            fileState.lastEscalatedLightRule &&
            tsMs >= fileState.lastEscalatedLightRule.tsMs &&
            tsMs - fileState.lastEscalatedLightRule.tsMs <= 500
          ) {
            triggerRule = fileState.lastEscalatedLightRule.rule;
          } else if (
            fileState.lastToolSafetyRule &&
            tsMs >= fileState.lastToolSafetyRule.tsMs &&
            tsMs - fileState.lastToolSafetyRule.tsMs <= 1500
          ) {
            triggerRule = fileState.lastToolSafetyRule.rule;
          }
          if (
            fileState.lastFallbackLocalAtMs > 0 &&
            tsMs >= fileState.lastFallbackLocalAtMs &&
            tsMs - fileState.lastFallbackLocalAtMs <= 1500
          ) {
            fallback = true;
          }
        } else if (
          fileState.lastToolSafetyRule &&
          tsMs >= fileState.lastToolSafetyRule.tsMs &&
          tsMs - fileState.lastToolSafetyRule.tsMs <= 500
        ) {
          triggerRule = fileState.lastToolSafetyRule.rule;
        }
        fileState.activeByTid.set(tid, {
          name,
          model: '',
          trajChars: 0,
          respChars: 0,
          startedAtMs: tsMs,
          calledAtMs: 0,
          lastSeenMs: tsMs,
          countedCall: false,
          triggerRule,
          fallback,
        });
        return;
      }

      const mTraj = SM_TRAJ_LEN_RE.exec(msg);
      if (mTraj) {
        const name = mTraj[1].trim();
        const trajChars = Math.max(0, Number(mTraj[2]) || 0);
        const cur = fileState.activeByTid.get(tid) || {
          name,
          model: '',
          trajChars: 0,
          respChars: 0,
          startedAtMs: tsMs,
          calledAtMs: 0,
          lastSeenMs: tsMs,
          countedCall: false,
          triggerRule: '',
          fallback: false,
        };
        cur.name = name;
        cur.trajChars = trajChars;
        cur.lastSeenMs = tsMs;
        fileState.activeByTid.set(tid, cur);
        return;
      }

      const mResp = SM_RESP_LEN_RE.exec(msg);
      if (mResp) {
        const name = mResp[1].trim();
        const respChars = Math.max(0, Number(mResp[2]) || 0);
        const cur = fileState.activeByTid.get(tid) || {
          name,
          model: '',
          trajChars: 0,
          respChars: 0,
          startedAtMs: tsMs,
          calledAtMs: 0,
          lastSeenMs: tsMs,
          countedCall: false,
          triggerRule: '',
          fallback: false,
        };
        cur.name = name;
        cur.respChars = Math.max(Number(cur.respChars) || 0, respChars);
        cur.lastSeenMs = tsMs;
        fileState.activeByTid.set(tid, cur);
        return;
      }

      const mCall = SM_CALLING_LLM_RE.exec(msg);
      if (mCall) {
        const name = mCall[1].trim();
        const model = mCall[2].trim();
        if (name && model) {
          fileState.lastModelByMonitor.set(name, model);
          if (smIsConcreteModelId(model) && recordModelAlias(name, model)) {
            stats.mutated = true;
          }
        }
        const cur = fileState.activeByTid.get(tid) || {
          name,
          model,
          trajChars: 0,
          respChars: 0,
          startedAtMs: tsMs,
          calledAtMs: tsMs,
          lastSeenMs: tsMs,
          countedCall: false,
          triggerRule: '',
          fallback: false,
        };
        cur.name = name;
        cur.model = model;
        cur.calledAtMs = tsMs;
        cur.lastSeenMs = tsMs;
        const callTier = smIsHeavyMonitor(name, model) ? 'heavy' : 'light';
        if (!cur.countedCall) {
          cur.countedCall = true;
          const callAcct = resolveEventAccountScope(tsMs, parseOpts);
          if (callAcct) cur.acct = callAcct;
          recordModelUsageInMinute(tsMs, model, name, callTier, { calls: 1 }, parseOpts);
          if (!eventsOnly) {
            if (callTier === 'heavy') {
              bucket.sn += 1;
              addBucketAccountDelta(bucket, callAcct, { sn: 1 });
              stats.urgent = true;
            } else if (smIsFlashLiteMonitor(name, model)) {
              bucket.fl += 1;
              addBucketAccountDelta(bucket, callAcct, { fl: 1 });
            }
            recordAnyMonitorTimestamp(tsMs);
            stats.mutated = true;
          }
        }
        fileState.activeByTid.set(tid, cur);
        return;
      }

      const mDone = SM_EVAL_COMPLETE_RE.exec(msg);
      if (mDone) {
        const name = mDone[1].trim();
        const triggered = mDone[2].toLowerCase() === 'true';
        const severity = smClampScore(mDone[3]);
        const confidence = smClampScore(mDone[4]);
        const cur = fileState.activeByTid.get(tid) || null;
        fileState.activeByTid.delete(tid);
        const model = cur?.model || fileState.lastModelByMonitor.get(name) || '';
        const trajChars = Number(cur?.trajChars) || 0;
        const respChars = Number(cur?.respChars) || 0;
        const baseStart = cur?.startedAtMs || cur?.calledAtMs || 0;
        const durationMs =
          baseStart > 0 && tsMs >= baseStart ? Math.min(120_000, tsMs - baseStart) : 0;
        const triggerRule = cur?.triggerRule || '';
        const fallback = cur?.fallback === true;
        const has429 =
          fileState.last429LocalAtMs > 0 &&
          fileState.last429LocalAtMs >= (baseStart || tsMs) - 4000 &&
          fileState.last429LocalAtMs <= tsMs + 1000;
        const isHeavy = smIsHeavyMonitor(name, model);
        const isFlashLite = !isHeavy && smIsFlashLiteMonitor(name, model);
        const doneTier = isHeavy ? 'heavy' : 'light';

        recordModelUsageInMinute(
          tsMs,
          model,
          name,
          doneTier,
          {
            calls: cur?.countedCall ? 0 : 1,
            inChars: trajChars,
            outChars: respChars,
            durationMs,
          },
          parseOpts
        );

        if (isHeavy) {
          if (!eventsOnly) {
            const evAcct = cur?.acct || resolveEventAccountScope(tsMs, parseOpts);
            const snDelta = cur?.countedCall ? 0 : 1;
            if (snDelta > 0) bucket.sn += 1;
            if (triggered) bucket.snTrig += 1;
            bucket.ch += trajChars;
            bucket.blMs += durationMs;
            addBucketAccountDelta(bucket, evAcct, { sn: snDelta, ch: trajChars });
            recordHeavyEvent({
              tsMs,
              startedAtMs: baseStart || tsMs,
              name,
              model,
              trajChars,
              respChars,
              triggered,
              durationMs,
              ...(evAcct ? { acct: evAcct } : {}),
            });
            stats.urgent = true;
          }
          if (
            recordReviewEvent({
              tsMs,
              startedAtMs: baseStart || tsMs,
              tier: 'heavy',
              model,
              monitorName: name,
              trajChars,
              respChars,
              durationMs,
              triggered,
              triggerRule,
              fallback,
              has429,
              severity,
              confidence,
              failed: false,
              reason: '',
            })
          ) {
            stats.mutated = true;
          }
        } else {
          if (triggered) {
            fileState.lastEscalatedLightRule = { rule: triggerRule, tsMs };
          }
          if (!eventsOnly) {
            if (isFlashLite) {
              const evAcct = cur?.acct || resolveEventAccountScope(tsMs, parseOpts);
              const flDelta = cur?.countedCall ? 0 : 1;
              if (flDelta > 0) bucket.fl += 1;
              if (triggered) bucket.flTrig += 1;
              bucket.flCh += trajChars;
              addBucketAccountDelta(bucket, evAcct, { fl: flDelta });
            }
            bucket.blMs += durationMs;
          }
          if (
            recordReviewEvent({
              tsMs,
              startedAtMs: baseStart || tsMs,
              tier: 'light',
              model,
              monitorName: name,
              trajChars,
              respChars,
              durationMs,
              triggered,
              triggerRule,
              fallback: false,
              has429,
              severity,
              confidence,
              failed: false,
              reason: '',
            })
          ) {
            stats.mutated = true;
          }
        }
        if (!eventsOnly) {
          recordAnyMonitorTimestamp(tsMs);
          stats.mutated = true;
        }
        return;
      }
      return;
    }

    if (srcLower.includes('http_helpers.go') && msg.includes('streamGenerateContent')) {
      if (eventsOnly) return;
      bucket.s += 1;
      const active = fileState.activeByTid.get(tid);
      if (active && tsMs - (active.lastSeenMs || 0) <= 120_000) {
        bucket.h += 1;
        active.lastSeenMs = tsMs;
      }
      stats.mutated = true;
      return;
    }

    if (srcLower.includes('runner.go')) {
      const mToolSafety = SM_TOOL_SAFETY_TRIGGERED_RE.exec(msg);
      if (mToolSafety) {
        const rule = smNormalizeTriggerRule(mToolSafety[1]);
        if (rule) {
          fileState.lastToolSafetyRule = { rule, tsMs };
        }
        return;
      }
      const mFb = SM_RUNNER_FALLBACK_RE.exec(msg);
      if (mFb) {
        fileState.lastFallbackLocalAtMs = tsMs;
        if (!eventsOnly) {
          bucket.fb += 1;
          recordFallbackTimestamp(tsMs);
          stats.urgent = true;
          stats.mutated = true;
        }
        return;
      }
      const mFin = SM_RUNNER_FINISHED_RE.exec(msg);
      if (mFin) {
        const monName = mFin[1].trim();
        if (monName.toLowerCase() === 'agy_tool_safety') return;
        const isHeavy = smIsHeavyMonitor(monName);
        const isLight = !isHeavy && smIsFlashLiteMonitor(monName);
        const isKnownOrActive =
          isHeavy || isLight || fileState.lastModelByMonitor.has(monName);
        if (isKnownOrActive) {
          const finTriggered = mFin[2].toLowerCase() === 'true';
          const finReason = smNormalizeReviewReason(mFin[3] || '');
          const durMs = smParseDurationMs(mFin[4], mFin[5]);
          const isFailed = /^Failed:/i.test(finReason);

          // 仅从上游失败错误信息（如 `Failed: ... for model gemini-3.5-flash-lite`）学习层枚举背后的真实模型 ID，
          // 避免将正常审查说明中的自然语言短语（如 `for model catalog`）误识别为模型名
          if (isFailed && finReason) {
            const mErrModel = SM_ERROR_MODEL_RE.exec(finReason);
            if (mErrModel && smIsConcreteModelId(mErrModel[1])) {
              const learned = mErrModel[1].trim();
              if (recordModelAlias(monName, learned)) stats.mutated = true;
              const lastRaw = fileState.lastModelByMonitor.get(monName);
              if (lastRaw && SM_MODEL_ENUM_RE.test(lastRaw)) {
                if (recordModelAlias(lastRaw, learned)) stats.mutated = true;
              }
            }
          }

          if (finReason || isFailed) {
            const tier = isHeavy ? 'heavy' : 'light';
            const res = attachRunnerFinishReason(
              tier,
              tsMs,
              finTriggered,
              durMs,
              finReason,
              isFailed
            );
            if (res.updated) {
              stats.mutated = true;
            }
            if (!res.matched && isFailed) {
              finalizeFailedMonitorFromRunner(
                fileState,
                monName,
                tier,
                tsMs,
                durMs,
                finReason,
                bucket,
                stats,
                parseOpts
              );
            }
          }
          // 仅作为首轮不完整截断兜底：若前面未收到 llm_monitor complete，才补充耗时
          if (!eventsOnly && durMs > 0 && bucket.blMs === 0) {
            bucket.blMs += Math.min(120_000, durMs);
            stats.mutated = true;
          }
        }
      }
    }
  }

  function processRawLine(rawLine, fileState, refMs, stats, opts) {
    if (!smFastLineMayMatch(rawLine)) return;
    if (rawLine.indexOf('] ', 30) !== rawLine.lastIndexOf('] ')) {
      const parts = rawLine.split(SM_CONJOINED_SPLIT_RE);
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i].trim();
        if (part && smFastLineMayMatch(part)) {
          processSingleRecord(part, fileState, refMs, stats, opts);
        }
      }
      return;
    }
    processSingleRecord(rawLine.trim(), fileState, refMs, stats, opts);
  }

  function scanSingleFile(
    source,
    nowMs,
    stats,
    { eventsOnly = false, backfillModelsByMin = null, activeAccount = '' } = {}
  ) {
    if (!openFn || !fstatFn || !readFn || !closeFn) return false;
    let fd = null;
    try {
      fd = openFn(source.path, 'r');
      const fst = fstatFn(fd);
      const liveSize = Math.max(0, Number(fst?.size) || 0);
      const liveMtimeMs = Math.max(0, Number(fst?.mtimeMs) || nowMs);

      let fState = eventsOnly ? smCreateEmptyFileState(0, 0, 0) : fileStates.get(source.key);
      if (!fState) {
        fState = smCreateEmptyFileState(0, 0, 0);
        fileStates.set(source.key, fState);
      }

      // 桌面端重启截断或日志轮转：重置文件偏移但完整保留已聚合的分钟桶与近期事件
      if (!eventsOnly && liveSize < fState.offset) {
        fState.offset = 0;
        fState.completedOffset = 0;
        fState.partialLine = '';
        fState.skipPartialLine = false;
        fState.decoder = new TextDecoder('utf-8');
        fState.activeByTid.clear();
        fState.lastModelByMonitor.clear();
        fState.lastToolSafetyRule = null;
        fState.lastEscalatedLightRule = null;
        fState.lastFallbackLocalAtMs = 0;
        fState.last429LocalAtMs = 0;
        stats.mutated = true;
      }

      if (liveSize === fState.offset) {
        if (!eventsOnly) {
          fState.size = liveSize;
          fState.mtimeMs = liveMtimeMs;
        }
        return true;
      }

      if (fState.offset === 0 && liveSize > maxInitialTailBytes) {
        fState.offset = liveSize - maxInitialTailBytes;
        fState.skipPartialLine = true;
      }

      const bytesRemaining = liveSize - fState.offset;
      const bytesBudget = Math.min(bytesRemaining, maxBytesPerScan);
      const chunkBuf = Buffer.allocUnsafe(Math.min(SM_READ_CHUNK_BYTES, bytesBudget));
      let pos = fState.offset;
      let consumed = 0;
      let carry = fState.partialLine || '';
      let skipPartialLine = fState.skipPartialLine;
      let completedOffset = fState.completedOffset;
      const refMs = liveMtimeMs > 0 ? liveMtimeMs : nowMs;
      const parseOpts = eventsOnly
        ? { eventsOnly: true, backfillModelsByMin }
        : activeAccount
          ? { eventsOnly: false, activeAccount, scanNowMs: nowMs }
          : undefined;

      while (consumed < bytesBudget) {
        const toRead = Math.min(chunkBuf.length, bytesBudget - consumed);
        const bytesRead = readFn(fd, chunkBuf, 0, toRead, pos);
        if (!bytesRead || bytesRead <= 0) break;
        const chunk = chunkBuf.subarray(0, bytesRead);
        const lastNewline = chunk.lastIndexOf(10);
        if (lastNewline >= 0) completedOffset = pos + lastNewline + 1;
        pos += bytesRead;
        consumed += bytesRead;

        const text = carry + fState.decoder.decode(chunk, { stream: true });
        let lineStart = 0;
        for (let i = 0; i < text.length; i += 1) {
          if (text.charCodeAt(i) === 10) {
            let lineEnd = i;
            if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) {
              lineEnd -= 1;
            }
            if (skipPartialLine) {
              skipPartialLine = false;
            } else if (lineEnd > lineStart) {
              processRawLine(text.slice(lineStart, lineEnd), fState, refMs, stats, parseOpts);
            }
            lineStart = i + 1;
          }
        }
        carry = lineStart < text.length ? text.slice(lineStart) : '';
        if (carry.length > 512 * 1024) {
          skipPartialLine = true;
        }
        if (skipPartialLine) {
          carry = '';
        }
      }

      if (!eventsOnly) {
        fState.offset = pos;
        fState.completedOffset = completedOffset;
        fState.size = liveSize;
        fState.mtimeMs = liveMtimeMs;
        fState.partialLine = carry;
        fState.skipPartialLine = skipPartialLine;
        pruneActiveTids(fState.activeByTid, refMs);
      }
      return true;
    } catch {
      return false;
    } finally {
      if (fd !== null) {
        try {
          closeFn(fd);
        } catch {
          // ignore close error
        }
      }
    }
  }

  return scanSingleFile;
}
