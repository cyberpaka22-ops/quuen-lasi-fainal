'use strict';

const _lg = require('./lib/licenseGuard');
_lg.guardFile('bot/auth-helpers.js');
_lg.registerSegment(2, '362f043e551f5a56207b5329491540', 5);
const crypto = require('crypto');

const SIGNING_SECRET =
  process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

const ALLOWED_SETTINGS = [
  'BOT_NAME',
  'OWNER_NUMBER',
  'PREFIX',
  'BOT_MODE',
  'AUTO_READ_STATUS',
  'AUTO_REACT_STATUS',
  'STATUS_REACT_EMOJIS',
  'AUTO_REPLY_STATUS',
  'STATUS_REPLY_MESSAGE',
  'STATUS_REPLY_COOLDOWN_MIN',
  'AUTO_READ_MESSAGES',
  'AUTO_REACT',
  'REACT_EMOJIS',
  'AUTO_TYPING',
  'AUTO_RECORDING',
  'ANTI_CALL',
  'ANTI_CALL_MESSAGE',
  'ANTI_DELETE',
  'WELCOME_ENABLED',
  'AI_ENABLED',
  'AI_PREFIXLESS_WAKE',
  'AI_VOICE_WAKE',
  'AI_PROVIDER',
  'DISABLED_COMMANDS'
];

const PROTECTED_COMMANDS = new Set(['settings', 'nexactrl', 'cmdtoggle', 'menu', 'ping', 'alive']);

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const [salt, key] = String(storedHash || '').split(':');
  if (!salt || !key) return false;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const storedBuf = Buffer.from(key, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

function signToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SIGNING_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyToken(token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', SIGNING_SECRET).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!parsed || !parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function sanitizeSettingsPatch(body) {
  const entries = Object.entries(body && typeof body === 'object' ? body : {}).filter(([k]) =>
    ALLOWED_SETTINGS.includes(k)
  );
  const patch = {};
  for (const [k, v] of entries) {
    if (k === 'BOT_NAME' && typeof v === 'string') {
      const clean = v.trim().slice(0, 40);
      if (clean) patch[k] = clean;
    } else if (k === 'PREFIX' && typeof v === 'string') {
      patch[k] = v.trim().slice(0, 3) || '.';
    } else if (k === 'BOT_MODE' && ['public', 'private', 'groups', 'inbox'].includes(v)) {
      patch[k] = v;
    } else if (k === 'AI_PROVIDER' && ['auto', 'gemini', 'claude', 'llama'].includes(v)) {
      patch[k] = v;
    } else if (k === 'OWNER_NUMBER' && typeof v === 'string') {
      patch[k] = v.replace(/[^0-9]/g, '').slice(0, 16);
    } else if (k === 'STATUS_REPLY_COOLDOWN_MIN') {
      patch[k] = Math.max(0, Math.min(1440, Number(v) || 0));
    } else if (k === 'STATUS_REACT_EMOJIS' || k === 'REACT_EMOJIS') {
      patch[k] = Array.isArray(v)
        ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 8)).slice(0, 16)
        : [];
    } else if (k === 'DISABLED_COMMANDS') {
      patch[k] = Array.isArray(v)
        ? Array.from(
            new Set(
              v
                .filter((x) => typeof x === 'string')
                .map((x) => x.trim().toLowerCase())
                .filter((x) => x && /^[a-z0-9_-]{1,32}$/.test(x) && !PROTECTED_COMMANDS.has(x))
            )
          ).slice(0, 150)
        : [];
    } else if (k === 'STATUS_REPLY_MESSAGE' || k === 'ANTI_CALL_MESSAGE') {
      if (typeof v === 'string') patch[k] = v.slice(0, 400);
    } else if (typeof v === 'boolean') {
      patch[k] = v;
    }
  }
  return patch;
}

function cleanPhoneNumber(raw) {
  return String(raw || '').replace(/[^0-9]/g, '').slice(0, 16);
}

function extractBearerToken(req) {
  const header = String(req.headers?.authorization || '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

module.exports = {
  ALLOWED_SETTINGS,
  PROTECTED_COMMANDS,
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  sanitizeSettingsPatch,
  cleanPhoneNumber,
  extractBearerToken
};
