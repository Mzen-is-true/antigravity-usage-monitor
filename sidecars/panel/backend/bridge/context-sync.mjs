/** @fileoverview 主窗口/Swarm 上下文规则与宿主语言同步和采集。 */

import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { getRegisteredRemoteEndpoint } from '../upstream/endpoints.mjs';
import { lsRuntimeEndpoint } from '../core/environment.mjs';
import { callLsRpc, getContextModelCatalog } from '../upstream/rpc.mjs';
import { createContextWindowSyncExpression, getContextWindowModels, resolveContextWindowRules } from '../settings/schema.mjs';
import {
  createHostI18nApplyExpression,
  createHostI18nCollectExpression,
  createHostI18nDisposeExpression,
  createHostI18nHeartbeatExpression,
} from '../host-i18n/runtime-translator.mjs';

function collectHostI18nTargetWsUrls(
    mainTargets,
    hostI18nExtraWsUrls = [],
    { skipDisabledOverlay = false, appliedWsUrls = null, skippedOut = null } = {}
  ) {
    const urls = new Set();
    for (const target of mainTargets) {
      if (target.isIdeWorkbench) continue;
      const wsUrl = String(target.webSocketDebuggerUrl || '').trim();
      if (wsUrl) urls.add(wsUrl);
    }
    for (const target of mainTargets) {
      if (!Array.isArray(target?.ideChatTargets)) continue;
      for (const ct of target.ideChatTargets) {
        const chatUrl = String(ct?.webSocketDebuggerUrl || '').trim();
        if (!chatUrl) continue;
        if (skipDisabledOverlay && target.skipOverlayInjection) {
          if (appliedWsUrls?.has?.(chatUrl)) {
            skippedOut?.add?.(chatUrl);
          }
        } else {
          urls.add(chatUrl);
        }
      }
    }
    for (const extraUrl of hostI18nExtraWsUrls) {
      const wsUrl = String(extraUrl || '').trim();
      if (wsUrl) urls.add(wsUrl);
    }
    return urls;
  }

export function createWindowContextSync({
  contextState,
  hostI18nState,
  appliedContextWindowWsUrls,
  appliedHostI18nWsUrls,
  cachedBackendCtxModelsByEndpoint,
  resolveLocalContextRulesFn,
  activeCloudCodeProxy,
  evaluateOnTarget,
  findActiveDevToolsPorts,
  collectAllMainWindowTargets,
}) {
  async function resolveFallbackRulesForEndpoint(endpointId, contextWindows) {
    if (!contextWindows || !Object.keys(contextWindows).length) {
      return { verified: false, rules: {}, catalog: null };
    }
    const epObj =
      endpointId && endpointId !== LOCAL_ENDPOINT_ID
        ? getRegisteredRemoteEndpoint(endpointId)
        : null;
    if (!epObj && typeof resolveLocalContextRulesFn === 'function') {
      try {
        const custom = await resolveLocalContextRulesFn(contextWindows);
        if (custom && typeof custom === 'object') {
          return {
            verified: custom.verified !== false,
            rules: custom.rules && typeof custom.rules === 'object' ? custom.rules : {},
            catalog: custom.catalog || null,
          };
        }
      } catch {
        return { verified: false, rules: {}, catalog: null };
      }
    }
    if (!epObj && (!lsRuntimeEndpoint.baseUrl || lsRuntimeEndpoint.addr === 'test.invalid')) {
      return { verified: false, rules: {}, catalog: null };
    }
    const cacheKey = epObj ? epObj.id : LOCAL_ENDPOINT_ID;
    let cached = cachedBackendCtxModelsByEndpoint.get(cacheKey) || {
      expiresAt: 0,
      verified: false,
      models: [],
      catalog: null,
    };
    if (Date.now() >= cached.expiresAt) {
      try {
        const [stRes, cat] = await Promise.all([
          callLsRpc('GetUserStatus', {}, 2000, epObj),
          getContextModelCatalog(epObj),
        ]);
        const cfgs = stRes?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
        if (Array.isArray(cfgs)) {
          cached = {
            expiresAt: Date.now() + 10_000,
            verified: true,
            models: getContextWindowModels(cfgs, cat),
            catalog: cat || null,
          };
          cachedBackendCtxModelsByEndpoint.delete(cacheKey);
          if (cachedBackendCtxModelsByEndpoint.size >= 16) {
            const oldestKey = cachedBackendCtxModelsByEndpoint.keys().next().value;
            if (oldestKey !== undefined) cachedBackendCtxModelsByEndpoint.delete(oldestKey);
          }
          cachedBackendCtxModelsByEndpoint.set(cacheKey, cached);
        }
      } catch {
        // 忽略瞬态 LS 查询失败，保留上次缓存或交由调用方回退
      }
    }
    if (cached.verified) {
      return {
        verified: true,
        rules:
          cached.models.length > 0 ? resolveContextWindowRules(cached.models, contextWindows) : {},
        catalog: cached.catalog || null,
      };
    }
    return { verified: false, rules: {}, catalog: null };
  }

  async function syncContextWindows({ targets, needsAnyCdpContext, needsMainCdpContext, needsCloudCodeProxy, ctxMainEnabled, preResolvedLocalCtx, contextWindows }) {
      const localFallbackRes = needsAnyCdpContext
        ? preResolvedLocalCtx ||
          (await resolveFallbackRulesForEndpoint(LOCAL_ENDPOINT_ID, contextWindows))
        : { verified: false, rules: {}, catalog: null };
      const localFallbackRules = localFallbackRes.rules;
      const pinMainBackToDefaults = needsCloudCodeProxy && !ctxMainEnabled;
      const pinBackRules = {};
      if (pinMainBackToDefaults) {
        const upstreamDefaults = activeCloudCodeProxy?.getUpstreamDefaults?.() || {};
        for (const modelId of Object.keys(localFallbackRules)) {
          const defaultLimit = Number(upstreamDefaults[modelId]);
          if (Number.isSafeInteger(defaultLimit) && defaultLimit > 0) {
            pinBackRules[modelId] = defaultLimit;
          }
        }
      }

      const remoteFallbackRulesById = new Map();
      const uniqueRemoteIds = new Set(
        targets
          .filter((t) => t.isRemoteEndpoint && t.endpointId)
          .map((t) => t.endpointId)
      );
      for (const cachedKey of Array.from(cachedBackendCtxModelsByEndpoint.keys())) {
        if (cachedKey !== LOCAL_ENDPOINT_ID && !getRegisteredRemoteEndpoint(cachedKey)) {
          cachedBackendCtxModelsByEndpoint.delete(cachedKey);
        }
      }
      if (needsMainCdpContext) {
        await Promise.allSettled(
          Array.from(uniqueRemoteIds).map(async (epId) => {
            const res = await resolveFallbackRulesForEndpoint(epId, contextWindows);
            // 仅在远端未能验证模型目录时安全回退本机规则；远端已验证但返回空规则时绝不套用本机高配规则
            remoteFallbackRulesById.set(epId, res.verified ? res.rules : localFallbackRules);
          })
        );
      }

      const ctxEvalTasks = [];
      const seenCtxUrls = new Set();
      for (const target of targets) {
        if (target.isIdeWorkbench) continue;
        const wsUrl = String(target.webSocketDebuggerUrl || '').trim();
        if (!wsUrl || seenCtxUrls.has(wsUrl)) continue;
        seenCtxUrls.add(wsUrl);
        let expr;
        if (!needsAnyCdpContext) {
          expr = createContextWindowSyncExpression({}, contextState.contextWindowBootId, {}, true, null);
        } else if (pinMainBackToDefaults) {
          // 仅启用子代理与蜂群时：本地主窗口显式回填上游默认上限把主代理钉回默认；远端主窗口不注入覆盖
          expr = target.isRemoteEndpoint
            ? createContextWindowSyncExpression({}, contextState.contextWindowBootId, {}, true, null)
            : createContextWindowSyncExpression(
                contextWindows,
                contextState.contextWindowBootId,
                pinBackRules,
                true,
                pinBackRules
              );
        } else {
          const epFallback =
            target.isRemoteEndpoint && target.endpointId
              ? remoteFallbackRulesById.get(target.endpointId) || localFallbackRules
              : localFallbackRules;
          expr = createContextWindowSyncExpression(
            contextWindows,
            contextState.contextWindowBootId,
            epFallback,
            true,
            null
          );
        }
        ctxEvalTasks.push(evaluateOnTarget(wsUrl, expr));
        if (needsAnyCdpContext) {
          appliedContextWindowWsUrls.add(wsUrl);
        } else {
          appliedContextWindowWsUrls.delete(wsUrl);
        }
      }
      for (const target of targets) {
        if (!Array.isArray(target?.ideChatTargets)) continue;
        for (const chatTarget of target.ideChatTargets) {
          const chatUrl = String(chatTarget?.webSocketDebuggerUrl || '').trim();
          if (!chatUrl || seenCtxUrls.has(chatUrl)) continue;
          seenCtxUrls.add(chatUrl);
          if (needsAnyCdpContext && target.skipOverlayInjection) {
            if (appliedContextWindowWsUrls.has(chatUrl)) {
              const clearExpr = createContextWindowSyncExpression(
                {},
                contextState.contextWindowBootId,
                {},
                false,
                null
              );
              ctxEvalTasks.push(evaluateOnTarget(chatUrl, clearExpr));
              appliedContextWindowWsUrls.delete(chatUrl);
            }
            continue;
          }
          const isRemoteChat = Boolean(chatTarget.isRemoteEndpoint && chatTarget.endpointId);
          const ideChatExpr = !needsAnyCdpContext
            ? createContextWindowSyncExpression({}, contextState.contextWindowBootId, {}, false, null)
            : pinMainBackToDefaults
              ? isRemoteChat
                ? createContextWindowSyncExpression({}, contextState.contextWindowBootId, {}, false, null)
                : createContextWindowSyncExpression(
                    contextWindows,
                    contextState.contextWindowBootId,
                    pinBackRules,
                    false,
                    pinBackRules
                  )
              : createContextWindowSyncExpression(
                  contextWindows,
                  contextState.contextWindowBootId,
                  isRemoteChat
                    ? remoteFallbackRulesById.get(chatTarget.endpointId) || localFallbackRules
                    : localFallbackRules,
                  false,
                  null
                );
          ctxEvalTasks.push(evaluateOnTarget(chatUrl, ideChatExpr));
          if (needsAnyCdpContext) {
            appliedContextWindowWsUrls.add(chatUrl);
          } else {
            appliedContextWindowWsUrls.delete(chatUrl);
          }
        }
      }
      await Promise.allSettled(ctxEvalTasks);
      if (!needsAnyCdpContext) {
        appliedContextWindowWsUrls.clear();
      } else {
        for (const ws of Array.from(appliedContextWindowWsUrls)) {
          if (!seenCtxUrls.has(ws)) appliedContextWindowWsUrls.delete(ws);
        }
      }
      contextState.hadContextWindows = needsAnyCdpContext;

  }

  async function syncHostI18n({ targets, hostI18nExtraWsUrls, needsHostI18n, hostI18nDesc }) {
      const skippedHostI18nChatUrls = new Set();
      const hostI18nWsUrls = collectHostI18nTargetWsUrls(targets, hostI18nExtraWsUrls, {
        skipDisabledOverlay: needsHostI18n,
        appliedWsUrls: appliedHostI18nWsUrls,
        skippedOut: skippedHostI18nChatUrls,
      });

      if (!needsHostI18n) {
        const disposeHostI18nExpr = createHostI18nDisposeExpression();
        await Promise.allSettled(
          Array.from(hostI18nWsUrls).map((wsUrl) => evaluateOnTarget(wsUrl, disposeHostI18nExpr))
        );
        appliedHostI18nWsUrls.clear();
        hostI18nState.hadHostI18n = false;
        hostI18nState.lastHostI18nAppliedCount = 0;
        hostI18nState.cachedHostI18nApply = { revision: '', bootId: '', expr: '' };
      } else {
        const disposeTasks = [];
        if (skippedHostI18nChatUrls.size > 0) {
          const disposeHostI18nExpr = createHostI18nDisposeExpression();
          for (const wsUrl of skippedHostI18nChatUrls) {
            disposeTasks.push(evaluateOnTarget(wsUrl, disposeHostI18nExpr));
            appliedHostI18nWsUrls.delete(wsUrl);
          }
        }
        const heartbeatExpr = createHostI18nHeartbeatExpression(
          hostI18nState.hostI18nBootId,
          hostI18nDesc.revision
        );
        let appliedTargets = 0;
        await Promise.allSettled([
          ...disposeTasks,
          ...Array.from(hostI18nWsUrls).map(async (wsUrl) => {
            try {
              const hbRes = await evaluateOnTarget(wsUrl, heartbeatExpr, 1800);
              const hbVal = hbRes?.result?.result?.value;
              if (hbVal?.alive === true && hbVal?.needsApply === false) {
                appliedHostI18nWsUrls.add(wsUrl);
                appliedTargets += 1;
                return;
              }
            } catch {
              // 心跳异常时回退完整注入
            }
            if (
              !hostI18nState.cachedHostI18nApply.expr ||
              hostI18nState.cachedHostI18nApply.revision !== hostI18nDesc.revision ||
              hostI18nState.cachedHostI18nApply.bootId !== hostI18nState.hostI18nBootId
            ) {
              const payload = hostI18nDesc.getPayload();
              hostI18nState.cachedHostI18nApply = {
                revision: hostI18nDesc.revision,
                bootId: hostI18nState.hostI18nBootId,
                expr: createHostI18nApplyExpression(payload, hostI18nState.hostI18nBootId),
              };
            }
            const applyRes = await evaluateOnTarget(wsUrl, hostI18nState.cachedHostI18nApply.expr, 8000);
            if (applyRes?.result?.result?.value?.applied) {
              appliedHostI18nWsUrls.add(wsUrl);
              appliedTargets += 1;
            }
          }),
        ]);
        for (const ws of Array.from(appliedHostI18nWsUrls)) {
          if (!hostI18nWsUrls.has(ws)) appliedHostI18nWsUrls.delete(ws);
        }
        hostI18nState.hadHostI18n = true;
        hostI18nState.lastHostI18nAppliedCount = appliedTargets;
      }

  }

  async function collectHostI18nUntranslatedFromTargets() {
    const cdpPorts = findActiveDevToolsPorts();
    if (!cdpPorts.length) {
      return { targets: 0, items: [] };
    }
    const { targets, hostI18nExtraWsUrls } = await collectAllMainWindowTargets(cdpPorts).catch(
      () => ({ targets: [], hostI18nExtraWsUrls: [] })
    );
    const wsUrls = collectHostI18nTargetWsUrls(targets, hostI18nExtraWsUrls);
    if (wsUrls.size === 0) {
      return { targets: 0, items: [] };
    }
    const collectExpr = createHostI18nCollectExpression();
    const settled = await Promise.allSettled(
      Array.from(wsUrls).map((wsUrl) => evaluateOnTarget(wsUrl, collectExpr, 3500))
    );
    const mergedCounts = new Map();
    const mergedKinds = new Map();
    let scannedTargets = 0;
    for (const res of settled) {
      if (res.status !== 'fulfilled') continue;
      const val = res.value?.result?.result?.value;
      if (!val || !Array.isArray(val.items)) continue;
      scannedTargets += 1;
      for (const item of val.items) {
        const text = String(item?.text || '').trim();
        if (!text) continue;
        mergedCounts.set(text, (mergedCounts.get(text) || 0) + (Number(item?.count || 1) || 1));
        if (!mergedKinds.has(text)) mergedKinds.set(text, String(item?.kind || 'text'));
      }
    }
    const items = Array.from(mergedCounts.entries())
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, 200)
      .map(([text, count]) => ({ text, kind: mergedKinds.get(text) || 'text', count }));
    return { targets: scannedTargets, items };
  }

  return { resolveFallbackRulesForEndpoint, syncContextWindows, syncHostI18n, collectHostI18nUntranslatedFromTargets };
}
