'use strict';
require('./licenseGuard').guardFile('bot/lib/logoGenerator.js');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const axios = require('axios');
const { DEFAULT_UA, TMP_DIR, ensureTmpDir, httpAgent, httpsAgent, resolveFfmpegBin } = require('./mediaDelivery');

const execFileAsync = promisify(execFile);

const LOGO_STYLES = {
  esports: {
    label: 'Esports Mascot',
    aiPrompt: 'fierce modern esports gaming mascot logo emblem, sharp clean vector illustration, bold outlines, centered composition, dark obsidian background, symmetric badge',
    c0: '#090d16',
    c1: '#1e1b4b',
    c2: '#ef4444',
    accent: '&H004444EF&', // BGR for ASS: red #ef4444
    outline: '&H001E1B4B&',
    text: '&H00FFFFFF&',
    shape: 'shield'
  },
  cyber: {
    label: 'Cyber Neon',
    aiPrompt: 'futuristic cyberpunk tech logo icon, glowing neon cyan and electric purple geometric emblem, sleek metallic edges, dark carbon background, vector studio quality',
    c0: '#030712',
    c1: '#0f172a',
    c2: '#06b6d4',
    accent: '&H00D4B606&', // cyan #06b6d4
    outline: '&H00F65C8B&', // purple #8b5cf6
    text: '&H00FFFFFF&',
    shape: 'hex'
  },
  minimal: {
    label: 'Minimalist Pro',
    aiPrompt: 'ultra clean minimalist geometric vector logo mark, modern flat brand identity, crisp symmetry, high contrast dark slate background, timeless startup aesthetic',
    c0: '#0a0a0b',
    c1: '#18181b',
    c2: '#3f3f46',
    accent: '&H00FAFAFA&',
    outline: '&H0052525B&',
    text: '&H00FFFFFF&',
    shape: 'circle'
  },
  luxury: {
    label: 'Gold Luxury',
    aiPrompt: 'luxury royal 24k gold emblem logo, metallic gold leaf crest on matte black background, elegant premium jewelry brand mark, studio lighting, vector crispness',
    c0: '#070604',
    c1: '#1c1508',
    c2: '#ca8a04',
    accent: '&H0037AFD4&', // gold #d4af37
    outline: '&H00084A71&',
    text: '&H00D0F3FF&',
    shape: 'diamond'
  },
  neon: {
    label: 'Synth Neon',
    aiPrompt: 'glowing neon sign logo badge, vibrant magenta and electric blue light tubes, dark brick wall night vibe, sharp vector typography badge',
    c0: '#090214',
    c1: '#2e0854',
    c2: '#ec4899',
    accent: '&H009948EC&', // pink #ec4899
    outline: '&H00FFCC00&', // cyan glow
    text: '&H00FFFFFF&',
    shape: 'circle'
  },
  anime: {
    label: 'Anime Studio',
    aiPrompt: 'crisp Japanese anime studio emblem logo, sleek cel-shaded vector badge, glowing sakura and cyber katana motif, dark indigo sky background, centered clean design',
    c0: '#0b0a1c',
    c1: '#311042',
    c2: '#f472b6',
    accent: '&H00B672F4&',
    outline: '&H00A538FF&',
    text: '&H00FFFFFF&',
    shape: 'shield'
  },
  '3d': {
    label: '3D Chrome',
    aiPrompt: 'sleek 3D metallic chrome and glassmorphism brand logo icon, studio rim lighting, clean dark studio background, ultra sharp product render',
    c0: '#020617',
    c1: '#0f172a',
    c2: '#38bdf8',
    accent: '&H00F8BD38&',
    outline: '&H0094A3B8&',
    text: '&H00FFFFFF&',
    shape: 'hex'
  },
  vintage: {
    label: 'Vintage Crest',
    aiPrompt: 'classic vintage retro badge logo, handcrafted emblem stamp, warm cream and copper tones on deep charcoal background, crisp vector heraldry',
    c0: '#14110f',
    c1: '#292018',
    c2: '#d97706',
    accent: '&H000677D9&',
    outline: '&H002D4B6E&',
    text: '&H00DCEDFA&',
    shape: 'circle'
  }
};

const NAMED_COLORS = {
  red: '#ef4444',
  crimson: '#dc2626',
  blue: '#3b82f6',
  cyan: '#06b6d4',
  aqua: '#22d3ee',
  green: '#22c55e',
  emerald: '#10b981',
  gold: '#eab308',
  yellow: '#facc15',
  orange: '#f97316',
  purple: '#a855f7',
  violet: '#8b5cf6',
  pink: '#ec4899',
  magenta: '#d946ef',
  white: '#f8fafc',
  silver: '#94a3b8',
  black: '#09090b'
};

function hexToAssBgr(hex = '#06b6d4') {
  const clean = String(hex).replace('#', '').trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return '&H00D4B606&';
  const r = clean.slice(0, 2).toUpperCase();
  const g = clean.slice(2, 4).toUpperCase();
  const b = clean.slice(4, 6).toUpperCase();
  return `&H00${b}${g}${r}&`;
}

function resolveColorHex(colorInput = '') {
  const raw = String(colorInput || '').trim().toLowerCase();
  const hexM = raw.match(/#[0-9a-f]{6}\b/i);
  if (hexM) return hexM[0];
  for (const [name, hex] of Object.entries(NAMED_COLORS)) {
    if (new RegExp(`\\b${name}\\b`, 'i').test(raw)) return hex;
  }
  return '';
}

function parseLogoRequest(rawInput = '') {
  let text = String(rawInput || '').trim();
  let style = '';
  let color = '';
  let sub = '';
  let forceStudio = false;
  let forceAi = false;
  let asSticker = false;

  if (/(?:^|\s)--studio(?=\s|$)/i.test(text)) {
    forceStudio = true;
    text = text.replace(/(?:^|\s)--studio(?=\s|$)/gi, ' ');
  }
  if (/(?:^|\s)--ai(?=\s|$)/i.test(text)) {
    forceAi = true;
    text = text.replace(/(?:^|\s)--ai(?=\s|$)/gi, ' ');
  }
  if (/(?:^|\s)--(?:sticker|st|webp)(?=\s|$)/i.test(text)) {
    asSticker = true;
    text = text.replace(/(?:^|\s)--(?:sticker|st|webp)(?=\s|$)/gi, ' ');
  }

  const styleM = text.match(/(?:^|\s)--style\s+([a-z0-9_-]+)/i);
  if (styleM) {
    style = styleM[1].toLowerCase();
    text = text.replace(styleM[0], ' ');
  }

  const colorM = text.match(/(?:^|\s)--color\s+([^\-|]+?)(?=\s--|\s*\||$)/i);
  if (colorM) {
    color = colorM[1].trim();
    text = text.replace(colorM[0], ' ');
  }

  const subM = text.match(/(?:^|\s)--sub\s+([^-|]+?)(?=\s--|\s*\||$)/i);
  if (subM) {
    sub = subM[1].trim();
    text = text.replace(subM[0], ' ');
  }

  text = text.replace(/\s+/g, ' ').trim();

  // Support pipe syntax: "Brand Name | Tagline or Style details"
  if (text.includes('|')) {
    const parts = text.split('|').map((s) => s.trim()).filter(Boolean);
    text = parts[0] || '';
    if (!sub && parts[1]) sub = parts[1];
    if (!style && parts[2] && LOGO_STYLES[parts[2].toLowerCase()]) {
      style = parts[2].toLowerCase();
    }
  }

  if (!style || !LOGO_STYLES[style]) {
    // Infer style from keywords if user wrote natural prompt
    const lower = `${text} ${sub}`.toLowerCase();
    if (/cyber|tech|bot|ai|hacker|code/.test(lower)) style = 'cyber';
    else if (/gaming|esport|wolf|dragon|clan|ff|pubg|valorant/.test(lower)) style = 'esports';
    else if (/gold|royal|lux|vip|crown|king/.test(lower)) style = 'luxury';
    else if (/anime|otaku|waifu|sakura|ninja/.test(lower)) style = 'anime';
    else if (/neon|synth|glow/.test(lower)) style = 'neon';
    else if (/3d|chrome|glass/.test(lower)) style = '3d';
    else if (/vintage|retro|cafe|coffee|classic/.test(lower)) style = 'vintage';
    else style = 'minimal';
  }

  return {
    brand: text.slice(0, 48).trim(),
    sub: sub.slice(0, 60).trim(),
    style,
    color: color.slice(0, 40).trim(),
    forceStudio,
    forceAi,
    asSticker
  };
}

function escapeAssText(str = '') {
  return String(str || '')
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\r?\n/g, '\\N');
}

function pickStudioFont(text = '') {
  if (/[\u0D80-\u0DFF]/.test(text)) {
    return 'Noto Sans Sinhala';
  }
  return 'DejaVu Sans';
}

function buildEmblemDrawing(shape = 'shield') {
  // Coordinates centered around (512, 330) inside 1024x1024 canvas
  if (shape === 'circle') {
    return 'm 512 145 b 616 145 697 226 697 330 b 697 434 616 515 512 515 b 408 515 327 434 327 330 b 327 226 408 145 512 145';
  }
  if (shape === 'diamond') {
    return 'm 512 135 l 705 330 l 512 525 l 319 330 l 512 135';
  }
  if (shape === 'hex') {
    return 'm 512 140 l 680 235 l 680 425 l 512 520 l 344 425 l 344 235 l 512 140';
  }
  // Shield
  return 'm 336 168 l 688 168 l 688 365 b 688 460 588 512 512 536 b 436 512 336 460 336 365 l 336 168';
}

function buildOuterRingDrawing() {
  // Decorative outer ring centered at (512, 330), r=215
  return 'm 512 115 b 631 115 727 211 727 330 b 727 449 631 545 512 545 b 393 545 297 449 297 330 b 297 211 393 115 512 115';
}

async function renderStudioLogoPng({ brand, sub = '', style = 'cyber', color = '' }) {
  ensureTmpDir();
  const preset = LOGO_STYLES[style] || LOGO_STYLES.cyber;
  const customHex = resolveColorHex(color);
  const c2 = customHex || preset.c2;
  const accentAss = customHex ? hexToAssBgr(customHex) : preset.accent;

  const cleanBrand = String(brand || 'QUEEN LASII MINI').trim();
  const words = cleanBrand.split(/\s+/).filter(Boolean);
  const monogram =
    words.length >= 2
      ? `${words[0][0] || ''}${words[1][0] || ''}`.toUpperCase()
      : cleanBrand.slice(0, 2).toUpperCase();

  const titleFont = pickStudioFont(cleanBrand);
  const subFont = pickStudioFont(sub);
  const titleSize = cleanBrand.length > 14 ? 76 : cleanBrand.length > 9 ? 94 : 112;
  const shapePath = buildEmblemDrawing(preset.shape);
  const ringPath = buildOuterRingDrawing();

  const assPath = path.join(TMP_DIR, `logo_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.ass`);
  const outPath = path.join(TMP_DIR, `logo_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.png`);

  const assContent = `[Script Info]
ScriptType: v4.00+
PlayResX: 1024
PlayResY: 1024

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: OuterRing,DejaVu Sans,20,&HFA000000&,&H00000000&,${accentAss},&H00000000&,0,0,0,0,100,100,0,0,1,3,0,7,0,0,0,1
Style: FrameCorners,DejaVu Sans,20,${accentAss},&H00000000&,${accentAss},&H00000000&,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1
Style: BadgeFill,DejaVu Sans,20,&HAA0D1119&,&H00000000&,${accentAss},&H90000000&,0,0,0,0,100,100,0,0,1,7,10,7,0,0,0,1
Style: Monogram,DejaVu Sans,136,${preset.text},&H00000000&,${accentAss},&H80000000&,-1,0,0,0,100,100,6,0,1,4,4,5,0,0,0,1
Style: Brand,${titleFont},${titleSize},${preset.text},&H00000000&,${preset.outline},&H90000000&,-1,0,0,0,100,100,6,0,1,5,6,5,40,40,0,1
Style: Sub,${subFont},36,${accentAss},&H00000000&,&H00000000&,&H80000000&,-1,0,0,0,100,100,8,0,1,2,2,5,60,60,0,1
Style: Divider,DejaVu Sans,20,${accentAss},&H00000000&,${accentAss},&H00000000&,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,OuterRing,,0,0,0,,{\\pos(0,0)\\p1}${ringPath}{\\p0}
Dialogue: 0,0:00:00.00,0:00:01.00,FrameCorners,,0,0,0,,{\\pos(0,0)\\p1}m 64 64 l 150 64 l 150 72 l 72 72 l 72 150 l 64 150 m 960 64 l 874 64 l 874 72 l 952 72 l 952 150 l 960 150 m 64 960 l 150 960 l 150 952 l 72 952 l 72 874 l 64 874 m 960 960 l 874 960 l 874 952 l 952 952 l 952 874 l 960 874{\\p0}
Dialogue: 1,0:00:00.00,0:00:01.00,BadgeFill,,0,0,0,,{\\pos(0,0)\\p1}${shapePath}{\\p0}
Dialogue: 2,0:00:00.00,0:00:01.00,Monogram,,0,0,0,,{\\pos(512,332)}${escapeAssText(monogram)}
Dialogue: 3,0:00:00.00,0:00:01.00,Divider,,0,0,0,,{\\pos(0,0)\\p1}m 300 600 l 724 600 l 724 606 l 300 606{\\p0}
Dialogue: 4,0:00:00.00,0:00:01.00,Brand,,0,0,0,,{\\pos(512,700)}${escapeAssText(cleanBrand.toUpperCase())}
${sub ? `Dialogue: 5,0:00:00.00,0:00:01.00,Sub,,0,0,0,,{\\pos(512,805)}${escapeAssText(sub.toUpperCase())}` : ''}
`;

  const ff = resolveFfmpegBin();
  const safeAss = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');
  await fs.promises.writeFile(assPath, assContent, 'utf8');

  try {
    await execFileAsync(
      ff,
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        `gradients=s=1024x1024:c0=${preset.c0}:c1=${preset.c1}:c2=${c2}:type=radial`,
        '-vf',
        `ass=${safeAss}`,
        '-frames:v',
        '1',
        outPath
      ],
      { timeout: 15000 }
    );
    const buffer = await fs.promises.readFile(outPath);
    return { buffer, mime: 'image/png', engine: 'Queen Lasii Mini Vector Engine' };
  } finally {
    await fs.promises.unlink(assPath).catch(() => {});
    await fs.promises.unlink(outPath).catch(() => {});
  }
}

async function convertBufferToPng(rawBuffer, extHint = 'webp') {
  ensureTmpDir();
  const id = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const inPath = path.join(TMP_DIR, `img_in_${id}.${extHint}`);
  const outPath = path.join(TMP_DIR, `img_out_${id}.png`);
  try {
    await fs.promises.writeFile(inPath, rawBuffer);
    await execFileAsync(resolveFfmpegBin(), ['-y', '-loglevel', 'error', '-i', inPath, outPath], {
      timeout: 15000
    });
    return await fs.promises.readFile(outPath);
  } finally {
    await fs.promises.unlink(inPath).catch(() => {});
    await fs.promises.unlink(outPath).catch(() => {});
  }
}

async function convertImageToStickerWebp(imgBuffer, extHint = 'png') {
  ensureTmpDir();
  const id = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const inPath = path.join(TMP_DIR, `stk_in_${id}.${extHint}`);
  const outPath = path.join(TMP_DIR, `stk_out_${id}.webp`);
  try {
    await fs.promises.writeFile(inPath, imgBuffer);
    await execFileAsync(
      resolveFfmpegBin(),
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        inPath,
        '-vf',
        'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
        '-vcodec',
        'libwebp',
        '-lossless',
        '0',
        '-q:v',
        '80',
        outPath
      ],
      { timeout: 15000 }
    );
    return await fs.promises.readFile(outPath);
  } finally {
    await fs.promises.unlink(inPath).catch(() => {});
    await fs.promises.unlink(outPath).catch(() => {});
  }
}

function buildAiLogoPrompt({ brand, sub, style, color }) {
  const preset = LOGO_STYLES[style] || LOGO_STYLES.minimal;
  const parts = [
    `Professional graphic design brand logo for "${brand}"`,
    sub ? `incorporating theme "${sub}"` : '',
    preset.aiPrompt,
    color ? `color palette: ${color}` : '',
    'centered square logo icon, no watermarks, no mockup frame, crisp clean vector edges, 4k graphic design'
  ];
  return parts.filter(Boolean).join(', ');
}

async function generateViaFluxSpace(prompt) {
  const base = 'https://black-forest-labs-flux-1-schnell.hf.space';
  const seed = Math.floor(Math.random() * 999999999);
  const init = await axios.post(
    `${base}/gradio_api/call/infer`,
    { data: [prompt, seed, true, 512, 512, 4] },
    { headers: { 'User-Agent': DEFAULT_UA }, httpAgent, httpsAgent, timeout: 15000 }
  );
  const eventId = init.data?.event_id;
  if (!eventId) throw new Error('Flux Space missing event_id');

  const sse = await axios.get(`${base}/gradio_api/call/infer/${eventId}`, {
    headers: { 'User-Agent': DEFAULT_UA },
    httpAgent,
    httpsAgent,
    timeout: 32000,
    responseType: 'text'
  });

  const blocks = String(sse.data || '').split(/\n\n+/);
  for (const b of blocks) {
    if (b.includes('event: complete')) {
      const m = b.match(/data:\s*(.+)/s);
      if (m) {
        const parsed = JSON.parse(m[1]);
        const fileUrl = parsed?.[0]?.url;
        if (fileUrl) {
          const imgRes = await axios.get(fileUrl, {
            responseType: 'arraybuffer',
            headers: { 'User-Agent': DEFAULT_UA },
            httpAgent,
            httpsAgent,
            timeout: 15000
          });
          const rawBuf = Buffer.from(imgRes.data);
          const pngBuf = await convertBufferToPng(rawBuf, 'webp').catch(() => rawBuf);
          return { buffer: pngBuf, mime: 'image/png', engine: 'FLUX.1-Schnell (Keyless AI)' };
        }
      }
    }
  }
  throw new Error('Flux Space did not return an image');
}

async function generateViaMidjourneySpace(prompt, style = 'minimal') {
  const base = 'https://mukaist-midjourney.hf.space';
  const mjStyle = style === 'anime' ? 'Anime' : style === '3d' ? '3D Model' : '(No style)';
  const init = await axios.post(
    `${base}/gradio_api/call/run`,
    { data: [prompt, 'blurry, low quality, deformed, watermark', true, mjStyle, 0, 1024, 1024, 6, true] },
    { headers: { 'User-Agent': DEFAULT_UA }, httpAgent, httpsAgent, timeout: 15000 }
  );
  const eventId = init.data?.event_id;
  if (!eventId) throw new Error('MJ Space missing event_id');

  const sse = await axios.get(`${base}/gradio_api/call/run/${eventId}`, {
    headers: { 'User-Agent': DEFAULT_UA },
    httpAgent,
    httpsAgent,
    timeout: 32000,
    responseType: 'text'
  });

  const blocks = String(sse.data || '').split(/\n\n+/);
  for (const b of blocks) {
    if (b.includes('event: complete')) {
      const m = b.match(/data:\s*(.+)/s);
      if (m) {
        const parsed = JSON.parse(m[1]);
        const item = Array.isArray(parsed?.[0]) ? parsed[0][0] : parsed?.[0];
        const fileUrl = item?.image?.url || item?.url;
        if (fileUrl) {
          const imgRes = await axios.get(fileUrl, {
            responseType: 'arraybuffer',
            headers: { 'User-Agent': DEFAULT_UA },
            httpAgent,
            httpsAgent,
            timeout: 15000
          });
          const rawBuf = Buffer.from(imgRes.data);
          const pngBuf = await convertBufferToPng(rawBuf, 'webp').catch(() => rawBuf);
          return { buffer: pngBuf, mime: 'image/png', engine: 'Midjourney HF (Keyless AI)' };
        }
      }
    }
  }
  throw new Error('Midjourney Space did not return an image');
}

async function generateViaPollinations(prompt) {
  const seed = Math.floor(Math.random() * 999999999);
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=768&height=768&nologo=true&seed=${seed}`;
  const res = await axios.get(url, {
    responseType: 'arraybuffer',
    headers: { 'User-Agent': DEFAULT_UA },
    httpAgent,
    httpsAgent,
    timeout: 24000
  });
  const buf = Buffer.from(res.data);
  if (!buf.length || buf.length < 2000) {
    throw new Error('Pollinations returned empty image');
  }
  const ct = String(res.headers['content-type'] || '');
  if (!ct.startsWith('image/')) {
    throw new Error('Pollinations returned non-image response');
  }
  return { buffer: buf, mime: ct, engine: 'Pollinations AI (Keyless)' };
}

async function generateCustomLogo(rawInput = '') {
  const parsed = parseLogoRequest(rawInput);
  if (!parsed.brand) {
    throw new Error('Provide a brand name or logo description.');
  }

  // If user explicitly asked for exact-typography Studio mode
  if (parsed.forceStudio && !parsed.forceAi) {
    const studio = await renderStudioLogoPng(parsed);
    return { ...studio, parsed };
  }

  const prompt = buildAiLogoPrompt(parsed);

  // Try keyless AI generators first, fall back cleanly to Studio Vector Engine
  try {
    const aiRes = await Promise.any([
      generateViaPollinations(prompt),
      generateViaFluxSpace(prompt),
      generateViaMidjourneySpace(prompt, parsed.style)
    ]);
    return { ...aiRes, parsed };
  } catch {
    const fallback = await renderStudioLogoPng(parsed);
    return { ...fallback, engine: `${fallback.engine} (Instant Fallback)`, parsed };
  }
}

module.exports = {
  LOGO_STYLES,
  parseLogoRequest,
  renderStudioLogoPng,
  convertImageToStickerWebp,
  generateCustomLogo
};
