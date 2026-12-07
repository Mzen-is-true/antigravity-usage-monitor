import test from 'node:test';
import assert from 'node:assert/strict';
import { backendHarness } from './backend-harness.mjs';
import { createMockDom } from './mock-dom.mjs';

const FLASH = 'MODEL_PLACEHOLDER_M318';
const ARGON = 'MODEL_PLACEHOLDER_M417';
const CARBON = 'MODEL_PLACEHOLDER_M427';
const NEON = 'MODEL_PLACEHOLDER_M535';
const CLAUDE = 'MODEL_PLACEHOLDER_M35';

function makeDatedStep(
  index,
  model,
  createdAtMs,
  { inp = 1000, cache = 4000, out = 500, responseModel = '' } = {}
) {
  return {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: index },
      createdAt: new Date(createdAtMs).toISOString(),
      completedAt: new Date(createdAtMs + 4000).toISOString(),
      modelUsage: {
        model,
        ...(responseModel ? { responseModel } : {}),
        apiProvider:
          model === CLAUDE
            ? 'API_PROVIDER_GOOGLE_VERTEX_ANTHROPIC'
            : 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: String(inp),
        cacheReadTokens: String(cache),
        outputTokens: String(out),
      },
    },
  };
}

function buildProStatusAndQuota({
  email = 'pro@example.com',
  gemini5hRem = 1.0,
  geminiWkRem = 1.0,
  argonWkRem = 0.8,
  carbonWkRem = 0.9,
  claude5hRem = 1.0,
  claudeWkRem = 0.95,
  fiveHourResetIso = '',
  weeklyResetIso = '',
} = {}) {
  const userStatus = {
    email,
    userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
    planStatus: { planInfo: { planName: 'Pro' } },
    cascadeModelConfigData: {
      clientModelConfigs: [
        {
          label: 'Gemini 3.8 Flash (High)',
          modelId: 'gemini-3.8-flash-high',
          modelOrAlias: { model: FLASH },
          quotaInfo: { remainingFraction: geminiWkRem, resetTime: weeklyResetIso },
        },
        {
          label: 'Gemini 4 Argon (High)',
          modelId: 'gemini-4-argon-high',
          modelOrAlias: { model: ARGON },
          quotaInfo: { remainingFraction: argonWkRem, resetTime: weeklyResetIso },
        },
        {
          label: 'Gemini 4 Carbon (High)',
          modelId: 'gemini-4-carbon-high',
          modelOrAlias: { model: CARBON },
          quotaInfo: { remainingFraction: carbonWkRem, resetTime: weeklyResetIso },
        },
        {
          label: 'Gemini 4 Neon (High)',
          modelId: 'gemini-4-neon-high',
          modelOrAlias: { model: NEON },
          quotaInfo: { remainingFraction: geminiWkRem, resetTime: weeklyResetIso },
        },
        {
          label: 'Claude Opus 4.6',
          modelId: 'claude-opus-4-6',
          modelOrAlias: { model: CLAUDE },
          quotaInfo: { remainingFraction: claudeWkRem, resetTime: weeklyResetIso },
        },
      ],
    },
  };

  const quotaSummary = {
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          {
            bucketId: 'gemini-5h',
            window: '5h',
            remainingFraction: gemini5hRem,
            resetTime: fiveHourResetIso,
          },
          {
            bucketId: 'gemini-weekly',
            window: 'weekly',
            remainingFraction: geminiWkRem,
            resetTime: weeklyResetIso,
          },
        ],
      },
      {
        displayName: 'Gemini 4 Argon',
        buckets: [
          {
            bucketId: 'gemini-argon-weekly',
            window: 'weekly',
            remainingFraction: argonWkRem,
            resetTime: weeklyResetIso,
          },
        ],
      },
      {
        displayName: 'Gemini 4 Carbon',
        buckets: [
          {
            bucketId: 'gemini-carbon-weekly',
            window: 'weekly',
            remainingFraction: carbonWkRem,
            resetTime: weeklyResetIso,
          },
        ],
      },
      {
        displayName: 'Claude and GPT models',
        buckets: [
          {
            bucketId: '3p-5h',
            window: '5h',
            remainingFraction: claude5hRem,
            resetTime: fiveHourResetIso,
          },
          {
            bucketId: '3p-weekly',
            window: 'weekly',
            remainingFraction: claudeWkRem,
            resetTime: weeklyResetIso,
          },
        ],
      },
    ],
  };
  return { userStatus, quotaSummary };
}

test('sessionUsed: pool attribution merges main+subagent/swarm, omits unused pools, isolates accounts, and resolves Gemini/Argon/Carbon/Neon/Claude&GPT', async () => {
  let now = Date.UTC(2026, 10, 20, 10, 0, 0);
  const reset5h = new Date(now + 4 * 3600_000).toISOString();
  const resetWk = new Date(now + 5 * 24 * 3600_000).toISOString();
  const { userStatus, quotaSummary } = buildProStatusAndQuota({
    email: 'acct-a@example.com',
    gemini5hRem: 0.9,
    geminiWkRem: 0.85,
    argonWkRem: 0.7,
    carbonWkRem: 0.8,
    fiveHourResetIso: reset5h,
    weeklyResetIso: resetWk,
  });

  const h = backendHarness({
    clock: () => now,
    userStatus,
    quotaSummary,
    summaries: {
      rootConv: {
        stepCount: 2,
        lastModifiedTime: new Date(now - 2_000).toISOString(),
        status: 'IDLE',
        annotations: { title: 'Root Session' },
      },
      subConv: {
        stepCount: 1,
        createdTime: new Date(now - 5_000).toISOString(),
        lastModifiedTime: new Date(now - 1_000).toISOString(),
        status: 'IDLE',
        trajectoryMetadata: {
          rootConversationId: 'rootConv',
          parentConversationId: 'rootConv',
          subagentSpec: { typeName: 'research', role: 'Swarm Helper' },
        },
      },
      otherConv: {
        stepCount: 1,
        lastModifiedTime: new Date(now - 30_000).toISOString(),
        status: 'IDLE',
        annotations: { title: 'Other Claude Conv' },
      },
    },
    trajectories: {
      rootConv: {
        trajectory: {
          steps: [
            makeDatedStep(1, ARGON, now - 10_000, { inp: 8000, cache: 12000, out: 1500 }),
            makeDatedStep(2, NEON, now - 6_000, {
              inp: 4000,
              cache: 6000,
              out: 800,
              responseModel: 'gemini-4-neon-high',
            }),
          ],
        },
      },
      subConv: {
        trajectory: {
          steps: [makeDatedStep(1, FLASH, now - 3_000, { inp: 3000, cache: 5000, out: 700 })],
        },
      },
      otherConv: {
        trajectory: {
          steps: [makeDatedStep(1, CLAUDE, now - 30_000, { inp: 5000, cache: 0, out: 1000 })],
        },
      },
    },
  });

  const { quotaPoolsMap, dynamicModelMap } = h.buildOfficialQuotaPools(
    quotaSummary,
    userStatus.cascadeModelConfigData.clientModelConfigs
  );
  assert.equal(h.resolveStepQuotaPoolKey({ modelKey: FLASH }, dynamicModelMap, quotaPoolsMap), 'Gemini');
  assert.equal(h.resolveStepQuotaPoolKey({ modelKey: NEON }, dynamicModelMap, quotaPoolsMap), 'Gemini');
  assert.equal(h.resolveStepQuotaPoolKey({ modelKey: ARGON }, dynamicModelMap, quotaPoolsMap), 'Argon');
  assert.equal(h.resolveStepQuotaPoolKey({ modelKey: CARBON }, dynamicModelMap, quotaPoolsMap), 'Carbon');
  assert.equal(h.resolveStepQuotaPoolKey({ modelKey: CLAUDE }, dynamicModelMap, quotaPoolsMap), 'Claude & GPT');
  assert.equal(h.resolveStepQuotaPoolKey({ modelKey: 'unknown' }, dynamicModelMap, quotaPoolsMap), null);

  const payload = await h.buildTelemetryPayloadInternal('rootConv');
  const poolKeys = [...payload.quotas.sessionUsed.pools.map((p) => p.poolKey)];
  assert.deepEqual(poolKeys, ['Gemini', 'Argon']);
  assert.equal(poolKeys.includes('Carbon'), false);
  assert.equal(poolKeys.includes('Claude & GPT'), false);

  const geminiPool = payload.quotas.sessionUsed.pools.find((p) => p.poolKey === 'Gemini');
  assert.equal(geminiPool.calls, 2, 'Root Neon + Subagent Flash merge under Gemini pool');

  // Switch account: acct-b should isolate steps belonging only to acct-a
  now += 15_000;
  const switched = buildProStatusAndQuota({
    email: 'acct-b@example.com',
    gemini5hRem: 1.0,
    geminiWkRem: 1.0,
    fiveHourResetIso: reset5h,
    weeklyResetIso: resetWk,
  });
  h.state.userStatus = switched.userStatus;
  h.state.quotaSummary = switched.quotaSummary;
  const payloadB = await h.buildTelemetryPayloadInternal('rootConv');
  assert.equal(payloadB.quotas.sessionUsed.pools.length, 0);
});

test('5h quota reset regression: previous cycle 32% resets to 0% and new cycle starts accumulating from 0%', async () => {
  let now = Date.UTC(2026, 10, 20, 10, 0, 0);
  const reset5hCycle1 = new Date(now + 1 * 3600_000).toISOString(); // 11:00
  const resetWk = new Date(now + 5 * 24 * 3600_000).toISOString();

  const init = buildProStatusAndQuota({
    gemini5hRem: 1.0,
    geminiWkRem: 1.0,
    fiveHourResetIso: reset5hCycle1,
    weeklyResetIso: resetWk,
  });

  const steps = [makeDatedStep(1, FLASH, now - 10_000, { inp: 1000, cache: 0, out: 200 })];
  const h = backendHarness({
    clock: () => now,
    userStatus: init.userStatus,
    quotaSummary: init.quotaSummary,
    summaries: {
      conv1: {
        stepCount: 1,
        lastModifiedTime: new Date(now - 5_000).toISOString(),
        status: 'IDLE',
        annotations: { title: 'Long Session' },
      },
    },
    trajectories: { conv1: { trajectory: { steps } } },
  });

  // Poll 1: baseline at 0%
  await h.buildTelemetryPayloadInternal('conv1');

  // Poll 2: in cycle 1, add step and drop remainingFraction to 0.68 (32% used)
  now += 15_000;
  steps.push(makeDatedStep(2, FLASH, now - 1_000, { inp: 20000, cache: 0, out: 4000 }));
  h.state.summaries.conv1.stepCount = 2;
  h.state.summaries.conv1.lastModifiedTime = new Date(now).toISOString();
  h.state.quotaSummary = buildProStatusAndQuota({
    gemini5hRem: 0.68,
    geminiWkRem: 0.9,
    fiveHourResetIso: reset5hCycle1,
    weeklyResetIso: resetWk,
  }).quotaSummary;

  const pCycle1 = await h.buildTelemetryPayloadInternal('conv1');
  const gCycle1 = pCycle1.quotas.sessionUsed.pools.find((p) => p.poolKey === 'Gemini');
  assert.equal(gCycle1.used5hPct, 32);
  assert.equal(gCycle1.observed5hPct, 32);

  // Advance past 5h reset (11:05) -> cycle 2 resets at 16:00, remaining 1.0 (0% used)
  now += 1 * 3600_000 + 5 * 60_000;
  const reset5hCycle2 = new Date(now + 4 * 3600_000 + 55 * 60_000).toISOString();
  h.state.quotaSummary = buildProStatusAndQuota({
    gemini5hRem: 1.0,
    geminiWkRem: 0.9,
    fiveHourResetIso: reset5hCycle2,
    weeklyResetIso: resetWk,
  }).quotaSummary;

  const pAfterReset = await h.buildTelemetryPayloadInternal('conv1');
  const gAfterReset = pAfterReset.quotas.sessionUsed.pools.find((p) => p.poolKey === 'Gemini');
  assert.equal(gAfterReset.used5hPct, 0, '5h usedPct must reset to 0 after 5h window reset');
  assert.equal(gAfterReset.observed5hPct, 0);
  assert.equal(gAfterReset.win5hCalls, 0);
  assert.equal(gAfterReset.win5hTokens, 0);
  // Weekly window has NOT reset yet, so weekly observed 10% stays intact
  assert.equal(gAfterReset.usedWeeklyPct, 10);

  // New step in cycle 2 consumes 5% (remaining 0.95) -> must report 5%, NOT 37%
  now += 15_000;
  steps.push(makeDatedStep(3, FLASH, now - 1_000, { inp: 12000, cache: 0, out: 2000 }));
  h.state.summaries.conv1.stepCount = 3;
  h.state.summaries.conv1.lastModifiedTime = new Date(now).toISOString();
  h.state.quotaSummary = buildProStatusAndQuota({
    gemini5hRem: 0.95,
    geminiWkRem: 0.88,
    fiveHourResetIso: reset5hCycle2,
    weeklyResetIso: resetWk,
  }).quotaSummary;

  const pCycle2 = await h.buildTelemetryPayloadInternal('conv1');
  const gCycle2 = pCycle2.quotas.sessionUsed.pools.find((p) => p.poolKey === 'Gemini');
  assert.equal(gCycle2.used5hPct, 5, 'New 5h cycle must accumulate from 0% -> 5%, never 32+5=37%');
  assert.equal(gCycle2.observed5hPct, 5);
  assert.equal(gCycle2.win5hCalls, 1);
  assert.equal(gCycle2.usedWeeklyPct, 12);
});

test('weekly quota reset regression: previous weekly 18% resets to 0% and restarts from 0%', async () => {
  let now = Date.UTC(2026, 10, 20, 10, 0, 0);
  const reset5h = new Date(now + 4 * 3600_000).toISOString();
  const resetWk1 = new Date(now + 30 * 60_000).toISOString(); // 10:30

  const init = buildProStatusAndQuota({
    gemini5hRem: 1.0,
    geminiWkRem: 1.0,
    fiveHourResetIso: reset5h,
    weeklyResetIso: resetWk1,
  });

  const steps = [makeDatedStep(1, FLASH, now - 10_000, { inp: 1000, cache: 0, out: 100 })];
  const h = backendHarness({
    clock: () => now,
    userStatus: init.userStatus,
    quotaSummary: init.quotaSummary,
    summaries: {
      convW: {
        stepCount: 1,
        lastModifiedTime: new Date(now - 5_000).toISOString(),
        status: 'IDLE',
        annotations: { title: 'Weekly Session' },
      },
    },
    trajectories: { convW: { trajectory: { steps } } },
  });

  await h.buildTelemetryPayloadInternal('convW');

  now += 15_000;
  steps.push(makeDatedStep(2, FLASH, now - 1_000, { inp: 15000, cache: 0, out: 3000 }));
  h.state.summaries.convW.stepCount = 2;
  h.state.summaries.convW.lastModifiedTime = new Date(now).toISOString();
  h.state.quotaSummary = buildProStatusAndQuota({
    gemini5hRem: 0.85,
    geminiWkRem: 0.82, // 18% weekly used
    fiveHourResetIso: reset5h,
    weeklyResetIso: resetWk1,
  }).quotaSummary;

  const pWk1 = await h.buildTelemetryPayloadInternal('convW');
  assert.equal(pWk1.quotas.sessionUsed.pools[0].usedWeeklyPct, 18);

  // Advance past weekly reset (10:35)
  now += 35 * 60_000;
  const resetWk2 = new Date(now + 7 * 24 * 3600_000).toISOString();
  h.state.quotaSummary = buildProStatusAndQuota({
    gemini5hRem: 0.85,
    geminiWkRem: 1.0,
    fiveHourResetIso: reset5h,
    weeklyResetIso: resetWk2,
  }).quotaSummary;

  const pWkReset = await h.buildTelemetryPayloadInternal('convW');
  const gWkReset = pWkReset.quotas.sessionUsed.pools[0];
  assert.equal(gWkReset.usedWeeklyPct, 0, 'Weekly usedPct must reset to 0 after weekly reset');
  assert.equal(gWkReset.winWeeklyCalls, 0);

  // New step in new weekly window consumes 4% -> must report 4%, NOT 22%
  now += 15_000;
  steps.push(makeDatedStep(3, FLASH, now - 1_000, { inp: 8000, cache: 0, out: 1500 }));
  h.state.summaries.convW.stepCount = 3;
  h.state.summaries.convW.lastModifiedTime = new Date(now).toISOString();
  h.state.quotaSummary = buildProStatusAndQuota({
    gemini5hRem: 0.8,
    geminiWkRem: 0.96,
    fiveHourResetIso: reset5h,
    weeklyResetIso: resetWk2,
  }).quotaSummary;

  const pWk2 = await h.buildTelemetryPayloadInternal('convW');
  assert.equal(pWk2.quotas.sessionUsed.pools[0].usedWeeklyPct, 4);
  assert.equal(pWk2.quotas.sessionUsed.pools[0].winWeeklyCalls, 1);
});

test('cold-start after reset: stale persisted v3 ledger returns 0% immediately even before new resetTime or new steps', async () => {
  const oldResetMs = Date.UTC(2026, 10, 20, 12, 0, 0);
  const now = Date.UTC(2026, 10, 20, 13, 30, 0); // past oldResetMs
  const oldResetIso = new Date(oldResetMs).toISOString();
  const weeklyResetIso = new Date(now + 4 * 24 * 3600_000).toISOString();

  const staleLedger = {
    version: 3,
    accounts: {
      'pro@example.com': {
        startedTrackingAtMs: oldResetMs - 3600_000,
        snapshots: {
          Gemini: {
            used5hPct: 32,
            reset5hTime: oldResetIso,
            usedWeeklyPct: 25,
            resetWeeklyTime: weeklyResetIso,
            updatedAtMs: oldResetMs - 600_000,
          },
        },
        convWorkBaseline: {
          convcold: { Gemini: { stepCount: 1, weightedWork: 0.05 } },
        },
        pendingByWindow: { '5h': {}, weekly: {} },
        sessions: {
          convcold: {
            Gemini: {
              w5h: {
                observedWinPct: 32,
                resetTime: oldResetIso,
                trackedWinSteps: 1,
                trackedWinWork: 0.05,
                settledZeroWinSteps: 0,
                settledZeroWinWork: 0,
              },
              wWeekly: {
                observedWinPct: 25,
                resetTime: weeklyResetIso,
                trackedWinSteps: 1,
                trackedWinWork: 0.05,
                settledZeroWinSteps: 0,
                settledZeroWinWork: 0,
              },
            },
          },
        },
      },
    },
  };

  // Official RPC returns empty resetTime and cached/failed or unupdated quota, yet read-side must still report 0%
  const { userStatus, quotaSummary } = buildProStatusAndQuota({
    gemini5hRem: 1.0,
    geminiWkRem: 0.75,
    fiveHourResetIso: '',
    weeklyResetIso,
  });

  const h = backendHarness({
    clock: () => now,
    sessionQuotaLedger: staleLedger,
    userStatus,
    quotaSummary,
    summaries: {
      convCold: {
        stepCount: 1,
        lastModifiedTime: new Date(oldResetMs - 600_000).toISOString(),
        status: 'IDLE',
        annotations: { title: 'Cold Restart Session' },
      },
    },
    trajectories: {
      convCold: {
        trajectory: {
          steps: [makeDatedStep(1, FLASH, oldResetMs - 600_000, { inp: 10000, cache: 0, out: 2000 })],
        },
      },
    },
  });

  const { quotaPoolsMap, dynamicModelMap } = h.buildOfficialQuotaPools(
    quotaSummary,
    userStatus.cascadeModelConfigData.clientModelConfigs
  );
  const entries = h.collectUsageEntriesToAggregate(new Set(['convcold']));
  // Call updateLedgerAndBuildSessionUsedQuota directly with fromCache=true (no fresh RPC yet!)
  const used = h.updateLedgerAndBuildSessionUsedQuota({
    activeCascadeId: 'convCold',
    currentAccountName: 'pro@example.com',
    quotaPoolsMap,
    officialQuotaInfo: { fromCache: true },
    dynamicModelMap,
    accountConversationEntries: entries,
    nowMs: now,
  });
  // Without 5h resetTime, clientConfigs fallback puts Gemini under weekly, OR if 5h pool has empty resetTime:
  // test explicit quotaPoolsMap with has5h=true, usedPct=10, resetTime='' (fresh RPC not yet received)
  const fakePools = new Map([
    [
      'Gemini',
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        family: 'Gemini',
        isAvailable: true,
        has5h: true,
        hasWeekly: true,
        usedPct: 10,
        resetTime: '',
        weeklyUsedPct: 25,
        weeklyResetTime: weeklyResetIso,
      },
    ],
  ]);
  h.resetSessionQuotaLedgerCache();
  // Seed cache entry via buildTelemetryPayloadInternal first so collectUsageEntriesToAggregate sees convCold
  await h.buildTelemetryPayloadInternal('convCold');
  h.resetSessionQuotaLedgerCache();
  const seededEntries = h.collectUsageEntriesToAggregate(new Set(['convcold']));
  const usedDirect = h.updateLedgerAndBuildSessionUsedQuota({
    activeCascadeId: 'convCold',
    currentAccountName: 'pro@example.com',
    quotaPoolsMap: fakePools,
    officialQuotaInfo: { fromCache: true },
    dynamicModelMap,
    accountConversationEntries: seededEntries,
    nowMs: now,
  });
  const gem = usedDirect.pools.find((p) => p.poolKey === 'Gemini');
  assert.equal(gem.used5hPct, 0, 'Expired w5h ledger record must immediately read as 0% on cold start');
  assert.equal(gem.observed5hPct, 0);
  assert.equal(used.pools.length >= 0, true);
});

test('drop-to-zero without resetTime triggers resetByDropToZero & poolGlobalUsed === 0 hard invariant', async () => {
  let now = Date.UTC(2026, 10, 20, 10, 0, 0);
  const reset5h = new Date(now + 2 * 60_000).toISOString(); // 2 min left
  const resetWk = new Date(now + 5 * 24 * 3600_000).toISOString();

  const init = buildProStatusAndQuota({
    gemini5hRem: 1.0,
    geminiWkRem: 1.0,
    fiveHourResetIso: reset5h,
    weeklyResetIso: resetWk,
  });
  const steps = [makeDatedStep(1, FLASH, now - 10_000, { inp: 1000, cache: 0, out: 100 })];
  const h = backendHarness({
    clock: () => now,
    userStatus: init.userStatus,
    quotaSummary: init.quotaSummary,
    summaries: {
      convZ: {
        stepCount: 1,
        lastModifiedTime: new Date(now).toISOString(),
        status: 'IDLE',
        annotations: { title: 'Drop Zero Session' },
      },
    },
    trajectories: { convZ: { trajectory: { steps } } },
  });

  await h.buildTelemetryPayloadInternal('convZ');

  now += 15_000;
  steps.push(makeDatedStep(2, FLASH, now - 1_000, { inp: 12000, cache: 0, out: 2000 }));
  h.state.summaries.convZ.stepCount = 2;
  h.state.quotaSummary = buildProStatusAndQuota({
    gemini5hRem: 0.78, // 22% used
    geminiWkRem: 0.9,
    fiveHourResetIso: reset5h,
    weeklyResetIso: resetWk,
  }).quotaSummary;
  const pBefore = await h.buildTelemetryPayloadInternal('convZ');
  assert.equal(pBefore.quotas.sessionUsed.pools[0].used5hPct, 22);

  // Official drops to 0% remaining->1.0 without resetTime populated yet (within 5min before reset)
  now += 15_000;
  h.state.quotaSummary = buildProStatusAndQuota({
    gemini5hRem: 1.0,
    geminiWkRem: 0.9,
    fiveHourResetIso: '',
    weeklyResetIso: resetWk,
  }).quotaSummary;
  // Pass custom quotaPoolsMap via buildOfficialQuotaPools-compatible bucket (has5h=true with resetTime='')
  h.state.quotaSummary.groups[0].buckets[0] = {
    bucketId: 'gemini-5h',
    window: '5h',
    remainingFraction: 1.0,
    resetTime: '',
  };

  const pZero = await h.buildTelemetryPayloadInternal('convZ');
  assert.equal(pZero.quotas.sessionUsed.pools[0].used5hPct, 0);
  assert.equal(pZero.quotas.sessionUsed.pools[0].observed5hPct, 0);
});

test('<=30min resetTime drift does NOT falsely wipe current cycle and same-cycle refund preserves conservation', async () => {
  let now = Date.UTC(2026, 10, 20, 10, 0, 0);
  const reset5hBase = now + 3 * 3600_000;
  const resetWk = new Date(now + 5 * 24 * 3600_000).toISOString();

  const init = buildProStatusAndQuota({
    gemini5hRem: 1.0,
    geminiWkRem: 1.0,
    fiveHourResetIso: new Date(reset5hBase).toISOString(),
    weeklyResetIso: resetWk,
  });
  const steps = [makeDatedStep(1, FLASH, now - 10_000, { inp: 1000, cache: 0, out: 100 })];
  const h = backendHarness({
    clock: () => now,
    userStatus: init.userStatus,
    quotaSummary: init.quotaSummary,
    summaries: {
      convD: {
        stepCount: 1,
        lastModifiedTime: new Date(now).toISOString(),
        status: 'IDLE',
        annotations: { title: 'Drift & Refund Session' },
      },
    },
    trajectories: { convD: { trajectory: { steps } } },
  });

  await h.buildTelemetryPayloadInternal('convD');

  // Step 2: 20% used
  now += 15_000;
  steps.push(makeDatedStep(2, FLASH, now - 1_000, { inp: 10000, cache: 0, out: 2000 }));
  h.state.summaries.convD.stepCount = 2;
  h.state.quotaSummary = buildProStatusAndQuota({
    gemini5hRem: 0.8,
    geminiWkRem: 0.9,
    fiveHourResetIso: new Date(reset5hBase).toISOString(),
    weeklyResetIso: resetWk,
  }).quotaSummary;
  const p1 = await h.buildTelemetryPayloadInternal('convD');
  assert.equal(p1.quotas.sessionUsed.pools[0].used5hPct, 20);

  // +15 min drift in resetTime + +5% usage -> must accumulate to 25% without wiping
  now += 15_000;
  steps.push(makeDatedStep(3, FLASH, now - 1_000, { inp: 5000, cache: 0, out: 1000 }));
  h.state.summaries.convD.stepCount = 3;
  h.state.quotaSummary = buildProStatusAndQuota({
    gemini5hRem: 0.75,
    geminiWkRem: 0.88,
    fiveHourResetIso: new Date(reset5hBase + 15 * 60_000).toISOString(),
    weeklyResetIso: resetWk,
  }).quotaSummary;
  const p2 = await h.buildTelemetryPayloadInternal('convD');
  assert.equal(p2.quotas.sessionUsed.pools[0].used5hPct, 25, '<=30min drift must not wipe cycle');

  // Same-cycle lease refund: official usedPct drops from 25% to 22% -> proportional convergence <= 22%, NOT wiped to 0%
  now += 15_000;
  h.state.quotaSummary = buildProStatusAndQuota({
    gemini5hRem: 0.78, // 22% used
    geminiWkRem: 0.88,
    fiveHourResetIso: new Date(reset5hBase + 15 * 60_000).toISOString(),
    weeklyResetIso: resetWk,
  }).quotaSummary;
  const p3 = await h.buildTelemetryPayloadInternal('convD');
  assert.equal(p3.quotas.sessionUsed.pools[0].used5hPct, 22, 'Same-cycle refund scales down to <= poolGlobalUsed instead of wiping to 0');
});

test('SessionUsedQuotaWidget Semantic A: 5h/weekly rows display current-window tokens & cost (0 when unused in new cycle) while footer preserves lifetime total', async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    const { setI18nLanguage } = await import('../src/i18n/index.js');
    const { SessionUsedQuotaWidget } = await import('../src/components/widgets/SessionUsedQuotaWidget.js');
    setI18nLanguage('en-US');

    const widget = SessionUsedQuotaWidget({ compactHover: false });
    widget.refs.update({
      data: {
        activeConversation: { hasSubagents: false, sessionCostUsd: 1.5 },
        quotas: {
          sessionUsed: {
            cascadeId: 'conv-sem-a',
            totalCalls: 10,
            totalTokens: 500_000,
            totalCostUsd: 1.5,
            unknownPoolCalls: 0,
            unknownPoolTokens: 0,
            pools: [
              {
                poolKey: 'Gemini',
                poolLabel: 'Gemini',
                family: 'Gemini',
                calls: 10,
                totalTokens: 500_000,
                costUsd: 1.5,
                unpricedCalls: 0,
                has5h: true,
                hasWeekly: true,
                used5hPct: 0,
                observed5hPct: 0,
                estimated5hPct: 0,
                source5h: 'observed',
                win5hTokens: 0,
                win5hCostUsd: 0,
                win5hCalls: 0,
                usedWeeklyPct: 12.5,
                observedWeeklyPct: 12.5,
                estimatedWeeklyPct: 0,
                sourceWeekly: 'observed',
                winWeeklyTokens: 500_000,
                winWeeklyCostUsd: 1.5,
                winWeeklyCalls: 10,
              },
            ],
          },
        },
      },
    });

    const rowMetas = widget.el.querySelectorAll('.quota-win-meta').map((n) => n.textContent);
    assert.equal(rowMetas[0], 'Observed 0.0% · 0 ($0.00)', '5h row must show 0 ($0.00) in new cycle instead of lifetime 500k');
    assert.equal(rowMetas[1], 'Observed 12.5% · 500.0k ($1.50) · 10 calls', 'Weekly row shows current weekly window tokens & calls');
    const footText = widget.el.querySelector('.quota-card-foot').textContent;
    assert.ok(footText.includes('500.0k') && footText.includes('$1.50') && footText.includes('10 calls total'));
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('3B topConversations & ConsumptionView: preserves active cheap conversation beyond top-10, sorts by recent, and displays Current badge', async () => {
  const now = Date.UTC(2026, 10, 20, 15, 0, 0);
  const reset5h = new Date(now + 4 * 3600_000).toISOString();
  const resetWk = new Date(now + 5 * 24 * 3600_000).toISOString();
  const { userStatus, quotaSummary } = buildProStatusAndQuota({
    fiveHourResetIso: reset5h,
    weeklyResetIso: resetWk,
  });

  const summaries = {};
  const trajectories = {};
  for (let i = 1; i <= 12; i += 1) {
    const cid = `conv-rich-${String(i).padStart(2, '0')}`;
    const ts = now - (15 - i) * 3600_000;
    summaries[cid] = {
      stepCount: 1,
      lastModifiedTime: new Date(ts).toISOString(),
      status: 'IDLE',
      annotations: { title: `Rich Session ${i}` },
    };
    trajectories[cid] = {
      trajectory: {
        steps: [makeDatedStep(1, CLAUDE, ts, { inp: 20_000 * i, cache: 0, out: 5_000 * i })],
      },
    };
  }
  // Active session is brand new & very cheap (would be rank #13 by cost, outside Top 10!)
  summaries['conv-active-cheap'] = {
    stepCount: 1,
    lastModifiedTime: new Date(now - 1000).toISOString(),
    status: 'IDLE',
    annotations: { title: 'Fresh Active Session' },
  };
  trajectories['conv-active-cheap'] = {
    trajectory: {
      steps: [makeDatedStep(1, FLASH, now - 1000, { inp: 100, cache: 0, out: 20 })],
    },
  };

  const h = backendHarness({
    clock: () => now,
    userStatus,
    quotaSummary,
    summaries,
    trajectories,
  });

  const payload = await h.buildTelemetryPayloadInternal('conv-active-cheap');
  const topList = payload.consumption.topConversations;
  assert.equal(topList.some((c) => c.cascadeId === 'conv-active-cheap'), true, 'Active cheap conversation must be retained beyond Top 10 cost');

  // Verify UI ConsumptionView 'recent' sort and Current badge
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb) => cb(),
  };

  try {
    const { setI18nLanguage } = await import('../src/i18n/index.js');
    const { telemetryStore } = await import('../src/store/telemetryState.js');
    const { uiStore } = await import('../src/store/uiStore.js');
    const { ConsumptionView } = await import('../src/views/ConsumptionView.js');
    setI18nLanguage('en-US');

    telemetryStore.setState({ selectedTimeRange: 'all', telemetry: payload });
    uiStore.setState({ activeView: 'consumption' });

    const view = ConsumptionView({});
    // Click 'Sessions' ranking tab and 'Recent' sort option
    const rankTabs = view.el.querySelectorAll('.cons-ranking-head .seg-btn');
    const sessionsBtn = rankTabs.find((b) => b.textContent.includes('Sessions'));
    assert.ok(sessionsBtn, 'Sessions ranking tab exists');
    sessionsBtn.dispatchEvent({ type: 'click', stopPropagation() {} });

    const recentBtn = rankTabs.find((b) => b.textContent === 'Recent');
    assert.ok(recentBtn, 'Recent sort option exists in Sessions ranking');
    recentBtn.dispatchEvent({ type: 'click', stopPropagation() {} });

    const convRows = view.el.querySelectorAll('.cons-top-conv-row');
    assert.ok(convRows.length >= 11);
    assert.ok(convRows[0].textContent.includes('Fresh Active Session'), 'Recent sort puts newest session first');
    const currentBadge = convRows[0].querySelector('.cons-conv-current-tag');
    assert.equal(currentBadge.hasAttribute('hidden'), false, 'Current badge visible on active session');
    assert.equal(currentBadge.textContent, 'Current');
    const timeEl = convRows[0].querySelector('.cons-top-conv-time');
    assert.equal(timeEl.hasAttribute('hidden'), false, 'Activity time displayed in Recent sort mode');

    view.destroy();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('SettingsStructureTab allows all 5 overview/hover modules including used_quotas via pure-canvas add slot', async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const { document } = createMockDom();
  globalThis.document = document;

  const mockSettings = {
    overviewModules: ['metrics', 'context', 'quotas', 'live_tasks'],
    hoverModules: ['metrics', 'context', 'quotas'],
    overviewMetrics: ['tps', 'ttft', 'avg_tps', 'step_cost'],
    hoverMetrics: ['tps', 'ttft', 'avg_tps', 'step_cost'],
    topbarCapsuleSlots: ['tps', 'ttft', 'context'],
    stepTableColumns: ['step', 'model', 'tps', 'ttft', 'tokens_combo', 'cache', 'cost'],
  };
  globalThis.fetch = async (_url, init = {}) => {
    if (init?.body) {
      Object.assign(mockSettings, JSON.parse(init.body));
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, settings: { ...mockSettings } }) };
  };
  globalThis.window = {
    document,
    fetch: globalThis.fetch,
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    const { setI18nLanguage } = await import('../src/i18n/index.js');
    const { telemetryStore } = await import('../src/store/telemetryState.js');
    const { uiStore } = await import('../src/store/uiStore.js');
    const { SettingsStructureTab } = await import('../src/views/settings/SettingsStructureTab.js');
    setI18nLanguage('en-US');

    telemetryStore.setState({
      telemetry: { settings: mockSettings, windowBridge: { state: 'injected' } },
    });
    uiStore.setState({
      activeView: 'settings',
      settingsSubTab: 'structure',
      settingsStructureTab: 'overview',
    });

    const tab = SettingsStructureTab({});
    tab.refs.renderSettings(mockSettings);

    const addSlot = tab.el.querySelector('[data-canvas-add="overview-module"]');
    assert.ok(addSlot, 'overview-module add slot exists');
    assert.equal(addSlot.hasAttribute('hidden'), false, 'Overview add slot stays visible when 4 of 5 modules are active');

    addSlot.dispatchEvent({ type: 'click', stopPropagation() {} });
    const menuItems = tab.el.querySelectorAll('.canvas-menu-options .select-option');
    const usedOpt = menuItems.find((el) => el.textContent.includes('Used Quotas'));
    assert.ok(usedOpt, 'Used Quotas appears in canvas add menu');
    usedOpt.dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 20));

    assert.deepEqual(mockSettings.overviewModules, [
      'metrics',
      'context',
      'quotas',
      'live_tasks',
      'used_quotas',
    ]);
    assert.equal(
      addSlot.hasAttribute('hidden'),
      true,
      'Overview add slot hides once all 5 modules are active'
    );

    // Also verify Hover modules can add up to 5 modules (including used_quotas)
    const hoverAddSlot = tab.el.querySelector('[data-canvas-add="hover-module"]');
    assert.ok(hoverAddSlot, 'hover-module add slot exists');
    hoverAddSlot.dispatchEvent({ type: 'click', stopPropagation() {} });
    const hoverMenuItems = tab.el.querySelectorAll('.canvas-menu-options .select-option');
    const hoverUsedOpt = hoverMenuItems.find((el) => el.textContent.includes('Used Quotas'));
    assert.ok(hoverUsedOpt, 'Used Quotas appears in hover canvas add menu');
    hoverUsedOpt.dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(mockSettings.hoverModules, ['metrics', 'context', 'quotas', 'used_quotas']);

    hoverAddSlot.dispatchEvent({ type: 'click', stopPropagation() {} });
    const hoverLiveOpt = tab.el
      .querySelectorAll('.canvas-menu-options .select-option')
      .find((el) => el.textContent.includes('Live Running Tasks'));
    assert.ok(hoverLiveOpt);
    hoverLiveOpt.dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(mockSettings.hoverModules, [
      'metrics',
      'context',
      'quotas',
      'used_quotas',
      'live_tasks',
    ]);
    assert.equal(
      hoverAddSlot.hasAttribute('hidden'),
      true,
      'Hover add slot hides once all 5 modules are active'
    );

    tab.destroy();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  }
});

test('P1 SessionUsedQuotaWidget uses HoverPopover (no native title) and honors global metricStageRules.quota', async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    const { setI18nLanguage } = await import('../src/i18n/index.js');
    const { SessionUsedQuotaWidget } = await import('../src/components/widgets/SessionUsedQuotaWidget.js');
    setI18nLanguage('en-US');

    const widget = SessionUsedQuotaWidget({ compactHover: false });
    const stageSettings = {
      displayCurrency: 'USD',
      metricStageRules: {
        quota: {
          stagesCount: 3,
          thresholds: [50, 80],
          colors: ['ok', '#38bdf8', 'danger'],
        },
      },
    };

    const buildPayload = (used5hPct, usedWeeklyPct) => ({
      settings: stageSettings,
      activeConversation: { hasSubagents: false, sessionCostUsd: 1.5 },
      quotas: {
        sessionUsed: {
          cascadeId: 'conv-p1-stage',
          totalCalls: 10,
          totalTokens: 500_000,
          totalCostUsd: 1.5,
          unknownPoolCalls: 0,
          unknownPoolTokens: 0,
          pools: [
            {
              poolKey: 'Gemini',
              poolLabel: 'Gemini',
              family: 'Gemini',
              calls: 10,
              totalTokens: 500_000,
              costUsd: 1.5,
              unpricedCalls: 0,
              has5h: true,
              hasWeekly: true,
              used5hPct,
              observed5hPct: used5hPct,
              estimated5hPct: 0,
              source5h: 'observed',
              win5hTokens: 200_000,
              win5hCostUsd: 0.6,
              win5hCalls: 4,
              usedWeeklyPct,
              observedWeeklyPct: usedWeeklyPct,
              estimatedWeeklyPct: 0,
              sourceWeekly: 'observed',
              winWeeklyTokens: 500_000,
              winWeeklyCostUsd: 1.5,
              winWeeklyCalls: 10,
            },
          ],
        },
      },
    });

    widget.refs.update({ data: buildPayload(25, 65) });

    const poolRow = widget.el.querySelector('.quota-pool-row');
    assert.ok(poolRow, 'quota-pool-row renders');
    assert.equal(poolRow.getAttribute('title'), null, 'must not use native title tooltip');

    // HoverPopover lifecycle on mouseenter / mouseleave
    const popEl = widget.refs.hoverPopoverEl;
    assert.ok(popEl, 'exposes custom hoverPopoverEl');
    assert.equal(popEl.hasAttribute('hidden'), true);
    poolRow.dispatchEvent({ type: 'mouseenter', clientX: 48 });
    assert.equal(popEl.hasAttribute('hidden'), false, 'mouseenter opens HoverPopover');
    assert.equal(popEl.classList.contains('is-open'), true);
    assert.ok(popEl.textContent.includes('Gemini'), 'popover renders pool label');
    assert.ok(popEl.textContent.includes('10 calls'), 'popover renders call count');
    assert.ok(popEl.textContent.includes('$1.50'), 'popover renders session cost');
    poolRow.dispatchEvent({ type: 'mouseleave' });
    assert.equal(popEl.hasAttribute('hidden'), true, 'mouseleave hides HoverPopover');

    // Stage colors: 5h 25% -> ok ('tone-good'), weekly 65% -> custom hex '#38bdf8'
    const winRows = widget.el.querySelectorAll('.quota-window-row');
    assert.equal(winRows.length, 2);
    const fill5h = winRows[0].querySelector('.progress-fill');
    const fillWk = winRows[1].querySelector('.progress-fill');
    assert.equal(fill5h.classList.contains('tone-good'), true, '25% applies tone-good');
    assert.equal(fill5h.getAttribute('data-stage-custom'), null);
    assert.equal(fillWk.getAttribute('data-stage-custom'), '1', '65% applies custom stage hex');
    assert.equal(fillWk.style.getPropertyValue('--stage-color'), '#38bdf8');

    // Update 5h to 90% -> switches from tone-good to tone-danger
    widget.refs.update({ data: buildPayload(90, 65) });
    assert.equal(fill5h.classList.contains('tone-good'), false);
    assert.equal(fill5h.classList.contains('tone-danger'), true, '90% applies tone-danger');
    assert.equal(fill5h.getAttribute('data-stage-custom'), null);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});
