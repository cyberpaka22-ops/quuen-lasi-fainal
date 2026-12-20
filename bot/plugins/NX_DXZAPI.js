'use strict';
require('../lib/licenseGuard').guardFile('bot/plugins/NX_DXZAPI.js');

const { cmd } = require('../command');
const {
  PROVIDERS,
  PROVIDER_MAP,
  makeToken,
  getToken,
  isHttpUrl,
  sanitizeFileName,
  parseSearchInput,
  parseDownloadInput,
  searchProvider,
  downloadProvider,
  filterStandardDownloads,
  pickBestDownload
} = require('../lib/adultScraper');
const {
  extractHttpError,
  fetchSmallBuffer,
  sendMediaFromUrl
} = require('../lib/mediaDelivery');
const {
  getBannerBuffer,
  buildOrderQuote,
  resolveMentionJid
} = require('../lib/buttons');

function getMentionMeta(conn, from, sender, senderNumber, isMe, runtimeSettings, mek) {
  const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
  const mentionJid = resolveMentionJid(from, sender, conn, isMe);
  const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber;
  const orderQuote = buildOrderQuote({
    botName,
    mentionTag,
    displayName: mek?.pushName || '',
    statusLabel: 'Media Vault',
    messageId: mek?.key?.id
  });
  return { botName, mentionJid, mentionTag, orderQuote };
}

async function deliverAdultVideo(conn, mek, ctx, providerMeta, media) {
  const { from, reply, runtimeSettings } = ctx;
  const {
    dlUrl,
    title = 'Video',
    quality = 'Auto',
    format = 'MP4',
    thumbnail = '',
    videoUrl = '',
    headers = {}
  } = media;

  const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
  const candidates = [
    { url: dlUrl, quality, format },
    ...(Array.isArray(media.fallbackUrls) ? media.fallbackUrls : [])
  ].filter((c, idx, arr) => c?.url && arr.findIndex((x) => x.url === c.url) === idx);

  let lastErr = null;
  for (const candidate of candidates) {
    const candHls =
      String(candidate.format || '').toUpperCase().includes('HLS') ||
      /\.m3u8(\?|$)/i.test(String(candidate.url || ''));
    try {
      await sendMediaFromUrl(conn, mek, from, candidate.url, {
        type: 'video',
        title,
        isHls: candHls,
        fileName: `${sanitizeFileName(title)}_${sanitizeFileName(candidate.quality || quality)}`,
        caption:
          `🎬 *${title}*\n` +
          `🏷️ *Site:* ${providerMeta.name} · 🎞️ *Quality:* ${candidate.quality || quality}`,
        mimetype: 'video/mp4',
        thumbnailUrl: thumbnail,
        headers,
        botName
      });
      return true;
    } catch (err) {
      lastErr = err;
    }
  }

  // Only show Stream Link card as final fallback if both direct MP4 and HLS download failed
  return conn.sendButtons(
    from,
    {
      title: `⚠️ ${botName} · DELIVERY FALLBACK`,
      text:
        `🎬 *${title}*\n\n` +
        `🏷️ *Site:* ${providerMeta.name} · 🎞️ *Quality:* ${quality}\n` +
        `⚠️ _${extractHttpError(lastErr)}_\n\n` +
        `👇 _Open or copy direct stream URL below._`,
      footer: botName,
      buttons: [
        { type: 'url', text: '▶️ Open Stream', url: dlUrl },
        { type: 'copy', text: '📋 Copy Stream URL', copy: dlUrl },
        ...(videoUrl ? [{ type: 'url', text: '🌐 Source Page', url: videoUrl }] : [])
      ]
    },
    mek
  );
}

async function sendAdultSearchResults(conn, mek, ctx, providerMeta, data, { q = '', tag = '', page = 1 } = {}) {
  const { from, prefix, sender, senderNumber, isMe, runtimeSettings, reply } = ctx;
  const items = Array.isArray(data?.items) ? data.items.slice(0, 10) : [];
  if (!items.length) {
    return reply(`❌ No results found on *${providerMeta.name}* for "${q || tag}".`);
  }

  const { botName, mentionJid, mentionTag, orderQuote } = getMentionMeta(
    conn,
    from,
    sender,
    senderNumber,
    isMe,
    runtimeSettings,
    mek
  );

  const thumbPromise = fetchSmallBuffer(items[0]?.thumbnail, { Referer: `https://${providerMeta.hosts[0]}/` });
  const lines = [];
  const rows = [];

  items.forEach((item, idx) => {
    const num = idx + 1;
    const title = String(item.title || 'Video').trim();
    const dur = item.duration || 'N/A';
    const views = item.views || 'N/A';

    lines.push(`*${num}.* 🔥 *${title.slice(0, 64)}${title.length > 64 ? '...' : ''}*\n   ⏱️ ${dur} · 👁️ ${views}`);

    const tok = makeToken({
      type: 'pick',
      provider: providerMeta.id,
      url: item.url,
      title
    });

    rows.push({
      header: `⏱️ ${dur}`,
      title: `${num}. ${title.slice(0, 60)}`,
      description: `${providerMeta.name} · 👁️ ${views}`,
      id: `${prefix}adultpick ${tok}`
    });
  });

  const sections = [
    {
      title: `🔥 ${providerMeta.name} Results (${items.length})`,
      highlight_label: `Page ${page}`,
      rows
    }
  ];

  if (providerMeta.supportsPage && (q || tag)) {
    const nextArgs = [q, tag ? `--tag=${tag}` : '', `--page=${page + 1}`].filter(Boolean).join(' ');
    sections.push({
      title: '📄 Next Page',
      rows: [
        {
          header: `PAGE ${page + 1}`,
          title: `➡️ Load Page ${page + 1}`,
          description: `More "${q || tag}" results`,
          id: `${prefix}${providerMeta.id} ${nextArgs}`
        }
      ]
    });
  }

  const speedTag = data.localCached ? '⚡ RAM Cache' : `⚡ ${data.durationMs || 0} ms`;
  const text =
    `╭─ 🔥 *${providerMeta.name.toUpperCase()}*\n` +
    `│ 👤 *User:* @${mentionTag}\n` +
    `│ 🔎 *Query:* ${q || (tag ? `tag:${tag}` : 'popular')}\n` +
    `│ 📊 *Hits:* ${items.length} (Page ${page})\n` +
    `│ ${speedTag} · 🔓 18+ Bypass\n` +
    `╰─────────────\n\n` +
    `${lines.join('\n')}`;

  const thumbBuf = (await thumbPromise) || getBannerBuffer();

  await conn.sendList(
    from,
    {
      title: `✨ ${botName} · ${providerMeta.name.toUpperCase()}`,
      text,
      footer: `👇 Select a video · > 42 MB sent as Document`,
      buttonText: '🎬 Select Video',
      image: thumbBuf,
      mentions: mentionJid ? [mentionJid] : [],
      sections
    },
    orderQuote
  );
}

async function sendAdultDetailOptions(conn, mek, ctx, providerMeta, data, opts = {}) {
  const { from, prefix, sender, senderNumber, isMe, runtimeSettings, reply } = ctx;
  const { autoSend = false, preferredQuality = '' } = opts;

  const video = data?.video || {};
  const rawDownloads = Array.isArray(data?.downloads) ? data.downloads.filter((d) => d && d.url) : [];
  if (!rawDownloads.length) {
    return reply(`❌ No playable streams found on *${providerMeta.name}*.`);
  }

  const downloads = filterStandardDownloads(rawDownloads, false);
  const best = pickBestDownload(rawDownloads, preferredQuality);
  const reqHeaders = data?.headers || {};
  const fallbackUrls = downloads
    .filter((d) => d?.url && d.url !== best?.url)
    .map((d) => ({ url: d.url, quality: d.quality || 'Normal', format: d.format || 'MP4' }));

  if (autoSend && best) {
    return deliverAdultVideo(conn, mek, ctx, providerMeta, {
      dlUrl: best.url,
      fallbackUrls,
      title: video.title || 'Video',
      quality: best.quality || 'Normal',
      format: best.format || 'MP4',
      thumbnail: video.thumbnail || '',
      videoUrl: video.url || '',
      headers: reqHeaders
    });
  }

  const { botName, mentionJid, mentionTag, orderQuote } = getMentionMeta(
    conn,
    from,
    sender,
    senderNumber,
    isMe,
    runtimeSettings,
    mek
  );

  const thumbBuf = (await fetchSmallBuffer(video.thumbnail, reqHeaders)) || getBannerBuffer();
  const rows = [];

  if (best) {
    const bestTok = makeToken({
      type: 'send',
      provider: providerMeta.id,
      dlUrl: best.url,
      fallbackUrls,
      title: video.title || 'Video',
      quality: best.quality || 'Normal',
      format: best.format || 'MP4',
      thumbnail: video.thumbnail || '',
      videoUrl: video.url || '',
      headers: reqHeaders
    });
    rows.push({
      header: '⚡ FAST SEND',
      title: `🚀 Send Best (${best.quality || 'Normal'} ${best.format || 'MP4'})`,
      description: 'Normal Quality · Video <= 42 MB · Document > 42 MB',
      id: `${prefix}adultsend ${bestTok}`
    });
  }

  for (const dl of downloads.slice(0, 6)) {
    const tok = makeToken({
      type: 'send',
      provider: providerMeta.id,
      dlUrl: dl.url,
      title: video.title || 'Video',
      quality: dl.quality || 'Auto',
      format: dl.format || 'MP4',
      thumbnail: video.thumbnail || '',
      videoUrl: video.url || '',
      headers: reqHeaders
    });
    rows.push({
      header: dl.format || 'MP4',
      title: `📥 Download ${dl.quality || 'Auto'}`,
      description: dl.note || `${providerMeta.name} · ${dl.format || 'MP4'}`,
      id: `${prefix}adultsend ${tok}`
    });
  }

  if (best?.url) {
    const linkTok = makeToken({
      type: 'links',
      providerName: providerMeta.name,
      title: video.title || 'Video',
      dlUrl: best.url,
      videoUrl: video.url || '',
      quality: best.quality || 'Auto'
    });
    rows.push({
      header: '🔗 LINKS',
      title: '🌐 Get Direct URL / Copy Link',
      description: 'Open or copy stream URL',
      id: `${prefix}adultlinks ${linkTok}`
    });
  }

  const speedTag = data.localCached ? '⚡ RAM Cache' : `⚡ ${data.durationMs || 0} ms`;
  const text =
    `╭─ 🎬 *${providerMeta.name.toUpperCase()} READY*\n` +
    `│ 👤 *User:* @${mentionTag}\n` +
    `│ ⏱️ *Duration:* ${video.duration || 'N/A'}\n` +
    `│ 👁️ *Views:* ${video.views || 'N/A'}\n` +
    (video.rating ? `│ ⭐ *Rating:* ${video.rating}%\n` : '') +
    `│ 📦 *Formats:* ${downloads.length} available\n` +
    `│ ${speedTag}\n` +
    `╰─────────────\n\n` +
    `🔥 *${video.title || 'Untitled Video'}*`;

  await conn.sendList(
    from,
    {
      title: `✨ ${botName} · VIDEO READY`,
      text,
      footer: `📦 > 42 MB MP4 files sent as Document`,
      buttonText: '📥 Download Options',
      image: thumbBuf,
      mentions: mentionJid ? [mentionJid] : [],
      sections: [{ title: '🎞️ Available Qualities', highlight_label: `${downloads.length}`, rows }]
    },
    orderQuote
  );
}

for (const provider of PROVIDERS) {
  cmd(
    {
      pattern: provider.id,
      alias: provider.aliases,
      desc: `🔥 Direct fast ${provider.name} search with 18+ bypass (supports --page=N${provider.supportsTag ? ', --tag=slug' : ''}).`,
      category: 'adult',
      react: '🔥',
      filename: __filename
    },
    async (conn, mek, m, ctx) => {
      const { from, prefix, q, sender, senderNumber, isMe, runtimeSettings, reply } = ctx;
      try {
        const parsed = parseSearchInput(q);
        if (!parsed.q && !parsed.tag) {
          const { botName, mentionJid, mentionTag, orderQuote } = getMentionMeta(
            conn,
            from,
            sender,
            senderNumber,
            isMe,
            runtimeSettings,
            mek
          );

          const quickRows = [
            {
              header: 'TRENDING',
              title: `🔥 Trending on ${provider.name}`,
              description: `Browse trending ${provider.name} videos`,
              id: `${prefix}${provider.id} trending`
            },
            {
              header: 'POPULAR',
              title: `⭐ Most Popular on ${provider.name}`,
              description: `Browse popular ${provider.name} videos`,
              id: `${prefix}${provider.id} popular`
            }
          ];
          if (provider.supportsTag) {
            quickRows.push({
              header: 'SRI LANKA',
              title: '🇱🇰 Sri Lanka Tag',
              description: `${prefix}${provider.id} --tag=sri-lanka`,
              id: `${prefix}${provider.id} --tag=sri-lanka`
            });
          }

          return conn.sendList(
            from,
            {
              title: `✨ ${botName} · ${provider.name.toUpperCase()}`,
              text:
                `╭─ 🔥 *${provider.name.toUpperCase()}*\n` +
                `│ 👤 *User:* @${mentionTag}\n` +
                `│ 🔎 *Search:* \`${prefix}${provider.id} <query>\`\n` +
                `│ ⬇️ *Download:* \`${prefix}${provider.id}dl <url|query>\`\n` +
                `│ 🔓 *18+ Bypass:* Active\n` +
                `╰─────────────`,
              footer: 'Pick a preset or type your search query',
              buttonText: '🔥 Quick Browse',
              image: getBannerBuffer(),
              mentions: mentionJid ? [mentionJid] : [],
              sections: [{ title: '⚡ Quick Options', rows: quickRows }]
            },
            orderQuote
          );
        }

        const data = await searchProvider(provider.id, parsed);
        await sendAdultSearchResults(conn, mek, ctx, provider, data, parsed);
      } catch (err) {
        await reply(`⚠️ ${provider.name} search error: ${extractHttpError(err)}`);
      }
    }
  );

  cmd(
    {
      pattern: `${provider.id}dl`,
      alias: provider.dlAliases,
      desc: `⬇️ Direct fast ${provider.name} video download with 18+ bypass (> 42 MB as Document).`,
      category: 'adult',
      react: '⬇️',
      filename: __filename
    },
    async (conn, mek, m, ctx) => {
      const { prefix, q, quoted, reply } = ctx;
      try {
        const rawInput = (q || '').trim() || (quoted?.body || quoted?.text || '').trim();
        if (!rawInput) {
          return reply(
            `⬇️ *Usage:*\n` +
            `▪ \`${prefix}${provider.id}dl <video_url>\`\n` +
            `▪ \`${prefix}${provider.id}dl <query> [--q=360p] [--info]\``
          );
        }

        const parsed = parseDownloadInput(rawInput);
        if (!parsed.target) {
          return reply(`Provide a ${provider.name} URL or search query.`);
        }

        const dlParams = { fresh: parsed.fresh };
        if (isHttpUrl(parsed.target)) dlParams.url = parsed.target;
        else dlParams.q = parsed.target;

        const data = await downloadProvider(provider.id, dlParams);
        await sendAdultDetailOptions(conn, mek, ctx, provider, data, {
          autoSend: !parsed.infoOnly,
          preferredQuality: parsed.quality
        });
      } catch (err) {
        await reply(`⚠️ ${provider.name} download error: ${extractHttpError(err)}`);
      }
    }
  );
}

cmd(
  {
    pattern: 'adultpick',
    dontAddCommandList: true,
    desc: 'Internal picker callback.',
    category: 'adult',
    react: '⚡',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { q, reply } = ctx;
    try {
      const tok = getToken(q);
      if (!tok?.url || !tok?.provider) {
        return reply('⏳ Selection expired. Search again.');
      }
      const providerMeta = PROVIDER_MAP.get(tok.provider);
      if (!providerMeta) return reply('❌ Unknown provider.');

      const data = await downloadProvider(tok.provider, { url: tok.url });
      await sendAdultDetailOptions(conn, mek, ctx, providerMeta, data, { autoSend: false });
    } catch (err) {
      await reply(`⚠️ Could not load video details: ${extractHttpError(err)}`);
    }
  }
);

cmd(
  {
    pattern: 'adultsend',
    dontAddCommandList: true,
    desc: 'Internal send callback.',
    category: 'adult',
    react: '⬇️',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { q, reply } = ctx;
    try {
      const tok = getToken(q);
      if (!tok?.dlUrl || !tok?.provider) {
        return reply('⏳ Download option expired. Select the video again.');
      }
      const providerMeta = PROVIDER_MAP.get(tok.provider);
      if (!providerMeta) return reply('❌ Unknown provider.');

      await deliverAdultVideo(conn, mek, ctx, providerMeta, tok);
    } catch (err) {
      await reply(`⚠️ Send failed: ${extractHttpError(err)}`);
    }
  }
);

cmd(
  {
    pattern: 'adultlinks',
    dontAddCommandList: true,
    desc: 'Internal direct links CTA handler.',
    category: 'adult',
    react: '🔗',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, q, runtimeSettings, reply } = ctx;
    const tok = getToken(q);
    if (!tok?.dlUrl) return reply('⏳ Link expired. Search again.');

    const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
    const buttons = [
      { type: 'url', text: '▶️ Open Stream', url: tok.dlUrl },
      { type: 'copy', text: '📋 Copy Stream URL', copy: tok.dlUrl }
    ];
    if (tok.videoUrl) {
      buttons.push({ type: 'url', text: '🌐 Source Page', url: tok.videoUrl });
    }

    await conn.sendButtons(
      from,
      {
        title: `✨ ${botName} · DIRECT LINKS`,
        text:
          `*${tok.title || 'Video'}*\n\n` +
          `🏷️ *Site:* ${tok.providerName || 'Adult'}\n` +
          `🎞️ *Quality:* ${tok.quality || 'Auto'}`,
        footer: botName,
        buttons
      },
      mek
    );
  }
);
