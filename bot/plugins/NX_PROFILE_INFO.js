'use strict';
require('../lib/licenseGuard').guardFile('bot/plugins/NX_PROFILE_INFO.js');

const { cmd } = require('../command');
const { getBannerBuffer, buildOrderQuote, resolveMentionJid } = require('../lib/buttons');
const { extractHttpError } = require('../lib/mediaDelivery');
const {
  formatCompactNumber,
  fetchSmallBuffer,
  fetchWhatsAppProfile,
  parseWhatsAppChannelKey,
  fetchWhatsAppChannelInfo,
  fetchYouTubeChannelInfo,
  fetchTikTokProfileInfo,
  fetchInstagramProfileInfo,
  fetchFacebookProfileInfo
} = require('../lib/profileInfo');

function makeQuote(conn, ctx, mek, label = 'Profile Inspector') {
  const { from, sender, senderNumber, isMe, pushname, runtimeSettings } = ctx;
  const botName = runtimeSettings?.BOT_NAME || 'Queen Lasii Mini';
  const mentionJid = resolveMentionJid(from, sender, conn, isMe);
  const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber || '';
  const orderQuote = buildOrderQuote({
    botName,
    mentionTag,
    displayName: pushname || mek?.pushName || '',
    statusLabel: label,
    messageId: mek?.key?.id || `QLM_PROF_${Date.now()}`
  });
  return { botName, mentionJid, mentionTag, orderQuote };
}

async function sendProfileCard(conn, from, { imageUrl = '', text, mentions = [], quoted }) {
  const imgBuf = imageUrl ? await fetchSmallBuffer(imageUrl, {}, 10000) : null;
  if (imgBuf && imgBuf.length > 200) {
    return conn.sendMessage(
      from,
      { image: imgBuf, caption: text, ...(mentions.length ? { mentions } : {}) },
      quoted ? { quoted } : {}
    );
  }
  return conn.sendMessage(
    from,
    { text, ...(mentions.length ? { mentions } : {}) },
    quoted ? { quoted } : {}
  );
}

// ==================== 1. WHATSAPP PROFILE INFO ====================
async function handleWaProfile(conn, mek, m, ctx, overrideArg = '') {
  const { from, q, sender, reply } = ctx;
  const { botName, orderQuote } = makeQuote(conn, ctx, mek, 'WhatsApp Profile');

  try {
    let targetInput = String(overrideArg || q || '').trim();
    let fallbackJid = sender;

    if (!targetInput) {
      if (m.mentionUser?.length) {
        targetInput = m.mentionUser[0];
      } else if (m.quoted?.sender) {
        targetInput = m.quoted.sender;
      }
    } else if (m.mentionUser?.length && /^@\d+/.test(targetInput)) {
      targetInput = m.mentionUser[0];
    }

    const info = await fetchWhatsAppProfile(conn, targetInput, fallbackJid);
    if (!info.exists) {
      return reply(`❌ *+${info.number}* is not registered on WhatsApp.`);
    }

    const tagJid = info.jid;
    const tagNum = info.number || tagJid.split('@')[0];
    const lines = [
      `╭─ 💬 *WHATSAPP PROFILE INFO*`,
      `│ 👤 *User:* @${tagNum}`,
      `│ 📱 *Number:* +${tagNum}`,
      `│ 🆔 *JID:* \`${info.jid}\``,
      info.lid ? `│ 🔗 *LID:* \`${info.lid}\`` : '',
      `│ 🏷️ *Account:* ${info.isBusiness ? 'WhatsApp Business 🏢' : 'Personal Account 👤'}`,
      info.verifiedName ? `│ ✅ *Business Name:* ${info.verifiedName}` : '',
      info.category ? `│ 📂 *Category:* ${info.category}` : '',
      `│ 🖼️ *Profile Photo:* ${info.ppUrl ? 'Visible ✅' : 'Hidden / None 🔒'}`,
      `╰─────────────`,
      '',
      `📝 *About / Bio:*\n${info.about || '_Hidden by privacy settings_'}` +
        (info.aboutSetAt ? `\n_Updated: ${info.aboutSetAt}_` : ''),
      info.description ? `\n\n🏢 *Business Bio:*\n${info.description.slice(0, 400)}` : '',
      info.website ? `\n🌐 *Website:* ${info.website}` : '',
      info.email ? `\n📧 *Email:* ${info.email}` : '',
      info.address ? `\n📍 *Address:* ${info.address}` : '',
      `\n_${botName} · Zero-Key Profile Engine_`
    ]
      .filter((x) => x !== '')
      .join('\n');

    await sendProfileCard(conn, from, {
      imageUrl: info.ppUrl || '',
      text: lines,
      mentions: [tagJid],
      quoted: orderQuote
    });
  } catch (err) {
    await reply(`⚠️ WhatsApp profile error: ${extractHttpError(err)}`);
  }
}

cmd(
  {
    pattern: 'waprofile',
    alias: ['wapf', 'whoiswa', 'userinfo', 'pp'],
    desc: '💬 View WhatsApp profile photo, bio, JID, and Business info (reply, @tag, or number).',
    category: 'utilities',
    react: '💬',
    filename: __filename
  },
  (conn, mek, m, ctx) => handleWaProfile(conn, mek, m, ctx)
);

// ==================== 2. WHATSAPP CHANNEL INFO ====================
async function handleWaChannel(conn, mek, m, ctx, overrideArg = '') {
  const { from, prefix, q, quoted, reply } = ctx;
  const { botName, orderQuote } = makeQuote(conn, ctx, mek, 'WhatsApp Channel');

  try {
    const raw = String(overrideArg || q || '').trim() || (quoted?.body || quoted?.text || '').trim();
    if (!raw) {
      return reply(
        `📢 *Usage:* \`${prefix}wachannel <channel_link_or_jid>\`\n` +
          `Example: \`${prefix}wachannel https://whatsapp.com/channel/0029Va4K0PZ5a245D2dK2I13\``
      );
    }

    const ch = await fetchWhatsAppChannelInfo(conn, raw);
    const verifiedBadge = ch.verification === 'VERIFIED' ? ' ✅' : '';
    const text =
      `╭─ 📢 *WHATSAPP CHANNEL INFO*\n` +
      `│ 🏷️ *Name:* ${ch.name}${verifiedBadge}\n` +
      `│ 🆔 *JID:* \`${ch.id}\`\n` +
      (ch.subscribers !== null ? `│ 👥 *Followers:* ${formatCompactNumber(ch.subscribers)}\n` : '') +
      `│ ✔️ *Verified:* ${ch.verification === 'VERIFIED' ? 'Verified ✅' : 'Standard'}\n` +
      `│ 🚦 *Status:* ${ch.state}\n` +
      `│ 📅 *Created:* ${ch.createdAt}\n` +
      `╰─────────────\n\n` +
      (ch.description ? `📝 *Description:*\n${ch.description.slice(0, 600)}\n\n` : '') +
      (ch.inviteUrl ? `🔗 *Channel Link:* ${ch.inviteUrl}\n` : '') +
      `_${botName} · Zero-Key Channel Inspector_`;

    await sendProfileCard(conn, from, {
      imageUrl: ch.pictureUrl,
      text,
      quoted: orderQuote
    });
  } catch (err) {
    await reply(`⚠️ WhatsApp Channel error: ${extractHttpError(err)}`);
  }
}

cmd(
  {
    pattern: 'wachannel',
    alias: ['wac', 'newsletter', 'channelinfo'],
    desc: '📢 View WhatsApp Channel details, follower count, verification, and logo (no API key).',
    category: 'search',
    react: '📢',
    filename: __filename
  },
  (conn, mek, m, ctx) => handleWaChannel(conn, mek, m, ctx)
);

// ==================== 3. YOUTUBE CHANNEL INFO ====================
async function handleYtChannel(conn, mek, m, ctx, overrideArg = '') {
  const { from, prefix, q, quoted, reply } = ctx;
  const { botName, mentionJid, orderQuote } = makeQuote(conn, ctx, mek, 'YouTube Channel');

  try {
    const raw = String(overrideArg || q || '').trim() || (quoted?.body || quoted?.text || '').trim();
    if (!raw) {
      return reply(
        `📺 *Usage:* \`${prefix}ytchannel <@handle, URL, or channel name>\`\n` +
          `Example: \`${prefix}ytchannel @MrBeast\` or \`${prefix}ytchannel Ape Amma\``
      );
    }

    const yt = await fetchYouTubeChannelInfo(raw);
    const verifiedBadge = yt.verified ? ' ✅' : '';
    const caption =
      `╭─ 📺 *YOUTUBE CHANNEL INFO*\n` +
      `│ 🏷️ *Channel:* ${yt.title}${verifiedBadge}\n` +
      (yt.handle ? `│ 🔖 *Handle:* ${yt.handle}\n` : '') +
      (yt.channelId ? `│ 🆔 *ID:* \`${yt.channelId}\`\n` : '') +
      `│ 👥 *Subscribers:* ${yt.subscribers}\n` +
      `│ 🎬 *Videos:* ${yt.videos}\n` +
      `│ 👁️ *Total Views:* ${yt.views}\n` +
      `│ 📅 *Joined:* ${yt.joined}\n` +
      (yt.country ? `│ 🌍 *Country:* ${yt.country}\n` : '') +
      `╰─────────────\n\n` +
      (yt.description ? `📝 *About:*\n${yt.description.slice(0, 500)}\n\n` : '') +
      `🔗 ${yt.channelUrl}`;

    const avatarBuf = yt.avatarUrl ? await fetchSmallBuffer(yt.avatarUrl, {}, 10000) : null;

    await conn.sendList(
      from,
      {
        title: `📺 ${yt.title}`,
        text: caption,
        footer: `${botName} · YouTube Channel Inspector`,
        buttonText: '📺 Channel Actions',
        image: avatarBuf || getBannerBuffer(),
        mentions: mentionJid ? [mentionJid] : [],
        sections: [
          {
            title: '⚡ Quick Actions',
            rows: [
              {
                header: 'VIDEOS',
                title: `🎬 Search "${yt.title.slice(0, 32)}" Videos`,
                description: 'Browse & download videos from this channel',
                id: `${prefix}yt ${yt.title}`
              },
              ...(yt.bannerUrl
                ? [
                    {
                      header: 'BANNER',
                      title: '🖼️ View Channel Banner',
                      description: 'Download full YouTube banner art',
                      id: `${prefix}ytbanner ${yt.channelUrl}`
                    }
                  ]
                : [])
            ]
          }
        ]
      },
      orderQuote
    );
  } catch (err) {
    await reply(`⚠️ YouTube channel error: ${extractHttpError(err)}`);
  }
}

cmd(
  {
    pattern: 'ytchannel',
    alias: ['ytc', 'ytprofile'],
    desc: '📺 View any YouTube Channel stats, subscribers, bio, avatar & banner (no API key).',
    category: 'search',
    react: '📺',
    filename: __filename
  },
  (conn, mek, m, ctx) => handleYtChannel(conn, mek, m, ctx)
);

cmd(
  {
    pattern: 'ytbanner',
    dontAddCommandList: true,
    desc: 'Send YouTube channel banner image.',
    category: 'search',
    react: '🖼️',
    filename: __filename
  },
  async (conn, mek, m, { from, q, reply }) => {
    try {
      const yt = await fetchYouTubeChannelInfo(q);
      if (!yt.bannerUrl) return reply('❌ This channel has no banner image.');
      await sendProfileCard(conn, from, {
        imageUrl: yt.bannerUrl,
        text: `🖼️ *${yt.title}* — Channel Banner\n🔗 ${yt.channelUrl}`,
        quoted: mek
      });
    } catch (err) {
      await reply(`⚠️ Banner error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 4. TIKTOK PROFILE INFO ====================
async function handleTtProfile(conn, mek, m, ctx, overrideArg = '') {
  const { from, prefix, q, quoted, reply } = ctx;
  const { botName, mentionJid, orderQuote } = makeQuote(conn, ctx, mek, 'TikTok Profile');

  try {
    const raw = String(overrideArg || q || '').trim() || (quoted?.body || quoted?.text || '').trim();
    if (!raw) {
      return reply(
        `🎵 *Usage:* \`${prefix}ttprofile <@username or TikTok URL>\`\n` +
          `Example: \`${prefix}ttprofile @mrbeast\``
      );
    }

    const tt = await fetchTikTokProfileInfo(raw);
    const verifiedBadge = tt.verified ? ' ✅' : '';
    const text =
      `╭─ 🎵 *TIKTOK PROFILE INFO*\n` +
      `│ 👤 *Name:* ${tt.nickname}${verifiedBadge}\n` +
      `│ 🔖 *Username:* @${tt.username}\n` +
      `│ 🔒 *Privacy:* ${tt.privateAccount ? 'Private 🔒' : 'Public 🌐'}\n` +
      (tt.followers !== null ? `│ 👥 *Followers:* ${formatCompactNumber(tt.followers)}\n` : '') +
      (tt.following !== null ? `│ ➡️ *Following:* ${formatCompactNumber(tt.following)}\n` : '') +
      (tt.likes !== null ? `│ ❤️ *Total Likes:* ${formatCompactNumber(tt.likes)}\n` : '') +
      (tt.videos !== null ? `│ 🎬 *Videos:* ${formatCompactNumber(tt.videos)}\n` : '') +
      `╰─────────────\n\n` +
      (tt.bio ? `📝 *Bio:*\n${tt.bio.slice(0, 450)}\n\n` : '') +
      `🔗 ${tt.profileUrl}`;

    const avatarBuf = tt.avatarUrl ? await fetchSmallBuffer(tt.avatarUrl, {}, 10000) : null;
    const rows = [
      ...(tt.recentVideos || []).map((v, idx) => ({
        header: `VIDEO #${idx + 1}`,
        title: `📥 ${v.desc.slice(0, 52)}`,
        description: 'Download without watermark',
        id: `${prefix}tt ${v.url}`
      })),
      {
        header: 'SEARCH',
        title: `🔎 Search @${tt.username} TikToks`,
        description: 'Find latest videos by this creator',
        id: `${prefix}tts ${tt.username}`
      }
    ];

    await conn.sendList(
      from,
      {
        title: `🎵 @${tt.username}`,
        text,
        footer: `${botName} · TikTok Profile Inspector`,
        buttonText: '🎵 Profile Actions',
        image: avatarBuf || getBannerBuffer(),
        mentions: mentionJid ? [mentionJid] : [],
        sections: [{ title: '🎬 Creator Videos & Search', rows }]
      },
      orderQuote
    );
  } catch (err) {
    await reply(`⚠️ TikTok profile error: ${extractHttpError(err)}`);
  }
}

cmd(
  {
    pattern: 'ttprofile',
    alias: ['ttinfo', 'ttstalk', 'tiktokuser'],
    desc: '🎵 View any TikTok profile stats, followers, likes, bio & DP (no API key).',
    category: 'search',
    react: '🎵',
    filename: __filename
  },
  (conn, mek, m, ctx) => handleTtProfile(conn, mek, m, ctx)
);

// ==================== 5. INSTAGRAM PROFILE INFO ====================
async function handleIgProfile(conn, mek, m, ctx, overrideArg = '') {
  const { from, prefix, q, quoted, reply } = ctx;
  const { botName, orderQuote } = makeQuote(conn, ctx, mek, 'Instagram Profile');

  try {
    const raw = String(overrideArg || q || '').trim() || (quoted?.body || quoted?.text || '').trim();
    if (!raw) {
      return reply(
        `📸 *Usage:* \`${prefix}igprofile <@username or Instagram URL>\`\n` +
          `Example: \`${prefix}igprofile @cristiano\``
      );
    }

    const ig = await fetchInstagramProfileInfo(raw);
    const verifiedBadge = ig.verified ? ' ✅' : '';
    const text =
      `╭─ 📸 *INSTAGRAM PROFILE INFO*\n` +
      `│ 👤 *Name:* ${ig.fullName}${verifiedBadge}\n` +
      `│ 🔖 *Username:* @${ig.username}\n` +
      `│ 🔒 *Account:* ${ig.isPrivate ? 'Private 🔒' : 'Public 🌐'}${ig.isBusiness ? ' · Business' : ''}\n` +
      (ig.category ? `│ 📂 *Category:* ${ig.category}\n` : '') +
      (ig.followers !== null ? `│ 👥 *Followers:* ${formatCompactNumber(ig.followers)}\n` : '') +
      (ig.following !== null ? `│ ➡️ *Following:* ${formatCompactNumber(ig.following)}\n` : '') +
      (ig.posts !== null ? `│ 🖼️ *Posts:* ${formatCompactNumber(ig.posts)}\n` : '') +
      `╰─────────────\n\n` +
      (ig.bio ? `📝 *Bio:*\n${ig.bio.slice(0, 500)}\n\n` : '') +
      (ig.externalUrl ? `🌐 *Link:* ${ig.externalUrl}\n` : '') +
      `🔗 ${ig.profileUrl}\n_${botName} · Zero-Key IG Inspector_`;

    await sendProfileCard(conn, from, {
      imageUrl: ig.avatarUrl,
      text,
      quoted: orderQuote
    });
  } catch (err) {
    await reply(`⚠️ Instagram profile error: ${extractHttpError(err)}`);
  }
}

cmd(
  {
    pattern: 'igprofile',
    alias: ['iginfo', 'igstalk', 'instauser'],
    desc: '📸 View Instagram profile stats, followers, bio & HD DP (no API key).',
    category: 'search',
    react: '📸',
    filename: __filename
  },
  (conn, mek, m, ctx) => handleIgProfile(conn, mek, m, ctx)
);

// ==================== 6. FACEBOOK PROFILE / PAGE INFO ====================
async function handleFbProfile(conn, mek, m, ctx, overrideArg = '') {
  const { from, prefix, q, quoted, reply } = ctx;
  const { botName, orderQuote } = makeQuote(conn, ctx, mek, 'Facebook Info');

  try {
    const raw = String(overrideArg || q || '').trim() || (quoted?.body || quoted?.text || '').trim();
    if (!raw) {
      return reply(
        `📘 *Usage:* \`${prefix}fbprofile <facebook_url_or_pagename>\`\n` +
          `Example: \`${prefix}fbprofile nasa\` or \`${prefix}fbprofile https://www.facebook.com/nasa\``
      );
    }

    const fb = await fetchFacebookProfileInfo(raw);
    const verifiedBadge = fb.verified ? ' ✅' : '';
    const text =
      `╭─ 📘 *FACEBOOK PAGE / PROFILE*\n` +
      `│ 🏷️ *Name:* ${fb.name}${verifiedBadge}\n` +
      (fb.pageId ? `│ 🆔 *Page ID:* \`${fb.pageId}\`\n` : '') +
      (fb.category ? `│ 📂 *Category:* ${fb.category}\n` : '') +
      `│ 👥 *Followers:* ${fb.followers || 'N/A'}\n` +
      (fb.phone ? `│ 📞 *Phone:* ${fb.phone}\n` : '') +
      (fb.instagram ? `│ 📸 *Instagram:* @${fb.instagram}\n` : '') +
      `╰─────────────\n\n` +
      (fb.description ? `📝 *About:*\n${fb.description.slice(0, 550)}\n\n` : '') +
      `🔗 ${fb.pageUrl}\n_${botName} · Zero-Key FB Inspector_`;

    await sendProfileCard(conn, from, {
      imageUrl: fb.profilePicUrl || fb.coverPhotoUrl,
      text,
      quoted: orderQuote
    });
  } catch (err) {
    await reply(`⚠️ Facebook info error: ${extractHttpError(err)}`);
  }
}

cmd(
  {
    pattern: 'fbprofile',
    alias: ['fbinfo', 'fbpage', 'fbstalk'],
    desc: '📘 View Facebook Page/Profile followers, category, bio & DP (no API key).',
    category: 'search',
    react: '📘',
    filename: __filename
  },
  (conn, mek, m, ctx) => handleFbProfile(conn, mek, m, ctx)
);

// ==================== 7. UNIFIED SMART PROFILE & CHANNEL ROUTER (.profile) ====================
cmd(
  {
    pattern: 'profile',
    alias: ['pinfo', 'stalk', 'chinfo', 'info'],
    desc: '🌐 Universal Profile & Channel Info for WhatsApp, WA Channel, FB, TikTok, IG & YouTube.',
    category: 'search',
    react: '🌐',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, q, quoted, reply } = ctx;
    const input = String(q || '').trim() || (quoted?.body || quoted?.text || '').trim();

    // Auto-route if reply/mention without text
    if (!input && (m.mentionUser?.length || m.quoted?.sender)) {
      return handleWaProfile(conn, mek, m, ctx, '');
    }

    if (!input) {
      const { botName, mentionJid, mentionTag, orderQuote } = makeQuote(conn, ctx, mek, 'Profile & Channel Hub');
      const guideText =
        `╭─ 🌐 *PROFILE & CHANNEL INSPECTOR*\n` +
        `│ 👤 *User:* @${mentionTag}\n` +
        `│ ⚡ *API Key:* Not Required (100% Free)\n` +
        `╰─────────────\n\n` +
        `Send \`${prefix}profile <link or username>\` or use a direct command:\n\n` +
        `💬 *WhatsApp Profile:* \`${prefix}waprofile 9477...\` (or reply/@tag)\n` +
        `📢 *WhatsApp Channel:* \`${prefix}wachannel https://whatsapp.com/channel/...\`\n` +
        `📺 *YouTube Channel:* \`${prefix}ytchannel @MrBeast\`\n` +
        `🎵 *TikTok Profile:* \`${prefix}ttprofile @mrbeast\`\n` +
        `📸 *Instagram Profile:* \`${prefix}igprofile @cristiano\`\n` +
        `📘 *Facebook Page:* \`${prefix}fbprofile nasa\`\n` +
        `🎨 *Photo & Sticker Studio:* Reply to any photo with \`${prefix}photo\` or \`${prefix}sticker\``;

      return conn.sendList(
        from,
        {
          title: `🌐 ${botName} · PROFILE HUB`,
          text: guideText,
          footer: `Auto-detects WA, WA Channel, YT, TikTok, IG & FB links`,
          buttonText: '🌐 Try Live Examples',
          image: getBannerBuffer(),
          mentions: mentionJid ? [mentionJid] : [],
          sections: [
            {
              title: '⚡ Instant Test Lookups',
              rows: [
                {
                  header: 'WHATSAPP',
                  title: '💬 Inspect My WhatsApp Profile',
                  description: 'Check your WA DP, bio & business status',
                  id: `${prefix}waprofile`
                },
                {
                  header: 'WA CHANNEL',
                  title: '📢 WhatsApp Official Channel',
                  description: 'Inspect WhatsApp Channel metadata',
                  id: `${prefix}wachannel https://whatsapp.com/channel/0029Va4K0PZ5a245D2dK2I13`
                },
                {
                  header: 'YOUTUBE',
                  title: '📺 YouTube Channel (@MrBeast)',
                  description: 'Inspect subscribers, views & channel bio',
                  id: `${prefix}ytchannel @MrBeast`
                },
                {
                  header: 'TIKTOK',
                  title: '🎵 TikTok Profile (@mrbeast)',
                  description: 'Inspect followers, likes & recent videos',
                  id: `${prefix}ttprofile @mrbeast`
                },
                {
                  header: 'FACEBOOK',
                  title: '📘 Facebook Page (NASA)',
                  description: 'Inspect FB followers, category & bio',
                  id: `${prefix}fbprofile nasa`
                }
              ]
            }
          ]
        },
        orderQuote
      );
    }

    // Platform prefix keywords: ".profile yt @MrBeast", ".profile tt user", etc.
    const prefixM = input.match(/^(wa|whatsapp|wac|wachannel|channel|yt|youtube|tt|tiktok|ig|insta|instagram|fb|facebook)\s+([\s\S]+)$/i);
    if (prefixM) {
      const plat = prefixM[1].toLowerCase();
      const target = prefixM[2].trim();
      if (plat === 'wa' || plat === 'whatsapp') return handleWaProfile(conn, mek, m, ctx, target);
      if (plat === 'wac' || plat === 'wachannel' || plat === 'channel') return handleWaChannel(conn, mek, m, ctx, target);
      if (plat === 'yt' || plat === 'youtube') return handleYtChannel(conn, mek, m, ctx, target);
      if (plat === 'tt' || plat === 'tiktok') return handleTtProfile(conn, mek, m, ctx, target);
      if (plat === 'ig' || plat === 'insta' || plat === 'instagram') return handleIgProfile(conn, mek, m, ctx, target);
      if (plat === 'fb' || plat === 'facebook') return handleFbProfile(conn, mek, m, ctx, target);
    }

    // URL / pattern auto-detection
    if (parseWhatsAppChannelKey(input)) {
      return handleWaChannel(conn, mek, m, ctx, input);
    }
    if (/youtube\.com|youtu\.be/i.test(input)) {
      return handleYtChannel(conn, mek, m, ctx, input);
    }
    if (/tiktok\.com/i.test(input)) {
      return handleTtProfile(conn, mek, m, ctx, input);
    }
    if (/instagram\.com/i.test(input)) {
      return handleIgProfile(conn, mek, m, ctx, input);
    }
    if (/facebook\.com|fb\.com|fb\.watch/i.test(input)) {
      return handleFbProfile(conn, mek, m, ctx, input);
    }
    if (/^\+?\d{7,16}$/.test(input.replace(/[\s-]/g, '')) || /@(?:s\.whatsapp\.net|lid)$/i.test(input)) {
      return handleWaProfile(conn, mek, m, ctx, input);
    }

    return reply(
      `🤔 Specify the platform or paste a full link:\n` +
        `▪ \`${prefix}waprofile 94771234567\`\n` +
        `▪ \`${prefix}wachannel https://whatsapp.com/channel/...\`\n` +
        `▪ \`${prefix}ytchannel @${input.replace(/^@/, '')}\`\n` +
        `▪ \`${prefix}ttprofile @${input.replace(/^@/, '')}\`\n` +
        `▪ \`${prefix}igprofile @${input.replace(/^@/, '')}\`\n` +
        `▪ \`${prefix}fbprofile ${input}\``
    );
  }
);
