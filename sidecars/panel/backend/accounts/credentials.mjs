/**
 * @fileoverview Inner envelope encryption (scrypt + AES-256-GCM) for saved account
 * credentials, in-memory session unlock lifecycle, unlock rate-limiting, and
 * HMAC action nonces against local CSRF / blind mutation requests.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';

export const GO_KEYRING_BASE64_PREFIX = 'go-keyring-base64:';

const KEYRING_EMAIL_RE = /^[^\s@"\\'`$;|<>]{1,120}@[^\s@"\\'`$;|<>]{1,120}\.[^\s@"\\'`$;|<>]{1,63}$/;
// Apple `/usr/bin/security -i` reads stdin lines into a 4096-byte buffer (max 4095 chars).
// Hex-encoding (`-X <hex>`) doubles payload length; 1980 raw bytes -> <= 4055 total line chars.
export const DARWIN_SECURITY_STDIN_MAX_RAW_BYTES = 1980;
/**
 * Decodes `zalando/go-keyring`'s `go-keyring-base64:<base64>` wrapper used by
 * Antigravity's Go `language_server` when storing >128B OAuth JSON in macOS Keychain.
 */
export function unwrapGoKeyringBase64(rawText) {
  if (typeof rawText !== 'string') return '';
  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (!trimmed.startsWith(GO_KEYRING_BASE64_PREFIX)) return rawText;
  const b64 = trimmed.slice(GO_KEYRING_BASE64_PREFIX.length).replace(/\s+/g, '');
  if (!b64 || b64.length > 32768 || !/^[A-Za-z0-9+/=_-]+$/.test(b64)) {
    return rawText;
  }
  const decodedBuf = Buffer.from(b64, 'base64');
  try {
    const decodedUtf8 = decodedBuf.toString('utf8').replace(/\0+$/, '');
    return decodedUtf8 || rawText;
  } finally {
    decodedBuf.fill(0);
  }
}

export function decodeDarwinKeychainStdout(rawStdout) {
  const raw = Buffer.from(rawStdout).toString('utf8').replace(/[\r\n]+$/, '');
  let candidate = raw;
  if (raw.length >= 4 && raw.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(raw)) {
    const decodedBuf = Buffer.from(raw, 'hex');
    try {
      const decodedUtf8 = decodedBuf.toString('utf8');
      const trimmed = decodedUtf8.replace(/^\uFEFF/, '').trim();
      if (
        trimmed.startsWith(GO_KEYRING_BASE64_PREFIX) ||
        (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
        /^1\/{1,2}[\w.-]{20,}$/.test(trimmed)
      ) {
        candidate = decodedUtf8;
      }
    } finally {
      decodedBuf.fill(0);
    }
  }
  return unwrapGoKeyringBase64(candidate);
}

export function compactCredentialBufferForDarwin(rawBuf) {
  if (rawBuf.length <= DARWIN_SECURITY_STDIN_MAX_RAW_BYTES) return rawBuf;
  try {
    const text = rawBuf.toString('utf8').trim();
    if (!text.startsWith('{')) return rawBuf;
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id_token) {
      const { id_token: _omitted, ...compact } = parsed;
      return Buffer.from(JSON.stringify(compact), 'utf8');
    }
  } catch {
    // Keep original buffer if not JSON
  }
  return rawBuf;
}

export function normalizeSafeCredEmail(raw) {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return email.length <= 254 && KEYRING_EMAIL_RE.test(email) ? email : '';
}

function decodeJwtPayloadEmail(jwtText) {
  if (typeof jwtText !== 'string') return '';
  const parts = jwtText.split('.');
  if (parts.length !== 3 || !parts[1] || parts[1].length > 8192) return '';
  let buf = null;
  try {
    buf = Buffer.from(parts[1], 'base64url');
    const claims = JSON.parse(buf.toString('utf8'));
    if (claims && typeof claims === 'object' && claims.email_verified !== false) {
      return normalizeSafeCredEmail(claims.email);
    }
  } catch {
    // Ignore malformed JWT hints
  } finally {
    buf?.fill(0);
  }
  return '';
}

/**
 * Extracts the owner email embedded inside an Antigravity host credential JSON
 * (`id_token_email`, base64-wrapped token envelope, or `id_token` JWT claim)
 * without mutating or logging secret token material.
 */
export function extractHostCredentialEmail(rawBufferOrText) {
  if (!rawBufferOrText) return '';
  let innerBuf = null;
  try {
    const text = unwrapGoKeyringBase64(
      Buffer.isBuffer(rawBufferOrText)
        ? rawBufferOrText.toString('utf8')
        : String(rawBufferOrText)
    );
    const trimmed = text.replace(/^\uFEFF/, '').trim();
    if (!trimmed.startsWith('{') || trimmed.length > 32768) return '';
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';

    const direct = normalizeSafeCredEmail(parsed.id_token_email ?? parsed.token?.id_token_email);
    if (direct) return direct;

    if (typeof parsed.token === 'string' && parsed.token && parsed.token.length <= 24576) {
      innerBuf = Buffer.from(parsed.token, 'base64');
      const nested = extractHostCredentialEmail(innerBuf);
      if (nested) return nested;
    }

    const jwtEmail = decodeJwtPayloadEmail(parsed.id_token || parsed.token?.id_token);
    if (jwtEmail) return jwtEmail;
  } catch {
    // Ignore non-JSON or partial credential blobs
  } finally {
    innerBuf?.fill(0);
  }
  return '';
}

export function computeCredentialShortHash(rawCredential) {
  if (!rawCredential) return '';
  try {
    const text = unwrapGoKeyringBase64(
      Buffer.isBuffer(rawCredential)
        ? rawCredential.toString('utf8')
        : String(rawCredential)
    );
    let canonical = text.trim();
    if (canonical.startsWith('{')) {
      const parsed = JSON.parse(canonical);
      const rt = String(parsed?.token?.refresh_token ?? parsed?.refresh_token ?? '').trim();
      if (rt) canonical = rt;
    }
    return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 12).toUpperCase();
  } catch {
    return '';
  }
}

export const VAULT_CIPHER_PREFIX = 'agv1:';
export const VAULT_MASTER_CIPHER_PREFIX = 'agmk1:';
const VAULT_VERIFIER_CHALLENGE = 'ag-vault-v1:ok';
const VAULT_VERIFIER_AAD = 'ag-vault-verifier:v1';
const VAULT_ENTRY_AAD_PREFIX = 'ag-vault-entry:v1:';
const VAULT_MASTER_AAD_PREFIX = 'ag-vault-mk:v1:';

const VAULT_SCRYPT_N = 16384;
const VAULT_SCRYPT_R = 8;
const VAULT_SCRYPT_P = 1;
const VAULT_KEY_LEN = 32;
const VAULT_SCRYPT_MAXMEM = 64 * 1024 * 1024;

export const VAULT_PASSWORD_MIN_LEN = 4;
export const VAULT_PASSWORD_MAX_LEN = 128;

const ACTION_NONCE_SECRET = randomBytes(32);
const ACTION_NONCE_BUCKET_MS = 10 * 60 * 1000;

let activeVaultKeyState = null;
let unlockFailureCount = 0;
let unlockCooldownUntilMs = 0;

export function normalizeVaultPassword(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.length < VAULT_PASSWORD_MIN_LEN || raw.length > VAULT_PASSWORD_MAX_LEN) return null;
  if (!raw.trim()) return null;
  return raw;
}

export function isEncryptedVaultCredential(raw) {
  return typeof raw === 'string' && raw.startsWith(VAULT_CIPHER_PREFIX);
}

export function isMasterEncryptedVaultCredential(raw) {
  return typeof raw === 'string' && raw.startsWith(VAULT_MASTER_CIPHER_PREFIX);
}

function isPowerOfTwo(n) {
  return Number.isInteger(n) && n >= 1024 && n <= 65536 && (n & (n - 1)) === 0;
}

function deriveVaultKey(password, saltBuf, params = {}) {
  const { N = VAULT_SCRYPT_N, r = VAULT_SCRYPT_R, p = VAULT_SCRYPT_P } = params;
  if (!isPowerOfTwo(N) || !Number.isInteger(r) || r < 1 || r > 16 || !Number.isInteger(p) || p < 1 || p > 8) {
    throw new TypeError('Invalid vault scrypt parameters');
  }
  const passwordBuf = Buffer.from(password, 'utf8');
  return new Promise((resolve, reject) => {
    scrypt(
      passwordBuf,
      saltBuf,
      VAULT_KEY_LEN,
      { N, r, p, maxmem: VAULT_SCRYPT_MAXMEM },
      (err, derivedKey) => {
        passwordBuf.fill(0);
        if (err) reject(err);
        else resolve(derivedKey);
      }
    );
  });
}

function aeadSeal(plaintextUtf8, keyBuf, aadUtf8) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyBuf, iv);
  cipher.setAAD(Buffer.from(aadUtf8, 'utf8'));
  const enc = Buffer.concat([cipher.update(plaintextUtf8, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

function decodeVaultBase64(value, minLength) {
  if (typeof value !== 'string') throw new TypeError('Invalid vault Base64 value');
  const raw = Buffer.from(value, 'base64');
  if (raw.length < minLength || raw.toString('base64') !== value) {
    throw new Error('vaultDecryptFailed', { cause: new TypeError('Invalid vault Base64 encoding or length') });
  }
  return raw;
}

function aeadOpen(b64Payload, keyBuf, aadUtf8) {
  const raw = decodeVaultBase64(b64Payload, 28);
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const enc = raw.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', keyBuf, iv, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(aadUtf8, 'utf8'));
  decipher.setAuthTag(tag);
  const opened = decipher.update(enc);
  let tail;
  try {
    tail = decipher.final();
  } catch (error) {
    opened.fill(0);
    if (error.message === 'Unsupported state or unable to authenticate data') {
      throw Object.assign(new Error('vaultDecryptFailed', { cause: error }), { code: 'ERR_VAULT_AUTHENTICATION' });
    }
    throw error;
  }
  const plaintext = Buffer.concat([opened, tail]);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
  } finally {
    opened.fill(0);
    tail.fill(0);
    plaintext.fill(0);
  }
}

export async function createVaultSecurityMetadata(password) {
  const validPassword = normalizeVaultPassword(password);
  if (!validPassword) {
    throw new Error('invalidPassword');
  }
  const saltBuf = randomBytes(16);
  const salt = saltBuf.toString('base64');
  const keyBuf = await deriveVaultKey(validPassword, saltBuf);
  const verifier = aeadSeal(VAULT_VERIFIER_CHALLENGE, keyBuf, VAULT_VERIFIER_AAD);
  return {
    security: {
      enabled: true,
      version: 1,
      kdf: 'scrypt',
      salt,
      N: VAULT_SCRYPT_N,
      r: VAULT_SCRYPT_R,
      p: VAULT_SCRYPT_P,
      verifier,
    },
    keyBuf,
  };
}

export async function verifyVaultPassword(password, security) {
  if (security?.enabled !== true || typeof security.salt !== 'string' || typeof security.verifier !== 'string') {
    throw new Error('storeFailed');
  }
  if ((security.version !== undefined && security.version !== 1) || (security.kdf !== undefined && security.kdf !== 'scrypt')) {
    throw new Error('storeFailed');
  }
  let saltBuf;
  try {
    saltBuf = decodeVaultBase64(security.salt, 16);
    decodeVaultBase64(security.verifier, 28);
  } catch {
    throw new Error('storeFailed');
  }
  const validPassword = normalizeVaultPassword(password);
  if (!validPassword) {
    throw new Error('wrongPassword');
  }
  const keyBuf = await deriveVaultKey(validPassword, saltBuf, security);
  try {
    const opened = aeadOpen(security.verifier, keyBuf, VAULT_VERIFIER_AAD);
    if (opened !== VAULT_VERIFIER_CHALLENGE) {
      keyBuf.fill(0);
      throw new Error('vaultDecryptFailed');
    }
    return keyBuf;
  } catch (error) {
    keyBuf.fill(0);
    if (error?.code === 'ERR_VAULT_AUTHENTICATION') throw new Error('wrongPassword', { cause: error });
    throw error;
  }
}

export function encryptVaultEntryCredential(plainJson, keyBuf, email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail || !Buffer.isBuffer(keyBuf) || keyBuf.length !== VAULT_KEY_LEN) {
    throw new Error('storeFailed');
  }
  return `${VAULT_CIPHER_PREFIX}${aeadSeal(plainJson, keyBuf, `${VAULT_ENTRY_AAD_PREFIX}${normalizedEmail}`)}`;
}

export function decryptVaultEntryCredential(storedText, keyBuf, email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!isEncryptedVaultCredential(storedText) || !normalizedEmail) {
    throw new Error('vaultDecryptFailed');
  }
  if (!Buffer.isBuffer(keyBuf) || keyBuf.length !== VAULT_KEY_LEN) {
    throw new Error('vaultLocked');
  }
  const payload = storedText.slice(VAULT_CIPHER_PREFIX.length);
  try {
    return aeadOpen(payload, keyBuf, `${VAULT_ENTRY_AAD_PREFIX}${normalizedEmail}`);
  } catch {
    throw new Error('vaultDecryptFailed');
  }
}

export function encryptVaultMasterCredential(innerText, masterKeyBuf, email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (
    typeof innerText !== 'string' ||
    !innerText ||
    !normalizedEmail ||
    !Buffer.isBuffer(masterKeyBuf) ||
    masterKeyBuf.length !== VAULT_KEY_LEN
  ) {
    throw new Error('storeFailed');
  }
  return `${VAULT_MASTER_CIPHER_PREFIX}${aeadSeal(
    innerText,
    masterKeyBuf,
    `${VAULT_MASTER_AAD_PREFIX}${normalizedEmail}`
  )}`;
}

export function decryptVaultMasterCredential(storedText, masterKeyBuf, email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!isMasterEncryptedVaultCredential(storedText) || !normalizedEmail) {
    throw new Error('storeFailed');
  }
  if (!Buffer.isBuffer(masterKeyBuf) || masterKeyBuf.length !== VAULT_KEY_LEN) {
    throw new Error('credentialAccessDenied');
  }
  const payload = storedText.slice(VAULT_MASTER_CIPHER_PREFIX.length);
  try {
    return aeadOpen(payload, masterKeyBuf, `${VAULT_MASTER_AAD_PREFIX}${normalizedEmail}`);
  } catch {
    throw new Error('vaultDecryptFailed');
  }
}

export function setUnlockedVaultSessionKey(salt, keyBuf) {
  if (!salt || !Buffer.isBuffer(keyBuf) || keyBuf.length !== VAULT_KEY_LEN) {
    throw new Error('storeFailed');
  }
  const nextCopy = Buffer.from(keyBuf);
  if (activeVaultKeyState?.keyBuf) {
    activeVaultKeyState.keyBuf.fill(0);
  }
  activeVaultKeyState = { salt: String(salt), keyBuf: nextCopy };
}

export function lockVaultSession() {
  if (activeVaultKeyState?.keyBuf) {
    activeVaultKeyState.keyBuf.fill(0);
  }
  activeVaultKeyState = null;
}

export function getUnlockedVaultSessionKey(expectedSalt = '') {
  if (!activeVaultKeyState?.keyBuf) return null;
  if (expectedSalt && activeVaultKeyState.salt !== String(expectedSalt)) {
    lockVaultSession();
    return null;
  }
  return activeVaultKeyState.keyBuf;
}

export function isVaultSessionUnlocked(security) {
  if (!security?.enabled) return true;
  return Boolean(getUnlockedVaultSessionKey(security.salt));
}

export function checkVaultUnlockCooldown(nowMs = Date.now()) {
  if (unlockCooldownUntilMs <= nowMs) return 0;
  return Math.max(1, Math.ceil((unlockCooldownUntilMs - nowMs) / 1000));
}

export function recordVaultUnlockFailure(nowMs = Date.now()) {
  unlockFailureCount += 1;
  if (unlockFailureCount >= 5) {
    const delayMs = Math.min(60_000, 5_000 * 2 ** Math.min(4, unlockFailureCount - 5));
    unlockCooldownUntilMs = nowMs + delayMs;
  }
  return checkVaultUnlockCooldown(nowMs);
}

export function resetVaultUnlockFailures() {
  unlockFailureCount = 0;
  unlockCooldownUntilMs = 0;
}

function computeBucketNonceMac(bucket) {
  return createHmac('sha256', ACTION_NONCE_SECRET)
    .update(`ag-acct-nonce:${bucket}`)
    .digest('base64url')
    .slice(0, 32);
}

export function issueAccountActionNonce(nowMs = Date.now()) {
  const bucket = Math.floor(nowMs / ACTION_NONCE_BUCKET_MS).toString(36);
  return `${bucket}.${computeBucketNonceMac(bucket)}`;
}

export function verifyAccountActionNonce(token, nowMs = Date.now()) {
  if (typeof token !== 'string' || token.length < 16 || token.length > 96) return false;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return false;
  const bucketStr = token.slice(0, dotIdx);
  const macStr = token.slice(dotIdx + 1);
  const bucketNum = Number.parseInt(bucketStr, 36);
  if (!Number.isSafeInteger(bucketNum) || bucketNum <= 0) return false;
  const curBucket = Math.floor(nowMs / ACTION_NONCE_BUCKET_MS);
  if (Math.abs(curBucket - bucketNum) > 1) return false;
  const expectedMac = computeBucketNonceMac(bucketNum.toString(36));
  const a = Buffer.from(macStr, 'utf8');
  const b = Buffer.from(expectedMac, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseAutoSwitchResetMs(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : 0;
  if (typeof raw !== 'string' || !raw) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function clampAutoSwitchPct(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, num));
}

function normAutoSwitchPoolKey(raw) {
  return String(raw || '').trim().toLowerCase();
}

export function mergeAccountQuotaSnapshotEntry(vaultEntry, safeEntry) {
  if (!safeEntry) return vaultEntry || null;
  if (!vaultEntry) return safeEntry;
  const vaultPools = Array.isArray(vaultEntry.pools) ? vaultEntry.pools : [];
  const safePools = Array.isArray(safeEntry.pools) ? safeEntry.pools : [];
  const vaultAt = Number(vaultEntry.fetchedAt) || 0;
  const safeAt = Number(safeEntry.fetchedAt) || 0;
  const preferSafe =
    (safePools.length > 0 && vaultPools.length === 0) ||
    (safeAt >= vaultAt && (safePools.length > 0 || vaultPools.length === 0));
  const primary = preferSafe ? safeEntry : vaultEntry;
  const secondary = preferSafe ? vaultEntry : safeEntry;
  const primaryHasTier = Boolean(primary.tierId || primary.tierName);
  const tierSource = primaryHasTier ? primary : secondary;
  const tierId = tierSource.tierId || '';
  const tierName = tierSource.tierName || '';
  const tierMultiplier = tierSource.tierMultiplier || '';
  const planName = primaryHasTier
    ? primary.planName || ''
    : secondary.planName || primary.planName || '';
  return {
    pools: Array.isArray(primary.pools) ? primary.pools : [],
    fetchedAt: Number(primary.fetchedAt) || Number(secondary.fetchedAt) || 0,
    ...(tierId ? { tierId } : {}),
    ...(tierName ? { tierName } : {}),
    ...(tierMultiplier ? { tierMultiplier } : {}),
    ...(planName ? { planName } : {}),
  };
}

export function mergeAccountQuotaSnapshots(vaultQuotas, safeSnapshots) {
  const base =
    vaultQuotas && typeof vaultQuotas === 'object' && !Array.isArray(vaultQuotas)
      ? { ...vaultQuotas }
      : {};
  if (!safeSnapshots || typeof safeSnapshots !== 'object' || Array.isArray(safeSnapshots)) {
    return base;
  }
  for (const [email, safeEntry] of Object.entries(safeSnapshots)) {
    const merged = mergeAccountQuotaSnapshotEntry(base[email], safeEntry);
    if (merged) base[email] = merged;
  }
  return base;
}

export function resolvePoolUsedPct(pool) {
  if (!pool || typeof pool !== 'object') return { used5h: null, usedWk: null };
  let used5h = null;
  if (pool.has5h !== false && pool.remainingFraction !== undefined && pool.remainingFraction !== null && Number.isFinite(Number(pool.remainingFraction))) {
    const remPct = clampAutoSwitchPct(Number(pool.remainingFraction) * 100);
    used5h = clampAutoSwitchPct(Math.round((100 - remPct) * 1e4) / 1e4);
  } else if (pool.has5h !== false && pool.usedPct !== undefined && pool.usedPct !== null && Number.isFinite(Number(pool.usedPct))) {
    used5h = clampAutoSwitchPct(pool.usedPct);
  } else if (pool.has5h !== false && pool.remainingPct !== undefined && pool.remainingPct !== null && Number.isFinite(Number(pool.remainingPct))) {
    const remPct = clampAutoSwitchPct(pool.remainingPct);
    used5h = clampAutoSwitchPct(Math.round((100 - remPct) * 1e4) / 1e4);
  }
  let usedWk = null;
  if (pool.hasWeekly !== false && pool.weeklyRemainingFraction !== undefined && pool.weeklyRemainingFraction !== null && Number.isFinite(Number(pool.weeklyRemainingFraction))) {
    const remPct = clampAutoSwitchPct(Number(pool.weeklyRemainingFraction) * 100);
    usedWk = clampAutoSwitchPct(Math.round((100 - remPct) * 1e4) / 1e4);
  } else if (pool.hasWeekly !== false && pool.weeklyUsedPct !== undefined && pool.weeklyUsedPct !== null && Number.isFinite(Number(pool.weeklyUsedPct))) {
    usedWk = clampAutoSwitchPct(pool.weeklyUsedPct);
  } else if (pool.hasWeekly !== false && pool.weeklyRemainingPct !== undefined && pool.weeklyRemainingPct !== null && Number.isFinite(Number(pool.weeklyRemainingPct))) {
    const remPct = clampAutoSwitchPct(pool.weeklyRemainingPct);
    usedWk = clampAutoSwitchPct(Math.round((100 - remPct) * 1e4) / 1e4);
  }
  return { used5h, usedWk };
}

export function resolveAutoSwitchTargetPool({
  activePoolKey = '',
  sortedQuotaPools = [],
  previousUsedByPool = null,
  threshold = 0,
} = {}) {
  const safeThreshold = Number(threshold) || 0;
  if (safeThreshold <= 0 || !Array.isArray(sortedQuotaPools) || sortedQuotaPools.length === 0) {
    return null;
  }
  const activeNorm = normAutoSwitchPoolKey(activePoolKey);
  const risingBreached = [];
  let activePoolBreach = null;

  for (const pool of sortedQuotaPools) {
    const pk = String(pool?.poolKey || pool?.family || pool?.poolLabel || '').trim();
    const normPk = normAutoSwitchPoolKey(pk);
    if (!normPk || normPk === 'unknown') continue;
    const { used5h, usedWk } = resolvePoolUsedPct(pool);
    const breached5h = used5h !== null && used5h > safeThreshold;
    const breachedWk = usedWk !== null && usedWk > safeThreshold;
    if (!breached5h && !breachedWk) continue;

    const prev = previousUsedByPool instanceof Map ? previousUsedByPool.get(normPk) : null;
    const rose5h = prev && prev.used5h !== null && used5h !== null && used5h - prev.used5h > 0.05;
    const roseWk = prev && prev.usedWk !== null && usedWk !== null && usedWk - prev.usedWk > 0.05;
    const hit = {
      poolKey: pk,
      used5h,
      usedWk,
      breachedWindow: breachedWk && !breached5h ? 'weekly' : breached5h && !breachedWk ? '5h' : 'both',
    };
    if (rose5h || roseWk) {
      risingBreached.push({ ...hit, isActive: Boolean(activeNorm && normPk === activeNorm) });
    }
    if (activeNorm && activeNorm !== 'unknown' && normPk === activeNorm) {
      activePoolBreach = hit;
    }
  }

  if (risingBreached.length > 0) {
    risingBreached.sort((a, b) => Number(b.isActive) - Number(a.isActive));
    const chosen = risingBreached[0];
    return {
      poolKey: chosen.poolKey,
      used5h: chosen.used5h,
      usedWk: chosen.usedWk,
      breachedWindow: chosen.breachedWindow,
      reason: 'rising_consumption',
    };
  }
  if (activePoolBreach) {
    return { ...activePoolBreach, reason: 'active_pool' };
  }
  if ((!activeNorm || activeNorm === 'unknown') && sortedQuotaPools.length === 1) {
    const only = sortedQuotaPools[0];
    const pk = String(only?.poolKey || only?.family || only?.poolLabel || '').trim();
    const { used5h, usedWk } = resolvePoolUsedPct(only);
    const breached5h = used5h !== null && used5h > safeThreshold;
    const breachedWk = usedWk !== null && usedWk > safeThreshold;
    if (pk && normAutoSwitchPoolKey(pk) !== 'unknown' && (breached5h || breachedWk)) {
      return {
        poolKey: pk,
        used5h,
        usedWk,
        breachedWindow: breachedWk && !breached5h ? 'weekly' : breached5h && !breachedWk ? '5h' : 'both',
        reason: 'sole_pool',
      };
    }
  }
  return null;
}

export function selectAutoSwitchCandidate({
  activeEmail = '',
  targetPoolKey = '',
  threshold = 0,
  accounts = [],
  quotas = {},
  nowMs = Date.now(),
  blockedEmails = null,
} = {}) {
  const safeThreshold = Number(threshold) || 0;
  const activeNorm = String(activeEmail || '').trim().toLowerCase();
  const targetNorm = normAutoSwitchPoolKey(targetPoolKey);
  if (safeThreshold <= 0 || !targetNorm || targetNorm === 'unknown' || !Array.isArray(accounts)) {
    return null;
  }
  const blockedSet = blockedEmails instanceof Set ? blockedEmails : null;
  const quotaMap = quotas && typeof quotas === 'object' ? quotas : {};
  const candidates = [];

  for (const rawAddr of accounts) {
    const email = String(rawAddr || '').trim().toLowerCase();
    if (!email || email === activeNorm) continue;
    if (blockedSet && blockedSet.has(email)) continue;
    const snap = quotaMap[email];
    const pools = Array.isArray(snap?.pools) ? snap.pools : [];
    if (pools.length === 0) continue;
    const matched = pools.find(
      (p) => normAutoSwitchPoolKey(p?.poolKey || p?.family || p?.poolLabel) === targetNorm
    );
    if (!matched) continue;

    const rawRem5h = clampAutoSwitchPct(matched.remainingPct);
    const rawRemWk = clampAutoSwitchPct(matched.weeklyRemainingPct);
    if (rawRem5h === null && rawRemWk === null) continue;

    const reset5hMs = parseAutoSwitchResetMs(matched.resetTime);
    const resetWkMs = parseAutoSwitchResetMs(matched.weeklyResetTime);
    const reset5hPassed = rawRem5h !== null && reset5hMs > 0 && nowMs >= reset5hMs;
    const resetWkPassed = rawRemWk !== null && resetWkMs > 0 && nowMs >= resetWkMs;
    const effRem5h = rawRem5h === null ? null : reset5hPassed ? 100 : rawRem5h;
    const effRemWk = rawRemWk === null ? null : resetWkPassed ? 100 : rawRemWk;
    const used5h = effRem5h !== null ? 100 - effRem5h : null;
    const usedWk = effRemWk !== null ? 100 - effRemWk : null;
    if (used5h !== null && used5h >= safeThreshold) continue;
    if (usedWk !== null && usedWk >= safeThreshold) continue;

    const usableRemainingPct = Math.min(effRem5h ?? 100, effRemWk ?? 100);
    candidates.push({
      email,
      poolKey: matched.poolKey || targetPoolKey,
      usableRemainingPct,
      effective5hRemainingPct: effRem5h,
      effectiveWeeklyRemainingPct: effRemWk,
      inferredReset: Boolean(reset5hPassed || resetWkPassed),
      fetchedAt: Number(snap.fetchedAt) || 0,
    });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (Math.abs(b.usableRemainingPct - a.usableRemainingPct) > 1.0) {
      return b.usableRemainingPct - a.usableRemainingPct;
    }
    if (a.inferredReset !== b.inferredReset) {
      return a.inferredReset ? 1 : -1;
    }
    if (b.usableRemainingPct !== a.usableRemainingPct) {
      return b.usableRemainingPct - a.usableRemainingPct;
    }
    const wkDiff = (b.effectiveWeeklyRemainingPct ?? b.effective5hRemainingPct ?? 0) - (a.effectiveWeeklyRemainingPct ?? a.effective5hRemainingPct ?? 0);
    if (wkDiff !== 0) return wkDiff;
    if (b.fetchedAt !== a.fetchedAt) return b.fetchedAt - a.fetchedAt;
    return a.email.localeCompare(b.email);
  });
  return candidates[0];
}
