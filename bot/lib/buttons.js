'use strict';
require('./licenseGuard').guardFile('bot/lib/buttons.js');

const fs = require('fs');
const path = require('path');
const {
  MB,
  getContentType,
  normalizeMessageContent,
  jidNormalizedUser
} = require('@rexxhayanasi/elaina-baileys');

/**
 * Queen Lasii Mini Mod Baileys Interactive & Selected Buttons Adapter
 * - Supports Banner Image Headers, Limited-Time Offer Tag, Order Quote with @mention,
 *   and clean Single-Select Selected Buttons (nativeFlow + getBizBinaryNode).
 */

const BANNER_PATH = path.join(__dirname, '..', '..', 'public', 'assets', 'queen-lasii-mini-banner.jpg');
let cachedBannerBuffer = null;
let cachedBannerMtime = 0;

function getBannerBuffer() {
  try {
    if (fs.existsSync(BANNER_PATH)) {
      const stat = fs.statSync(BANNER_PATH);
      if (!cachedBannerBuffer || stat.mtimeMs !== cachedBannerMtime) {
        cachedBannerBuffer = fs.readFileSync(BANNER_PATH);
        cachedBannerMtime = stat.mtimeMs;
      }
      return cachedBannerBuffer;
    }
  } catch {
    // Ignore missing banner
  }
  return null;
}

function resolveMentionJid(from, sender, sock, isMe = false) {
  if (from && from.endsWith('@lid')) {
    if (isMe && sock?.user?.lid) return jidNormalizedUser(sock.user.lid);
    if (sender && sender.endsWith('@lid')) return jidNormalizedUser(sender);
  }
  return sender ? jidNormalizedUser(sender) : '';
}

function formatPremiumQuoteOwner(displayName = '', mentionTag = '') {
  const cleanDisplay = String(displayName || '').replace(/\s+/g, ' ').trim();
  const cleanTag = String(mentionTag || '').replace(/^@/, '').trim();
  // Avoid displaying raw 14+ digit WhatsApp LID numbers in the order quote bubble
  const isRawLidDigits = /^\d{14,}$/.test(cleanTag);
  if (cleanDisplay && cleanDisplay.toLowerCase() !== 'user' && !/^\d{14,}$/.test(cleanDisplay)) {
    return cleanDisplay.slice(0, 26);
  }
  if (cleanTag && !isRawLidDigits) {
    return /^\d{7,13}$/.test(cleanTag) ? `+${cleanTag}` : cleanTag.slice(0, 26);
  }
  return 'Verified Member';
}

function buildOrderQuote({
  botName = 'Queen Lasii Mini',
  mentionTag = '',
  displayName = '',
  itemCount = 1,
  statusLabel = 'Verified Suite',
  messageId = 'QLM_ORDER'
} = {}) {
  const ownerLabel = formatPremiumQuoteOwner(displayName, mentionTag);
  const count = Number.isFinite(Number(itemCount)) && Number(itemCount) > 0 ? Number(itemCount) : 1;
  return {
    key: {
      fromMe: false,
      participant: '0@s.whatsapp.net',
      remoteJid: 'status@broadcast',
      id: String(messageId || 'QLM_ORDER')
    },
    message: {
      orderMessage: {
        orderId: '774920184729104',
        itemCount: count,
        status: 1,
        surface: 1,
        message: `👑 ${botName} · ${ownerLabel} ◈ ${statusLabel}`,
        orderTitle: `👑 ${botName} · Official Suite`,
        sellerJid: '0@s.whatsapp.net',
        token: 'AR5QueenLasiiMiniTag',
        totalAmount1000: 0,
        totalCurrencyCode: 'USD'
      }
    }
  };
}

function mapButton(btn) {
  if (btn.type === 'url' || btn.type === 'cta_url' || btn.url) {
    return {
      type: 'cta_url',
      text: String(btn.text || btn.displayText || 'Open Link').slice(0, 25),
      url: String(btn.url),
      webview: Boolean(btn.webview || btn.useWebview)
    };
  }
  if (btn.type === 'copy' || btn.type === 'cta_copy' || btn.copy || btn.code) {
    return {
      type: 'cta_copy',
      text: String(btn.text || btn.displayText || 'Copy').slice(0, 25),
      code: String(btn.copy || btn.code || '')
    };
  }
  if (btn.type === 'call' || btn.type === 'cta_call' || btn.phoneNumber || btn.call) {
    return {
      type: 'cta_call',
      text: String(btn.text || btn.displayText || 'Call').slice(0, 25),
      phoneNumber: String(btn.phoneNumber || btn.call || '')
    };
  }
  if (btn.type === 'list' || btn.type === 'single_select' || Array.isArray(btn.sections)) {
    return {
      type: 'single_select',
      title: String(btn.title || btn.text || 'Select Option').slice(0, 24),
      sections: (btn.sections || []).filter((s) => Array.isArray(s.rows) && s.rows.length > 0)
    };
  }
  return {
    type: 'quick_reply',
    text: String(btn.text || btn.displayText || 'Select').slice(0, 25),
    id: String(btn.id || btn.command || '')
  };
}

function buildSafeQuote(jid, quoted, sock) {
  if (!quoted || !quoted.message || !quoted.key?.id) return undefined;
  const norm = normalizeMessageContent(quoted.message) || quoted.message;
  if (!getContentType(norm)) return undefined;

  const key = { ...quoted.key };
  if (jid?.endsWith('@lid') && key.fromMe && sock.user?.lid) {
    key.participant = jidNormalizedUser(sock.user.lid);
  }
  return {
    ...quoted,
    key,
    message: norm
  };
}

async function sendInteractiveButtons(sock, jid, options = {}, quoted = undefined, trackSentId = null) {
  const {
    title = '',
    subtitle = '',
    text = '',
    footer = '',
    image = null,
    video = null,
    buttons = [],
    mentions = [],
    optionText = '',
    optionTitle = '',
    offerText = '',
    offerCode = '',
    offerUrl = '',
    offerExpiration = 0
  } = options;

  const mapped = buttons.map(mapButton).filter((b) => {
    if (b.type === 'single_select') return b.sections.length > 0;
    return true;
  });

  // Enforce WhatsApp NativeFlow grouping rule:
  // quick_reply cannot be mixed with cta_* or single_select in the same interactive message.
  let finalButtons = mapped;
  if (mapped.length > 1) {
    const firstIsQuick = mapped[0].type === 'quick_reply';
    finalButtons = mapped.filter((b) => (b.type === 'quick_reply') === firstIsQuick);
    finalButtons = firstIsQuick ? finalButtons.slice(0, 10) : finalButtons.slice(0, 3);
  }

  const safeQuoted = buildSafeQuote(jid, quoted, sock);
  const userJid = jid?.endsWith('@lid') && sock.user?.lid ? sock.user.lid : sock.user?.id;

  const buildPayloadAndSend = async (quoteTarget) => {
    if (finalButtons.length === 0) {
      const plainText =
        (title ? `*${title}*\n\n` : '') +
        String(text || '') +
        (footer ? `\n\n_${footer}_` : '');
      const sent = await sock.sendMessage(
        jid,
        { text: plainText, ...(mentions.length ? { mentions } : {}) },
        quoteTarget ? { quoted: quoteTarget } : {}
      );
      if (trackSentId && sent?.key?.id) trackSentId(sent.key.id);
      return sent;
    }

    const builder = new MB.Button(sock);
    if (title) builder.setTitle(String(title));
    if (subtitle) builder.setSubtitle(String(subtitle));
    builder.setBody(String(text || ' '));
    if (footer) builder.setFooter(String(footer));
    if (image) builder.setImage(image);
    else if (video) builder.setVideo(video);
    if (mentions.length) builder.setContextInfo({ mentionedJid: mentions });

    const params = {};
    if (offerText) {
      params.limited_time_offer = {
        text: String(offerText),
        url: String(offerUrl || process.env.APP_URL || 'https://queenlasiimini.app'),
        ...(offerCode ? { copy_code: String(offerCode) } : {}),
        expiration_time: Number(offerExpiration || Date.now() + 30 * 24 * 60 * 60 * 1000)
      };
    }
    if (optionText) {
      params.bottom_sheet = {
        in_thread_buttons_limit: 1,
        divider_indices: Array.from({ length: finalButtons.length }, (_, idx) => idx),
        list_title: String(optionTitle || title || 'Select Option'),
        button_title: String(optionText)
      };
    }
    if (Object.keys(params).length > 0) {
      builder.setParams(params);
    }

    for (const btn of finalButtons) {
      if (btn.type === 'quick_reply') {
        builder.addReply(btn.text, btn.id);
      } else if (btn.type === 'cta_url') {
        builder.addUrl(btn.text, btn.url, btn.webview);
      } else if (btn.type === 'cta_copy') {
        builder.addCopy(btn.text, btn.code);
      } else if (btn.type === 'cta_call') {
        builder.addCall(btn.text, btn.phoneNumber);
      } else if (btn.type === 'single_select') {
        builder.addSelection(btn.title);
        for (const sec of btn.sections) {
          builder.makeSection(String(sec.title || 'Options'), String(sec.highlight_label || ''));
          for (const row of sec.rows || []) {
            builder.makeRow(
              String(row.header || ''),
              String(row.title || row.id || 'Select').slice(0, 72),
              String(row.description || '').slice(0, 72),
              String(row.id || row.title || '')
            );
          }
        }
      }
    }

    const msg = await builder.build(jid, {
      userJid,
      ...(quoteTarget ? { quoted: quoteTarget } : {})
    });

    if (trackSentId && msg?.key?.id) trackSentId(msg.key.id);
    await sock.relayMessage(msg.key.remoteJid, msg.message, { messageId: msg.key.id });
    return msg;
  };

  try {
    return await buildPayloadAndSend(safeQuoted);
  } catch (err) {
    if (safeQuoted) {
      try {
        console.warn('[BUTTONS QUOTE RETRY]', err.message);
        return await buildPayloadAndSend(undefined);
      } catch (retryErr) {
        console.warn('[BUTTONS FALLBACK]', retryErr.message);
      }
    } else {
      console.warn('[BUTTONS FALLBACK]', err.message);
    }
    const fallbackText =
      (title ? `*${title}*\n\n` : '') +
      String(text || '') +
      (footer ? `\n\n_${footer}_` : '');
    const sent = await sock.sendMessage(
      jid,
      { text: fallbackText, ...(mentions.length ? { mentions } : {}) }
    );
    if (trackSentId && sent?.key?.id) trackSentId(sent.key.id);
    return sent;
  }
}

async function sendInteractiveList(sock, jid, options = {}, quoted = undefined, trackSentId = null) {
  const {
    title = '',
    subtitle = '',
    text = '',
    footer = '',
    buttonText = 'Open Menu',
    sections = [],
    image = null,
    mentions = [],
    offerText = '',
    offerCode = '',
    offerUrl = '',
    offerExpiration = 0
  } = options;

  return sendInteractiveButtons(
    sock,
    jid,
    {
      title,
      subtitle,
      text,
      footer,
      image,
      mentions,
      offerText,
      offerCode,
      offerUrl,
      offerExpiration,
      buttons: [
        {
          type: 'single_select',
          title: buttonText,
          sections
        }
      ]
    },
    quoted,
    trackSentId
  );
}

module.exports = {
  sendInteractiveButtons,
  sendInteractiveList,
  getBannerBuffer,
  buildOrderQuote,
  resolveMentionJid
};
