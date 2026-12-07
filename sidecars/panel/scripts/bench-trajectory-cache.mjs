// node scripts/bench-trajectory-cache.mjs [path/to/baseline/sidecars/panel]
// Requires node:sqlite. Each timed run uses a fresh process and the same generated ledger.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const script = fileURLToPath(import.meta.url);
function benchmarkModulePath(panelDir, currentPath, baselinePath) {
  const current = join(panelDir, currentPath);
  return pathToFileURL(existsSync(current) ? current : join(panelDir, baselinePath));
}
const panel = resolve(dirname(script), '..');
const sessions = 120;
const stepsPerSession = 400;
const opened = 80;
const rounds = 6;
const warmupPolls = 8;
const measuredPolls = 50;
const mib = 1024 * 1024;

function modifiedTime(session) {
  return new Date(1793240000000 - session * 100).toISOString();
}

function makeStep(session, i) {
  return {
    stepIndex: i,
    createdAtMs: 1793000000000 + (session * stepsPerSession + i) * 5000,
    isComplete: true,
    hasVisibleText: true,
    speedSampleEligible: true,
    modelIdentityVersion: 1,
    measurementVersion: 4,
    modelKey: 'MODEL_PLACEHOLDER_M429',
    apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
    modelDisplayName: 'Gemini 4 Carbon (High)',
    modelSource: 'generatorMetadata.chatModel.model',
    responseModel: 'gemini-4-carbon-high',
    inputTokens: 10000 + i,
    cacheReadTokens: 40000,
    outputTokens: 600,
    thinkingTokens: 200,
    responseTokens: 400,
    totalDurationSec: 6,
    nativeTtftSec: 1.5,
    totalTokPerSec: 100,
    turnIndex: 1 + Math.floor(i / 8),
    turnPrompt: `Session ${session}, turn ${Math.floor(i / 8)}`,
    reportedContextLimitTokens: 1000000,
    maxContextBudgetTokens: 1000000,
    contextBreakdown: { totalTokens: 50600, messagesTokens: 32000, toolResultsTokens: 10000 },
  };
}

function quantile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

async function seed(panelDir, dbPath) {
  const { createTrajectorySqliteLedger } = await import(
    benchmarkModulePath(panelDir, 'backend/storage/ledger/store.mjs', 'backend/trajectory-sqlite-ledger.mjs')
  );
  const ledger = createTrajectorySqliteLedger({ sqliteFilePath: dbPath });
  ledger.openAndHydrateInitial();
  for (let s = 0; s < sessions; s++) {
    const steps = Array.from({ length: stepsPerSession }, (_, i) => makeStep(s, i));
    const entry = {
      title: `Session ${s}`,
      steps,
      subagentRefs: [],
      signature: `v10-model-identity:${stepsPerSession}:${modifiedTime(s)}`,
      contextLimitTelemetry: true,
      contextGroupsTelemetry: 3,
      turnRailTelemetry: true,
      anomalyTelemetry: 2,
    };
    ledger.flushDeltaBatch({ upserts: [{ cascadeId: `history-${s}`, entry }] });
  }
}

async function measure(panelDir, dbPath) {
  const { createTrajectoryCacheStore, DEFAULT_HOT_SESSION_LRU_LIMIT } = await import(
    benchmarkModulePath(panelDir, 'backend/storage/cache/store.mjs', 'backend/trajectory-cache-store.mjs')
  );
  const store = createTrajectoryCacheStore({ sqliteFilePath: dbPath, enableSqlite: true });
  global.gc();
  const start = performance.now();
  const entries = store.listCachedTrajectoryEntries({ shared: true });
  const coldMs = performance.now() - start;
  assert.equal(entries.length, sessions);
  assert.equal(
    entries.reduce((total, [, entry]) => total + entry.steps.length, 0),
    sessions * stepsPerSession
  );
  global.gc();
  const cold = process.memoryUsage();
  const opens = [];
  for (let s = 0; s < opened; s++) {
    const before = performance.now();
    const entry = store.getHydratedTrajectory(`history-${s}`);
    opens.push(performance.now() - before);
    const last = entry.steps.at(-1);
    assert.equal(last.turnPrompt, makeStep(s, stepsPerSession - 1).turnPrompt);
    assert.equal(last.inputTokens, 10000 + stepsPerSession - 1);
  }
  assert.equal(store.getHotSessionCount(), Math.min(opened, DEFAULT_HOT_SESSION_LRU_LIMIT));
  global.gc();
  const hot = process.memoryUsage();
  return {
    coldMs,
    openP50Ms: quantile(opens, 0.5),
    openP95Ms: quantile(opens, 0.95),
    coldRssMiB: cold.rss / mib,
    hotRssMiB: hot.rss / mib,
    coldHeapMiB: cold.heapUsed / mib,
    hotHeapMiB: hot.heapUsed / mib,
    hotArrayBuffersMiB: hot.arrayBuffers / mib,
  };
}

async function measurePolls(panelDir, dbPath) {
  const temp = mkdtempSync(join(tmpdir(), 'trajectory-poll-'));
  try {
    copyFileSync(dbPath, join(temp, 'trajectory_store.sqlite'));
    Object.assign(process.env, {
      USAGE_MONITOR_DATA_DIR: temp,
      ANTIGRAVITY_GEMINI_DIR: temp,
      USAGE_MONITOR_APP_DATA_DIR: '',
      ANTIGRAVITY_APP_DATA_DIR: '',
      ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
      ANTIGRAVITY_CSRF_TOKEN: 'fixture',
    });
    const summaries = Object.fromEntries(
      Array.from({ length: sessions }, (_, i) => [
        `history-${i}`,
        {
          summary: `Session ${i}`,
          stepCount: stepsPerSession,
          status: 'CASCADE_RUN_STATUS_IDLE',
          lastModifiedTime: modifiedTime(i),
        },
      ])
    );
    const rpc = {
      GetUserStatus: { userStatus: { email: 'bench@example.test' } },
      GetAvailableModels: { response: { models: [] } },
      GetAllCascadeTrajectories: { trajectorySummaries: summaries },
      RetrieveUserQuotaSummary: { response: { groups: [] } },
    };
    const unexpected = new Set();
    globalThis.fetch = async (url) => {
      const method = String(url).split('/').pop();
      if (!Object.hasOwn(rpc, method)) unexpected.add(method);
      return { ok: true, json: async () => rpc[method] || {} };
    };
    const { executeTelemetryAction } = await import(
      benchmarkModulePath(panelDir, 'backend/api/telemetry.mjs', 'backend/api-actions.mjs')
    );
    const request = {
      conversationId: 'history-0',
      stepDetails: 'display',
      stepRevision: '',
      conversationsRevision: '',
    };
    const times = [];
    let payloadDigest;
    for (let i = 0; i < warmupPolls + measuredPolls; i++) {
      const start = performance.now();
      const response = await executeTelemetryAction(request);
      const elapsed = performance.now() - start;
      const payload = JSON.parse(response.body);
      if (i === 0) {
        assert.equal(payload.conversations.length, sessions);
        assert.equal(payload.activeConversation.recentSteps.length, stepsPerSession);
        const calls = sessions * stepsPerSession;
        const averageTokens = 10000 + (stepsPerSession - 1) / 2 + 40000 + 600;
        assert.equal(payload.consumption.account.calls, calls);
        assert.equal(payload.consumption.account.totalTokens, calls * averageTokens);
        assert.ok(payload.conversations[0].sessionCostUsd > 0);
        payloadDigest = createHash('sha256')
          .update(
            JSON.stringify([
              payload.conversations,
              payload.activeConversation.recentSteps,
              payload.consumption.account,
            ])
          )
          .digest('hex');
      } else {
        assert.equal(payload.stepsUnchanged, true);
        assert.equal(payload.conversationsUnchanged, true);
      }
      request.stepRevision = payload.stepRevision;
      request.conversationsRevision = payload.conversationsRevision;
      if (i >= warmupPolls) times.push(elapsed);
    }
    assert.deepEqual([...unexpected], []);
    return { pollP50Ms: quantile(times, 0.5), pollP95Ms: quantile(times, 0.95), payloadDigest };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function runChild(mode, panelDir, path) {
  return execFileSync(process.execPath, ['--expose-gc', script, mode, panelDir, path], {
    encoding: 'utf8',
  });
}

if (process.argv[2] === '--seed') {
  await seed(process.argv[3], process.argv[4]);
} else if (process.argv[2] === '--measure') {
  console.log(JSON.stringify(await measure(process.argv[3], process.argv[4])));
} else if (process.argv[2] === '--poll') {
  console.log(JSON.stringify(await measurePolls(process.argv[3], process.argv[4])));
} else {
  const temp = mkdtempSync(join(tmpdir(), 'trajectory-bench-'));
  try {
    const dbPath = join(temp, 'fixture.sqlite');
    const targets = process.argv[2] ? [resolve(process.argv[2]), panel] : [panel];
    runChild('--seed', targets[0], dbPath);
    const runs = targets.map(() => []);
    for (let i = 0; i < rounds; i++) {
      const order = targets.map((_, index) => index);
      if (i % 2) order.reverse();
      for (const index of order) {
        runs[index].push({
          ...JSON.parse(runChild('--measure', targets[index], dbPath)),
          ...JSON.parse(runChild('--poll', targets[index], dbPath)),
        });
      }
    }
    assert.equal(
      new Set(runs.flat().map((run) => run.payloadDigest)).size,
      1,
      'Conversation lists, active steps and account usage must match across runs'
    );
    const report = {
      node: process.version,
      platform: process.platform,
      sessions,
      stepsPerSession,
      opened,
      warmupPolls,
      measuredPolls,
      rounds,
      targets: targets.map((path, index) => ({ path, runs: runs[index] })),
    };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
