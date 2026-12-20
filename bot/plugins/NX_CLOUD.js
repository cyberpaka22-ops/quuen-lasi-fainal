'use strict';
require('../lib/licenseGuard').guardFile('bot/plugins/NX_CLOUD.js');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const NodeCache = require('node-cache');
const mimes = require('mime-types');
const { downloadMediaMessage } = require('@rexxhayanasi/elaina-baileys');
const { cmd } = require('../command');
const { getBannerBuffer, buildOrderQuote, resolveMentionJid } = require('../lib/buttons');
const {
  TMP_DIR,
  ensureTmpDir,
  sanitizeFileName,
  formatBytes,
  extractHttpError,
  extractVisualOrQuotedMedia,
  streamToTempFile,
  sendMediaFromUrl
} = require('../lib/mediaDelivery');
const {
  detectCloudProvider,
  uploadToProvider,
  resolveCloudDownload
} = require('../lib/cloudStorage');

const cloudPickCache = new NodeCache({ stdTTL: 600, maxKeys: 300, useClones: false });

cloudPickCache.on('expired', (_key, val) => {
  if (val?.tmpPath) {
    fs.promises.unlink(val.tmpPath).catch(() => {});
  }
});

function saveCloudToken(payload) {
  const id = crypto.randomBytes(4).toString('hex');
  cloudPickCache.set(id, payload);
  return id;
}

function getCloudToken(id) {
  return cloudPickCache.get(String(id || '').trim()) || null;
}

function isHttpUrl(str = '') {
  return /^https?:\/\/\S+/i.test(String(str || '').trim());
}

function extractUrlAndFlags(raw = '') {
  let pass = '';
  let wantAll = false;
  let cleaned = String(raw || '').trim();

  const passMatch = cleaned.match(/(?:^|\s)--?(?:pass|p)=([^\s]+)/i);
  if (passMatch) {
    pass = passMatch[1];
    cleaned = cleaned.replace(passMatch[0], ' ').trim();
  }
  if (/(?:^|\s)--all(?=\s|$)/i.test(cleaned)) {
    wantAll = true;
    cleaned = cleaned.replace(/(?:^|\s)--all(?=\s|$)/gi, ' ').trim();
  }

  const urlMatch = cleaned.match(/https?:\/\/\S+/i);
  return {
    url: urlMatch ? urlMatch[0] : '',
    pass,
    wantAll,
    text: cleaned
  };
}

async function extractQuotedMediaToTemp(conn, mek, m) {
  const found = extractVisualOrQuotedMedia(mek, m, [
    'imageMessage',
    'videoMessage',
    'audioMessage',
    'documentMessage',
    'stickerMessage'
  ]);
  if (!found) return null;

  const node = found.node || {};
  const mimeType = node.mimetype || 'application/octet-stream';
  const extFromMime = mimes.extension(mimeType.split(';')[0].trim()) || 'bin';
  const rawName = node.fileName || `qlm_${Date.now()}.${extFromMime}`;
  const fileName = sanitizeFileName(rawName);

  const buffer = await downloadMediaMessage(
    { key: found.key, message: found.message },
    'buffer',
    {},
    { reuploadRequest: conn.updateMediaMessage }
  );

  if (!buffer || !buffer.length) {
    throw new Error('Could not download quoted media');
  }

  ensureTmpDir();
  const tmpPath = path.join(TMP_DIR, `up_${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${fileName}`);
  await fs.promises.writeFile(tmpPath, buffer);

  return {
    tmpPath,
    fileName,
    mimeType,
    size: buffer.length
  };
}

async function deliverCloudFile(conn, mek, from, file, botName = 'Queen Lasii Mini') {
  const mime = String(file.mimetype || '').toLowerCase();
  const extMatch = String(file.name || '').match(/\.([a-zA-Z0-9]{1,8})$/);
  const ext = extMatch ? extMatch[1].toLowerCase() : '';

  let deliveryType = 'document';
  if (mime.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)) {
    deliveryType = 'image';
  } else if (mime.startsWith('video/') || ['mp4', 'mov', 'mkv', 'webm'].includes(ext)) {
    deliveryType = 'video';
  } else if (mime.startsWith('audio/') || ['mp3', 'm4a', 'ogg', 'opus', 'aac', 'wav'].includes(ext)) {
    deliveryType = 'audio';
  }

  return sendMediaFromUrl(conn, mek, from, file.url, {
    type: deliveryType,
    title: file.name,
    fileName: file.name,
    ext: ext || undefined,
    caption: `☁️ *${file.name}*` + (file.size ? `\n📦 *Original Size:* ${formatBytes(file.size)}` : ''),
    mimetype: file.mimetype || undefined,
    headers: file.headers || {},
    botName
  });
}

async function handleCloudDownload(conn, mek, ctx, rawUrl, { pass = '', wantAll = false } = {}) {
  const { from, prefix, pushname, sender, senderNumber, isMe, runtimeSettings, reply } = ctx;
  const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';

  const resolved = await resolveCloudDownload(rawUrl, { password: pass });
  const files = resolved.files || [];

  if (files.length === 1 || wantAll) {
    const batch = files.slice(0, 5);
    for (const f of batch) {
      await deliverCloudFile(conn, mek, from, f, botName);
    }
    if (files.length > 5) {
      await reply(`ℹ️ Sent first 5 of ${files.length} files from *${resolved.provider}*.`);
    }
    return;
  }

  // Multi-file GoFile folder: present interactive file picker list
  const mentionJid = resolveMentionJid(from, sender, conn, isMe);
  const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber;
  const orderQuote = buildOrderQuote({ botName, mentionTag, displayName: pushname, statusLabel: 'Cloud Drive', messageId: mek?.key?.id });

  const rows = files.slice(0, 20).map((f, idx) => {
    const tok = saveCloudToken({ type: 'dlfile', file: f });
    return {
      header: formatBytes(f.size),
      title: `${idx + 1}. ${String(f.name || 'File').slice(0, 62)}`,
      description: f.mimetype || resolved.provider,
      id: `${prefix}clouddlpick ${tok}`
    };
  });

  const allTok = saveCloudToken({ type: 'dlall', files: files.slice(0, 5) });
  rows.unshift({
    header: 'BATCH',
    title: `⬇️ Download All (${Math.min(files.length, 5)} files)`,
    description: 'Send up to 5 files automatically',
    id: `${prefix}clouddlpick ${allTok}`
  });

  await conn.sendList(
    from,
    {
      title: `☁️ ${botName} · ${resolved.provider.toUpperCase()}`,
      text:
        `╭─ ☁️ *${resolved.provider.toUpperCase()} FOLDER*\n` +
        `│ 👤 *User:* @${mentionTag}\n` +
        `│ 📁 *Folder:* ${resolved.folderName}\n` +
        `│ 📦 *Files:* ${files.length}\n` +
        `╰─────────────\n\n` +
        `Select a file below to download directly.`,
      footer: `${botName} · Free Keyless Cloud`,
      buttonText: '📥 Select File',
      image: getBannerBuffer(),
      mentions: mentionJid ? [mentionJid] : [],
      sections: [{ title: '📂 Available Files', highlight_label: `${files.length}`, rows }]
    },
    orderQuote
  );
}

async function sendUploadSuccessCard(conn, mek, from, result, botName) {
  const buttons = [
    { type: 'url', text: '🌐 Open Link', url: result.url },
    { type: 'copy', text: '📋 Copy Link', copy: result.url }
  ];
  if (result.pageUrl && result.pageUrl !== result.url) {
    buttons.push({ type: 'url', text: '📄 Page URL', url: result.pageUrl });
  }

  const lines = [
    `╭─ ☁️ *CLOUD UPLOAD COMPLETE*`,
    `│ 🏷️ *Host:* ${result.provider}`,
    `│ 📄 *File:* ${result.fileName}`,
    `│ 📦 *Size:* ${formatBytes(result.size)}`,
    `│ 🔑 *API Key:* None (Free Lifetime)`,
    `╰─────────────`,
    ``,
    `🔗 *Direct Link:*`,
    `${result.url}`
  ];
  if (result.pageUrl && result.pageUrl !== result.url) {
    lines.push('', `🌐 *Page Link:*`, `${result.pageUrl}`);
  }

  await conn.sendButtons(
    from,
    {
      title: `✨ ${botName} · ${result.provider.toUpperCase()}`,
      text: lines.join('\n'),
      footer: `${botName} · Zero API Key Cloud`,
      buttons
    },
    mek
  );
}

async function handleSingleProviderCommand(providerId, providerLabel, conn, mek, m, ctx) {
  const { from, prefix, q, quoted, runtimeSettings, reply } = ctx;
  const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
  const raw = (q || '').trim() || (quoted?.body || quoted?.text || '').trim();
  const { url, pass, wantAll } = extractUrlAndFlags(raw);

  // If the user passed a link from ANY supported cloud host, smartly download it!
  if (url) {
    const detected = detectCloudProvider(url);
    if (detected) {
      return handleCloudDownload(conn, mek, ctx, url, { pass, wantAll });
    }
    // Otherwise mirror remote URL directly to the chosen cloud host!
    const downloaded = await streamToTempFile(url, { ext: 'bin', expectedType: 'any' });
    try {
      const urlName = sanitizeFileName(decodeURIComponent(path.posix.basename(new URL(url).pathname) || 'remote_file'));
      const ext = downloaded.detected?.ext || 'bin';
      const fileName = /\.[a-z0-9]{1,8}$/i.test(urlName) ? urlName : `${urlName}.${ext}`;
      const uploaded = await uploadToProvider(providerId, downloaded.filePath, fileName, downloaded.contentType);
      return sendUploadSuccessCard(conn, mek, from, uploaded, botName);
    } finally {
      await fs.promises.unlink(downloaded.filePath).catch(() => {});
    }
  }

  // Otherwise extract quoted WhatsApp media and upload!
  const media = await extractQuotedMediaToTemp(conn, mek, m);
  if (!media) {
    return reply(
      `☁️ *${providerLabel} (Free · Zero API Key)*\n\n` +
      `📤 *Upload:* Reply to any photo, video, audio, or document with \`${prefix}${providerId === 'tmpfiles' ? 'tmp' : providerId === 'pomf2' ? 'pomf' : providerId}\`\n` +
      `🌐 *Mirror URL:* \`${prefix}${providerId === 'tmpfiles' ? 'tmp' : providerId === 'pomf2' ? 'pomf' : providerId} <direct_file_url>\`\n` +
      `⬇️ *Download:* \`${prefix}clouddl <${providerLabel.toLowerCase()}_link>\``
    );
  }

  try {
    const uploaded = await uploadToProvider(providerId, media.tmpPath, media.fileName, media.mimeType);
    await sendUploadSuccessCard(conn, mek, from, uploaded, botName);
  } finally {
    await fs.promises.unlink(media.tmpPath).catch(() => {});
  }
}

// ==================== INDIVIDUAL PROVIDER COMMANDS ====================

cmd(
  {
    pattern: 'pomf',
    alias: ['pomf2'],
    desc: '☁️ Upload media to Pomf2 (free, no API key) or download a Pomf2 link.',
    category: 'cloud',
    react: '☁️',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    try {
      await handleSingleProviderCommand('pomf2', 'Pomf2', conn, mek, m, ctx);
    } catch (err) {
      await ctx.reply(`⚠️ Pomf2 error: ${extractHttpError(err)}`);
    }
  }
);

cmd(
  {
    pattern: 'quax',
    alias: ['qu'],
    desc: '☁️ Upload media to Qu.ax (free, no API key) or download a Qu.ax link.',
    category: 'cloud',
    react: '☁️',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    try {
      await handleSingleProviderCommand('quax', 'Qu.ax', conn, mek, m, ctx);
    } catch (err) {
      await ctx.reply(`⚠️ Qu.ax error: ${extractHttpError(err)}`);
    }
  }
);

cmd(
  {
    pattern: 'tmp',
    alias: ['tmpfiles'],
    desc: '☁️ Upload media to TmpFiles (free, no API key) or download a TmpFiles link.',
    category: 'cloud',
    react: '☁️',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    try {
      await handleSingleProviderCommand('tmpfiles', 'TmpFiles', conn, mek, m, ctx);
    } catch (err) {
      await ctx.reply(`⚠️ TmpFiles error: ${extractHttpError(err)}`);
    }
  }
);

cmd(
  {
    pattern: 'gofile',
    alias: ['gf', 'gfile'],
    desc: '☁️ Upload media to GoFile Cloud (free, no API key) or download a GoFile link.',
    category: 'cloud',
    react: '☁️',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    try {
      await handleSingleProviderCommand('gofile', 'GoFile Cloud', conn, mek, m, ctx);
    } catch (err) {
      await ctx.reply(`⚠️ GoFile error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== UNIFIED UPLOAD SELECTOR (.upload / .tourl) ====================

cmd(
  {
    pattern: 'upload',
    alias: ['tourl', 'cloud', 'up'],
    desc: '☁️ Free keyless uploader for Pomf2, Qu.ax, TmpFiles & GoFile Cloud.',
    category: 'cloud',
    react: '☁️',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, q, quoted, pushname, sender, senderNumber, isMe, runtimeSettings, reply } = ctx;
    const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';

    try {
      const raw = (q || '').trim() || (quoted?.body || quoted?.text || '').trim();
      const { url, pass, wantAll } = extractUrlAndFlags(raw);

      if (url && detectCloudProvider(url)) {
        return await handleCloudDownload(conn, mek, ctx, url, { pass, wantAll });
      }

      const media = await extractQuotedMediaToTemp(conn, mek, m);
      if (!media) {
        return reply(
          `╭─ ☁️ *FREE LIFETIME CLOUD (NO API KEY)*\n` +
          `│ ▪ *Pomf2:* \`${prefix}pomf\` (reply to media)\n` +
          `│ ▪ *Qu.ax:* \`${prefix}quax\` (reply to media)\n` +
          `│ ▪ *TmpFiles:* \`${prefix}tmp\` (reply to media)\n` +
          `│ ▪ *GoFile Cloud:* \`${prefix}gofile\` (reply to media)\n` +
          `│ ▪ *Interactive:* Reply to media with \`${prefix}upload\`\n` +
          `│ ▪ *Download Any Link:* \`${prefix}clouddl <url>\`\n` +
          `╰─────────────`
        );
      }

      if (wantAll) {
        try {
          const results = await Promise.allSettled([
            uploadToProvider('pomf2', media.tmpPath, media.fileName, media.mimeType),
            uploadToProvider('quax', media.tmpPath, media.fileName, media.mimeType),
            uploadToProvider('tmpfiles', media.tmpPath, media.fileName, media.mimeType),
            uploadToProvider('gofile', media.tmpPath, media.fileName, media.mimeType)
          ]);
          const lines = results.map((r, i) => {
            const names = ['Pomf2', 'Qu.ax', 'TmpFiles', 'GoFile Cloud'];
            if (r.status === 'fulfilled') return `✅ *${r.value.provider}:*\n${r.value.url}`;
            return `❌ *${names[i]}:* ${r.reason?.message || 'Failed'}`;
          });
          return await reply(`☁️ *ALL CLOUD MIRRORS (${media.fileName})*\n\n${lines.join('\n\n')}`);
        } finally {
          await fs.promises.unlink(media.tmpPath).catch(() => {});
        }
      }

      const tok = saveCloudToken({ type: 'upfile', ...media });
      const mentionJid = resolveMentionJid(from, sender, conn, isMe);
      const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber;
      const orderQuote = buildOrderQuote({ botName, mentionTag, displayName: pushname, statusLabel: 'Cloud Upload', messageId: mek?.key?.id });

      await conn.sendList(
        from,
        {
          title: `☁️ ${botName} · CLOUD UPLOAD`,
          text:
            `╭─ ☁️ *SELECT CLOUD HOST*\n` +
            `│ 👤 *User:* @${mentionTag}\n` +
            `│ 📄 *File:* ${media.fileName}\n` +
            `│ 📦 *Size:* ${formatBytes(media.size)}\n` +
            `│ 🔑 *API Key:* None (Free Lifetime)\n` +
            `╰─────────────`,
          footer: `👇 Pick where to host your file`,
          buttonText: '☁️ Choose Host',
          image: getBannerBuffer(),
          mentions: mentionJid ? [mentionJid] : [],
          sections: [
            {
              title: '🌐 Free Keyless Hosts',
              rows: [
                {
                  header: 'POMF2',
                  title: '☁️ Pomf2 (pomf2.lain.la)',
                  description: 'Fast direct file link · Free forever',
                  id: `${prefix}cloudup ${tok} pomf2`
                },
                {
                  header: 'QU.AX',
                  title: '⚡ Qu.ax (qu.ax)',
                  description: 'Instant direct media link · Zero key',
                  id: `${prefix}cloudup ${tok} quax`
                },
                {
                  header: 'TMPFILES',
                  title: '⏳ TmpFiles (tmpfiles.org)',
                  description: 'Direct /dl/ + share page link',
                  id: `${prefix}cloudup ${tok} tmpfiles`
                },
                {
                  header: 'GOFILE',
                  title: '📦 GoFile Cloud (gofile.io)',
                  description: 'Large files & cloud folder link',
                  id: `${prefix}cloudup ${tok} gofile`
                },
                {
                  header: 'ALL 4',
                  title: '🚀 Upload to ALL 4 Hosts',
                  description: 'Mirror across Pomf2, Qu.ax, TmpFiles & GoFile',
                  id: `${prefix}cloudup ${tok} all`
                }
              ]
            }
          ]
        },
        orderQuote
      );
    } catch (err) {
      await reply(`⚠️ Cloud upload error: ${extractHttpError(err)}`);
    }
  }
);

cmd(
  {
    pattern: 'cloudup',
    dontAddCommandList: true,
    desc: 'Internal cloud upload callback.',
    category: 'cloud',
    react: '☁️',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, q, runtimeSettings, reply } = ctx;
    const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
    try {
      const [tokId, target = 'pomf2'] = String(q || '').trim().split(/\s+/);
      const entry = getCloudToken(tokId);
      if (!entry?.tmpPath || !fs.existsSync(entry.tmpPath)) {
        return reply('⏳ Upload session expired. Reply to the file again.');
      }

      if (target === 'all') {
        const results = await Promise.allSettled([
          uploadToProvider('pomf2', entry.tmpPath, entry.fileName, entry.mimeType),
          uploadToProvider('quax', entry.tmpPath, entry.fileName, entry.mimeType),
          uploadToProvider('tmpfiles', entry.tmpPath, entry.fileName, entry.mimeType),
          uploadToProvider('gofile', entry.tmpPath, entry.fileName, entry.mimeType)
        ]);
        const lines = results.map((r, i) => {
          const names = ['Pomf2', 'Qu.ax', 'TmpFiles', 'GoFile Cloud'];
          if (r.status === 'fulfilled') return `✅ *${r.value.provider}:*\n${r.value.url}`;
          return `❌ *${names[i]}:* ${r.reason?.message || 'Failed'}`;
        });
        await reply(`☁️ *ALL CLOUD MIRRORS (${entry.fileName})*\n\n${lines.join('\n\n')}`);
      } else {
        const uploaded = await uploadToProvider(target, entry.tmpPath, entry.fileName, entry.mimeType);
        await sendUploadSuccessCard(conn, mek, from, uploaded, botName);
      }
    } catch (err) {
      await reply(`⚠️ Cloud upload error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== DEDICATED CLOUD DOWNLOADER (.clouddl / .gofiledl / .tmpdl / .pomfdl / .quaxdl) ====================

cmd(
  {
    pattern: 'clouddl',
    alias: ['cdl', 'pomfdl', 'quaxdl', 'tmpdl', 'tmpfilesdl', 'gofiledl', 'gfdl', 'getcloud'],
    desc: '⬇️ Download files directly from Pomf2, Qu.ax, TmpFiles, or GoFile Cloud links (no API key).',
    category: 'cloud',
    react: '⬇️',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { prefix, q, quoted, reply } = ctx;
    try {
      const raw = (q || '').trim() || (quoted?.body || quoted?.text || '').trim();
      const { url, pass, wantAll } = extractUrlAndFlags(raw);

      if (!url || !isHttpUrl(url)) {
        return reply(
          `⬇️ *Cloud Link Downloader (Zero API Key)*\n\n` +
          `Usage: \`${prefix}clouddl <link> [--pass=secret] [--all]\`\n\n` +
          `Supported Hosts:\n` +
          `▪ Pomf2 (\`pomf2.lain.la/f/...\`) — \`${prefix}pomfdl\`\n` +
          `▪ Qu.ax (\`qu.ax/...\`) — \`${prefix}quaxdl\`\n` +
          `▪ TmpFiles (\`tmpfiles.org/...\`) — \`${prefix}tmpdl\`\n` +
          `▪ GoFile Cloud (\`gofile.io/d/...\`) — \`${prefix}gofiledl\``
        );
      }

      if (!detectCloudProvider(url)) {
        return reply('❌ Unsupported URL. Provide a Pomf2, Qu.ax, TmpFiles, or GoFile Cloud link.');
      }

      await handleCloudDownload(conn, mek, ctx, url, { pass, wantAll });
    } catch (err) {
      await reply(`⚠️ Cloud download error: ${extractHttpError(err)}`);
    }
  }
);

cmd(
  {
    pattern: 'clouddlpick',
    dontAddCommandList: true,
    desc: 'Internal GoFile folder file picker callback.',
    category: 'cloud',
    react: '⬇️',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, q, runtimeSettings, reply } = ctx;
    const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
    try {
      const entry = getCloudToken(q);
      if (!entry) return reply('⏳ Selection expired. Send the GoFile link again.');

      if (entry.type === 'dlall' && Array.isArray(entry.files)) {
        for (const f of entry.files) {
          await deliverCloudFile(conn, mek, from, f, botName);
        }
        return;
      }
      if (entry.type === 'dlfile' && entry.file) {
        await deliverCloudFile(conn, mek, from, entry.file, botName);
      }
    } catch (err) {
      await reply(`⚠️ Cloud file send error: ${extractHttpError(err)}`);
    }
  }
);
