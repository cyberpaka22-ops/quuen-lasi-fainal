'use strict';
require('./licenseGuard').guardFile('bot/lib/adultScraper.js');

const crypto = require('crypto');
const axios = require('axios');
const NodeCache = require('node-cache');
const { DEFAULT_UA, httpAgent, httpsAgent, sanitizeFileName } = require('./mediaDelivery');

// Bounded RAM cache for Railway 512MB Free Plan
const searchCache = new NodeCache({ stdTTL: 180, maxKeys: 150, useClones: false });
const detailCache = new NodeCache({ stdTTL: 240, maxKeys: 150, useClones: false });
const tokenCache = new NodeCache({ stdTTL: 900, maxKeys: 800, useClones: false });

const JILHUB_COOKIES = 'age_verified=1; over18=1; enter=1; kt_tcookie=1';

function formatCompactCount(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return String(val || 'N/A');
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

const PROVIDERS = [
  {
    id: 'eporner',
    name: 'Eporner',
    aliases: ['eporn', 'ep', 'eps', 'epornsearch'],
    dlAliases: ['eporndl', 'epdl', 'dleporner', 'eporndownload'],
    supportsTag: false,
    supportsPage: true,
    hosts: ['eporner.com']
  },
  {
    id: 'xnxx',
    name: 'XNXX',
    aliases: ['xns', 'xnxxsearch'],
    dlAliases: ['xndl', 'dlxnxx', 'xnxxdownload'],
    supportsTag: false,
    supportsPage: true,
    hosts: ['xnxx.com', 'xnxx.tv']
  },
  {
    id: 'jilhub',
    name: 'JilHub',
    aliases: ['jh', 'jhs', 'jilhubsearch'],
    dlAliases: ['jhdl', 'dljilhub'],
    supportsTag: true,
    supportsPage: true,
    hosts: ['jilhub.org']
  }
];

const PROVIDER_MAP = new Map(PROVIDERS.map((p) => [p.id, p]));

function makeToken(payload) {
  const id = crypto.randomBytes(4).toString('hex');
  tokenCache.set(id, payload);
  return id;
}

function getToken(id) {
  return tokenCache.get(String(id || '').trim()) || null;
}

function isHttpUrl(str = '') {
  return /^https?:\/\/\S+/i.test(String(str || '').trim());
}

function decodeHtmlEntities(str = '') {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

function formatDurationSeconds(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return 'N/A';
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = Math.floor(n % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function parseSearchInput(raw = '') {
  let text = String(raw || '').trim();
  let page = 1;
  let tag = '';
  let fresh = false;

  const freshRe = /(?:^|\s)(?:--fresh|-f)(?=\s|$)/gi;
  if (freshRe.test(text)) {
    fresh = true;
    text = text.replace(freshRe, ' ').trim();
  }

  const pageMatch = text.match(/(?:--page=|-p=|\|\s*page\s*|\|\s*)(\d+)\s*$/i);
  if (pageMatch) {
    page = Math.max(1, Number(pageMatch[1]) || 1);
    text = text.slice(0, pageMatch.index).trim();
  } else {
    const inlinePage = text.match(/(?:^|\s)--page=(\d+)(?=\s|$)/i);
    if (inlinePage) {
      page = Math.max(1, Number(inlinePage[1]) || 1);
      text = text.replace(inlinePage[0], ' ').trim();
    }
  }

  const tagMatch = text.match(/(?:^|\s)(?:--tag=|tag:)([^\s]+)(?=\s|$)/i);
  if (tagMatch) {
    tag = tagMatch[1].trim();
    text = text.replace(tagMatch[0], ' ').trim();
  }

  return { q: text, page, tag, fresh };
}

function parseDownloadInput(raw = '') {
  let text = String(raw || '').trim();
  let quality = '';
  let fresh = false;
  let infoOnly = false;

  const freshRe = /(?:^|\s)(?:--fresh|-f)(?=\s|$)/gi;
  if (freshRe.test(text)) {
    fresh = true;
    text = text.replace(freshRe, ' ').trim();
  }

  const infoRe = /(?:^|\s)(?:--info|-i)(?=\s|$)/gi;
  if (infoRe.test(text)) {
    infoOnly = true;
    text = text.replace(infoRe, ' ').trim();
  }

  const qualMatch = text.match(/(?:^|\s)(?:--quality=|--q=|quality:)([a-z0-9]+)(?=\s|$)/i);
  if (qualMatch) {
    quality = qualMatch[1].trim();
    text = text.replace(qualMatch[0], ' ').trim();
  }

  return { target: text, quality, fresh, infoOnly };
}

// ==================== JILHUB DIRECT SCRAPER (18+ BYPASS) ====================
function parseJilHubCards(html) {
  const blocks = String(html || '').split(/<div class="item\b[^>]*>/i).slice(1);
  const items = [];
  const seen = new Set();

  for (const blk of blocks) {
    const chunk = blk.split(/<\/a>\s*<\/div>/i)[0] || blk.slice(0, 1800);
    const linkM = chunk.match(/href="(https:\/\/jilhub\.org\/videos\/\d+\/[^"]+)"/i);
    if (!linkM || seen.has(linkM[1])) continue;
    seen.add(linkM[1]);

    const titleM =
      chunk.match(/title="([^"]+)"/i) ||
      chunk.match(/<strong class="title">([\s\S]*?)<\/strong>/i);
    const thumbM =
      chunk.match(/data-original="([^"]+)"/i) ||
      chunk.match(/src="(https:\/\/jilhub\.org\/contents\/[^"]+)"/i);
    const durM = chunk.match(/<div class="duration">([^<]+)<\/div>/i);
    const viewsM = chunk.match(/<div class="views">([^<]+)<\/div>/i);
    const ratingM = chunk.match(/<div class="rating[^"]*">([\s\S]*?)<\/div>/i);

    items.push({
      url: linkM[1],
      title: decodeHtmlEntities(titleM?.[1] || 'JilHub Video'),
      thumbnail: thumbM?.[1] || '',
      duration: decodeHtmlEntities(durM?.[1] || 'N/A'),
      views: decodeHtmlEntities(viewsM?.[1] || 'N/A'),
      rating: decodeHtmlEntities(ratingM?.[1] || '').replace('%', ''),
      provider: 'JilHub'
    });
    if (items.length >= 10) break;
  }

  return items;
}

async function scrapeJilHubSearch({ q = '', tag = '', page = 1, fresh = false } = {}) {
  const key = `s:jh:${q}:${tag}:${page}`;
  if (!fresh) {
    const cached = searchCache.get(key);
    if (cached) return { ...cached, localCached: true };
  }

  const t0 = Date.now();
  const qLower = String(q || '').trim().toLowerCase();
  let targetUrl = `https://jilhub.org/most-popular/${page > 1 ? `${page}/` : ''}`;

  if (tag) {
    targetUrl = `https://jilhub.org/tags/${encodeURIComponent(tag)}/${page > 1 ? `${page}/` : ''}`;
  } else if (qLower === 'latest' || qLower === 'new') {
    targetUrl = `https://jilhub.org/latest-updates/${page > 1 ? `${page}/` : ''}`;
  } else if (q && qLower !== 'trending' && qLower !== 'popular') {
    const slug = encodeURIComponent(q.trim().replace(/\s+/g, '-'));
    targetUrl = `https://jilhub.org/search/${slug}/${page > 1 ? `${page}/` : ''}`;
  }

  const headers = {
    'User-Agent': DEFAULT_UA,
    Cookie: JILHUB_COOKIES,
    Referer: 'https://jilhub.org/',
    'Accept-Language': 'en-US,en;q=0.9'
  };

  let res = await axios.get(targetUrl, { headers, httpAgent, httpsAgent, timeout: 12000, validateStatus: () => true });
  let items = parseJilHubCards(res.data);

  if (!items.length && q && qLower !== 'trending' && qLower !== 'popular') {
    res = await axios.get(`https://jilhub.org/?s=${encodeURIComponent(q.trim())}`, {
      headers,
      httpAgent,
      httpsAgent,
      timeout: 12000
    });
    items = parseJilHubCards(res.data);
  }

  if (!items.length) throw new Error(`No JilHub videos found for "${q || tag}"`);

  const result = { items, durationMs: Date.now() - t0 };
  searchCache.set(key, result);
  return result;
}

async function scrapeJilHubVideo(videoUrl, fresh = false) {
  const key = `d:jh:${videoUrl}`;
  if (!fresh) {
    const cached = detailCache.get(key);
    if (cached) return { ...cached, localCached: true };
  }

  const t0 = Date.now();
  const res = await axios.get(videoUrl, {
    headers: {
      'User-Agent': DEFAULT_UA,
      Cookie: JILHUB_COOKIES,
      Referer: 'https://jilhub.org/',
      'Accept-Language': 'en-US,en;q=0.9'
    },
    httpAgent,
    httpsAgent,
    timeout: 15000
  });

  const html = String(res.data);
  const title = decodeHtmlEntities(
    html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, '') ||
      html.match(/property="og:title"\s+content="([^"]+)"/i)?.[1] ||
      html.match(/<title>([^<]+)<\/title>/i)?.[1] ||
      'JilHub Video'
  ).replace(/\s*-\s*Jilhub\.org.*$/i, '');

  const thumb =
    html.match(/preview_url:\s*'([^']+)'/i)?.[1] ||
    html.match(/property="og:image"\s+content="([^"]+)"/i)?.[1] ||
    '';

  const duration =
    html.match(/Duration:\s*<span>([^<]+)<\/span>/i)?.[1] ||
    html.match(/<div class="duration">([^<]+)<\/div>/i)?.[1] ||
    'N/A';

  const views = html.match(/Views:\s*<span>([^<]+)<\/span>/i)?.[1] || 'N/A';

  const downloads = [];
  const seenUrls = new Set();
  const pushDl = (url, quality, format = 'MP4', extra = '') => {
    if (!url) return;
    const clean = url.replace(/^function\/\d+\//, '').replace(/&amp;/g, '&').trim();
    if (!isHttpUrl(clean) || seenUrls.has(clean)) return;
    seenUrls.add(clean);
    downloads.push({ url: clean, quality, format, note: extra });
  };

  // Prefer explicit download buttons first (direct HTTP 200 links with file size label)
  for (const m of html.matchAll(/<a[^>]+href="(https:\/\/jilhub\.org\/get_file\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const label = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ''));
    const qMatch = label.match(/(\d{3,4}p)/i);
    const inferredQ = qMatch ? qMatch[1] : /\bhd\b/i.test(label) ? 'HD' : 'Normal';
    pushDl(m[1], inferredQ, 'MP4', label);
  }

  for (const field of ['video_url', 'video_alt_url', 'video_alt_url2']) {
    const m = html.match(new RegExp(`${field}:\\s*'([^']+)'`, 'i'));
    if (m?.[1]) {
      const rawVal = m[1].trim();
      const isObfuscated = /^function\/\d+\//i.test(rawVal);
      // KVS function/0/ URLs have scrambled hashes (404 if stripped naively); only use if no direct links exist
      if (isObfuscated && downloads.length > 0) continue;
      const qHint = field === 'video_url' ? 'Normal' : field === 'video_alt_url' ? 'HD' : 'Alt';
      pushDl(rawVal, qHint, 'MP4');
    }
  }

  if (!downloads.length) {
    throw new Error('No playable MP4 stream found on JilHub page');
  }

  const out = {
    video: {
      title,
      url: videoUrl,
      thumbnail: thumb,
      duration: decodeHtmlEntities(duration),
      views: decodeHtmlEntities(views),
      rating: ''
    },
    downloads,
    headers: {
      Cookie: JILHUB_COOKIES,
      Referer: 'https://jilhub.org/'
    },
    durationMs: Date.now() - t0
  };
  detailCache.set(key, out);
  return out;
}

// ==================== EPORNER DIRECT SCRAPER ====================
function toEpornerBase36Hash(hexHash = '') {
  const clean = String(hexHash || '').trim();
  if (clean.length === 32 && /^[a-f0-9]+$/i.test(clean)) {
    return [0, 8, 16, 24].map((idx) => parseInt(clean.slice(idx, idx + 8), 16).toString(36)).join('');
  }
  return clean;
}

async function scrapeEpornerSearch({ q = '', page = 1, fresh = false } = {}) {
  const key = `s:ep:${q}:${page}`;
  if (!fresh) {
    const cached = searchCache.get(key);
    if (cached) return { ...cached, localCached: true };
  }

  const t0 = Date.now();
  const qLower = String(q || '').trim().toLowerCase();
  let queryStr = String(q || '').trim() || 'popular';
  let order = 'most-popular';
  if (qLower === 'trending' || qLower === 'hot') {
    order = 'top-weekly';
    queryStr = 'all';
  } else if (qLower === 'latest' || qLower === 'new') {
    order = 'latest';
    queryStr = 'all';
  } else if (qLower === 'popular' || !qLower) {
    order = 'most-popular';
    queryStr = 'all';
  }

  const res = await axios.get('https://www.eporner.com/api/v2/video/search/', {
    params: {
      query: queryStr,
      per_page: 10,
      page: Math.max(1, Number(page) || 1),
      thumbsize: 'medium',
      order,
      gay: 0,
      lq: 1,
      format: 'json'
    },
    headers: {
      'User-Agent': DEFAULT_UA,
      Accept: 'application/json',
      Referer: 'https://www.eporner.com/'
    },
    httpAgent,
    httpsAgent,
    timeout: 14000
  });

  const videos = Array.isArray(res.data?.videos) ? res.data.videos : [];
  const items = videos.slice(0, 10).map((v) => ({
    url: v.url || `https://www.eporner.com/video-${v.id}/`,
    title: decodeHtmlEntities(v.title || 'Eporner Video'),
    thumbnail: (v.default_thumb?.src || v.thumbs?.[0]?.src || '').replace(/&amp;/g, '&'),
    duration: v.length_min || formatDurationSeconds(v.length_sec),
    views: v.views !== undefined ? formatCompactCount(v.views) : 'N/A',
    rating: v.rate ? String(Math.round(Number(v.rate) * 20)) : '',
    provider: 'Eporner'
  }));

  if (!items.length) {
    throw new Error(`No Eporner videos found for "${q || 'popular'}"`);
  }

  const result = { items, durationMs: Date.now() - t0 };
  searchCache.set(key, result);
  return result;
}

function extractEpornerTokens(html = '', url = '') {
  const s = String(html || '');
  const vid =
    s.match(/EP\.video\.player\.vid\s*[:=]\s*['"]([a-zA-Z0-9]+)['"]/i)?.[1] ||
    s.match(/\bvid\s*[:=]\s*['"]([a-zA-Z0-9]+)['"]/i)?.[1] ||
    String(url || '').match(/\/(?:video-|hd-porn\/|embed\/)([a-zA-Z0-9]{6,20})/i)?.[1] ||
    '';
  const hashHex =
    s.match(/EP\.video\.player\.hash\s*[:=]\s*['"]([a-f0-9]{16,64})['"]/i)?.[1] ||
    s.match(/\bhash\s*[:=]\s*['"]([a-f0-9]{16,64})['"]/i)?.[1] ||
    '';
  return { vid, hashHex };
}

async function scrapeEpornerVideo(videoUrl, fresh = false) {
  const normalizedUrl = String(videoUrl || '').replace(
    /\/\/(?:[a-z]{2}\.|m\.)?eporner\.com\//i,
    '//www.eporner.com/'
  );
  const key = `d:ep:${normalizedUrl}`;
  if (!fresh) {
    const cached = detailCache.get(key);
    if (cached) return { ...cached, localCached: true };
  }

  const t0 = Date.now();
  const baseHeaders = {
    'User-Agent': DEFAULT_UA,
    Referer: 'https://www.eporner.com/',
    'Accept-Language': 'en-US,en;q=0.9'
  };

  let { vid, hashHex } = extractEpornerTokens('', normalizedUrl);
  let pageHtml = '';
  let apiMeta = null;
  let cookieHeader = '';

  // Fast parallel fetch of /embed/{vid}/ (bypasses watch-page interstitials) + official JSON metadata
  if (vid) {
    const [embedRes, apiRes] = await Promise.allSettled([
      axios.get(`https://www.eporner.com/embed/${vid}/`, {
        headers: baseHeaders,
        httpAgent,
        httpsAgent,
        timeout: 14000,
        validateStatus: () => true
      }),
      axios.get('https://www.eporner.com/api/v2/video/id/', {
        params: { id: vid, thumbsize: 'medium', format: 'json' },
        headers: { 'User-Agent': DEFAULT_UA, Accept: 'application/json' },
        httpAgent,
        httpsAgent,
        timeout: 10000,
        validateStatus: () => true
      })
    ]);

    if (embedRes.status === 'fulfilled' && embedRes.value?.status === 200) {
      pageHtml = String(embedRes.value.data || '');
      const setCookies = embedRes.value.headers?.['set-cookie'];
      if (Array.isArray(setCookies) && setCookies.length) {
        cookieHeader = setCookies.map((c) => String(c).split(';')[0]).join('; ');
      }
      const parsed = extractEpornerTokens(pageHtml, normalizedUrl);
      if (parsed.vid) vid = parsed.vid;
      if (parsed.hashHex) hashHex = parsed.hashHex;
    }

    if (apiRes.status === 'fulfilled' && apiRes.value?.data?.id) {
      apiMeta = apiRes.value.data;
    }
  }

  // Fallback to full watch page if vid or hash is still missing
  if (!vid || !hashHex) {
    const watchRes = await axios.get(normalizedUrl, {
      headers: baseHeaders,
      httpAgent,
      httpsAgent,
      timeout: 15000,
      validateStatus: () => true
    });
    const watchHtml = String(watchRes.data || '');
    if (!pageHtml) pageHtml = watchHtml;
    const setCookies = watchRes.headers?.['set-cookie'];
    if (!cookieHeader && Array.isArray(setCookies) && setCookies.length) {
      cookieHeader = setCookies.map((c) => String(c).split(';')[0]).join('; ');
    }
    const parsed = extractEpornerTokens(watchHtml, normalizedUrl);
    if (!vid && parsed.vid) vid = parsed.vid;
    if (!hashHex && parsed.hashHex) hashHex = parsed.hashHex;

    // Last retry on /embed/{vid}/ if watch page revealed vid
    if (vid && !hashHex) {
      const embedRetry = await axios
        .get(`https://www.eporner.com/embed/${vid}/`, {
          headers: baseHeaders,
          httpAgent,
          httpsAgent,
          timeout: 12000,
          validateStatus: () => true
        })
        .catch(() => null);
      if (embedRetry?.data) {
        const epParsed = extractEpornerTokens(String(embedRetry.data), normalizedUrl);
        if (epParsed.hashHex) hashHex = epParsed.hashHex;
      }
    }
  }

  if (!vid || !hashHex) {
    throw new Error('Could not parse Eporner video stream token');
  }

  const base36 = toEpornerBase36Hash(hashHex);
  const xhrRes = await axios.get(
    `https://www.eporner.com/xhr/video/${vid}?hash=${encodeURIComponent(base36)}&domain=www.eporner.com&fallback=false&embed=true&supportedFormats=mp4,hls`,
    {
      headers: {
        'User-Agent': DEFAULT_UA,
        Referer: `https://www.eporner.com/embed/${vid}/`,
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        'X-Requested-With': 'XMLHttpRequest'
      },
      httpAgent,
      httpsAgent,
      timeout: 14000
    }
  );

  const sources = xhrRes.data?.sources || {};
  const downloads = [];
  const seen = new Set();

  const pushEp = (url, quality, format, note = '') => {
    if (!url || !isHttpUrl(url) || seen.has(url)) return;
    seen.add(url);
    downloads.push({ url, quality: String(quality || 'Normal'), format, note });
  };

  if (sources.mp4 && typeof sources.mp4 === 'object') {
    for (const [label, obj] of Object.entries(sources.mp4)) {
      if (obj?.src) {
        const cleanQ = String(obj.labelShort || label || 'Normal').replace(/@.*$/, '').trim();
        pushEp(obj.src, cleanQ, 'MP4', `Eporner · ${cleanQ}`);
      }
    }
  }
  if (sources.hls?.auto?.src) {
    pushEp(sources.hls.auto.src, 'Auto', 'HLS', 'Eporner · HLS');
  }

  if (!downloads.length) {
    throw new Error('No playable MP4/HLS streams found on Eporner');
  }

  const title = decodeHtmlEntities(
    apiMeta?.title ||
      pageHtml.match(/property="og:title"\s+content="([^"]+)"/i)?.[1] ||
      pageHtml.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, '') ||
      pageHtml.match(/<title>([^<]+)<\/title>/i)?.[1] ||
      'Eporner Video'
  ).replace(/\s*-\s*EPORNER.*$/i, '');

  const thumb =
    apiMeta?.default_thumb?.src ||
    apiMeta?.thumbs?.[0]?.src ||
    pageHtml.match(/property="og:image"\s+content="([^"]+)"/i)?.[1] ||
    xhrRes.data?.poster ||
    '';

  const durSec = pageHtml.match(/property="video:duration"\s+content="(\d+)"/i)?.[1];
  const viewsM = pageHtml.match(/id="cinemaviews\d*"[^>]*>([^<]+)</i) || pageHtml.match(/(\d[\d,]+)\s*views/i);

  const out = {
    video: {
      title,
      url: apiMeta?.url || normalizedUrl,
      thumbnail: thumb,
      duration: apiMeta?.length_min || (apiMeta?.length_sec ? formatDurationSeconds(apiMeta.length_sec) : durSec ? formatDurationSeconds(Number(durSec)) : 'N/A'),
      views: apiMeta?.views !== undefined ? formatCompactCount(apiMeta.views) : decodeHtmlEntities(viewsM?.[1] || 'N/A'),
      rating: apiMeta?.rate ? String(Math.round(Number(apiMeta.rate) * 20)) : ''
    },
    downloads,
    headers: {
      Referer: 'https://www.eporner.com/',
      Origin: 'https://www.eporner.com'
    },
    durationMs: Date.now() - t0
  };
  detailCache.set(key, out);
  return out;
}

// ==================== XNXX DIRECT SCRAPER ====================
function parseXnxxCards(html) {
  const blocks = String(html || '').split(/<div id="video_/).slice(1);
  const items = [];
  const seen = new Set();

  for (const blk of blocks) {
    const chunk = blk.slice(0, 3200);
    const hrefM = chunk.match(/href="(\/video-[^"]+)"/i);
    if (!hrefM) continue;
    const fullUrl = `https://www.xnxx.com${hrefM[1]}`;
    if (seen.has(fullUrl)) continue;
    seen.add(fullUrl);

    const titleM =
      chunk.match(/<p><a[^>]+title="([^"]+)"/i) ||
      chunk.match(/title="([^"]+)"/i);
    const thumbM =
      chunk.match(/data-src="(https:\/\/[^"]+)"/i) ||
      chunk.match(/src="(https:\/\/[^"]*xnxx-cdn[^"]+)"/i);

    const metaRaw = (chunk.match(/<p class="metadata">([\s\S]*?)<\/p>/i)?.[1] || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const viewsM = metaRaw.match(/^([\d.,]+[kKmMbB]?)\b/);
    const rateM = metaRaw.match(/(\d{1,3})%/);
    const durM = metaRaw.match(/(\d+\s*(?:min|sec|h(?:\s*\d+\s*min)?))/i);

    items.push({
      url: fullUrl,
      title: decodeHtmlEntities(titleM?.[1] || 'XNXX Video'),
      thumbnail: (thumbM?.[1] || '').replace(/&amp;/g, '&'),
      duration: durM ? durM[1].replace(/\s+/g, '') : 'N/A',
      views: viewsM ? viewsM[1].toUpperCase() : 'N/A',
      rating: rateM ? rateM[1] : '',
      provider: 'XNXX'
    });
    if (items.length >= 10) break;
  }

  return items;
}

async function scrapeXnxxSearch({ q = '', page = 1, fresh = false } = {}) {
  const key = `s:xn:${q}:${page}`;
  if (!fresh) {
    const cached = searchCache.get(key);
    if (cached) return { ...cached, localCached: true };
  }

  const t0 = Date.now();
  const qLower = String(q || '').trim().toLowerCase();
  const pageZero = Math.max(0, (Number(page) || 1) - 1);

  let targetUrl = `https://www.xnxx.com/search/popular/${pageZero}`;
  if (qLower === 'trending' || qLower === 'hot') {
    targetUrl = pageZero === 0 ? 'https://www.xnxx.com/todays-selection' : `https://www.xnxx.com/search/trending/${pageZero}`;
  } else if (qLower === 'popular' || !qLower) {
    targetUrl = pageZero === 0 ? 'https://www.xnxx.com/todays-selection' : `https://www.xnxx.com/search/popular/${pageZero}`;
  } else {
    const querySlug = encodeURIComponent(q.trim()).replace(/%20/g, '+');
    targetUrl = `https://www.xnxx.com/search/${querySlug}/${pageZero}`;
  }

  const res = await axios.get(targetUrl, {
    headers: {
      'User-Agent': DEFAULT_UA,
      Referer: 'https://www.xnxx.com/',
      'Accept-Language': 'en-US,en;q=0.9'
    },
    httpAgent,
    httpsAgent,
    timeout: 14000
  });

  const items = parseXnxxCards(res.data);
  if (!items.length) {
    throw new Error(`No XNXX videos found for "${q || 'popular'}"`);
  }

  const result = { items, durationMs: Date.now() - t0 };
  searchCache.set(key, result);
  return result;
}

async function scrapeXnxxVideo(videoUrl, fresh = false) {
  const key = `d:xn:${videoUrl}`;
  if (!fresh) {
    const cached = detailCache.get(key);
    if (cached) return { ...cached, localCached: true };
  }

  const t0 = Date.now();
  const res = await axios.get(videoUrl, {
    headers: {
      'User-Agent': DEFAULT_UA,
      Referer: 'https://www.xnxx.com/',
      'Accept-Language': 'en-US,en;q=0.9'
    },
    httpAgent,
    httpsAgent,
    timeout: 15000
  });

  const html = String(res.data || '');
  const highUrl = html.match(/html5player\.setVideoUrlHigh\(['"]([^'"]+)['"]\)/i)?.[1] || '';
  const lowUrl = html.match(/html5player\.setVideoUrlLow\(['"]([^'"]+)['"]\)/i)?.[1] || '';
  const hlsUrl = html.match(/html5player\.setVideoHLS\(['"]([^'"]+)['"]\)/i)?.[1] || '';

  const downloads = [];
  const seen = new Set();
  const pushXn = (url, quality, format, note = '') => {
    if (!url || !isHttpUrl(url) || seen.has(url)) return;
    seen.add(url);
    downloads.push({ url, quality, format, note });
  };

  if (highUrl) {
    const q = highUrl.match(/_(\d{3,4}p)/i)?.[1] || '360p';
    pushXn(highUrl, q, 'MP4', `XNXX · ${q} Standard MP4`);
  }
  if (lowUrl) {
    const q = lowUrl.match(/_(\d{3,4}p)/i)?.[1] || '240p';
    pushXn(lowUrl, q, 'MP4', `XNXX · ${q} Lite MP4`);
  }
  if (hlsUrl) {
    pushXn(hlsUrl, 'Auto', 'HLS', 'XNXX · Adaptive HLS');
  }

  if (!downloads.length) {
    throw new Error('No playable MP4/HLS streams found on XNXX');
  }

  const title = decodeHtmlEntities(
    html.match(/html5player\.setVideoTitle\(['"]([^'"]+)['"]\)/i)?.[1] ||
      html.match(/property="og:title"\s+content="([^"]+)"/i)?.[1] ||
      'XNXX Video'
  ).replace(/\s*-\s*XNXX\.COM.*$/i, '');

  const thumb =
    html.match(/html5player\.setThumbUrl169\(['"]([^'"]+)['"]\)/i)?.[1] ||
    html.match(/html5player\.setThumbUrl\(['"]([^'"]+)['"]\)/i)?.[1] ||
    html.match(/property="og:image"\s+content="([^"]+)"/i)?.[1] ||
    '';

  const durSec = html.match(/property="og:duration"\s+content="(\d+)"/i)?.[1];
  const viewsM = html.match(/(\d[\d,\s.]+[kKmM]?)\s*views/i) || html.match(/<span class="metadata">[^<]*?(\d[\d,.]+[kKmM]?)/i);

  const out = {
    video: {
      title,
      url: videoUrl,
      thumbnail: thumb,
      duration: durSec ? formatDurationSeconds(Number(durSec)) : 'N/A',
      views: decodeHtmlEntities(viewsM?.[1] || 'N/A'),
      rating: ''
    },
    downloads,
    headers: {
      Referer: 'https://www.xnxx.com/',
      Origin: 'https://www.xnxx.com'
    },
    durationMs: Date.now() - t0
  };
  detailCache.set(key, out);
  return out;
}

async function searchProvider(providerId, opts = {}) {
  if (providerId === 'eporner') return scrapeEpornerSearch(opts);
  if (providerId === 'xnxx') return scrapeXnxxSearch(opts);
  if (providerId === 'jilhub') return scrapeJilHubSearch(opts);
  throw new Error(`Unsupported provider: ${providerId}`);
}

async function downloadProvider(providerId, { q = '', url = '', fresh = false } = {}) {
  let targetUrl = url;
  if (!targetUrl && q) {
    const searchRes = await searchProvider(providerId, { q, fresh });
    targetUrl = searchRes.items?.[0]?.url;
  }
  if (!targetUrl) {
    throw new Error(`Provide a valid ${providerId} URL or search query`);
  }
  if (providerId === 'eporner') return scrapeEpornerVideo(targetUrl, fresh);
  if (providerId === 'xnxx') return scrapeXnxxVideo(targetUrl, fresh);
  if (providerId === 'jilhub') return scrapeJilHubVideo(targetUrl, fresh);
  throw new Error(`Unsupported provider: ${providerId}`);
}

function parseQualityHeight(quality = '') {
  const s = String(quality || '').toLowerCase();
  if (s.includes('4k') || s.includes('uhd')) return 2160;
  const m = s.match(/(\d{3,4})p?/);
  if (m) return Number(m[1]);
  if (s.includes('fhd') || s.includes('full hd')) return 1080;
  if (s.includes('hd')) return 720;
  return 0;
}

function scoreStandardQuality(d) {
  const h = parseQualityHeight(d?.quality);
  const qLower = String(d?.quality || '').toLowerCase();
  const isHls = String(d?.format || '').toUpperCase().includes('HLS') ? 100 : 0;
  // Target ~350p normal SD quality first; avoid 1000p+ & HD unless no SD exists
  let rank = 50;
  if (h >= 340 && h <= 380) rank = 1; // 350p / 360p (ideal target)
  else if (h >= 240 && h < 340) rank = 2; // 240p (closest lightweight SD to 350p)
  else if (h > 380 && h <= 480) rank = 3; // 480p (normal SD)
  else if (h === 0 && !qLower.includes('hd')) rank = 4; // Normal / Default / Standard
  else if (h > 480 && h < 1000) rank = 20; // 720p / HD
  else if (qLower.includes('hd')) rank = 22;
  else if (h >= 1000) rank = 90; // 1080p / 1440p / 4K
  return isHls + rank;
}

function filterStandardDownloads(downloads = [], allowHd = false) {
  const list = Array.isArray(downloads) ? downloads.filter((d) => d && d.url) : [];
  if (!list.length) return [];

  // Never include 1000p+ streams (1080p, 1440p, 2160p) when any stream < 1000p exists
  const under1000 = list.filter((d) => parseQualityHeight(d.quality) < 1000);
  const noUltra = under1000.length ? under1000 : list;

  // Exclude HD (720p / HD) when normal SD streams (<= 480p / Normal / Default) exist, unless HD explicitly requested
  if (!allowHd) {
    const sdOnly = noUltra.filter((d) => {
      const h = parseQualityHeight(d.quality);
      const qLower = String(d.quality || '').toLowerCase();
      return (h > 0 && h <= 480) || (h === 0 && !qLower.includes('hd'));
    });
    if (sdOnly.length) {
      return [...sdOnly].sort((a, b) => scoreStandardQuality(a) - scoreStandardQuality(b));
    }
  }

  return [...noUltra].sort((a, b) => scoreStandardQuality(a) - scoreStandardQuality(b));
}

function pickBestDownload(downloads = [], preferredQuality = '') {
  const allowHd = Boolean(preferredQuality && /720|1080|hd|4k/i.test(preferredQuality));
  const pool = filterStandardDownloads(downloads, allowHd);
  const mp4s = pool.filter((d) => String(d.format || '').toUpperCase().includes('MP4'));

  if (preferredQuality && pool.length) {
    const qLower = preferredQuality.toLowerCase();
    const exactMp4 = mp4s.find((d) => String(d.quality || '').toLowerCase().includes(qLower));
    if (exactMp4) return exactMp4;
    const exactAny = pool.find((d) => String(d.quality || '').toLowerCase().includes(qLower));
    if (exactAny) return exactAny;
  }

  // Pool is already sorted by closest to 350p/360p normal SD, MP4 before HLS
  return pool[0] || downloads[0] || null;
}

module.exports = {
  PROVIDERS,
  PROVIDER_MAP,
  makeToken,
  getToken,
  isHttpUrl,
  sanitizeFileName,
  parseSearchInput,
  parseDownloadInput,
  searchProvider,
  downloadProvider,
  filterStandardDownloads,
  pickBestDownload
};
