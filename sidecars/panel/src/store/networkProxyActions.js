/**
 * @fileoverview Application Network Proxy store actions (`networkProxyActions.js`).
 */

import { assertRequestContext } from '../core/httpClient.js';
import {
  postNetworkProxyRelaunch,
  postNetworkProxyTest,
  requestNetworkProxyStatus,
} from '../api/networkProxyApi.js';
import { telemetryStore } from './telemetryState.js';
import { captureEndpointContext } from './telemetryActions.js';

export async function fetchNetworkProxyStatus({ refresh = false } = {}) {
  const context = captureEndpointContext();
  const res = await requestNetworkProxyStatus({ refresh }, context);
  assertRequestContext(context);
  if (res && typeof res === 'object' && res.state) {
    const cur = telemetryStore.getState().telemetry;
    if (cur) {
      telemetryStore.setState({
        telemetry: { ...cur, networkProxy: res },
      });
    }
  }
  return res;
}

export async function testNetworkProxyConnectivity(payload = {}) {
  const context = captureEndpointContext();
  const res = await postNetworkProxyTest(payload, context);
  assertRequestContext(context);
  return res;
}

export async function relaunchHostWithNetworkProxy(payload = {}) {
  const context = captureEndpointContext();
  const res = await postNetworkProxyRelaunch(payload, context);
  assertRequestContext(context);
  return res;
}
