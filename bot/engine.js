'use strict';

const fs = require('fs');
const path = require('path');
const pino = require('pino');
const axios = require('axios');
const NodeCache = require('node-cache');
const baileys = require('@rexxhayanasi/elaina-baileys');
const makeWASocket = baileys.default || baileys.makeWASocket;
const {
  DisconnectReason,
  getContentType,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  jidNormalizedUser,
  generateWAMessageFromContent,
  generateForwardMessageContent,
  normalizeMessageContent,
  areJidsSameUser,
  isJidBroadcast,
  Browsers
} = baileys;

const licenseGuard = require('./lib/licenseGuard');
const _lic = licenseGuard.guardFile('bot/engine.js');
licenseGuard.registerSegment(3, '133d4e1770660d3f5f034a1034', 1);
const config = require('./config');
const { connectStorage, onMongoConnected, getCollection, getStorageMode, getStorageError, closeStorage } = require('./lib/db');
const { createBotAuthState } = require('./lib/authState');
const {
  sendInteractiveButtons,
  sendInteractiveList,
  getBannerBuffer,
  buildOrderQuote,
  resolveMentionJid
} = require('./lib/buttons');
const { getBuffer, getGroupAdmins } = require('./lib/functions');
const { sms } = require('./lib/msg');
const createAdminApi = require('./admin-api');
const createUserApi = require('./user-api');
const {
  extractWakePrompt,
  isNexaReplyMessage,
  transcribeVoiceBuffer,
  recordUserCommandUsage,
  VOICE_WAKE_REGEX
} = require('./lib/nexaAi');

const MAX_SESSIONS = 100;
const msgRetryCounterCache = new NodeCache({ stdTTL: 300, maxKeys: 2500, useClones: false });
const groupMetaCache = new NodeCache({ stdTTL: 300, maxKeys: 500, useClones: false });
const statusReplyCooldown = new NodeCache({ stdTTL: 1800, maxKeys: 2500, useClones: false });
const antiDeleteStore = new Map();
const sentMsgIds = new Set();

function trackSentId(id) {
  if (!id) return;
  if (sentMsgIds.size >= 1800) {
    const first = sentMsgIds.values().next().value;
    sentMsgIds.delete(first);
  }
  sentMsgIds.add(id);
}

function storeAntiDeleteMessage(sessionId, keyId, payload) {
  if (!keyId) return;
  const scopedKey = `${sessionId}:${keyId}`;
  if (antiDeleteStore.size >= 800) {
    const oldestKey = antiDeleteStore.keys().next().value;
    antiDeleteStore.delete(oldestKey);
  }
  antiDeleteStore.set(scopedKey, payload);
}

function sanitizeSendOptions(jid, options, sock) {
  const nextOpts = { ...(options || {}) };
  if (jid && jid.endsWith('@lid') && sock.user?.lid && !nextOpts.userJid) {
    nextOpts.userJid = sock.user.lid;
  }
  if (nextOpts.quoted) {
    const qMsg = nextOpts.quoted.message
      ? normalizeMessageContent(nextOpts.quoted.message) || nextOpts.quoted.message
      : null;
    const qType = qMsg ? getContentType(qMsg) : null;
    if (!qType || !nextOpts.quoted.key?.id) {
      delete nextOpts.quoted;
    } else {
      const qKey = { ...nextOpts.quoted.key };
      if (jid && jid.endsWith('@lid') && qKey.fromMe && sock.user?.lid) {
        qKey.participant = jidNormalizedUser(sock.user.lid);
      }
      nextOpts.quoted = {
        ...nextOpts.quoted,
        key: qKey,
        message: qMsg
      };
    }
  }
  return nextOpts;
}

// Load plugins
const pluginsDir = path.join(__dirname, 'plugins');
if (fs.existsSync(pluginsDir)) {
  for (const file of fs.readdirSync(pluginsDir)) {
    if (path.extname(file).toLowerCase() === '.js') {
      require(path.join(pluginsDir, file));
    }
  }
}

const events = require('./command');
const { handleNexaRequest } = require('./plugins/NX_AI_NEXA');
const commandMap = new Map();
for (const c of events.commands) {
  if (c.pattern) commandMap.set(c.pattern.toLowerCase(), c);
  if (Array.isArray(c.alias)) {
    for (const a of c.alias) {
      if (!commandMap.has(a.toLowerCase())) commandMap.set(a.toLowerCase(), c);
    }
  }
}

const GLOBAL_SESSION_ID = '__global__';
const baseConfig = { ...config };
let globalSettings = { ...config };
const sessionOverrides = new Map(); // sessionId -> { key: value }
const runtimeCommandState = new Map();
const activeSockets = new Map();
const authFlushers = new Map();
const reconnectTimers = new Map();
const manualStopping = new Set();
let cachedWaVersion = null;
let initialized = false;
let syncTimer = null;

function normalizeTargetSessionId(sessionId) {
  const s = String(sessionId || '').trim();
  return s || GLOBAL_SESSION_ID;
}

function getRuntimeSettings(sessionId = GLOBAL_SESSION_ID) {
  const target = normalizeTargetSessionId(sessionId);
  if (target === GLOBAL_SESSION_ID) {
    return { ...baseConfig, ...globalSettings };
  }
  const overrides = sessionOverrides.get(target) || {};
  return { ...baseConfig, ...globalSettings, ...overrides };
}

function getSessionOverrides(sessionId = GLOBAL_SESSION_ID) {
  const target = normalizeTargetSessionId(sessionId);
  if (target === GLOBAL_SESSION_ID) return { ...globalSettings };
  return { ...(sessionOverrides.get(target) || {}) };
}

async function updateSetting(key, value, sessionId = GLOBAL_SESSION_ID) {
  const target = normalizeTargetSessionId(sessionId);
  if (target === GLOBAL_SESSION_ID) {
    globalSettings[key] = value;
  } else {
    const cur = sessionOverrides.get(target) || {};
    cur[key] = value;
    sessionOverrides.set(target, cur);
  }
  await getCollection('bot_settings').updateOne(
    { session_id: target, setting_key: key },
    {
      $set: {
        session_id: target,
        setting_key: key,
        setting_value: value,
        updated_at: new Date()
      }
    },
    { upsert: true }
  );
}

async function setRuntimeSettings(values, sessionId = GLOBAL_SESSION_ID) {
  const target = normalizeTargetSessionId(sessionId);
  const ops = [];
  const targetMap = target === GLOBAL_SESSION_ID ? globalSettings : sessionOverrides.get(target) || {};
  if (target !== GLOBAL_SESSION_ID && !sessionOverrides.has(target)) {
    sessionOverrides.set(target, targetMap);
  }

  for (const [k, v] of Object.entries(values || {})) {
    targetMap[k] = v;
    ops.push({
      updateOne: {
        filter: { session_id: target, setting_key: k },
        update: {
          $set: {
            session_id: target,
            setting_key: k,
            setting_value: v,
            updated_at: new Date()
          }
        },
        upsert: true
      }
    });
  }
  if (ops.length > 0) {
    await getCollection('bot_settings').bulkWrite(ops, { ordered: false });
  }
}

async function resetSessionSettings(sessionId) {
  const target = normalizeTargetSessionId(sessionId);
  if (target === GLOBAL_SESSION_ID) return getRuntimeSettings(GLOBAL_SESSION_ID);
  sessionOverrides.delete(target);
  await getCollection('bot_settings').deleteMany({ session_id: target });
  return getRuntimeSettings(target);
}

async function updateCommandFlags(commandName, patch) {
  const updated = await getCollection('bot_commands').findOneAndUpdate(
    { command_name: commandName },
    { $set: { ...patch, updated_at: new Date() } },
    { returnDocument: 'after' }
  );
  if (updated) {
    runtimeCommandState.set(updated.command_name, updated);
  }
  return updated;
}

async function syncDatabaseConfig() {
  try {
    const rows = await getCollection('bot_settings').find({}).toArray();
    const nextGlobal = { ...baseConfig };
    const nextOverrides = new Map();

    for (const row of rows) {
      if (!row?.setting_key) continue;
      const sid = normalizeTargetSessionId(row.session_id);
      let val = row.setting_value;
      if (row.setting_key === 'BOT_NAME' && (val === 'DINA-MD' || val === 'NeXaTop')) {
        val = 'Queen Lasii Mini';
        await updateSetting('BOT_NAME', 'Queen Lasii Mini', sid);
      }
      if (sid === GLOBAL_SESSION_ID) {
        nextGlobal[row.setting_key] = val;
      } else {
        if (!nextOverrides.has(sid)) nextOverrides.set(sid, {});
        nextOverrides.get(sid)[row.setting_key] = val;
      }
    }

    globalSettings = nextGlobal;
    sessionOverrides.clear();
    for (const [sid, map] of nextOverrides.entries()) {
      sessionOverrides.set(sid, map);
    }

    const pluginCmds = events.commands
      .filter((c) => c.pattern)
      .map((c) => ({
        command_name: String(c.pattern).toLowerCase(),
        aliases: Array.isArray(c.alias) ? c.alias : c.alias ? [c.alias] : [],
        description: c.desc || '',
        category: c.category || 'misc'
      }));

    if (pluginCmds.length > 0) {
      await getCollection('bot_commands').bulkWrite(
        pluginCmds.map((row) => ({
          updateOne: {
            filter: { command_name: row.command_name },
            update: {
              $set: row,
              $setOnInsert: { is_enabled: true, admin_only: false, owner_only: false }
            },
            upsert: true
          }
        })),
        { ordered: false }
      );
    }

    const activeNames = new Set(pluginCmds.map((c) => c.command_name));
    const states = await getCollection('bot_commands').find({}).toArray();
    runtimeCommandState.clear();
    for (const s of states) {
      if (!activeNames.has(s.command_name)) {
        await getCollection('bot_commands').deleteOne({ command_name: s.command_name }).catch(() => {});
        continue;
      }
      runtimeCommandState.set(s.command_name, s);
    }
  } catch (err) {
    console.error('[CONFIG SYNC]', err.message);
  }
}

async function updateSessionStatus(sessionId, status, phoneNumber = null) {
  try {
    const update = {
      status,
      updated_at: new Date(),
      last_seen_at: new Date()
    };
    if (phoneNumber) update.phone_number = phoneNumber;
    if (status === 'connected') update.last_connected_at = new Date();

    await getCollection('bot_sessions').updateOne(
      { session_id: sessionId },
      { $set: update, $setOnInsert: { session_id: sessionId, created_at: new Date() } },
      { upsert: true }
    );

    await getCollection('session_events').insertOne({
      session_id: sessionId,
      event_type: status,
      created_at: new Date()
    });
  } catch (err) {
    console.error('[SESSION STATUS]', err.message);
  }
}

function getSocketStatus() {
  const result = {};
  for (const [id, sock] of activeSockets.entries()) {
    result[id] = Boolean(sock?.user);
  }
  return result;
}

async function cleanupSession(sessionId, mode = false) {
  // mode: false = preserve DB; true/'delete' = delete session+keys+settings; 'logout' = clear auth creds & mark logged_out
  if (reconnectTimers.has(sessionId)) {
    clearTimeout(reconnectTimers.get(sessionId));
    reconnectTimers.delete(sessionId);
  }

  const isDelete = mode === true || mode === 'delete';
  const isLogout = mode === 'logout';

  const flusher = authFlushers.get(sessionId);
  if (flusher) {
    if (isDelete) {
      await flusher.clearSession().catch(() => {});
    } else if (isLogout) {
      await flusher.clearAuthOnly().catch(() => {});
    } else {
      await flusher.flush().catch(() => {});
    }
    authFlushers.delete(sessionId);
  } else if (isDelete) {
    await Promise.all([
      getCollection('bot_sessions').deleteOne({ session_id: sessionId }),
      getCollection('auth_keys').deleteMany({ session_id: sessionId }),
      getCollection('bot_settings').deleteMany({ session_id: sessionId })
    ]).catch(() => {});
  } else if (isLogout) {
    await Promise.all([
      getCollection('bot_sessions').deleteOne({ session_id: sessionId }),
      getCollection('auth_keys').deleteMany({ session_id: sessionId })
    ]).catch(() => {});
  }

  if (isDelete) {
    sessionOverrides.delete(sessionId);
  }

  const sock = activeSockets.get(sessionId);
  if (sock) {
    try {
      sock.ev.removeAllListeners();
      sock.ws?.close?.();
    } catch {
      // Ignore socket close error
    }
    activeSockets.delete(sessionId);
  }
}

async function logoutSession(sessionId) {
  if (!sessionId) return;
  manualStopping.add(sessionId);
  try {
    if (reconnectTimers.has(sessionId)) {
      clearTimeout(reconnectTimers.get(sessionId));
      reconnectTimers.delete(sessionId);
    }
    const sock = activeSockets.get(sessionId);
    if (sock?.user && typeof sock.logout === 'function') {
      await Promise.race([
        sock.logout().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 4000))
      ]);
    }
    await cleanupSession(sessionId, 'logout');
    await getCollection('session_events')
      .insertOne({ session_id: sessionId, event_type: 'logged_out', created_at: new Date() })
      .catch(() => {});
  } finally {
    manualStopping.delete(sessionId);
  }
}

async function deleteSession(sessionId) {
  if (!sessionId) return;
  manualStopping.add(sessionId);
  try {
    if (reconnectTimers.has(sessionId)) {
      clearTimeout(reconnectTimers.get(sessionId));
      reconnectTimers.delete(sessionId);
    }
    const sock = activeSockets.get(sessionId);
    if (sock?.user && typeof sock.logout === 'function') {
      await Promise.race([
        sock.logout().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 2500))
      ]);
    }
    await cleanupSession(sessionId, 'delete');
    await Promise.all([
      getCollection('status_reply_logs').deleteMany({ session_id: sessionId }),
      getCollection('session_events').deleteMany({ session_id: sessionId })
    ]).catch(() => {});
  } finally {
    manualStopping.delete(sessionId);
  }
}

async function getGroupMetadataCached(sock, jid) {
  const cached = groupMetaCache.get(jid);
  if (cached) return cached;
  const meta = await sock.groupMetadata(jid).catch(() => null);
  if (meta) groupMetaCache.set(jid, meta);
  return meta;
}

async function countTotalSessions() {
  const col = getCollection('bot_sessions');
  if (typeof col.countDocuments === 'function') {
    return col.countDocuments({});
  }
  const rows = await col.find({}, { projection: { session_id: 1 } }).toArray();
  return rows.length;
}

async function resolveSessionIdForNumber(xnumber, forcedSessionId = null) {
  if (forcedSessionId) return forcedSessionId;
  const col = getCollection('bot_sessions');
  const existingQlm = await col.findOne({ session_id: `qlm_${xnumber}` }, { projection: { session_id: 1 } });
  if (existingQlm?.session_id) return existingQlm.session_id;
  const existingPrev = await col.findOne({ session_id: `nexatop_${xnumber}` }, { projection: { session_id: 1 } });
  if (existingPrev?.session_id) return existingPrev.session_id;
  const existingLegacy = await col.findOne({ session_id: `dina_${xnumber}` }, { projection: { session_id: 1 } });
  if (existingLegacy?.session_id) return existingLegacy.session_id;
  return `qlm_${xnumber}`;
}

async function startSession(number, res = null, forcedSessionId = null) {
  const lic = await licenseGuard.verifyLicense(false);
  if (!lic.ok) {
    if (res && !res.headersSent) {
      res.status(403).json({ licensed: false, error: `Base locked: ${lic.reason}` });
    }
    return;
  }

  const xnumber = String(number || '').replace(/[^0-9]/g, '');
  if (xnumber.length < 7 || xnumber.length > 16) {
    if (res && !res.headersSent) res.status(400).json({ error: 'Enter a valid WhatsApp number with country code (e.g. 94771234567).' });
    return;
  }

  const sessionId = await resolveSessionIdForNumber(xnumber, forcedSessionId);
  if (activeSockets.has(sessionId)) {
    const sock = activeSockets.get(sessionId);
    if (sock?.user) {
      if (res && !res.headersSent) res.json({ error: 'This number is already connected.' });
      return;
    }
    await cleanupSession(sessionId, false);
  }

  try {
    const getMySettings = () => getRuntimeSettings(sessionId);
    const updateMySetting = (key, value) => updateSetting(key, value, sessionId);

    const auth = await createBotAuthState(sessionId, xnumber);
    authFlushers.set(sessionId, auth);

    if (!cachedWaVersion) {
      const latest = await fetchLatestBaileysVersion();
      cachedWaVersion = latest.version;
    }

    const logger = pino({ level: 'silent' });
    const sock = makeWASocket({
      version: cachedWaVersion,
      logger,
      browser: Browsers.macOS('Chrome'),
      auth: {
        creds: auth.state.creds,
        keys: makeCacheableSignalKeyStore(auth.state.keys, logger)
      },
      printQRInTerminal: false,
      generateHighQualityLinkPreview: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      fireInitQueries: true,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 30000,
      keepAliveIntervalMs: 30000,
      msgRetryCounterCache,
      cachedGroupMetadata: async (jid) => groupMetaCache.get(jid),
      shouldIgnoreJid: (jid) => jid !== 'status@broadcast' && isJidBroadcast(jid)
    });

    // Track every message sent by this socket so fromMe commands don't self-loop,
    // and ensure @lid quoting uses the socket's LID identity instead of PN.
    const rawSendMessage = sock.sendMessage.bind(sock);
    sock.sendMessage = async (jid, content, options = {}) => {
      const safeOpts = sanitizeSendOptions(jid, options, sock);
      try {
        const sent = await rawSendMessage(jid, content, safeOpts);
        if (sent?.key?.id) trackSentId(sent.key.id);
        return sent;
      } catch (err) {
        if (safeOpts.quoted) {
          console.warn(`[SEND RETRY WITHOUT QUOTE] ${jid}: ${err.message}`);
          const { quoted: _dropped, ...plainOpts } = safeOpts;
          const sent = await rawSendMessage(jid, content, plainOpts);
          if (sent?.key?.id) trackSentId(sent.key.id);
          return sent;
        }
        throw err;
      }
    };

    activeSockets.set(sessionId, sock);

    sock.trackSentId = trackSentId;
    sock.knownStatusJids = new Set();
    sock.directStatusJids = new Set();
    sock.groupStatusJids = new Set();

    const getOwnLidUser = () => (sock.user?.lid ? String(sock.user.lid).split(':')[0].split('@')[0] : '');

    const addStatusJid = (candidate, bucket = 'direct') => {
      if (!candidate || typeof candidate !== 'string') return;
      const normalized = jidNormalizedUser(candidate);
      if (!normalized) return;
      if (
        normalized === '0@s.whatsapp.net' ||
        normalized === 'status@broadcast' ||
        normalized.endsWith('@g.us') ||
        normalized.endsWith('@broadcast') ||
        normalized.endsWith('@newsletter') ||
        normalized.endsWith('@bot')
      ) {
        return;
      }
      // Never add own LID (or LID digits disguised as @s.whatsapp.net), which causes Baileys to encrypt to own sender device :N
      const ownLidUser = getOwnLidUser();
      const candidateUser = normalized.split(':')[0].split('@')[0];
      if ((sock.user?.lid && areJidsSameUser(normalized, sock.user.lid)) || (ownLidUser && candidateUser === ownLidUser)) {
        return;
      }
      if (!normalized.endsWith('@s.whatsapp.net')) {
        return;
      }
      if (bucket === 'direct') {
        if (sock.directStatusJids.size < 300) sock.directStatusJids.add(normalized);
      } else if (sock.groupStatusJids.size < 300) {
        sock.groupStatusJids.add(normalized);
      }
      if (sock.knownStatusJids.size < 500) {
        sock.knownStatusJids.add(normalized);
      }
    };

    const resolveToPnJid = async (candidate) => {
      if (!candidate || typeof candidate !== 'string') return null;
      const normalized = jidNormalizedUser(candidate);
      if (!normalized) return null;
      if (normalized.endsWith('@s.whatsapp.net')) {
        const ownLidUser = getOwnLidUser();
        if (ownLidUser && normalized.split(':')[0].split('@')[0] === ownLidUser) return null;
        return normalized;
      }
      if (normalized.endsWith('@lid') && sock.signalRepository?.lidMapping?.getPNForLID) {
        try {
          const pn = await sock.signalRepository.lidMapping.getPNForLID(normalized);
          if (pn) {
            const normPn = jidNormalizedUser(pn);
            if (normPn && normPn.endsWith('@s.whatsapp.net')) return normPn;
          }
        } catch {
          // Ignore mapping failure
        }
      }
      return null;
    };

    let lastGroupAudienceSyncAt = 0;
    sock.getStatusAudienceJids = async ({ maxCount = 200, selfOnly = false } = {}) => {
      const ordered = new Set();
      const ownLidUser = getOwnLidUser();
      const addOrdered = (jid) => {
        if (!jid || typeof jid !== 'string') return;
        const norm = jidNormalizedUser(jid);
        if (!norm || !norm.endsWith('@s.whatsapp.net') || norm === '0@s.whatsapp.net') return;
        const userPart = norm.split(':')[0].split('@')[0];
        if (ownLidUser && userPart === ownLidUser) return;
        ordered.add(norm);
      };

      const mySettings = getMySettings();
      const ownPn = sock.user?.id ? jidNormalizedUser(sock.user.id) : xnumber ? `${xnumber}@s.whatsapp.net` : '';
      if (ownPn) addOrdered(ownPn);
      if (xnumber) addOrdered(`${xnumber}@s.whatsapp.net`);
      if (mySettings.OWNER_NUMBER) addOrdered(`${mySettings.OWNER_NUMBER}@s.whatsapp.net`);

      if (selfOnly) {
        return Array.from(ordered);
      }

      for (const jid of sock.directStatusJids) {
        if (ordered.size >= maxCount) break;
        addOrdered(jid);
      }

      if (ordered.size < maxCount) {
        const now = Date.now();
        const needsGroupSync =
          sock.groupStatusJids.size === 0 || now - lastGroupAudienceSyncAt > 10 * 60 * 1000;
        if (needsGroupSync) {
          try {
            const groups = await sock.groupFetchAllParticipating();
            const lidsToResolve = [];
            for (const group of Object.values(groups || {})) {
              if (group?.id) groupMetaCache.set(group.id, group);
              for (const p of group?.participants || []) {
                const rawPn = p.phoneNumber || (p.jid && p.jid.endsWith('@s.whatsapp.net') ? p.jid : null);
                if (rawPn) {
                  addStatusJid(rawPn, 'group');
                } else if (p.id?.endsWith('@s.whatsapp.net')) {
                  addStatusJid(p.id, 'group');
                } else if (p.id?.endsWith('@lid') && lidsToResolve.length < maxCount * 2) {
                  lidsToResolve.push(p.id);
                }
              }
            }
            if (lidsToResolve.length) {
              const resolved = await Promise.all(lidsToResolve.map((lid) => resolveToPnJid(lid)));
              for (const mapped of resolved) {
                if (mapped) addStatusJid(mapped, 'group');
              }
            }
            lastGroupAudienceSyncAt = Date.now();
          } catch {
            // Ignore group fetch failure
          }
        }

        for (const jid of sock.groupStatusJids) {
          if (ordered.size >= maxCount) break;
          addOrdered(jid);
        }
      }

      return Array.from(ordered).slice(0, maxCount);
    };

    sock.sendButtons = (jid, options, quoted) =>
      sendInteractiveButtons(sock, jid, options, quoted, trackSentId);
    sock.sendList = (jid, options, quoted) =>
      sendInteractiveList(sock, jid, options, quoted, trackSentId);

    sock.sendFileUrl = async (jid, url, caption = '', quoted = undefined, options = {}) => {
      const head = await axios.head(url, { timeout: 10000 });
      const mime = head.headers['content-type'] || '';
      const buf = await getBuffer(url);
      if (!buf) throw new Error('Unable to download media URL');
      if (mime.includes('gif')) {
        return sock.sendMessage(jid, { video: buf, caption, gifPlayback: true, ...options }, { quoted });
      }
      if (mime === 'application/pdf') {
        return sock.sendMessage(jid, { document: buf, mimetype: 'application/pdf', caption, ...options }, { quoted });
      }
      if (mime.startsWith('image/')) {
        return sock.sendMessage(jid, { image: buf, caption, ...options }, { quoted });
      }
      if (mime.startsWith('video/')) {
        return sock.sendMessage(jid, { video: buf, caption, mimetype: 'video/mp4', ...options }, { quoted });
      }
      if (mime.startsWith('audio/')) {
        return sock.sendMessage(jid, { audio: buf, mimetype: 'audio/mpeg', ...options }, { quoted });
      }
      return sock.sendMessage(jid, { document: buf, mimetype: mime || 'application/octet-stream', caption, ...options }, { quoted });
    };

    sock.forwardMessage = async (jid, message, forceForward = false, options = {}) => {
      const mtype = Object.keys(message.message)[0];
      const content = await generateForwardMessageContent(message, forceForward);
      const ctype = Object.keys(content)[0];
      const context = mtype !== 'conversation' ? message.message[mtype]?.contextInfo || {} : {};
      content[ctype].contextInfo = { ...context, ...content[ctype].contextInfo };
      const waMessage = await generateWAMessageFromContent(jid, content, {
        ...content[ctype],
        ...options
      });
      if (waMessage?.key?.id) trackSentId(waMessage.key.id);
      await sock.relayMessage(jid, waMessage.message, { messageId: waMessage.key.id });
      return waMessage;
    };

    if (!sock.authState.creds.registered) {
      if (!res) {
        await cleanupSession(sessionId, true);
        return;
      }
      try {
        await new Promise((r) => setTimeout(r, 2500));
        const pairingCode = await sock.requestPairingCode(xnumber);
        await updateSessionStatus(sessionId, 'pairing', xnumber);
        if (res && !res.headersSent) res.json({ code: pairingCode });
      } catch (pairErr) {
        console.error('[PAIR CODE ERROR]', pairErr.message);
        await cleanupSession(sessionId, false);
        if (res && !res.headersSent) res.status(500).json({ error: 'Failed to generate pairing code. Try again.' });
        return;
      }
    } else if (res && !res.headersSent) {
      res.json({ error: 'This number is already paired.' });
    }

    sock.ev.on('creds.update', auth.saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect } = update;

      if (connection === 'close') {
        if (manualStopping.has(sessionId)) return;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const hasRegisteredCreds = Boolean(auth?.state?.creds?.registered || auth?.state?.creds?.me?.id);
        const isLoggedOut = statusCode === DisconnectReason.loggedOut && hasRegisteredCreds;
        console.log(`[DISCONNECTED] ${sessionId} | Code: ${statusCode} | LoggedOut: ${isLoggedOut}`);

        if (isLoggedOut) {
          await cleanupSession(sessionId, 'logout');
          return;
        }

        await updateSessionStatus(sessionId, 'disconnected', xnumber);
        await cleanupSession(sessionId, false);

        let delay = 8000;
        if (statusCode === 428) delay = 18000 + Math.floor(Math.random() * 7000);
        else if (statusCode === 440 || statusCode === 408) delay = 12000;
        else if (statusCode === 403) delay = 60000;

        reconnectTimers.set(
          sessionId,
          setTimeout(() => {
            reconnectTimers.delete(sessionId);
            startSession(xnumber, null, sessionId);
          }, delay)
        );
      } else if (connection === 'open') {
        await auth.saveCreds();
        await auth.flush();
        await updateSessionStatus(sessionId, 'connected', xnumber);
        console.log(`✅ Connected: ${sessionId}`);

        try {
          const mySettings = getMySettings();
          const jid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : `${xnumber}@s.whatsapp.net`;
          const prefix = mySettings.PREFIX || '.';
          const botName = mySettings.BOT_NAME || 'Queen Lasii Mini';
          const mentionJid = resolveMentionJid(jid, jid, sock, true);
          const mentionTag = mentionJid ? mentionJid.split('@')[0] : xnumber;
          const orderQuote = buildOrderQuote({
            botName,
            mentionTag,
            displayName: sock.user?.name || botName,
            itemCount: events.commands.filter((c) => c.pattern && !c.dontAddCommandList).length,
            messageId: `QLM_BOOT_${Date.now()}`
          });

          await sock.sendList(
            jid,
            {
              title: `${botName} · CONNECTED`,
              text:
                `┏━━  ${botName.toUpperCase()} ONLINE  ━━┓\n` +
                `┃ ▪ User         : @${mentionTag}\n` +
                `┃ ▪ Prefix       : ${prefix}\n` +
                `┃ ▪ Mode         : ${String(mySettings.BOT_MODE || 'public').toUpperCase()}\n` +
                `┃ ▪ Status Reply : ${mySettings.AUTO_REPLY_STATUS ? 'ON' : 'OFF'}\n` +
                `┗━━━━━━━━━━━━━━━━━━━━━━━━━┛\n\n` +
                `Type *${prefix}menu* or select an action below.`,
              footer: `${botName} · Zero-Lag Engine`,
              buttonText: 'Select Action',
              image: getBannerBuffer(),
              mentions: mentionJid ? [mentionJid] : [],
              offerText: `${botName} · Connected`,
              offerCode: 'ONLINE',
              offerExpiration: Date.now() + 30 * 24 * 60 * 60 * 1000,
              sections: [
                {
                  title: 'Quick Start',
                  rows: [
                    { header: 'MENU', title: 'Open Main Menu', description: 'Browse all Queen Lasii Mini commands', id: `${prefix}menu` },
                    { header: 'SETTINGS', title: 'Bot Settings', description: 'Configure toggles & status reply', id: `${prefix}settings` },
                    { header: 'PING', title: 'Ping Check', description: 'Check latency and RAM usage', id: `${prefix}ping` },
                    { header: 'ALIVE', title: 'System Status', description: 'Show online status card', id: `${prefix}alive` }
                  ]
                }
              ]
            },
            orderQuote
          );
        } catch (err) {
          console.error('[WELCOME MSG]', err.message);
        }
      }
    });

    sock.ev.on('contacts.upsert', async (contacts = []) => {
      for (const c of contacts) {
        const pn = await resolveToPnJid(c?.phoneNumber || c?.jid || c?.id);
        if (pn) addStatusJid(pn, 'direct');
      }
    });

    sock.ev.on('contacts.update', async (updates = []) => {
      for (const c of updates) {
        const pn = await resolveToPnJid(c?.phoneNumber || c?.jid || c?.id);
        if (pn) addStatusJid(pn, 'direct');
      }
    });

    sock.ev.on('chats.upsert', async (chats = []) => {
      for (const c of chats) {
        const pn = await resolveToPnJid(c?.id);
        if (pn) addStatusJid(pn, 'direct');
      }
    });

    sock.ev.on('messaging-history.set', async ({ contacts = [], chats = [] } = {}) => {
      for (const c of contacts) {
        const pn = await resolveToPnJid(c?.phoneNumber || c?.jid || c?.id);
        if (pn) addStatusJid(pn, 'direct');
      }
      for (const ch of chats) {
        const pn = await resolveToPnJid(ch?.id);
        if (pn) addStatusJid(pn, 'direct');
      }
    });

    sock.ev.on('groups.update', (updates) => {
      for (const u of updates) {
        if (u.id) groupMetaCache.del(u.id);
      }
    });

    sock.ev.on('group-participants.update', async (event) => {
      try {
        if (!_lic.isAuthorized()) return;
        const mySettings = getMySettings();
        if (!mySettings.WELCOME_ENABLED) return;
        const { id, participants, action } = event;
        if (action !== 'add' && action !== 'remove') return;

        const groupCfg = await getCollection('group_configs').findOne({ group_jid: id });
        const meta = await getGroupMetadataCached(sock, id);
        const groupName = meta?.subject || 'this group';

        for (const participant of participants) {
          if (action === 'add' && groupCfg?.welcome_enabled !== false) {
            const template = groupCfg?.welcome_msg || 'Welcome @user to *{group}*';
            const text = template
              .replace(/@user/g, `@${participant.split('@')[0]}`)
              .replace(/\{group\}/g, groupName);
            await sock.sendMessage(id, { text, mentions: [participant] });
          } else if (action === 'remove' && groupCfg?.goodbye_enabled !== false && groupCfg?.goodbye_msg) {
            const text = groupCfg.goodbye_msg
              .replace(/@user/g, `@${participant.split('@')[0]}`)
              .replace(/\{group\}/g, groupName);
            await sock.sendMessage(id, { text, mentions: [participant] });
          }
        }
      } catch (err) {
        console.error('[GROUP EVENT]', err.message);
      }
    });

    sock.ev.on('call', async (calls) => {
      if (!_lic.isAuthorized()) return;
      const mySettings = getMySettings();
      if (!mySettings.ANTI_CALL) return;
      for (const call of calls) {
        if (call.status === 'offer') {
          await sock.rejectCall(call.id, call.from).catch(() => {});
          await sock
            .sendMessage(call.from, {
              text: mySettings.ANTI_CALL_MESSAGE || config.ANTI_CALL_MESSAGE
            })
            .catch(() => {});
        }
      }
    });

    sock.ev.on('messages.upsert', async (upsert) => {
      try {
        if (!_lic.isAuthorized()) return;
        if (upsert.type !== 'notify') return;

        for (const rawMek of upsert.messages || []) {
          if (!rawMek || !rawMek.message) continue;
          if (rawMek.key?.id && sentMsgIds.has(rawMek.key.id)) continue;

          const mek = {
            ...rawMek,
            message: normalizeMessageContent(rawMek.message) || rawMek.message
          };

          const mySettings = getMySettings();

          // 1. STATUS BROADCAST HANDLER
          if (mek.key && mek.key.remoteJid === 'status@broadcast') {
            if (mek.key.fromMe) continue;
            const participant = mek.key.participantAlt || mek.key.participant || mek.participant;

            if (mySettings.AUTO_READ_STATUS) {
              await sock.readMessages([mek.key]).catch(() => {});
            }

            if (mySettings.AUTO_REACT_STATUS && participant) {
              const emojis =
                Array.isArray(mySettings.STATUS_REACT_EMOJIS) && mySettings.STATUS_REACT_EMOJIS.length
                  ? mySettings.STATUS_REACT_EMOJIS
                  : ['🖤', '🤍', '⚡'];
              const emoji = emojis[Math.floor(Math.random() * emojis.length)];
              await sock
                .sendMessage(
                  'status@broadcast',
                  { react: { text: emoji, key: mek.key } },
                  { statusJidList: [participant] }
                )
                .catch(() => {});
            }

            if (mySettings.AUTO_REPLY_STATUS && participant) {
              const cooldownMin = Number(mySettings.STATUS_REPLY_COOLDOWN_MIN ?? 30);
              const cooldownKey = `${sessionId}:${participant}`;
              if (cooldownMin <= 0 || !statusReplyCooldown.get(cooldownKey)) {
                const template = mySettings.STATUS_REPLY_MESSAGE || 'Nice status {name}';
                const replyText = template
                  .replace(/\{name\}/g, mek.pushName || 'Friend')
                  .replace(/\{bot\}/g, mySettings.BOT_NAME || 'Queen Lasii Mini');

                await sock.sendMessage(participant, { text: replyText }, { quoted: rawMek }).catch(() => {});

                if (cooldownMin > 0) {
                  statusReplyCooldown.set(cooldownKey, true, cooldownMin * 60);
                }

                getCollection('status_reply_logs')
                  .insertOne({
                    session_id: sessionId,
                    sender_jid: participant,
                    sender_name: mek.pushName || 'Unknown',
                    reply_text: replyText,
                    replied_at: new Date()
                  })
                  .catch(() => {});
              }
            }
            continue;
          }

          // 2. ANTI-DELETE RECOVERY (isolated per session)
          const rawType = getContentType(mek.message);
          if (rawType === 'protocolMessage' && mek.message.protocolMessage?.type === 0) {
            if (mySettings.ANTI_DELETE) {
              const targetKey = mek.message.protocolMessage.key;
              const cached = antiDeleteStore.get(`${sessionId}:${targetKey?.id}`);
              if (cached) {
                const ownerJid = `${mySettings.OWNER_NUMBER || xnumber}@s.whatsapp.net`;
                await sock.sendMessage(ownerJid, {
                  text: `*Anti-Delete*\nFrom: @${(cached.sender || '').split('@')[0]}\nChat: ${cached.chat}`,
                  mentions: cached.sender ? [cached.sender] : []
                });
                await sock.forwardMessage(ownerJid, cached.mek, true).catch(() => {});
              }
            }
            continue;
          }

          const m = sms(sock, mek);
          const from = mek.key.remoteJid;
          if (!from) continue;
          if (!from.endsWith('@g.us')) {
            const directPn = await resolveToPnJid(mek.key.remoteJidAlt || from);
            if (directPn) addStatusJid(directPn, 'direct');
            const senderPn = await resolveToPnJid(mek.key.participantAlt || m.sender);
            if (senderPn) addStatusJid(senderPn, 'direct');
          }

          if (!mek.key.fromMe && mySettings.ANTI_DELETE) {
            storeAntiDeleteMessage(sessionId, mek.key.id, {
              mek: rawMek,
              chat: from,
              sender: m.sender
            });
          }

          const body = (m.body || '').trim();
          const prefix = mySettings.PREFIX || '.';
          const isCmd = body.startsWith(prefix);

          const aiEnabled = mySettings.AI_ENABLED !== false;
          const wake = !isCmd && aiEnabled && mySettings.AI_PREFIXLESS_WAKE !== false ? extractWakePrompt(body) : null;
          const repliedToNexa = Boolean(
            !isCmd && aiEnabled && !wake && body && m.quoted?.id && isNexaReplyMessage(m.quoted.id)
          );
          const isVoiceWakeCandidate = Boolean(
            !isCmd && aiEnabled && !wake && !repliedToNexa && !body && m.type === 'audioMessage' && mySettings.AI_VOICE_WAKE !== false
          );

          if (!isCmd && !wake && !repliedToNexa && !isVoiceWakeCandidate) continue;

          const isGroup = from.endsWith('@g.us');
          const sender = m.sender || from;
          const senderNumber = sender.split(':')[0].split('@')[0];
          const altJid = mek.key.participantAlt || mek.key.remoteJidAlt || '';
          const altNumber = altJid.split(':')[0].split('@')[0];

          const botJid = sock.user?.id || '';
          const botLid = sock.user?.lid || '';
          const botNumber = botJid.split(':')[0].split('@')[0];
          const botNumber2 = jidNormalizedUser(botJid);
          const pushname = mek.pushName || 'User';

          const isMe =
            Boolean(mek.key.fromMe) ||
            (botJid && areJidsSameUser(sender, botJid)) ||
            (botLid && areJidsSameUser(sender, botLid)) ||
            botNumber === senderNumber ||
            botNumber === altNumber;

          const ownerNum = mySettings.OWNER_NUMBER || xnumber;
          const isOwner =
            isMe ||
            senderNumber === xnumber ||
            senderNumber === ownerNum ||
            altNumber === xnumber ||
            altNumber === ownerNum;

          // Enforce BOT_MODE for this session only
          const botMode = String(mySettings.BOT_MODE || 'public').toLowerCase();
          if (!isOwner) {
            if (botMode === 'private') continue;
            if (botMode === 'groups' && !isGroup) continue;
            if (botMode === 'inbox' && isGroup) continue;
          }

          const reply = async (teks) => {
            try {
              return await sock.sendMessage(from, { text: String(teks) }, { quoted: mek });
            } catch (err) {
              console.warn('[REPLY FALLBACK]', err.message);
              return await sock.sendMessage(from, { text: String(teks) });
            }
          };

          let groupMetadata = null;
          let groupName = '';
          let participants = [];
          let groupAdmins = [];
          let isBotAdmins = false;
          let isAdmins = false;
          let groupMetaLoaded = false;

          const ensureGroupMeta = async () => {
            if (!isGroup || groupMetaLoaded) return;
            groupMetaLoaded = true;
            groupMetadata = await getGroupMetadataCached(sock, from);
            groupName = groupMetadata?.subject || '';
            participants = groupMetadata?.participants || [];
            groupAdmins = getGroupAdmins(participants);
            isBotAdmins = groupAdmins.some(
              (a) =>
                (botNumber2 && areJidsSameUser(a, botNumber2)) ||
                (botLid && areJidsSameUser(a, botLid))
            );
            isAdmins = groupAdmins.some(
              (a) =>
                areJidsSameUser(a, sender) ||
                (altJid && areJidsSameUser(a, altJid))
            );
          };

          const ctxSettingsSnapshot = { ...mySettings };
          const scopedUpdateSetting = async (key, value) => {
            await updateMySetting(key, value);
            Object.assign(ctxSettingsSnapshot, getMySettings());
          };

          const executeCommandByName = async (targetCmdName, targetArgsStr = '', execOpts = {}) => {
            const cmdLower = String(targetCmdName || '').trim().toLowerCase();
            if (!cmdLower) return { executed: false };
            const matchedCmd = commandMap.get(cmdLower);
            const dbCmd = matchedCmd?.pattern
              ? runtimeCommandState.get(String(matchedCmd.pattern).toLowerCase())
              : runtimeCommandState.get(cmdLower);
            if (!matchedCmd) {
              if (!execOpts.silentNotFound && cmdLower === 'jid') {
                await reply(from);
                return { executed: true };
              }
              return { executed: false };
            }

            const sessionDisabledList = Array.isArray(getMySettings().DISABLED_COMMANDS)
              ? getMySettings().DISABLED_COMMANDS.map((c) => String(c).toLowerCase())
              : [];
            if (
              (dbCmd && dbCmd.is_enabled === false) ||
              sessionDisabledList.includes(String(matchedCmd.pattern).toLowerCase())
            ) {
              if (execOpts.silentNotFound) {
                await reply(`🚫 Command *${matchedCmd.pattern}* is currently disabled for this bot.`);
              }
              return { executed: false };
            }

            if (isGroup && (matchedCmd.category === 'group' || dbCmd?.admin_only || execOpts.forceGroupMeta)) {
              await ensureGroupMeta();
            }

            if (matchedCmd.category === 'owner' && !isOwner) {
              await reply('🔒 Owner only command.');
              return { executed: false };
            }
            if (dbCmd?.owner_only && !isOwner) {
              await reply('Owner only command.');
              return { executed: false };
            }
            if (dbCmd?.admin_only && !isOwner && !isAdmins) {
              await reply('Admin only command.');
              return { executed: false };
            }

            if (matchedCmd.react) {
              sock.sendMessage(from, { react: { text: matchedCmd.react, key: mek.key } }).catch(() => {});
            }

            const qText = String(targetArgsStr || '').trim();
            const argsArr = qText ? qText.split(/\s+/) : [];
            Object.assign(ctxSettingsSnapshot, getMySettings());

            try {
              console.log(`[CMD] [${sessionId}] ${prefix}${cmdLower} from ${senderNumber} in ${from} (owner=${isOwner})`);
              await Promise.resolve(
                matchedCmd.function(sock, mek, m, {
                  sessionId,
                  from,
                  prefix,
                  quoted: m.quoted,
                  body,
                  isCmd: true,
                  command: cmdLower,
                  args: argsArr,
                  q: qText,
                  isGroup,
                  sender,
                  senderNumber,
                  botNumber2,
                  botNumber,
                  pushname,
                  isMe,
                  isOwner,
                  groupMetadata,
                  groupName,
                  participants,
                  groupAdmins,
                  isBotAdmins,
                  isAdmins,
                  runtimeSettings: ctxSettingsSnapshot,
                  runtimeCommandState,
                  commandMap,
                  updateSetting: scopedUpdateSetting,
                  updateCommandFlags,
                  executeCommandByName,
                  reply
                })
              );

              getCollection('command_logs')
                .insertOne({
                  session_id: sessionId,
                  command_name: cmdLower,
                  chat_jid: from,
                  sender: senderNumber || altNumber,
                  succeeded: true,
                  executed_at: new Date()
                })
                .catch(() => {});

              recordUserCommandUsage(`${from}:${senderNumber || sender}`, cmdLower, qText, pushname).catch(() => {});
              return { executed: true };
            } catch (err) {
              console.error('[PLUGIN ERROR]', cmdLower, err);
              await reply(`Command error: ${err.message}`).catch(() => {});
              getCollection('command_logs')
                .insertOne({
                  session_id: sessionId,
                  command_name: cmdLower,
                  chat_jid: from,
                  sender: senderNumber || altNumber,
                  succeeded: false,
                  error_message: String(err.message || err),
                  executed_at: new Date()
                })
                .catch(() => {});
              return { executed: false, error: err };
            }
          };

          // Handle Voice Note Wake ("Nexa ...") without text prefix
          if (isVoiceWakeCandidate) {
            const audSecs = Number(m.msg?.seconds || 0);
            if (audSecs > 60 || (!isOwner && isGroup)) continue;
            try {
              const audBuf = await m.download();
              if (!audBuf || audBuf.length < 256) continue;
              const mime = m.msg?.mimetype || 'audio/ogg';
              const tr = await transcribeVoiceBuffer(audBuf, mime);
              const spoken = String(tr?.text || '').trim();
              if (!spoken || !VOICE_WAKE_REGEX.test(spoken)) continue;

              const cleanedSpoken = spoken.replace(/^(?:hey|hi|ok|yo|hello)?\s*(?:nexa|neksa|nixa|neksha|nexsa|next\s*a|next\s*are|නෙක්සා)[,:\s-]*/i, '').trim() || spoken;
              await ensureGroupMeta();
              await handleNexaRequest(
                sock,
                mek,
                m,
                {
                  sessionId,
                  from,
                  prefix,
                  quoted: m.quoted,
                  body: spoken,
                  q: cleanedSpoken,
                  isGroup,
                  sender,
                  senderNumber,
                  botNumber2,
                  botNumber,
                  pushname,
                  isMe,
                  isOwner,
                  groupMetadata,
                  groupName,
                  participants,
                  groupAdmins,
                  isBotAdmins,
                  isAdmins,
                  runtimeSettings: ctxSettingsSnapshot,
                  runtimeCommandState,
                  commandMap,
                  updateSetting: scopedUpdateSetting,
                  updateCommandFlags,
                  executeCommandByName,
                  reply
                },
                { promptOverride: cleanedSpoken, preTranscribedText: spoken }
              );
            } catch {
              // Ignore failed background voice wake transcription
            }
            continue;
          }

          // Handle Prefixless Text/Caption Wake ("Nexa ...") or reply to Nexa message
          if (wake || repliedToNexa) {
            if (mySettings.AUTO_READ_MESSAGES && !mek.key.fromMe) {
              sock.readMessages([mek.key]).catch(() => {});
            }
            if (mySettings.AUTO_TYPING) {
              sock.sendPresenceUpdate('composing', from).catch(() => {});
              setTimeout(() => sock.sendPresenceUpdate('paused', from).catch(() => {}), 2200);
            }
            await ensureGroupMeta();
            const promptText = wake ? wake.prompt : body;
            await handleNexaRequest(
              sock,
              mek,
              m,
              {
                sessionId,
                from,
                prefix,
                quoted: m.quoted,
                body,
                q: promptText,
                isGroup,
                sender,
                senderNumber,
                botNumber2,
                botNumber,
                pushname,
                isMe,
                isOwner,
                groupMetadata,
                groupName,
                participants,
                groupAdmins,
                isBotAdmins,
                isAdmins,
                runtimeSettings: ctxSettingsSnapshot,
                runtimeCommandState,
                commandMap,
                updateSetting: scopedUpdateSetting,
                updateCommandFlags,
                executeCommandByName,
                reply
              },
              { promptOverride: promptText }
            );
            continue;
          }

          const withoutPrefix = body.slice(prefix.length).trim();
          if (!withoutPrefix) continue;

          const parts = withoutPrefix.split(/\s+/);
          const command = (parts[0] || '').toLowerCase();
          const args = parts.slice(1);
          const q = args.join(' ');

          if (mySettings.AUTO_READ_MESSAGES && !mek.key.fromMe) {
            sock.readMessages([mek.key]).catch(() => {});
          }

          if (mySettings.AUTO_TYPING) {
            sock.sendPresenceUpdate('composing', from).catch(() => {});
            setTimeout(() => sock.sendPresenceUpdate('paused', from).catch(() => {}), 2200);
          } else if (mySettings.AUTO_RECORDING) {
            sock.sendPresenceUpdate('recording', from).catch(() => {});
            setTimeout(() => sock.sendPresenceUpdate('paused', from).catch(() => {}), 2200);
          }

          await executeCommandByName(command, q);
        }
      } catch (err) {
        console.error('[MESSAGE UPSERT]', err.message);
      }
    });
  } catch (err) {
    console.error('[START SESSION ERROR]', err);
    await cleanupSession(sessionId, false);
    if (res && !res.headersSent) res.status(500).json({ error: 'Pair failed: ' + err.message });
  }
}

async function disconnectAllForLicenseRevoke(state) {
  console.warn(`[LICENSE] Revoked (${state?.reason || 'unverified'}) — disconnecting active sessions.`);
  const ids = Array.from(activeSockets.keys());
  for (const id of ids) {
    await cleanupSession(id, false).catch(() => {});
  }
}

let restoringSessions = false;

async function restoreAllSessions() {
  if (restoringSessions) return;
  if (!_lic.isAuthorized()) {
    console.warn('[LICENSE] Skipping session restore — base is locked.');
    return;
  }
  restoringSessions = true;
  try {
    const sessions = await getCollection('bot_sessions')
      .find({ creds_json: { $exists: true, $ne: null } }, { projection: { session_id: 1, phone_number: 1, status: 1 } })
      .toArray();

    const toRestore = sessions.filter((s) => s?.session_id && !activeSockets.has(s.session_id));
    const capped = toRestore.slice(0, MAX_SESSIONS);
    console.log(`Restoring ${capped.length} WhatsApp session(s) (max ${MAX_SESSIONS})...`);

    const CONCURRENCY = 4;
    let index = 0;

    async function worker() {
      while (index < capped.length) {
        if (!_lic.isAuthorized()) break;
        const s = capped[index++];
        if (!s?.session_id || activeSockets.has(s.session_id)) continue;
        const number = s.phone_number || s.session_id.replace(/^(dina|nexatop|qlm)_/, '');
        await startSession(number, null, s.session_id).catch((err) =>
          console.error('[RESTORE]', s.session_id, err.message)
        );
        await new Promise((r) => setTimeout(r, 900));
      }
    }

    const workers = Array.from({ length: Math.min(CONCURRENCY, capped.length) }, () => worker());
    await Promise.all(workers);
  } catch (err) {
    console.error('[RESTORE ALL]', err.message);
  } finally {
    restoringSessions = false;
  }
}

async function bootstrapBot() {
  if (initialized) return;
  initialized = true;

  licenseGuard.onRevoke((state) => {
    disconnectAllForLicenseRevoke(state).catch(() => {});
  });
  licenseGuard.onUnlock(() => {
    syncDatabaseConfig()
      .then(() => restoreAllSessions())
      .catch((err) => console.error('[RESTORE UNLOCK]', err.message));
  });
  onMongoConnected(() => {
    syncDatabaseConfig()
      .then(() => {
        if (_lic.isAuthorized()) return restoreAllSessions();
      })
      .catch((err) => console.error('[RESTORE MONGO]', err.message));
  });

  const lic = await licenseGuard.verifyLicense(true);
  licenseGuard.startPeriodicCheck();

  await connectStorage();
  await syncDatabaseConfig();
  syncTimer = setInterval(syncDatabaseConfig, 30000);

  if (lic.ok) {
    restoreAllSessions().catch((err) => console.error('[RESTORE BOOT]', err.message));
  } else {
    console.warn(`[LICENSE] Base locked on boot: ${lic.reason}`);
  }
}

async function shutdownBot() {
  licenseGuard.stopPeriodicCheck();
  if (syncTimer) clearInterval(syncTimer);
  for (const flusher of authFlushers.values()) {
    await flusher.flush().catch(() => {});
  }
  await closeStorage();
}

async function getPublicStatus() {
  const totalSessions = await countTotalSessions();
  const activeCount = Object.values(getSocketStatus()).filter(Boolean).length;
  const gSettings = getRuntimeSettings(GLOBAL_SESSION_ID);
  return {
    storageMode: getStorageMode(),
    storageError: getStorageError(),
    activeConnections: activeCount,
    totalSessions,
    maxSessions: MAX_SESSIONS,
    availableSlots: Math.max(0, MAX_SESSIONS - totalSessions),
    botName: gSettings.BOT_NAME || 'Queen Lasii Mini',
    prefix: gSettings.PREFIX || '.',
    autoReadStatus: Boolean(gSettings.AUTO_READ_STATUS),
    autoReactStatus: Boolean(gSettings.AUTO_REACT_STATUS),
    autoReplyStatus: Boolean(gSettings.AUTO_REPLY_STATUS),
    commandCount: events.commands.filter((c) => c.pattern).length,
    uptimeSec: Math.round(process.uptime()),
    memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024)
  };
}

function getAdminRouter() {
  return createAdminApi({
    MAX_SESSIONS,
    getRuntimeSettings,
    getSessionOverrides,
    setRuntimeSettings,
    resetSessionSettings,
    getSocketStatus,
    logoutSession,
    deleteSession,
    updateCommandFlags
  });
}

function getUserRouter() {
  return createUserApi({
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
  });
}

module.exports = {
  GLOBAL_SESSION_ID,
  MAX_SESSIONS,
  bootstrapBot,
  shutdownBot,
  countTotalSessions,
  resolveSessionIdForNumber,
  startSession,
  logoutSession,
  deleteSession,
  getRuntimeSettings,
  setRuntimeSettings,
  updateSetting,
  resetSessionSettings,
  getPublicStatus,
  getAdminRouter,
  getUserRouter
};
