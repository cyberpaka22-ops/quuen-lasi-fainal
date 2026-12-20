'use strict';
require('./licenseGuard').guardFile('bot/lib/authState.js');

const { initAuthCreds, BufferJSON, proto } = require('@rexxhayanasi/elaina-baileys');
const { getCollection } = require('./db');

/**
 * Zero-Lag MongoDB Auth State for Mod Baileys
 * - Keeps credentials & signal keys in RAM for O(1) reads
 * - Coalesces flushes with loop guarantees so await flush() never skips dirty creds/keys
 * - Restores failed batch mutations so transient DB hiccups never drop auth keys
 */
async function createBotAuthState(sessionId, defaultPhone = '') {
  const sessionsCol = getCollection('bot_sessions');
  const keysCol = getCollection('auth_keys');

  const sessionDoc = await sessionsCol.findOne({ session_id: sessionId });
  let creds;
  if (sessionDoc && sessionDoc.creds_json) {
    creds = JSON.parse(sessionDoc.creds_json, BufferJSON.reviver);
  } else {
    creds = initAuthCreds();
  }

  const keyCache = new Map();
  const existingKeys = await keysCol.find({ session_id: sessionId }).toArray();
  for (const doc of existingKeys) {
    if (String(doc?.key_id || '').startsWith('message-secret-')) continue;
    try {
      keyCache.set(doc.key_id, JSON.parse(doc.value_json, BufferJSON.reviver));
    } catch {
      // Skip malformed entry
    }
  }

  const dirtyUpserts = new Map();
  const dirtyDeletes = new Set();
  let credsDirty = false;
  let flushTimer = null;
  let activeFlushPromise = null;
  let cleared = false;

  function resolvePhoneNumber() {
    const meDigits = creds?.me?.id ? String(creds.me.id).split(':')[0].split('@')[0].replace(/[^0-9]/g, '') : '';
    if (meDigits) return meDigits;
    const fromDefault = String(defaultPhone || '').replace(/[^0-9]/g, '');
    if (fromDefault) return fromDefault;
    return sessionDoc?.phone_number || String(sessionId || '').replace(/^(dina|nexatop|qlm)_/, '').replace(/[^0-9]/g, '');
  }

  async function runFlushLoop() {
    while (!cleared && (credsDirty || dirtyUpserts.size > 0 || dirtyDeletes.size > 0)) {
      if (credsDirty) {
        credsDirty = false;
        const credsJson = JSON.stringify(creds, BufferJSON.replacer);
        const phoneNumber = resolvePhoneNumber();
        const setDoc = {
          session_id: sessionId,
          creds_json: credsJson,
          registered: Boolean(creds?.registered),
          updated_at: new Date()
        };
        if (phoneNumber) setDoc.phone_number = phoneNumber;

        try {
          await sessionsCol.updateOne(
            { session_id: sessionId },
            {
              $set: setDoc,
              $setOnInsert: {
                created_at: new Date(),
                status: creds?.registered ? 'connected' : 'pairing'
              }
            },
            { upsert: true }
          );
        } catch (err) {
          credsDirty = true;
          throw err;
        }
      }

      if (dirtyUpserts.size > 0 || dirtyDeletes.size > 0) {
        const batchUpserts = new Map(dirtyUpserts);
        const batchDeletes = new Set(dirtyDeletes);
        dirtyUpserts.clear();
        dirtyDeletes.clear();

        const ops = [];
        for (const [keyId, valueJson] of batchUpserts.entries()) {
          ops.push({
            updateOne: {
              filter: { session_id: sessionId, key_id: keyId },
              update: {
                $set: {
                  session_id: sessionId,
                  key_id: keyId,
                  value_json: valueJson,
                  updated_at: new Date()
                }
              },
              upsert: true
            }
          });
        }
        for (const keyId of batchDeletes.values()) {
          ops.push({
            deleteOne: {
              filter: { session_id: sessionId, key_id: keyId }
            }
          });
        }

        if (ops.length > 0) {
          try {
            await keysCol.bulkWrite(ops, { ordered: false });
          } catch (err) {
            // Re-queue failed keys so nothing is lost
            for (const [k, v] of batchUpserts.entries()) {
              if (!dirtyUpserts.has(k) && !dirtyDeletes.has(k)) dirtyUpserts.set(k, v);
            }
            for (const k of batchDeletes.values()) {
              if (!dirtyUpserts.has(k)) dirtyDeletes.add(k);
            }
            throw err;
          }
        }
      }
    }
  }

  async function flush() {
    if (cleared) return;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (activeFlushPromise) {
      return activeFlushPromise;
    }
    if (!credsDirty && dirtyUpserts.size === 0 && dirtyDeletes.size === 0) return;

    activeFlushPromise = runFlushLoop()
      .catch((err) => {
        console.error(`[AUTH FLUSH ERROR] ${sessionId}:`, err.message);
      })
      .finally(() => {
        activeFlushPromise = null;
      });
    return activeFlushPromise;
  }

  function scheduleFlush() {
    if (cleared || flushTimer) return;
    flushTimer = setTimeout(async () => {
      flushTimer = null;
      await flush();
    }, 600);
  }

  async function saveCreds() {
    if (cleared) return;
    credsDirty = true;
    if (creds?.registered || creds?.me?.id) {
      await flush();
    } else {
      scheduleFlush();
    }
  }

  async function clearAuthOnly() {
    cleared = true;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (activeFlushPromise) {
      await activeFlushPromise.catch(() => {});
    }
    dirtyUpserts.clear();
    dirtyDeletes.clear();
    keyCache.clear();
    credsDirty = false;
    await Promise.all([
      sessionsCol.deleteOne({ session_id: sessionId }),
      keysCol.deleteMany({ session_id: sessionId })
    ]);
  }

  async function clearSession() {
    cleared = true;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (activeFlushPromise) {
      await activeFlushPromise.catch(() => {});
    }
    dirtyUpserts.clear();
    dirtyDeletes.clear();
    keyCache.clear();
    credsDirty = false;
    await Promise.all([
      sessionsCol.deleteOne({ session_id: sessionId }),
      keysCol.deleteMany({ session_id: sessionId }),
      getCollection('bot_settings').deleteMany({ session_id: sessionId })
    ]);
  }

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          for (const id of ids) {
            const keyId = `${type}-${id}`;
            let value = keyCache.get(keyId) || null;
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          }
          return data;
        },
        set: async (data) => {
          if (cleared) return;
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const keyId = `${category}-${id}`;
              if (value) {
                keyCache.set(keyId, value);
                dirtyDeletes.delete(keyId);
                dirtyUpserts.set(keyId, JSON.stringify(value, BufferJSON.replacer));
              } else {
                keyCache.delete(keyId);
                dirtyUpserts.delete(keyId);
                dirtyDeletes.add(keyId);
              }
            }
          }
          scheduleFlush();
        }
      }
    },
    saveCreds,
    flush,
    clearAuthOnly,
    clearSession
  };
}

module.exports = { createBotAuthState };
