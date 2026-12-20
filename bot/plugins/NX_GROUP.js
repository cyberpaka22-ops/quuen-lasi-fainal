'use strict';
require('../lib/licenseGuard').guardFile('bot/plugins/NX_GROUP.js');

const { cmd } = require('../command');
const { getCollection } = require('../lib/db');

function resolveTarget(m, q) {
  if (m.mentionUser && m.mentionUser.length > 0) return m.mentionUser[0];
  if (m.quoted?.sender) return m.quoted.sender;
  const num = (q || '').replace(/[^0-9]/g, '');
  return num ? `${num}@s.whatsapp.net` : null;
}

cmd(
  {
    pattern: 'promote',
    desc: 'Promote a group member to admin.',
    category: 'group',
    react: '👑',
    filename: __filename
  },
  async (conn, mek, m, { from, q, isGroup, isAdmins, isBotAdmins, isOwner, reply }) => {
    try {
      if (!isGroup) return reply('This command can only be used in a group.');
      if (!isAdmins && !isOwner) return reply('Only group admins can use this command.');
      if (!isBotAdmins) return reply('Bot must be a group admin first.');

      const user = resolveTarget(m, q);
      if (!user) return reply('Tag or reply to a user to promote.');

      await conn.groupParticipantsUpdate(from, [user], 'promote');
      await conn.sendMessage(
        from,
        { text: `👑 @${user.split('@')[0]} promoted to admin.`, mentions: [user] },
        { quoted: mek }
      );
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'demote',
    desc: 'Demote a group admin to member.',
    category: 'group',
    react: '⬇️',
    filename: __filename
  },
  async (conn, mek, m, { from, q, isGroup, isAdmins, isBotAdmins, isOwner, reply }) => {
    try {
      if (!isGroup) return reply('This command can only be used in a group.');
      if (!isAdmins && !isOwner) return reply('Only group admins can use this command.');
      if (!isBotAdmins) return reply('Bot must be a group admin first.');

      const user = resolveTarget(m, q);
      if (!user) return reply('Tag or reply to a user to demote.');

      await conn.groupParticipantsUpdate(from, [user], 'demote');
      await conn.sendMessage(
        from,
        { text: `⬇️ @${user.split('@')[0]} demoted to member.`, mentions: [user] },
        { quoted: mek }
      );
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'remove',
    alias: ['kick'],
    desc: 'Remove a member from the group.',
    category: 'group',
    react: '🚫',
    filename: __filename
  },
  async (conn, mek, m, { from, q, isGroup, isAdmins, isBotAdmins, isOwner, reply }) => {
    try {
      if (!isGroup) return reply('This command can only be used in a group.');
      if (!isAdmins && !isOwner) return reply('Only group admins can use this command.');
      if (!isBotAdmins) return reply('Bot must be a group admin first.');

      const user = resolveTarget(m, q);
      if (!user) return reply('Tag or reply to a user to remove.');

      await conn.groupParticipantsUpdate(from, [user], 'remove');
      await conn.sendMessage(
        from,
        { text: `🚫 @${user.split('@')[0]} removed from the group.`, mentions: [user] },
        { quoted: mek }
      );
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'add',
    desc: 'Add a member to the group by phone number.',
    category: 'group',
    react: '➕',
    filename: __filename
  },
  async (conn, mek, m, { from, q, isGroup, isAdmins, isBotAdmins, isOwner, reply }) => {
    try {
      if (!isGroup) return reply('This command can only be used in a group.');
      if (!isAdmins && !isOwner) return reply('Only group admins can use this command.');
      if (!isBotAdmins) return reply('Bot must be a group admin first.');

      const num = (q || '').replace(/[^0-9]/g, '');
      if (!num) return reply('Provide a phone number with country code. Example: .add 94771234567');

      const jid = `${num}@s.whatsapp.net`;
      await conn.groupParticipantsUpdate(from, [jid], 'add');
      await conn.sendMessage(from, { text: `➕ Added @${num} to the group.`, mentions: [jid] }, { quoted: mek });
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'mute',
    alias: ['close', 'lockgc'],
    desc: 'Mute group so only admins can send messages.',
    category: 'group',
    react: '🔒',
    filename: __filename
  },
  async (conn, mek, m, { from, isGroup, isAdmins, isBotAdmins, isOwner, reply }) => {
    try {
      if (!isGroup) return reply('This command can only be used in a group.');
      if (!isAdmins && !isOwner) return reply('Only group admins can mute the group.');
      if (!isBotAdmins) return reply('Bot must be a group admin first.');

      await conn.groupSettingUpdate(from, 'announcement');
      await reply('🔒 *Group Muted.* Only admins can send messages now.');
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'unmute',
    alias: ['open', 'unlockgc'],
    desc: 'Unmute group so all members can send messages.',
    category: 'group',
    react: '🔓',
    filename: __filename
  },
  async (conn, mek, m, { from, isGroup, isAdmins, isBotAdmins, isOwner, reply }) => {
    try {
      if (!isGroup) return reply('This command can only be used in a group.');
      if (!isAdmins && !isOwner) return reply('Only group admins can unmute the group.');
      if (!isBotAdmins) return reply('Bot must be a group admin first.');

      await conn.groupSettingUpdate(from, 'not_announcement');
      await reply('🔓 *Group Opened.* All members can send messages now.');
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'hidetag',
    alias: ['ht', 'announce'],
    desc: 'Send an announcement mentioning all members silently without visible tags.',
    category: 'group',
    react: '📢',
    filename: __filename
  },
  async (conn, mek, m, { from, q, quoted, isGroup, isAdmins, isOwner, participants, reply }) => {
    try {
      if (!isGroup) return reply('Group only.');
      if (!isAdmins && !isOwner) return reply('Admins only.');

      const text = (q || '').trim() || (quoted?.body || quoted?.text || '').trim() || '📢 Attention everyone!';
      const mentions = participants.map((p) => p.id).filter(Boolean);
      await conn.sendMessage(from, { text, mentions }, { quoted: mek });
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'tagall',
    desc: 'Mention all group members with a styled list.',
    category: 'group',
    react: '📣',
    filename: __filename
  },
  async (conn, mek, m, { from, q, isGroup, isAdmins, isOwner, participants, groupName, reply }) => {
    if (!isGroup) return reply('Group only.');
    if (!isAdmins && !isOwner) return reply('Admins only.');
    const mentions = participants.map((p) => p.id);
    const listText = participants.map((p) => `▪ @${p.id.split('@')[0]}`).join('\n');
    await conn.sendMessage(
      from,
      {
        text: `╭─ 📣 *${groupName || 'GROUP'}*\n${q ? `│ 📝 ${q}\n` : ''}╰─────────────\n\n${listText}`,
        mentions
      },
      { quoted: mek }
    );
  }
);

cmd(
  {
    pattern: 'tagadmin',
    alias: ['admins', 'listadmin'],
    desc: 'List and mention all group administrators.',
    category: 'group',
    react: '🛡️',
    filename: __filename
  },
  async (conn, mek, m, { from, isGroup, groupAdmins, groupName, reply }) => {
    try {
      if (!isGroup) return reply('Group only.');
      if (!groupAdmins || groupAdmins.length === 0) return reply('No admins found.');
      const listText = groupAdmins.map((a, i) => `${i + 1}. @${a.split('@')[0]}`).join('\n');
      await conn.sendMessage(
        from,
        {
          text: `╭─ 🛡️ *GROUP ADMINS*\n│ 👥 *Group:* ${groupName || 'Group'}\n│ 👑 *Count:* ${groupAdmins.length}\n╰─────────────\n\n${listText}`,
          mentions: groupAdmins
        },
        { quoted: mek }
      );
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'ginfo',
    alias: ['groupinfo', 'gcinfo'],
    desc: 'Show detailed information & stats for this group.',
    category: 'group',
    react: 'ℹ️',
    filename: __filename
  },
  async (conn, mek, m, { from, isGroup, groupMetadata, groupAdmins, participants, reply }) => {
    try {
      if (!isGroup) return reply('This command can only be used in a group.');
      const meta = groupMetadata || (await conn.groupMetadata(from));
      const owner = meta.owner ? `@${meta.owner.split('@')[0]}` : 'N/A';
      const ppUrl = await conn.profilePictureUrl(from, 'image').catch(() => null);
      const created = meta.creation ? new Date(meta.creation * 1000).toISOString().slice(0, 10) : 'N/A';

      const infoText =
        `╭─ 👥 *GROUP INFORMATION*\n` +
        `│ 🏷️ *Name:* ${meta.subject}\n` +
        `│ 👑 *Owner:* ${owner}\n` +
        `│ 📅 *Created:* ${created}\n` +
        `│ 👤 *Members:* ${participants.length}\n` +
        `│ 🛡️ *Admins:* ${groupAdmins.length}\n` +
        `│ 🔒 *Muted:* ${meta.announce ? 'Yes (Admins Only)' : 'No (Open)'}\n` +
        `│ ⚙️ *Locked Edit:* ${meta.restrict ? 'Admins Only' : 'Everyone'}\n` +
        `╰─────────────\n\n` +
        (meta.desc ? `📝 *Description:*\n${String(meta.desc).slice(0, 600)}` : '');

      const mentions = meta.owner ? [meta.owner] : [];
      if (ppUrl) {
        await conn.sendMessage(from, { image: { url: ppUrl }, caption: infoText, mentions }, { quoted: mek });
      } else {
        await conn.sendMessage(from, { text: infoText, mentions }, { quoted: mek });
      }
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'link',
    alias: ['invite', 'gclink'],
    desc: 'Get the WhatsApp invite link for this group.',
    category: 'group',
    react: '🔗',
    filename: __filename
  },
  async (conn, mek, m, { from, isGroup, isAdmins, isBotAdmins, isOwner, groupName, reply }) => {
    try {
      if (!isGroup) return reply('This command can only be used in a group.');
      if (!isAdmins && !isOwner) return reply('Only group admins can get the invite link.');
      if (!isBotAdmins) return reply('Bot must be a group admin first.');

      const code = await conn.groupInviteCode(from);
      await reply(`🔗 *${groupName || 'Group'} Invite Link:*\nhttps://chat.whatsapp.com/${code}`);
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'revoke',
    alias: ['resetlink'],
    desc: 'Reset/revoke the group invite link.',
    category: 'group',
    react: '♻️',
    filename: __filename
  },
  async (conn, mek, m, { from, isGroup, isAdmins, isBotAdmins, isOwner, reply }) => {
    try {
      if (!isGroup) return reply('This command can only be used in a group.');
      if (!isAdmins && !isOwner) return reply('Only group admins can revoke the invite link.');
      if (!isBotAdmins) return reply('Bot must be a group admin first.');

      const newCode = await conn.groupRevokeInvite(from);
      await reply(`♻️ *Group invite link reset!*\n🔗 New Link: https://chat.whatsapp.com/${newCode}`);
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'setname',
    alias: ['subject', 'gcname'],
    desc: 'Change the group subject/name.',
    category: 'group',
    react: '✏️',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, q, isGroup, isAdmins, isBotAdmins, isOwner, reply }) => {
    try {
      if (!isGroup) return reply('This command can only be used in a group.');
      if (!isAdmins && !isOwner) return reply('Only group admins can rename the group.');
      if (!isBotAdmins) return reply('Bot must be a group admin first.');
      if (!q || !q.trim()) return reply(`Usage: \`${prefix}setname <new group name>\``);

      await conn.groupUpdateSubject(from, q.trim().slice(0, 100));
      await reply(`✏️ Group name updated to *${q.trim().slice(0, 100)}*`);
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'setdesc',
    alias: ['gcdesc'],
    desc: 'Update the group description.',
    category: 'group',
    react: '📝',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, q, isGroup, isAdmins, isBotAdmins, isOwner, reply }) => {
    try {
      if (!isGroup) return reply('This command can only be used in a group.');
      if (!isAdmins && !isOwner) return reply('Only group admins can update the description.');
      if (!isBotAdmins) return reply('Bot must be a group admin first.');
      if (!q || !q.trim()) return reply(`Usage: \`${prefix}setdesc <new description>\``);

      await conn.groupUpdateDescription(from, q.trim().slice(0, 2048));
      await reply('📝 Group description updated.');
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'poll',
    alias: ['vote'],
    desc: 'Create an interactive poll (e.g. .poll Best color? | Red | Blue | Green).',
    category: 'group',
    react: '📊',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, q, reply }) => {
    try {
      const parts = String(q || '')
        .split('|')
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length < 3) {
        return reply(
          `📊 *Usage:* \`${prefix}poll Question | Option 1 | Option 2 | Option 3\`\n` +
          `Example: \`${prefix}poll Best anime? | Solo Leveling | Naruto | One Piece\``
        );
      }
      const name = parts[0].slice(0, 255);
      const values = parts.slice(1, 13).map((v) => v.slice(0, 100));
      await conn.sendMessage(
        from,
        {
          poll: {
            name,
            values,
            selectableCount: 1
          }
        },
        { quoted: mek }
      );
    } catch (e) {
      await reply(`Poll failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'setwelcome',
    desc: 'Save custom welcome message for this group.',
    category: 'group',
    react: '👋',
    filename: __filename
  },
  async (conn, mek, m, { from, q, isGroup, isAdmins, isOwner, reply }) => {
    try {
      if (!isGroup) return reply('This command can only be used in a group.');
      if (!isAdmins && !isOwner) return reply('Only group admins can set the welcome message.');
      if (!q) return reply('Provide a welcome message. Variables: @user, {group}');

      await getCollection('group_configs').updateOne(
        { group_jid: from },
        { $set: { group_jid: from, welcome_msg: q.trim(), welcome_enabled: true, updated_at: new Date() } },
        { upsert: true }
      );
      await reply('👋 Group welcome message saved & enabled.');
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'setgoodbye',
    desc: 'Save custom goodbye message for this group.',
    category: 'group',
    react: '👋',
    filename: __filename
  },
  async (conn, mek, m, { from, q, isGroup, isAdmins, isOwner, reply }) => {
    try {
      if (!isGroup) return reply('This command can only be used in a group.');
      if (!isAdmins && !isOwner) return reply('Only group admins can set the goodbye message.');
      if (!q) return reply('Provide a goodbye message. Variables: @user, {group}');

      await getCollection('group_configs').updateOne(
        { group_jid: from },
        { $set: { group_jid: from, goodbye_msg: q.trim(), goodbye_enabled: true, updated_at: new Date() } },
        { upsert: true }
      );
      await reply('👋 Group goodbye message saved & enabled.');
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'welcome',
    alias: ['togglewelcome'],
    desc: 'Toggle welcome/goodbye messages ON or OFF for this group.',
    category: 'group',
    react: '🔔',
    filename: __filename
  },
  async (conn, mek, m, { from, q, isGroup, isAdmins, isOwner, reply }) => {
    try {
      if (!isGroup) return reply('This command can only be used in a group.');
      if (!isAdmins && !isOwner) return reply('Only group admins can toggle welcome messages.');
      const arg = (q || '').trim().toLowerCase();
      const existing = await getCollection('group_configs').findOne({ group_jid: from });
      const nextState = arg === 'on' ? true : arg === 'off' ? false : !(existing?.welcome_enabled !== false);

      await getCollection('group_configs').updateOne(
        { group_jid: from },
        { $set: { group_jid: from, welcome_enabled: nextState, goodbye_enabled: nextState, updated_at: new Date() } },
        { upsert: true }
      );
      await reply(`🔔 Group Welcome/Goodbye is now *${nextState ? 'ON' : 'OFF'}*.`);
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'getpic',
    desc: 'Get group profile picture.',
    category: 'group',
    react: '🖼️',
    filename: __filename
  },
  async (conn, mek, m, { from, isGroup, groupName, reply }) => {
    try {
      if (!isGroup) return reply('This command can only be used in a group.');
      const url = await conn.profilePictureUrl(from, 'image').catch(() => null);
      if (!url) return reply('No profile picture set for this group.');
      await conn.sendMessage(from, { image: { url }, caption: `🖼️ ${groupName || 'Group'} Profile Picture` }, { quoted: mek });
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);

cmd(
  {
    pattern: 'leave',
    alias: ['left', 'leavegc'],
    desc: 'Make the bot leave the current group (Owner only).',
    category: 'group',
    react: '🚪',
    filename: __filename
  },
  async (conn, mek, m, { from, isGroup, isOwner, reply }) => {
    try {
      if (!isGroup) return reply('This command can only be used in a group.');
      if (!isOwner) return reply('Owner only command.');
      await reply('🚪 Leaving group. Goodbye!');
      await conn.groupLeave(from);
    } catch (e) {
      await reply(`Failed: ${e.message}`);
    }
  }
);
