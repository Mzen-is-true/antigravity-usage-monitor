/**
 * @fileoverview Maintenance operations and their telemetry refreshes.
 */

import { assertRequestContext } from '../core/httpClient.js';
import { triggerSidecarBundleReload } from '../core/sidebarHotReload.js';
import { getSettingsRevision, reconcileIncomingTelemetrySettings } from './settingsTransactions.js';
import {
  postCacheRebuild,
  postCloudSync,
  postFxSync,
  postBridgeRelaunch,
  postCliStatusLineAction,
  postPluginUpdate,
} from '../api/maintenanceApi.js';
import { telemetryStore } from './telemetryState.js';
import {
  captureEndpointContext,
  clearConsumptionRangeCache,
  clearConversationViewCache,
  fetchTelemetry,
} from './telemetryActions.js';
export async function rebuildTrajectoryCache() {
  const context = captureEndpointContext();
  const res = await postCacheRebuild(context);
  assertRequestContext(context);
  clearConsumptionRangeCache();
  clearConversationViewCache();
  const latestTelemetry = await fetchTelemetry({ force: true });
  assertRequestContext(context);
  return {
    ...(res && typeof res === 'object' ? res : {}),
    cacheRebuild: latestTelemetry?.cacheRebuild || null,
  };
}

export async function triggerCloudSync() {
  const context = captureEndpointContext();
  const res = await postCloudSync(context);
  assertRequestContext(context);
  clearConsumptionRangeCache();
  clearConversationViewCache();
  await fetchTelemetry({ force: true });
  return res;
}

export async function triggerFxSync() {
  const context = captureEndpointContext();
  const res = await postFxSync(context);
  assertRequestContext(context);
  if (res?.fxStatus) {
    const cur = telemetryStore.getState().telemetry;
    if (cur) {
      telemetryStore.setState({
        telemetry: { ...cur, fxStatus: res.fxStatus },
      });
    }
  }
  return res;
}


export async function triggerBridgeHostRelaunch(options = {}) {
  const context = captureEndpointContext();
  const payload =
    options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const res = await postBridgeRelaunch(payload, context);
  assertRequestContext(context);
  if (
    payload.action === 'create_macos_wrapper' ||
    payload.action === 'remove_macos_wrapper'
  ) {
    const cur = telemetryStore.getState().telemetry;
    if (cur && res && typeof res === 'object' && typeof res.macWrapperExists === 'boolean') {
      telemetryStore.setState({
        telemetry: {
          ...cur,
          windowBridge: {
            ...(cur.windowBridge || {}),
            macWrapperExists: res.macWrapperExists,
            ...(typeof res.macDesktopWrapperExists === 'boolean'
              ? { macDesktopWrapperExists: res.macDesktopWrapperExists }
              : {}),
            ...(typeof res.macIdeWrapperExists === 'boolean'
              ? { macIdeWrapperExists: res.macIdeWrapperExists }
              : {}),
            macWrapperPaths: Array.isArray(res.macWrapperPaths) ? res.macWrapperPaths : [],
          },
        },
      });
    }
    void fetchTelemetry({ force: true });
  }
  return res;
}

export async function triggerCliStatusLineAction(action) {
  const context = captureEndpointContext();
  const revision = getSettingsRevision();
  const res = await postCliStatusLineAction(action, context);
  assertRequestContext(context);
  const cur = telemetryStore.getState().telemetry;
  if (cur && res && typeof res === 'object') {
    const nextTelemetry = {
      ...cur,
      ...(res.cliStatusLine ? { cliStatusLine: res.cliStatusLine } : {}),
      ...(res.settings ? reconcileIncomingTelemetrySettings({ settings: { ...cur.settings, ...res.settings } }, revision) : {}),
    };
    telemetryStore.setState({ telemetry: nextTelemetry });
  }
  void fetchTelemetry({ force: true });
  return res;
}
export async function triggerPluginUpdate() {
  const context = captureEndpointContext();
  const res = await postPluginUpdate(context);
  assertRequestContext(context);
  if (res?.ok && res?.restarting) {
    await new Promise((r) => setTimeout(r, 1100));
    const reloadAction = triggerSidecarBundleReload(`plugin-update-${Date.now()}`);
    if (reloadAction.mode === 'location') {
      return res;
    }
    if (reloadAction.mode === 'in-place' && (await reloadAction.promise)) {
      return res;
    }
  }
  await fetchTelemetry({ force: true });
  return res;
}
