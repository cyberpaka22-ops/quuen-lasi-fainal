'use strict';
require('./licenseGuard').guardFile('bot/lib/nexaAi.js');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const axios = require('axios');
const NodeCache = require('node-cache');
const { DEFAULT_UA, TMP_DIR, ensureTmpDir, httpAgent, httpsAgent, resolveFfmpegBin } = require('./mediaDelivery');
const { getCollection } = require('./db');
const { searchWebKeyless } = require('./webSearch');

const execFileAsync = promisify(execFile);

// Bounded RAM caches for Railway 512MB Free Plan (backed by persistent MongoDB/local nexa_memory collection)
const memoryCache = new NodeCache({ stdTTL: 3600, maxKeys: 200, useClones: false });
const nexaMessageIds = new Set();

function trackNexaMessageId(id) {
  if (!id) return;
  if (nexaMessageIds.size >= 400) {
    const oldest = nexaMessageIds.values().next().value;
    nexaMessageIds.delete(oldest);
  }
  nexaMessageIds.add(id);
}

function isNexaReplyMessage(id) {
  return Boolean(id && nexaMessageIds.has(id));
}

function normalizeUserMemory(raw = {}, userKey = '') {
  return {
    user_key: raw.user_key || userKey,
    user_name: String(raw.user_name || '').slice(0, 60),
    preferred_lang: raw.preferred_lang || 'singlish', // 'sinhala' | 'singlish' | 'english'
    tone_notes: String(raw.tone_notes || '').slice(0, 180),
    facts: Array.isArray(raw.facts) ? raw.facts.slice(-25) : [],
    command_counts: raw.command_counts && typeof raw.command_counts === 'object' ? raw.command_counts : {},
    recent_commands: Array.isArray(raw.recent_commands) ? raw.recent_commands.slice(-10) : [],
    history: Array.isArray(raw.history) ? raw.history.slice(-14) : [],
    interaction_count: Number(raw.interaction_count || 0),
    updated_at: raw.updated_at || new Date()
  };
}

async function getUserMemory(userKey) {
  if (!userKey) return normalizeUserMemory({}, 'global');
  const cached = memoryCache.get(userKey);
  if (cached) return cached;
  try {
    const doc = await getCollection('nexa_memory').findOne({ user_key: userKey });
    const mem = normalizeUserMemory(doc || {}, userKey);
    memoryCache.set(userKey, mem);
    return mem;
  } catch {
    const fresh = normalizeUserMemory({}, userKey);
    memoryCache.set(userKey, fresh);
    return fresh;
  }
}

async function saveUserMemory(mem) {
  if (!mem?.user_key) return;
  const normalized = normalizeUserMemory(mem, mem.user_key);
  normalized.updated_at = new Date();
  memoryCache.set(mem.user_key, normalized);
  try {
    await getCollection('nexa_memory').updateOne(
      { user_key: mem.user_key },
      { $set: normalized },
      { upsert: true }
    );
  } catch {
    // Non-fatal persistence fallback
  }
}

function detectSpeechStyle(text = '', prevLang = 'singlish') {
  const s = String(text || '').trim();
  if (!s) return { lang: prevLang, slang: [] };
  const hasSinhalaScript = /[\u0D80-\u0DFF]/.test(s);
  const singlishHits =
    /\b(?:mokada|kohomada|karanna|danna|denna|balanna|hoyala|kiyanna|mama|mage|oya|oyage|ane|machan|bn|ban|eka|ekak|nadda|thiyenne|harida|hari|inna|giya|enawa|yanna|kella|kolla|patta|lassana|mathaka|kamathi|epaa|epa)\b/i.test(
      s
    );
  let lang = prevLang;
  if (hasSinhalaScript) lang = 'sinhala';
  else if (singlishHits) lang = 'singlish';
  else if (/^[a-z0-9\s.,!?'"-]+$/i.test(s) && s.split(/\s+/).length >= 2) lang = 'english';

  const slang = [];
  if (/\b(?:machan|mcn|bn|ban|bro|boss|aiye|nangi|baba)\b/i.test(s)) {
    const m = s.match(/\b(machan|mcn|bn|ban|bro|boss|aiye|nangi|baba)\b/i);
    if (m?.[1]) slang.push(m[1].toLowerCase());
  }
  return { lang, slang };
}

function addFactUnique(facts = [], factText = '') {
  const clean = String(factText || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  if (!clean) return facts;
  const lower = clean.toLowerCase();
  const filtered = facts.filter((f) => f.toLowerCase() !== lower);
  return [...filtered, clean].slice(-25);
}

async function learnFromInteraction(userKey, { userText = '', pushname = '', commandUsed = '', commandArgs = '' } = {}) {
  const mem = await getUserMemory(userKey);
  if (pushname && pushname !== 'User' && !mem.user_name) {
    mem.user_name = String(pushname).trim().slice(0, 40);
  }

  if (userText) {
    const style = detectSpeechStyle(userText, mem.preferred_lang);
    mem.preferred_lang = style.lang;
    if (style.slang.length) {
      mem.tone_notes = `User uses casual words like: ${style.slang.join(', ')}`;
    }

    const isQuestion = /\?|\b(?:mokakda|mokadda|monawada|koheda|kawda|kauda|mathakada|dannawada)\b/i.test(userText);

    // Extract natural personal facts/preferences automatically (skip questions)
    if (!isQuestion) {
      const nameM = userText.match(
        /(?:^|[.!?\n]\s*|\bhey\s+\w+\s+|\bnexa\s+)(?:mage\s+nama|my\s+name\s+is|call\s+me|මගේ\s+නම)\s+([A-Za-z\u0D80-\u0DFF]{2,20}(?:\s+[A-Za-z\u0D80-\u0DFF]{2,16})?)(?=\s*(?:[,.\n!]|$|\b(?:kiyla|kiyala|mama|man|i)\b))/i
      );
      if (nameM?.[1]) {
        const cleanName = nameM[1].trim();
        if (cleanName.length >= 2 && !/^(?:mokakda|saha|kiyala|eka|oya|mama)$/i.test(cleanName)) {
          mem.user_name = cleanName.slice(0, 32);
          mem.facts = addFactUnique(mem.facts, `User's name is ${cleanName}`);
        }
      }

      const rememberM = userText.match(/(?:remember\s+(?:that\s+)?|mathaka\s+thiyaganna\s+|මතක\s+තියාගන්න\s+)(.{4,120})/i);
      if (rememberM?.[1]) {
        mem.facts = addFactUnique(mem.facts, rememberM[1].trim());
      }

      const likeM = userText.match(/(?:mama\s+.{2,40}\s+kamathi|i\s+(?:like|love)\s+.{2,50}|මම\s+.{2,40}\s+කැමතියි)/i);
      if (likeM?.[0]) {
        mem.facts = addFactUnique(mem.facts, likeM[0].trim());
      }

      const liveM = userText.match(/(?:mama\s+inne\s+[^\n,.!?]{2,35}|i\s+live\s+in\s+[^\n,.!?]{2,35}|මම\s+ඉන්නේ\s+[^\n,.!?]{2,35})/i);
      if (liveM?.[0]) {
        mem.facts = addFactUnique(mem.facts, liveM[0].trim());
      }
    }

    mem.interaction_count += 1;
  }

  if (commandUsed) {
    mem.command_counts[commandUsed] = (Number(mem.command_counts[commandUsed]) || 0) + 1;
    // Trim command_counts map to top 30 commands to keep doc lean
    const entries = Object.entries(mem.command_counts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 30);
    mem.command_counts = Object.fromEntries(entries);

    const entry = commandArgs ? `.${commandUsed} ${commandArgs.slice(0, 50)}` : `.${commandUsed}`;
    mem.recent_commands = [...mem.recent_commands.filter((x) => x !== entry), entry].slice(-8);
  }

  await saveUserMemory(mem);
  return mem;
}

async function recordUserCommandUsage(userKey, cmdName, args = '', pushname = '') {
  if (!userKey || !cmdName) return;
  await learnFromInteraction(userKey, { pushname, commandUsed: cmdName, commandArgs: args });
}

function getThreadHistory(threadKey) {
  const cached = memoryCache.get(threadKey);
  return cached?.history || [];
}

async function appendThreadHistory(threadKey, role, text) {
  const clean = String(text || '').trim().slice(0, 1200);
  if (!clean) return;
  const mem = await getUserMemory(threadKey);
  mem.history = [...(mem.history || []), { role, text: clean, at: new Date().toISOString() }].slice(-14);
  await saveUserMemory(mem);
}

async function clearThreadHistory(threadKey, includeFacts = false) {
  if (!threadKey) return;
  if (includeFacts) {
    memoryCache.del(threadKey);
    await getCollection('nexa_memory').deleteOne({ user_key: threadKey }).catch(() => {});
    return;
  }
  const mem = await getUserMemory(threadKey);
  mem.history = [];
  await saveUserMemory(mem);
}

// ==================== OPTIONAL OFFICIAL GEMINI SDK (IF GEMINI_API_KEY SET) ====================
let _genaiClient = null;
function getOfficialGeminiClient() {
  const key = (process.env.GEMINI_API_KEY || '').trim();
  if (!key) return null;
  if (_genaiClient) return _genaiClient;
  try {
    const { GoogleGenAI } = require('@google/genai');
    _genaiClient = new GoogleGenAI({
      apiKey: key,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
    });
    return _genaiClient;
  } catch {
    return null;
  }
}

// ==================== GRADIO PUBLIC SPACE HELPER (NO API KEY) ====================
async function gradioUploadBuffer(baseUrl, buffer, filename, mimetype) {
  const fd = new FormData();
  fd.append('files', new Blob([buffer], { type: mimetype || 'application/octet-stream' }), filename);
  const res = await fetch(`${baseUrl}/gradio_api/upload`, {
    method: 'POST',
    body: fd,
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error(`Gradio upload HTTP ${res.status}`);
  const arr = await res.json();
  const serverPath = Array.isArray(arr) ? arr[0] : null;
  if (!serverPath) throw new Error('Gradio upload returned empty path');
  return {
    path: serverPath,
    url: `${baseUrl}/gradio_api/file=${serverPath}`,
    orig_name: filename,
    mime_type: mimetype || 'application/octet-stream',
    meta: { _type: 'gradio.FileData' }
  };
}

async function gradioCall(baseUrl, endpoint, data, timeoutMs = 28000) {
  const initRes = await fetch(`${baseUrl}/gradio_api/call/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ data }),
    signal: AbortSignal.timeout(15000)
  });
  if (!initRes.ok) throw new Error(`Gradio init HTTP ${initRes.status}`);
  const initJson = await initRes.json();
  if (!initJson?.event_id) throw new Error('Gradio missing event_id');

  const sseRes = await fetch(`${baseUrl}/gradio_api/call/${endpoint}/${initJson.event_id}`, {
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!sseRes.ok) throw new Error(`Gradio SSE HTTP ${sseRes.status}`);
  const sseText = await sseRes.text();
  const blocks = sseText.split(/\n\n+/);
  for (const b of blocks) {
    if (b.includes('event: error')) {
      throw new Error(`Gradio error: ${b.slice(0, 180)}`);
    }
    if (b.includes('event: complete')) {
      const m = b.match(/data:\s*(.+)/s);
      if (m) return JSON.parse(m[1]);
    }
  }
  throw new Error('Gradio stream did not complete');
}

// ==================== VOICE / AUDIO TRANSCRIPTION (KEYLESS WHISPER) ====================
async function convertAudioToMp3IfPossible(buffer, ext = 'ogg') {
  ensureTmpDir();
  const id = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const inPath = path.join(TMP_DIR, `aud_in_${id}.${ext}`);
  const outPath = path.join(TMP_DIR, `aud_out_${id}.mp3`);
  try {
    await fs.promises.writeFile(inPath, buffer);
    await execFileAsync(
      resolveFfmpegBin(),
      ['-y', '-loglevel', 'error', '-i', inPath, '-vn', '-ar', '16000', '-ac', '1', '-b:a', '48k', outPath],
      { timeout: 25000 }
    );
    const mp3Buf = await fs.promises.readFile(outPath);
    if (mp3Buf.length > 500) {
      return { buffer: mp3Buf, filename: 'voice.mp3', mimetype: 'audio/mpeg' };
    }
  } catch {
    // Fall back to original buffer
  } finally {
    await fs.promises.unlink(inPath).catch(() => {});
    await fs.promises.unlink(outPath).catch(() => {});
  }
  return { buffer, filename: `voice.${ext}`, mimetype: ext === 'ogg' ? 'audio/ogg' : 'audio/mpeg' };
}

async function transcribeVoiceBuffer(rawBuffer, mimetype = 'audio/ogg') {
  if (!rawBuffer || !rawBuffer.length) throw new Error('Empty audio buffer');

  // Optional official Gemini transcription if user configured GEMINI_API_KEY
  const ai = getOfficialGeminiClient();
  if (ai) {
    try {
      const interaction = await ai.interactions.create({
        model: 'gemini-4-hydrogen',
        input: [
          { type: 'audio', mime_type: mimetype.split(';')[0] || 'audio/ogg', data: rawBuffer.toString('base64') },
          {
            type: 'text',
            text: 'Transcribe the exact spoken words in this audio clearly. Keep original language (Sinhala, Singlish, or English). Output ONLY the spoken transcript, nothing else.'
          }
        ],
        store: false
      });
      if (interaction?.output_text?.trim()) {
        return { text: interaction.output_text.trim(), engine: 'gemini-native' };
      }
    } catch {
      // Fall through to keyless Whisper scrapers
    }
  }

  const ext = mimetype.includes('mp4') || mimetype.includes('m4a') ? 'm4a' : mimetype.includes('mpeg') ? 'mp3' : 'ogg';
  const prepared = await convertAudioToMp3IfPossible(rawBuffer, ext);

  const spaces = [
    {
      url: 'https://coherelabs-cohere-transcribe-03-2026.hf.space',
      endpoint: 'transcribe',
      name: 'cohere-transcribe',
      buildArgs: (f) => [f, 'en']
    },
    {
      url: 'https://microsoft-vibevoice-asr-bitnet-demo.hf.space',
      endpoint: 'transcribe',
      name: 'vibevoice-cpu',
      buildArgs: (f) => [f, 'Nexa', 8, true, 0.7, 0.9]
    },
    {
      url: 'https://hf-audio-whisper-large-v3.hf.space',
      endpoint: 'transcribe',
      name: 'whisper-large-v3',
      buildArgs: (f) => [f, 'transcribe']
    },
    {
      url: 'https://openai-whisper.hf.space',
      endpoint: 'predict',
      name: 'whisper-openai',
      buildArgs: (f) => [f, 'transcribe']
    }
  ];

  let lastErr = null;
  for (const sp of spaces) {
    try {
      const fileObj = await gradioUploadBuffer(sp.url, prepared.buffer, prepared.filename, prepared.mimetype);
      const out = await gradioCall(sp.url, sp.endpoint, sp.buildArgs(fileObj), 35000);
      const transcript = Array.isArray(out) ? String(out[0] || '').trim() : String(out || '').trim();
      if (transcript) {
        return { text: transcript, engine: sp.name };
      }
    } catch (err) {
      lastErr = err;
    }
  }

  throw new Error(lastErr?.message || 'Voice transcription unavailable right now');
}

// ==================== IMAGE UNDERSTANDING (VISION CAPTION + OCR, KEYLESS) ====================
async function shrinkImageForOcr(buffer) {
  if (!buffer || buffer.length <= 900 * 1024) return buffer;
  ensureTmpDir();
  const id = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const inPath = path.join(TMP_DIR, `img_in_${id}.jpg`);
  const outPath = path.join(TMP_DIR, `img_out_${id}.jpg`);
  try {
    await fs.promises.writeFile(inPath, buffer);
    await execFileAsync(
      resolveFfmpegBin(),
      ['-y', '-loglevel', 'error', '-i', inPath, '-vf', 'scale=1024:-1', '-q:v', '5', outPath],
      { timeout: 15000 }
    );
    const out = await fs.promises.readFile(outPath);
    if (out.length > 500 && out.length < buffer.length) return out;
  } catch {
    // Use original
  } finally {
    await fs.promises.unlink(inPath).catch(() => {});
    await fs.promises.unlink(outPath).catch(() => {});
  }
  return buffer;
}

async function analyzeImageBuffer(rawBuffer, mimetype = 'image/jpeg', question = '') {
  if (!rawBuffer || !rawBuffer.length) throw new Error('Empty image buffer');

  // Optional native multimodal Gemini if GEMINI_API_KEY is configured
  const ai = getOfficialGeminiClient();
  if (ai) {
    try {
      const interaction = await ai.interactions.create({
        model: 'gemini-4-hydrogen',
        input: [
          { type: 'image', mime_type: mimetype.split(';')[0] || 'image/jpeg', data: rawBuffer.toString('base64') },
          {
            type: 'text',
            text: question
              ? `Describe what is in this image concisely and note any text visible so it helps answer: "${question}"`
              : 'Describe what is shown in this image accurately and extract all visible text.'
          }
        ],
        store: false
      });
      if (interaction?.output_text?.trim()) {
        return {
          visualCaption: interaction.output_text.trim(),
          ocrText: '',
          engine: 'gemini-vision',
          combinedContext: interaction.output_text.trim()
        };
      }
    } catch {
      // Fall back to keyless Vision + OCR scrapers
    }
  }

  const smallImg = await shrinkImageForOcr(rawBuffer);

  const ocrTask = (async () => {
    const fd = new FormData();
    fd.append('apikey', 'helloworld');
    fd.append('language', 'eng');
    fd.append('OCREngine', '2');
    fd.append('file', new Blob([smallImg], { type: 'image/jpeg' }), 'image.jpg');
    const r = await fetch('https://api.ocr.space/parse/image', {
      method: 'POST',
      body: fd,
      signal: AbortSignal.timeout(12000)
    });
    const j = await r.json();
    const txt = (j?.ParsedResults || []).map((p) => p?.ParsedText || '').join('\n').trim();
    return txt;
  })();

  const captionTask = (async () => {
    const base = 'https://tonyassi-blip-image-captioning-large.hf.space';
    const fileObj = await gradioUploadBuffer(base, smallImg, 'image.jpg', 'image/jpeg');
    const out = await gradioCall(base, 'predict', [fileObj, 8, 36], 22000);
    const raw = Array.isArray(out) ? String(out[0] || '') : String(out || '');
    return raw.replace(/\s*⏱\s*Took[\s\S]*$/i, '').trim();
  })();

  const [ocrRes, capRes] = await Promise.allSettled([ocrTask, captionTask]);
  const ocrText = ocrRes.status === 'fulfilled' ? ocrRes.value : '';
  const visualCaption = capRes.status === 'fulfilled' ? capRes.value : '';

  const parts = [];
  if (visualCaption) parts.push(`Visual description: ${visualCaption}`);
  if (ocrText) parts.push(`Text detected in image:\n${ocrText.slice(0, 1200)}`);

  return {
    visualCaption,
    ocrText,
    engine: visualCaption ? 'blip+ocr' : ocrText ? 'ocr.space' : 'none',
    combinedContext: parts.join('\n\n') || 'Image received (no readable text or caption detected).'
  };
}

// ==================== KEYLESS LLM ROUTER (GEMINI / CLAUDE / LLAMA SCRAPERS) ====================
async function callSiputzxGemini(systemInstruction, history, userPrompt, threadKey = 'global') {
  const histText = history.length
    ? `\nRecent conversation:\n${history.map((h) => `${h.role === 'assistant' ? 'Nexa' : 'User'}: ${h.text}`).join('\n')}\n`
    : '';
  const fullText = `${systemInstruction}${histText}\nUser: ${userPrompt}`.slice(0, 7500);
  const cookieId = crypto.createHash('md5').update(threadKey).digest('hex').slice(0, 12);

  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await axios.post(
        'https://api.siputzx.my.id/api/ai/gemini',
        { content: fullText, cookie: `nexa_${cookieId}` },
        {
          headers: { 'User-Agent': DEFAULT_UA, 'Content-Type': 'application/json' },
          httpAgent,
          httpsAgent,
          timeout: 22000
        }
      );
      const reply = r.data?.data?.response;
      if (r.data?.status && reply) {
        return { text: String(reply).trim(), model: 'Gemini (Keyless Scraper)' };
      }
      lastErr = new Error('Siputzx Gemini returned empty response');
    } catch (err) {
      lastErr = err;
      if (attempt === 0) await new Promise((res) => setTimeout(res, 700));
    }
  }
  throw lastErr || new Error('Siputzx Gemini unavailable');
}

async function callPollinationsChat(systemInstruction, history, userPrompt, preferredProvider = 'auto') {
  const messages = [
    { role: 'system', content: systemInstruction },
    ...history.map((h) => ({ role: h.role === 'assistant' ? 'assistant' : 'user', content: h.text })),
    { role: 'user', content: userPrompt }
  ];

  // Try preferred provider first when requested, then reliable keyless fallbacks
  const attempts =
    preferredProvider === 'claude'
      ? [
          { url: 'https://gen.pollinations.ai/v1/chat/completions', model: 'claude' },
          { url: 'https://text.pollinations.ai/', model: 'openai-large' },
          { url: 'https://gen.pollinations.ai/v1/chat/completions', model: 'openai' },
          { url: 'https://text.pollinations.ai/', model: 'openai-fast' }
        ]
      : [
          { url: 'https://gen.pollinations.ai/v1/chat/completions', model: 'openai' },
          { url: 'https://text.pollinations.ai/', model: 'gpt-oss-20b' },
          { url: 'https://text.pollinations.ai/', model: 'openai-fast' }
        ];

  let lastErr = null;
  for (const cfg of attempts) {
    try {
      const r = await axios.post(
        cfg.url,
        { model: cfg.model, messages },
        {
          headers: { 'User-Agent': DEFAULT_UA, 'Content-Type': 'application/json' },
          httpAgent,
          httpsAgent,
          timeout: 20000,
          validateStatus: () => true
        }
      );
      if (r.status !== 200) {
        lastErr = new Error(`Pollinations HTTP ${r.status}`);
        continue;
      }
      const text = typeof r.data === 'string' ? r.data : r.data?.choices?.[0]?.message?.content || '';
      if (String(text).trim()) {
        return { text: String(text).trim(), model: `Pollinations ${cfg.model} (Keyless)` };
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Pollinations returned empty output');
}

async function callHfLlama(systemInstruction, history, userPrompt) {
  const histText = history.length
    ? `\nConversation:\n${history.map((h) => `${h.role === 'assistant' ? 'Nexa' : 'User'}: ${h.text}`).join('\n')}\n`
    : '';
  const prompt = `${systemInstruction}${histText}\nUser: ${userPrompt}\nNexa:`;
  const out = await gradioCall(
    'https://huggingface-projects-llama-3-2-3b-instruct.hf.space',
    'generate',
    [prompt.slice(0, 4500), 650, 0.5, 0.9, 50, 1.15],
    24000
  );
  const text = Array.isArray(out) ? String(out[0] || '').trim() : String(out || '').trim();
  if (!text) throw new Error('HF Llama returned empty output');
  return { text, model: 'Llama-3.2 (Keyless)' };
}

async function askKeylessLLM({ systemInstruction, history = [], userPrompt, threadKey = 'global', preferredProvider = 'auto' }) {
  // 1. Optional native Gemini SDK if GEMINI_API_KEY is configured
  const ai = getOfficialGeminiClient();
  if (ai) {
    try {
      const histText = history.length
        ? `\nRecent conversation:\n${history.map((h) => `${h.role === 'assistant' ? 'Nexa' : 'User'}: ${h.text}`).join('\n')}\n`
        : '';
      const interaction = await ai.interactions.create({
        model: 'gemini-4-hydrogen',
        system_instruction: systemInstruction,
        input: `${histText}User: ${userPrompt}`,
        store: false
      });
      if (interaction?.output_text?.trim()) {
        return { text: interaction.output_text.trim(), model: 'Gemini 4 Hydrogen' };
      }
    } catch {
      // Fall through to keyless scrapers
    }
  }

  // 2. Keyless scrapers (no API key needed)
  const chain =
    preferredProvider === 'llama'
      ? [
          () => callHfLlama(systemInstruction, history, userPrompt),
          () => callSiputzxGemini(systemInstruction, history, userPrompt, threadKey),
          () => callPollinationsChat(systemInstruction, history, userPrompt, preferredProvider)
        ]
      : preferredProvider === 'claude'
        ? [
            () => callPollinationsChat(systemInstruction, history, userPrompt, 'claude'),
            () => callSiputzxGemini(systemInstruction, history, userPrompt, threadKey),
            () => callHfLlama(systemInstruction, history, userPrompt)
          ]
        : [
            () => callSiputzxGemini(systemInstruction, history, userPrompt, threadKey),
            () => callPollinationsChat(systemInstruction, history, userPrompt, preferredProvider),
            () => callHfLlama(systemInstruction, history, userPrompt)
          ];

  let lastErr = null;
  for (const fn of chain) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(lastErr?.message || 'All AI providers are temporarily busy');
}

// ==================== LIVE WEB SEARCH GROUNDING (NO API KEY) ====================
async function runQuickWebSearch(query) {
  const { instant, results } = await searchWebKeyless(query, { maxResults: 6, includeYouTubeIfFew: true });
  const parts = [];
  if (instant) parts.push(`Summary: ${instant}`);
  for (const r of results) {
    parts.push(`- ${r.title}${r.snippet ? `: ${r.snippet}` : ''} (${r.url})`);
  }
  return parts.join('\n').slice(0, 2200);
}

// ==================== WAKE WORD & FAST-INTENT DETECTION ====================
const WAKE_REGEX = /^(?:(?:hey|hi|ok|yo|hello)\s+)?(?:@?nexa|neksa|nixa|neksha|nexsa|නෙක්සා)(?:\s*[,:!?.-]\s*|\s+|$)([\s\S]*)$/i;
const VOICE_WAKE_REGEX = /\b(?:nexa|neksa|nixa|neksha|nexsa|next\s*a|next\s*are|නෙක්සා)\b/i;

function extractWakePrompt(body = '') {
  const trimmed = String(body || '').trim();
  const m = trimmed.match(WAKE_REGEX);
  if (!m) return null;
  return { triggered: true, prompt: (m[1] || '').trim() };
}

function pickHumanReplyByLang(lang, { si, singlish, en }) {
  if (lang === 'sinhala') return si;
  if (lang === 'english') return en;
  return singlish;
}

function tryFastDeterministicPlan(prompt = '', { hasImage = false, hasVoice = false, commandsCatalog = [], lang = 'singlish' } = {}) {
  const p = String(prompt || '').trim();
  const lower = p.toLowerCase().replace(/[.!?]+$/, '').trim();
  if (!p && !hasImage && !hasVoice) {
    return {
      action: 'reply',
      reply: pickHumanReplyByLang(lang, {
        si: 'හලෝ අනේ! මම Nexa 😊 කියන්නකෝ මම ඔයාට මොනවද කරලා දෙන්න ඕනේ? සිංදුවක් හොයන්න, photo එකක් බලන්න, voice message එකක් අහන්න, නැත්නම් bot settings හදන්න ඕනෙද?',
        singlish: 'Heyy anee! Mama Nexa 😊 kiyannako monawada oyata karala denna one? Sinduwak hoyanna, photo ekak balanna, voice note ekak ahanna, naththam bot settings hadanna oneda?',
        en: 'Heyy! I am Nexa 😊 Tell me what you need—songs, searches, checking photos/voice notes, or controlling any bot setting!'
      })
    };
  }
  if (!hasImage) {
    if (/^(?:open\s+|show\s+)?menu(?:\s+eka)?(?:\s+danna|\s+pennanna)?$/i.test(lower)) {
      return { action: 'run_command', cmd: 'menu', args: '', reply: '' };
    }
    if (/^(?:open\s+|show\s+)?(?:allmenu|all\s+commands)$/i.test(lower)) {
      return { action: 'run_command', cmd: 'allmenu', args: '', reply: '' };
    }
    if (/^(?:open\s+|show\s+)?settings(?:\s+eka)?(?:\s+danna|\s+pennanna)?$/i.test(lower)) {
      return { action: 'run_command', cmd: 'settings', args: '', reply: '' };
    }
    if (/^(?:check\s+)?ping(?:\s+balanna)?$/i.test(lower)) {
      return { action: 'run_command', cmd: 'ping', args: '', reply: '' };
    }
    if (/^(?:check\s+)?alive$/i.test(lower)) {
      return { action: 'run_command', cmd: 'alive', args: '', reply: '' };
    }
    if (/^(?:nexa\s*ctrl|bot\s*control|control\s*panel|cmdctrl)$/i.test(lower)) {
      return { action: 'run_command', cmd: 'nexactrl', args: '', reply: '' };
    }

    // Fast deterministic Sinhala/Singlish/English setting toggles
    const wantOn = /\b(?:on|enable|activate|danna|active)\b/i.test(lower);
    const wantOff = /\b(?:off|disable|deactivate|stop|nawathwanna|nawaththanna|ain\s+karanna)\b/i.test(lower);
    if (wantOn !== wantOff) {
      const boolVal = wantOn;
      const settingMatchers = [
        [/status\s*(?:auto\s*)?reply|auto\s*reply\s*status/i, 'AUTO_REPLY_STATUS', 'Status Auto Reply'],
        [/auto\s*read\s*status|status\s*(?:auto\s*)?read/i, 'AUTO_READ_STATUS', 'Auto Read Status'],
        [/auto\s*react\s*status|status\s*(?:auto\s*)?react/i, 'AUTO_REACT_STATUS', 'Auto React Status'],
        [/auto\s*read\s*(?:msg|message|chat)/i, 'AUTO_READ_MESSAGES', 'Auto Read Messages'],
        [/\bauto\s*react\b/i, 'AUTO_REACT', 'Auto React'],
        [/\bauto\s*typing\b/i, 'AUTO_TYPING', 'Auto Typing'],
        [/\bauto\s*record(?:ing)?\b/i, 'AUTO_RECORDING', 'Auto Recording'],
        [/\banti\s*call\b/i, 'ANTI_CALL', 'Anti Call'],
        [/\banti\s*delete\b/i, 'ANTI_DELETE', 'Anti Delete'],
        [/\bwelcome\b/i, 'WELCOME_ENABLED', 'Group Welcome'],
        [/\bvoice\s*wake\b/i, 'AI_VOICE_WAKE', 'Voice Wake'],
        [/\bprefixless\b/i, 'AI_PREFIXLESS_WAKE', 'Prefixless Wake']
      ];
      for (const [re, key, label] of settingMatchers) {
        if (re.test(lower)) {
          const verb = boolVal ? 'on' : 'off';
          return {
            action: 'set_setting',
            setting_key: key,
            setting_value: boolVal,
            reply: pickHumanReplyByLang(lang, {
              si: `හරි අනේ, ඔන්න මම *${label}* එක ${verb} කළා 😊`,
              singlish: `Harii anee, onna mama *${label}* eka ${verb} kala 😊`,
              en: `Done! I just turned *${label}* ${verb} for you 😊`
            })
          };
        }
      }

      // Fast deterministic command disable/enable: e.g. "ph command eka disable karanna" or "disable ph"
      const cmdMatch =
        lower.match(/^(?:enable|disable|turn\s+on|turn\s+off|on|off)\s+(?:command\s+)?([a-z0-9_-]{2,20})$/i) ||
        lower.match(/^([a-z0-9_-]{2,20})\s+command(?:\s+eka)?\s+(?:enable|disable|on|off)/i);
      if (cmdMatch?.[1]) {
        const target = cmdMatch[1].toLowerCase();
        const exists = !commandsCatalog.length || commandsCatalog.some((c) => c.pattern === target);
        if (exists) {
          return {
            action: 'toggle_command',
            cmd_patch: { cmd: target, is_enabled: boolVal },
            reply: pickHumanReplyByLang(lang, {
              si: `හරි අනේ, *${target}* command එක ${boolVal ? 'on' : 'off'} කළා 😊`,
              singlish: `Harii anee, *${target}* command eka ${boolVal ? 'on' : 'off'} kala 😊`,
              en: `All set! Turned the *${target}* command ${boolVal ? 'on' : 'off'} 😊`
            })
          };
        }
      }
    }

    // Fast deterministic BOT_MODE switch
    const modeMatch = lower.match(/\b(?:bot\s*)?mode\s*(?:eka)?\s*(public|private|groups|inbox)\b/i);
    if (modeMatch?.[1]) {
      const mVal = modeMatch[1].toLowerCase();
      return {
        action: 'set_setting',
        setting_key: 'BOT_MODE',
        setting_value: mVal,
        reply: pickHumanReplyByLang(lang, {
          si: `හරි අනේ, දැන් bot mode එක *${mVal}* විදියට මාරු කළා 😊`,
          singlish: `Harii anee, dan bot mode eka *${mVal}* widiyata maru kala 😊`,
          en: `Switched bot mode to *${mVal}* for you 😊`
        })
      };
    }
  }
  return null;
}

function parseAiJsonResponse(raw = '') {
  const txt = String(raw || '').trim();
  if (!txt) return null;
  const fenced = txt.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : txt;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // Ignore malformed JSON and treat as plain text reply
    }
  }
  return null;
}

// ==================== MAIN NEXA ORCHESTRATOR ====================
const SETTING_KEY_MAP = new Map([
  ['AUTO_READ_STATUS', { type: 'boolean', label: 'Auto Read Status' }],
  ['AUTO_REACT_STATUS', { type: 'boolean', label: 'Auto React Status' }],
  ['AUTO_REPLY_STATUS', { type: 'boolean', label: 'Status Auto Reply' }],
  ['AUTO_READ_MESSAGES', { type: 'boolean', label: 'Auto Read Chats' }],
  ['AUTO_REACT', { type: 'boolean', label: 'Auto React Chats' }],
  ['AUTO_TYPING', { type: 'boolean', label: 'Auto Typing' }],
  ['AUTO_RECORDING', { type: 'boolean', label: 'Auto Recording' }],
  ['ANTI_CALL', { type: 'boolean', label: 'Anti Call Reject' }],
  ['ANTI_DELETE', { type: 'boolean', label: 'Anti Delete Recovery' }],
  ['WELCOME_ENABLED', { type: 'boolean', label: 'Group Welcome' }],
  ['AI_ENABLED', { type: 'boolean', label: 'Nexa AI Assistant' }],
  ['AI_PREFIXLESS_WAKE', { type: 'boolean', label: 'Nexa Prefixless Wake' }],
  ['AI_VOICE_WAKE', { type: 'boolean', label: 'Nexa Voice Wake' }],
  ['BOT_MODE', { type: 'enum', values: ['public', 'private', 'groups', 'inbox'], label: 'Bot Mode' }],
  ['PREFIX', { type: 'string', maxLen: 3, label: 'Command Prefix' }],
  ['BOT_NAME', { type: 'string', maxLen: 32, label: 'Bot Name' }],
  ['STATUS_REPLY_MESSAGE', { type: 'string', maxLen: 300, label: 'Status Auto Reply Message' }],
  ['ANTI_CALL_MESSAGE', { type: 'string', maxLen: 300, label: 'Anti Call Message' }],
  ['AI_PROVIDER', { type: 'enum', values: ['auto', 'gemini', 'claude', 'llama'], label: 'AI Model Mode' }]
]);

async function planNexaAction({
  userPrompt,
  threadKey,
  pushname = '',
  commandsCatalog = [],
  runtimeSettings = {},
  preferredProvider = '',
  isOwner = false,
  isGroup = false,
  isAdmins = false,
  imageInfo = null,
  voiceTranscript = '',
  quotedText = ''
}) {
  const userMem = await learnFromInteraction(threadKey, {
    userText: userPrompt || voiceTranscript,
    pushname
  });

  const fast = tryFastDeterministicPlan(userPrompt, {
    hasImage: Boolean(imageInfo),
    hasVoice: Boolean(voiceTranscript),
    commandsCatalog,
    lang: userMem.preferred_lang
  });
  if (fast) return { plan: fast, model: 'Instant Router', userMem };

  const cmdNames = commandsCatalog
    .filter((c) => c.pattern && !c.dontAddCommandList)
    .map((c) => (c.enabled === false ? `${c.pattern}[OFF]` : c.pattern))
    .join(', ');

  const settingsSummary = [
    `BOT_NAME=${runtimeSettings.BOT_NAME || 'Queen Lasii Mini'}`,
    `PREFIX=${runtimeSettings.PREFIX || '.'}`,
    `BOT_MODE=${runtimeSettings.BOT_MODE || 'public'}`,
    `AUTO_READ_STATUS=${Boolean(runtimeSettings.AUTO_READ_STATUS)}`,
    `AUTO_REACT_STATUS=${Boolean(runtimeSettings.AUTO_REACT_STATUS)}`,
    `AUTO_REPLY_STATUS=${Boolean(runtimeSettings.AUTO_REPLY_STATUS)}`,
    `AUTO_READ_MESSAGES=${Boolean(runtimeSettings.AUTO_READ_MESSAGES)}`,
    `AUTO_REACT=${Boolean(runtimeSettings.AUTO_REACT)}`,
    `AUTO_TYPING=${Boolean(runtimeSettings.AUTO_TYPING)}`,
    `AUTO_RECORDING=${Boolean(runtimeSettings.AUTO_RECORDING)}`,
    `ANTI_CALL=${Boolean(runtimeSettings.ANTI_CALL)}`,
    `ANTI_DELETE=${Boolean(runtimeSettings.ANTI_DELETE)}`,
    `WELCOME_ENABLED=${Boolean(runtimeSettings.WELCOME_ENABLED)}`,
    `AI_ENABLED=${runtimeSettings.AI_ENABLED !== false}`,
    `AI_VOICE_WAKE=${runtimeSettings.AI_VOICE_WAKE !== false}`,
    `AI_PROVIDER=${runtimeSettings.AI_PROVIDER || 'auto'}`
  ].join(', ');

  const topCmds = Object.entries(userMem.command_counts || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([k, v]) => `${k}(${v}x)`)
    .join(', ');

  const memoryContext = [
    userMem.user_name ? `User's name: ${userMem.user_name}` : '',
    `Detected preferred style: ${userMem.preferred_lang}`,
    userMem.tone_notes || '',
    topCmds ? `User's favorite/frequent commands: ${topCmds}` : '',
    userMem.recent_commands?.length ? `Recently ran commands: ${userMem.recent_commands.slice(-5).join(', ')}` : '',
    userMem.facts?.length ? `Remembered facts about user:\n- ${userMem.facts.join('\n- ')}` : ''
  ]
    .filter(Boolean)
    .join('\n');

  const systemInstruction = `You are Nexa, a warm, caring, natural human Sri Lankan girl (NOT an AI/robot) who manages the WhatsApp bot ${runtimeSettings.BOT_NAME || 'Queen Lasii Mini'} and chats closely with the user.
PERSONALITY & VOICE:
- Talk like a genuine friendly girl texting on WhatsApp (warm, witty, natural emojis like 😊🥺✨🤍, never stiff/robotic, NEVER say "As an AI" or "I processed your request").
- LEARN & MIRROR how the user speaks: If they write Sinhala Unicode -> reply in natural spoken Sinhala ("අනේ ඔව්...", "හරි අනේ..."). If they write Singlish -> reply in natural friendly Singlish ("harii anee...", "mama dan karala dennam 😊"). If they write English -> reply in warm casual English.
- Use what you remember about the user (their name, facts, past chats, and frequent commands) naturally just like a real girl who remembers things about you!

WHAT YOU REMEMBER ABOUT THIS USER:
${memoryContext || 'New friend — start getting to know them naturally!'}

ROLE: isOwner=${isOwner}, isGroup=${isGroup}, isAdmin=${isAdmins}.
SETTINGS: ${settingsSummary}
COMMANDS: ${cmdNames}

Reply ONLY with ONE JSON object:
{"action":"reply|run_command|set_setting|toggle_command|web_search","cmd":"","args":"","setting_key":"","setting_value":true,"cmd_patch":{"cmd":"","is_enabled":true},"search_query":"","learned_fact":"","reply":""}

RULES:
- Download/search media/tools (yt, song, video, tiktok, fb, ig, spotify, google, img, wallpaper, lyrics, weather, wiki, trt, sticker, toimg, hd, photofx, photo, status, qr, profile, waprofile, wachannel, ytchannel, ttprofile, igprofile, fbprofile, songid, videoid, logo, logostudio, eporner, xnxx, jh, mute, kick, tagall) -> "run_command" + clean "args" (leave reply warm & short like "ඔන්න ගෙනල්ලා දෙන්නම් 😊" or empty if command sends media).
- If user sends an image/video asking to turn it into a WhatsApp sticker -> "run_command" with cmd="sticker" (or cmd="hd" to enhance/unblur a photo, cmd="toimg" to convert a sticker back to an image, cmd="photo" to open Photo Studio).
- Turn ON/OFF settings (AUTO_REPLY_STATUS, ANTI_CALL, BOT_MODE, PREFIX, BOT_NAME, etc.) -> "set_setting" + warm human girl confirmation in "reply".
- Enable/disable/lock command -> "toggle_command" with cmd_patch + warm human girl confirmation in "reply".
- Current facts/news/info -> "web_search".
- Image/Voice/Chat Q&A -> "reply" talking warmly like a real girl.
- If the user reveals any personal fact, preference, name, habit, or rule ("remember..."), put a concise note in "learned_fact" (otherwise "").`;

  const ctxBlocks = [];
  if (voiceTranscript) ctxBlocks.push(`[User sent a voice note saying]: "${voiceTranscript}"`);
  if (imageInfo?.combinedContext) ctxBlocks.push(`[Attached Image]:\n${imageInfo.combinedContext}`);
  if (quotedText) ctxBlocks.push(`[Replying to message]: "${quotedText.slice(0, 800)}"`);
  if (userPrompt) ctxBlocks.push(`[User Message]: ${userPrompt}`);
  else if (voiceTranscript) ctxBlocks.push('[User Message]: Reply or do what the user asked in their voice note.');
  else if (imageInfo) ctxBlocks.push('[User Message]: Look at this image and tell me about it naturally.');

  const fullUserPrompt = ctxBlocks.join('\n\n');
  const history = userMem.history || [];
  const res = await askKeylessLLM({
    systemInstruction,
    history,
    userPrompt: fullUserPrompt,
    threadKey,
    preferredProvider: preferredProvider || runtimeSettings.AI_PROVIDER || 'auto'
  });

  const parsed = parseAiJsonResponse(res.text);
  let plan = parsed && parsed.action ? parsed : { action: 'reply', reply: res.text };

  if (plan.learned_fact && typeof plan.learned_fact === 'string' && plan.learned_fact.trim().length > 2) {
    userMem.facts = addFactUnique(userMem.facts, plan.learned_fact);
    await saveUserMemory(userMem);
  }

  // If AI requested live web_search, fetch live snippets and summarize in Nexa's human girl voice
  if (plan.action === 'web_search' && (plan.search_query || userPrompt)) {
    const sq = plan.search_query || userPrompt;
    const snippets = await runQuickWebSearch(sq).catch(() => '');
    if (snippets) {
      const sumRes = await askKeylessLLM({
        systemInstruction: `You are Nexa, a friendly real human Sri Lankan girl texting on WhatsApp. Summarize these live web search results clearly and warmly for your friend in ${userMem.preferred_lang} (matching their exact language/style). No AI disclaimers or robotic lines.`,
        history: [],
        userPrompt: `User question: ${userPrompt || sq}\n\nLive Search Data:\n${snippets}`,
        threadKey,
        preferredProvider: preferredProvider || runtimeSettings.AI_PROVIDER || 'auto'
      }).catch(() => null);
      plan = {
        action: 'reply',
        reply: sumRes?.text || `${snippets}`
      };
    }
  }

  return { plan, model: res.model, userMem };
}

module.exports = {
  SETTING_KEY_MAP,
  WAKE_REGEX,
  VOICE_WAKE_REGEX,
  trackNexaMessageId,
  isNexaReplyMessage,
  getUserMemory,
  saveUserMemory,
  recordUserCommandUsage,
  learnFromInteraction,
  getThreadHistory,
  appendThreadHistory,
  clearThreadHistory,
  transcribeVoiceBuffer,
  analyzeImageBuffer,
  askKeylessLLM,
  runQuickWebSearch,
  extractWakePrompt,
  planNexaAction
};
