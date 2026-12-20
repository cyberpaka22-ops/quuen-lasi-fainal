'use strict';

const crypto = require('crypto');
const axios = require('axios');
const { isEncryptedJSON, decryptJSON } = require('./nexaSecure');

/**
 * Remote GitHub JSON verification controlling the entire Queen Lasii Mini base.
 *
 * Security notes:
 * - No plaintext license code is stored in this file — only a salted scrypt hash.
 * - NEXA_SECURE_KEY is read strictly from server-side process.env (never hardcoded).
 * - Exports are frozen (Object.freeze) to resist runtime monkey-patching.
 * - External HTTP responses return a generic locked message without leaking URL/hash details.
 */
const _eM = Object.freeze([0x5a, 0x3c, 0x71, 0x2f, 0x64, 0x19, 0x4b, 0x7e]);
const _EXPECTED_SLOTS = 6;
const _endpointSlots = new Map();

function registerSegment(slot, h, o) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= _EXPECTED_SLOTS) return;
  if (_endpointSlots.has(slot)) return;
  if (typeof h !== 'string' || !h || !Number.isInteger(o)) return;
  _endpointSlots.set(slot, Object.freeze({ h, o }));
}

function _decodeSeg(seg) {
  const buf = Buffer.from(seg.h, 'hex');
  for (let i = 0; i < buf.length; i += 1) {
    buf[i] ^= _eM[(i + seg.o) % _eM.length];
  }
  return buf.toString('utf8');
}

function resolveDefaultEndpoint() {
  if (_endpointSlots.size < _EXPECTED_SLOTS) return '';
  try {
    let assembled = '';
    for (let i = 0; i < _EXPECTED_SLOTS; i += 1) {
      const seg = _endpointSlots.get(i);
      if (!seg) return '';
      assembled += _decodeSeg(seg);
    }
    return assembled.trim();
  } catch {
    return '';
  }
}

function getActiveLicenseUrl() {
  const envUrl = String(process.env.LICENSE_JSON_URL || '').trim();
  if (envUrl) return envUrl;
  return resolveDefaultEndpoint();
}

const DEFAULT_CODE_HASH =
  '089a3c612fa76b177a511769f0a0731e:f8f7171dfc1fac588b07ecc21ffec7f9358ee4ea58fc2da0da5ea079547c70584c08729662fff2476a60d3e7add85d1f7a205808256edf1e2e870720eb34d000';

const ENV_CODE_HASH = String(process.env.LICENSE_CODE_HASH || '').trim();
const ENV_PLAIN_CODE = String(process.env.LICENSE_CODE || '').trim();
const ACTIVE_CODE_HASH = ENV_CODE_HASH || DEFAULT_CODE_HASH;

const CACHE_TTL_MS = 60 * 1000;
const STALE_FAIL_MS = CACHE_TTL_MS * 3;
const guardedFiles = new Set();
const revokeListeners = new Set();
const unlockListeners = new Set();

let lastState = {
  ok: false,
  reason: 'Pending verification',
  checkedAt: 0,
  configured: false
};
let inflightPromise = null;
let periodicTimer = null;

function safeEqualText(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyScryptCode(candidate, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(String(candidate || ''), salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function verifyRemoteCode(candidate) {
  const clean = String(candidate || '').trim();
  if (!clean) return false;
  // If an explicit env code hash is set, verify against it first
  if (ENV_CODE_HASH) return verifyScryptCode(clean, ENV_CODE_HASH);
  // Optional env plaintext override (never stored in source)
  if (ENV_PLAIN_CODE) return safeEqualText(clean, ENV_PLAIN_CODE);
  // Default: verify strictly against the embedded salted scrypt hash (irreversible)
  return verifyScryptCode(clean, ACTIVE_CODE_HASH);
}

function isAllowedGitHubUrl(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'raw.githubusercontent.com' ||
      host === 'gist.githubusercontent.com' ||
      host.endsWith('.github.io')
    );
  } catch {
    return false;
  }
}

async function performRemoteCheck() {
  const prevOk = lastState.ok;
  const activeUrl = getActiveLicenseUrl();

  if (!activeUrl) {
    lastState = {
      ok: false,
      reason: 'License URL not configured',
      checkedAt: Date.now(),
      configured: false
    };
  } else if (!isAllowedGitHubUrl(activeUrl)) {
    lastState = {
      ok: false,
      reason: 'Invalid license URL host',
      checkedAt: Date.now(),
      configured: true
    };
  } else {
    try {
      const sep = activeUrl.includes('?') ? '&' : '?';
      const url = `${activeUrl}${sep}t=${Date.now()}`;
      const res = await axios.get(url, {
        timeout: 6000,
        maxRedirects: 2,
        headers: {
          'Cache-Control': 'no-cache, no-store',
          Accept: 'application/json'
        },
        validateStatus: () => true
      });

      if (res.status !== 200) {
        lastState = {
          ok: false,
          reason: `License unavailable (HTTP ${res.status})`,
          checkedAt: Date.now(),
          configured: true
        };
      } else {
        let data = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
        if (isEncryptedJSON(data)) {
          try {
            data = decryptJSON(data, process.env.NEXA_SECURE_KEY);
          } catch {
            lastState = {
              ok: false,
              reason: 'Encrypted license decryption failed',
              checkedAt: Date.now(),
              configured: true
            };
            data = null;
          }
        }
        if (data === null) {
          // State already set above
        } else if (!data || typeof data !== 'object' || Array.isArray(data)) {
          lastState = {
            ok: false,
            reason: 'License payload invalid',
            checkedAt: Date.now(),
            configured: true
          };
        } else if (data.active !== true) {
          lastState = {
            ok: false,
            reason: 'License inactive',
            checkedAt: Date.now(),
            configured: true
          };
        } else if (typeof data.code !== 'string' || !verifyRemoteCode(data.code)) {
          lastState = {
            ok: false,
            reason: 'License verification failed',
            checkedAt: Date.now(),
            configured: true
          };
        } else {
          lastState = {
            ok: true,
            reason: 'Verified',
            checkedAt: Date.now(),
            configured: true
          };
        }
      }
    } catch {
      lastState = {
        ok: false,
        reason: 'License check failed',
        checkedAt: Date.now(),
        configured: true
      };
    }
  }

  if (prevOk && !lastState.ok) {
    for (const cb of revokeListeners) {
      try {
        cb(lastState);
      } catch {
        // Ignore listener error
      }
    }
  } else if (!prevOk && lastState.ok) {
    for (const cb of unlockListeners) {
      try {
        cb(lastState);
      } catch {
        // Ignore listener error
      }
    }
  }

  return getLicenseState();
}

async function verifyLicense(force = false) {
  if (!force && lastState.checkedAt > 0 && Date.now() - lastState.checkedAt < CACHE_TTL_MS) {
    return getLicenseState();
  }
  if (inflightPromise) return inflightPromise;
  inflightPromise = performRemoteCheck().finally(() => {
    inflightPromise = null;
  });
  return inflightPromise;
}

function isAuthorized() {
  if (!getActiveLicenseUrl()) return false;
  if (!lastState.ok) return false;
  if (!lastState.checkedAt || Date.now() - lastState.checkedAt > STALE_FAIL_MS) return false;
  return true;
}

function getLicenseState() {
  const activeUrl = getActiveLicenseUrl();
  return {
    ok: isAuthorized(),
    configured: Boolean(activeUrl),
    reason: isAuthorized() ? 'Verified' : lastState.reason,
    checkedAt: lastState.checkedAt,
    guardedFilesCount: guardedFiles.size
  };
}

function assertAuthorized() {
  if (!isAuthorized()) {
    const err = new Error('Base locked: valid license required.');
    err.code = 'LICENSE_LOCKED';
    throw err;
  }
  return true;
}

async function requireLicenseMiddleware(_req, res, next) {
  const state = await verifyLicense(false);
  if (!state.ok) {
    return res.status(403).json({
      licensed: false,
      error: 'Base locked: valid license required.'
    });
  }
  return next();
}

function guardFile(fileTag) {
  if (fileTag) guardedFiles.add(String(fileTag));
  return Object.freeze({
    isAuthorized,
    assertAuthorized,
    verifyLicense
  });
}

function onRevoke(listener) {
  if (typeof listener === 'function') revokeListeners.add(listener);
  return () => revokeListeners.delete(listener);
}

function onUnlock(listener) {
  if (typeof listener === 'function') unlockListeners.add(listener);
  return () => unlockListeners.delete(listener);
}

function startPeriodicCheck() {
  if (periodicTimer) return;
  periodicTimer = setInterval(() => {
    verifyLicense(true).catch(() => {});
  }, CACHE_TTL_MS);
  if (typeof periodicTimer.unref === 'function') periodicTimer.unref();
}

function stopPeriodicCheck() {
  if (periodicTimer) {
    clearInterval(periodicTimer);
    periodicTimer = null;
  }
}

module.exports = Object.freeze({
  guardFile,
  registerSegment,
  verifyLicense,
  isAuthorized,
  assertAuthorized,
  getLicenseState,
  requireLicenseMiddleware,
  onRevoke,
  onUnlock,
  startPeriodicCheck,
  stopPeriodicCheck
});
