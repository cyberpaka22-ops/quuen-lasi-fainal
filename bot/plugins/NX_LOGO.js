'use strict';
require('../lib/licenseGuard').guardFile('bot/plugins/NX_LOGO.js');

const { cmd } = require('../command');
const { getBannerBuffer, buildOrderQuote, resolveMentionJid } = require('../lib/buttons');
const { extractHttpError } = require('../lib/mediaDelivery');
const {
  LOGO_STYLES,
  parseLogoRequest,
  convertImageToStickerWebp,
  generateCustomLogo
} = require('../lib/logoGenerator');

function makeLogoQuote(conn, ctx, mek, label = 'Logo Studio') {
  const { from, sender, senderNumber, isMe, pushname, runtimeSettings } = ctx;
  const botName = runtimeSettings?.BOT_NAME || 'Queen Lasii Mini';
  const mentionJid = resolveMentionJid(from, sender, conn, isMe);
  const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber || '';
  const orderQuote = buildOrderQuote({
    botName,
    mentionTag,
    displayName: pushname || mek?.pushName || '',
    statusLabel: label,
    messageId: mek?.key?.id || `QLM_LOGO_${Date.now()}`
  });
  return { botName, mentionJid, mentionTag, orderQuote };
}

async function runLogoGeneration(conn, mek, ctx, rawInput, forceStudioOverride = false) {
  const { from, prefix, reply } = ctx;
  const { botName, mentionJid, orderQuote } = makeLogoQuote(conn, ctx, mek, 'Keyless Logo Studio');

  const effectiveInput = forceStudioOverride && !/--studio/i.test(rawInput)
    ? `${rawInput} --studio`
    : rawInput;

  const parsed = parseLogoRequest(effectiveInput);
  if (!parsed.brand) {
    return reply(`🎨 *Usage:* \`${prefix}logo <Brand Name> | <Idea/Tagline>\``);
  }

  const styleInfo = LOGO_STYLES[parsed.style] || LOGO_STYLES.minimal;
  const result = await generateCustomLogo(effectiveInput);

  const caption =
    `╭─ 🎨 *CUSTOM LOGO GENERATED*\n` +
    `│ 🏷️ *Brand:* ${result.parsed.brand}\n` +
    (result.parsed.sub ? `│ ✨ *Theme/Sub:* ${result.parsed.sub}\n` : '') +
    `│ 🎭 *Style:* ${styleInfo.label} (\`${result.parsed.style}\`)\n` +
    (result.parsed.color ? `│ 🌈 *Colors:* ${result.parsed.color}\n` : '') +
    `│ ⚙️ *Engine:* ${result.engine}\n` +
    `╰─────────────\n\n` +
    `💡 _Tip: Add \`--studio\` for exact text emblem or \`--sticker\` for WhatsApp sticker!_\n` +
    `_${botName} · Zero-Key Logo Studio_`;

  // Send crisp HD image directly so user can save/forward cleanly
  await conn.sendMessage(
    from,
    {
      image: result.buffer,
      caption,
      ...(mentionJid ? { mentions: [mentionJid] } : {})
    },
    { quoted: orderQuote }
  );

  // If --sticker requested, convert and send as WhatsApp sticker too
  if (result.parsed.asSticker) {
    const extHint = result.mime?.includes('jpeg') ? 'jpg' : result.mime?.includes('webp') ? 'webp' : 'png';
    const webp = await convertImageToStickerWebp(result.buffer, extHint);
    await conn.sendMessage(from, { sticker: webp }, { quoted: mek });
  }
}

cmd(
  {
    pattern: 'logo',
    alias: ['makelogo', 'logomaker', 'gfx', 'logogen'],
    desc: '🎨 Generate custom AI & Studio logos with zero API keys (supports --style, --color, --studio, --sticker).',
    category: 'utilities',
    react: '🎨',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, q, quoted, reply } = ctx;
    try {
      const raw = String(q || '').trim() || (quoted?.body || quoted?.text || '').trim();
      if (!raw) {
        const { botName, mentionJid, mentionTag, orderQuote } = makeLogoQuote(conn, ctx, mek, 'Logo Studio');
        const styleList = Object.entries(LOGO_STYLES)
          .map(([k, v]) => `▪ \`${k}\` — ${v.label}`)
          .join('\n');

        const text =
          `╭─ 🎨 *${botName.toUpperCase()} LOGO STUDIO*\n` +
          `│ 👤 *User:* @${mentionTag}\n` +
          `│ 🔑 *API Key:* Not Required (100% Free)\n` +
          `╰─────────────\n\n` +
          `*How to create your custom logo:*\n` +
          `1️⃣ *Quick Logo:* \`${prefix}logo Queen Lasii Mini\`\n` +
          `2️⃣ *Custom Idea:* \`${prefix}logo Queen Lasii Mini | Cyber Wolf\`\n` +
          `3️⃣ *Custom Style & Color:*\n` +
          `   \`${prefix}logo Shadow Clan --style esports --color red and black\`\n` +
          `4️⃣ *Exact Text Studio Badge (Fast Offline):*\n` +
          `   \`${prefix}logostudio Queen Lasii Mini | Official Bot --color cyan\`\n` +
          `5️⃣ *Save as Sticker:* Add \`--sticker\` to any logo command!\n\n` +
          `*Available Styles:*\n${styleList}`;

        const rows = Object.entries(LOGO_STYLES).map(([k, v]) => ({
          header: k.toUpperCase(),
          title: `🎨 Try "${v.label}" Sample`,
          description: `${prefix}logo ${botName} --style ${k}`,
          id: `${prefix}logo ${botName} --style ${k}`
        }));
        rows.push({
          header: 'STUDIO',
          title: '💎 Exact Typography Studio Badge',
          description: 'Instant crisp vector emblem with exact brand spelling',
          id: `${prefix}logostudio ${botName} | Official Studio --style cyber`
        });

        return await conn.sendList(
          from,
          {
            title: `🎨 ${botName} · LOGO STUDIO`,
            text,
            footer: `Customize with --style, --color, --sub, --studio, --sticker`,
            buttonText: '🎨 Try Logo Styles',
            image: getBannerBuffer(),
            mentions: mentionJid ? [mentionJid] : [],
            sections: [{ title: '✨ Instant Sample Styles', rows }]
          },
          orderQuote
        );
      }

      await runLogoGeneration(conn, mek, ctx, raw, false);
    } catch (err) {
      await reply(`⚠️ Logo generation error: ${extractHttpError(err)}`);
    }
  }
);

cmd(
  {
    pattern: 'logostudio',
    alias: ['textlogo', 'badge', 'emblem'],
    desc: '💎 Instant exact-text vector badge/emblem logo (100% offline, zero API key, Sinhala + English).',
    category: 'utilities',
    react: '💎',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { prefix, q, quoted, reply } = ctx;
    try {
      const raw = String(q || '').trim() || (quoted?.body || quoted?.text || '').trim();
      if (!raw) {
        return reply(
          `💎 *Usage:* \`${prefix}logostudio <Brand> | <Tagline> [--style cyber|luxury|esports|minimal|neon|anime|3d|vintage] [--color #00f5ff]\`\n` +
            `Example: \`${prefix}logostudio Queen Lasii Mini | Automation Engine --style cyber --color cyan\``
        );
      }
      await runLogoGeneration(conn, mek, ctx, raw, true);
    } catch (err) {
      await reply(`⚠️ Studio logo error: ${extractHttpError(err)}`);
    }
  }
);
