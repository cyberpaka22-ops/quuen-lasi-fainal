'use strict';
require('./licenseGuard').guardFile('bot/lib/webSearch.js');

const axios = require('axios');
const { DEFAULT_UA, httpAgent, httpsAgent } = require('./mediaDelivery');

function cleanText(str = '') {
  return String(str || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`#>]/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function isYahooOrNavUrl(rawUrl = '') {
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    if (
      h === 'search.yahoo.com' ||
      h === 'www.yahoo.com' ||
      h === 'yahoo.com' ||
      h.endsWith('.yimg.com') ||
      h.endsWith('.yahoo.com') ||
      h === 'help.yahoo.com' ||
      h === 'login.yahoo.com' ||
      h === 'legal.yahoo.com' ||
      h === 'guce.yahoo.com' ||
      h === 'r.bing.com'
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

function extractYahooRealUrl(rawUrl = '') {
  try {
    const u = new URL(rawUrl);
    if (u.hostname.toLowerCase() === 'search.yahoo.com' && u.searchParams.get('rurl')) {
      return u.searchParams.get('rurl');
    }
  } catch {
    // Ignore
  }
  return rawUrl;
}

function parseYahooJinaMarkdown(md = '', maxResults = 8) {
  const raw = String(md || '');
  const idx = raw.lastIndexOf('## Search Results');
  const body = idx >= 0 ? raw.slice(idx) : raw;

  let instant = '';
  const aiM = body.match(
    /(?:should not rely on this feature[^\n]*\n+|AI Summary[\s\S]*?Loading\.\.\.\s*)([\s\S]*?)(?:\n\s*Show more|\n\s*AI can make mistakes|\n\s*\d+\.\s+\[)/i
  );
  if (aiM?.[1]) {
    instant = cleanText(aiM[1]).slice(0, 420);
    if (instant.length < 25) instant = '';
  }

  const results = [];
  const seenUrls = new Set();

  const pushResult = (title, url, snippet = '') => {
    const cleanUrl = extractYahooRealUrl(String(url || '').trim()).replace(/#.*$/, '');
    if (!/^https?:\/\//i.test(cleanUrl)) return;
    if (isYahooOrNavUrl(cleanUrl)) return;
    if (seenUrls.has(cleanUrl)) return;

    const cleanTitle = cleanText(title)
      .replace(/^https?:\/\/[^\s]+\s*/i, '')
      .replace(/^[\w.-]+\.(?:com|net|org|io|tv|lk|co|info|edu|gov)\s+https?:\/\/[^\s]+\s*/i, '')
      .trim();

    if (!cleanTitle || cleanTitle.length < 3) return;
    if (/^(?:more videos|more images|show more|next page|try again)$/i.test(cleanTitle)) return;

    seenUrls.add(cleanUrl);
    results.push({
      title: cleanTitle.slice(0, 140),
      url: cleanUrl,
      snippet: cleanText(snippet).slice(0, 180)
    });
  };

  // 1. Standard organic Yahoo SERP blocks: [... ### Title](https://...)
  const organicRe = /\[([\s\S]{1,500}?###\s+([^\]]+?))\]\((https?:\/\/[^\s)]+)\)\s*([^\n\[]*)/g;
  for (const m of body.matchAll(organicRe)) {
    const title = m[2] || m[1];
    const url = m[3];
    const snip = m[4] || '';
    pushResult(title, url, snip);
    if (results.length >= maxResults) break;
  }

  // 2. Cited links & Video cards inside Search Results section
  if (results.length < maxResults) {
    const linkRe = /\[([^\]]{4,260})\]\((https?:\/\/[^\s)]+)\)/g;
    for (const m of body.matchAll(linkRe)) {
      const text = m[1];
      const url = extractYahooRealUrl(m[2]);
      if (/^https?:\/\/search\.yahoo\.com\/video\/search/i.test(m[2]) && url !== m[2]) {
        const titParam = new URL(m[2]).searchParams.get('tit');
        pushResult(titParam || text, url, 'YouTube Video Result');
      } else if (!/^Image \d+/i.test(text) && !isYahooOrNavUrl(url)) {
        pushResult(text, url, '');
      }
      if (results.length >= maxResults) break;
    }
  }

  return { instant, results: results.slice(0, maxResults) };
}

async function searchYahooViaJina(query, maxResults = 8) {
  const target = `https://r.jina.ai/https://search.yahoo.com/search?p=${encodeURIComponent(query)}`;
  const res = await axios.get(target, {
    headers: { 'User-Agent': DEFAULT_UA, Accept: 'text/plain,text/markdown,*/*' },
    httpAgent,
    httpsAgent,
    timeout: 15000
  });
  return parseYahooJinaMarkdown(res.data, maxResults);
}

async function searchWikipediaKeyless(query, limit = 3) {
  const res = await axios.get('https://en.wikipedia.org/w/api.php', {
    params: {
      action: 'query',
      list: 'search',
      srsearch: query,
      srlimit: limit,
      format: 'json'
    },
    headers: { 'User-Agent': 'QueenLasiiMini/2.0' },
    httpAgent,
    httpsAgent,
    timeout: 6000
  });
  const list = res.data?.query?.search || [];
  return list.map((item) => ({
    title: `${item.title} — Wikipedia`,
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(String(item.title).replace(/\s+/g, '_'))}`,
    snippet: cleanText(String(item.snippet || '').replace(/<[^>]+>/g, ' '))
  }));
}

async function searchDdgInstant(query) {
  const res = await axios.get(
    `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1`,
    { httpAgent, httpsAgent, timeout: 6000 }
  );
  const d = res.data || {};
  const out = {
    instant: String(d.AbstractText || '').trim(),
    results: []
  };
  if (d.AbstractURL && d.Heading) {
    out.results.push({
      title: d.Heading,
      url: d.AbstractURL,
      snippet: String(d.AbstractText || '').slice(0, 160)
    });
  }
  return out;
}

async function searchYouTubeWebFallback(query, limit = 4) {
  const res = await axios.get(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
    {
      headers: { 'User-Agent': DEFAULT_UA, 'Accept-Language': 'en-US,en;q=0.9' },
      httpAgent,
      httpsAgent,
      timeout: 8000
    }
  );
  const match = String(res.data).match(/var ytInitialData = (\{.+?\});<\/script>/);
  if (!match) return [];
  const data = JSON.parse(match[1]);
  const sections =
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
  const items = [];
  for (const sec of sections) {
    for (const entry of sec?.itemSectionRenderer?.contents || []) {
      const v = entry?.videoRenderer;
      if (!v?.videoId) continue;
      const title =
        v.title?.runs?.map((r) => r.text).join('') || v.title?.simpleText || 'YouTube Video';
      const channel =
        v.ownerText?.runs?.[0]?.text || v.longBylineText?.runs?.[0]?.text || 'YouTube';
      const views = v.shortViewCountText?.simpleText || '';
      const dur = v.lengthText?.simpleText || '';
      items.push({
        title: `${title} — YouTube`,
        url: `https://www.youtube.com/watch?v=${v.videoId}`,
        snippet: [channel, dur, views].filter(Boolean).join(' · ')
      });
      if (items.length >= limit) return items;
    }
  }
  return items;
}

async function searchWebKeyless(query, { maxResults = 8, includeYouTubeIfFew = true } = {}) {
  const cleanQ = String(query || '').trim();
  if (!cleanQ) return { instant: '', results: [] };

  const [yahooRes, ddgRes, wikiRes] = await Promise.allSettled([
    searchYahooViaJina(cleanQ, maxResults),
    searchDdgInstant(cleanQ),
    searchWikipediaKeyless(cleanQ, 3)
  ]);

  let instant = '';
  const merged = [];
  const seen = new Set();

  const addAll = (list = []) => {
    for (const item of list) {
      if (!item?.url || seen.has(item.url)) continue;
      seen.add(item.url);
      merged.push(item);
      if (merged.length >= maxResults) break;
    }
  };

  if (yahooRes.status === 'fulfilled') {
    if (yahooRes.value.instant) instant = yahooRes.value.instant;
    addAll(yahooRes.value.results);
  }
  if (ddgRes.status === 'fulfilled') {
    if (!instant && ddgRes.value.instant) instant = ddgRes.value.instant;
    if (merged.length < maxResults) addAll(ddgRes.value.results);
  }
  if (wikiRes.status === 'fulfilled' && merged.length < 4) {
    addAll(wikiRes.value);
  }

  if (includeYouTubeIfFew && merged.length < 3) {
    const ytHits = await searchYouTubeWebFallback(cleanQ, 4).catch(() => []);
    addAll(ytHits);
  }

  return { instant, results: merged.slice(0, maxResults) };
}

module.exports = {
  searchWebKeyless,
  searchYahooViaJina,
  searchWikipediaKeyless,
  searchYouTubeWebFallback
};
