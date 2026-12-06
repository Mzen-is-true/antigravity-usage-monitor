/**
 * @fileoverview Settings normalization, queued writes and transaction application.
 */

import { normalizeI18nLanguage } from '../i18n/index.js';
import {
  normalizeClientFontScale,
  normalizeClientModernUi,
  normalizeClientThemeAccent,
} from '../core/appearance.js';
import {
  deriveMetricCardStyleFromLayout,
  normalizeAccountQuotaRefreshMinutes,
  normalizeAutoConfigureLaunch,
  normalizeCliStatusLineSlots,
  normalizeContextAgentMode,
  normalizeDeveloperModeEnabled,
  normalizeEnableRemoteSshTelemetry,
  normalizeExperimentalQuotaReservation,
  normalizeHoverMetricRows,
  normalizeHoverMetricSizes,
  normalizeHoverMetricStyle,
  normalizeHoverMetricTextMode,
  normalizeHoverMetrics,
  normalizeHoverModules,
  normalizeHoverSyncOverviewMetrics,
  normalizeModelDisplayMode,
  normalizeNetworkProxyBypass,
  normalizeNetworkProxyForceHttp1,
  normalizeNetworkProxyMode,
  normalizeNetworkProxyUrl,
  normalizeOverviewMetricRows,
  normalizeOverviewMetricSizes,
  normalizeOverviewMetricStyle,
  normalizeOverviewMetricTextMode,
  normalizeOverviewMetrics,
  normalizeOverviewModules,
  normalizePopoverWidth,
  normalizePopoverWidthMode,
  normalizeQuotaDisplayMode,
  normalizeQuotaPaceMarker,
  normalizeQuotaResetTimeFormat,
  normalizeRiskyFeaturesEnabled,
  normalizeStepTableColumns,
  normalizeStepTokenComboFormat,
  normalizeTopbarCapsuleSlots,
  normalizeTopbarMultiSessionMode,
  normalizeVsCodeMountMode,
  normalizeWeeklyLimitMode,
  normalizeWindowMountMode,
} from '../../shared/settings-normalization.mjs';
import { assertRequestContext } from '../core/httpClient.js';
import { postSettingsPatch, postSettingsReset, postModelContextWindow } from '../api/settingsApi.js';
import { telemetryStore } from './telemetryState.js';
import {
  captureEndpointContext,
  clearConsumptionRangeCache,
  clearConversationViewCache,
  fetchTelemetry,
  invalidateTelemetryPoll,
} from './telemetryActions.js';
import {
  beginSettingsMutation,
  rollbackSettingsMutation,
  commitSettingsMutation,
  mergeSettingsTransactionResult,
  advanceSettingsRevision,
  commitContextWindow,
  commitSettingsReset,
} from './settingsTransactions.js';
let settingsWriteChain = Promise.resolve();

const TELEMETRY_RECOMPUTE_SETTING_KEYS = new Set([
  'weeklyLimitMode',
  'weeklyTokenBudget',
  'weeklyCostBudget',
  'windowMountMode',
  'vsCodeMountMode',
  'enableWindowOverlay',
  'autoConfigureLaunch',
  'enableRemoteSshTelemetry',
  'detectExternalQuotaUsage',
  'showStepSafetyReview',
  'developerModeEnabled',
  'riskyFeaturesEnabled',
  'networkProxyMode',
  'networkProxyUrl',
  'networkProxyBypass',
  'networkProxyForceHttp1',
  'contextWindowRiskAccepted',
  'contextWindowMainEnabled',
  'contextWindowSwarmEnabled',
]);
function enqueueSettingsWrite(task) {
  const run = settingsWriteChain.then(task, task);
  settingsWriteChain = run.catch(() => {});
  return run;
}

function extractReturnedSettings(res) {
  if (!res || typeof res !== 'object') return null;
  if (res.settings && typeof res.settings === 'object' && !Array.isArray(res.settings)) {
    return res.settings;
  }
  if (
    typeof res.language === 'string' ||
    typeof res.themeAccent === 'string' ||
    typeof res.windowMountMode === 'string'
  ) {
    return res;
  }
  return null;
}
export async function saveSettingsPatch(patch) {
  const safePatch = patch && typeof patch === 'object' ? { ...patch } : {};
  if (Object.prototype.hasOwnProperty.call(safePatch, 'language')) {
    safePatch.language = normalizeI18nLanguage(safePatch.language);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'themeAccent')) {
    safePatch.themeAccent = normalizeClientThemeAccent(safePatch.themeAccent);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'fontScale')) {
    safePatch.fontScale = normalizeClientFontScale(safePatch.fontScale);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'modernUi')) {
    const normModern = normalizeClientModernUi(safePatch.modernUi);
    safePatch.modernUi = normModern;
    safePatch.experimentalModernUi = normModern;
  } else if (Object.prototype.hasOwnProperty.call(safePatch, 'experimentalModernUi')) {
    safePatch.experimentalModernUi = normalizeClientModernUi(safePatch.experimentalModernUi);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'weeklyLimitMode')) {
    safePatch.weeklyLimitMode = normalizeWeeklyLimitMode(safePatch.weeklyLimitMode);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'enableCliStatusLine')) {
    safePatch.enableCliStatusLine = Boolean(safePatch.enableCliStatusLine);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'enableCliUsageHook')) {
    safePatch.enableCliUsageHook = Boolean(safePatch.enableCliUsageHook);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'topbarMultiSessionMode')) {
    const normMultiMode = normalizeTopbarMultiSessionMode(
      safePatch.topbarMultiSessionMode,
      safePatch.showTopbarMultiSession
    );
    safePatch.topbarMultiSessionMode = normMultiMode;
    safePatch.showTopbarMultiSession = normMultiMode !== 'hide';
  } else if (Object.prototype.hasOwnProperty.call(safePatch, 'showTopbarMultiSession')) {
    const nextShowMulti = Boolean(safePatch.showTopbarMultiSession);
    safePatch.showTopbarMultiSession = nextShowMulti;
    safePatch.topbarMultiSessionMode = nextShowMulti ? 'show' : 'hide';
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'contextAgentMode')) {
    safePatch.contextAgentMode = normalizeContextAgentMode(safePatch.contextAgentMode);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'showStepTurnRail')) {
    safePatch.showStepTurnRail = Boolean(safePatch.showStepTurnRail);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'showStepAgentBadge')) {
    safePatch.showStepAgentBadge = Boolean(safePatch.showStepAgentBadge);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'showStepSpeedColor')) {
    safePatch.showStepSpeedColor = Boolean(safePatch.showStepSpeedColor);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'showStepFilterToolbar')) {
    safePatch.showStepFilterToolbar = Boolean(safePatch.showStepFilterToolbar);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'showStepSafetyReview')) {
    safePatch.showStepSafetyReview = Boolean(safePatch.showStepSafetyReview);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'quotaDisplayMode')) {
    safePatch.quotaDisplayMode = normalizeQuotaDisplayMode(safePatch.quotaDisplayMode);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'quotaResetTimeFormat')) {
    safePatch.quotaResetTimeFormat = normalizeQuotaResetTimeFormat(safePatch.quotaResetTimeFormat);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'quotaPaceMarker')) {
    safePatch.quotaPaceMarker = normalizeQuotaPaceMarker(safePatch.quotaPaceMarker);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'experimentalQuotaReservation')) {
    safePatch.experimentalQuotaReservation = normalizeExperimentalQuotaReservation(
      safePatch.experimentalQuotaReservation
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'accountQuotaRefreshMinutes')) {
    safePatch.accountQuotaRefreshMinutes = normalizeAccountQuotaRefreshMinutes(
      safePatch.accountQuotaRefreshMinutes
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'developerModeEnabled')) {
    safePatch.developerModeEnabled = normalizeDeveloperModeEnabled(safePatch.developerModeEnabled);
    if (!safePatch.developerModeEnabled) {
      safePatch.riskyFeaturesEnabled = false;
      safePatch.accountSwitchRiskAccepted = false;
      safePatch.contextWindowRiskAccepted = false;
      safePatch.contextWindowSwarmEnabled = false;
    }
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'networkProxyMode')) {
    safePatch.networkProxyMode = normalizeNetworkProxyMode(safePatch.networkProxyMode);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'networkProxyUrl')) {
    safePatch.networkProxyUrl = normalizeNetworkProxyUrl(safePatch.networkProxyUrl);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'networkProxyBypass')) {
    safePatch.networkProxyBypass = normalizeNetworkProxyBypass(safePatch.networkProxyBypass);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'networkProxyForceHttp1')) {
    safePatch.networkProxyForceHttp1 = normalizeNetworkProxyForceHttp1(
      safePatch.networkProxyForceHttp1
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'riskyFeaturesEnabled')) {
    const effectiveDevMode = Object.prototype.hasOwnProperty.call(safePatch, 'developerModeEnabled')
      ? safePatch.developerModeEnabled
      : telemetryStore.getState().telemetry?.settings?.developerModeEnabled === true;
    safePatch.riskyFeaturesEnabled = normalizeRiskyFeaturesEnabled(
      safePatch.riskyFeaturesEnabled,
      effectiveDevMode
    );
    if (!safePatch.riskyFeaturesEnabled) {
      safePatch.accountSwitchRiskAccepted = false;
      safePatch.contextWindowRiskAccepted = false;
      safePatch.contextWindowSwarmEnabled = false;
    }
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'accountSwitchRiskAccepted')) {
    safePatch.accountSwitchRiskAccepted = Boolean(safePatch.accountSwitchRiskAccepted);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'topbarCapsuleSlots')) {
    safePatch.topbarCapsuleSlots = normalizeTopbarCapsuleSlots(safePatch.topbarCapsuleSlots);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'cliStatusLineSlots')) {
    safePatch.cliStatusLineSlots = normalizeCliStatusLineSlots(safePatch.cliStatusLineSlots);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'hoverModules')) {
    safePatch.hoverModules = normalizeHoverModules(safePatch.hoverModules);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'hoverSyncOverviewMetrics')) {
    safePatch.hoverSyncOverviewMetrics = normalizeHoverSyncOverviewMetrics(
      safePatch.hoverSyncOverviewMetrics
    );
  }
  const curSettings = telemetryStore.getState().telemetry?.settings || {};
  const hasHoverMetrics = Object.prototype.hasOwnProperty.call(safePatch, 'hoverMetrics');
  const hasHoverRows = Object.prototype.hasOwnProperty.call(safePatch, 'hoverMetricRows');
  const hasHoverSizes = Object.prototype.hasOwnProperty.call(safePatch, 'hoverMetricSizes');
  const hasHoverStyle = Object.prototype.hasOwnProperty.call(safePatch, 'hoverMetricStyle');
  if (hasHoverMetrics) {
    safePatch.hoverMetrics = normalizeHoverMetrics(safePatch.hoverMetrics);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'hoverMetricTextMode')) {
    safePatch.hoverMetricTextMode = normalizeHoverMetricTextMode(
      safePatch.hoverMetricTextMode
    );
  }
  if (hasHoverRows || hasHoverSizes) {
    if (hasHoverRows) {
      safePatch.hoverMetricRows = normalizeHoverMetricRows(safePatch.hoverMetricRows);
    }
    if (hasHoverSizes) {
      safePatch.hoverMetricSizes = normalizeHoverMetricSizes(safePatch.hoverMetricSizes);
    }
    const nextHoverRows = hasHoverRows
      ? safePatch.hoverMetricRows
      : normalizeHoverMetricRows(curSettings.hoverMetricRows, curSettings.hoverMetricStyle);
    const nextHoverMetrics = hasHoverMetrics
      ? safePatch.hoverMetrics
      : normalizeHoverMetrics(curSettings.hoverMetrics);
    const nextHoverSizes = hasHoverSizes
      ? safePatch.hoverMetricSizes
      : normalizeHoverMetricSizes(
          curSettings.hoverMetricSizes,
          nextHoverMetrics,
          curSettings.hoverMetricRows === undefined ? curSettings.hoverMetricStyle : undefined
        );
    safePatch.hoverMetricStyle = deriveMetricCardStyleFromLayout(
      nextHoverRows,
      nextHoverMetrics,
      nextHoverSizes
    );
  } else if (hasHoverStyle) {
    const nextStyle = normalizeHoverMetricStyle(safePatch.hoverMetricStyle);
    const nextHoverMetrics = hasHoverMetrics
      ? safePatch.hoverMetrics
      : normalizeHoverMetrics(curSettings.hoverMetrics);
    safePatch.hoverMetricStyle = nextStyle;
    safePatch.hoverMetricRows = normalizeHoverMetricRows(undefined, nextStyle);
    safePatch.hoverMetricSizes = normalizeHoverMetricSizes(undefined, nextHoverMetrics, nextStyle);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'overviewModules')) {
    safePatch.overviewModules = normalizeOverviewModules(safePatch.overviewModules);
  }
  const hasOverviewMetrics = Object.prototype.hasOwnProperty.call(safePatch, 'overviewMetrics');
  const hasOverviewRows = Object.prototype.hasOwnProperty.call(safePatch, 'overviewMetricRows');
  const hasOverviewSizes = Object.prototype.hasOwnProperty.call(safePatch, 'overviewMetricSizes');
  const hasOverviewStyle = Object.prototype.hasOwnProperty.call(safePatch, 'overviewMetricStyle');
  if (hasOverviewMetrics) {
    safePatch.overviewMetrics = normalizeOverviewMetrics(safePatch.overviewMetrics);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'overviewMetricTextMode')) {
    safePatch.overviewMetricTextMode = normalizeOverviewMetricTextMode(
      safePatch.overviewMetricTextMode
    );
  }
  if (hasOverviewRows || hasOverviewSizes) {
    if (hasOverviewRows) {
      safePatch.overviewMetricRows = normalizeOverviewMetricRows(safePatch.overviewMetricRows);
    }
    if (hasOverviewSizes) {
      safePatch.overviewMetricSizes = normalizeOverviewMetricSizes(
        safePatch.overviewMetricSizes
      );
    }
    const nextOverviewRows = hasOverviewRows
      ? safePatch.overviewMetricRows
      : normalizeOverviewMetricRows(
          curSettings.overviewMetricRows,
          curSettings.overviewMetricStyle
        );
    const nextOverviewMetrics = hasOverviewMetrics
      ? safePatch.overviewMetrics
      : normalizeOverviewMetrics(curSettings.overviewMetrics);
    const nextOverviewSizes = hasOverviewSizes
      ? safePatch.overviewMetricSizes
      : normalizeOverviewMetricSizes(
          curSettings.overviewMetricSizes,
          nextOverviewMetrics,
          curSettings.overviewMetricRows === undefined ? curSettings.overviewMetricStyle : undefined
        );
    safePatch.overviewMetricStyle = deriveMetricCardStyleFromLayout(
      nextOverviewRows,
      nextOverviewMetrics,
      nextOverviewSizes
    );
  } else if (hasOverviewStyle) {
    const nextStyle = normalizeOverviewMetricStyle(safePatch.overviewMetricStyle);
    const nextOverviewMetrics = hasOverviewMetrics
      ? safePatch.overviewMetrics
      : normalizeOverviewMetrics(curSettings.overviewMetrics);
    safePatch.overviewMetricStyle = nextStyle;
    safePatch.overviewMetricRows = normalizeOverviewMetricRows(undefined, nextStyle);
    safePatch.overviewMetricSizes = normalizeOverviewMetricSizes(
      undefined,
      nextOverviewMetrics,
      nextStyle
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'stepTableColumns')) {
    safePatch.stepTableColumns = normalizeStepTableColumns(safePatch.stepTableColumns);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'stepTokenComboFormat')) {
    safePatch.stepTokenComboFormat = normalizeStepTokenComboFormat(
      safePatch.stepTokenComboFormat
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'modelDisplayMode')) {
    const normDisp = normalizeModelDisplayMode(
      safePatch.modelDisplayMode,
      safePatch.showUpstreamModel
    );
    safePatch.modelDisplayMode = normDisp;
    safePatch.showUpstreamModel = normDisp !== 'short';
  } else if (Object.prototype.hasOwnProperty.call(safePatch, 'showUpstreamModel')) {
    safePatch.showUpstreamModel = Boolean(safePatch.showUpstreamModel);
    safePatch.modelDisplayMode = safePatch.showUpstreamModel ? 'upstream' : 'short';
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'popoverWidthMode')) {
    safePatch.popoverWidthMode = normalizePopoverWidthMode(safePatch.popoverWidthMode);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'popoverWidth')) {
    safePatch.popoverWidth = normalizePopoverWidth(safePatch.popoverWidth);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'contextWindowRiskAccepted')) {
    safePatch.contextWindowRiskAccepted = Boolean(safePatch.contextWindowRiskAccepted);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'contextWindowMainEnabled')) {
    safePatch.contextWindowMainEnabled = Boolean(safePatch.contextWindowMainEnabled);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'contextWindowSwarmEnabled')) {
    safePatch.contextWindowSwarmEnabled = Boolean(safePatch.contextWindowSwarmEnabled);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'standalonePort')) {
    const numPort = Number(safePatch.standalonePort);
    safePatch.standalonePort =
      Number.isInteger(numPort) && numPort >= 1024 && numPort <= 65535 ? numPort : 0;
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'autoConfigureLaunch')) {
    safePatch.autoConfigureLaunch = normalizeAutoConfigureLaunch(safePatch.autoConfigureLaunch);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'enableRemoteSshTelemetry')) {
    safePatch.enableRemoteSshTelemetry = normalizeEnableRemoteSshTelemetry(
      safePatch.enableRemoteSshTelemetry
    );
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'detectExternalQuotaUsage')) {
    safePatch.detectExternalQuotaUsage = Boolean(safePatch.detectExternalQuotaUsage);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'windowMountMode')) {
    const normMount = normalizeWindowMountMode(
      safePatch.windowMountMode,
      safePatch.enableWindowOverlay
    );
    safePatch.windowMountMode = normMount;
    safePatch.enableWindowOverlay = normMount !== 'sidebar';
  } else if (Object.prototype.hasOwnProperty.call(safePatch, 'enableWindowOverlay')) {
    safePatch.enableWindowOverlay = Boolean(safePatch.enableWindowOverlay);
    safePatch.windowMountMode = safePatch.enableWindowOverlay ? 'dual' : 'sidebar';
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'vsCodeMountMode')) {
    safePatch.vsCodeMountMode = normalizeVsCodeMountMode(safePatch.vsCodeMountMode);
  }
  const prevTelemetry = telemetryStore.getState().telemetry;
  const transaction = beginSettingsMutation(safePatch, prevTelemetry?.settings);
  const patchKeys = transaction.keys;
  const prevKeyValues = transaction.previousValues;
  let optimisticTelemetry = null;
  if (prevTelemetry?.settings) {
    optimisticTelemetry = {
      ...prevTelemetry,
      settings: { ...prevTelemetry.settings, ...safePatch },
    };
    telemetryStore.setState({ telemetry: optimisticTelemetry });
  }
  let res = null;
  try {
    res = await enqueueSettingsWrite(() =>
      postSettingsPatch(safePatch)
    );
  } catch (err) {
    const rollbackKeys = rollbackSettingsMutation(transaction);
    if (rollbackKeys.length > 0) {
      const curTelemetry = telemetryStore.getState().telemetry;
      if (
        optimisticTelemetry &&
        curTelemetry === optimisticTelemetry &&
        rollbackKeys.length === patchKeys.length &&
        rollbackKeys.every((key) => Object.is(prevTelemetry.settings[key], prevKeyValues.get(key)))
      ) {
        telemetryStore.setState({ telemetry: prevTelemetry });
      } else if (curTelemetry?.settings) {
        const rolledBackSettings = { ...curTelemetry.settings };
        for (const key of rollbackKeys) {
          rolledBackSettings[key] = prevKeyValues.get(key);
        }
        telemetryStore.setState({
          telemetry: { ...curTelemetry, settings: rolledBackSettings },
        });
      }
    }
    throw err;
  }

  const serverSettings = extractReturnedSettings(res);
  const committedRev = commitSettingsMutation(transaction, serverSettings);

  const curTelemetry = telemetryStore.getState().telemetry;
  if (curTelemetry?.settings) {
    const nextSettings = mergeSettingsTransactionResult(curTelemetry.settings, { ...safePatch, ...serverSettings }, committedRev);
    telemetryStore.setState({
      telemetry: { ...curTelemetry, settings: nextSettings },
    });
  }

  const needsTelemetryRecompute = patchKeys.some((k) => TELEMETRY_RECOMPUTE_SETTING_KEYS.has(k));
  if (
    Object.prototype.hasOwnProperty.call(safePatch, 'weeklyLimitMode') ||
    Object.prototype.hasOwnProperty.call(safePatch, 'weeklyTokenBudget') ||
    Object.prototype.hasOwnProperty.call(safePatch, 'weeklyCostBudget')
  ) {
    clearConsumptionRangeCache();
    clearConversationViewCache();
  } else if (Object.prototype.hasOwnProperty.call(safePatch, 'showStepSafetyReview')) {
    clearConversationViewCache();
  }
  if (needsTelemetryRecompute) {
    invalidateTelemetryPoll();
    void fetchTelemetry({ force: false });
  }
  return serverSettings || safePatch;
}

export async function saveModelContextWindow(modelId, option) {
  const myRev = advanceSettingsRevision();
  const context = captureEndpointContext();
  const result = await enqueueSettingsWrite(() => postModelContextWindow(modelId, option, context));
  assertRequestContext(context);
  if (Object.prototype.hasOwnProperty.call(result || {}, 'modelContextWindows')) {
    commitContextWindow(myRev, result.modelContextWindows);
    const telemetry = telemetryStore.getState().telemetry;
    if (telemetry?.settings) {
      telemetryStore.setState({
        telemetry: {
          ...telemetry,
          settings: { ...telemetry.settings, modelContextWindows: result.modelContextWindows },
        },
      });
    }
    invalidateTelemetryPoll();
    void fetchTelemetry({ force: false });
    return result.modelContextWindows;
  }
  return telemetryStore.getState().telemetry?.settings?.modelContextWindows;
}

export async function resetAllSettings() {
  const myRev = advanceSettingsRevision();
  const res = await enqueueSettingsWrite(() =>
    postSettingsReset()
  );
  const serverSettings = extractReturnedSettings(res);
  const mergedSettings = commitSettingsReset(myRev, serverSettings);
  const prevTelemetry = telemetryStore.getState().telemetry;
  if (serverSettings && prevTelemetry) {
    telemetryStore.setState({
      telemetry: {
        ...prevTelemetry,
        settings: mergedSettings,
      },
    });
  }
  invalidateTelemetryPoll();
  clearConsumptionRangeCache();
  clearConversationViewCache();
  void fetchTelemetry({ force: false });
  return res;
}
