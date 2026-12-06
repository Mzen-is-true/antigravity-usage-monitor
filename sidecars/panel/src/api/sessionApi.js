/**
 * @fileoverview sessionApi business requests.
 */

import { callSidecarApiWithCompatibility } from '../core/httpClient.js';

export function requestMigrationCatalog(context) {
  return callSidecarApiWithCompatibility('/api/session-migration/catalog', {
    method: 'GET',
    compatibilityBody: { __sessionMigrationAction: 'catalog' },
    context,
  });
}
export function requestSessionMigration(payload, context) {
  return callSidecarApiWithCompatibility('/api/session-migration/migrate', {
    method: 'POST',
    body: payload,
    compatibilityBody: { __sessionMigrationAction: 'migrate', payload },
    context,
    businessResult: true,
  });
}
export function requestLocalSessionsList(context) {
  return callSidecarApiWithCompatibility('/api/sessions/list', {
    method: 'GET',
    compatibilityBody: { __sessionManagerAction: 'list' },
    context,
    businessResult: true,
  });
}
export async function requestLocalSessionsPage(payload, context) {
  const compatibilityBody = { __sessionManagerAction: 'list', payload: payload || {} };
  try {
    return await callSidecarApiWithCompatibility('/api/sessions/list', {
      method: 'POST',
      body: payload || {},
      compatibilityBody,
      context,
      businessResult: true,
    });
  } catch (error) {
    if (payload?.stream && Number(error?.httpStatus) === 405) {
      return callSidecarApiWithCompatibility('/api/settings', {
        method: 'POST',
        body: compatibilityBody,
        context,
        businessResult: true,
      });
    }
    throw error;
  }
}
export function requestSessionCleanupPreview(payload, context) {
  return callSidecarApiWithCompatibility('/api/sessions/cleanup-preview', {
    method: 'POST',
    body: payload,
    compatibilityBody: { __sessionManagerAction: 'cleanup_preview', payload },
    context,
    businessResult: true,
  });
}
export function requestLocalSessionsDelete(payload, context) {
  return callSidecarApiWithCompatibility('/api/sessions/delete', {
    method: 'POST',
    body: payload,
    compatibilityBody: { __sessionManagerAction: 'delete', payload },
    context,
    businessResult: true,
  });
}
export function requestLocalLedgerRedaction(context) {
  return callSidecarApiWithCompatibility('/api/sessions/redact-ledger', {
    method: 'POST',
    body: {},
    compatibilityBody: { __sessionManagerAction: 'redact_ledger', payload: {} },
    context,
    businessResult: true,
  });
}
