/** @fileoverview Google OAuth identity and quota queries for saved Antigravity credentials. */

import { buildOfficialQuotaPools } from '../../quota/pools.mjs';
import { fetchGoogleAccount } from './http.mjs';
import { loadNativeOAuthClients } from './native-clients.mjs';

const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const OAUTH_USER_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
const CLOUD_CODE_HOSTS = [
  'daily-cloudcode-pa.googleapis.com',
  'cloudcode-pa.googleapis.com',
  'daily-cloudcode-pa.sandbox.googleapis.com',
];
const ACCOUNT_USER_AGENT = `antigravity/hub/4.3.0 (os_type=${process.platform === 'win32' ? 'windows' : process.platform}; arch=${process.arch === 'x64' ? 'amd64' : process.arch})`;

export async function buildGoogleAccountLoginUrl(
  redirectUri,
  state,
  codeChallenge,
  { getClients = loadNativeOAuthClients } = {}
) {
  const clients = await getClients();
  if (!Array.isArray(clients) || !clients.length || !clients[0]?.id) {
    throw new Error('oauthClientUnavailable');
  }
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: clients[0].id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: [
      'openid',
      'https://www.googleapis.com/auth/cloud-platform',
      'https://www.googleapis.com/auth/aicode',
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile',
      'https://www.googleapis.com/auth/cclog',
      'https://www.googleapis.com/auth/experimentsandconfigs',
    ].join(' '),
    access_type: 'offline',
    prompt: 'consent select_account',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  }).toString();
  return url.toString();
}

export async function exchangeGoogleAccountCode(
  code,
  redirectUri,
  codeVerifier,
  { fetchFn = fetchGoogleAccount, getClients = loadNativeOAuthClients } = {}
) {
  const clients = await getClients();
  if (!Array.isArray(clients) || !clients.length || !clients[0]?.id || !clients[0]?.secret) {
    throw new Error('oauthClientUnavailable');
  }
  const primaryId = clients[0].id;
  const matchingClients = clients.filter((c) => c?.id === primaryId && c?.secret);
  let exchanged = null;
  for (const client of matchingClients) {
    const response = await fetchFn(OAUTH_TOKEN_URL, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { 'User-Agent': ACCOUNT_USER_AGENT },
      body: new URLSearchParams({
        client_id: client.id,
        client_secret: client.secret,
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }),
    });
    const result = await response.json();
    if (
      response.ok &&
      result.access_token &&
      result.refresh_token &&
      Number.isFinite(result.expires_in) &&
      result.expires_in > 0
    ) {
      exchanged = result;
      break;
    }
    if (!['invalid_client', 'unauthorized_client'].includes(result?.error)) {
      break;
    }
  }
  if (!exchanged) throw new Error('loginExchangeFailed');
  return resolveGoogleCredential({
    token: { ...exchanged, expiry: new Date(Date.now() + exchanged.expires_in * 1000).toISOString() },
    ...(exchanged.id_token ? { id_token: exchanged.id_token } : {}),
  }, { fetchFn, getClients: async () => clients });
}

export async function resolveGoogleCredential(
  credential,
  { refresh = false, fetchFn = fetchGoogleAccount, getClients = loadNativeOAuthClients } = {}
) {
  let { access_token: accessToken, refresh_token: refreshToken, expiry } = credential.token;
  let idToken = credential.id_token;
  if (refresh || !accessToken || !Number.isFinite(Date.parse(expiry)) || Date.parse(expiry) <= Date.now() + 60_000) {
    const clients = await getClients();
    if (!clients.length) throw new Error('oauthClientUnavailable');
    let refreshed = false;
    for (const { id, secret } of clients) {
      const response = await fetchFn(OAUTH_TOKEN_URL, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
        body: new URLSearchParams({ client_id: id, client_secret: secret, grant_type: 'refresh_token', refresh_token: refreshToken }),
      });
      const result = await response.json();
      if (!response.ok) {
        if (['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(result?.error)) continue;
        throw new Error('oauthUnavailable');
      }
      if (!result.access_token || !Number.isFinite(result.expires_in) || result.expires_in <= 0) throw new Error('oauthUnavailable');
      accessToken = result.access_token;
      refreshToken = result.refresh_token || refreshToken;
      idToken = result.id_token;
      expiry = new Date(Date.now() + result.expires_in * 1000).toISOString();
      refreshed = true;
      break;
    }
    if (!refreshed) throw new Error('credentialRejected');
  }
  const userResponse = await fetchFn(OAUTH_USER_URL, {
    redirect: 'error', signal: AbortSignal.timeout(5000), headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!userResponse.ok) throw new Error(userResponse.status === 401 ? 'credentialRejected' : 'oauthUnavailable');
  const user = await userResponse.json();
  if (!user.email || user.verified_email === false) throw new Error('credentialRejected');
  return {
    email: user.email,
    credential: {
      token: { access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expiry },
      auth_method: 'consumer',
      id_token_email: user.email,
      ...(idToken ? { id_token: idToken } : {}),
      ...(Number.isSafeInteger(credential.aicode_scope_sign_out_attempted_at) &&
      credential.aicode_scope_sign_out_attempted_at > 0
        ? { aicode_scope_sign_out_attempted_at: credential.aicode_scope_sign_out_attempted_at }
        : {}),
    },
  };
}

export function resolveSetupTierInfo(setup) {
  const tierObj = setup?.paidTier || setup?.currentTier || setup?.userTier || null;
  if (!tierObj) return null;
  const tierId = String(tierObj?.id || '').trim();
  const rawName = String(tierObj?.name || '').trim();
  const rawDesc = String(tierObj?.description || '').trim();
  const tierIdLower = tierId.toLowerCase();
  const tierText = `${tierId} ${rawName} ${rawDesc}`;
  const tierMultiplier = /(?:^|[-_\s])5x(?:$|[-_\s])|ultra[-_]?lite/i.test(tierText)
    ? '5x'
    : /(?:^|[-_\s])20x(?:$|[-_\s])/i.test(tierText) ||
        tierIdLower === 'g1-ultra-tier' ||
        (/^g1-ultra(?:-[a-z0-9]+)?-tier$/i.test(tierIdLower) && !/lite|5x/i.test(tierIdLower))
      ? '20x'
      : '';
  const tierName =
    rawName ||
    (/ultra/i.test(tierIdLower)
      ? 'Google AI Ultra'
      : /pro/i.test(tierIdLower)
        ? 'Google AI Pro'
        : /free|standard/i.test(tierIdLower)
          ? 'Google AI Free'
          : '');
  if (!tierName && !tierId) return null;
  return { tierId, tierName: tierName || 'Google AI', tierMultiplier };
}

export async function retrieveCredentialQuota(accessToken, fetchFn = fetchGoogleAccount) {
  let preferredHost = '';
  async function post(method, data, retryWithoutProject = true) {
    const hosts = preferredHost
      ? [preferredHost, ...CLOUD_CODE_HOSTS.filter((h) => h !== preferredHost)]
      : CLOUD_CODE_HOSTS;
    for (const host of hosts) {
      const response = await fetchFn(`https://${host}/v1internal:${method}`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4500),
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', 'User-Agent': ACCOUNT_USER_AGENT },
        body: JSON.stringify(data),
      }).catch(() => null);
      if (response?.ok) {
        const payload = await response.json().catch(() => null);
        const result = payload?.response ?? payload;
        const valid = method === 'loadCodeAssist' ? result && typeof result === 'object' :
          method === 'fetchAvailableModels' ? result?.models && typeof result.models === 'object' :
            Array.isArray(result?.groups) || Array.isArray(result?.quotaSummary?.groups) || Array.isArray(result?.buckets);
        if (valid) {
          preferredHost = host;
          return result;
        }
      }
      if (response?.status === 401) throw new Error('credentialRejected');
      if (response?.status === 403 && data.project && retryWithoutProject) return post(method, {}, false);
    }
    return null;
  }

  const setup = await post('loadCodeAssist', { metadata: { ideType: 'ANTIGRAVITY' } });
  const project = setup?.cloudaicompanionProject?.id || setup?.cloudaicompanionProject;
  if (!setup) throw new Error('quotaUnavailable');
  const tierInfo = resolveSetupTierInfo(setup);
  const request = typeof project === 'string' && project ? { project } : {};
  const clientConfigs = setup.cascadeModelConfigData?.clientModelConfigs;
  const [summary, available] = await Promise.all([
    post('retrieveUserQuotaSummary', request),
    Array.isArray(clientConfigs) && clientConfigs.length ? null : post('fetchAvailableModels', request),
  ]);
  const configs = Array.isArray(clientConfigs) && clientConfigs.length ? clientConfigs :
    Object.entries(available?.models || {}).filter(([, model]) => model?.quotaInfo && !model.disabled)
      .map(([modelId, model]) => ({ modelId, modelOrAlias: { model: modelId }, label: model.displayName, quotaInfo: model.quotaInfo }));
  const raw = summary?.quotaSummary ?? summary;
  if (!Array.isArray(raw?.groups) && !Array.isArray(raw?.buckets) && !configs.length) throw new Error('quotaUnavailable');
  const adaptBuckets = (buckets) => (Array.isArray(buckets) ? buckets : []).map((bucket) => ({
    ...bucket,
    bucketId: bucket?.bucketId ?? bucket?.bucket_id,
    remainingFraction: bucket?.remainingFraction ?? bucket?.remaining_fraction,
    resetTime: bucket?.resetTime ?? bucket?.reset_time,
  }));
  const quota = {
    groups: (Array.isArray(raw?.groups) ? raw.groups : []).map((group) => ({
      ...group, displayName: group?.displayName || group?.name, buckets: adaptBuckets(group?.buckets),
    })),
    buckets: adaptBuckets(raw?.buckets),
  };
  const { quotaPoolsMap } = buildOfficialQuotaPools(quota, configs);
  const pools = Array.from(quotaPoolsMap.values()).filter(({ isAvailable }) => isAvailable).map((pool) => ({
    poolKey: pool.poolKey,
    poolLabel: pool.poolLabel,
    remainingPct: pool.remainingPct,
    weeklyRemainingPct: pool.weeklyRemainingPct,
    resetTime: pool.resetTime,
    weeklyResetTime: pool.weeklyResetTime,
  }));
  if (tierInfo) {
    Object.defineProperty(pools, 'tierInfo', { value: tierInfo, enumerable: false });
    Object.defineProperty(pools, 'tierName', { value: tierInfo.tierName, enumerable: false });
  }
  return pools;
}
