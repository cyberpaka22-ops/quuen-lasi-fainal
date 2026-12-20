'use strict';
require('./licenseGuard').guardFile('bot/lib/msg.js');

const {
  proto,
  downloadContentFromMessage,
  getContentType,
  normalizeMessageContent,
  areJidsSameUser
} = require('@rexxhayanasi/elaina-baileys');

const downloadMediaMessage = async (m) => {
  const normalized = normalizeMessageContent(m.message || m) || m;
  const type = m.type || getContentType(normalized);
  const msg = m.msg || normalized?.[type];

  const streamMap = {
    imageMessage: 'image',
    videoMessage: 'video',
    audioMessage: 'audio',
    stickerMessage: 'sticker',
    documentMessage: 'document'
  };

  const mediaType = streamMap[type];
  if (!mediaType || !msg) return null;

  const stream = await downloadContentFromMessage(msg, mediaType);
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};

function parseNativeFlowParams(paramsJson) {
  if (!paramsJson) return '';
  try {
    const parsed = typeof paramsJson === 'string' ? JSON.parse(paramsJson) : paramsJson;
    if (parsed && typeof parsed === 'object') {
      return String(
        parsed.id ||
        parsed.selectedId ||
        parsed.rowId ||
        parsed.selectedRowId ||
        parsed.buttonId ||
        parsed.flow_cta ||
        ''
      ).trim();
    }
  } catch {
    // Ignore malformed JSON
  }
  return '';
}

function extractInteractivePayload(content) {
  if (!content || typeof content !== 'object') return { text: '', isInteractive: false };

  const type = getContentType(content);
  const msg = type ? content[type] : null;

  if (type === 'interactiveResponseMessage') {
    const flowId = parseNativeFlowParams(msg?.nativeFlowResponseMessage?.paramsJson);
    const bodyText = String(msg?.body?.text || '').trim();
    return { text: flowId || bodyText, isInteractive: true };
  }

  if (type === 'listResponseMessage') {
    const rowId = String(msg?.singleSelectReply?.selectedRowId || msg?.title || '').trim();
    return { text: rowId, isInteractive: true };
  }

  if (type === 'buttonsResponseMessage') {
    const btnId = String(msg?.selectedButtonId || msg?.selectedDisplayText || '').trim();
    return { text: btnId, isInteractive: true };
  }

  if (type === 'templateButtonReplyMessage') {
    const tplId = String(msg?.selectedId || msg?.selectedDisplayText || '').trim();
    return { text: tplId, isInteractive: true };
  }

  if (type === 'conversation') return { text: content.conversation || '', isInteractive: false };
  if (type === 'extendedTextMessage') return { text: msg?.text || '', isInteractive: false };
  if (type === 'imageMessage' || type === 'videoMessage') return { text: msg?.caption || '', isInteractive: false };

  return { text: msg?.text || msg?.caption || '', isInteractive: false };
}

const sms = (sock, rawMek) => {
  const m = { ...rawMek };
  const botId = sock.user?.id || '';
  const botLid = sock.user?.lid || '';

  if (m.key) {
    m.id = m.key.id;
    m.chat = m.key.remoteJid;
    m.fromMe = Boolean(m.key.fromMe);
    m.isGroup = Boolean(m.chat?.endsWith('@g.us'));
    const ownNum = botId ? botId.split(':')[0].split('@')[0] + '@s.whatsapp.net' : '';
    m.sender = m.fromMe
      ? (m.chat?.endsWith('@lid') && botLid ? botLid.split(':')[0] + '@lid' : ownNum)
      : m.isGroup
        ? (m.key.participantAlt || m.key.participant || m.chat)
        : (m.key.remoteJidAlt || m.key.remoteJid);
  }

  const normalized = normalizeMessageContent(m.message);
  if (normalized) {
    m.normalizedMessage = normalized;
    m.type = getContentType(normalized);
    m.msg = m.type ? normalized[m.type] : null;

    if (m.msg) {
      const contextInfo = m.msg.contextInfo || null;
      const quotedParticipant = contextInfo?.participant || '';
      const rawMentions = contextInfo?.mentionedJid || [];
      const mentionList = Array.isArray(rawMentions) ? [...rawMentions] : [rawMentions];
      if (quotedParticipant) mentionList.push(quotedParticipant);

      m.mentionUser = Array.from(new Set(mentionList.filter(Boolean)));
      m.mentioned = Array.isArray(rawMentions) ? rawMentions.filter(Boolean) : [];

      const extracted = extractInteractivePayload(normalized);
      m.body = extracted.text;
      m.isInteractiveResponse = extracted.isInteractive;
      m.quoted = contextInfo?.quotedMessage || null;

      if (m.quoted) {
        const qNormalized = normalizeMessageContent(m.quoted) || m.quoted;
        const qExtracted = extractInteractivePayload(qNormalized);
        m.quoted.body = qExtracted.text;
        m.quoted.text = qExtracted.text;
        m.quoted.type = getContentType(qNormalized);
        m.quoted.id = contextInfo.stanzaId;
        m.quoted.sender = contextInfo.participant || '';
        m.quoted.fromMe = Boolean(
          (botId && areJidsSameUser(m.quoted.sender, botId)) ||
          (botLid && areJidsSameUser(m.quoted.sender, botLid))
        );
        m.quoted.msg = m.quoted.type ? qNormalized[m.quoted.type] : null;

        const qCtx = m.quoted.msg?.contextInfo || null;
        const qMentions = Array.isArray(qCtx?.mentionedJid) ? [...qCtx.mentionedJid] : [];
        if (qCtx?.participant) qMentions.push(qCtx.participant);
        m.quoted.mentionUser = Array.from(new Set(qMentions.filter(Boolean)));

        m.quoted.fakeObj = proto.WebMessageInfo.fromObject({
          key: {
            remoteJid: m.chat,
            fromMe: m.quoted.fromMe,
            id: m.quoted.id,
            participant: m.quoted.sender
          },
          message: qNormalized
        });

        m.quoted.download = () =>
          downloadMediaMessage({ message: qNormalized, type: m.quoted.type, msg: m.quoted.msg });
        m.quoted.delete = () => sock.sendMessage(m.chat, { delete: m.quoted.fakeObj.key });
        m.quoted.react = (emoji) => sock.sendMessage(m.chat, { react: { text: emoji, key: m.quoted.fakeObj.key } });
      }
    } else {
      m.body = '';
      m.isInteractiveResponse = false;
    }

    m.download = () => downloadMediaMessage({ message: normalized, type: m.type, msg: m.msg });
  } else {
    m.body = '';
    m.isInteractiveResponse = false;
  }

  const safeMek = normalized ? { ...rawMek, message: normalized } : rawMek;

  m.reply = (teks, id = m.chat, option = {}) =>
    sock.sendMessage(id, { text: teks, mentions: option.mentions || [] }, { quoted: safeMek });
  m.replyS = (stik, id = m.chat, option = {}) =>
    sock.sendMessage(id, { sticker: stik, mentions: option.mentions || [] }, { quoted: safeMek });
  m.replyImg = (img, teks, id = m.chat, option = {}) =>
    sock.sendMessage(id, { image: img, caption: teks, mentions: option.mentions || [] }, { quoted: safeMek });
  m.replyVid = (vid, teks, id = m.chat, option = {}) =>
    sock.sendMessage(
      id,
      { video: vid, caption: teks, gifPlayback: Boolean(option.gif), mentions: option.mentions || [] },
      { quoted: safeMek }
    );
  m.replyAud = (aud, id = m.chat, option = {}) =>
    sock.sendMessage(
      id,
      { audio: aud, ptt: Boolean(option.ptt), mimetype: 'audio/mpeg', mentions: option.mentions || [] },
      { quoted: safeMek }
    );
  m.replyDoc = (doc, id = m.chat, option = {}) =>
    sock.sendMessage(
      id,
      {
        document: doc,
        mimetype: option.mimetype || 'application/pdf',
        fileName: option.filename || 'file.pdf',
        mentions: option.mentions || []
      },
      { quoted: safeMek }
    );
  m.react = (emoji) => sock.sendMessage(m.chat, { react: { text: emoji, key: rawMek.key } });

  return m;
};

module.exports = { sms, downloadMediaMessage, extractInteractivePayload };
