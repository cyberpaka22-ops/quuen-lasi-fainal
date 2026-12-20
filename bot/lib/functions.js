'use strict';
require('./licenseGuard').guardFile('bot/lib/functions.js');

const axios = require('axios');
const mimes = require('mime-types');
const { fileTypeFromBuffer } = require('file-type');

const getBuffer = async (url, options = {}) => {
  try {
    const res = await axios({
      method: 'get',
      url,
      headers: {
        DNT: 1,
        'Upgrade-Insecure-Request': 1
      },
      timeout: 20000,
      ...options,
      responseType: 'arraybuffer'
    });
    return res.data;
  } catch (e) {
    console.error('[getBuffer]', e.message);
    return null;
  }
};

const getGroupAdmins = (participants = []) => {
  const admins = new Set();
  for (const p of participants) {
    if (p.admin === 'admin' || p.admin === 'superadmin') {
      if (p.id) admins.add(p.id);
      if (p.jid) admins.add(p.jid);
    }
  }
  return Array.from(admins);
};

const getRandom = (ext = '') => `${Math.floor(Math.random() * 100000)}${ext}`;

const h2k = (eco) => {
  const units = ['', 'K', 'M', 'B', 'T', 'P', 'E'];
  const tier = (Math.log10(Math.abs(eco)) / 3) | 0;
  if (tier === 0) return String(eco);
  const suffix = units[tier];
  const scale = Math.pow(10, tier * 3);
  const formatted = (eco / scale).toFixed(1).replace(/\.0$/, '');
  return formatted + suffix;
};

const isUrl = (url = '') => {
  return String(url).match(
    /https?:\/\/(www\.)?[-a-zA-Z0-9@:%.+~#=]{1,256}\.[a-zA-Z0-9()]{1,6}\b([-a-zA-Z0-9()@:%+.~#?&/=]*)/gi
  );
};

const Json = (obj) => JSON.stringify(obj, null, 2);

const runtime = (seconds) => {
  seconds = Number(seconds) || 0;
  const d = Math.floor(seconds / (3600 * 24));
  const h = Math.floor((seconds % (3600 * 24)) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const parts = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(' ');
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const fetchJson = async (url, options = {}) => {
  const res = await axios({
    method: 'GET',
    url,
    timeout: 15000,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
    },
    ...options
  });
  return res.data;
};

function formatSize(bytes, si = true, dp = 2) {
  const thresh = si ? 1000 : 1024;
  if (Math.abs(bytes) < thresh) return `${bytes} B`;
  const units = si
    ? ['kB', 'MB', 'GB', 'TB', 'PB']
    : ['KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let u = -1;
  const r = 10 ** dp;
  do {
    bytes /= thresh;
    ++u;
  } while (Math.round(Math.abs(bytes) * r) / r >= thresh && u < units.length - 1);
  return `${bytes.toFixed(dp)} ${units[u]}`;
}

async function fetchBuffer(urlOrData, options = {}) {
  if (/^https?:\/\//i.test(urlOrData)) {
    const res = await axios.get(urlOrData, {
      headers: options.headers || {},
      responseType: 'arraybuffer',
      timeout: 20000,
      ...options
    });
    const buffer = Buffer.from(res.data);
    const mime = res.headers['content-type'] || (await fileTypeFromBuffer(buffer))?.mime || 'application/octet-stream';
    return {
      data: buffer,
      size: buffer.length,
      sizeH: formatSize(buffer.length),
      mime,
      ext: mimes.extension(mime) || 'bin'
    };
  }
  if (Buffer.isBuffer(urlOrData)) {
    const info = (await fileTypeFromBuffer(urlOrData)) || { mime: 'application/octet-stream', ext: 'bin' };
    return { data: urlOrData, size: urlOrData.length, sizeH: formatSize(urlOrData.length), ...info };
  }
  throw new Error('Unsupported buffer source');
}

module.exports = {
  getBuffer,
  getGroupAdmins,
  getRandom,
  h2k,
  isUrl,
  Json,
  runtime,
  sleep,
  fetchJson,
  formatSize,
  fetchBuffer
};
