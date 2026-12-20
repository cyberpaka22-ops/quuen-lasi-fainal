'use strict';
require('./licenseGuard').guardFile('bot/lib/db.js');

const { MongoClient } = require('mongodb');
const fs = require('fs');
const path = require('path');
const { encryptJSON, decryptJSON, isEncryptedJSON } = require('./nexaSecure');

let client = null;
let mongoDb = null;
let connectingPromise = null;
let storageMode = 'uninitialized'; // 'mongodb' | 'local'
let storageError = '';
let mongoEnvVarUsed = '';
let mongoRetryTimer = null;
const mongoConnectListeners = new Set();

const LEGACY_STORE_FILES = ['/tmp/nexatop-bot-store/store.json', '/tmp/dina-bot-store/store.json'];
const LOCAL_STORE_DIR = '/tmp/queen-lasii-mini-store';
const LOCAL_STORE_FILE = path.join(LOCAL_STORE_DIR, 'store.json');
let localStore = {};
let localFlushTimer = null;
let localFlushing = false;
let localFlushDirty = false;

function sanitizeMongoUri(raw = '') {
  return String(raw || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/^(mongodb(?:\+srv)?:\/\/[^:@/\s]+):\s+/i, '$1:');
}

function resolveMongoUri() {
  const candidates = [
    'MONGODB_URI',
    'MONGO_URI',
    'MONGO_URL',
    'MONGO_PUBLIC_URL',
    'MONGODB_URL'
  ];
  for (const name of candidates) {
    const cleaned = sanitizeMongoUri(process.env[name] || '');
    if (cleaned) {
      return { uri: cleaned, envName: name };
    }
  }
  return { uri: '', envName: '' };
}

function resolveDbNameFromUri(uri) {
  const explicit = String(process.env.MONGODB_DB_NAME || '')
    .trim()
    .replace(/^["']|["']$/g, '');
  if (explicit) return explicit;
  try {
    const parsed = new URL(uri);
    const dbPath = String(parsed.pathname || '').replace(/^\/+/, '').split('/')[0].trim();
    if (dbPath) return decodeURIComponent(dbPath);
  } catch {
    // Fallback below
  }
  return 'queen_lasii_mini_bot';
}

function redactMongoError(err) {
  const msg = String(err?.message || err || 'MongoDB connection failed');
  return msg.replace(/mongodb(?:\+srv)?:\/\/[^\s"'<>]+/gi, 'mongodb://[redacted]');
}

function serializeLocalStore() {
  const key = process.env.NEXA_SECURE_KEY;
  if (typeof key === 'string' && key.length > 0) {
    return JSON.stringify(encryptJSON(localStore, key));
  }
  return JSON.stringify(localStore);
}

function deserializeLocalStore(rawText) {
  const parsed = JSON.parse(rawText);
  if (isEncryptedJSON(parsed)) {
    const key = process.env.NEXA_SECURE_KEY;
    if (typeof key !== 'string' || !key.length) {
      throw new Error('Encrypted store detected but NEXA_SECURE_KEY is not set');
    }
    return decryptJSON(parsed, key);
  }
  return parsed;
}

function loadLocalStore() {
  try {
    fs.mkdirSync(LOCAL_STORE_DIR, { recursive: true });
    if (!fs.existsSync(LOCAL_STORE_FILE)) {
      const legacy = LEGACY_STORE_FILES.find((p) => fs.existsSync(p));
      if (legacy) fs.copyFileSync(legacy, LOCAL_STORE_FILE);
    }
    if (fs.existsSync(LOCAL_STORE_FILE)) {
      const raw = fs.readFileSync(LOCAL_STORE_FILE, 'utf8');
      localStore = deserializeLocalStore(raw);
      if (Array.isArray(localStore.auth_keys) && localStore.auth_keys.length > 2000) {
        const before = localStore.auth_keys.length;
        localStore.auth_keys = localStore.auth_keys.filter(
          (k) => !String(k?.key_id || '').startsWith('message-secret-')
        );
        if (localStore.auth_keys.length !== before) {
          scheduleLocalFlush();
        }
      }
    }
  } catch (err) {
    console.error('[LOCAL STORE LOAD]', err?.message || 'Could not load local store');
    localStore = {};
  }
}

async function flushLocalStoreAsync() {
  if (localFlushing) {
    localFlushDirty = true;
    return;
  }
  localFlushing = true;
  try {
    do {
      localFlushDirty = false;
      await fs.promises.mkdir(LOCAL_STORE_DIR, { recursive: true });
      const tmpFile = `${LOCAL_STORE_FILE}.tmp`;
      await fs.promises.writeFile(tmpFile, serializeLocalStore(), 'utf8');
      await fs.promises.rename(tmpFile, LOCAL_STORE_FILE);
    } while (localFlushDirty);
  } catch (e) {
    console.error('[LOCAL STORE FLUSH]', e.message);
  } finally {
    localFlushing = false;
  }
}

function scheduleLocalFlush() {
  if (localFlushTimer) return;
  localFlushTimer = setTimeout(() => {
    localFlushTimer = null;
    void flushLocalStoreAsync();
  }, 300);
}

function matchesFilter(doc, filter = {}) {
  for (const [k, v] of Object.entries(filter)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
      if ('$exists' in v) {
        const exists = doc[k] !== undefined;
        if (Boolean(v.$exists) !== exists) return false;
      }
      if ('$ne' in v) {
        if (doc[k] === v.$ne) return false;
      }
      if ('$in' in v && Array.isArray(v.$in)) {
        if (!v.$in.includes(doc[k])) return false;
      }
      if ('$nin' in v && Array.isArray(v.$nin)) {
        if (v.$nin.includes(doc[k])) return false;
      }
      continue;
    }
    if (doc[k] !== v) return false;
  }
  return true;
}

function applyUpdate(doc, update) {
  const next = { ...doc };
  if (update.$set) Object.assign(next, update.$set);
  if (update.$setOnInsert && !doc.__existing) Object.assign(next, update.$setOnInsert);
  if (update.$unset) {
    for (const k of Object.keys(update.$unset)) {
      delete next[k];
    }
  }
  delete next.__existing;
  return next;
}

function createLocalCollection(name) {
  if (!Array.isArray(localStore[name])) localStore[name] = [];
  const rows = () => localStore[name];

  return {
    async findOne(filter = {}, options = {}) {
      const found = rows().find((d) => matchesFilter(d, filter)) || null;
      if (!found) return null;
      if (options.projection) {
        const inclusiveKeys = Object.entries(options.projection)
          .filter(([, v]) => v === 1)
          .map(([k]) => k);
        if (inclusiveKeys.length) {
          const narrow = {};
          for (const k of inclusiveKeys) narrow[k] = found[k];
          return narrow;
        }
        const clone = { ...found };
        for (const [k, v] of Object.entries(options.projection)) {
          if (v === 0) delete clone[k];
        }
        return clone;
      }
      return { ...found };
    },
    find(filter = {}, options = {}) {
      let list = rows().filter((d) => matchesFilter(d, filter));
      if (options.projection) {
        const inclusiveKeys = Object.entries(options.projection)
          .filter(([, v]) => v === 1)
          .map(([k]) => k);
        list = list.map((d) => {
          if (inclusiveKeys.length) {
            const narrow = {};
            for (const k of inclusiveKeys) narrow[k] = d[k];
            return narrow;
          }
          const clone = { ...d };
          for (const [k, v] of Object.entries(options.projection)) {
            if (v === 0) delete clone[k];
          }
          return clone;
        });
      } else {
        list = list.map((d) => ({ ...d }));
      }
      const cursor = {
        sort(spec) {
          const entries = Object.entries(spec);
          list.sort((a, b) => {
            for (const [k, dir] of entries) {
              const av = a[k] instanceof Date ? a[k].getTime() : a[k] ?? 0;
              const bv = b[k] instanceof Date ? b[k].getTime() : b[k] ?? 0;
              if (av < bv) return dir < 0 ? 1 : -1;
              if (av > bv) return dir < 0 ? -1 : 1;
            }
            return 0;
          });
          return cursor;
        },
        limit(n) {
          list = list.slice(0, n);
          return cursor;
        },
        async toArray() {
          return list;
        }
      };
      return cursor;
    },
    async updateOne(filter, update, options = {}) {
      const arr = rows();
      const idx = arr.findIndex((d) => matchesFilter(d, filter));
      if (idx >= 0) {
        arr[idx] = applyUpdate({ ...arr[idx], __existing: true }, update);
        scheduleLocalFlush();
        return { matchedCount: 1, modifiedCount: 1 };
      }
      if (options.upsert) {
        const base = {};
        for (const [k, v] of Object.entries(filter)) {
          if (typeof v !== 'object' || v === null) base[k] = v;
        }
        const inserted = applyUpdate(base, update);
        arr.push(inserted);
        scheduleLocalFlush();
        return { matchedCount: 0, upsertedCount: 1 };
      }
      return { matchedCount: 0, modifiedCount: 0 };
    },
    async updateMany(filter, update) {
      const arr = rows();
      let modifiedCount = 0;
      for (let i = 0; i < arr.length; i++) {
        if (matchesFilter(arr[i], filter)) {
          arr[i] = applyUpdate({ ...arr[i], __existing: true }, update);
          modifiedCount++;
        }
      }
      if (modifiedCount > 0) scheduleLocalFlush();
      return { matchedCount: modifiedCount, modifiedCount };
    },
    async findOneAndUpdate(filter, update, options = {}) {
      await this.updateOne(filter, update, { upsert: Boolean(options.upsert) });
      return this.findOne(filter);
    },
    async countDocuments(filter = {}) {
      return rows().filter((d) => matchesFilter(d, filter)).length;
    },
    async insertOne(doc) {
      const arr = rows();
      arr.push({ ...doc });
      if (arr.length > 1200) arr.splice(0, arr.length - 1200);
      scheduleLocalFlush();
      return { insertedId: doc._id || Date.now() };
    },
    async deleteOne(filter) {
      const arr = rows();
      const idx = arr.findIndex((d) => matchesFilter(d, filter));
      if (idx >= 0) {
        arr.splice(idx, 1);
        scheduleLocalFlush();
        return { deletedCount: 1 };
      }
      return { deletedCount: 0 };
    },
    async deleteMany(filter) {
      const arr = rows();
      const kept = arr.filter((d) => !matchesFilter(d, filter));
      const deletedCount = arr.length - kept.length;
      localStore[name] = kept;
      scheduleLocalFlush();
      return { deletedCount };
    },
    async bulkWrite(ops) {
      for (const op of ops) {
        if (op.updateOne) {
          await this.updateOne(op.updateOne.filter, op.updateOne.update, {
            upsert: Boolean(op.updateOne.upsert)
          });
        } else if (op.deleteOne) {
          await this.deleteOne(op.deleteOne.filter);
        }
      }
    }
  };
}

async function migrateSettingsIndexes(db) {
  const settingsCol = db.collection('bot_settings');
  try {
    const indexes = await settingsCol.indexes().catch(() => []);
    for (const idx of indexes) {
      if (
        idx.name === 'setting_key_1' ||
        (idx.unique && idx.key && idx.key.setting_key === 1 && !idx.key.session_id)
      ) {
        await settingsCol.dropIndex(idx.name).catch(() => {});
      }
    }
    await settingsCol
      .updateMany(
        { $or: [{ session_id: { $exists: false } }, { session_id: null }, { session_id: '' }] },
        { $set: { session_id: '__global__' } }
      )
      .catch(() => {});
    await settingsCol.createIndex({ session_id: 1, setting_key: 1 }, { unique: true });
  } catch (err) {
    console.error('[SETTINGS INDEX MIGRATION]', err.message);
  }
}

async function ensureMongoIndexes(db) {
  await Promise.all([
    db.collection('bot_sessions').createIndex({ session_id: 1 }, { unique: true }),
    db.collection('auth_keys').createIndex({ session_id: 1, key_id: 1 }, { unique: true }),
    migrateSettingsIndexes(db),
    db.collection('bot_commands').createIndex({ command_name: 1 }, { unique: true }),
    db.collection('group_configs').createIndex({ group_jid: 1 }, { unique: true }),
    db.collection('nexa_memory').createIndex({ user_key: 1 }, { unique: true }),
    db.collection('command_logs').createIndex({ executed_at: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 7 }),
    db.collection('session_events').createIndex({ created_at: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 7 }),
    db.collection('status_reply_logs').createIndex({ replied_at: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 3 })
  ]);
}

async function tryConnectMongo(uri, dbName, maxAttempts = 1) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let tempClient = null;
    try {
      tempClient = new MongoClient(uri, {
        maxPoolSize: 10,
        minPoolSize: 1,
        serverSelectionTimeoutMS: 20000,
        connectTimeoutMS: 15000,
        socketTimeoutMS: 45000,
        retryWrites: true,
        retryReads: true
      });
      await tempClient.connect();
      const db = tempClient.db(dbName);
      await db.command({ ping: 1 });
      await ensureMongoIndexes(db);
      return { connectedClient: tempClient, db };
    } catch (err) {
      lastErr = err;
      if (tempClient) {
        await tempClient.close().catch(() => {});
      }
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 2500));
      }
    }
  }
  throw lastErr || new Error('MongoDB connection failed');
}

function stopMongoRetry() {
  if (mongoRetryTimer) {
    clearInterval(mongoRetryTimer);
    mongoRetryTimer = null;
  }
}

function startMongoRetry(uri, dbName) {
  if (mongoRetryTimer) return;
  mongoRetryTimer = setInterval(async () => {
    if (storageMode === 'mongodb') {
      stopMongoRetry();
      return;
    }
    try {
      const { connectedClient, db } = await tryConnectMongo(uri, dbName, 1);
      client = connectedClient;
      mongoDb = db;
      storageMode = 'mongodb';
      storageError = '';
      stopMongoRetry();
      console.log(`✅ MongoDB Reconnected & Indexed (${dbName}) via ${mongoEnvVarUsed}`);
      for (const listener of mongoConnectListeners) {
        try {
          listener();
        } catch {
          // Ignore listener error
        }
      }
    } catch (err) {
      storageError = redactMongoError(err);
    }
  }, 30000);
  if (typeof mongoRetryTimer.unref === 'function') mongoRetryTimer.unref();
}

async function connectStorage() {
  if (storageMode !== 'uninitialized') return storageMode;
  if (connectingPromise) return connectingPromise;

  connectingPromise = (async () => {
    const { uri, envName } = resolveMongoUri();
    mongoEnvVarUsed = envName;
    const dbName = resolveDbNameFromUri(uri);

    if (!uri) {
      loadLocalStore();
      storageMode = 'local';
      storageError = 'No MongoDB URL configured (set MONGODB_URI or MONGO_URL)';
      console.log('ℹ️ MongoDB URL not set — using local preview store (/tmp/queen-lasii-mini-store)');
      return storageMode;
    }

    try {
      const { connectedClient, db } = await tryConnectMongo(uri, dbName, 3);
      client = connectedClient;
      mongoDb = db;
      storageMode = 'mongodb';
      storageError = '';
      stopMongoRetry();
      console.log(`✅ MongoDB Connected & Indexed (${dbName}) via ${envName}`);
      return storageMode;
    } catch (err) {
      storageError = redactMongoError(err);
      console.error(`⚠️ MongoDB connection failed (${envName}), retrying in background:`, storageError);
      if (client) {
        await client.close().catch(() => {});
        client = null;
        mongoDb = null;
      }
      loadLocalStore();
      storageMode = 'local';
      startMongoRetry(uri, dbName);
      return storageMode;
    }
  })();

  try {
    return await connectingPromise;
  } finally {
    connectingPromise = null;
  }
}

function onMongoConnected(listener) {
  if (typeof listener === 'function') mongoConnectListeners.add(listener);
  return () => mongoConnectListeners.delete(listener);
}

function getCollection(name) {
  if (storageMode === 'mongodb' && mongoDb) {
    return mongoDb.collection(name);
  }
  return createLocalCollection(name);
}

function getStorageMode() {
  return storageMode;
}

function getStorageError() {
  return storageError;
}

function getMongoEnvVarUsed() {
  return mongoEnvVarUsed;
}

async function closeStorage() {
  stopMongoRetry();
  if (localFlushTimer) {
    clearTimeout(localFlushTimer);
    localFlushTimer = null;
  }
  if (storageMode === 'local') {
    try {
      fs.mkdirSync(LOCAL_STORE_DIR, { recursive: true });
      fs.writeFileSync(LOCAL_STORE_FILE, serializeLocalStore(), 'utf8');
    } catch {
      // Ignore
    }
  }
  if (client) {
    await client.close().catch(() => {});
    client = null;
    mongoDb = null;
  }
  storageMode = 'uninitialized';
}

module.exports = {
  sanitizeMongoUri,
  connectStorage,
  onMongoConnected,
  getCollection,
  getStorageMode,
  getStorageError,
  getMongoEnvVarUsed,
  closeStorage
};
