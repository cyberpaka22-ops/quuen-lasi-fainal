'use strict';
require('../lib/licenseGuard').guardFile('bot/plugins/NX_STATUS_POST.js');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pino = require('pino');
const {
  downloadMediaMessage,
  getContentType,
  jidNormalizedUser,
  generateWAMessage,
  generateMessageIDV2
} = require('@rexxhayanasi/elaina-baileys');
const { cmd } = require('../command');
const {
  TMP_DIR,
  ensureTmpDir,
  formatBytes,
  extractHttpError,
  streamToTempFile,
  normalizeVideoForWhatsApp
} = require('../lib/mediaDelivery');
const { isHttpUrl, resolveStatusMediaFromUrl } = require('../lib/socialScrapers');

const STATUS_MAX_BYTES = 55 * 1024 * 1024;
const silentLogger = pino({ level: 'silent' });

function parseStatusInput(rawInput = '', forceNoCaption = false) {
  let working = String(rawInput || '').trim();
  let explicitNoCap = forceNoCaption;
  let useOriginalTitle = false;
  let quality = '480p';
  let preferSd = false;
  let selfOnly = false;
  let wantAll = false;

  if (/(?:^|\s)--?(?:nocap|nc)(?=\s|$)/i.test(working)) {
    explicitNoCap = true;
    working = working.replace(/(?:^|\s)--?(?:nocap|nc)(?=\s|$)/gi, ' ').trim();
  }
  if (/(?:^|\s)--?(?:auto|orig|title)(?=\s|$)/i.test(working)) {
    useOriginalTitle = true;
    working = working.replace(/(?:^|\s)--?(?:auto|orig|title)(?=\s|$)/gi, ' ').trim();
  }
  if (/(?:^|\s)--?(?:hd|720)(?=\s|$)/i.test(working)) {
    quality = '720p';
    working = working.replace(/(?:^|\s)--?(?:hd|720)(?=\s|$)/gi, ' ').trim();
  }
  if (/(?:^|\s)--?sd(?=\s|$)/i.test(working)) {
    quality = '360p';
    preferSd = true;
    working = working.replace(/(?:^|\s)--?sd(?=\s|$)/gi, ' ').trim();
  }
  if (/(?:^|\s)--?(?:me|self)(?=\s|$)/i.test(working)) {
    selfOnly = true;
    working = working.replace(/(?:^|\s)--?(?:me|self)(?=\s|$)/gi, ' ').trim();
  }
  if (/(?:^|\s)--?all(?=\s|$)/i.test(working)) {
    wantAll = true;
    working = working.replace(/(?:^|\s)--?all(?=\s|$)/gi, ' ').trim();
  }

  const urlMatch = working.match(/https?:\/\/\S+/i);
  const url = urlMatch ? urlMatch[0] : '';

  let caption = '';
  if (!explicitNoCap) {
    if (url) {
      let rest = working.replace(url, '').trim();
      rest = rest.replace(/^\|+/, '').trim();
      rest = rest.replace(/^(?:--?(?:cap|caption))\s*(?:=|\s)\s*/i, '').trim();
      if (
        (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) ||
        (rest.startsWith("'") && rest.endsWith("'") && rest.length >= 2)
      ) {
        rest = rest.slice(1, -1).trim();
      }
      caption = rest;
    } else {
      let rest = working.replace(/^\|+/, '').trim();
      rest = rest.replace(/^(?:--?(?:cap|caption))\s*(?:=|\s)\s*/i, '').trim();
      caption = rest;
    }
  }

  return {
    url,
    caption,
    explicitNoCap,
    useOriginalTitle,
    quality,
    preferSd,
    selfOnly,
    wantAll
  };
}

function getOwnLidUser(conn) {
  return conn?.user?.lid ? String(conn.user.lid).split(':')[0].split('@')[0] : '';
}

async function getAudienceJids(
  conn,
  runtimeSettings,
  { senderJid = '', altJid = '', selfOnly = false, wantAll = false } = {}
) {
  const maxCount = wantAll ? 400 : 180;
  const ownLidUser = getOwnLidUser(conn);
  let list = [];
  if (typeof conn.getStatusAudienceJids === 'function') {
    list = await conn.getStatusAudienceJids({ maxCount, selfOnly });
  }
  const set = new Set();
  const addPn = (jid) => {
    if (!jid || typeof jid !== 'string') return;
    const norm = jidNormalizedUser(jid);
    if (!norm || !norm.endsWith('@s.whatsapp.net') || norm === '0@s.whatsapp.net') return;
    const userPart = norm.split(':')[0].split('@')[0];
    if (ownLidUser && userPart === ownLidUser) return;
    set.add(norm);
  };
  if (conn.user?.id) addPn(conn.user.id);
  if (runtimeSettings?.OWNER_NUMBER) {
    const ownerDigits = String(runtimeSettings.OWNER_NUMBER).replace(/[^0-9]/g, '');
    if (ownerDigits && ownerDigits !== ownLidUser) {
      addPn(`${ownerDigits}@s.whatsapp.net`);
    }
  }
  // Only accept real PN JIDs (never convert a @lid number into @s.whatsapp.net)
  if (senderJid && String(senderJid).endsWith('@s.whatsapp.net')) addPn(senderJid);
  if (altJid && String(altJid).endsWith('@s.whatsapp.net')) addPn(altJid);
  if (!selfOnly) {
    for (const j of list) {
      if (set.size >= maxCount) break;
      addPn(j);
    }
  }
  return Array.from(set);
}

async function buildLidAlignedAudience(conn, cleanPnList = []) {
  const ownPn = conn.user?.id ? jidNormalizedUser(conn.user.id) : cleanPnList[0] || '';
  const ownLidUser = getOwnLidUser(conn);
  const otherPns = cleanPnList.filter((j) => j && j !== ownPn && j.endsWith('@s.whatsapp.net'));
  const result = new Set();
  if (ownPn && ownPn.endsWith('@s.whatsapp.net')) {
    result.add(ownPn);
  }
  if (!otherPns.length || !conn.signalRepository?.lidMapping?.getLIDsForPNs) {
    return Array.from(result);
  }
  try {
    const mappings = (await conn.signalRepository.lidMapping.getLIDsForPNs(otherPns)) || [];
    const mappedByPn = new Map();
    for (const entry of mappings) {
      if (entry?.pn && entry?.lid) {
        const lidNorm = jidNormalizedUser(entry.lid);
        const lidUser = lidNorm ? lidNorm.split(':')[0].split('@')[0] : '';
        if (lidNorm && lidNorm.endsWith('@lid') && (!ownLidUser || lidUser !== ownLidUser)) {
          mappedByPn.set(jidNormalizedUser(entry.pn), lidNorm);
        }
      }
    }
    for (const pn of otherPns) {
      result.add(mappedByPn.get(pn) || pn);
    }
  } catch {
    for (const pn of otherPns) result.add(pn);
  }
  return Array.from(result);
}

function stripReportingSecret(message) {
  if (!message || typeof message !== 'object') return message;
  if (message.messageContextInfo && typeof message.messageContextInfo === 'object') {
    if ('messageSecret' in message.messageContextInfo) {
      delete message.messageContextInfo.messageSecret;
    }
    if (Object.keys(message.messageContextInfo).length === 0) {
      delete message.messageContextInfo;
    }
  }
  return message;
}

async function relayStatusWithAck(conn, message, statusJidList, relayOpts = {}) {
  const ackMap = new Map();
  let targetId = generateMessageIDV2(conn.user?.id);
  let resolveAck = null;

  const onAck = (node) => {
    const id = node?.attrs?.id;
    if (!id) return;
    ackMap.set(id, node.attrs);
    if (targetId && id === targetId && resolveAck) {
      resolveAck(node.attrs);
    }
  };

  conn.ws?.on?.('CB:ack,class:message', onAck);
  try {
    conn.trackSentId?.(targetId);
    await conn.relayMessage('status@broadcast', message, {
      messageId: targetId,
      statusJidList,
      ...relayOpts
    });

    if (!conn.ws) {
      return { messageId: targetId, ack: null };
    }

    if (ackMap.has(targetId)) {
      return { messageId: targetId, ack: ackMap.get(targetId) };
    }

    const ack = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 3500);
      resolveAck = (attrs) => {
        clearTimeout(timer);
        resolve(attrs);
      };
    });

    return { messageId: targetId, ack };
  } finally {
    conn.ws?.off?.('CB:ack,class:message', onAck);
  }
}

async function sendStatusWithAckFallback(conn, payload, statusJidList) {
  const ackMap = new Map();
  let targetId = '';
  let resolveAck = null;
  const onAck = (node) => {
    const id = node?.attrs?.id;
    if (!id) return;
    ackMap.set(id, node.attrs);
    if (targetId && id === targetId && resolveAck) {
      resolveAck(node.attrs);
    }
  };
  conn.ws?.on?.('CB:ack,class:message', onAck);
  try {
    const sent = await conn.sendMessage('status@broadcast', payload, { statusJidList });
    targetId = sent?.key?.id || '';
    if (!targetId || !conn.ws) return { messageId: targetId, ack: null };
    if (ackMap.has(targetId)) return { messageId: targetId, ack: ackMap.get(targetId) };
    const ack = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 5000);
      resolveAck = (attrs) => {
        clearTimeout(timer);
        resolve(attrs);
      };
    });
    return { messageId: targetId, ack };
  } finally {
    conn.ws?.off?.('CB:ack,class:message', onAck);
  }
}

async function postBufferOrFileToStatus(conn, { filePath = '', buffer = null, kind = 'video', caption = '', statusJidList = [] }) {
  let tempPathToClean = '';
  let payload;

  try {
    if (kind === 'image') {
      const mediaSource = buffer ? buffer : { url: filePath };
      payload = { image: mediaSource, ...(caption ? { caption } : {}) };
    } else {
      let sourcePath = filePath;
      if (!sourcePath && buffer) {
        ensureTmpDir();
        sourcePath = path.join(TMP_DIR, `qst_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.mp4`);
        await fs.promises.writeFile(sourcePath, buffer);
        tempPathToClean = sourcePath;
      }

      const norm = sourcePath
        ? await normalizeVideoForWhatsApp(sourcePath, { forStatus: true })
        : null;
      const finalPath = norm?.filePath || sourcePath;
      if (finalPath && finalPath !== filePath) {
        tempPathToClean = finalPath;
      }

      payload = {
        video: finalPath ? { url: finalPath } : buffer,
        mimetype: 'video/mp4',
        ...(norm?.seconds ? { seconds: norm.seconds } : {}),
        ...(norm?.width ? { width: norm.width } : {}),
        ...(norm?.height ? { height: norm.height } : {}),
        ...(norm?.jpegThumbnail ? { jpegThumbnail: norm.jpegThumbnail } : {}),
        ...(caption ? { caption } : {})
      };
    }

  const ownLidUser = getOwnLidUser(conn);
  if (ownLidUser && conn.userDevicesCache?.del) {
    conn.userDevicesCache.del(ownLidUser);
  }

  if (typeof conn.relayMessage !== 'function' || typeof conn.waUploadToServer !== 'function' || !conn.user?.id) {
    const fallbackRes = await sendStatusWithAckFallback(conn, payload, statusJidList);
    if (fallbackRes.ack?.error) {
      console.error('[STATUS ACK ERROR fallback]', JSON.stringify(fallbackRes.ack));
      throw new Error(`WhatsApp rejected status (ACK error ${fallbackRes.ack.error})`);
    }
    return fallbackRes;
  }

  // Generate and upload media ONCE, then strip messageSecret so Baileys skips <reporting> (invalid on status@broadcast)
  const fullMsg = await generateWAMessage('status@broadcast', payload, {
    logger: silentLogger,
    userJid: conn.user.id,
    upload: conn.waUploadToServer
  });
  stripReportingSecret(fullMsg.message);

  // Attempt 1: Standard status@broadcast relay with clean PN list (no <reporting>, no extra addressing_mode attr)
  let res = await relayStatusWithAck(conn, fullMsg.message, statusJidList, {
    useUserDevicesCache: true
  });

  if (res.ack?.error) {
    console.error('[STATUS ACK ERROR attempt=1 pn-clean]', JSON.stringify(res.ack), {
      audienceCount: statusJidList.length
    });
    // Attempt 2: Align contacts to @lid (keeps own PN so own sender device :N is excluded) matching default lid SenderKey
    const lidAligned = await buildLidAlignedAudience(conn, statusJidList);
    if (lidAligned.length > 0) {
      res = await relayStatusWithAck(conn, fullMsg.message, lidAligned, {
        useUserDevicesCache: false
      });
    }
  }

  if (res.ack?.error) {
    console.error('[STATUS ACK ERROR attempt=2 lid-aligned]', JSON.stringify(res.ack), {
      audienceCount: statusJidList.length
    });
    // Attempt 3: Explicit PN addressing_mode with fresh device lookup and no <reporting>
    res = await relayStatusWithAck(conn, fullMsg.message, statusJidList, {
      useUserDevicesCache: false,
      additionalAttributes: { addressing_mode: 'pn' }
    });
  }

  if (res.ack?.error && statusJidList.length > 30) {
    console.error('[STATUS ACK ERROR attempt=3 pn-explicit]', JSON.stringify(res.ack), {
      audienceCount: statusJidList.length
    });
    // Attempt 4: Compact top-30 clean audience without cache in case a large fanout or stale contact triggers 400
    res = await relayStatusWithAck(conn, fullMsg.message, statusJidList.slice(0, 30), {
      useUserDevicesCache: false
    });
  }

    if (res.ack?.error) {
      console.error('[STATUS ACK ERROR final]', JSON.stringify(res.ack));
      const detail = res.ack.text ? `: ${res.ack.text}` : '';
      throw new Error(`WhatsApp rejected status (ACK error ${res.ack.error}${detail})`);
    }

    return res;
  } finally {
    if (tempPathToClean) {
      await fs.promises.unlink(tempPathToClean).catch(() => {});
    }
  }
}

async function extractQuotedStatusMedia(conn, mek, m) {
  const qMsg =
    m.quoted?.fakeObj?.message ||
    m.quoted?.message ||
    mek.message?.extendedTextMessage?.contextInfo?.quotedMessage;

  const targetMsg = qMsg || (['imageMessage', 'videoMessage'].includes(m.type) ? mek.message : null);
  const targetKey = qMsg ? (m.quoted?.key || mek.key) : mek.key;
  if (!targetMsg) return null;

  const inner =
    targetMsg.viewOnceMessageV2?.message ||
    targetMsg.viewOnceMessageV2Extension?.message ||
    targetMsg.viewOnceMessage?.message ||
    targetMsg;

  const mediaType = getContentType(inner);
  if (!['imageMessage', 'videoMessage'].includes(mediaType)) return null;

  const buffer = await downloadMediaMessage(
    { key: targetKey, message: inner },
    'buffer',
    {},
    { reuploadRequest: conn.updateMediaMessage }
  );

  if (!buffer || !buffer.length) return null;
  return {
    kind: mediaType === 'imageMessage' ? 'image' : 'video',
    buffer,
    originalCaption: inner[mediaType]?.caption || '',
    size: buffer.length
  };
}

cmd(
  {
    pattern: 'status',
    alias: ['tostatus', 'upstatus', 'poststatus', 'statusup', 'stpost', 'statusnc'],
    desc: 'Upload FB, TikTok, YT Shorts, IG, or Cloud links directly to WhatsApp Status (no caption or custom caption, zero API key).',
    category: 'owner',
    react: '📲',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { prefix, command, q, quoted, isOwner, sender, runtimeSettings, reply } = ctx;

    try {
      if (!isOwner) {
        return reply('⛔ Owner only command. Only the bot owner can upload WhatsApp Status.');
      }

      const forceNoCap = command === 'statusnc';
      const rawArgs = (q || '').trim();
      const quotedText = (quoted?.body || quoted?.text || '').trim();
      const altJid = mek?.key?.participantAlt || mek?.key?.remoteJidAlt || '';

      const parsed = parseStatusInput(rawArgs, forceNoCap);

      // If user replied to a link message with ".status" or ".status My Caption"
      if (!parsed.url && quotedText && isHttpUrl(quotedText.match(/https?:\/\/\S+/i)?.[0] || '')) {
        const qUrlMatch = quotedText.match(/https?:\/\/\S+/i);
        parsed.url = qUrlMatch[0];
        if (!parsed.caption && rawArgs && !forceNoCap) {
          parsed.caption = parseStatusInput(rawArgs, forceNoCap).caption;
        }
      }

      // Case 1: Quoted image/video in WhatsApp -> post directly to Status
      if (!parsed.url) {
        const quotedMedia = await extractQuotedStatusMedia(conn, mek, m);
        if (quotedMedia) {
          const finalCaption = parsed.explicitNoCap
            ? ''
            : parsed.caption || (parsed.useOriginalTitle ? quotedMedia.originalCaption : '');
          const audience = await getAudienceJids(conn, runtimeSettings, {
            senderJid: sender || m.sender,
            altJid,
            selfOnly: parsed.selfOnly,
            wantAll: parsed.wantAll
          });

          const { ack } = await postBufferOrFileToStatus(conn, {
            buffer: quotedMedia.buffer,
            kind: quotedMedia.kind,
            caption: finalCaption,
            statusJidList: audience
          });

          return await reply(
            `╭─ 📲 *STATUS UPLOADED*\n` +
            `│ 🏷️ *Source:* Quoted ${quotedMedia.kind === 'image' ? 'Image' : 'Video'}\n` +
            `│ 📝 *Caption:* ${finalCaption ? `"${finalCaption}"` : 'None (No Caption)'}\n` +
            `│ 📦 *Size:* ${formatBytes(quotedMedia.size)}\n` +
            `│ 👥 *Audience:* ${audience.length} contacts\n` +
            `│ ✅ *Server ACK:* ${ack ? 'Confirmed' : 'Dispatched'}\n` +
            `╰─────────────`
          );
        }

        return reply(
          `╭─ 📲 *STATUS UPLOADER (ZERO API KEY)*\n` +
          `│ Upload *FB / TikTok / YT Shorts / IG / Cloud* links directly to WhatsApp Status!\n` +
          `╰─────────────\n\n` +
          `🔹 *No Caption (Caption නැතුව):*\n` +
          `▪ \`${prefix}status <link>\`\n` +
          `▪ \`${prefix}statusnc <link>\`\n\n` +
          `🔹 *With Custom Caption (ඔන Caption එක එක්ක):*\n` +
          `▪ \`${prefix}status <link> | Your Caption Here\`\n` +
          `▪ \`${prefix}status <link> Your Caption Here\`\n` +
          `▪ \`${prefix}status <link> -c Your Caption Here\`\n\n` +
          `🔹 *Options:*\n` +
          `▪ \`--auto\` (Original title) · \`--me\` (Self only) · \`--all\` (Max contacts)\n\n` +
          `🔹 *Or Reply to any Photo/Video:*\n` +
          `▪ Reply with \`${prefix}status\` or \`${prefix}status My Caption\``
        );
      }

      const [resolved, audience] = await Promise.all([
        resolveStatusMediaFromUrl(parsed.url, {
          quality: parsed.quality,
          preferSd: parsed.preferSd
        }),
        getAudienceJids(conn, runtimeSettings, {
          senderJid: sender || m.sender,
          altJid,
          selfOnly: parsed.selfOnly,
          wantAll: parsed.wantAll
        })
      ]);

      const finalCaption = parsed.explicitNoCap
        ? ''
        : parsed.caption || (parsed.useOriginalTitle ? resolved.title || '' : '');
      const items = resolved.items.slice(0, 5);
      let totalSize = 0;
      let postedCount = 0;
      let lastAck = null;

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const expectedType = item.type === 'image' ? 'image' : item.type === 'video' ? 'video' : 'any';
        const ext = item.type === 'image' ? 'jpg' : 'mp4';

        const downloaded = await streamToTempFile(item.url, {
          ext,
          expectedType,
          headers: item.headers || {},
          maxBytes: STATUS_MAX_BYTES
        });

        try {
          const detectedMime = String(downloaded.detected?.mime || downloaded.contentType || '').toLowerCase();
          const kind =
            item.type === 'image' || detectedMime.startsWith('image/')
              ? 'image'
              : 'video';

          if (item.type === 'auto' && !detectedMime.startsWith('image/') && !detectedMime.startsWith('video/')) {
            throw new Error(`Link is not an image or video (${detectedMime || 'unknown'})`);
          }

          const { ack } = await postBufferOrFileToStatus(conn, {
            filePath: downloaded.filePath,
            kind,
            caption: i === 0 ? finalCaption : '',
            statusJidList: audience
          });
          lastAck = ack || lastAck;

          totalSize += downloaded.totalBytes;
          postedCount++;
        } finally {
          await fs.promises.unlink(downloaded.filePath).catch(() => {});
        }
      }

      await reply(
        `╭─ 📲 *STATUS UPLOADED*\n` +
        `│ 🌐 *Platform:* ${resolved.platform}\n` +
        `│ 🎬 *Uploaded:* ${postedCount} ${postedCount > 1 ? 'items' : items[0]?.type === 'image' ? 'image' : 'video'}\n` +
        `│ 📝 *Caption:* ${finalCaption ? `"${finalCaption}"` : 'None (No Caption)'}\n` +
        `│ 📦 *Size:* ${formatBytes(totalSize)}\n` +
        `│ 👥 *Audience:* ${audience.length} contacts\n` +
        `│ ✅ *Server ACK:* ${lastAck ? 'Confirmed' : 'Dispatched'}\n` +
        `╰─────────────`
      );
    } catch (err) {
      await reply(`⚠️ Status upload error: ${extractHttpError(err)}`);
    }
  }
);

module.exports = {
  parseStatusInput,
  getAudienceJids,
  buildLidAlignedAudience,
  stripReportingSecret
};

