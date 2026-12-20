'use strict';

const express = require('express');
const { getCollection, getStorageMode } = require('./lib/db');
const {
  PROTECTED_COMMANDS,
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  sanitizeSettingsPatch,
  cleanPhoneNumber,
  extractBearerToken
} = require('./auth-helpers');

const licenseGuard = require('./lib/licenseGuard');
licenseGuard.guardFile('bot/user-api.js');
licenseGuard.registerSegment(4, '4b6b2e182913194a057d3851375d1841', 4);

function createUserApi({
  MAX_SESSIONS,
  countTotalSessions,
  resolveSessionIdForNumber,
  getRuntimeSettings,
  getSessionOverrides,
  setRuntimeSettings,
  resetSessionSettings,
  getSocketStatus,
  startSession,
  logoutSession,
  deleteSession
}) {
  const router = express.Router();
  router.use(licenseGuard.requireLicenseMiddleware);
  router.use(express.json({ limit: '128kb' }));

  // Public: create/pair a new isolated user bot (up to MAX_SESSIONS)
  router.post('/pair', async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const xnumber = cleanPhoneNumber(body.number);
      const pin = typeof body.pin === 'string' ? body.pin.trim() : '';

      if (xnumber.length < 7 || xnumber.length > 16) {
        return res.status(400).json({ error: 'Enter a valid WhatsApp number with country code (e.g. 94771234567).' });
      }
      if (pin.length < 6 || pin.length > 64) {
        return res.status(400).json({ error: 'Choose a personal bot PIN with at least 6 characters.' });
      }

      const sessionId = await resolveSessionIdForNumber(xnumber);
      const sessionsCol = getCollection('bot_sessions');
      const existing = await sessionsCol.findOne(
        { session_id: sessionId },
        { projection: { session_id: 1, owner_pin_hash: 1, phone_number: 1, status: 1 } }
      );

      // If this number already belongs to a PIN-protected bot, verify ownership first
      if (existing?.owner_pin_hash && !verifyPassword(pin, existing.owner_pin_hash)) {
        return res.status(401).json({
          error: 'This WhatsApp number already has a bot. Use the correct PIN or sign in under My Bot.'
        });
      }

      // Enforce 100-bot capacity cap for brand-new sessions
      if (!existing) {
        const total = await countTotalSessions();
        if (total >= MAX_SESSIONS) {
          return res.status(429).json({
            error: `Maximum capacity of ${MAX_SESSIONS} user bots reached. Please wait for a free slot.`
          });
        }
      }

      const socketMap = getSocketStatus();
      if (socketMap[sessionId]) {
        // Ensure PIN exists if session predated PIN support
        if (!existing?.owner_pin_hash) {
          await sessionsCol.updateOne(
            { session_id: sessionId },
            { $set: { owner_pin_hash: hashPassword(pin), updated_at: new Date() } }
          );
        }
        const token = signToken({ role: 'user', sessionId, exp: Date.now() + 1000 * 60 * 60 * 24 * 7 });
        return res.json({
          alreadyConnected: true,
          sessionId,
          token,
          message: 'This number is already connected. Opening your bot dashboard.'
        });
      }

      const pinHash = existing?.owner_pin_hash || hashPassword(pin);
      const initialPatch = sanitizeSettingsPatch({
        BOT_NAME: typeof body.botName === 'string' && body.botName.trim() ? body.botName.trim() : undefined,
        PREFIX: typeof body.prefix === 'string' && body.prefix.trim() ? body.prefix.trim() : undefined,
        BOT_MODE: typeof body.botMode === 'string' ? body.botMode : undefined
      });
      if (!existing) {
        initialPatch.OWNER_NUMBER = xnumber;
      }

      await sessionsCol.updateOne(
        { session_id: sessionId },
        {
          $set: {
            phone_number: xnumber,
            owner_pin_hash: pinHash,
            updated_at: new Date()
          },
          $setOnInsert: {
            session_id: sessionId,
            status: 'pairing',
            created_at: new Date()
          }
        },
        { upsert: true }
      );

      if (Object.keys(initialPatch).length > 0) {
        await setRuntimeSettings(initialPatch, sessionId);
      }

      const token = signToken({ role: 'user', sessionId, exp: Date.now() + 1000 * 60 * 60 * 24 * 7 });

      res.setTimeout(30000, () => {
        if (!res.headersSent) {
          res.status(504).json({ error: 'Pairing request timed out. Please try again.' });
        }
      });

      const originalJson = res.json.bind(res);
      res.json = (payload) => {
        if (payload && typeof payload === 'object' && payload.code) {
          return originalJson({ ...payload, sessionId, token });
        }
        return originalJson(payload);
      };

      await startSession(xnumber, res, sessionId);
    } catch (err) {
      next(err);
    }
  });

  // Public: sign in to an existing user bot using phone number + PIN
  router.post('/login', async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const xnumber = cleanPhoneNumber(body.number);
      const pin = typeof body.pin === 'string' ? body.pin.trim() : '';

      if (xnumber.length < 7 || xnumber.length > 16 || !pin) {
        return res.status(400).json({ error: 'Enter your WhatsApp number and bot PIN.' });
      }

      const sessionId = await resolveSessionIdForNumber(xnumber);
      const sessionDoc = await getCollection('bot_sessions').findOne(
        { session_id: sessionId },
        { projection: { session_id: 1, owner_pin_hash: 1, phone_number: 1 } }
      );

      if (!sessionDoc) {
        return res.status(404).json({ error: 'No bot found for this WhatsApp number. Pair it first.' });
      }
      if (!sessionDoc.owner_pin_hash) {
        return res.status(403).json({
          error: 'No PIN is set for this legacy bot yet. Ask the admin to set a PIN or re-pair it.'
        });
      }
      if (!verifyPassword(pin, sessionDoc.owner_pin_hash)) {
        return res.status(401).json({ error: 'Incorrect PIN for this WhatsApp number.' });
      }

      const token = signToken({ role: 'user', sessionId, exp: Date.now() + 1000 * 60 * 60 * 24 * 7 });
      res.json({ ok: true, sessionId, token });
    } catch (err) {
      next(err);
    }
  });

  // Strict per-session auth middleware (never trusts sessionId from query/body)
  router.use((req, res, next) => {
    const token = extractBearerToken(req);
    const decoded = verifyToken(token);
    if (!decoded || decoded.role !== 'user' || !decoded.sessionId) {
      return res.status(401).json({ error: 'Please sign in to manage your bot.' });
    }
    req.userSessionId = String(decoded.sessionId);
    next();
  });

  router.get('/me', async (req, res, next) => {
    try {
      const sessionId = req.userSessionId;
      const [sessionDoc, allCommands, cmdLogs, statusLogs] = await Promise.all([
        getCollection('bot_sessions').findOne(
          { session_id: sessionId },
          { projection: { creds_json: 0, owner_pin_hash: 0 } }
        ),
        getCollection('bot_commands').find({}).sort({ category: 1, command_name: 1 }).toArray(),
        getCollection('command_logs').find({ session_id: sessionId }).sort({ executed_at: -1 }).limit(30).toArray(),
        getCollection('status_reply_logs').find({ session_id: sessionId }).sort({ replied_at: -1 }).limit(20).toArray()
      ]);

      if (!sessionDoc) {
        return res.status(404).json({ error: 'Bot session not found.' });
      }

      const runtime = getRuntimeSettings(sessionId);
      const overrides = getSessionOverrides(sessionId);
      const disabledSet = new Set(
        Array.isArray(runtime.DISABLED_COMMANDS)
          ? runtime.DISABLED_COMMANDS.map((c) => String(c).toLowerCase())
          : []
      );

      const commands = allCommands.map((c) => ({
        command_name: c.command_name,
        category: c.category || 'misc',
        description: c.description || '',
        global_enabled: c.is_enabled !== false,
        session_enabled: !disabledSet.has(String(c.command_name).toLowerCase()),
        protected: PROTECTED_COMMANDS.has(String(c.command_name).toLowerCase())
      }));

      res.json({
        session: {
          ...sessionDoc,
          online: Boolean(getSocketStatus()[sessionId])
        },
        settings: runtime,
        overridesCount: Object.keys(overrides).length,
        commands,
        logs: cmdLogs,
        statusLogs,
        storageMode: getStorageMode()
      });
    } catch (err) {
      next(err);
    }
  });

  router.put('/settings', async (req, res, next) => {
    try {
      const sessionId = req.userSessionId;
      const patch = sanitizeSettingsPatch(req.body);
      if (!Object.keys(patch).length) {
        return res.status(400).json({ error: 'No valid settings provided.' });
      }
      await setRuntimeSettings(patch, sessionId);
      res.json({
        ok: true,
        sessionId,
        settings: getRuntimeSettings(sessionId),
        overridesCount: Object.keys(getSessionOverrides(sessionId)).length
      });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/settings', async (req, res, next) => {
    try {
      const sessionId = req.userSessionId;
      const sessionDoc = await getCollection('bot_sessions').findOne(
        { session_id: sessionId },
        { projection: { phone_number: 1 } }
      );
      await resetSessionSettings(sessionId);
      if (sessionDoc?.phone_number) {
        await setRuntimeSettings({ OWNER_NUMBER: String(sessionDoc.phone_number) }, sessionId);
      }
      res.json({
        ok: true,
        sessionId,
        settings: getRuntimeSettings(sessionId),
        overridesCount: Object.keys(getSessionOverrides(sessionId)).length
      });
    } catch (err) {
      next(err);
    }
  });

  router.put('/commands/:commandName', async (req, res, next) => {
    try {
      const sessionId = req.userSessionId;
      const cmdName = String(req.params.commandName || '').trim().toLowerCase();
      if (!cmdName || !/^[a-z0-9_-]{1,32}$/.test(cmdName)) {
        return res.status(400).json({ error: 'Invalid command name.' });
      }
      if (PROTECTED_COMMANDS.has(cmdName)) {
        return res.status(400).json({ error: `Command "${cmdName}" cannot be disabled.` });
      }
      const enabled = Boolean(req.body?.enabled);
      const runtime = getRuntimeSettings(sessionId);
      const set = new Set(
        Array.isArray(runtime.DISABLED_COMMANDS)
          ? runtime.DISABLED_COMMANDS.map((c) => String(c).toLowerCase())
          : []
      );
      if (enabled) set.delete(cmdName);
      else set.add(cmdName);

      const disabledList = Array.from(set).slice(0, 150);
      await setRuntimeSettings({ DISABLED_COMMANDS: disabledList }, sessionId);
      res.json({ ok: true, command_name: cmdName, session_enabled: enabled, disabledCommands: disabledList });
    } catch (err) {
      next(err);
    }
  });

  router.put('/pin', async (req, res, next) => {
    try {
      const sessionId = req.userSessionId;
      const currentPin = typeof req.body?.currentPin === 'string' ? req.body.currentPin.trim() : '';
      const newPin = typeof req.body?.newPin === 'string' ? req.body.newPin.trim() : '';

      if (newPin.length < 6 || newPin.length > 64) {
        return res.status(400).json({ error: 'New PIN must be between 6 and 64 characters.' });
      }

      const sessionsCol = getCollection('bot_sessions');
      const sessionDoc = await sessionsCol.findOne(
        { session_id: sessionId },
        { projection: { owner_pin_hash: 1 } }
      );
      if (!sessionDoc?.owner_pin_hash || !verifyPassword(currentPin, sessionDoc.owner_pin_hash)) {
        return res.status(401).json({ error: 'Current PIN is incorrect.' });
      }

      await sessionsCol.updateOne(
        { session_id: sessionId },
        { $set: { owner_pin_hash: hashPassword(newPin), updated_at: new Date() } }
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/repair', async (req, res, next) => {
    try {
      const sessionId = req.userSessionId;
      const sessionDoc = await getCollection('bot_sessions').findOne(
        { session_id: sessionId },
        { projection: { phone_number: 1 } }
      );
      const xnumber = cleanPhoneNumber(sessionDoc?.phone_number || sessionId.replace(/^(dina|nexatop|qlm)_/, ''));
      if (xnumber.length < 7) {
        return res.status(400).json({ error: 'Invalid phone number for this session.' });
      }
      if (getSocketStatus()[sessionId]) {
        return res.json({ alreadyConnected: true, message: 'Your bot is already connected.' });
      }
      res.setTimeout(30000, () => {
        if (!res.headersSent) {
          res.status(504).json({ error: 'Pairing request timed out. Try again.' });
        }
      });
      await startSession(xnumber, res, sessionId);
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout', async (req, res, next) => {
    try {
      await logoutSession(req.userSessionId);
      res.json({ ok: true, status: 'logged_out' });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/bot', async (req, res, next) => {
    try {
      await deleteSession(req.userSessionId);
      res.json({ ok: true, deleted: true });
    } catch (err) {
      next(err);
    }
  });

  router.use((err, _req, res, _next) => {
    console.error('[USER API]', err.message);
    res.status(500).json({ error: 'Internal server error' });
  });

  return router;
}

module.exports = createUserApi;
