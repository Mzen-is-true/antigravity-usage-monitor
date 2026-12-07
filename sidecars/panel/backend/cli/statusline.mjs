/** @fileoverview CLI stdin、参数、快照与配额/上下文合并和执行入口。 */

import { loadJson } from '../storage/cache/json-files.mjs';
import { CLI_STATUS_SNAPSHOT_FILE } from '../core/environment.mjs';
import { join } from 'node:path';
import { isThirdPartyPoolText } from '../../shared/telemetry-display-rules.mjs';
import { buildCliJsonStatusOutput, formatCliStatusLineCapsule, normalizeCliStatusLineGaugeStyle } from './render.mjs';
import {
  CLI_STATUSLINE_PRESETS,
  TOPBAR_SLOT_KEYS,
  normalizeCliStatusLineSlots,
  normalizeTopbarMultiSessionMode,
  resolveEffectiveCliStatusLineSlots,
} from '../settings/schema.mjs';
import { ensureCliStatusLineConfigured } from './install.mjs';
import { loadSettings } from '../settings/store.mjs';
import { homedir } from 'node:os';
import { isArgonModelIdentifier, isCarbonModelIdentifier } from '../pricing/model-pricing.mjs';
import { resolveCliLocalSessionMetrics } from './local-session.mjs';

const SNAPSHOT_LIVE_RUNNING_TTL_MS = 20 * 1000;

const SNAPSHOT_QUOTA_TTL_MS = 6 * 3600 * 1000;

function loadFreshestCliStatusSnapshot(geminiBase) {
  if (String(process.env.USAGE_MONITOR_DATA_DIR || '').trim()) {
    return loadJson(CLI_STATUS_SNAPSHOT_FILE, null);
  }
  const candidates = [
    CLI_STATUS_SNAPSHOT_FILE,
    join(geminiBase, 'antigravity', 'sidecar_data', 'usage-monitor', 'panel', 'data', 'cli-status-snapshot.json'),
    join(geminiBase, 'antigravity-cli', 'sidecar_data', 'usage-monitor', 'panel', 'data', 'cli-status-snapshot.json'),
  ];
  let best = null;
  let bestTs = -1;
  const seen = new Set();
  for (const file of candidates) {
    const key = process.platform === 'win32' ? file.toLowerCase() : file;
    if (seen.has(key)) continue;
    seen.add(key);
    const snap = loadJson(file, null);
    if (!snap || typeof snap !== 'object') continue;
    const ts = Number.isFinite(Number(snap.updatedAtMs)) ? Number(snap.updatedAtMs) : 0;
    if (!best || ts > bestTs) {
      best = snap;
      bestTs = ts;
    }
  }
  return best;
}

function readStdinJsonWithTimeout(timeoutMs = 220) {
  if (process.stdin.isTTY) {
    return Promise.resolve(null);
  }
  return new Promise((resolveDone) => {
    const chunks = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        process.stdin.pause();
      } catch {
        // 忽略关闭异常
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolveDone(null);
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        resolveDone(parsed && typeof parsed === 'object' ? parsed : null);
      } catch {
        resolveDone(null);
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.resume();
  });
}

function hasUsableCliQuotaData(quotas) {
  if (!quotas || typeof quotas !== 'object') return false;
  const hasPoolPct = (pool) => {
    if (!pool || typeof pool !== 'object') return false;
    const p5h = pool.remainingPct;
    if (p5h != null && Number.isFinite(Number(p5h))) return true;
    const pWk = pool.weeklyRemainingPct ?? pool.remainingWeeklyPct;
    if (pWk != null && Number.isFinite(Number(pWk))) return true;
    return false;
  };
  if (hasPoolPct(quotas.activePool)) return true;
  if (quotas.weekly?.remainingPct != null && Number.isFinite(Number(quotas.weekly.remainingPct))) {
    return true;
  }
  return Array.isArray(quotas.pools) && quotas.pools.some(hasPoolPct);
}

function readPoolTightestRemainingPct(pool) {
  if (!pool || typeof pool !== 'object') return 100;
  const vals = [];
  if (pool.remainingPct != null && Number.isFinite(Number(pool.remainingPct))) {
    vals.push(Number(pool.remainingPct));
  }
  const wk = pool.weeklyRemainingPct ?? pool.remainingWeeklyPct;
  if (wk != null && Number.isFinite(Number(wk))) {
    vals.push(Number(wk));
  }
  return vals.length > 0 ? Math.min(...vals) : 100;
}

function normalizeStdinQuotaResetTime(bucket) {
  const raw = String(bucket?.reset_time ?? bucket?.resetTime ?? '').trim();
  if (!raw) return null;
  const ms = Date.parse(raw);
  // 过滤无效时间及未激活配额桶常见的 1970-01-01T00:00:00Z 零值占位
  if (!Number.isFinite(ms) || ms <= 86400 * 1000) return null;
  return raw;
}

function classifyStdinQuotaBucketWindow(key, bucket, nowMs = Date.now()) {
  const winField = String(bucket?.window || '')
    .trim()
    .toLowerCase();
  const keyLower = String(key || '')
    .trim()
    .toLowerCase();
  if (
    winField === '5h' ||
    /(?:^|[-_\s])5h(?:$|[-_\s])|five[-_\s]?hour/.test(winField) ||
    /(?:^|[-_\s])5h(?:$|[-_\s])|five[-_\s]?hour/.test(keyLower)
  ) {
    return '5h';
  }
  if (
    winField === 'weekly' ||
    winField === '7d' ||
    /week/.test(winField) ||
    /week|(?:^|[-_\s])7d(?:$|[-_\s])/.test(keyLower)
  ) {
    return 'weekly';
  }
  const resetInSec = Number(bucket?.reset_in_seconds ?? bucket?.resetInSeconds);
  if (Number.isFinite(resetInSec) && resetInSec > 0) {
    return resetInSec <= 6 * 3600 ? '5h' : 'weekly';
  }
  const resetTime = normalizeStdinQuotaResetTime(bucket);
  if (resetTime) {
    const resetMs = Date.parse(resetTime);
    if (resetMs > nowMs) {
      return resetMs - nowMs <= 6 * 3600 * 1000 ? '5h' : 'weekly';
    }
  }
  return 'unknown';
}

function classifyStdinQuotaPoolIdentity(key) {
  const rawKey = String(key || '').trim();
  if (/carbon/i.test(rawKey)) {
    return { poolKey: 'Carbon', poolLabel: 'Gemini 4 Carbon', family: 'Carbon' };
  }
  if (/argon/i.test(rawKey)) {
    return { poolKey: 'Argon', poolLabel: 'Gemini 4 Argon', family: 'Argon' };
  }
  if (isThirdPartyPoolText(rawKey)) {
    return { poolKey: 'Claude & GPT', poolLabel: 'Claude & GPT', family: 'Claude & GPT' };
  }
  return { poolKey: 'Gemini', poolLabel: 'Gemini', family: 'Gemini' };
}

function matchesCarbonModelHint(text) {
  const raw = String(text || '').trim();
  if (!raw || isThirdPartyPoolText(raw)) return false;
  return isCarbonModelIdentifier(raw) || /(?:^|[^a-z])carbon(?:$|[^a-z])/i.test(raw);
}

function matchesArgonModelHint(text) {
  const raw = String(text || '').trim();
  if (!raw || isThirdPartyPoolText(raw)) return false;
  return isArgonModelIdentifier(raw);
}

export function buildStdinFallbackQuotas(stdinData, nowMs = Date.now()) {
  const rawQuota = stdinData?.quota;
  if (!rawQuota || typeof rawQuota !== 'object' || Array.isArray(rawQuota)) {
    return null;
  }
  const poolMap = new Map();
  for (const [key, bucket] of Object.entries(rawQuota)) {
    if (!bucket || typeof bucket !== 'object' || bucket.disabled) continue;
    const rawFrac = bucket.remaining_fraction;
    if (rawFrac == null || rawFrac === '') continue;
    const frac = Number(rawFrac);
    if (!Number.isFinite(frac)) continue;
    const pct = Math.max(0, Math.min(100, Math.round(frac * 100)));
    const identity = classifyStdinQuotaPoolIdentity(key);
    const win = classifyStdinQuotaBucketWindow(key, bucket, nowMs);
    const resetTime = normalizeStdinQuotaResetTime(bucket);

    let pool = poolMap.get(identity.poolKey);
    if (!pool) {
      pool = {
        poolKey: identity.poolKey,
        poolLabel: identity.poolLabel,
        family: identity.family,
        remainingPct: null,
        weeklyRemainingPct: null,
        resetTime: null,
        weeklyResetTime: null,
        windowUnknown: false,
      };
      poolMap.set(identity.poolKey, pool);
    }

    if (win === '5h') {
      if (pool.remainingPct == null || pool.windowUnknown || pct < pool.remainingPct) {
        pool.remainingPct = pct;
        pool.resetTime = resetTime || (pool.windowUnknown ? null : pool.resetTime);
      } else if (!pool.resetTime && resetTime) {
        pool.resetTime = resetTime;
      }
      pool.windowUnknown = false;
    } else if (win === 'weekly') {
      if (pool.weeklyRemainingPct == null || pct < pool.weeklyRemainingPct) {
        pool.weeklyRemainingPct = pct;
        pool.weeklyResetTime = resetTime || pool.weeklyResetTime;
      } else if (!pool.weeklyResetTime && resetTime) {
        pool.weeklyResetTime = resetTime;
      }
      if (pool.windowUnknown) {
        pool.remainingPct = null;
        pool.resetTime = null;
        pool.windowUnknown = false;
      }
    } else if (pool.weeklyRemainingPct == null && (pool.remainingPct == null || pool.windowUnknown)) {
      pool.remainingPct = pool.remainingPct == null ? pct : Math.min(pool.remainingPct, pct);
      if (!pool.resetTime && resetTime) pool.resetTime = resetTime;
      pool.windowUnknown = true;
    }
  }
  const pools = [...poolMap.values()];
  if (pools.length === 0) return null;

  const modelStr = String(stdinData?.model?.id || stdinData?.model?.display_name || '');
  const activeIsThirdParty = isThirdPartyPoolText(modelStr);
  const wantCarbon = matchesCarbonModelHint(modelStr);
  const wantArgon = !wantCarbon && matchesArgonModelHint(modelStr);
  const specificPool = wantCarbon
    ? poolMap.get('Carbon')
    : wantArgon
      ? poolMap.get('Argon')
      : null;
  const matchingPools = specificPool
    ? [specificPool]
    : pools.filter((p) =>
        activeIsThirdParty ? p.poolKey === 'Claude & GPT' : p.poolKey === 'Gemini'
      );
  const candidates = matchingPools.length > 0 ? matchingPools : pools;
  const activePool = candidates.reduce((minP, cur) =>
    readPoolTightestRemainingPct(cur) < readPoolTightestRemainingPct(minP) ? cur : minP
  );
  return {
    activePool,
    pools,
  };
}

function selectCliActiveQuotaPool(quotas, modelHint = '') {
  if (!quotas || typeof quotas !== 'object') return quotas || null;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  const hint = String(modelHint || '').trim();
  if (!hint || pools.length <= 1) return quotas;

  const hintLower = hint.toLowerCase();
  const baseHint = hintLower.replace(/\s*\([^)]*\)\s*$/, '').trim();

  // 1. 优先按配额池内置模型清单精确/前缀匹配
  const exactPool = pools.find((p) => {
    const models = Array.isArray(p?.models) ? p.models : [];
    return models.some((m) => {
      const ml = String(m || '').trim().toLowerCase();
      return ml === hintLower || (baseHint && ml.startsWith(baseHint));
    });
  });
  if (exactPool) {
    return { ...quotas, activePool: exactPool };
  }

  // 2. 按模型家族匹配（Claude & GPT / Carbon / Argon / Gemini）
  const wantThirdParty = isThirdPartyPoolText(hint);
  const wantCarbon = !wantThirdParty && matchesCarbonModelHint(hint);
  const wantArgon = !wantThirdParty && !wantCarbon && matchesArgonModelHint(hint);
  const specificMatched = wantCarbon
    ? pools.filter((p) =>
        String(p?.poolKey || p?.poolLabel || p?.family || '')
          .toLowerCase()
          .includes('carbon')
      )
    : wantArgon
      ? pools.filter((p) =>
          String(p?.poolKey || p?.poolLabel || p?.family || '')
            .toLowerCase()
            .includes('argon')
        )
      : [];
  const familyMatched =
    specificMatched.length > 0
      ? specificMatched
      : pools.filter((p) => {
          const pk = String(p?.poolKey || p?.poolLabel || p?.family || '').toLowerCase();
          if (wantThirdParty) return isThirdPartyPoolText(pk);
          return !isThirdPartyPoolText(pk) && (pk.includes('gemini') || pk === 'default');
        });
  if (familyMatched.length > 0) {
    const activePool = familyMatched.reduce((minP, cur) =>
      readPoolTightestRemainingPct(cur) < readPoolTightestRemainingPct(minP) ? cur : minP
    );
    return { ...quotas, activePool };
  }
  return quotas;
}

/**
 * 解析通过 `/statusline` 传入 `cli-statusline.mjs` 的命令行参数。
 *
 * @param {string[]} [argv]
 */
export function parseCliStatusLineArgs(argv = []) {
  const out = {
    install: false,
    uninstall: false,
    help: false,
    resetFlags: false,
    slotsRaw: null,
    preset: '',
    showMultiSession: null,
    showAnomaly: null,
    language: '',
    noColor: false,
    style: '',
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i] || '').trim();
    if (!raw || raw === '--') continue;
    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const readVal = () => {
      if (eqIdx > 0) return raw.slice(eqIdx + 1).trim();
      if (i + 1 < argv.length && !String(argv[i + 1]).startsWith('-')) {
        i += 1;
        return String(argv[i] || '').trim();
      }
      return '';
    };
    if (flag === '--install') out.install = true;
    else if (flag === '--uninstall') out.uninstall = true;
    else if (flag === '--help' || flag === '-h') out.help = true;
    else if (flag === '--reset-flags') out.resetFlags = true;
    else if (flag === '--slots') out.slotsRaw = readVal();
    else if (flag === '--preset') out.preset = readVal().toLowerCase();
    else if (flag === '--style') out.style = normalizeCliStatusLineGaugeStyle(readVal());
    else if (flag === '--json') out.json = true;
    else if (flag === '--multi' || flag === '--show-multi') out.showMultiSession = true;
    else if (flag === '--no-multi' || flag === '--hide-multi') out.showMultiSession = false;
    else if (flag === '--anomaly' || flag === '--show-anomaly') out.showAnomaly = true;
    else if (flag === '--no-anomaly' || flag === '--hide-anomaly') out.showAnomaly = false;
    else if (flag === '--lang') out.language = readVal();
    else if (flag === '--no-color') out.noColor = true;
  }
  return out;
}

export function buildPersistableStatusLineFlags(parsed) {
  const parts = [];
  if (parsed.slotsRaw && parsed.slotsRaw.toLowerCase() !== 'auto') {
    const norm = normalizeCliStatusLineSlots(parsed.slotsRaw);
    if (norm && norm.length > 0) parts.push(`--slots ${norm.join(',')}`);
  } else if (
    parsed.preset &&
    Object.prototype.hasOwnProperty.call(CLI_STATUSLINE_PRESETS, parsed.preset)
  ) {
    parts.push(`--preset ${parsed.preset}`);
  }
  if (parsed.style) parts.push(`--style ${normalizeCliStatusLineGaugeStyle(parsed.style)}`);
  if (parsed.showMultiSession === false) parts.push('--no-multi');
  else if (parsed.showMultiSession === true) parts.push('--multi');
  if (parsed.showAnomaly === false) parts.push('--no-anomaly');
  else if (parsed.showAnomaly === true) parts.push('--anomaly');
  if (parsed.language) parts.push(`--lang ${parsed.language}`);
  if (parsed.noColor) parts.push('--no-color');
  return parts.join(' ');
}

function formatCliStatusLineHelp() {
  return [
    'Antigravity Usage Monitor - CLI statusLine options:',
    '  --slots <list|auto>         Custom 1-6 slots (e.g. tps,ttft,session_cost,quota_auto,context)',
    '  --preset compact|balanced|full',
    '                              Built-in slot presets (3 / 5 / 6 slots)',
    '  --style pill|bar|compact    Gauge style (24-bit pill / transparent bar / plain text)',
    '  --json                      Output single-line structured JSON snapshot for scripts/prompts',
    '  --multi / --no-multi        Show or hide running sessions indicator',
    '  --anomaly / --no-anomaly    Show or hide latest-step anomaly badge (! 503 / ! 429)',
    '  --lang zh-CN|en-US|auto     Override display language',
    '  --no-color                  Disable ANSI colors',
    '  --install [flags...]        Install into ~/.gemini/antigravity-cli/settings.json',
    '  --uninstall                 Remove managed statusLine from CLI settings',
    `Available slot keys: ${TOPBAR_SLOT_KEYS.join(', ')}`,
  ].join('\n');
}

/**
 * 融合 `stdin` (`StatusLineData`)、本地 CLI SQLite 步骤指标及后台守护配额快照，生成胶囊上下文。
 */
export function buildMergedCliCapsuleContext({
  stdinData = null,
  localMetrics = null,
  snapshot = null,
  nowMs = Date.now(),
} = {}) {
  const agentState = String(stdinData?.agent_state || '').trim().toLowerCase();
  const stdinIsWaiting =
    agentState.includes('wait') ||
    agentState.includes('approv') ||
    agentState.includes('confirm') ||
    agentState.includes('permission') ||
    agentState.includes('consent') ||
    agentState.includes('review') ||
    agentState === 'ask' ||
    agentState === 'pending_user' ||
    Boolean(
      stdinData?.waiting_for_approval ||
        stdinData?.awaiting_approval ||
        stdinData?.has_pending_approval
    );
  const stdinIsRunning =
    !stdinIsWaiting &&
    (agentState === 'running' ||
      agentState === 'streaming' ||
      agentState === 'executing' ||
      agentState === 'thinking' ||
      agentState === 'working' ||
      agentState === 'tool_use' ||
      agentState === 'tool_executing' ||
      agentState === 'generating');

  const stdinSubagents = Array.isArray(stdinData?.subagents)
    ? stdinData.subagents.filter((s) => {
        const st = String(s?.state || s?.status || '').toUpperCase();
        return !st.includes('KILLED') && !st.includes('DONE') && !st.includes('COMPLETED');
      }).length
    : 0;

  const snapAgeMs =
    snapshot && Number.isFinite(Number(snapshot.updatedAtMs))
      ? Math.max(0, nowMs - Number(snapshot.updatedAtMs))
      : Infinity;
  const snapLiveFresh = snapAgeMs <= SNAPSHOT_LIVE_RUNNING_TTL_MS;
  const snapQuotaFresh = snapAgeMs <= SNAPSHOT_QUOTA_TTL_MS;

  const baseRunning = snapLiveFresh
    ? Math.max(0, Number(snapshot?.runningCount || 0))
    : Math.max(0, Number(localMetrics?.runningRootCount || 0));
  const localActiveRunning =
    stdinIsRunning ||
    stdinIsWaiting ||
    Boolean(localMetrics?.targetIsRunning) ||
    Boolean(localMetrics?.targetWaitingApprovalFresh);
  const runningCount = localActiveRunning ? Math.max(1, baseRunning) : baseRunning;

  const baseSubRunning = snapLiveFresh
    ? Math.max(0, Number(snapshot?.runningSubCount || 0))
    : Math.max(0, Number(localMetrics?.runningSubCount || 0));
  const runningSubCount = Math.max(stdinSubagents, baseSubRunning);

  const localTargetWaiting = Boolean(
    localMetrics?.targetWaitingApprovalFresh ||
      (localMetrics?.targetIsWaiting && localActiveRunning)
  );
  const localOtherWaiting = Boolean(localMetrics?.otherLocalWaiting);
  const localCidLower = String(localMetrics?.cascadeId || '').toLowerCase();
  const localDbNewerThanSnap =
    Number(localMetrics?.dbMtimeMs || 0) > Number(snapshot?.updatedAtMs || 0);
  let snapHasWaiting = false;
  if (snapLiveFresh) {
    if (
      Array.isArray(snapshot?.waitingCascadeIds) &&
      localCidLower &&
      localMetrics?.found &&
      localDbNewerThanSnap
    ) {
      // 本地 SQLite WAL 更新晚于桌面端快照时，当前 CLI 会话以本地 WAL 为准（恢复运行秒变绿），同时保留桌面端其他会话的等待态
      snapHasWaiting = snapshot.waitingCascadeIds.some(
        (id) => String(id || '').toLowerCase() && String(id || '').toLowerCase() !== localCidLower
      );
    } else {
      snapHasWaiting = Boolean(snapshot?.hasWaiting);
    }
  }
  const hasWaiting = stdinIsWaiting || localTargetWaiting || localOtherWaiting || snapHasWaiting;

  const isFreshEmptySession = Boolean(localMetrics?.isFreshEmptySession);
  const stdinUsedPct = stdinData?.context_window?.used_percentage;
  // 优先采用本地轨迹里语言服务器官方上报的有效压缩上限（如 512k 压缩线），
  // 避免 agy stdin 按模型物理上限（如 1M）算出的占比和桌面端监控面板脱节
  const usedPct = isFreshEmptySession
    ? 0
    : localMetrics?.hasReportedLimit && localMetrics?.usedPct != null
      ? localMetrics.usedPct
      : stdinUsedPct != null && Number.isFinite(Number(stdinUsedPct))
        ? Math.max(0, Math.min(100, Number(stdinUsedPct)))
        : localMetrics?.usedPct ?? (snapLiveFresh ? snapshot?.activeConversation?.usedPct ?? null : null);

  const stdinTotalUsd = stdinData?.cost?.total_usd;
  const sessionCost = isFreshEmptySession
    ? null
    : localMetrics?.sessionCost != null
      ? localMetrics.sessionCost
      : stdinTotalUsd != null && Number.isFinite(Number(stdinTotalUsd))
        ? Number(stdinTotalUsd)
        : null;

  const stdinInTok = Number(stdinData?.context_window?.total_input_tokens);
  const stdinOutTok = Number(stdinData?.context_window?.total_output_tokens);
  const stdinSessionTokens =
    Number.isFinite(stdinInTok) || Number.isFinite(stdinOutTok)
      ? Math.max(0, (Number.isFinite(stdinInTok) ? stdinInTok : 0) + (Number.isFinite(stdinOutTok) ? stdinOutTok : 0))
      : null;

  const snapActive =
    !isFreshEmptySession &&
    snapLiveFresh &&
    snapshot?.activeConversation &&
    (!localMetrics?.cascadeId || snapshot.activeConversation.cascadeId === localMetrics.cascadeId)
      ? snapshot.activeConversation
      : null;

  const activeModelHint = String(
    stdinData?.model?.display_name || stdinData?.model?.id || localMetrics?.latestModelHint || ''
  ).trim();
  const snapQuotas =
    snapQuotaFresh && hasUsableCliQuotaData(snapshot?.quotas) ? snapshot.quotas : null;
  const rawQuotas = snapQuotas || buildStdinFallbackQuotas(stdinData, nowMs) || null;
  const mergedQuotas = selectCliActiveQuotaPool(rawQuotas, activeModelHint);

  const hasTelemetry = Boolean(
    stdinData || localMetrics?.found || snapActive || mergedQuotas
  );
  const resolvedStepCount = localMetrics?.found
    ? Number(localMetrics.stepCount || 0)
    : snapActive?.stepCount != null
      ? Number(snapActive.stepCount)
      : stdinData
        ? 0
        : undefined;

  return {
    hasTelemetry,
    stepCount: resolvedStepCount,
    isRunning: stdinIsRunning || stdinIsWaiting,
    hasWaiting,
    runningCount,
    runningSubCount,
    usedPct,
    tps: localMetrics?.tps ?? snapActive?.latestTokPerSec ?? snapActive?.lastKnownTokPerSec ?? null,
    streamTps: localMetrics?.streamTps ?? snapActive?.latestStreamTokPerSec ?? null,
    avgTps: localMetrics?.avgTps ?? snapActive?.avgTokPerSec ?? null,
    ttft: localMetrics?.ttft ?? snapActive?.latestTtftSec ?? null,
    stepCost: localMetrics?.stepCost ?? snapActive?.latestStepCostUsd ?? null,
    sessionCost: sessionCost ?? snapActive?.sessionCostUsd ?? null,
    cacheHitPct: localMetrics?.cacheHitPct ?? snapActive?.latestCacheHitPct ?? null,
    latestPromptTokens: localMetrics?.latestPromptTokens ?? snapActive?.latestPromptTokens ?? null,
    sessionTokens:
      localMetrics?.sessionTokens ?? stdinSessionTokens ?? snapActive?.totalTokens ?? null,
    latestAnomaly: localMetrics?.latestAnomaly ?? snapActive?.latestAnomaly ?? null,
    sessionAnomalyCount:
      localMetrics?.sessionAnomalyCount ?? snapActive?.sessionAnomalyCount ?? 0,
    quotas: mergedQuotas,
  };
}

export async function runCliStatusLineMain(argv = process.argv.slice(2)) {
  const cliArgs = parseCliStatusLineArgs(argv);
  if (cliArgs.help) {
    process.stdout.write(`${formatCliStatusLineHelp()}\n`);
    return;
  }
  if (cliArgs.install) {
    const extraFlags = buildPersistableStatusLineFlags(cliArgs);
    const res = ensureCliStatusLineConfigured({
      enabled: true,
      extraFlags,
      preserveManagedFlags: !cliArgs.resetFlags && !extraFlags && cliArgs.slotsRaw !== 'auto',
    });
    process.stdout.write(`${JSON.stringify(res)}\n`);
    return;
  }
  if (cliArgs.uninstall) {
    const res = ensureCliStatusLineConfigured({ enabled: false });
    process.stdout.write(`${JSON.stringify(res)}\n`);
    return;
  }

  const settings = loadSettings();
  if (settings?.enableCliStatusLine === false) {
    return;
  }

  const stdinData = await readStdinJsonWithTimeout(220);
  const nowMs = Date.now();
  const geminiBase =
    String(process.env.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(homedir(), '.gemini');
  const cliRoot = join(geminiBase, 'antigravity-cli');

  const localMetrics = resolveCliLocalSessionMetrics({
    cliRoot,
    stdinData,
    nowMs,
  });
  const snapshot = loadFreshestCliStatusSnapshot(geminiBase);
  const slotCtx = buildMergedCliCapsuleContext({
    stdinData,
    localMetrics,
    snapshot,
    nowMs,
  });

  const terminalWidth = Number(stdinData?.terminal_width);
  let modelDisplayName = String(
    stdinData?.model?.display_name || stdinData?.model?.id || ''
  ).trim();
  if (!modelDisplayName && terminalWidth > 0) {
    const cliSettingsObj = loadJson(join(cliRoot, 'settings.json'), null);
    if (cliSettingsObj && typeof cliSettingsObj.model === 'string') {
      modelDisplayName = cliSettingsObj.model.trim();
    }
  }

  const useColor =
    !cliArgs.noColor &&
    (!Object.prototype.hasOwnProperty.call(process.env, 'NO_COLOR') ||
      String(process.env.NO_COLOR || '') === '');

  let effectiveSlots = null;
  if (cliArgs.slotsRaw !== null) {
    effectiveSlots =
      cliArgs.slotsRaw.toLowerCase() === 'auto'
        ? resolveEffectiveCliStatusLineSlots(settings)
        : normalizeCliStatusLineSlots(cliArgs.slotsRaw) ||
          resolveEffectiveCliStatusLineSlots(settings);
  } else if (
    cliArgs.preset &&
    Object.prototype.hasOwnProperty.call(CLI_STATUSLINE_PRESETS, cliArgs.preset)
  ) {
    effectiveSlots = [...CLI_STATUSLINE_PRESETS[cliArgs.preset]];
  } else {
    effectiveSlots = resolveEffectiveCliStatusLineSlots(settings);
  }

  if (cliArgs.json) {
    const jsonPayload = buildCliJsonStatusOutput(slotCtx, {
      modelDisplayName,
      modelEffort: typeof stdinData?.model?.effort === 'string' ? stdinData.model.effort : '',
      cycleMode: typeof stdinData?.cycle_mode === 'string' ? stdinData.cycle_mode : '',
      nowMs,
    });
    process.stdout.write(`${JSON.stringify(jsonPayload)}\n`);
    return;
  }

  const multiSessionMode =
    cliArgs.showMultiSession !== null
      ? cliArgs.showMultiSession
        ? 'show'
        : 'hide'
      : normalizeTopbarMultiSessionMode(
          settings?.topbarMultiSessionMode,
          settings?.showTopbarMultiSession
        );
  const line = formatCliStatusLineCapsule(slotCtx, {
    slots: effectiveSlots,
    gaugeStyle: cliArgs.style || undefined,
    multiSessionMode,
    showMultiSession: multiSessionMode !== 'hide',
    showAnomaly: cliArgs.showAnomaly !== null ? cliArgs.showAnomaly : true,
    language: cliArgs.language || settings?.language,
    color: useColor,
    terminalWidth: Number.isFinite(terminalWidth) && terminalWidth > 0 ? terminalWidth : 0,
    cycleMode: typeof stdinData?.cycle_mode === 'string' ? stdinData.cycle_mode : '',
    modelDisplayName,
    modelEffort: typeof stdinData?.model?.effort === 'string' ? stdinData.model.effort : '',
    vimMode: typeof stdinData?.vim?.mode === 'string' ? stdinData.vim.mode : '',
    settings,
  });

  if (line) {
    process.stdout.write(`${line}\n`);
  }
}
