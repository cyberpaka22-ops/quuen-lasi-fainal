import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const licenseGuard = require('./bot/lib/licenseGuard.js');
licenseGuard.guardFile('server.mjs');
const botEngine = require('./bot/engine.js');

const hostname = '0.0.0.0';
const port = Number(process.env.PORT || 3000);
const rootDir = process.cwd();
const publicDir = path.join(rootDir, 'public');
const threeDir = path.join(rootDir, 'node_modules', 'three');

let botReady = false;
let bootstrapError = null;

const bootstrapPromise = botEngine
  .bootstrapBot()
  .then(() => {
    botReady = true;
  })
  .catch((err) => {
    bootstrapError = err?.message || String(err);
    console.error('Bot bootstrap error:', err);
  });

async function ensureBootstrapped() {
  await bootstrapPromise;
}

const server = express();
server.disable('x-powered-by');

server.get('/health', (_req, res) => {
  const lic = licenseGuard.getLicenseState();
  res.json({
    ok: true,
    ready: botReady,
    licensed: lic.ok,
    licenseReason: lic.reason,
    ...(bootstrapError ? { bootstrapError } : {}),
    uptime: Math.round(process.uptime()),
    memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024)
  });
});

server.get('/api/status', licenseGuard.requireLicenseMiddleware, async (_req, res) => {
  try {
    await ensureBootstrapped();
    const status = await botEngine.getPublicStatus();
    res.json({ licensed: true, ...status });
  } catch (err) {
    res.status(500).json({ error: err?.message || 'Status error' });
  }
});

const { getCollection } = require('./bot/lib/db');

const handlePair = async (req, res) => {
  try {
    await ensureBootstrapped();
    const number = String(req.query.number || '').replace(/[^0-9]/g, '');
    if (number.length < 7 || number.length > 16) {
      res.status(400).json({ error: 'Enter a valid WhatsApp number with country code (e.g. 94771234567).' });
      return;
    }

    const sessionId = await botEngine.resolveSessionIdForNumber(number);
    const existing = await getCollection('bot_sessions').findOne(
      { session_id: sessionId },
      { projection: { session_id: 1, owner_pin_hash: 1 } }
    );
    if (existing?.owner_pin_hash) {
      res.status(401).json({
        error: 'This number is protected with a personal PIN. Sign in under My Bot or pair via the portal form.'
      });
      return;
    }
    if (!existing) {
      const total = await botEngine.countTotalSessions();
      if (total >= botEngine.MAX_SESSIONS) {
        res.status(429).json({
          error: `Maximum capacity of ${botEngine.MAX_SESSIONS} user bots reached.`
        });
        return;
      }
    }

    res.setTimeout(30000, () => {
      if (!res.headersSent) {
        res.status(504).json({ error: 'Pairing request timed out. Try again.' });
      }
    });
    await botEngine.startSession(number, res, sessionId);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: err?.message || 'Pairing failed.' });
    }
  }
};

server.get('/pair', licenseGuard.requireLicenseMiddleware, handlePair);
server.get('/api/pair', licenseGuard.requireLicenseMiddleware, handlePair);
server.use(
  '/api/user',
  licenseGuard.requireLicenseMiddleware,
  async (_req, _res, next) => {
    await ensureBootstrapped();
    next();
  },
  botEngine.getUserRouter()
);
server.use(
  '/api/admin',
  licenseGuard.requireLicenseMiddleware,
  async (_req, _res, next) => {
    await ensureBootstrapped();
    next();
  },
  botEngine.getAdminRouter()
);

// Local Three.js vendor files (zero CDN latency, offline-ready)
server.use('/vendor/three', express.static(threeDir, { maxAge: '7d' }));
server.use('/css', express.static(path.join(publicDir, 'css'), { maxAge: '1h' }));
server.use('/js', express.static(path.join(publicDir, 'js'), { maxAge: '1h' }));
server.use('/assets', express.static(path.join(publicDir, 'assets'), { maxAge: '1d' }));

function resolveSecretAdminPath() {
  const raw = String(process.env.ADMIN_PATH || '').trim();
  const normalized = raw.startsWith('/') ? raw : `/${raw}`;
  const blocked = new Set(['/', '/admin', '/admin.html', '/api', '/health', '/pair', '/my-bot', '/bot', '/dashboard']);
  if (
    raw &&
    /^\/[A-Za-z0-9_-]{6,64}$/.test(normalized) &&
    !blocked.has(normalized.toLowerCase())
  ) {
    return normalized;
  }
  return '/qlm-vault-8k4m2p';
}

const SECRET_ADMIN_PATH = resolveSecretAdminPath();

server.get(['/', '/my-bot', '/bot', '/dashboard'], (_req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

server.get(SECRET_ADMIN_PATH, (_req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'admin.html'));
});

server.get(['/admin', '/admin.html'], (_req, res) => {
  res.status(404).sendFile(path.join(publicDir, 'index.html'));
});

server.all(/.*/, (_req, res) => {
  res.status(404).sendFile(path.join(publicDir, 'index.html'));
});

const httpServer = server.listen(port, hostname, () => {
  console.log(`Queen Lasii Mini Server ready on http://${hostname}:${port}`);
});

async function shutdown(signal) {
  console.log(`Received ${signal}, flushing bot sessions...`);
  const forceExit = setTimeout(() => process.exit(0), 5000);
  forceExit.unref();
  try {
    await botEngine.shutdownBot();
  } finally {
    httpServer.close(() => process.exit(0));
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

function isIgnorableSocketError(err) {
  const msg = String(err?.message || err || '');
  return (
    msg.includes('Socket connection timeout') ||
    msg.includes('rate-overlimit') ||
    msg.includes('Connection Closed') ||
    msg.includes('Value not found') ||
    msg.includes('Timed Out')
  );
}

process.on('uncaughtException', (err) => {
  if (isIgnorableSocketError(err)) return;
  console.error('[UNCAUGHT]', err);
});

process.on('unhandledRejection', (reason) => {
  if (isIgnorableSocketError(reason)) return;
  console.error('[UNHANDLED REJECTION]', reason);
});
