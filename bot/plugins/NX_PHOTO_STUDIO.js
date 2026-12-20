'use strict';
require('../lib/licenseGuard').guardFile('bot/plugins/NX_PHOTO_STUDIO.js');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const axios = require('axios');
const { downloadMediaMessage } = require('@rexxhayanasi/elaina-baileys');
const { cmd } = require('../command');
const { getBannerBuffer, buildOrderQuote, resolveMentionJid } = require('../lib/buttons');
const {
  TMP_DIR,
  DEFAULT_UA,
  httpAgent,
  httpsAgent,
  ensureTmpDir,
  formatBytes,
  extractHttpError,
  resolveFfmpegBin,
  fetchVerifiedImageBuffer,
  normalizeImageToJpegBuffer,
  extractVisualOrQuotedMedia
} = require('../lib/mediaDelivery');

const execFileAsync = promisify(execFile);

/**
 * Injects a WhatsApp-standard EXIF metadata chunk into a WebP buffer
 * so stickers display proper pack name & author inside WhatsApp.
 */
function injectWebpStickerExif(webpBuf, packName = 'Queen Lasii Mini', author = 'Queen Lasii Mini', emojis = ['✨']) {
  if (!Buffer.isBuffer(webpBuf) || webpBuf.length < 16) return webpBuf;
  if (webpBuf.subarray(0, 4).toString('ascii') !== 'RIFF' || webpBuf.subarray(8, 12).toString('ascii') !== 'WEBP') {
    return webpBuf;
  }

  const meta = JSON.stringify({
    'sticker-pack-id': 'com.queenlasiimini.whatsapp.stickerpack',
    'sticker-pack-name': String(packName || 'Queen Lasii Mini').slice(0, 48),
    'sticker-pack-publisher': String(author || 'Queen Lasii Mini').slice(0, 48),
    emojis: Array.isArray(emojis) && emojis.length ? emojis : ['✨']
  });
  const metaBuf = Buffer.from(meta, 'utf8');
  const exifHeader = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00
  ]);
  exifHeader.writeUInt32LE(metaBuf.length, 14);
  const exifPayload = Buffer.concat([exifHeader, metaBuf]);
  const padByte = exifPayload.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);

  const chunkHeader = Buffer.alloc(8);
  chunkHeader.write('EXIF', 0, 4, 'ascii');
  chunkHeader.writeUInt32LE(exifPayload.length, 4);

  // Strip any pre-existing EXIF chunk to avoid duplicates
  const bodyChunks = [];
  let offset = 12;
  while (offset + 8 <= webpBuf.length) {
    const fourcc = webpBuf.subarray(offset, offset + 4).toString('ascii');
    const size = webpBuf.readUInt32LE(offset + 4);
    const paddedSize = size + (size % 2);
    const end = Math.min(webpBuf.length, offset + 8 + paddedSize);
    if (fourcc !== 'EXIF') {
      bodyChunks.push(webpBuf.subarray(offset, end));
    }
    offset = end;
  }

  const newBody = Buffer.concat([...bodyChunks, chunkHeader, exifPayload, padByte]);
  const riffHead = Buffer.alloc(12);
  riffHead.write('RIFF', 0, 4, 'ascii');
  riffHead.writeUInt32LE(newBody.length + 4, 4);
  riffHead.write('WEBP', 8, 4, 'ascii');
  return Buffer.concat([riffHead, newBody]);
}

async function probeImageSpecs(buffer, ext = 'jpg') {
  ensureTmpDir();
  const id = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const inPath = path.join(TMP_DIR, `probe_${id}.${ext}`);
  try {
    await fs.promises.writeFile(inPath, buffer);
    let stderr = '';
    try {
      await execFileAsync(resolveFfmpegBin(), ['-hide_banner', '-i', inPath], { timeout: 8000 });
    } catch (e) {
      stderr = String(e?.stderr || e?.message || '');
    }
    const dimM = stderr.match(/Video:.*?\b(\d{2,5})x(\d{2,5})\b/i);
    const fmtM = stderr.match(/Video:\s*([a-z0-9_]+)/i);
    return {
      width: dimM ? Number(dimM[1]) : 0,
      height: dimM ? Number(dimM[2]) : 0,
      codec: (fmtM?.[1] || ext).toUpperCase()
    };
  } finally {
    await fs.promises.unlink(inPath).catch(() => {});
  }
}

async function convertMediaToStickerWebp(buffer, { isVideo = false, mode = 'contain', packName = 'Queen Lasii Mini', author = 'Queen Lasii Mini' } = {}) {
  ensureTmpDir();
  const id = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const inExt = isVideo ? 'mp4' : 'png';
  const inPath = path.join(TMP_DIR, `stk_in_${id}.${inExt}`);
  const outPath = path.join(TMP_DIR, `stk_out_${id}.webp`);

  try {
    await fs.promises.writeFile(inPath, buffer);
    const ff = resolveFfmpegBin();

    let vf = 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000';
    if (mode === 'crop') {
      vf = 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512';
    } else if (mode === 'circle') {
      vf =
        "scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lte(hypot(X-256,Y-256),250),alpha(X,Y),0)'";
    }

    const args = isVideo
      ? [
          '-y',
          '-loglevel',
          'error',
          '-t',
          '7',
          '-i',
          inPath,
          '-an',
          '-vf',
          `fps=15,${vf}`,
          '-vcodec',
          'libwebp',
          '-lossless',
          '0',
          '-compression_level',
          '5',
          '-q:v',
          '58',
          '-loop',
          '0',
          '-preset',
          'default',
          outPath
        ]
      : [
          '-y',
          '-loglevel',
          'error',
          '-i',
          inPath,
          '-frames:v',
          '1',
          '-vf',
          vf,
          '-vcodec',
          'libwebp',
          '-lossless',
          '0',
          '-q:v',
          '82',
          outPath
        ];

    await execFileAsync(ff, args, { timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
    const webpBuf = await fs.promises.readFile(outPath);
    if (!webpBuf || webpBuf.length < 100) throw new Error('Sticker conversion produced an empty file');
    return injectWebpStickerExif(webpBuf, packName, author);
  } finally {
    await fs.promises.unlink(inPath).catch(() => {});
    await fs.promises.unlink(outPath).catch(() => {});
  }
}

async function runImageFfmpegFilter(buffer, vfExpr, outFormat = 'jpeg') {
  ensureTmpDir();
  const id = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const inPath = path.join(TMP_DIR, `fx_in_${id}.img`);
  try {
    await fs.promises.writeFile(inPath, buffer);
    const ff = resolveFfmpegBin();
    const args =
      outFormat === 'png'
        ? ['-y', '-loglevel', 'error', '-i', inPath, '-frames:v', '1', ...(vfExpr ? ['-vf', vfExpr] : []), '-c:v', 'png', '-f', 'image2pipe', 'pipe:1']
        : ['-y', '-loglevel', 'error', '-i', inPath, '-frames:v', '1', ...(vfExpr ? ['-vf', vfExpr] : []), '-c:v', 'mjpeg', '-q:v', '2', '-f', 'image2pipe', 'pipe:1'];
    const { stdout } = await execFileAsync(ff, args, { encoding: 'buffer', timeout: 20000, maxBuffer: 12 * 1024 * 1024 });
    if (!Buffer.isBuffer(stdout) || stdout.length < 256) throw new Error('Image processing failed');
    return stdout;
  } finally {
    await fs.promises.unlink(inPath).catch(() => {});
  }
}

// ==================== 1. STICKER MAKER (.sticker / .s) ====================
cmd(
  {
    pattern: 'sticker',
    alias: ['s', 'stiker', 'stick'],
    desc: '✨ Convert any photo, GIF, or short video into a WhatsApp Sticker (--crop / --circle).',
    category: 'utilities',
    react: '✨',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, q, pushname, runtimeSettings, reply }) => {
    const botName = runtimeSettings?.BOT_NAME || 'Queen Lasii Mini';
    try {
      const target = extractVisualOrQuotedMedia(mek, m, ['imageMessage', 'videoMessage', 'stickerMessage']);
      if (!target) {
        return reply(
          `✨ *STICKER STUDIO*\n\n` +
            `Send or reply to any photo, GIF, or short video with \`${prefix}sticker\`\n` +
            `▪ \`${prefix}sticker --crop\` → Full square crop\n` +
            `▪ \`${prefix}sticker --circle\` → Round badge sticker\n` +
            `▪ \`${prefix}sticker Pack | Author\` → Custom pack metadata`
        );
      }

      const raw = String(q || '').trim();
      const mode = /--?circle\b/i.test(raw) ? 'circle' : /--?crop\b/i.test(raw) ? 'crop' : 'contain';
      const cleaned = raw.replace(/--?(circle|crop|contain)\b/gi, '').trim();
      const [packPart, authorPart] = cleaned.includes('|') ? cleaned.split('|').map((s) => s.trim()) : [cleaned, ''];
      const packName = packPart || `${botName} Studio`;
      const author = authorPart || pushname || 'Queen Lasii Mini';

      const buf = await downloadMediaMessage(
        { key: target.key, message: target.message },
        'buffer',
        {},
        { reuploadRequest: conn.updateMediaMessage }
      );
      if (!buf || buf.length < 150) return reply('❌ Failed to download media from chat.');

      const webpBuf = await convertMediaToStickerWebp(buf, {
        isVideo: target.mediaType === 'videoMessage',
        mode,
        packName,
        author
      });

      await conn.sendMessage(from, { sticker: webpBuf }, { quoted: mek });
    } catch (err) {
      await reply(`⚠️ Sticker error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 2. STICKER TO IMAGE (.toimg) ====================
cmd(
  {
    pattern: 'toimg',
    alias: ['stickerimg', 'topng', 'unstick'],
    desc: '🖼️ Convert any WhatsApp sticker back into a high-resolution PNG image.',
    category: 'utilities',
    react: '🖼️',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, runtimeSettings, reply }) => {
    const botName = runtimeSettings?.BOT_NAME || 'Queen Lasii Mini';
    try {
      const target = extractVisualOrQuotedMedia(mek, m, ['stickerMessage']);
      if (!target) {
        return reply(`🖼️ *Usage:* Reply to any WhatsApp sticker with \`${prefix}toimg\``);
      }

      const buf = await downloadMediaMessage(
        { key: target.key, message: target.message },
        'buffer',
        {},
        { reuploadRequest: conn.updateMediaMessage }
      );
      if (!buf || buf.length < 100) return reply('❌ Failed to download sticker.');

      const pngBuf = await runImageFfmpegFilter(buf, '', 'png');
      await conn.sendMessage(
        from,
        {
          image: pngBuf,
          caption: `🖼️ *Sticker Converted to HD PNG*\n📦 *Size:* ${formatBytes(pngBuf.length)}\n_${botName}_`
        },
        { quoted: mek }
      );
    } catch (err) {
      await reply(`⚠️ Convert error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 3. HD PHOTO ENHANCER (.hd / .enhance) ====================
cmd(
  {
    pattern: 'hd',
    alias: ['enhance', 'remini', 'upscale', 'unblur'],
    desc: '🔆 Upscale, sharpen & enhance blurry/low-res WhatsApp photos into crisp HD.',
    category: 'utilities',
    react: '🔆',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, runtimeSettings, reply }) => {
    const botName = runtimeSettings?.BOT_NAME || 'Queen Lasii Mini';
    try {
      const target = extractVisualOrQuotedMedia(mek, m, ['imageMessage', 'stickerMessage']);
      if (!target) {
        return reply(`🔆 *Usage:* Send or reply to any photo with \`${prefix}hd\``);
      }

      const buf = await downloadMediaMessage(
        { key: target.key, message: target.message },
        'buffer',
        {},
        { reuploadRequest: conn.updateMediaMessage }
      );
      if (!buf || buf.length < 200) return reply('❌ Failed to download image.');

      const before = await probeImageSpecs(buf).catch(() => ({ width: 0, height: 0 }));
      // Smart scale: 2x Lanczos capped cleanly at 1920px wide + light denoise + adaptive unsharp + micro-contrast
      const targetW = before.width && before.width >= 1000 ? Math.min(1920, Math.round(before.width * 1.5)) : 'min(1920,iw*2)';
      const vf = `scale='${targetW}':-2:flags=lanczos,hqdn3d=1.2:1.2:4:4,unsharp=5:5:1.15:5:5:0.35,eq=contrast=1.05:saturation=1.08`;
      const hdBuf = await runImageFfmpegFilter(buf, vf, 'jpeg');
      const after = await probeImageSpecs(hdBuf, 'jpg').catch(() => ({ width: 0, height: 0 }));

      const beforeDim = before.width ? `${before.width}×${before.height}` : 'Original';
      const afterDim = after.width ? `${after.width}×${after.height}` : 'HD';

      await conn.sendMessage(
        from,
        {
          image: hdBuf,
          caption:
            `╭─ 🔆 *HD PHOTO ENHANCED*\n` +
            `│ 📐 *Resolution:* ${beforeDim} → ${afterDim}\n` +
            `│ 📦 *Size:* ${formatBytes(hdBuf.length)}\n` +
            `│ ⚡ *Engine:* Lanczos HD + Sharpness Boost\n` +
            `╰─────────────\n` +
            `_${botName} Photo Studio_`
        },
        { quoted: mek }
      );
    } catch (err) {
      await reply(`⚠️ HD enhance error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 4. PHOTO FILTERS (.photofx / .filter) ====================
const PHOTO_FILTERS = {
  bw: {
    label: 'B&W Noir',
    vf: 'hue=s=0,eq=contrast=1.22:brightness=-0.02,vignette=PI/4'
  },
  vintage: {
    label: 'Warm Vintage Film',
    vf: 'colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131,eq=contrast=1.08:saturation=0.85,vignette=PI/4'
  },
  cinema: {
    label: 'Cinematic Contrast',
    vf: 'eq=contrast=1.18:saturation=1.22:brightness=-0.02,unsharp=5:5:0.7,vignette=PI/3.8'
  },
  sketch: {
    label: 'Pencil Sketch',
    vf: 'edgedetect=low=0.08:high=0.22,negate,hue=s=0'
  },
  mirror: {
    label: 'Mirror Flip',
    vf: 'hflip'
  },
  blur: {
    label: 'Soft Dream Blur',
    vf: 'gblur=sigma=8'
  },
  negative: {
    label: 'Negative / Invert',
    vf: 'negate'
  }
};

const PHOTO_FILTER_ALIASES = {
  bw: 'bw',
  dw: 'bw',
  'b&w': 'bw',
  black: 'bw',
  mono: 'bw',
  monochrome: 'bw',
  noir: 'bw',
  gray: 'bw',
  grey: 'bw',
  vintage: 'vintage',
  retro: 'vintage',
  film: 'vintage',
  old: 'vintage',
  sepia: 'vintage',
  cinema: 'cinema',
  cinematic: 'cinema',
  dark: 'cinema',
  hdr: 'cinema',
  sketch: 'sketch',
  pencil: 'sketch',
  draw: 'sketch',
  outline: 'sketch',
  mirror: 'mirror',
  flip: 'mirror',
  blur: 'blur',
  soft: 'blur',
  negative: 'negative',
  neg: 'negative',
  invert: 'negative'
};

cmd(
  {
    pattern: 'photofx',
    alias: ['filter', 'imgfx', 'fximg'],
    desc: '🎨 Apply studio filters to any photo (bw, vintage, cinema, sketch, mirror, blur, negative).',
    category: 'utilities',
    react: '🎨',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, q, runtimeSettings, reply }) => {
    const botName = runtimeSettings?.BOT_NAME || 'Queen Lasii Mini';
    try {
      const target = extractVisualOrQuotedMedia(mek, m, ['imageMessage', 'stickerMessage']);
      const rawStyle = String(q || '').trim().toLowerCase().split(/\s+/)[0];
      const canonicalStyle = PHOTO_FILTER_ALIASES[rawStyle] || rawStyle;
      const spec = PHOTO_FILTERS[canonicalStyle];

      if (!target) {
        return reply(
          `🎨 *PHOTO FX FILTERS*\n\n` +
            `Send or reply to any photo with \`${prefix}photofx <style>\`\n\n` +
            `*Available Styles:*\n` +
            `▪ \`bw\` — Black & White Noir\n` +
            `▪ \`vintage\` — Warm Retro Film\n` +
            `▪ \`cinema\` — Cinematic Contrast\n` +
            `▪ \`sketch\` — Pencil Edge Sketch\n` +
            `▪ \`mirror\` — Horizontal Flip\n` +
            `▪ \`blur\` — Soft Dream Blur\n` +
            `▪ \`negative\` — Color Invert`
        );
      }

      if (!spec) {
        return reply(
          `❌ Unknown filter style${rawStyle ? ` "*${rawStyle}*"` : ''}.\n\n` +
            `*Try one of these:* \`bw\`, \`vintage\`, \`cinema\`, \`sketch\`, \`mirror\`, \`blur\`, \`negative\`\n` +
            `Example: \`${prefix}photofx bw\``
        );
      }

      const buf = await downloadMediaMessage(
        { key: target.key, message: target.message },
        'buffer',
        {},
        { reuploadRequest: conn.updateMediaMessage }
      );
      if (!buf || buf.length < 200) return reply('❌ Failed to download image.');

      const outBuf = await runImageFfmpegFilter(buf, spec.vf, 'jpeg');
      await conn.sendMessage(
        from,
        {
          image: outBuf,
          caption: `🎨 *Photo Filter:* ${spec.label}\n_${botName} Photo Studio_`
        },
        { quoted: mek }
      );
    } catch (err) {
      await reply(`⚠️ Filter error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 5. INTERACTIVE PHOTO STUDIO HUB (.photo / .imgstudio) ====================
cmd(
  {
    pattern: 'photo',
    alias: ['imgstudio', 'photostudio', 'picstudio'],
    desc: '🎛️ All-in-One Photo Studio — Stickers, HD Upscale, Filters & Info from one menu.',
    category: 'utilities',
    react: '🎛️',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, sender, senderNumber, isMe, pushname, runtimeSettings, reply } = ctx;
    const botName = runtimeSettings?.BOT_NAME || 'Queen Lasii Mini';

    try {
      const target = extractVisualOrQuotedMedia(mek, m, ['imageMessage', 'stickerMessage']);
      if (!target) {
        return reply(
          `🎛️ *QUEEN LASII MINI PHOTO & STICKER STUDIO*\n\n` +
            `Send or reply to any photo/sticker with:\n` +
            `▪ \`${prefix}photo\` — Open 1-Tap Studio Menu\n` +
            `▪ \`${prefix}sticker\` — Convert photo/GIF/video to Sticker\n` +
            `▪ \`${prefix}toimg\` — Convert Sticker to HD PNG\n` +
            `▪ \`${prefix}hd\` — Sharpen & 2× Upscale blurry photo\n` +
            `▪ \`${prefix}photofx <style>\` — Apply B&W, Vintage, Cinema or Sketch\n` +
            `▪ \`${prefix}img <query>\` — Search & download HD wallpapers/photos`
        );
      }

      const buf = await downloadMediaMessage(
        { key: target.key, message: target.message },
        'buffer',
        {},
        { reuploadRequest: conn.updateMediaMessage }
      );
      if (!buf || buf.length < 150) return reply('❌ Failed to download media.');

      const isSticker = target.mediaType === 'stickerMessage';
      const specs = await probeImageSpecs(buf, isSticker ? 'webp' : 'jpg').catch(() => ({ width: 0, height: 0, codec: 'IMG' }));
      const previewJpeg = (await normalizeImageToJpegBuffer(buf)) || getBannerBuffer();

      const mentionJid = resolveMentionJid(from, sender, conn, isMe);
      const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber || '';
      const orderQuote = buildOrderQuote({
        botName,
        mentionTag,
        displayName: pushname || mek?.pushName || '',
        statusLabel: 'Photo Studio',
        messageId: mek?.key?.id || `QLM_PHOTO_${Date.now()}`
      });

      const infoText =
        `╭─ 🎛️ *PHOTO & STICKER STUDIO*\n` +
        `│ 👤 *User:* @${mentionTag}\n` +
        `│ 🖼️ *Type:* ${isSticker ? 'WhatsApp Sticker' : 'Image'} (${specs.codec || 'JPEG'})\n` +
        (specs.width ? `│ 📐 *Size:* ${specs.width}×${specs.height} · ${formatBytes(buf.length)}\n` : `│ 📦 *Size:* ${formatBytes(buf.length)}\n`) +
        `╰─────────────\n\n` +
        `Reply to that same image/sticker with any action below, or tap a Studio action from the list!`;

      const rows = [
        ...(isSticker
          ? [
              {
                header: 'CONVERT',
                title: '🖼️ Convert Sticker to HD PNG',
                description: `Reply with ${prefix}toimg`,
                id: `${prefix}toimg`
              }
            ]
          : []),
        {
          header: 'STICKER',
          title: '✨ Make WhatsApp Sticker',
          description: 'Clean 512×512 WebP sticker with pack info',
          id: `${prefix}sticker`
        },
        {
          header: 'STICKER',
          title: '⭕ Make Circle Badge Sticker',
          description: 'Round transparent cutout sticker',
          id: `${prefix}sticker --circle`
        },
        {
          header: 'HD STUDIO',
          title: '🔆 HD Upscale & Sharpen',
          description: 'Fix blur and double resolution',
          id: `${prefix}hd`
        },
        {
          header: 'FILTER',
          title: '🎞️ Warm Vintage Film Look',
          description: 'Apply retro cinema toning',
          id: `${prefix}photofx vintage`
        },
        {
          header: 'FILTER',
          title: '⚫ Black & White Noir',
          description: 'High-contrast monochrome style',
          id: `${prefix}photofx bw`
        },
        {
          header: 'FILTER',
          title: '✏️ Pencil Sketch Art',
          description: 'Convert photo to ink/pencil lines',
          id: `${prefix}photofx sketch`
        },
        {
          header: 'CLOUD',
          title: '☁️ Upload Photo & Get Public URL',
          description: 'Upload via Cloud Storage Vault',
          id: `${prefix}upload`
        }
      ];

      await conn.sendList(
        from,
        {
          title: `🎛️ ${botName} · PHOTO STUDIO`,
          text: infoText,
          footer: `Tip: Reply directly to the original photo with any command`,
          buttonText: '🎨 Open Studio Tools',
          image: previewJpeg,
          mentions: mentionJid ? [mentionJid] : [],
          sections: [{ title: '🎨 Photo & Sticker Actions', rows: rows.slice(0, 8) }]
        },
        orderQuote
      );
    } catch (err) {
      await reply(`⚠️ Photo Studio error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 6. HD IMAGE & WALLPAPER SEARCH (.img / .wallpaper) ====================
async function searchHdImageUrls(query = '', limit = 8) {
  const urls = [];
  const seen = new Set();

  try {
    const r = await axios.get(
      `https://yandex.com/images/search?text=${encodeURIComponent(query)}&itype=jpg`,
      {
        headers: { 'User-Agent': DEFAULT_UA, 'Accept-Language': 'en-US,en;q=0.9' },
        httpAgent,
        httpsAgent,
        timeout: 12000
      }
    );
    const html = String(r.data || '');
    for (const m of html.matchAll(/img_url=(https?%3A%2F%2F[^&"'\s]+)/gi)) {
      try {
        const decoded = decodeURIComponent(m[1]);
        if (
          /^https?:\/\//i.test(decoded) &&
          /\.(jpg|jpeg|png|webp)(\?|$)/i.test(decoded) &&
          !seen.has(decoded)
        ) {
          seen.add(decoded);
          urls.push(decoded);
          if (urls.length >= limit) break;
        }
      } catch {
        // Skip malformed
      }
    }
  } catch {
    // Fallback below
  }

  if (urls.length < 2) {
    try {
      const wr = await axios.get('https://commons.wikimedia.org/w/api.php', {
        params: {
          action: 'query',
          generator: 'search',
          gsrnamespace: 6,
          gsrsearch: `${query} filetype:bitmap`,
          gsrlimit: 6,
          prop: 'imageinfo',
          iiprop: 'url',
          iiurlwidth: 1200,
          format: 'json'
        },
        headers: { 'User-Agent': 'QueenLasiiMini/2.0' },
        httpAgent,
        httpsAgent,
        timeout: 10000
      });
      const pages = Object.values(wr.data?.query?.pages || {});
      for (const p of pages) {
        const u = p?.imageinfo?.[0]?.thumburl || p?.imageinfo?.[0]?.url;
        if (u && !seen.has(u)) {
          seen.add(u);
          urls.push(u);
        }
      }
    } catch {
      // Ignore fallback error
    }
  }

  return urls;
}

cmd(
  {
    pattern: 'img',
    alias: ['wallpaper', 'gimg', 'pinterest', 'image'],
    desc: '🖼️ Search and download verified HD photos & wallpapers for any topic (no API key).',
    category: 'search',
    react: '🖼️',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, q, runtimeSettings, reply }) => {
    const botName = runtimeSettings?.BOT_NAME || 'Queen Lasii Mini';
    try {
      const raw = String(q || '').trim();
      if (!raw) {
        return reply(
          `🖼️ *HD IMAGE SEARCH*\n\n` +
            `*Usage:* \`${prefix}img <topic>\`\n` +
            `▪ Example: \`${prefix}img cyberpunk neon car 4k\`\n` +
            `▪ Tip: Add \`--3\` to receive 3 photos (default 2)`
        );
      }

      const wantM = raw.match(/--?([1-4])\b/);
      const targetCount = wantM ? Number(wantM[1]) : 2;
      const cleanQuery = raw.replace(/--?[1-4]\b/g, '').trim();
      if (!cleanQuery) return reply(`🖼️ Provide a search topic after \`${prefix}img\`.`);

      const candidates = await searchHdImageUrls(cleanQuery, 12);
      if (!candidates.length) {
        return reply(`❌ No HD images found for *${cleanQuery}*.`);
      }

      const verifiedBuffers = [];
      for (const u of candidates) {
        if (verifiedBuffers.length >= targetCount) break;
        const buf = await fetchVerifiedImageBuffer(u, {}, 8000);
        if (buf && buf.length > 5000) {
          verifiedBuffers.push({ buf, url: u });
        }
      }

      if (!verifiedBuffers.length) {
        return reply(`❌ Image hosts timed out for *${cleanQuery}*. Try another keyword.`);
      }

      for (let i = 0; i < verifiedBuffers.length; i++) {
        const item = verifiedBuffers[i];
        await conn.sendMessage(
          from,
          {
            image: item.buf,
            caption:
              i === 0
                ? `🖼️ *HD Image Search:* ${cleanQuery}\n📦 *Size:* ${formatBytes(item.buf.length)} · _${botName}_`
                : `🖼️ *${cleanQuery}* (${i + 1}/${verifiedBuffers.length})`
          },
          { quoted: mek }
        );
      }
    } catch (err) {
      await reply(`⚠️ Image search error: ${extractHttpError(err)}`);
    }
  }
);
