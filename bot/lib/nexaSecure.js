'use strict';

const crypto = require('crypto');

const FORMAT_NAME = 'NEXA-SECURE';
const FORMAT_VERSION = 1;
const ALGORITHM = 'aes-256-gcm';
const SALT_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const SCRYPT_OPTIONS = Object.freeze({ N: 16384, r: 8, p: 1 });
const AAD = Buffer.from(`${FORMAT_NAME}:${FORMAT_VERSION}:${ALGORITHM}`, 'utf8');
const REQUIRED_KEYS = Object.freeze(['format', 'version', 'algorithm', 'salt', 'iv', 'tag', 'data']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCanonicalBase64(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false;
  if (value.length % 4 !== 0) return false;
  try {
    const decoded = Buffer.from(value, 'base64');
    return decoded.length > 0 && decoded.toString('base64') === value;
  } catch {
    return false;
  }
}

function resolveSecret(password) {
  const candidate =
    typeof password === 'string'
      ? password
      : typeof process.env.NEXA_SECURE_KEY === 'string'
        ? process.env.NEXA_SECURE_KEY
        : '';

  if (!candidate.length) {
    const err = new Error(
      'NEXA-SECURE secret key is required. Pass a password or set NEXA_SECURE_KEY in environment variables.'
    );
    err.code = 'NEXA_SECURE_MISSING_KEY';
    throw err;
  }
  return Buffer.from(candidate, 'utf8');
}

function deriveKey(passwordBuffer, saltBuffer) {
  return crypto.scryptSync(passwordBuffer, saltBuffer, KEY_BYTES, SCRYPT_OPTIONS);
}

/**
 * Checks whether an object matches the NEXA-SECURE v1 envelope shape.
 * Never throws.
 */
function isEncryptedJSON(data) {
  let candidate = data;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return false;
    }
  }
  if (!isPlainObject(candidate)) return false;
  if (candidate.format !== FORMAT_NAME) return false;
  if (candidate.version !== FORMAT_VERSION) return false;
  if (candidate.algorithm !== ALGORITHM) return false;
  return (
    typeof candidate.salt === 'string' &&
    typeof candidate.iv === 'string' &&
    typeof candidate.tag === 'string' &&
    typeof candidate.data === 'string'
  );
}

/**
 * Validates structure, Base64 encoding, and byte lengths of a NEXA-SECURE payload.
 * Returns { valid: boolean, errors: string[] }.
 */
function validateEncryptedJSON(data) {
  const errors = [];
  let envelope = data;

  if (typeof envelope === 'string') {
    try {
      envelope = JSON.parse(envelope);
    } catch {
      return { valid: false, errors: ['Input is not valid JSON'] };
    }
  }

  if (!isPlainObject(envelope)) {
    return { valid: false, errors: ['Encrypted payload must be a JSON object'] };
  }

  for (const key of REQUIRED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(envelope, key)) {
      errors.push(`Missing required field: ${key}`);
    }
  }

  if (envelope.format !== FORMAT_NAME) {
    errors.push(`Invalid format (expected "${FORMAT_NAME}")`);
  }
  if (envelope.version !== FORMAT_VERSION) {
    errors.push(`Unsupported version (expected ${FORMAT_VERSION})`);
  }
  if (envelope.algorithm !== ALGORITHM) {
    errors.push(`Unsupported algorithm (expected "${ALGORITHM}")`);
  }

  if (typeof envelope.salt !== 'string' || !isCanonicalBase64(envelope.salt)) {
    errors.push('Field "salt" must be valid Base64');
  } else {
    const saltBuf = Buffer.from(envelope.salt, 'base64');
    if (saltBuf.length < 16 || saltBuf.length > 128) {
      errors.push('Field "salt" byte length is out of allowed range (16–128 bytes)');
    }
  }

  if (typeof envelope.iv !== 'string' || !isCanonicalBase64(envelope.iv)) {
    errors.push('Field "iv" must be valid Base64');
  } else if (Buffer.from(envelope.iv, 'base64').length !== IV_BYTES) {
    errors.push(`Field "iv" must be exactly ${IV_BYTES} bytes`);
  }

  if (typeof envelope.tag !== 'string' || !isCanonicalBase64(envelope.tag)) {
    errors.push('Field "tag" must be valid Base64');
  } else if (Buffer.from(envelope.tag, 'base64').length !== TAG_BYTES) {
    errors.push(`Field "tag" must be exactly ${TAG_BYTES} bytes`);
  }

  if (typeof envelope.data !== 'string' || !isCanonicalBase64(envelope.data)) {
    errors.push('Field "data" must be valid Base64');
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Encrypts any JSON-serializable value (UTF-8 / Sinhala / Unicode safe)
 * using AES-256-GCM with a random salt, random 12-byte IV, scrypt key derivation,
 * and header-bound Additional Authenticated Data (AAD).
 */
function encryptJSON(data, password) {
  if (data === undefined) {
    const err = new Error('Cannot encrypt undefined value');
    err.code = 'NEXA_SECURE_INVALID_INPUT';
    throw err;
  }

  let serialized;
  try {
    serialized = JSON.stringify(data);
  } catch {
    const err = new Error('Data could not be serialized to JSON');
    err.code = 'NEXA_SECURE_INVALID_INPUT';
    throw err;
  }
  if (typeof serialized !== 'string') {
    const err = new Error('Data must be JSON-serializable');
    err.code = 'NEXA_SECURE_INVALID_INPUT';
    throw err;
  }

  const passwordBuf = resolveSecret(password);
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const key = deriveKey(passwordBuf, salt);

  try {
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(AAD);
    const plaintextBuf = Buffer.from(serialized, 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
      format: FORMAT_NAME,
      version: FORMAT_VERSION,
      algorithm: ALGORITHM,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: ciphertext.toString('base64')
    };
  } finally {
    key.fill(0);
    passwordBuf.fill(0);
  }
}

/**
 * Validates and decrypts a NEXA-SECURE v1 JSON envelope (object or JSON string).
 * Fails cleanly if the password is wrong, headers are altered, or data is tampered with.
 */
function decryptJSON(encryptedData, password) {
  const envelope =
    typeof encryptedData === 'string'
      ? (() => {
          try {
            return JSON.parse(encryptedData);
          } catch {
            const err = new Error('Invalid NEXA-SECURE JSON input');
            err.code = 'NEXA_SECURE_INVALID_FORMAT';
            throw err;
          }
        })()
      : encryptedData;

  const check = validateEncryptedJSON(envelope);
  if (!check.valid) {
    const err = new Error(`Invalid NEXA-SECURE format: ${check.errors.join('; ')}`);
    err.code = 'NEXA_SECURE_INVALID_FORMAT';
    throw err;
  }

  const passwordBuf = resolveSecret(password);
  const salt = Buffer.from(envelope.salt, 'base64');
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.data, 'base64');
  const key = deriveKey(passwordBuf, salt);

  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    const decryptedBuf = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const plaintext = decryptedBuf.toString('utf8');
    return JSON.parse(plaintext);
  } catch {
    const err = new Error('Decryption failed: wrong password or tampered data');
    err.code = 'NEXA_SECURE_DECRYPT_FAILED';
    throw err;
  } finally {
    key.fill(0);
    passwordBuf.fill(0);
  }
}

module.exports = Object.freeze({
  FORMAT_NAME,
  FORMAT_VERSION,
  ALGORITHM,
  encryptJSON,
  decryptJSON,
  isEncryptedJSON,
  validateEncryptedJSON
});
