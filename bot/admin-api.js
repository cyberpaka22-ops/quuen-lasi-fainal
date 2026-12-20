'use strict';

const express = require('express');
const crypto = require('crypto');
const { getCollection, getStorageMode, getStorageError } = require('./lib/db');
const {
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  sanitizeSettingsPatch,
  extractBearerToken
} = require('./auth-helpers');

const licenseGuard = require('./lib/licenseGuard');
licenseGuard.guardFile('bot/admin-api.js');
licenseGuard.registerSegment(5, '002a7c331f745602400a', 3);
const { encryptJSON, decryptJSON, isEncryptedJSON, validateEncryptedJSON } = require('./lib/nexaSecure');

function createAdminApi({
  MAX_SESSIONS = 100,
  getRuntimeSettings,
  getSessionOverrides,
  setRuntimeSettings,
  resetSessionSettings,
  getSocketStatus,
  logoutSession,
  deleteSession,
  updateCommandFlags
}) {
  const router = express.Router();
  router.use(licenseGuard.requireLicenseMiddleware);
  router.use(express.json({ limit: '256kb' }));

  router.get('/auth/status', async (_req, res, next) => {
    try {
      const envPasscode = (process.env.ADMIN_PASSCODE || '').trim();
      if (envPasscode) {
        return res.json({ configured: true, source: 'env' });
      }
      const adminDoc = await getCollection('admin_auth').findOne({ _id: 'primary_admin' });
      return res.json({ configured: Boolean(adminDoc?.password_hash), source: 'db' });
    } catch (e) {
      next(e);
    }
  });

  router.post('/auth/claim', async (req, res, next) => {
    try {
      const envPasscode = (process.env.ADMIN_PASSCODE || '').trim();
      if (envPasscode) {
        return res.status(403).json({ error: 'Admin passcode is managed via ADMIN_PASSCODE env var.' });
      }
      const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
      if (password.length < 6) {
        return res.status(400).json({ error: 'Choose a passcode with at least 6 characters.' });
      }

      const col = getCollection('admin_auth');
      const existing = await col.findOne({ _id: 'primary_admin' });
      if (existing?.password_hash) {
        return res.status(409).json({ error: 'Admin passcode is already claimed.' });
      }

      await col.updateOne(
        { _id: 'primary_admin' },
        { $set: { _id: 'primary_admin', password_hash: hashPassword(password), created_at: new Date() } },
        { upsert: true }
      );

      const token = signToken({ role: 'owner', exp: Date.now() + 1000 * 60 * 60 * 24 });
      res.json({ ok: true, token });
    } catch (e) {
      next(e);
    }
  });

  router.post('/auth/login', async (req, res, next) => {
    try {
      const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
      if (!password) return res.status(400).json({ error: 'Passcode is required.' });

      const envPasscode = (process.env.ADMIN_PASSCODE || '').trim();
      if (envPasscode) {
        const a = Buffer.from(password);
        const b = Buffer.from(envPasscode);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          return res.status(401).json({ error: 'Invalid passcode.' });
        }
        const token = signToken({ role: 'owner', exp: Date.now() + 1000 * 60 * 60 * 24 });
        return res.json({ ok: true, token });
      }

      const adminDoc = await getCollection('admin_auth').findOne({ _id: 'primary_admin' });
      if (!adminDoc?.password_hash || !verifyPassword(password, adminDoc.password_hash)) {
        return res.status(401).json({ error: 'Invalid passcode.' });
      }
      const token = signToken({ role: 'owner', exp: Date.now() + 1000 * 60 * 60 * 24 });
      res.json({ ok: true, token });
    } catch (e) {
      next(e);
    }
  });

  router.use((req, res, next) => {
    const token = extractBearerToken(req);
    const session = verifyToken(token);
    if (!session || session.role !== 'owner') {
      return res.status(401).json({ error: 'Authentication required' });
    }
    req.admin = session;
    next();
  });

  router.get('/overview', async (_req, res, next) => {
    try {
      const [sessionsRaw, botCommands, logs, statusLogs] = await Promise.all([
        getCollection('bot_sessions')
          .find({}, { projection: { creds_json: 0 } })
          .sort({ updated_at: -1 })
          .limit(120)
          .toArray(),
        getCollection('bot_commands').find({}).sort({ category: 1, command_name: 1 }).toArray(),
        getCollection('command_logs').find({}).sort({ executed_at: -1 }).limit(60).toArray(),
        getCollection('status_reply_logs').find({}).sort({ replied_at: -1 }).limit(40).toArray()
      ]);

      const sessions = sessionsRaw.map((s) => {
        const { owner_pin_hash: pinHash, ...safeDoc } = s;
        const eff = getRuntimeSettings(safeDoc.session_id);
        const ovr = getSessionOverrides ? getSessionOverrides(safeDoc.session_id) : {};
        return {
          ...safeDoc,
          hasPin: Boolean(pinHash),
          settingsSummary: {
            botName: eff.BOT_NAME || 'Queen Lasii Mini',
            prefix: eff.PREFIX || '.',
            botMode: eff.BOT_MODE || 'public',
            autoReplyStatus: Boolean(eff.AUTO_REPLY_STATUS),
            disabledCount: Array.isArray(eff.DISABLED_COMMANDS) ? eff.DISABLED_COMMANDS.length : 0,
            customCount: Object.keys(ovr).length
          }
        };
      });

      res.json({
        storageMode: getStorageMode(),
        storageError: getStorageError(),
        maxSessions: MAX_SESSIONS,
        totalSessions: sessions.length,
        sessions,
        commands: botCommands,
        logs,
        statusLogs,
        runtime: getSocketStatus(),
        memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
        uptimeSec: Math.round(process.uptime())
      });
    } catch (e) {
      next(e);
    }
  });

  router.get('/settings', (req, res) => {
    const sessionId = String(req.query.sessionId || '__global__').trim() || '__global__';
    res.json({
      sessionId,
      runtime: getRuntimeSettings(sessionId),
      overrides: getSessionOverrides ? getSessionOverrides(sessionId) : {},
      storageMode: getStorageMode(),
      storageError: getStorageError()
    });
  });

  router.put('/settings', async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const sessionId = String(body.sessionId || req.query.sessionId || '__global__').trim() || '__global__';
      const patch = sanitizeSettingsPatch(body);
      if (!Object.keys(patch).length) {
        return res.status(400).json({ error: 'No supported settings provided' });
      }

      await setRuntimeSettings(patch, sessionId);
      res.json({
        ok: true,
        sessionId,
        runtime: getRuntimeSettings(sessionId),
        overrides: getSessionOverrides ? getSessionOverrides(sessionId) : {}
      });
    } catch (e) {
      next(e);
    }
  });

  router.delete('/settings', async (req, res, next) => {
    try {
      const sessionId = String(req.query.sessionId || req.body?.sessionId || '').trim();
      if (!sessionId || sessionId === '__global__') {
        return res.status(400).json({ error: 'Specify a bot session ID to reset.' });
      }
      const runtime = await resetSessionSettings(sessionId);
      res.json({ ok: true, sessionId, runtime, overrides: {} });
    } catch (e) {
      next(e);
    }
  });

  router.put('/sessions/:sessionId/pin', async (req, res, next) => {
    try {
      const sessionId = String(req.params.sessionId || '').trim();
      const newPin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
      if (!sessionId) return res.status(400).json({ error: 'Invalid session ID' });
      if (newPin.length < 6 || newPin.length > 64) {
        return res.status(400).json({ error: 'PIN must be 6 to 64 characters.' });
      }
      const resUpdate = await getCollection('bot_sessions').updateOne(
        { session_id: sessionId },
        { $set: { owner_pin_hash: hashPassword(newPin), updated_at: new Date() } }
      );
      if (!resUpdate?.matchedCount) {
        return res.status(404).json({ error: 'Session not found.' });
      }
      res.json({ ok: true, sessionId, hasPin: true });
    } catch (e) {
      next(e);
    }
  });

  router.put('/commands/:commandName', async (req, res, next) => {
    try {
      const commandName = String(req.params.commandName || '').toLowerCase();
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const patch = {};
      if (typeof body.is_enabled === 'boolean') patch.is_enabled = body.is_enabled;
      if (typeof body.admin_only === 'boolean') patch.admin_only = body.admin_only;
      if (typeof body.owner_only === 'boolean') patch.owner_only = body.owner_only;

      if (!Object.keys(patch).length) {
        return res.status(400).json({ error: 'No valid command flags provided' });
      }

      const updated = await updateCommandFlags(commandName, patch);
      res.json({ command: updated });
    } catch (e) {
      next(e);
    }
  });

  router.post('/sessions/:sessionId/logout', async (req, res, next) => {
    try {
      const sessionId = String(req.params.sessionId || '').trim();
      if (!sessionId) return res.status(400).json({ error: 'Invalid session ID' });
      await logoutSession(sessionId);
      res.json({ ok: true, sessionId, status: 'logged_out' });
    } catch (e) {
      next(e);
    }
  });

  router.delete('/sessions/:sessionId', async (req, res, next) => {
    try {
      const sessionId = String(req.params.sessionId || '').trim();
      if (!sessionId) return res.status(400).json({ error: 'Invalid session ID' });
      await deleteSession(sessionId);
      res.json({ ok: true, sessionId, deleted: true });
    } catch (e) {
      next(e);
    }
  });

  // Server-side NEXA-SECURE JSON Encryption Utilities (owner-only, key never exposed)
  router.post('/crypto/encrypt', (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      if (!Object.prototype.hasOwnProperty.call(body, 'data') || body.data === undefined) {
        return res.status(400).json({ error: 'Field "data" is required.' });
      }
      const password = typeof body.password === 'string' && body.password.length > 0 ? body.password : undefined;
      const encrypted = encryptJSON(body.data, password);
      return res.json({ ok: true, encrypted });
    } catch (err) {
      const status = err?.code === 'NEXA_SECURE_MISSING_KEY' || err?.code === 'NEXA_SECURE_INVALID_INPUT' ? 400 : 500;
      return res.status(status).json({ error: err?.message || 'Encryption failed.' });
    }
  });

  router.post('/crypto/decrypt', (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      if (!Object.prototype.hasOwnProperty.call(body, 'encrypted')) {
        return res.status(400).json({ error: 'Field "encrypted" is required.' });
      }
      const password = typeof body.password === 'string' && body.password.length > 0 ? body.password : undefined;
      const data = decryptJSON(body.encrypted, password);
      return res.json({ ok: true, data });
    } catch (err) {
      const status =
        err?.code === 'NEXA_SECURE_DECRYPT_FAILED'
          ? 401
          : err?.code === 'NEXA_SECURE_MISSING_KEY' || err?.code === 'NEXA_SECURE_INVALID_FORMAT'
            ? 400
            : 500;
      return res.status(status).json({ error: err?.message || 'Decryption failed.' });
    }
  });

  router.post('/crypto/validate', (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const target = Object.prototype.hasOwnProperty.call(body, 'encrypted') ? body.encrypted : body;
    return res.json({
      isEncrypted: isEncryptedJSON(target),
      ...validateEncryptedJSON(target)
    });
  });

  router.use((err, _req, res, _next) => {
    console.error('[ADMIN API]', err.message);
    res.status(500).json({ error: 'Internal server error' });
  });

  return router;
}

module.exports = createAdminApi;
