'use strict';
require('./licenseGuard').guardFile('bot/lib/aiScraper.js');

const axios = require('axios');
const { DEFAULT_UA, httpAgent, httpsAgent } = require('./mediaDelivery');

const ALPHA_NUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

const MODEL_ALIASES = {
  gemini: 'gemini-2.5-flash',
  flash: 'gemini-2.5-flash',
  'gemini-2.5-flash': 'gemini-2.5-flash',
  '3': 'gemini-3-flash',
  gemini3: 'gemini-3-flash',
  'gemini-3-flash': 'gemini-3-flash',
  pro: 'gemini-2.5-pro',
  'gemini-2.5-pro': 'gemini-2.5-pro',
  gpt: 'gpt-5',
  gpt5: 'gpt-5',
  'gpt-5': 'gpt-5',
  gpt4o: 'gpt-4o-latest',
  'gpt-4o-latest': 'gpt-4o-latest',
  claude: 'claude-sonnet-4',
  'claude-sonnet-4': 'claude-sonnet-4'
};

const MODEL_LABELS = {
  'gemini-2.5-flash': 'Gemini 2.5 Flash',
  'gemini-3-flash': 'Gemini 3 Flash',
  'gemini-2.5-pro': 'Gemini 2.5 Pro',
  'gpt-5': 'GPT-5',
  'gpt-4o-latest': 'GPT-4o',
  'claude-sonnet-4': 'Claude Sonnet 4'
};

function randomString(length = 36) {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ALPHA_NUM.charAt(Math.floor(Math.random() * ALPHA_NUM.length));
  }
  return out;
}

function resolveModel(input = 'gemini-2.5-flash') {
  const key = String(input || 'gemini-2.5-flash').toLowerCase().trim();
  return MODEL_ALIASES[key] || 'gemini-2.5-flash';
}

function cleanScrapedOutput(raw = '') {
  return String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/\[model:\s*[^\]]+\]\s*$/i, '')
    .trim();
}

function buildToolBazFingerprint() {
  const payload = {
    bR6wF: {
      nV5kP: DEFAULT_UA,
      lQ9jX: 'en-US',
      sD2zR: '1920x1080',
      tY4hL: process.env.BOT_TIMEZONE || 'Asia/Colombo',
      pL8mC: 'Win32',
      cQ3vD: 24,
      hK7jN: 8
    },
    uT4bX: {
      mM9wZ: [
        [118 + Math.floor(Math.random() * 40), 210 + Math.floor(Math.random() * 60)],
        [170 + Math.floor(Math.random() * 50), 295 + Math.floor(Math.random() * 60)]
      ],
      kP8jY: [48, 65, 57]
    },
    tuTcS: Math.floor(Date.now() / 1000),
    tDfxy: null,
    RtyJt: randomString(36)
  };
  return randomString(6) + Buffer.from(JSON.stringify(payload)).toString('base64');
}

async function queryToolBaz(prompt, model = 'gemini-2.5-flash') {
  const sessionId = randomString(36);
  const clientToken = buildToolBazFingerprint();
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    'User-Agent': DEFAULT_UA,
    Origin: 'https://toolbaz.com',
    Referer: 'https://toolbaz.com/'
  };

  const tokenRes = await axios.post(
    'https://data.toolbaz.com/token.php',
    new URLSearchParams({ session_id: sessionId, token: clientToken }).toString(),
    { headers, httpAgent, httpsAgent, timeout: 12000 }
  );

  const serverToken = tokenRes.data?.token;
  if (!tokenRes.data?.success || !serverToken) {
    throw new Error('Upstream token verification failed');
  }

  const writeRes = await axios.post(
    'https://data.toolbaz.com/writing.php',
    new URLSearchParams({
      text: prompt,
      capcha: serverToken,
      model,
      session_id: sessionId
    }).toString(),
    { headers, httpAgent, httpsAgent, timeout: 30000 }
  );

  const text = cleanScrapedOutput(writeRes.data);
  if (!text || /^invalide?\s+capcha\s+token/i.test(text) || /^error:/i.test(text)) {
    throw new Error(text || 'Empty upstream response');
  }
  return text;
}

async function queryKnowledgeFallback(query) {
  const q = String(query || '').trim();
  if (!q) return null;

  try {
    const ddg = await axios.get('https://api.duckduckgo.com/', {
      params: { q, format: 'json', no_html: 1, skip_disambig: 1 },
      headers: { 'User-Agent': DEFAULT_UA },
      httpAgent,
      httpsAgent,
      timeout: 8000
    });
    const abs = String(ddg.data?.AbstractText || ddg.data?.Answer || '').trim();
    if (abs) {
      return {
        text: abs,
        model: 'web-knowledge',
        modelLabel: 'Web Knowledge Fallback',
        source: ddg.data?.AbstractURL || 'DuckDuckGo'
      };
    }
  } catch {
    // Continue to Wikipedia fallback
  }

  try {
    const search = await axios.get('https://en.wikipedia.org/w/api.php', {
      params: { action: 'opensearch', search: q, limit: 1, format: 'json' },
      headers: { 'User-Agent': 'QueenLasiiMini/2.0' },
      httpAgent,
      httpsAgent,
      timeout: 8000
    });
    const bestTitle = search.data?.[1]?.[0];
    if (bestTitle) {
      const sum = await axios.get(
        `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(bestTitle)}`,
        {
          headers: { 'User-Agent': 'QueenLasiiMini/2.0' },
          httpAgent,
          httpsAgent,
          timeout: 8000
        }
      );
      if (sum.data?.extract) {
        return {
          text: String(sum.data.extract).trim(),
          model: 'wiki-fallback',
          modelLabel: 'Wikipedia Knowledge',
          source: sum.data?.content_urls?.desktop?.page || 'Wikipedia'
        };
      }
    }
  } catch {
    // No fallback hit
  }

  return null;
}

async function askScrapedAI(prompt, options = {}) {
  const { model = 'gemini-2.5-flash', quotedText = '' } = options;
  const primary = resolveModel(model);
  const fullPrompt = quotedText
    ? `Context message:\n"""\n${String(quotedText).slice(0, 1800)}\n"""\n\nUser request:\n${prompt}`
    : prompt;

  const candidates = [...new Set([primary, 'gemini-2.5-flash', 'gemini-3-flash', 'gpt-4o-latest'])];
  let lastErr = null;

  for (const m of candidates) {
    try {
      const text = await queryToolBaz(fullPrompt, m);
      return {
        text,
        model: m,
        modelLabel: MODEL_LABELS[m] || m
      };
    } catch (err) {
      lastErr = err;
    }
  }

  const fallback = await queryKnowledgeFallback(prompt);
  if (fallback) return fallback;

  throw lastErr || new Error('All free web endpoints are busy right now.');
}

async function generateKeylessImage(prompt, options = {}) {
  const { width = 768, height = 768 } = options;
  const cleanPrompt = String(prompt || '').trim().slice(0, 450);
  if (!cleanPrompt) throw new Error('Image prompt is required.');

  const seed = Math.floor(Math.random() * 999999) + 1;
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(cleanPrompt)}?width=${width}&height=${height}&nologo=true&seed=${seed}`;

  try {
    const res = await axios.get(url, {
      responseType: 'arraybuffer',
      headers: { 'User-Agent': DEFAULT_UA },
      httpAgent,
      httpsAgent,
      timeout: 35000,
      maxContentLength: 10 * 1024 * 1024
    });

    const buf = Buffer.from(res.data);
    const mime = String(res.headers['content-type'] || 'image/jpeg');
    if (!mime.startsWith('image/') || buf.length < 1500) {
      throw new Error('Image endpoint returned an invalid response.');
    }
    return { buffer: buf, mime, seed };
  } catch (err) {
    const status = err?.response?.status;
    if (status === 402 || status === 429 || status === 503) {
      throw new Error('Free image queue is cooling down (1 request / 45s). Please try again in ~30 seconds.');
    }
    throw err;
  }
}

module.exports = {
  MODEL_ALIASES,
  MODEL_LABELS,
  resolveModel,
  cleanScrapedOutput,
  queryToolBaz,
  askScrapedAI,
  generateKeylessImage
};
