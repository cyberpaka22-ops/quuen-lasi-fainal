import crypto from 'node:crypto';

const secret = (process.argv[2] || '').trim();
if (secret.length < 8) {
  console.error('Usage: node scripts/gen-license-hash.mjs "<SECRET_CODE_MIN_8_CHARS>"');
  process.exit(1);
}

const salt = crypto.randomBytes(16).toString('hex');
const derived = crypto.scryptSync(secret, salt, 64).toString('hex');
console.log(`${salt}:${derived}`);
