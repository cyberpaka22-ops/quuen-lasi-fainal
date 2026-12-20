'use strict';
require('../lib/licenseGuard').guardFile('bot/plugins/NX_AI_NEXA.js');

const { cmd, commands } = require('../command');
const { getBannerBuffer, buildOrderQuote, resolveMentionJid } = require('../lib/buttons');
const {
  SETTING_KEY_MAP,
  trackNexaMessageId,
  getUserMemory,
  recordUserCommandUsage,
  appendThreadHistory,
  clearThreadHistory,
  transcribeVoiceBuffer,
  analyzeImageBuffer,
  planNexaAction
} = require('../lib/nexaAi');

function makeNexaOrderQuote(conn, ctx, mek, statusLabel = 'Nexa') {
  const { from, sender, senderNumber, isMe, pushname, runtimeSettings } = ctx;
  const botName = runtimeSettings?.BOT_NAME || 'Queen Lasii Mini';
  const mentionJid = resolveMentionJid(from, sender, conn, isMe);
  const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber || '';
  return buildOrderQuote({
    botName,
    mentionTag,
    displayName: pushname || mek?.pushName || '',
    statusLabel,
    messageId: mek?.key?.id || `QLM_AI_${Date.now()}`
  });
}

async function sendTrackedReply(conn, from, text, quoted, trackSentId) {
  let sent = null;
  try {
    sent = await conn.sendMessage(from, { text: String(text) }, quoted ? { quoted } : {});
  } catch {
    sent = await conn.sendMessage(from, { text: String(text) });
  }
  if (sent?.key?.id) {
    trackNexaMessageId(sent.key.id);
    if (typeof trackSentId === 'function') trackSentId(sent.key.id);
  }
  return sent;
}

function getTargetMediaInfo(m) {
  const selfType = m?.type || '';
  const qType = m?.quoted?.type || '';
  const isImage = selfType === 'imageMessage' || qType === 'imageMessage';
  const isAudio = selfType === 'audioMessage' || qType === 'audioMessage';
  const imageSource = selfType === 'imageMessage' ? m : qType === 'imageMessage' ? m.quoted : null;
  const audioSource = selfType === 'audioMessage' ? m : qType === 'audioMessage' ? m.quoted : null;
  const quotedText =
    m?.quoted?.body ||
    m?.quoted?.text ||
    m?.quoted?.msg?.caption ||
    '';
  return { isImage, isAudio, imageSource, audioSource, quotedText: String(quotedText || '').trim() };
}

async function applySettingPlan(plan, ctx) {
  const { isOwner, runtimeSettings, updateSetting } = ctx;
  const key = String(plan.setting_key || '').trim().toUpperCase();
  const meta = SETTING_KEY_MAP.get(key);
  if (!meta) {
    return { ok: false, message: `❌ Unknown setting key: \`${key}\`` };
  }
  if (!isOwner) {
    return { ok: false, message: '🔒 Only the bot owner can change bot settings.' };
  }

  let val = plan.setting_value;
  if (meta.type === 'boolean') {
    if (typeof val === 'string') {
      val = ['true', 'on', '1', 'yes', 'enable'].includes(val.trim().toLowerCase());
    } else if (typeof val !== 'boolean') {
      val = !Boolean(runtimeSettings[key]);
    }
  } else if (meta.type === 'enum') {
    const clean = String(val || '').trim().toLowerCase();
    if (!meta.values.includes(clean)) {
      return { ok: false, message: `❌ Invalid value for *${meta.label}*. Allowed: ${meta.values.join(', ')}` };
    }
    val = clean;
  } else if (meta.type === 'string') {
    const str = String(val || '').trim();
    if (!str || str.length > (meta.maxLen || 200)) {
      return { ok: false, message: `❌ Invalid value length for *${meta.label}*.` };
    }
    val = str;
  }

  await updateSetting(key, val);
  const formattedVal = typeof val === 'boolean' ? (val ? 'ON ✅' : 'OFF ❌') : `*${val}*`;
  return {
    ok: true,
    message: plan.reply || `⚙️ *${meta.label}* updated to ${formattedVal}.`
  };
}

async function applyCommandTogglePlan(plan, ctx) {
  const { isOwner, commandMap, updateCommandFlags } = ctx;
  if (!isOwner) {
    return { ok: false, message: '🔒 Only the bot owner can enable/disable or lock bot commands.' };
  }
  const patchObj = plan.cmd_patch || {};
  const rawCmd = String(patchObj.cmd || plan.cmd || '').trim().toLowerCase().replace(/^[.!#$/]/, '');
  const matched = commandMap?.get(rawCmd);
  if (!matched || !matched.pattern) {
    return { ok: false, message: `❌ Command not found: \`${rawCmd || '?'}\`` };
  }
  if (['nexactrl', 'cmdtoggle', 'settings'].includes(matched.pattern) && patchObj.is_enabled === false) {
    return { ok: false, message: `⚠️ Safety lock: \`${matched.pattern}\` cannot be disabled.` };
  }

  const patch = {};
  if (typeof patchObj.is_enabled === 'boolean') patch.is_enabled = patchObj.is_enabled;
  if (typeof patchObj.owner_only === 'boolean') patch.owner_only = patchObj.owner_only;
  if (typeof patchObj.admin_only === 'boolean') patch.admin_only = patchObj.admin_only;

  if (!Object.keys(patch).length) {
    return { ok: false, message: '❌ No valid command flag change requested.' };
  }

  const updated = await updateCommandFlags(matched.pattern, patch);
  if (!updated) {
    return { ok: false, message: `❌ Failed to update \`${matched.pattern}\` in database.` };
  }
  return {
    ok: true,
    message:
      plan.reply ||
      `🎛️ Command *${matched.pattern}* updated:\n` +
        `• Enabled: ${updated.is_enabled !== false ? 'YES ✅' : 'NO ❌'}\n` +
        `• Owner Only: ${updated.owner_only ? 'YES 🔒' : 'NO'}\n` +
        `• Admin Only: ${updated.admin_only ? 'YES 🛡️' : 'NO'}`
  };
}

async function handleNexaRequest(conn, mek, m, ctx, opts = {}) {
  const {
    from,
    sender,
    senderNumber,
    pushname,
    isOwner,
    isGroup,
    isAdmins,
    runtimeSettings,
    runtimeCommandState,
    executeCommandByName
  } = ctx;

  const { promptOverride = '', preTranscribedText = '', providerOverride = '' } = opts;
  const userPrompt = String(promptOverride !== undefined ? promptOverride : ctx.q || '').trim();
  const threadKey = `${from}:${senderNumber || sender}`;
  const orderQuote = makeNexaOrderQuote(conn, ctx, mek, 'Nexa');

  await conn.sendMessage(from, { react: { text: '✨', key: mek.key } }).catch(() => {});

  const mediaInfo = getTargetMediaInfo(m);
  let voiceTranscript = String(preTranscribedText || '').trim();
  let imageInfo = null;

  // 1. Read attached/quoted voice note if not already transcribed
  if (!voiceTranscript && mediaInfo.audioSource) {
    try {
      const audBuf = await mediaInfo.audioSource.download();
      const mime = mediaInfo.audioSource?.msg?.mimetype || 'audio/ogg';
      if (audBuf && audBuf.length > 0) {
        const res = await transcribeVoiceBuffer(audBuf, mime);
        voiceTranscript = res.text;
      }
    } catch {
      await sendTrackedReply(
        conn,
        from,
        'අනේ voice message එක මට හරියට ඇහුණේ නෑනේ 🥺 පොඩ්ඩක් ආපහු කියන්නකෝ.',
        orderQuote,
        conn.trackSentId
      );
      return;
    }
  }

  // 2. Read attached/quoted image (vision caption + OCR text)
  if (mediaInfo.imageSource) {
    try {
      const imgBuf = await mediaInfo.imageSource.download();
      const mime = mediaInfo.imageSource?.msg?.mimetype || 'image/jpeg';
      if (imgBuf && imgBuf.length > 0) {
        imageInfo = await analyzeImageBuffer(imgBuf, mime, userPrompt);
      }
    } catch {
      imageInfo = { combinedContext: 'An image was attached, but could not be downloaded.' };
    }
  }

  // Build command catalog for AI
  const commandsCatalog = commands
    .filter((c) => c.pattern && !c.dontAddCommandList)
    .map((c) => {
      const db = runtimeCommandState?.get(c.pattern.toLowerCase());
      return {
        pattern: c.pattern,
        desc: c.desc || '',
        category: c.category || 'misc',
        enabled: db ? db.is_enabled !== false : true
      };
    });

  try {
    const effectivePrompt = userPrompt || voiceTranscript || '';
    const { plan } = await planNexaAction({
      userPrompt: effectivePrompt,
      threadKey,
      pushname: pushname || mek?.pushName || '',
      commandsCatalog,
      runtimeSettings,
      preferredProvider: providerOverride,
      isOwner,
      isGroup,
      isAdmins,
      imageInfo,
      voiceTranscript: preTranscribedText ? '' : voiceTranscript,
      quotedText: mediaInfo.quotedText
    });

    if (effectivePrompt) {
      await appendThreadHistory(threadKey, 'user', effectivePrompt);
    }

    // ACTION 1: Run any existing bot command directly
    if (plan.action === 'run_command' && plan.cmd && typeof executeCommandByName === 'function') {
      const targetCmd = String(plan.cmd).trim().toLowerCase().replace(/^[.!#$/]/, '');
      const targetArgs = String(plan.args || '').trim();

      // Prevent recursive self-loop back into Nexa
      if (!['nexa', 'ai', 'ask', 'gpt', 'claude', 'gemini'].includes(targetCmd)) {
        if (plan.reply) {
          await sendTrackedReply(conn, from, plan.reply, orderQuote, conn.trackSentId);
        }
        const ran = await executeCommandByName(targetCmd, targetArgs, {
          silentNotFound: true,
          voiceTranscript,
          imageInfo
        });
        if (ran?.executed) {
          await recordUserCommandUsage(threadKey, targetCmd, targetArgs, pushname).catch(() => {});
          await appendThreadHistory(threadKey, 'assistant', plan.reply || `Ran .${targetCmd} ${targetArgs}`.trim());
          return;
        }
      }
    }

    // ACTION 2: Change any bot setting
    if (plan.action === 'set_setting' && plan.setting_key) {
      const res = await applySettingPlan(plan, ctx);
      await appendThreadHistory(threadKey, 'assistant', res.message);
      await sendTrackedReply(conn, from, res.message, orderQuote, conn.trackSentId);
      return;
    }

    // ACTION 3: Enable / disable / lock any command
    if (plan.action === 'toggle_command' && (plan.cmd_patch?.cmd || plan.cmd)) {
      const res = await applyCommandTogglePlan(plan, ctx);
      await appendThreadHistory(threadKey, 'assistant', res.message);
      await sendTrackedReply(conn, from, res.message, orderQuote, conn.trackSentId);
      return;
    }

    // ACTION 4: Pure human girl reply + Order Tag ONLY (no model footer)
    const replyBody = String(plan.reply || '').trim() || 'හරි අනේ, කියන්නකෝ 😊';
    await appendThreadHistory(threadKey, 'assistant', replyBody);
    await sendTrackedReply(conn, from, replyBody, orderQuote, conn.trackSentId);
  } catch (err) {
    await sendTrackedReply(
      conn,
      from,
      `අනේ පොඩි error එකක් ආවා අනේ 🥺 (${err.message})`,
      orderQuote,
      conn.trackSentId
    );
  }
}

// ==================== COMMANDS: .nexa / .claude / .gemini ====================
cmd(
  {
    pattern: 'nexa',
    alias: ['qlm', 'lasii', 'queen'],
    desc: '🤖 Queen Lasii Mini AI Assistant — controls bot, searches, reads images & voice notes.',
    category: 'ai',
    react: '👑',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const promptText = (ctx.q || '').trim();
    if (!promptText && !m.quoted && m.type !== 'imageMessage' && m.type !== 'audioMessage' && ctx.isOwner && ctx.command === 'queen') {
      const orderQuote = makeNexaOrderQuote(conn, ctx, mek, 'Queen Lasii Mini AI');
      return sendTrackedReply(
        conn,
        ctx.from,
        `👑 හලෝ අනේ! මම *Queen Lasii Mini* (Nexa) 😊\n\n` +
          `ඔයාට prefix නැතුව *"Nexa ..."* කියලා කෙලින්ම මට කතා කරන්න පුළුවන්:\n` +
          `▪ _Nexa youtube sinduwak hoyala denna_\n` +
          `▪ _Nexa status auto reply on karanna_\n` +
          `▪ _Nexa me image eke thiyenne mokakda?_ (Photo එකකට reply කරලා)\n` +
          `▪ Voice note එකකින් _"Nexa colombo weather kiyanna"_ කියන්න`,
        orderQuote,
        conn.trackSentId
      );
    }
    await handleNexaRequest(conn, mek, m, ctx, { promptOverride: promptText });
  }
);

cmd(
  {
    pattern: 'nexareset',
    alias: ['airesetsession', 'clearai', 'nexaclear'],
    desc: '🧹 Clear Nexa conversation history (add "all" to wipe learned facts & habits too).',
    category: 'ai',
    react: '🧹',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, sender, senderNumber, q } = ctx;
    const wipeAll = /\ball\b/i.test(String(q || ''));
    await clearThreadHistory(`${from}:${senderNumber || sender}`, wipeAll);
    const orderQuote = makeNexaOrderQuote(conn, ctx, mek, 'Memory');
    await sendTrackedReply(
      conn,
      from,
      wipeAll
        ? 'හරි අනේ, මම ඔයා ගැන මතක තියාගෙන හිටපු හැමදේම අලුතින්ම clean කළා 🤍'
        : 'හරි අනේ, අපේ කලින් chat history එක clear කළා (ඔයා ගැන මම ඉගෙන ගත්ත දේවල් තාම මතකයි 😊).',
      orderQuote,
      conn.trackSentId
    );
  }
);

cmd(
  {
    pattern: 'nexamemory',
    alias: ['aimemory', 'memory', 'nexastats'],
    desc: '🧠 View what Nexa remembers & learned about your style, facts, and favorite commands.',
    category: 'ai',
    react: '🧠',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, sender, senderNumber, q } = ctx;
    const threadKey = `${from}:${senderNumber || sender}`;
    if (/^clear$/i.test(String(q || '').trim())) {
      await clearThreadHistory(threadKey, true);
      const orderQuote = makeNexaOrderQuote(conn, ctx, mek, 'Memory');
      return sendTrackedReply(conn, from, 'හරි අනේ, මගේ memory එක සම්පූර්ණයෙන්ම reset කළා 🤍', orderQuote, conn.trackSentId);
    }
    const mem = await getUserMemory(threadKey);
    const topCmds = Object.entries(mem.command_counts || {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([k, v]) => `.${k} (${v})`)
      .join(', ');

    const lines = [
      `💭 *මට ඔයා ගැන මතක දේවල්:*`,
      `• *නම:* ${mem.user_name || 'තාම දන්නේ නෑ'}`,
      `• *කතා කරන විදිය:* ${mem.preferred_lang}`,
      `• *කතා කරපු වාර:* ${mem.interaction_count || 0}`,
      topCmds ? `• *වැඩියෙන්ම පාවිච්චි කරන commands:* ${topCmds}` : '',
      mem.facts?.length ? `\n*මතක තියාගත්ත කරුණු:*\n${mem.facts.map((f) => `- ${f}`).join('\n')}` : '\n_තාම අපි ගොඩක් කතා කළේ නෑනේ, තව කතා කරද්දී මම ඉගෙන ගන්නම් 😊_'
    ].filter(Boolean);

    const orderQuote = makeNexaOrderQuote(conn, ctx, mek, 'Memory');
    await sendTrackedReply(conn, from, lines.join('\n'), orderQuote, conn.trackSentId);
  }
);

// ==================== OWNER CONTROL PANEL: .nexactrl / .cmdtoggle ====================
function buildControlSections(prefix, runtimeSettings, runtimeCommandState, cmdPage = 1) {
  const aiToggles = [
    ['AI_ENABLED', 'Nexa AI Assistant'],
    ['AI_PREFIXLESS_WAKE', 'Prefixless "Nexa ..." Wake'],
    ['AI_VOICE_WAKE', 'Voice Note "Nexa ..." Wake']
  ].map(([k, label]) => {
    const active = runtimeSettings[k] !== false;
    return {
      header: active ? 'ON' : 'OFF',
      title: `${label} [${active ? 'ON' : 'OFF'}]`,
      description: `Toggle ${label}`,
      id: `${prefix}toggleset ${k}`
    };
  });

  const aiModes = ['auto', 'gemini', 'claude', 'llama'].map((prov) => ({
    header: 'AI ENGINE',
    title: `Engine: ${prov.toUpperCase()}${String(runtimeSettings.AI_PROVIDER || 'auto') === prov ? ' (Active)' : ''}`,
    description: `Switch Nexa AI scraper mode to ${prov}`,
    id: `${prefix}nexactrl engine ${prov}`
  }));

  const botModes = ['public', 'private', 'groups', 'inbox'].map((mode) => ({
    header: 'BOT MODE',
    title: `Mode: ${mode.toUpperCase()}${String(runtimeSettings.BOT_MODE || 'public') === mode ? ' (Active)' : ''}`,
    description: `Switch bot access mode to ${mode}`,
    id: `${prefix}setmode ${mode}`
  }));

  const allManageable = commands.filter(
    (c) => c.pattern && !c.dontAddCommandList && !['nexactrl', 'cmdtoggle', 'settings'].includes(c.pattern)
  );
  const perPage = 10;
  const totalPages = Math.max(1, Math.ceil(allManageable.length / perPage));
  const safePage = Math.min(Math.max(1, Number(cmdPage) || 1), totalPages);
  const pageSlice = allManageable.slice((safePage - 1) * perPage, safePage * perPage);

  const manageableCmds = pageSlice.map((c) => {
    const db = runtimeCommandState?.get(c.pattern.toLowerCase());
    const enabled = db ? db.is_enabled !== false : true;
    return {
      header: enabled ? 'ENABLED' : 'DISABLED',
      title: `${enabled ? '✅' : '🚫'} ${prefix}${c.pattern}`,
      description: `${enabled ? 'Tap to DISABLE' : 'Tap to ENABLE'} · ${c.category}`,
      id: `${prefix}cmdtoggle ${c.pattern} ${enabled ? 'off' : 'on'}`
    };
  });

  if (totalPages > 1) {
    const nextPage = safePage < totalPages ? safePage + 1 : 1;
    manageableCmds.push({
      header: `PAGE ${safePage}/${totalPages}`,
      title: `➡️ Next Commands (Page ${nextPage}/${totalPages})`,
      description: `Browse more commands to enable/disable`,
      id: `${prefix}nexactrl page ${nextPage}`
    });
  }

  return [
    { title: '🤖 Nexa AI Controls', highlight_label: 'AI', rows: [...aiToggles, ...aiModes] },
    { title: '🛡️ Access Mode', rows: botModes },
    { title: `🎛️ Command Switchboard (Page ${safePage}/${totalPages})`, rows: manageableCmds }
  ];
}

cmd(
  {
    pattern: 'nexactrl',
    alias: ['botctrl', 'cmdctrl', 'aictrl'],
    desc: '🎛️ Full Bot & AI Control Panel — enable/disable commands, AI modes, voice wake & settings.',
    category: 'owner',
    react: '🎛️',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, q, prefix, pushname, sender, senderNumber, isMe, isOwner, runtimeSettings, runtimeCommandState, updateSetting, reply } = ctx;
    if (!isOwner) return reply('🔒 Owner only command.');

    const parts = String(q || '').trim().toLowerCase().split(/\s+/);
    if (parts[0] === 'engine' && ['auto', 'gemini', 'claude', 'llama'].includes(parts[1])) {
      await updateSetting('AI_PROVIDER', parts[1]);
      return reply(`🤖 Nexa AI engine preference set to *${parts[1].toUpperCase()}* (Keyless).`);
    }
    const cmdPage = parts[0] === 'page' ? Math.max(1, Number(parts[1]) || 1) : 1;

    const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
    const mentionJid = resolveMentionJid(from, sender, conn, isMe);
    const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber;
    const totalCmds = commands.filter((c) => c.pattern && !c.dontAddCommandList).length;
    const disabledCount = commands.filter((c) => {
      if (!c.pattern || c.dontAddCommandList) return false;
      const db = runtimeCommandState?.get(c.pattern.toLowerCase());
      return db && db.is_enabled === false;
    }).length;

    const orderQuote = buildOrderQuote({
      botName,
      mentionTag,
      displayName: pushname,
      statusLabel: 'Full Bot Control',
      messageId: mek?.key?.id
    });

    const text =
      `╭─ 🎛️ *${botName.toUpperCase()} MASTER CONTROL*\n` +
      `│ 👤 *Owner:* @${mentionTag}\n` +
      `│ 🤖 *Nexa AI:* ${runtimeSettings.AI_ENABLED !== false ? 'ON' : 'OFF'} (${String(runtimeSettings.AI_PROVIDER || 'auto').toUpperCase()})\n` +
      `│ 🗣️ *Prefixless "Nexa":* ${runtimeSettings.AI_PREFIXLESS_WAKE !== false ? 'ON' : 'OFF'}\n` +
      `│ 🎤 *Voice Wake:* ${runtimeSettings.AI_VOICE_WAKE !== false ? 'ON' : 'OFF'}\n` +
      `│ 📦 *Commands:* ${totalCmds - disabledCount}/${totalCmds} Active\n` +
      `╰─────────────\n\n` +
      `💡 *Quick Tips:*\n` +
      `▪ Toggle any command: \`${prefix}cmdtoggle <cmd> <on|off|owner|admin|public>\`\n` +
      `▪ Open full settings: \`${prefix}settings\`\n` +
      `▪ Or just say: _"Nexa disable yt"_ / _"Nexa status reply on karanna"_`;

    await conn.sendList(
      from,
      {
        title: `🎛️ ${botName} · MASTER CONTROL`,
        text,
        footer: `${botName} · Zero-Key AI & Bot Controller`,
        buttonText: '🎛️ Control Bot',
        image: getBannerBuffer(),
        mentions: mentionJid ? [mentionJid] : [],
        sections: buildControlSections(prefix, runtimeSettings, runtimeCommandState, cmdPage)
      },
      orderQuote
    );
  }
);

cmd(
  {
    pattern: 'cmdtoggle',
    alias: ['togglecmd', 'setcmd'],
    desc: '🎛️ Enable, disable, or restrict any bot command (.cmdtoggle <cmd> <on|off|owner|admin|public>).',
    category: 'owner',
    react: '🎛️',
    filename: __filename
  },
  async (conn, mek, m, { prefix, q, isOwner, commandMap, updateCommandFlags, reply }) => {
    if (!isOwner) return reply('🔒 Owner only command.');
    const parts = String(q || '').trim().toLowerCase().split(/\s+/);
    const cmdName = (parts[0] || '').replace(/^[.!#$/]/, '');
    const action = parts[1] || '';

    if (!cmdName || !['on', 'enable', 'off', 'disable', 'owner', 'admin', 'public'].includes(action)) {
      return reply(
        `🎛️ *Usage:* \`${prefix}cmdtoggle <command> <on|off|owner|admin|public>\`\n` +
          `Example: \`${prefix}cmdtoggle ph off\` or \`${prefix}cmdtoggle status owner\``
      );
    }

    const matched = commandMap?.get(cmdName);
    if (!matched?.pattern) return reply(`❌ Command \`${cmdName}\` not found.`);
    if (['nexactrl', 'cmdtoggle', 'settings'].includes(matched.pattern) && ['off', 'disable'].includes(action)) {
      return reply(`⚠️ \`${matched.pattern}\` cannot be disabled.`);
    }

    const patch = {};
    if (action === 'on' || action === 'enable') patch.is_enabled = true;
    else if (action === 'off' || action === 'disable') patch.is_enabled = false;
    else if (action === 'owner') {
      patch.owner_only = true;
      patch.admin_only = false;
    } else if (action === 'admin') {
      patch.admin_only = true;
      patch.owner_only = false;
    } else if (action === 'public') {
      patch.owner_only = false;
      patch.admin_only = false;
      patch.is_enabled = true;
    }

    const updated = await updateCommandFlags(matched.pattern, patch);
    await reply(
      `🎛️ Command *${matched.pattern}* updated:\n` +
        `• Enabled: ${updated?.is_enabled !== false ? 'YES ✅' : 'NO ❌'}\n` +
        `• Owner Only: ${updated?.owner_only ? 'YES 🔒' : 'NO'}\n` +
        `• Admin Only: ${updated?.admin_only ? 'YES 🛡️' : 'NO'}`
    );
  }
);

module.exports = { handleNexaRequest };
