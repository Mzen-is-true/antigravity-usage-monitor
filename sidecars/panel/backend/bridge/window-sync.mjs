/** @fileoverview 按原顺序执行桥接同步阶段；复用控制器状态和原集合引用。 */

import {
  isContextWindowFeatureActive,
  normalizeAutoConfigureLaunch,
  normalizeEnableRemoteSshTelemetry,
  normalizeVsCodeMountMode,
  normalizeWindowMountMode,
} from '../settings/schema.mjs';
import { loadJson } from '../storage/cache/json-files.mjs';
import { recordLiveCdpHostTheme } from '../host/theme-store.mjs';
import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { ensureVsCodeRemoteDebuggingArgv } from '../launcher/ide-argv.mjs';
import {
  LOOPBACK_HUB_ORIGIN_RE,
  classifyDesktopPorts,
  classifyWindowTargetEndpoint,
  collectAllChatDebuggerUrls,
  pickPrimaryIdeChatTarget,
  probeTargetMetadata,
  readDesktopSshWindowsMetadata,
  resolveDevToolsPortCandidates,
} from './targets.mjs';
import { pruneStaleRemoteEndpoints } from '../upstream/endpoints.mjs';
import {
  buildDesktopClassifyExpression,
  buildHostThemeProbeSnippet,
  buildIdeClassifyExpression,
  buildOverlayDisposeExpression,
  buildRemoteChatClassifyExpression,
} from './page-scripts.mjs';
import { lsRuntimeEndpoint } from '../core/environment.mjs';
import { registerClassifiedEndpoints } from './window-rpc.mjs';
import { normalizeHostThemeSnapshot } from '../../shared/host-theme.mjs';
import { createWindowOverlayDisposer, createWindowOverlayPass } from './overlay-sync.mjs';

export function createWindowSyncRunner({
  lifecycleState,
  bridgeHttpState,
  attachmentState,
  launcherState,
  contextState,
  hostI18nState,
  themeState,
  leaseState,
  injectedChatFrameWsUrls,
  rememberedVsCodePortFiles,
  appliedContextWindowWsUrls,
  appliedHostI18nWsUrls,
  targetInjectBackoffMap,
  targetClassifyCache,
  INJECT_BACKOFF_STEPS_MS,
  getBundleVersionFn,
  bootBundleVersion,
  onVersionDrift,
  getSettingsFn,
  getHostI18nDescriptorFn,
  localVsCodeSupportCache,
  env,
  platform,
  homeDir,
  leaseFilePath,
  isPidAlive,
  canPreemptExternalLeader,
  readMacWrapperSnapshot,
  resolveEffectiveReadOnlyShortcuts,
  canRelaunch,
  touchSelfPeerInLease,
  computeLeaseSignature,
  saveLeaseWithPeers,
  activeCloudCodeProxy,
  resolveFallbackRulesForEndpoint,
  ideSshCoordinator,
  autoConfigureIdeArgv,
  provisionHostLaunchersOnce,
  launcherRecheckIntervalMs,
  portProber,
  overlayHeartbeatGraceMs,
  activeTransientMissTolerance,
  updateBridgeStatus,
  resolvePreferredTargetProduct,
  collectAllMainWindowTargets,
  evaluateOnTarget,
  getLocalHubPortsFn,
  ideRemoteSshOptions,
  syncAllWindows,
  syncContextWindows,
  syncHostI18n,
  ensureBridgeServer,
  cdpTimeoutMs,
  evaluateScriptOnTarget,
  invokeApiHandler,
  executeRpcBatch,
  deliverRpcResultsToTarget,
  readAssetFn,
}) {
  async function runSyncInternal({ forceReinject = false } = {}) {
    if (lifecycleState.stopped || lifecycleState.stopping) return { ok: false, reason: 'stopped' };
    const bundleVersion = String(getBundleVersionFn() || '');
    if (bootBundleVersion && bundleVersion && bundleVersion !== String(bootBundleVersion)) {
      onVersionDrift?.();
      return { ok: false, reason: 'version_drift_restarting', injected: 0 };
    }

    function resolveWindowSyncSettings() {
    const curSettings = getSettingsFn() || {};
    const mountMode = normalizeWindowMountMode(
      curSettings.windowMountMode,
      curSettings.enableWindowOverlay
    );
    const vsCodeMountMode = normalizeVsCodeMountMode(curSettings.vsCodeMountMode);
    const enabled = Boolean(curSettings.enableWindowOverlay !== false && mountMode !== 'sidebar');
    const remoteSshEnabled = normalizeEnableRemoteSshTelemetry(
      curSettings.enableRemoteSshTelemetry
    );
    const localVsCodeSupport = localVsCodeSupportCache.getSnapshot({
      env,
      platform,
      homeDir,
      enableRemoteSsh: remoteSshEnabled,
    });
    const hasPendingVsCodeCleanup = Boolean(
      rememberedVsCodePortFiles.size > 0 &&
        (attachmentState.hadInjectedTargets ||
          injectedChatFrameWsUrls.size > 0 ||
          attachmentState.hadRouteWatchers ||
          appliedContextWindowWsUrls.size > 0 ||
          appliedHostI18nWsUrls.size > 0)
    );
    const contextWindowAllowed = isContextWindowFeatureActive(curSettings);
    const contextWindows = contextWindowAllowed ? curSettings.modelContextWindows || {} : {};
    const hasContextWindows = Object.keys(contextWindows).length > 0;
    const ctxMainEnabled = contextWindowAllowed && curSettings.contextWindowMainEnabled !== false;
    const ctxSwarmEnabled = contextWindowAllowed && curSettings.contextWindowSwarmEnabled === true;
    const needsMainCdpContext = hasContextWindows && ctxMainEnabled;
    const needsCloudCodeProxy = hasContextWindows && ctxSwarmEnabled;
    const needsAnyCdpContext = hasContextWindows && (ctxMainEnabled || ctxSwarmEnabled);
    const hostI18nDesc =
      typeof getHostI18nDescriptorFn === 'function' ? getHostI18nDescriptorFn() : null;
    const needsHostI18n = Boolean(
      hostI18nDesc?.active &&
        hostI18nDesc?.revision &&
        typeof hostI18nDesc?.getPayload === 'function'
    );
    const antigravityNeedsCdp = Boolean(enabled || needsMainCdpContext || needsHostI18n);


      return { curSettings, mountMode, vsCodeMountMode, enabled, remoteSshEnabled, localVsCodeSupport, hasPendingVsCodeCleanup, contextWindows, ctxMainEnabled, needsMainCdpContext, needsCloudCodeProxy, needsAnyCdpContext, hostI18nDesc, needsHostI18n, antigravityNeedsCdp };
    }
    const {
      curSettings,
      mountMode,
      vsCodeMountMode,
      enabled,
      remoteSshEnabled,
      localVsCodeSupport,
      hasPendingVsCodeCleanup,
      contextWindows,
      ctxMainEnabled,
      needsMainCdpContext,
      needsCloudCodeProxy,
      needsAnyCdpContext,
      hostI18nDesc,
      needsHostI18n,
      antigravityNeedsCdp,
    } = resolveWindowSyncSettings();

    let leasedBySelf = false;
    let currentLease = null;
    function coordinateLeaderLease() {
    if (
      (enabled ||
        localVsCodeSupport.hasAnySupport ||
        hasPendingVsCodeCleanup ||
        needsAnyCdpContext ||
        needsCloudCodeProxy ||
        needsHostI18n) &&
      leaseFilePath &&
      !forceReinject
    ) {
      const lease = loadJson(leaseFilePath, null);
      currentLease = lease;
      const leasePid = Number(lease?.pid || 0);
      const leaseAgeMs = Date.now() - Number(lease?.updatedAtMs || 0);
      if (leasePid > 0 && leasePid !== process.pid && leaseAgeMs >= 0 && leaseAgeMs < 9000 && isPidAlive(leasePid)) {
        const leaseVerNum = Number(lease?.bundleVersion) || 0;
        const myVerNum = Number(bundleVersion) || 0;
        if (leaseVerNum > myVerNum) {
          onVersionDrift?.();
          return { ok: false, enabled: true, reason: 'older_than_leader', injected: 0 };
        }
        if (
          (leaseVerNum === myVerNum || String(lease?.bundleVersion || '') === bundleVersion) &&
          !canPreemptExternalLeader(lease)
        ) {
          const hasLeaseConfiguredFlag =
            typeof lease?.launcherConfigured === 'boolean' ||
            typeof lease?.argvConfigured === 'boolean';
          const mergedConfigured = hasLeaseConfiguredFlag
            ? Boolean(lease?.launcherConfigured || lease?.argvConfigured)
            : Boolean(launcherState.launcherConfigured || launcherState.argvConfigured);
          const macFollowerSnap = readMacWrapperSnapshot();
          leaseState.lastBridgeStatus = {
            state: String(lease?.syncState || 'active'),
            enabled: Boolean(enabled),
            aliveCount: Number(lease?.aliveCount || 0),
            targets: Number(lease?.targets || 0),
            argvUpdatedThisBoot:
              typeof lease?.argvUpdatedThisBoot === 'boolean'
                ? lease.argvUpdatedThisBoot
                : Boolean(launcherState.argvUpdatedThisBoot),
            argvConfigured: mergedConfigured,
            launcherConfigured: mergedConfigured,
            hasReadOnlyShortcuts:
              typeof lease?.hasReadOnlyShortcuts === 'boolean'
                ? lease.hasReadOnlyShortcuts
                : Boolean(resolveEffectiveReadOnlyShortcuts()),
            stalePortDetected:
              typeof lease?.stalePortDetected === 'boolean'
                ? lease.stalePortDetected
                : Boolean(launcherState.lastStalePortDetected),
            targetProduct: String(lease?.targetProduct || launcherState.lastTargetProduct || 'auto'),
            macWrapperExists: macFollowerSnap.exists,
            macDesktopWrapperExists: macFollowerSnap.desktopExists,
            macIdeWrapperExists: macFollowerSnap.ideExists,
            macWrapperPaths: macFollowerSnap.paths,
            canRelaunch: Boolean(lease?.canRelaunch ?? canRelaunch),
            updatedAtMs: Date.now(),
          };
          if (lease?.hostTheme) {
            const hydratedTheme = recordLiveCdpHostTheme(lease.hostTheme, { persist: false });
            if (hydratedTheme) themeState.lastDetectedHostTheme = hydratedTheme;
          }
          touchSelfPeerInLease();
          return { ok: true, enabled: true, reason: 'follower_yield', leaderPid: leasePid, injected: 0 };
        }
      }
      leasedBySelf = true;
      const mergedLauncherConfigured = Boolean(launcherState.argvConfigured || launcherState.launcherConfigured);
      const effectiveTopReadOnly = resolveEffectiveReadOnlyShortcuts();
      const topLeaseStatus = {
        state: leaseState.lastBridgeStatus.state,
        aliveCount: leaseState.lastBridgeStatus.aliveCount,
        targets: leaseState.lastBridgeStatus.targets,
        argvUpdatedThisBoot: Boolean(launcherState.argvUpdatedThisBoot),
        launcherConfigured: mergedLauncherConfigured,
        hasReadOnlyShortcuts: Boolean(effectiveTopReadOnly),
        stalePortDetected: Boolean(launcherState.lastStalePortDetected),
        targetProduct: launcherState.lastTargetProduct || 'auto',
        canRelaunch: Boolean(canRelaunch),
      };
      const topSig = computeLeaseSignature(topLeaseStatus, themeState.lastDetectedHostTheme);
      if (
        leasePid !== process.pid ||
        leaseAgeMs >= 3500 ||
        topSig !== leaseState.lastPersistedLeaseSig ||
        !leaseState.lastPersistedLeaseSig
      ) {
        leaseState.lastPersistedLeaseSig = topSig;
        saveLeaseWithPeers(
          {
            pid: process.pid,
            bundleVersion,
            bridgePort: bridgeHttpState.bridgePort > 0 ? bridgeHttpState.bridgePort : Number(lease?.bridgePort || 0) || undefined,
            bridgeToken: bridgeHttpState.bridgeToken || String(lease?.bridgeToken || '') || undefined,
            syncState: topLeaseStatus.state,
            aliveCount: topLeaseStatus.aliveCount,
            targets: topLeaseStatus.targets,
            argvUpdatedThisBoot: topLeaseStatus.argvUpdatedThisBoot,
            argvConfigured: mergedLauncherConfigured,
            launcherConfigured: mergedLauncherConfigured,
            hasReadOnlyShortcuts: topLeaseStatus.hasReadOnlyShortcuts,
            stalePortDetected: topLeaseStatus.stalePortDetected,
            targetProduct: topLeaseStatus.targetProduct,
            canRelaunch: topLeaseStatus.canRelaunch,
            ...(themeState.lastDetectedHostTheme ? { hostTheme: themeState.lastDetectedHostTheme } : {}),
            updatedAtMs: Date.now(),
          },
          { baseLease: lease }
        );
      }
    }


    }
    const leaseResult = coordinateLeaderLease();
    if (leaseResult !== undefined) return leaseResult;

    let preResolvedLocalCtx = null;
    if (activeCloudCodeProxy) {
      async function synchronizeCloudCodeProxy() {
      if (needsCloudCodeProxy) {
        preResolvedLocalCtx = await resolveFallbackRulesForEndpoint(
          LOCAL_ENDPOINT_ID,
          contextWindows
        );
        await activeCloudCodeProxy.reconcile({
          enabled: true,
          rulesByModelId: preResolvedLocalCtx.rules,
          initialCatalogModels: preResolvedLocalCtx.catalog,
        });
      } else {
        await activeCloudCodeProxy.reconcile({ enabled: false, rulesByModelId: {} });
      }

      }
      await synchronizeCloudCodeProxy();
    }

    const userAutoLaunch = normalizeAutoConfigureLaunch(curSettings.autoConfigureLaunch);
    function reconcileLauncherSettings() {
    if (!remoteSshEnabled) {
      ideSshCoordinator.disposeAll();
    }
    const transitionedAutoLaunchOff = launcherState.lastObservedUserAutoLaunch === true && !userAutoLaunch;
    launcherState.lastObservedUserAutoLaunch = userAutoLaunch;
    if (
      autoConfigureIdeArgv &&
      !userAutoLaunch &&
      (transitionedAutoLaunchOff || launcherState.managedLaunchersActive) &&
      !launcherState.hostLauncherPromise
    ) {
      void provisionHostLaunchersOnce({ fastCheckIfActive: false, targetEnabled: false }).catch(
        () => {}
      );
    }
    if (autoConfigureIdeArgv) {
      if (
        (!userAutoLaunch || !localVsCodeSupport.hasAnySupport) &&
        (transitionedAutoLaunchOff || launcherState.vsCodeLauncherProvisioned || launcherState.lastVsCodeLauncherProvisionAtMs > 0)
      ) {
        ensureVsCodeRemoteDebuggingArgv({
          env,
          homeDir,
          enabled: false,
          enableRemoteSsh: false,
          platform,
        });
        launcherState.vsCodeLauncherProvisioned = false;
        launcherState.lastVsCodeLauncherProvisionAtMs = 0;
      } else if (
        userAutoLaunch &&
        localVsCodeSupport.hasAnySupport &&
        (launcherState.lastVsCodeLauncherProvisionAtMs === 0 ||
          Date.now() - launcherState.lastVsCodeLauncherProvisionAtMs >= launcherRecheckIntervalMs)
      ) {
        const vsArgvRes = ensureVsCodeRemoteDebuggingArgv({
          env,
          homeDir,
          enabled: true,
          enableRemoteSsh: remoteSshEnabled,
          stripUnsupported: launcherState.vsCodeLauncherProvisioned,
          platform,
        });
        if (vsArgvRes?.updated || vsArgvRes?.alreadyConfigured) {
          launcherState.vsCodeLauncherProvisioned = true;
        }
        launcherState.lastVsCodeLauncherProvisionAtMs = Date.now();
      }
    }

    }
    reconcileLauncherSettings();

    const shouldCheckLaunchers =
      antigravityNeedsCdp &&
      autoConfigureIdeArgv &&
      userAutoLaunch &&
      (launcherState.lastLauncherProvisionAtMs === 0 ||
        Date.now() - launcherState.lastLauncherProvisionAtMs >= launcherRecheckIntervalMs);
    const isInitialLauncherPass = launcherState.lastLauncherProvisionAtMs === 0;

    async function discoverActiveDevToolsTargets() {
    const antigravityPortFiles = resolveDevToolsPortCandidates(env, platform, homeDir);
    const effectiveVsCodePortFiles = Array.from(
      new Set([
        ...localVsCodeSupport.portCandidates,
        ...(hasPendingVsCodeCleanup ? rememberedVsCodePortFiles : []),
      ])
    );
    const candidatePortFiles = [...antigravityPortFiles, ...effectiveVsCodePortFiles];
    const probeReport = await portProber.probeActiveDevToolsPorts({
      candidateFiles: candidatePortFiles,
      explicitPortsRaw: String(env?.ANTIGRAVITY_DEVTOOLS_PORT || '').trim(),
    });
    const antigravityStaleFiles = (
      Array.isArray(probeReport.staleFiles) ? probeReport.staleFiles : []
    ).filter((f) => f?.product !== 'vscode');
    const antigravityTransientFiles = (
      Array.isArray(probeReport.transientTimeoutFiles) ? probeReport.transientTimeoutFiles : []
    ).filter((f) => f?.product !== 'vscode');
    const antigravityStaleDetected = antigravityStaleFiles.length > 0;
    const vsCodeLivePortsSet = new Set(
      Array.isArray(probeReport.vsCodeLivePorts) ? probeReport.vsCodeLivePorts : []
    );
    const hadDeadAntigravityPort = Boolean(
      antigravityStaleDetected ||
        antigravityTransientFiles.length > 0 ||
        probeReport.explicitPortUnreachable
    );
    const isHardPortFailureReason = (reason) =>
      reason === 'ECONNREFUSED' ||
      reason === 'browser_ws_path_mismatch' ||
      reason === 'not_devtools_endpoint' ||
      reason === 'missing_browser_ws_url' ||
      reason === 'invalid_version_payload';
    const tryHoldActiveOnTransientCdpMiss = ({ hardRefusal = false } = {}) => {
      if (!(antigravityNeedsCdp || localVsCodeSupport.hasAnySupport)) {
        return false;
      }
      if (hardRefusal) return false;
      const nowMs = Date.now();
      const hasRecentOverlayHeartbeat =
        bridgeHttpState.lastBridgeHttpActivityMs > 0 && nowMs - bridgeHttpState.lastBridgeHttpActivityMs < overlayHeartbeatGraceMs;
      const wasActive =
        leaseState.lastBridgeStatus.state === 'active' && Number(leaseState.lastBridgeStatus.aliveCount || 0) > 0;
      if (!wasActive && !hasRecentOverlayHeartbeat) return false;
      attachmentState.consecutiveActiveCdpMisses += 1;
      if (!hasRecentOverlayHeartbeat && attachmentState.consecutiveActiveCdpMisses > activeTransientMissTolerance) {
        return false;
      }
      updateBridgeStatus('active', {
        enabled: Boolean(enabled || localVsCodeSupport.hasAnySupport),
        aliveCount: Math.max(1, Number(leaseState.lastBridgeStatus.aliveCount || 0)),
        targets: Math.max(1, Number(leaseState.lastBridgeStatus.targets || 0)),
        leasedBySelf,
        bundleVersion,
        prevLease: currentLease,
      });
      return true;
    };

    const cdpPorts = probeReport.livePorts;

      return { antigravityPortFiles, probeReport, antigravityStaleFiles, antigravityTransientFiles, antigravityStaleDetected, vsCodeLivePortsSet, hadDeadAntigravityPort, isHardPortFailureReason, tryHoldActiveOnTransientCdpMiss, cdpPorts };
    }
    const {
      antigravityPortFiles,
      probeReport,
      antigravityStaleFiles,
      antigravityTransientFiles,
      antigravityStaleDetected,
      vsCodeLivePortsSet,
      hadDeadAntigravityPort,
      isHardPortFailureReason,
      tryHoldActiveOnTransientCdpMiss,
      cdpPorts,
    } = await discoverActiveDevToolsTargets();

    if (!cdpPorts.length) {
      const hasTransientTimeout =
        antigravityTransientFiles.length > 0 ||
        antigravityStaleFiles.some((f) => f?.reason === 'PROBE_TIMEOUT');
      const hardRefusal =
        !hasTransientTimeout &&
        (antigravityStaleFiles.length === 0 ||
          antigravityStaleFiles.every((f) => isHardPortFailureReason(f?.reason)));
      if (tryHoldActiveOnTransientCdpMiss({ hardRefusal })) {
        return {
          ok: false,
          enabled,
          reason: 'cdp_transient_busy',
          transientHeld: true,
          stalePortDetected: launcherState.lastStalePortDetected,
          injected: 0,
        };
      }
      launcherState.lastStalePortDetected = Boolean(antigravityStaleDetected || hasTransientTimeout);
      launcherState.lastTargetProduct = resolvePreferredTargetProduct(probeReport);
      attachmentState.activeIdeSshHostKeys = new Set();
      attachmentState.activeOverlayWsUrls?.clear();
      pruneStaleRemoteEndpoints(new Set());
      ideSshCoordinator.pruneInactiveHosts(attachmentState.activeIdeSshHostKeys);
      for (const p of Array.from(rememberedVsCodePortFiles)) {
        if (!localVsCodeSupport.portCandidates.includes(p)) rememberedVsCodePortFiles.delete(p);
      }
      const provPending = shouldCheckLaunchers
        ? provisionHostLaunchersOnce({ fastCheckIfActive: !isInitialLauncherPass })
        : launcherState.hostLauncherPromise;
      if (provPending) {
        await provPending.catch(() => {});
      }
      const emptyReason = hadDeadAntigravityPort ? 'cdp_unreachable' : 'no_devtools_port';
      updateBridgeStatus(
        antigravityNeedsCdp ? emptyReason : 'disabled',
        {
          enabled,
          leasedBySelf,
          bundleVersion,
          prevLease: currentLease,
        }
      );
      return {
        ok: false,
        enabled,
        reason: emptyReason,
        stalePortDetected: launcherState.lastStalePortDetected,
        injected: 0,
      };
    }

    launcherState.lastStalePortDetected = Boolean(antigravityStaleDetected);
    launcherState.lastTargetProduct = resolvePreferredTargetProduct(probeReport);
    const { reachableCount, targets, hostI18nExtraWsUrls } = await collectAllMainWindowTargets(
      cdpPorts,
      vsCodeLivePortsSet
    );
    if (reachableCount === 0) {
      if (tryHoldActiveOnTransientCdpMiss({ hardRefusal: false })) {
        return {
          ok: false,
          enabled,
          reason: 'cdp_transient_busy',
          transientHeld: true,
          injected: 0,
        };
      }
      attachmentState.activeIdeSshHostKeys = new Set();
      attachmentState.activeOverlayWsUrls?.clear();
      pruneStaleRemoteEndpoints(new Set());
      ideSshCoordinator.pruneInactiveHosts(attachmentState.activeIdeSshHostKeys);
      for (const p of Array.from(rememberedVsCodePortFiles)) {
        if (!localVsCodeSupport.portCandidates.includes(p)) rememberedVsCodePortFiles.delete(p);
      }
      const provPending = shouldCheckLaunchers
        ? provisionHostLaunchersOnce({ fastCheckIfActive: !isInitialLauncherPass })
        : launcherState.hostLauncherPromise;
      if (provPending) {
        await provPending.catch(() => {});
      }
      updateBridgeStatus(
        antigravityNeedsCdp ? 'cdp_unreachable' : 'disabled',
        {
          enabled,
          leasedBySelf,
          bundleVersion,
          prevLease: currentLease,
        }
      );
      return { ok: false, enabled, reason: 'cdp_unreachable', injected: 0 };
    }

    const antigravityTargets = targets.filter((t) => !t.isVsCodeHost);
    const antigravityLivePorts = cdpPorts.filter((p) => !vsCodeLivePortsSet.has(p));
    if (shouldCheckLaunchers) {
      if (antigravityTargets.length === 0 && antigravityLivePorts.length === 0) {
        // 仅有 VS Code 调试端口连通、Antigravity Desktop/IDE 尚未接入时，不误走快检，确保桌面端快捷方式自愈及时落盘
        const provPending = provisionHostLaunchersOnce({
          fastCheckIfActive: !isInitialLauncherPass,
        });
        if (provPending) {
          await provPending.catch(() => {});
        }
      } else {
        // 调试端口已正常连通时走纯 Node.js 零子进程快检（<2ms），仅在发现未配参快捷方式时才拉起 PowerShell
        void provisionHostLaunchersOnce({ fastCheckIfActive: true }).catch(() => {});
      }
    }
    if (!targets.length && !hostI18nExtraWsUrls.length) {
      attachmentState.activeIdeSshHostKeys = new Set();
      attachmentState.activeOverlayWsUrls?.clear();
      pruneStaleRemoteEndpoints(new Set());
      ideSshCoordinator.pruneInactiveHosts(attachmentState.activeIdeSshHostKeys);
      const noTargetsState = antigravityNeedsCdp
        ? antigravityLivePorts.length === 0
          ? hadDeadAntigravityPort
            ? 'cdp_unreachable'
            : 'no_devtools_port'
          : 'no_targets'
        : 'disabled';
      updateBridgeStatus(noTargetsState, {
        enabled,
        leasedBySelf,
        bundleVersion,
        prevLease: currentLease,
      });
      return { ok: true, enabled, reason: 'no_targets', injected: 0 };
    }

    const hostThemeProbeExpr = buildHostThemeProbeSnippet();
    const hasAnyVsCodeTarget = targets.some((t) => t.isVsCodeHost);

    if (
      !enabled &&
      !hasAnyVsCodeTarget &&
      !hasPendingVsCodeCleanup &&
      !needsAnyCdpContext &&
      !contextState.hadContextWindows &&
      !needsHostI18n &&
      !hostI18nState.hadHostI18n &&
      !attachmentState.hadInjectedTargets &&
      injectedChatFrameWsUrls.size === 0 &&
      !attachmentState.hadRouteWatchers &&
      !forceReinject
    ) {
      const nowPassiveMs = Date.now();
      const themeTarget = targets.find((t) => !t.isIdeWorkbench && t.webSocketDebuggerUrl) || targets.find((t) => t.webSocketDebuggerUrl);
      if (themeTarget?.webSocketDebuggerUrl && nowPassiveMs - themeState.lastPassiveThemeProbeMs >= 5000) {
        themeState.lastPassiveThemeProbeMs = nowPassiveMs;
        try {
          const themeRes = await evaluateOnTarget(themeTarget.webSocketDebuggerUrl, hostThemeProbeExpr, 1200);
          const recorded = recordLiveCdpHostTheme(themeRes?.result?.result?.value);
          if (recorded) themeState.lastDetectedHostTheme = recorded;
        } catch {
          // 忽略被动只读主题探测超时或断开异常
        }
      }
      attachmentState.activeIdeSshHostKeys = new Set();
      attachmentState.activeOverlayWsUrls?.clear();
      pruneStaleRemoteEndpoints(new Set());
      ideSshCoordinator.pruneInactiveHosts(attachmentState.activeIdeSshHostKeys);
      updateBridgeStatus('disabled', {
        enabled: false,
        targets: targets.length,
        leasedBySelf,
        bundleVersion,
        prevLease: currentLease,
      });
      return { ok: true, enabled: false, removed: 0 };
    }

    const classifyExpr = buildDesktopClassifyExpression(true, hostThemeProbeExpr);
    const classifyRemoteExpr = buildDesktopClassifyExpression(false, hostThemeProbeExpr);

    const ideClassifyExpr = buildIdeClassifyExpression(hostThemeProbeExpr);

    const nowClassifyMs = Date.now();
    const localHubInfo =
      typeof getLocalHubPortsFn === 'function' ? getLocalHubPortsFn() : { allPorts: new Set(), httpsPorts: new Set(), csrfTokens: new Set() };
    const probedByWsUrl = new Map();
    const desktopTargets = targets.filter((t) => !t.isIdeWorkbench && t.webSocketDebuggerUrl);
    const ideTargets = targets.filter((t) => t.isIdeWorkbench && t.webSocketDebuggerUrl);
    const ideChatProbeTargets = new Map();
    const defaultHubPort = Number(LOOPBACK_HUB_ORIGIN_RE.exec(lsRuntimeEndpoint.baseUrl)?.[1]);
    function collectIdeChatProbeTargets() {
    for (const target of ideTargets) {
      const primaryChat = pickPrimaryIdeChatTarget(target);
      const chatWs = String(primaryChat?.webSocketDebuggerUrl || '').trim();
      if (!chatWs) continue;
      const preliminaryCls = classifyWindowTargetEndpoint({
        target,
        probedInfo: null,
        localHubInfo,
        confirmedLocalPorts: null,
        enableRemoteSsh: remoteSshEnabled,
        platform,
      });
      if (preliminaryCls.isRemote && preliminaryCls.isIdeRemoteSsh) {
        ideChatProbeTargets.set(chatWs, primaryChat);
      }
      if (target.isVsCodeHost) {
        for (const chat of target.ideChatTargets) {
          const port = Number(LOOPBACK_HUB_ORIGIN_RE.exec(chat.origin)?.[1]);
          if (chat.webSocketDebuggerUrl && port && port !== defaultHubPort &&
              localHubInfo?.allPorts?.has(port)) {
            ideChatProbeTargets.set(chat.webSocketDebuggerUrl, chat);
          }
        }
      }
    }


    }
    collectIdeChatProbeTargets();

    const remoteChatClassifyExpr = buildRemoteChatClassifyExpression();


    await probeTargetMetadata({
      desktopTargets,
      ideTargets,
      ideChatProbeTargets,
      nowClassifyMs,
      targetClassifyCache,
      localHubInfo,
      probedByWsUrl,
      classifyExpr,
      classifyRemoteExpr,
      ideClassifyExpr,
      remoteChatClassifyExpr,
      evaluateOnTarget,
    });

    if (targetClassifyCache.size > 64) {
      for (const [k, rec] of targetClassifyCache.entries()) {
        if (nowClassifyMs - rec.ts > 30_000) targetClassifyCache.delete(k);
      }
    }

    // 两趟分类：第一趟确认明确归属本机的 Desktop 窗口端口，第二趟据此精准识别 SSH 远端窗口与 IDE Remote-SSH 窗口
    const desktopSshWindows = desktopTargets.length > 0
      ? readDesktopSshWindowsMetadata(antigravityPortFiles)
      : [];
    const confirmedLocalPorts = new Set();

    classifyDesktopPorts({
      desktopTargets,
      probedByWsUrl,
      localHubInfo,
      remoteSshEnabled,
      desktopSshWindows,
      confirmedLocalPorts,
      platform,
    });

    const activeRemoteWsUrls = new Set();
    const classifiedTargets = [];
    const ideSshGroupsByHostKey = new Map();

    function classifyWindowTargets() {
    for (const target of targets) {
      const wsUrl = String(target.webSocketDebuggerUrl || '');
      const probedInfo = probedByWsUrl.get(wsUrl) || null;
      const cls = classifyWindowTargetEndpoint({
        target,
        probedInfo,
        localHubInfo,
        confirmedLocalPorts,
        enableRemoteSsh: remoteSshEnabled,
        desktopSshWindows,
        platform,
      });
      const disabledSshRemote =
        !remoteSshEnabled &&
        target.isVsCodeHost &&
        target.isIdeWorkbench &&
        classifyWindowTargetEndpoint({
          target,
          probedInfo,
          localHubInfo,
          confirmedLocalPorts,
          enableRemoteSsh: true,
          platform,
        }).isRemote;
      classifiedTargets.push({ target, wsUrl, cls, disabledSshRemote });
      if (cls.isRemote && wsUrl && cls.isIdeRemoteSsh && cls.parsedIdeAuthority) {
        let group = ideSshGroupsByHostKey.get(cls.stableHostKey);
        if (!group) {
          group = {
            stableHostKey: cls.stableHostKey,
            parsedIdeAuthority: cls.parsedIdeAuthority,
            forwardedOrigins: new Set(),
            rpcWsUrls: new Set(),
            hasVsCodeWithoutChat: false,
            hasNonVsCodeIde: false,
            directChatAuth: null,
            resolvedConn: null,
          };
          ideSshGroupsByHostKey.set(cls.stableHostKey, group);
        }
        const chatList = Array.isArray(target.ideChatTargets) ? target.ideChatTargets : [];
        if (target.isVsCodeHost) {
          if (chatList.length === 0) group.hasVsCodeWithoutChat = true;
        } else {
          group.hasNonVsCodeIde = true;
        }
        for (const ct of chatList) {
          const orig = String(ct?.origin || '').trim();
          if (orig) group.forwardedOrigins.add(orig);
          const chatWs = String(ct?.webSocketDebuggerUrl || '').trim();
          if (chatWs) {
            group.rpcWsUrls.add(chatWs);
            if (!group.directChatAuth) {
              const chatProbed = probedByWsUrl.get(chatWs) || null;
              const chatOrigin = String(chatProbed?.origin || orig || '').trim().replace(/\/+$/, '');
              const chatCsrf = String(
                chatProbed?.csrfToken || chatProbed?.observedCsrfToken || ''
              ).trim();
              if (
                chatOrigin &&
                /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/i.test(chatOrigin) &&
                chatCsrf
              ) {
                group.directChatAuth = { origin: chatOrigin, csrfToken: chatCsrf };
              }
            }
          }
        }
      }
    }


    }
    classifyWindowTargets();

    if (ideSshGroupsByHostKey.size > 0) {
      async function pairIdeSshEndpoints() {
      const ideSshSyncWaitBudgetMs = Math.max(
        100,
        Math.min(4000, Number(ideRemoteSshOptions?.syncWaitBudgetMs) || 1800)
      );
      await Promise.all(
        Array.from(ideSshGroupsByHostKey.values()).map(async (group) => {
          if (group.directChatAuth) {
            group.resolvedConn = {
              ok: true,
              baseUrl: group.directChatAuth.origin,
              csrfToken: group.directChatAuth.csrfToken,
              mode: 'forwarded',
              capabilities: {
                known: true,
                hasCli: false,
                hasCliPlugin: false,
                hasVsCodeExt: true,
              },
            };
            return;
          }
          const requireCapabilities = Boolean(
            group.hasVsCodeWithoutChat &&
              !group.hasNonVsCodeIde &&
              group.forwardedOrigins.size === 0
          );
          const resolvePromise = ideSshCoordinator.resolveEndpointConnection({
            parsedAuthority: group.parsedIdeAuthority,
            forwardedOrigins: Array.from(group.forwardedOrigins),
            requireCapabilities,
            localHubPorts: localHubInfo?.allPorts || null,
            localHubTokens: localHubInfo?.csrfTokens || null,
          });
          let budgetTimer = null;
          let timedOut = false;
          try {
            group.resolvedConn = await Promise.race([
              resolvePromise,
              new Promise((resolve) => {
                budgetTimer = setTimeout(() => {
                  timedOut = true;
                  resolve({
                    ok: false,
                    reason: 'probe_pending',
                    baseUrl: '',
                    csrfToken: '',
                    mode: 'pending',
                    capabilities: {
                      known: false,
                      hasCli: false,
                      hasCliPlugin: false,
                      hasVsCodeExt: false,
                    },
                  });
                }, ideSshSyncWaitBudgetMs);
                budgetTimer.unref?.();
              }),
            ]);
          } finally {
            if (budgetTimer) {
              clearTimeout(budgetTimer);
              budgetTimer = null;
            }
          }
          if (timedOut) {
            resolvePromise
              .then((lateRes) => {
                if (
                  !lifecycleState.stopped &&
                  (lateRes?.ok ||
                    lateRes?.capabilities?.hasCliPlugin ||
                    lateRes?.capabilities?.hasVsCodeExt)
                ) {
                  void syncAllWindows({ forceReinject: false }).catch(() => {});
                }
              })
              .catch(() => {});
          }
        })
      );

      }
      await pairIdeSshEndpoints();
    }


    registerClassifiedEndpoints({
      attachmentState,
      ideSshGroupsByHostKey,
      ideSshCoordinator,
      classifiedTargets,
      localVsCodeSupport,
      defaultHubPort,
      localHubInfo,
      probedByWsUrl,
      activeRemoteWsUrls,
    });

    function synchronizeHostTheme() {
    let pickedHostTheme = null;
    for (const target of targets) {
      if (target.isIdeWorkbench || target.isRemoteEndpoint) continue;
      const candidate = normalizeHostThemeSnapshot(
        probedByWsUrl.get(String(target.webSocketDebuggerUrl || ''))?.hostTheme
      );
      if (candidate) {
        pickedHostTheme = candidate;
        break;
      }
    }
    if (!pickedHostTheme) {
      for (const target of desktopTargets) {
        const candidate = normalizeHostThemeSnapshot(
          probedByWsUrl.get(String(target.webSocketDebuggerUrl || ''))?.hostTheme
        );
        if (candidate) {
          pickedHostTheme = candidate;
          break;
        }
      }
    }
    if (!pickedHostTheme) {
      for (const target of ideTargets) {
        if (target.skipOverlayInjection) continue;
        const candidate = normalizeHostThemeSnapshot(
          probedByWsUrl.get(String(target.webSocketDebuggerUrl || ''))?.hostTheme
        );
        if (candidate) {
          pickedHostTheme = candidate;
          break;
        }
      }
    }
    if (pickedHostTheme) {
      const recordedTheme = recordLiveCdpHostTheme(pickedHostTheme);
      if (recordedTheme) themeState.lastDetectedHostTheme = recordedTheme;
    }


    }
    synchronizeHostTheme();

    if (needsAnyCdpContext || contextState.hadContextWindows) {
      await syncContextWindows({ targets, needsAnyCdpContext, needsMainCdpContext, needsCloudCodeProxy, ctxMainEnabled, preResolvedLocalCtx, contextWindows });
    }

    if (needsHostI18n || hostI18nState.hadHostI18n) {
      await syncHostI18n({ targets, hostI18nExtraWsUrls, needsHostI18n, hostI18nDesc });
    }

    const disposeExpr = buildOverlayDisposeExpression();

    const disposeSingleTarget = createWindowOverlayDisposer(
      injectedChatFrameWsUrls,
      evaluateOnTarget,
      disposeExpr,
      attachmentState.activeOverlayWsUrls
    );

    const hasActiveVsCodeTarget = targets.some((t) => t.isVsCodeHost && !t.skipOverlayInjection);
    if (!enabled && !hasActiveVsCodeTarget) {
      async function disposeDisabledTargets() {
      pruneStaleRemoteEndpoints(activeRemoteWsUrls);
      ideSshCoordinator.pruneInactiveHosts(attachmentState.activeIdeSshHostKeys);
      if (
        !attachmentState.hadInjectedTargets &&
        injectedChatFrameWsUrls.size === 0 &&
        !attachmentState.hadRouteWatchers &&
        !forceReinject
      ) {
        for (const p of Array.from(rememberedVsCodePortFiles)) {
          if (!localVsCodeSupport.portCandidates.includes(p)) rememberedVsCodePortFiles.delete(p);
        }
        updateBridgeStatus('disabled', {
          enabled: false,
          targets: targets.length,
          leasedBySelf,
          bundleVersion,
          prevLease: currentLease,
        });
        return { ok: true, enabled: false, removed: 0 };
      }
      let removed = 0;
      const allDisposeUrls = [
        ...targets.map((t) => String(t.webSocketDebuggerUrl || '')).filter(Boolean),
        ...collectAllChatDebuggerUrls(targets),
      ];
      for (const wsUrl of new Set(allDisposeUrls)) {
        if (await disposeSingleTarget(wsUrl)) removed += 1;
      }
      attachmentState.hadInjectedTargets = false;
      attachmentState.activeOverlayWsUrls?.clear();
      injectedChatFrameWsUrls.clear();
      attachmentState.hadRouteWatchers = false;
      for (const p of Array.from(rememberedVsCodePortFiles)) {
        if (!localVsCodeSupport.portCandidates.includes(p)) rememberedVsCodePortFiles.delete(p);
      }
      updateBridgeStatus('disabled', {
        enabled: false,
        targets: targets.length,
        leasedBySelf,
        bundleVersion,
        prevLease: currentLease,
      });
      return { ok: true, enabled: false, removed };

      }
      return disposeDisabledTargets();
    }

    const { port, token } = await ensureBridgeServer();
    const overlayPass = createWindowOverlayPass({
      attachmentState,
      injectedChatFrameWsUrls,
      targetInjectBackoffMap,
      INJECT_BACKOFF_STEPS_MS,
      evaluateOnTarget,
      evaluateScriptOnTarget,
      invokeApiHandler,
      executeRpcBatch,
      deliverRpcResultsToTarget,
      readAssetFn,
      onVersionDrift,
      platform,
      cdpTimeoutMs,
      forceReinject,
      bundleVersion,
      port,
      token,
      mountMode,
      vsCodeMountMode,
      enabled,
      disposeSingleTarget,
    });
    const { injected, aliveCount, relayedRpcCount, sawCdpTransport, sawVisibleCdpTransport, hasActiveVsCodeAttachment } = await overlayPass.syncTargets(targets);

    function reclaimStaleWindowResources() {
    if (hasActiveVsCodeAttachment || hasActiveVsCodeTarget) {
      for (const p of localVsCodeSupport.portCandidates) {
        rememberedVsCodePortFiles.add(p);
      }
    } else {
      for (const p of Array.from(rememberedVsCodePortFiles)) {
        if (!localVsCodeSupport.portCandidates.includes(p)) rememberedVsCodePortFiles.delete(p);
      }
    }

    pruneStaleRemoteEndpoints(activeRemoteWsUrls);
    ideSshCoordinator.pruneInactiveHosts(attachmentState.activeIdeSshHostKeys);
    if (targetInjectBackoffMap.size > 0) {
      const liveWsSet = new Set([
        ...targets.map((t) => String(t?.webSocketDebuggerUrl || '').trim()).filter(Boolean),
        ...collectAllChatDebuggerUrls(targets),
      ]);
      for (const [k, rec] of Array.from(targetInjectBackoffMap.entries())) {
        const wsKey = rec?.wsUrl || k;
        if (!liveWsSet.has(wsKey)) targetInjectBackoffMap.delete(k);
      }
    }
    attachmentState.cdpFallbackActive = sawCdpTransport;
    attachmentState.anyCdpTargetVisible = sawVisibleCdpTransport;
    if (relayedRpcCount > 0 || (injected > 0 && sawCdpTransport)) {
      attachmentState.lastCdpRpcActivityMs = Date.now();
    }
    if (aliveCount > 0) {
      attachmentState.consecutiveActiveCdpMisses = 0;
    }

    }
    reclaimStaleWindowResources();

    function finalizeWindowSync() {
    const effectiveBridgeEnabled = Boolean(enabled || hasActiveVsCodeTarget);
    const finalBridgeState =
      antigravityNeedsCdp && antigravityTargets.length === 0 && antigravityLivePorts.length === 0
        ? hadDeadAntigravityPort
          ? 'cdp_unreachable'
          : 'no_devtools_port'
        : aliveCount > 0
          ? 'active'
          : 'no_targets';
    updateBridgeStatus(finalBridgeState, {
      enabled: effectiveBridgeEnabled,
      aliveCount,
      targets: targets.length,
      leasedBySelf,
      bundleVersion,
      prevLease: currentLease,
    });
    return {
      ok: true,
      enabled: effectiveBridgeEnabled,
      port,
      targets: targets.length,
      injected,
      aliveCount,
      relayedRpcCount,
    };

    }
    return finalizeWindowSync();
  }

  return { runSyncInternal };
}
