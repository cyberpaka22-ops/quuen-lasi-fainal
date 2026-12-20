'use strict';
require('../lib/licenseGuard').guardFile('bot/plugins/NX_MAIN.js');

const { cmd, commands } = require('../command');
const { runtime } = require('../lib/functions');
const {
  getBannerBuffer,
  buildOrderQuote,
  resolveMentionJid
} = require('../lib/buttons');

const CATEGORY_ORDER = [
  'main',
  'ai',
  'group',
  'downloader',
  'cloud',
  'web tools',
  'search',
  'utilities',
  'owner',
  'adult'
];

const CATEGORY_META = {
  main: {
    icon: '⚡',
    label: 'Main & Core',
    desc: 'Menu, ping, system status & owner info'
  },
  ai: {
    icon: '🤖',
    label: 'AI & Gemini',
    desc: 'Keyless Gemini 2.5, GPT-5, Claude & AI Art'
  },
  group: {
    icon: '👥',
    label: 'Group Commands',
    desc: 'Admin controls, tagall, hidetag, mute, polls & links'
  },
  downloader: {
    icon: '📥',
    label: 'Media Downloader',
    desc: 'YouTube, TikTok, FB, IG, Spotify & APK'
  },
  cloud: {
    icon: '☁️',
    label: 'Cloud Storage',
    desc: 'Pomf2, Qu.ax, TmpFiles & GoFile upload/dl'
  },
  'web tools': {
    icon: '🌐',
    label: 'Web Tools',
    desc: 'Web screenshot, scraper & link utilities'
  },
  search: {
    icon: '🔎',
    label: 'Search & Anime',
    desc: 'Google, Anime, Wiki, Lyrics, GitHub & NPM'
  },
  utilities: {
    icon: '🛠️',
    label: 'Other & Utilities',
    desc: 'Translator, weather, QR, currency, dict & quotes'
  },
  owner: {
    icon: '👑',
    label: 'Owner & Status',
    desc: 'Status uploader, bot settings, prefix & mode'
  },
  adult: {
    icon: '🔞',
    label: '18+ Media Vault',
    desc: 'XVideos, Pornhub, xHamster & Eporner'
  }
};

function getCategoryInfo(catKey = 'misc') {
  const key = String(catKey || 'misc').toLowerCase().trim();
  return (
    CATEGORY_META[key] || {
      icon: '📂',
      label: key.replace(/\b\w/g, (ch) => ch.toUpperCase()),
      desc: 'Specialized bot commands'
    }
  );
}

function getGroupedCommands() {
  const grouped = new Map();
  for (const c of commands) {
    if (!c.pattern || c.dontAddCommandList) continue;
    const cat = String(c.category || 'misc').toLowerCase().trim();
    if (!grouped.has(cat)) grouped.set(cat, []);
    grouped.get(cat).push(c);
  }

  const ordered = new Map();
  for (const key of CATEGORY_ORDER) {
    if (grouped.has(key)) {
      ordered.set(key, grouped.get(key));
      grouped.delete(key);
    }
  }
  for (const [key, list] of grouped.entries()) {
    ordered.set(key, list);
  }
  return ordered;
}

function getTimeMeta() {
  const now = new Date();
  const tz = process.env.BOT_TIMEZONE || 'Asia/Colombo';
  const timeStr = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(now);
  const dateStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now);
  const hour = Number(timeStr.split(':')[0] || 0);
  let wish = 'Good Night';
  if (hour >= 5 && hour < 12) wish = 'Good Morning';
  else if (hour >= 12 && hour < 17) wish = 'Good Afternoon';
  else if (hour >= 17 && hour < 21) wish = 'Good Evening';
  return { timeStr, dateStr, wish };
}

async function sendCategoryMenu(conn, mek, ctx, catKeyInput) {
  const { from, prefix, pushname, sender, senderNumber, isMe, runtimeSettings, reply } = ctx;
  const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
  const grouped = getGroupedCommands();
  const normalized = String(catKeyInput || '').toLowerCase().trim();

  // Match exact category key or partial label
  let targetKey = grouped.has(normalized) ? normalized : '';
  if (!targetKey && normalized) {
    for (const key of grouped.keys()) {
      const meta = getCategoryInfo(key);
      if (key.includes(normalized) || meta.label.toLowerCase().includes(normalized)) {
        targetKey = key;
        break;
      }
    }
  }

  if (!targetKey || !grouped.has(targetKey)) {
    return reply(`❌ Category not found. Type \`${prefix}menu\` to view all categories.`);
  }

  const list = grouped.get(targetKey);
  const meta = getCategoryInfo(targetKey);
  const mentionJid = resolveMentionJid(from, sender, conn, isMe);
  const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber;
  const orderQuote = buildOrderQuote({
    botName,
    mentionTag,
    displayName: pushname,
    itemCount: list.length,
    statusLabel: meta.label,
    messageId: mek?.key?.id
  });

  const cmdLines = list
    .map((c, idx) => {
      const aliases = Array.isArray(c.alias) && c.alias.length
        ? ` _(${c.alias.slice(0, 2).map((a) => prefix + a).join(', ')})_`
        : '';
      return `*${idx + 1}.* \`${prefix}${c.pattern}\`${aliases}\n   ↳ ${c.desc || 'Run command'}`;
    })
    .join('\n\n');

  const cardText =
    `╭─ ${meta.icon} *${meta.label.toUpperCase()}*\n` +
    `│ 👤 *User:* @${mentionTag}\n` +
    `│ 📦 *Commands:* ${list.length}\n` +
    `│ ⚡ *Prefix:* ${prefix}\n` +
    `╰─────────────\n\n` +
    `${cmdLines}`;

  const sections = [
    {
      title: `${meta.icon} ${meta.label.toUpperCase()} (${list.length})`,
      highlight_label: `${list.length} Commands`,
      rows: list.map((c) => ({
        header: meta.icon,
        title: `${prefix}${c.pattern}`,
        description: String(c.desc || 'Execute command').slice(0, 72),
        id: `${prefix}${c.pattern}`
      }))
    },
    {
      title: '🧭 NAVIGATION',
      rows: [
        {
          header: 'BACK',
          title: '⬅️ Back to Categories',
          description: 'Return to main category selector',
          id: `${prefix}menu`
        },
        ...Array.from(grouped.keys())
          .filter((k) => k !== targetKey)
          .slice(0, 5)
          .map((k) => {
            const mInfo = getCategoryInfo(k);
            return {
              header: `${grouped.get(k).length}`,
              title: `${mInfo.icon} ${mInfo.label}`,
              description: `Open ${mInfo.label} menu`,
              id: `${prefix}menucat ${k}`
            };
          })
      ]
    }
  ];

  await conn.sendList(
    from,
    {
      title: `✦ ${botName} · ${meta.label.toUpperCase()}`,
      text: cardText,
      footer: `${botName} · Select a command or return to Categories`,
      buttonText: `⚡ ${meta.label}`,
      image: getBannerBuffer(),
      mentions: mentionJid ? [mentionJid] : [],
      offerText: `✦ ${botName} · ${meta.label}`,
      offerCode: targetKey.toUpperCase().replace(/\s+/g, ''),
      offerExpiration: Date.now() + 30 * 24 * 60 * 60 * 1000,
      sections
    },
    orderQuote
  );
}

cmd(
  {
    pattern: 'menu',
    alias: ['help', 'commands', 'listmenu', 'list'],
    desc: 'Open Queen Lasii Mini category-based interactive command menu.',
    category: 'main',
    react: '⚡',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, q, pushname, sender, senderNumber, isMe, runtimeSettings, reply } = ctx;
    try {
      if (q && q.trim()) {
        return await sendCategoryMenu(conn, mek, ctx, q.trim());
      }

      const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
      const uptime = runtime(process.uptime());
      const memMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
      const { timeStr, dateStr, wish } = getTimeMeta();
      const grouped = getGroupedCommands();
      const totalCmds = Array.from(grouped.values()).reduce((sum, arr) => sum + arr.length, 0);

      const mentionJid = resolveMentionJid(from, sender, conn, isMe);
      const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber;
      const orderQuote = buildOrderQuote({
        botName,
        mentionTag,
        displayName: pushname,
        itemCount: totalCmds,
        statusLabel: 'Command Suite',
        messageId: mek?.key?.id
      });

      const categoryPreview = Array.from(grouped.entries())
        .map(([key, list]) => {
          const meta = getCategoryInfo(key);
          return `│ ${meta.icon} *${meta.label}* (${list.length})`;
        })
        .join('\n');

      const menuText =
        `╭─ ⚡ *${botName.toUpperCase()} COMMAND HUB*\n` +
        `│ 👤 *User:* @${mentionTag}\n` +
        `│ ✨ *Wish:* ${wish}\n` +
        `│ 🛡️ *Mode:* ${String(runtimeSettings.BOT_MODE || 'public').toUpperCase()} · *Prefix:* ${prefix}\n` +
        `│ 🕒 *Time:* ${timeStr} · ${dateStr}\n` +
        `│ ⏱️ *Uptime:* ${uptime} · *RAM:* ${memMb} MB\n` +
        `├─ 📂 *AVAILABLE CATEGORIES*\n` +
        `${categoryPreview}\n` +
        `╰─────────────\n\n` +
        `👇 *Select a category below* or type \`${prefix}menu <category>\``;

      const categoryRows = Array.from(grouped.entries()).map(([key, list]) => {
        const meta = getCategoryInfo(key);
        const sample = list
          .slice(0, 3)
          .map((c) => `${prefix}${c.pattern}`)
          .join(', ');
        return {
          header: `${list.length} CMDS`,
          title: `${meta.icon} ${meta.label}`,
          description: `${sample} — ${meta.desc}`.slice(0, 72),
          id: `${prefix}menucat ${key}`
        };
      });

      const sections = [
        {
          title: '📂 SELECT A CATEGORY',
          highlight_label: `${grouped.size} Categories`,
          rows: categoryRows
        },
        {
          title: '⚡ QUICK SHORTCUTS',
          rows: [
            { header: 'ALL', title: '📜 Full Text Command List', description: 'Show all commands in one compact message', id: `${prefix}allmenu` },
            { header: 'STATUS', title: '📲 Status Uploader Guide', description: 'Post FB/TikTok/YT links to WhatsApp Status', id: `${prefix}status` },
            { header: 'SETTINGS', title: '⚙️ Bot Control Panel', description: 'Manage auto-read, auto-reply & bot mode', id: `${prefix}settings` },
            { header: 'PING', title: '🚀 Speed & RAM Check', description: 'Measure socket latency & runtime health', id: `${prefix}ping` }
          ]
        }
      ];

      await conn.sendList(
        from,
        {
          title: `✦ ${botName} · ROYAL SUITE`,
          text: menuText,
          footer: `${botName} · ${totalCmds} Commands across ${grouped.size} Categories`,
          buttonText: '📂 Select Category',
          image: getBannerBuffer(),
          mentions: mentionJid ? [mentionJid] : [],
          offerText: `✦ ${botName} · ${pushname || 'VIP'}`,
          offerCode: 'QLM',
          offerExpiration: Date.now() + 30 * 24 * 60 * 60 * 1000,
          sections
        },
        orderQuote
      );
    } catch (e) {
      await reply(`Menu error: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'menucat',
    alias: ['catmenu'],
    dontAddCommandList: true,
    desc: 'Open commands for a selected category.',
    category: 'main',
    react: '📂',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    try {
      await sendCategoryMenu(conn, mek, ctx, ctx.q);
    } catch (e) {
      await ctx.reply(`Category menu error: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'allmenu',
    alias: ['fullmenu'],
    desc: 'Show all active commands grouped by category in one message.',
    category: 'main',
    react: '📜',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, pushname, sender, senderNumber, isMe, runtimeSettings, reply }) => {
    try {
      const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
      const grouped = getGroupedCommands();
      const totalCmds = Array.from(grouped.values()).reduce((sum, arr) => sum + arr.length, 0);
      const mentionJid = resolveMentionJid(from, sender, conn, isMe);
      const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber;

      const blocks = Array.from(grouped.entries()).map(([key, list]) => {
        const meta = getCategoryInfo(key);
        const cmdsText = list.map((c) => `▪ \`${prefix}${c.pattern}\``).join('  ');
        return `${meta.icon} *${meta.label.toUpperCase()} (${list.length})*\n${cmdsText}`;
      });

      const orderQuote = buildOrderQuote({
        botName,
        mentionTag,
        displayName: pushname,
        itemCount: totalCmds,
        statusLabel: 'Full Directory',
        messageId: mek?.key?.id
      });

      await conn.sendMessage(
        from,
        {
          text:
            `╭─ 📜 *${botName.toUpperCase()} ALL COMMANDS*\n` +
            `│ 👤 *User:* @${mentionTag}\n` +
            `│ 📦 *Total:* ${totalCmds} Commands\n` +
            `╰─────────────\n\n` +
            blocks.join('\n\n') +
            `\n\n💡 _Use ${prefix}menu to open interactive categories._`,
          mentions: mentionJid ? [mentionJid] : []
        },
        { quoted: orderQuote }
      );
    } catch (e) {
      await reply(`All menu error: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'ping',
    alias: ['speed'],
    desc: 'Check bot response latency and memory usage.',
    category: 'main',
    react: '⚡',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, pushname, sender, senderNumber, isMe, runtimeSettings, reply }) => {
    try {
      const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
      const start = Date.now();
      await conn.sendMessage(from, { text: 'Checking latency...' }, { quoted: mek });
      const latency = Date.now() - start;
      const ram = Math.round(process.memoryUsage().rss / 1024 / 1024);

      const mentionJid = resolveMentionJid(from, sender, conn, isMe);
      const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber;
      const orderQuote = buildOrderQuote({
        botName,
        mentionTag,
        displayName: pushname,
        statusLabel: 'Latency Metrics',
        messageId: mek?.key?.id
      });

      await conn.sendList(
        from,
        {
          title: `✦ ${botName} · SYSTEM PING`,
          text:
            `╭─ ⚡ *SYSTEM METRICS*\n` +
            `│ 👤 *User:* @${mentionTag}\n` +
            `│ 🚀 *Latency:* ${latency} ms\n` +
            `│ 💾 *RAM:* ${ram} MB / 512 MB\n` +
            `│ ⏱️ *Uptime:* ${runtime(process.uptime())}\n` +
            `╰─────────────`,
          footer: `${botName} · Zero-Lag Engine`,
          buttonText: 'Select Action',
          mentions: mentionJid ? [mentionJid] : [],
          sections: [
            {
              title: 'Quick Navigation',
              rows: [
                { header: 'PING', title: 'Run Latency Test Again', description: 'Re-measure response time', id: `${prefix}ping` },
                { header: 'MENU', title: 'Open Category Menu', description: 'Browse command categories', id: `${prefix}menu` },
                { header: 'SETTINGS', title: 'Bot Settings', description: 'Status reply & bot toggles', id: `${prefix}settings` },
                { header: 'ALIVE', title: 'System Status', description: 'Check runtime health', id: `${prefix}alive` }
              ]
            }
          ]
        },
        orderQuote
      );
    } catch (e) {
      await reply(`Ping error: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'alive',
    desc: 'Check if Queen Lasii Mini is online with royal banner and quick navigation.',
    category: 'main',
    react: '✨',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, pushname, sender, senderNumber, isMe, runtimeSettings, reply }) => {
    try {
      const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
      const ram = Math.round(process.memoryUsage().rss / 1024 / 1024);
      const mentionJid = resolveMentionJid(from, sender, conn, isMe);
      const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber;
      const orderQuote = buildOrderQuote({
        botName,
        mentionTag,
        displayName: pushname,
        statusLabel: 'Online Active',
        messageId: mek?.key?.id
      });

      await conn.sendList(
        from,
        {
          title: `✦ ${botName} · ONLINE`,
          text:
            `╭─ ✨ *RUNTIME STATUS*\n` +
            `│ 👤 *User:* @${mentionTag}\n` +
            `│ ⏱️ *Uptime:* ${runtime(process.uptime())}\n` +
            `│ 💾 *Memory:* ${ram} MB / 512 MB\n` +
            `│ 👁️ *Status Read:* ${runtimeSettings.AUTO_READ_STATUS ? 'ON' : 'OFF'}\n` +
            `│ 💬 *Status Reply:* ${runtimeSettings.AUTO_REPLY_STATUS ? 'ON' : 'OFF'}\n` +
            `╰─────────────`,
          footer: botName,
          buttonText: 'Select Option',
          image: getBannerBuffer(),
          mentions: mentionJid ? [mentionJid] : [],
          offerText: `✦ ${botName} · ${pushname || 'Online'}`,
          offerCode: 'ONLINE',
          offerExpiration: Date.now() + 30 * 24 * 60 * 60 * 1000,
          sections: [
            {
              title: 'Quick Navigation',
              rows: [
                { header: 'MENU', title: 'Open Category Menu', description: 'Browse bot categories', id: `${prefix}menu` },
                { header: 'SETTINGS', title: 'Bot Settings', description: 'Configure toggles & auto reply', id: `${prefix}settings` },
                { header: 'PING', title: 'Latency Check', description: 'Measure socket speed', id: `${prefix}ping` },
                { header: 'OWNER', title: 'Owner Contact', description: 'Get bot owner vCard', id: `${prefix}owner` }
              ]
            }
          ]
        },
        orderQuote
      );
    } catch (e) {
      await reply(`Alive error: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'owner',
    desc: 'Show Queen Lasii Mini bot owner contact.',
    category: 'main',
    react: '👑',
    filename: __filename
  },
  async (conn, mek, m, { from, runtimeSettings, botNumber, reply }) => {
    try {
      const ownerNum = runtimeSettings.OWNER_NUMBER || botNumber;
      const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
      const vcard =
        'BEGIN:VCARD\n' +
        'VERSION:3.0\n' +
        `FN:${botName} Owner\n` +
        `TEL;type=CELL;type=VOICE;waid=${ownerNum}:+${ownerNum}\n` +
        'END:VCARD';

      await conn.sendMessage(
        from,
        {
          contacts: {
            displayName: `${botName} Owner`,
            contacts: [{ vcard }]
          }
        },
        { quoted: mek }
      );
    } catch (e) {
      await reply(`Owner error: ${e.message}`);
    }
  }
);
