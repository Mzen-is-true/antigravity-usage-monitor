/**
 * @fileoverview Application Network Proxy transport API (`networkProxyApi.js`).
 */

import { callSidecarApiWithCompatibility } from '../core/httpClient.js';

export function requestNetworkProxyStatus({ refresh = false } = {}, context) {
  return callSidecarApiWithCompatibility(
    refresh ? '/api/network-proxy?refresh=1' : '/api/network-proxy',
    {
      method: 'GET',
      compatibilityBody: {
        __networkProxyAction: 'get',
        payload: { refresh: Boolean(refresh) },
      },
      context,
      businessResult: true,
    }
  );
}

export function postNetworkProxyTest(payload = {}, context) {
  const body = { action: 'test', ...(payload && typeof payload === 'object' ? payload : {}) };
  return callSidecarApiWithCompatibility('/api/network-proxy', {
    method: 'POST',
    body,
    compatibilityBody: { __networkProxyAction: 'test', payload: body },
    context,
    businessResult: true,
  });
}

export function postNetworkProxyRelaunch(payload = {}, context) {
  const action = payload?.action === 'restore_direct' ? 'restore_direct' : 'relaunch';
  const body = { ...(payload && typeof payload === 'object' ? payload : {}), action };
  return callSidecarApiWithCompatibility('/api/network-proxy', {
    method: 'POST',
    body,
    compatibilityBody: { __networkProxyAction: action, payload: body },
    context,
    businessResult: true,
  });
}
