'use strict';
require('./licenseGuard').guardFile('bot/lib/cloudStorage.js');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const axios = require('axios');
const {
  DEFAULT_UA,
  httpAgent,
  httpsAgent,
  sanitizeFileName
} = require('./mediaDelivery');

let cachedGoFileToken = '';
let cachedGoFileTokenAt = 0;
let cachedWtScript = '';
let cachedWtScriptAt = 0;

const TOKEN_TTL_MS = 2 * 60 * 60 * 1000;
const WT_SCRIPT_TTL_MS = 30 * 60 * 1000;

function detectCloudProvider(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const host = new URL(s).hostname.toLowerCase();
    if (host === 'pomf2.lain.la' || host.endsWith('.pomf2.lain.la')) return 'pomf2';
    if (host === 'qu.ax' || host.endsWith('.qu.ax')) return 'quax';
    if (host === 'tmpfiles.org' || host.endsWith('.tmpfiles.org')) return 'tmpfiles';
    if (host === 'gofile.io' || host.endsWith('.gofile.io')) return 'gofile';
    return null;
  } catch {
    return null;
  }
}

async function openFileBlob(filePath, mimeType = 'application/octet-stream') {
  if (typeof fs.openAsBlob === 'function') {
    return fs.openAsBlob(filePath, { type: mimeType || 'application/octet-stream' });
  }
  const buf = await fs.promises.readFile(filePath);
  return new Blob([buf], { type: mimeType || 'application/octet-stream' });
}

// ==================== UPLOADS (ZERO API KEY) ====================

async function uploadToPomf2(filePath, fileName = 'file.bin', mimeType = 'application/octet-stream') {
  const blob = await openFileBlob(filePath, mimeType);
  const fd = new FormData();
  fd.append('files[]', blob, fileName);

  const res = await fetch('https://pomf2.lain.la/upload.php', {
    method: 'POST',
    body: fd,
    headers: { 'User-Agent': DEFAULT_UA },
    signal: AbortSignal.timeout(120000)
  });

  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.success || !data?.files?.[0]?.url) {
    throw new Error(data?.description || `Pomf2 upload failed (HTTP ${res.status})`);
  }

  const f = data.files[0];
  return {
    provider: 'Pomf2',
    url: String(f.url).replace(/\\\//g, '/'),
    fileName: f.name || fileName,
    size: Number(f.size || 0)
  };
}

async function uploadToQuax(filePath, fileName = 'file.bin', mimeType = 'application/octet-stream') {
  const blob = await openFileBlob(filePath, mimeType);
  const fd = new FormData();
  fd.append('files[]', blob, fileName);

  const res = await fetch('https://qu.ax/upload.php', {
    method: 'POST',
    body: fd,
    headers: { 'User-Agent': DEFAULT_UA },
    signal: AbortSignal.timeout(120000)
  });

  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.success || !data?.files?.[0]?.url) {
    throw new Error(data?.description || `Qu.ax upload failed (HTTP ${res.status})`);
  }

  const f = data.files[0];
  return {
    provider: 'Qu.ax',
    url: String(f.url).replace(/\\\//g, '/'),
    fileName: f.file_name || f.name || fileName,
    size: Number(f.size || 0)
  };
}

async function uploadToTmpFiles(filePath, fileName = 'file.bin', mimeType = 'application/octet-stream') {
  const blob = await openFileBlob(filePath, mimeType);
  const fd = new FormData();
  fd.append('file', blob, fileName);

  const res = await fetch('https://tmpfiles.org/api/v1/upload', {
    method: 'POST',
    body: fd,
    headers: { 'User-Agent': DEFAULT_UA },
    signal: AbortSignal.timeout(120000)
  });

  const data = await res.json().catch(() => null);
  const pageUrl = data?.data?.url;
  if (!res.ok || data?.status !== 'success' || !pageUrl) {
    throw new Error(data?.message || `TmpFiles upload failed (HTTP ${res.status})`);
  }

  const directUrl = pageUrl.replace(/^https?:\/\/tmpfiles\.org\/(?!dl\/)/i, 'https://tmpfiles.org/dl/');
  return {
    provider: 'TmpFiles',
    url: directUrl,
    pageUrl,
    fileName,
    size: (await fs.promises.stat(filePath).catch(() => ({ size: 0 }))).size
  };
}

async function uploadToGoFile(filePath, fileName = 'file.bin', mimeType = 'application/octet-stream') {
  const blob = await openFileBlob(filePath, mimeType);
  const fd = new FormData();
  fd.append('file', blob, fileName);

  const res = await fetch('https://upload.gofile.io/uploadfile', {
    method: 'POST',
    body: fd,
    headers: { 'User-Agent': DEFAULT_UA },
    signal: AbortSignal.timeout(180000)
  });

  const json = await res.json().catch(() => null);
  const d = json?.data;
  if (!res.ok || json?.status !== 'ok' || !d?.downloadPage) {
    throw new Error(json?.status || `GoFile upload failed (HTTP ${res.status})`);
  }

  if (d.guestToken) {
    cachedGoFileToken = d.guestToken;
    cachedGoFileTokenAt = Date.now();
  }

  return {
    provider: 'GoFile Cloud',
    url: d.downloadPage,
    code: d.parentFolderCode || d.code,
    fileCode: d.code,
    fileName: d.name || fileName,
    size: Number(d.size || 0),
    server: Array.isArray(d.servers) ? d.servers[0] : ''
  };
}

async function uploadToProvider(provider, filePath, fileName, mimeType) {
  switch (provider) {
    case 'pomf2':
      return uploadToPomf2(filePath, fileName, mimeType);
    case 'quax':
      return uploadToQuax(filePath, fileName, mimeType);
    case 'tmpfiles':
      return uploadToTmpFiles(filePath, fileName, mimeType);
    case 'gofile':
      return uploadToGoFile(filePath, fileName, mimeType);
    default:
      throw new Error(`Unsupported cloud provider: ${provider}`);
  }
}

// ==================== DOWNLOAD RESOLVERS (ZERO API KEY) ====================

function filenameFromUrl(rawUrl, fallback = 'cloud_file') {
  try {
    const u = new URL(rawUrl);
    const base = decodeURIComponent(path.posix.basename(u.pathname) || '').trim();
    return sanitizeFileName(base || fallback);
  } catch {
    return sanitizeFileName(fallback);
  }
}

async function resolvePomf2Download(rawUrl) {
  const url = String(rawUrl || '').trim();
  const u = new URL(url);
  let directUrl = url;

  if (!u.pathname.startsWith('/f/')) {
    const res = await axios.get(url, {
      headers: { 'User-Agent': DEFAULT_UA },
      httpAgent,
      httpsAgent,
      timeout: 12000
    });
    const m = String(res.data).match(/https:\/\/pomf2\.lain\.la\/f\/[^"'\s<>]+/i);
    if (m?.[0]) directUrl = m[0];
  }

  return {
    provider: 'Pomf2',
    folderName: 'Pomf2 File',
    files: [
      {
        name: filenameFromUrl(directUrl, 'pomf2_file'),
        url: directUrl,
        size: 0,
        mimetype: '',
        headers: { Referer: 'https://pomf2.lain.la/' }
      }
    ]
  };
}

async function resolveQuaxDownload(rawUrl) {
  const url = String(rawUrl || '').trim();
  return {
    provider: 'Qu.ax',
    folderName: 'Qu.ax File',
    files: [
      {
        name: filenameFromUrl(url, 'quax_file'),
        url,
        size: 0,
        mimetype: '',
        headers: { Referer: 'https://qu.ax/' }
      }
    ]
  };
}

async function resolveTmpFilesDownload(rawUrl) {
  const url = String(rawUrl || '').trim();
  const u = new URL(url);
  let directUrl = url;

  if (!u.pathname.startsWith('/dl/')) {
    directUrl = `https://tmpfiles.org/dl${u.pathname}`;
  }

  // Verify direct link or fallback to scraping the wrapper page
  try {
    const head = await axios.head(directUrl, {
      headers: { 'User-Agent': DEFAULT_UA },
      httpAgent,
      httpsAgent,
      timeout: 10000,
      maxRedirects: 5
    });
    if (String(head.headers['content-type'] || '').includes('text/html')) {
      throw new Error('Returned HTML wrapper');
    }
  } catch {
    const page = await axios.get(url, {
      headers: { 'User-Agent': DEFAULT_UA },
      httpAgent,
      httpsAgent,
      timeout: 12000
    });
    const m = String(page.data).match(/https?:\/\/tmpfiles\.org\/dl\/[^"'\s<>]+/i);
    if (m?.[0]) directUrl = m[0];
  }

  return {
    provider: 'TmpFiles',
    folderName: 'TmpFiles',
    files: [
      {
        name: filenameFromUrl(directUrl, 'tmpfile'),
        url: directUrl,
        size: 0,
        mimetype: '',
        headers: { Referer: 'https://tmpfiles.org/' }
      }
    ]
  };
}

async function getGoFileGuestToken(forceRefresh = false) {
  if (!forceRefresh && cachedGoFileToken && Date.now() - cachedGoFileTokenAt < TOKEN_TTL_MS) {
    return cachedGoFileToken;
  }

  const res = await axios.post('https://api.gofile.io/accounts', undefined, {
    headers: { 'User-Agent': DEFAULT_UA },
    httpAgent,
    httpsAgent,
    timeout: 12000
  });

  const token = res.data?.data?.token;
  if (!token) throw new Error('Could not obtain GoFile guest token');
  cachedGoFileToken = token;
  cachedGoFileTokenAt = Date.now();
  return token;
}

async function getGoFileWtScript(forceRefresh = false) {
  if (!forceRefresh && cachedWtScript && Date.now() - cachedWtScriptAt < WT_SCRIPT_TTL_MS) {
    return cachedWtScript;
  }

  const res = await axios.get('https://gofile.io/js/wt.obf.js', {
    headers: { 'User-Agent': DEFAULT_UA },
    httpAgent,
    httpsAgent,
    timeout: 12000
  });
  if (!res.data || typeof res.data !== 'string') {
    throw new Error('Failed to load GoFile website token script');
  }
  cachedWtScript = res.data;
  cachedWtScriptAt = Date.now();
  return cachedWtScript;
}

async function computeGoFileWt(token, forceRefresh = false) {
  const script = await getGoFileWtScript(forceRefresh);
  const ctx = {
    navigator: { userAgent: DEFAULT_UA, language: 'en-US' },
    window: {},
    Math,
    Date,
    String,
    Array,
    Number,
    Object,
    JSON,
    parseInt,
    decodeURIComponent,
    encodeURIComponent,
    escape,
    unescape
  };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.runInNewContext(script, ctx, { timeout: 2000 });
  if (typeof ctx.generateWT !== 'function') {
    throw new Error('GoFile token generator unavailable');
  }
  return ctx.generateWT(token);
}

async function fetchGoFileContent(contentId, password = '', attempt = 0) {
  const forceRefresh = attempt > 0;
  const token = await getGoFileGuestToken(forceRefresh);
  const wt = await computeGoFileWt(token, forceRefresh);

  const query = new URLSearchParams({
    page: '1',
    pageSize: '100',
    sortField: 'name',
    sortDirection: '1'
  });
  if (password) {
    query.set('password', crypto.createHash('sha256').update(password).digest('hex'));
  }

  try {
    const res = await axios.get(`https://api.gofile.io/contents/${encodeURIComponent(contentId)}?${query}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Website-Token': wt,
        'X-BL': 'en-US',
        'User-Agent': DEFAULT_UA
      },
      httpAgent,
      httpsAgent,
      timeout: 15000
    });

    if (res.data?.status !== 'ok' || !res.data?.data) {
      throw new Error(res.data?.status || 'GoFile returned invalid response');
    }
    return { data: res.data.data, token };
  } catch (err) {
    const status = err?.response?.status;
    const apiStatus = err?.response?.data?.status;
    if (attempt === 0 && (status === 401 || apiStatus === 'error-notPremium' || apiStatus === 'error-token')) {
      return fetchGoFileContent(contentId, password, 1);
    }
    if (status === 429 || apiStatus === 'error-rateLimit') {
      throw new Error('GoFile API is temporarily rate-limiting requests. Try again in a minute.');
    }
    throw err;
  }
}

async function resolveGoFileDownload(rawUrl, { password = '' } = {}) {
  const m = String(rawUrl || '').match(/gofile\.io\/(?:d|contents)\/([A-Za-z0-9_-]+)/i);
  if (!m?.[1]) {
    throw new Error('Invalid GoFile URL. Expected format: https://gofile.io/d/<code>');
  }
  const contentId = m[1];
  const { data, token } = await fetchGoFileContent(contentId, password);

  if (data.canAccess === false) {
    if (data.password) {
      throw new Error('GoFile folder is password protected. Pass --pass=<password>.');
    }
    throw new Error('GoFile link cannot be accessed (expired or private).');
  }

  const headers = {
    Cookie: `accountToken=${token}`,
    Authorization: `Bearer ${token}`,
    Referer: `https://gofile.io/d/${contentId}`
  };

  const files = [];
  if (data.type === 'file' && data.link) {
    files.push({
      name: data.name || 'gofile_file',
      url: data.link,
      size: Number(data.size || 0),
      mimetype: data.mimetype || '',
      md5: data.md5 || '',
      headers
    });
  } else if (data.children && typeof data.children === 'object') {
    for (const child of Object.values(data.children)) {
      if (child?.type === 'file' && child.link) {
        files.push({
          name: child.name || 'gofile_file',
          url: child.link,
          size: Number(child.size || 0),
          mimetype: child.mimetype || '',
          md5: child.md5 || '',
          headers
        });
      }
    }
  }

  if (!files.length) {
    throw new Error('No downloadable files found in this GoFile link.');
  }

  return {
    provider: 'GoFile Cloud',
    folderName: data.name || contentId,
    contentId,
    files
  };
}

async function resolveCloudDownload(rawUrl, opts = {}) {
  const provider = detectCloudProvider(rawUrl);
  switch (provider) {
    case 'pomf2':
      return resolvePomf2Download(rawUrl);
    case 'quax':
      return resolveQuaxDownload(rawUrl);
    case 'tmpfiles':
      return resolveTmpFilesDownload(rawUrl);
    case 'gofile':
      return resolveGoFileDownload(rawUrl, opts);
    default:
      throw new Error('URL is not from Pomf2, Qu.ax, TmpFiles, or GoFile Cloud');
  }
}

module.exports = {
  detectCloudProvider,
  uploadToPomf2,
  uploadToQuax,
  uploadToTmpFiles,
  uploadToGoFile,
  uploadToProvider,
  resolvePomf2Download,
  resolveQuaxDownload,
  resolveTmpFilesDownload,
  resolveGoFileDownload,
  resolveCloudDownload
};
