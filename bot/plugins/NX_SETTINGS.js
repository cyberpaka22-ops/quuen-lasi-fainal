'use strict';
require('../lib/licenseGuard').guardFile('bot/plugins/NX_SETTINGS.js');

const { cmd } = require('../command');
const {
  getBannerBuffer,
  buildOrderQuote,
  resolveMentionJid
} = require('../lib/buttons');

const TOGGLE_LABELS = {
  AUTO_READ_STATUS: 'Auto Read Status',
  AUTO_REACT_STATUS: 'Auto React Status',
  AUTO_REPLY_STATUS: 'Status Auto Reply',
  AUTO_READ_MESSAGES: 'Auto Read Chats',
  AUTO_REACT: 'Auto React Chats',
  AUTO_TYPING: 'Auto Typing',
  AUTO_RECORDING: 'Auto Recording',
  ANTI_CALL: 'Anti Call Reject',
  ANTI_DELETE: 'Anti Delete Recovery',
  WELCOME_ENABLED: 'Group Welcome',
  AI_ENABLED: 'Nexa AI Assistant',
  AI_PREFIXLESS_WAKE: 'Prefixless "Nexa" Wake',
  AI_VOICE_WAKE: 'Voice Note "Nexa" Wake'
};

function buildSettingsSections(prefix, runtimeSettings) {
  const rows = Object.entries(TOGGLE_LABELS).map(([key, label]) => {
    const current = Boolean(runtimeSettings[key]);
    return {
      header: current ? 'ENABLED' : 'DISABLED',
      title: `${label} [${current ? 'ON' : 'OFF'}]`,
      description: `Switch ${label} ${current ? 'OFF' : 'ON'}`,
      id: `${prefix}toggleset ${key}`
    };
  });

  const modeRows = ['public', 'private', 'groups', 'inbox'].map((mode) => ({
    header: 'ACCESS MODE',
    title: `Mode: ${mode.toUpperCase()}${runtimeSettings.BOT_MODE === mode ? ' (Active)' : ''}`,
    description: `Set bot mode to ${mode}`,
    id: `${prefix}setmode ${mode}`
  }));

  return [
    { title: 'Automation & Protection', highlight_label: `${Object.keys(TOGGLE_LABELS).length} Toggles`, rows },
    { title: 'Bot Access Mode', highlight_label: String(runtimeSettings.BOT_MODE || 'public').toUpperCase(), rows: modeRows }
  ];
}

cmd(
  {
    pattern: 'settings',
    alias: ['setting', 'botset', 'config', 'settingslist', 'setlist'],
    desc: 'Control bot toggles and Status Auto Reply via selected buttons.',
    category: 'owner',
    react: '▪',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, pushname, sender, senderNumber, isMe, isOwner, runtimeSettings, reply }) => {
    try {
      if (!isOwner) return reply('Owner only command.');

      const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
      const mentionJid = resolveMentionJid(from, sender, conn, isMe);
      const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber;
      const orderQuote = buildOrderQuote({
        botName,
        mentionTag,
        displayName: pushname,
        statusLabel: 'Control Panel',
        messageId: mek?.key?.id
      });

      const summary =
        `╭─ ⚙️ *${botName.toUpperCase()} SETTINGS*\n` +
        `│ 👤 *User:* @${mentionTag}\n` +
        `│ ⚡ *Prefix:* ${runtimeSettings.PREFIX} · *Mode:* ${String(runtimeSettings.BOT_MODE || 'public').toUpperCase()}\n` +
        `│ 👁️ *Read Status:* ${runtimeSettings.AUTO_READ_STATUS ? 'ON' : 'OFF'}\n` +
        `│ ⚡ *React Status:* ${runtimeSettings.AUTO_REACT_STATUS ? 'ON' : 'OFF'}\n` +
        `│ 💬 *Status Reply:* ${runtimeSettings.AUTO_REPLY_STATUS ? 'ON' : 'OFF'}\n` +
        `│ 📵 *Anti Call:* ${runtimeSettings.ANTI_CALL ? 'ON' : 'OFF'}\n` +
        `│ 🛡️ *Anti Delete:* ${runtimeSettings.ANTI_DELETE ? 'ON' : 'OFF'}\n` +
        `╰─────────────\n\n` +
        `Status Reply Message:\n_${runtimeSettings.STATUS_REPLY_MESSAGE || ''}_\n\n` +
        `Commands:\n` +
        `▪ ${prefix}setreply <msg>\n` +
        `▪ ${prefix}setmode <public|private|groups|inbox>\n` +
        `▪ ${prefix}setprefix <char>`;

      await conn.sendList(
        from,
        {
          title: `${botName} · CONTROL PANEL`,
          text: summary,
          footer: `${botName} · Changes persist to database`,
          buttonText: 'Configure Settings',
          image: getBannerBuffer(),
          mentions: mentionJid ? [mentionJid] : [],
          offerText: `${botName} · Control Panel`,
          offerCode: 'SETTINGS',
          offerExpiration: Date.now() + 30 * 24 * 60 * 60 * 1000,
          sections: buildSettingsSections(prefix, runtimeSettings)
        },
        orderQuote
      );
    } catch (e) {
      await reply(`Settings error: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'toggleset',
    dontAddCommandList: true,
    desc: 'Toggle a boolean bot setting.',
    category: 'owner',
    filename: __filename
  },
  async (conn, mek, m, { from, q, prefix, pushname, sender, senderNumber, isMe, isOwner, runtimeSettings, updateSetting, reply }) => {
    if (!isOwner) return reply('Owner only.');
    const key = (q || '').trim().toUpperCase();
    if (!Object.prototype.hasOwnProperty.call(TOGGLE_LABELS, key)) {
      return reply('Invalid setting key.');
    }
    const nextVal = !Boolean(runtimeSettings[key]);
    await updateSetting(key, nextVal);

    const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
    const mentionJid = resolveMentionJid(from, sender, conn, isMe);
    const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber;
    const orderQuote = buildOrderQuote({
      botName,
      mentionTag,
      displayName: pushname,
      statusLabel: 'Setting Updated',
      messageId: mek?.key?.id
    });

    await conn.sendList(
      from,
      {
        title: `${botName} · SETTING UPDATED`,
        text: `▪ User: @${mentionTag}\n▪ *${TOGGLE_LABELS[key]}* is now *${nextVal ? 'ON' : 'OFF'}*.`,
        footer: `${botName} · Saved`,
        buttonText: 'Select Setting',
        mentions: mentionJid ? [mentionJid] : [],
        sections: buildSettingsSections(prefix, runtimeSettings)
      },
      orderQuote
    );
  }
);

cmd(
  {
    pattern: 'setmode',
    desc: 'Change bot mode (public, private, groups, inbox).',
    category: 'owner',
    react: '▪',
    filename: __filename
  },
  async (conn, mek, m, { q, isOwner, updateSetting, reply }) => {
    if (!isOwner) return reply('Owner only.');
    const mode = (q || '').trim().toLowerCase();
    if (!['public', 'private', 'groups', 'inbox'].includes(mode)) {
      return reply('Valid modes: public, private, groups, inbox');
    }
    await updateSetting('BOT_MODE', mode);
    await reply(`Bot mode updated to *${mode.toUpperCase()}*.`);
  }
);

cmd(
  {
    pattern: 'setprefix',
    desc: 'Change bot command prefix.',
    category: 'owner',
    react: '▪',
    filename: __filename
  },
  async (conn, mek, m, { q, isOwner, updateSetting, reply }) => {
    if (!isOwner) return reply('Owner only.');
    const nextPrefix = (q || '').trim();
    if (!nextPrefix || nextPrefix.length > 3) {
      return reply('Provide a prefix between 1 and 3 characters. Example: .setprefix !');
    }
    await updateSetting('PREFIX', nextPrefix);
    await reply(`Command prefix updated to *${nextPrefix}*`);
  }
);

cmd(
  {
    pattern: 'setreply',
    alias: ['statusreplymsg'],
    desc: 'Set Status Auto Reply message. Supports {name} and {bot}.',
    category: 'owner',
    react: '▪',
    filename: __filename
  },
  async (conn, mek, m, { from, q, prefix, pushname, sender, senderNumber, isMe, isOwner, runtimeSettings, updateSetting, reply }) => {
    if (!isOwner) return reply('Owner only.');
    if (!q) {
      return reply(
        `Status Auto Reply: *${runtimeSettings.AUTO_REPLY_STATUS ? 'ON' : 'OFF'}*\n` +
        `Message: _${runtimeSettings.STATUS_REPLY_MESSAGE}_\n\n` +
        `Usage: ${prefix}setreply Status viewed — {name}`
      );
    }
    await updateSetting('STATUS_REPLY_MESSAGE', q.trim());
    await updateSetting('AUTO_REPLY_STATUS', true);

    const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
    const mentionJid = resolveMentionJid(from, sender, conn, isMe);
    const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber;
    const orderQuote = buildOrderQuote({
      botName,
      mentionTag,
      displayName: pushname,
      statusLabel: 'Status Auto Reply',
      messageId: mek?.key?.id
    });

    await conn.sendList(
      from,
      {
        title: `${botName} · STATUS AUTO REPLY`,
        text: `▪ User: @${mentionTag}\n▪ Status Auto Reply is now *ON*.\n\nMessage:\n_${q.trim()}_`,
        footer: 'Variables: {name}, {bot}',
        buttonText: 'Configure Status',
        mentions: mentionJid ? [mentionJid] : [],
        sections: buildSettingsSections(prefix, runtimeSettings)
      },
      orderQuote
    );
  }
);
