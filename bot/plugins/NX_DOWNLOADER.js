'use strict';
require('../lib/licenseGuard').guardFile('bot/plugins/NX_DOWNLOADER.js');

const crypto = require('crypto');
const axios = require('axios');
const NodeCache = require('node-cache');
const { cmd } = require('../command');
const { getBannerBuffer, buildOrderQuote, resolveMentionJid } = require('../lib/buttons');
const {
  DEFAULT_UA,
  httpAgent,
  httpsAgent,
  sanitizeFileName,
  extractHttpError,
  fetchSmallBuffer,
  sendMediaFromUrl
} = require('../lib/mediaDelivery');

const {
  isHttpUrl,
  extractYouTubeId,
  resolveYouTubeMedia,
  resolveFacebookVideo,
  resolveTikTokMedia,
  resolveInstagramMedia
} = require('../lib/socialScrapers');

const dlTokenCache = new NodeCache({ stdTTL: 900, maxKeys: 500, useClones: false });
const ytSearchCache = new NodeCache({ stdTTL: 180, maxKeys: 150, useClones: false });
const ttSearchCache = new NodeCache({ stdTTL: 180, maxKeys: 150, useClones: false });

function saveTok(payload) {
  const id = crypto.randomBytes(4).toString('hex');
  dlTokenCache.set(id, payload);
  return id;
}

function getTok(id) {
  return dlTokenCache.get(String(id || '').trim()) || null;
}

function getMention(conn, from, sender, senderNumber, isMe, runtimeSettings, mek) {
  const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
  const mentionJid = resolveMentionJid(from, sender, conn, isMe);
  const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber;
  const orderQuote = buildOrderQuote({
    botName,
    mentionTag,
    displayName: mek?.pushName || '',
    statusLabel: 'Media Downloader',
    messageId: mek?.key?.id
  });
  return { botName, mentionJid, mentionTag, orderQuote };
}

async function searchYouTubeKeyless(query) {
  const key = query.toLowerCase().trim();
  const cached = ytSearchCache.get(key);
  if (cached) return cached;

  const res = await axios.get(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
    {
      headers: {
        'User-Agent': DEFAULT_UA,
        'Accept-Language': 'en-US,en;q=0.9'
      },
      httpAgent,
      httpsAgent,
      timeout: 12000
    }
  );

  const match = String(res.data).match(/var ytInitialData = (\{.+?\});<\/script>/);
  if (!match) throw new Error('Could not parse YouTube search results');

  const data = JSON.parse(match[1]);
  const sections =
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];

  const items = [];
  for (const sec of sections) {
    const list = sec?.itemSectionRenderer?.contents || [];
    for (const entry of list) {
      const v = entry?.videoRenderer;
      if (!v || !v.videoId) continue;
      const title =
        v.title?.runs?.map((r) => r.text).join('') || v.title?.simpleText || 'YouTube Video';
      const channel =
        v.ownerText?.runs?.[0]?.text || v.longBylineText?.runs?.[0]?.text || 'YouTube';
      const duration = v.lengthText?.simpleText || 'LIVE';
      const views = v.shortViewCountText?.simpleText || v.viewCountText?.simpleText || 'N/A';
      const thumbs = v.thumbnail?.thumbnails || [];
      const thumbnail = thumbs[thumbs.length - 1]?.url || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`;

      items.push({
        videoId: v.videoId,
        url: `https://www.youtube.com/watch?v=${v.videoId}`,
        title,
        channel,
        duration,
        views,
        thumbnail
      });
      if (items.length >= 10) break;
    }
    if (items.length >= 10) break;
  }

  if (items.length) ytSearchCache.set(key, items);
  return items;
}

function cleanYahooText(str = '') {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseYahooTikTokHtml(html, queryLimit = 10) {
  const rawHtml = String(html || '');
  const blocks = rawHtml.split(/<li[^>]+id="resitem-\d+"[^>]*>/i).slice(1);
  const items = [];
  const seenIds = new Set();

  for (const blk of blocks) {
    const chunk = blk.split(/<\/li>/i)[0] || blk.slice(0, 3500);
    const refRaw = chunk.match(/data-referenceurl="([^"]+)"/i)?.[1] || '';
    const decodedChunk = chunk.replace(/%3A/gi, ':').replace(/%2F/gi, '/').replace(/%40/gi, '@');
    const urlM = (refRaw || decodedChunk).match(
      /https?:\/\/(?:www\.)?tiktok\.com\/@([A-Za-z0-9._-]+)\/video\/(\d+)/i
    );
    if (!urlM || seenIds.has(urlM[2])) continue;
    seenIds.add(urlM[2]);

    const rawTitle =
      chunk.match(/<p[^>]*class="[^"]*tile-title[^"]*"[^>]*>([\s\S]*?)<\/p>/i)?.[1] ||
      chunk.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i)?.[1] ||
      chunk.match(/title="([^"]+)"/i)?.[1] ||
      chunk.match(/alt="([^"]+)"/i)?.[1] ||
      `TikTok Video by @${urlM[1]}`;
    const durM = chunk.match(/>(\d{1,2}:\d{2})</);
    const thumbM = chunk.match(/<img[^>]+src="(https?:\/\/[^"]+)"/i);

    items.push({
      title: cleanYahooText(rawTitle) || `TikTok Video by @${urlM[1]}`,
      author: `@${urlM[1]}`,
      duration: durM?.[1] || '',
      thumbnail: (thumbM?.[1] || '').replace(/&amp;/g, '&'),
      url: `https://www.tiktok.com/@${urlM[1]}/video/${urlM[2]}`
    });
    if (items.length >= queryLimit) return items;
  }

  // Only scan outside resitem blocks if blocks existed without full match; avoid scraping empty-result ads
  if (blocks.length > 0 && items.length < queryLimit) {
    const fallbackMatches = [
      ...rawHtml
        .replace(/%3A/gi, ':')
        .replace(/%2F/gi, '/')
        .replace(/%40/gi, '@')
        .matchAll(/https?:\/\/(?:www\.)?tiktok\.com\/@([A-Za-z0-9._-]+)\/video\/(\d+)/gi)
    ];
    for (const um of fallbackMatches) {
      if (seenIds.has(um[2])) continue;
      seenIds.add(um[2]);
      items.push({
        title: `TikTok Video by @${um[1]}`,
        author: `@${um[1]}`,
        duration: '',
        thumbnail: '',
        url: `https://www.tiktok.com/@${um[1]}/video/${um[2]}`
      });
      if (items.length >= queryLimit) break;
    }
  }

  return items;
}

function rankTikTokSearchResults(items = [], query = '') {
  const tokens = String(query || '')
    .toLowerCase()
    .split(/[\s,._-]+/)
    .filter((w) => w.length >= 2);
  if (!tokens.length) return items;

  const scored = items.map((it, idx) => {
    const hay = `${it.title || ''} ${it.author || ''}`.toLowerCase();
    let score = 0;
    for (const t of tokens) {
      if (hay.includes(t)) score += 1;
    }
    return { item: it, score, idx };
  });

  const matching = scored.filter((s) => s.score > 0);
  if (!matching.length) return [];
  matching.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return matching.map((s) => s.item);
}

async function searchTikTokVideosKeyless(query, limit = 10) {
  const cleanQ = String(query || '').trim();
  const cacheKey = `${cleanQ.toLowerCase()}::${limit}`;
  const cached = ttSearchCache.get(cacheKey);
  if (cached) return cached;

  const words = cleanQ.split(/\s+/).filter((w) => w.length >= 2);
  const attempts = [`site:tiktok.com ${cleanQ}`, `tiktok ${cleanQ}`];
  if (words.length > 2) {
    attempts.push(`site:tiktok.com ${words.slice(0, 2).join(' ')}`);
  }

  let bestFallback = [];
  for (const searchTerm of attempts) {
    try {
      const res = await axios.get(
        `https://video.search.yahoo.com/search/video?p=${encodeURIComponent(searchTerm)}`,
        {
          headers: { 'User-Agent': DEFAULT_UA, 'Accept-Language': 'en-US,en;q=0.9' },
          httpAgent,
          httpsAgent,
          timeout: 12000
        }
      );
      const parsed = parseYahooTikTokHtml(res.data, Math.max(limit * 2, 20));
      if (!parsed.length) continue;

      const ranked = rankTikTokSearchResults(parsed, cleanQ);
      if (ranked.length > 0) {
        const finalItems = ranked.slice(0, limit);
        ttSearchCache.set(cacheKey, finalItems);
        return finalItems;
      }
      if (!bestFallback.length && searchTerm.startsWith('site:tiktok.com')) {
        bestFallback = parsed.slice(0, limit);
      }
    } catch {
      // Try next pattern
    }
  }

  if (bestFallback.length) {
    ttSearchCache.set(cacheKey, bestFallback);
    return bestFallback;
  }
  return [];
}



// ==================== 1. YOUTUBE SEARCH ====================
cmd(
  {
    pattern: 'yt',
    alias: ['yts', 'ytsearch'],
    desc: '🔎 Search YouTube videos cleanly with zero API keys.',
    category: 'downloader',
    react: '🎬',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, q, sender, senderNumber, isMe, runtimeSettings, reply } = ctx;
    try {
      if (!q) {
        return reply(`🎬 *Usage:* \`${prefix}yt <song or video name>\`\nExample: \`${prefix}yt Alan Walker Faded\``);
      }

      const items = await searchYouTubeKeyless(q.trim());
      if (!items.length) return reply(`❌ No YouTube results found for *${q}*.`);

      const { botName, mentionJid, mentionTag, orderQuote } = getMention(
        conn,
        from,
        sender,
        senderNumber,
        isMe,
        runtimeSettings,
        mek
      );

      const thumbBuf = (await fetchSmallBuffer(items[0].thumbnail)) || getBannerBuffer();
      const lines = [];
      const rows = [];

      items.forEach((v, idx) => {
        const n = idx + 1;
        lines.push(`*${n}.* 🎬 *${v.title.slice(0, 62)}${v.title.length > 62 ? '...' : ''}*\n   ⏱️ ${v.duration} · 👤 ${v.channel} · 👁️ ${v.views}`);
        const tok = saveTok({ type: 'ytpick', video: v });
        rows.push({
          header: `⏱️ ${v.duration}`,
          title: `${n}. ${v.title.slice(0, 62)}`,
          description: `${v.channel} · ${v.views}`,
          id: `${prefix}ytpick ${tok}`
        });
      });

      const text =
        `╭─ 🎬 *YOUTUBE SEARCH*\n` +
        `│ 👤 *User:* @${mentionTag}\n` +
        `│ 🔎 *Query:* ${q.trim()}\n` +
        `│ 📊 *Found:* ${items.length} videos\n` +
        `╰─────────────\n\n` +
        `${lines.join('\n')}`;

      await conn.sendList(
        from,
        {
          title: `✨ ${botName} · YOUTUBE`,
          text,
          footer: `👇 Select a video for MP3 / MP4 options`,
          buttonText: '🎬 Select Video',
          image: thumbBuf,
          mentions: mentionJid ? [mentionJid] : [],
          sections: [{ title: '📺 Top Results', highlight_label: `${items.length}`, rows }]
        },
        orderQuote
      );
    } catch (err) {
      await reply(`⚠️ YouTube search error: ${extractHttpError(err)}`);
    }
  }
);

cmd(
  {
    pattern: 'ytpick',
    dontAddCommandList: true,
    desc: 'Internal YouTube picker callback.',
    category: 'downloader',
    react: '⚡',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, q, sender, senderNumber, isMe, runtimeSettings, reply } = ctx;
    const tok = getTok(q);
    if (!tok?.video) return reply('⏳ Selection expired. Search again.');

    const v = tok.video;
    const { botName, mentionJid, mentionTag, orderQuote } = getMention(
      conn,
      from,
      sender,
      senderNumber,
      isMe,
      runtimeSettings,
      mek
    );
    const thumbBuf = (await fetchSmallBuffer(v.thumbnail)) || getBannerBuffer();

    const text =
      `╭─ ✨ *YOUTUBE READY*\n` +
      `│ 👤 *User:* @${mentionTag}\n` +
      `│ ⏱️ *Duration:* ${v.duration}\n` +
      `│ 👁️ *Views:* ${v.views}\n` +
      `│ 📺 *Channel:* ${v.channel}\n` +
      `╰─────────────\n\n` +
      `🎬 *${v.title}*`;

    await conn.sendList(
      from,
      {
        title: `✨ ${botName} · CHOOSE FORMAT`,
        text,
        footer: `📦 > 42 MB MP4 files sent as Document`,
        buttonText: '📥 Download Format',
        image: thumbBuf,
        mentions: mentionJid ? [mentionJid] : [],
        sections: [
          {
            title: '🎧 Audio / Video Formats',
            rows: [
              {
                header: '🎵 MP3',
                title: '🎧 Download Audio (MP3)',
                description: 'Info Card + MP3 Audio',
                id: `${prefix}song ${v.url}`
              },
              {
                header: '🎬 360p MP4',
                title: '🎥 Download Video (Fast MP4)',
                description: 'Playable H.264 · Document > 42 MB',
                id: `${prefix}video ${v.url}`
              },
              {
                header: '🎞️ 480p HD',
                title: '✨ Download Video (480p HD)',
                description: 'Higher quality · Document > 42 MB',
                id: `${prefix}video ${v.url} --480`
              }
            ]
          }
        ]
      },
      orderQuote
    );
  }
);

// ==================== 2. YOUTUBE MP3 / SONG ====================
cmd(
  {
    pattern: 'song',
    alias: ['ytmp3', 'play', 'mp3'],
    desc: '🎵 Send YouTube thumbnail + details card first, then MP3 audio.',
    category: 'downloader',
    react: '🎵',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, q, quoted, runtimeSettings, reply } = ctx;
    const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
    try {
      const input = (q || '').trim() || (quoted?.body || quoted?.text || '').trim();
      if (!input) {
        return reply(`🎵 *Usage:* \`${prefix}song <song name or YouTube URL>\``);
      }

      let targetUrl = input;
      let meta = null;
      let resolved = null;
      const vidId = extractYouTubeId(input);

      if (!vidId) {
        const hits = await searchYouTubeKeyless(input);
        if (!hits.length) return reply(`❌ No YouTube results for *${input}*.`);
        const nonLive = hits.filter((h) => h.duration !== 'LIVE');
        const candidates = (nonLive.length ? nonLive : hits).slice(0, 2);
        let lastErr = null;
        for (const cand of candidates) {
          try {
            meta = cand;
            targetUrl = cand.url;
            resolved = await resolveYouTubeMedia(targetUrl, 'mp3', '128k');
            break;
          } catch (e) {
            lastErr = e;
          }
        }
        if (!resolved) throw lastErr || new Error('No downloadable YouTube audio found');
      } else {
        resolved = await resolveYouTubeMedia(targetUrl, 'mp3', '128k');
      }

      const finalVidId = extractYouTubeId(targetUrl);
      const title = meta?.title || resolved.title || 'YouTube Audio';
      const channel = meta?.channel || resolved.uploader || 'YouTube';
      const duration = meta?.duration || resolved.duration || 'N/A';
      const views = meta?.views || '';
      const thumbUrl =
        meta?.thumbnail ||
        resolved.thumbnail ||
        (finalVidId ? `https://i.ytimg.com/vi/${finalVidId}/hqdefault.jpg` : '');

      const thumbBuf = await fetchSmallBuffer(thumbUrl);
      const detailsCaption =
        `╭─ 🎵 *SONG DETAILS*\n` +
        `│ 🎶 *Title:* ${title}\n` +
        `│ 👤 *Channel:* ${channel}\n` +
        `│ ⏱️ *Duration:* ${duration}\n` +
        (views ? `│ 👁️ *Views:* ${views}\n` : '') +
        `│ 🎧 *Format:* MP3 Audio\n` +
        `╰─────────────\n` +
        `⏳ _Uploading MP3..._`;

      // Always send thumbnail image + song details BEFORE sending the MP3 audio
      await conn
        .sendMessage(
          from,
          thumbBuf ? { image: thumbBuf, caption: detailsCaption } : { text: detailsCaption },
          { quoted: mek }
        )
        .catch(() => {});

      await sendMediaFromUrl(conn, mek, from, resolved.downloadUrl, {
        type: 'audio',
        title,
        fileName: sanitizeFileName(title),
        caption: `🎵 *${title}*`,
        mimetype: 'audio/mpeg',
        convertToMp3: Boolean(resolved.convertToMp3),
        headers: resolved.headers,
        botName
      });
    } catch (err) {
      await reply(`⚠️ Song download error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 3. YOUTUBE MP4 / VIDEO ====================
cmd(
  {
    pattern: 'video',
    alias: ['ytmp4', 'ytdl', 'mp4'],
    desc: '🎬 Download playable YouTube video (MP4) by title or URL (> 42 MB sent as Document).',
    category: 'downloader',
    react: '🎬',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, q, quoted, runtimeSettings, reply } = ctx;
    const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
    try {
      const raw = (q || '').trim() || (quoted?.body || quoted?.text || '').trim();
      if (!raw) {
        return reply(`🎬 *Usage:* \`${prefix}video <title or YouTube URL> [--480 | --hd]\``);
      }

      let quality = '360p';
      if (/(?:^|\s)--(?:hd|720)(?=\s|$)/i.test(raw)) quality = '720p';
      else if (/(?:^|\s)--480(?=\s|$)/i.test(raw)) quality = '480p';
      const input = raw.replace(/(?:^|\s)--(?:hd|720|480|360)(?=\s|$)/gi, '').trim();

      let targetUrl = input;
      let meta = null;
      let resolved = null;

      if (!extractYouTubeId(input)) {
        const hits = await searchYouTubeKeyless(input);
        if (!hits.length) return reply(`❌ No YouTube results for *${input}*.`);
        const nonLive = hits.filter((h) => h.duration !== 'LIVE');
        const candidates = (nonLive.length ? nonLive : hits).slice(0, 2);
        let lastErr = null;
        for (const cand of candidates) {
          try {
            meta = cand;
            targetUrl = cand.url;
            resolved = await resolveYouTubeMedia(targetUrl, 'mp4', quality);
            break;
          } catch (e) {
            lastErr = e;
          }
        }
        if (!resolved) throw lastErr || new Error('No downloadable YouTube video found');
      } else {
        resolved = await resolveYouTubeMedia(targetUrl, 'mp4', quality);
      }

      const title = meta?.title || resolved.title || 'YouTube Video';
      const thumbUrl = meta?.thumbnail || resolved.thumbnail || `https://i.ytimg.com/vi/${extractYouTubeId(targetUrl)}/hqdefault.jpg`;

      await sendMediaFromUrl(conn, mek, from, resolved.downloadUrl, {
        type: 'video',
        title,
        fileName: sanitizeFileName(title),
        caption:
          `🎬 *${title}*\n` +
          `🎞️ *Quality:* ${quality}` +
          (meta ? ` · ⏱️ ${meta.duration} · 📺 ${meta.channel}` : ` · 📺 YouTube`),
        mimetype: 'video/mp4',
        thumbnailUrl: thumbUrl,
        audioStreamUrl: resolved.audioStreamUrl || '',
        headers: resolved.headers,
        botName
      });
    } catch (err) {
      await reply(`⚠️ Video download error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 4. FACEBOOK DOWNLOADER ====================
cmd(
  {
    pattern: 'fb',
    alias: ['fbdl', 'facebook'],
    desc: '📘 Download Facebook Watch / Reels videos in HD/SD (no API key).',
    category: 'downloader',
    react: '📘',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, q, quoted, runtimeSettings, reply } = ctx;
    const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
    try {
      const raw = (q || '').trim() || (quoted?.body || quoted?.text || '').trim();
      if (!raw || !isHttpUrl(raw.replace(/\s+--sd/i, '').trim())) {
        return reply(`📘 *Usage:* \`${prefix}fb <facebook_video_url> [--sd]\``);
      }

      const preferSd = /\s--sd(?:\s|$)/i.test(raw);
      const url = raw.replace(/\s+--sd/gi, '').trim();

      const fb = await resolveFacebookVideo(url);
      const chosenUrl = preferSd ? (fb.sdUrl || fb.hdUrl) : (fb.hdUrl || fb.sdUrl);
      const quality = chosenUrl === fb.hdUrl ? 'HD' : 'SD';

      await sendMediaFromUrl(conn, mek, from, chosenUrl, {
        type: 'video',
        title: fb.title,
        fileName: `${sanitizeFileName(fb.title)}_${quality}`,
        caption: `📘 *${fb.title}*\n🎞️ *Quality:* ${quality}`,
        mimetype: 'video/mp4',
        thumbnailUrl: fb.thumbnail,
        botName
      });
    } catch (err) {
      await reply(`⚠️ Facebook download error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 5. TIKTOK DOWNLOADER & SEARCH ====================
cmd(
  {
    pattern: 'tiktok',
    alias: ['tt', 'ttdl', 'ttmp3'],
    desc: '🎵 Download TikTok videos (No Watermark), slideshows, or MP3 audio (--audio).',
    category: 'downloader',
    react: '🎵',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, command, q, quoted, runtimeSettings, reply } = ctx;
    const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
    try {
      const raw = (q || '').trim() || (quoted?.body || quoted?.text || '').trim();
      const wantHd = /(?:^|\s)--hd(?=\s|$)/i.test(raw);
      const wantAudio = command === 'ttmp3' || /(?:^|\s)--(?:audio|mp3)(?=\s|$)/i.test(raw);
      const cleanUrl = raw.replace(/(?:^|\s)--(?:audio|mp3|hd)(?=\s|$)/gi, '').trim();

      if (!cleanUrl || !isHttpUrl(cleanUrl)) {
        return reply(`🎵 *Usage:* \`${prefix}tt <tiktok_url> [--audio | --hd]\`\n🔎 *Search:* \`${prefix}tts <keyword>\``);
      }

      const tt = await resolveTikTokMedia(cleanUrl, { requireAudio: wantAudio });
      const title = tt.title || 'TikTok Video';
      const author = tt.author || 'TikTok';

      if (wantAudio) {
        if (!tt.audioUrl) return reply('❌ No audio track found for this TikTok.');
        return await sendMediaFromUrl(conn, mek, from, tt.audioUrl, {
          type: 'audio',
          title,
          fileName: `${sanitizeFileName(title)}_tiktok`,
          caption: `🎵 *${title}*\n👤 *Author:* ${author}`,
          mimetype: 'audio/mpeg',
          headers: {},
          botName
        });
      }

      const imageItems = (tt.items || []).filter((it) => it.type === 'image');
      if (imageItems.length > 0) {
        for (let i = 0; i < Math.min(imageItems.length, 6); i++) {
          await conn.sendMessage(
            from,
            {
              image: { url: imageItems[i].url },
              caption: i === 0 ? `📸 *${title}*\n👤 *Author:* ${author}\n🖼️ *Slide:* 1/${imageItems.length}` : ''
            },
            { quoted: mek }
          );
        }
        return;
      }

      const vidUrl = wantHd
        ? tt.hdUrl || tt.sdUrl || tt.items?.[0]?.url
        : tt.sdUrl || tt.items?.[0]?.url || tt.hdUrl;
      if (!vidUrl) return reply('❌ No video stream returned.');

      const statsLine = tt.stats
        ? `\n❤️ ${tt.stats.likes || 0} · 💬 ${tt.stats.comments || 0} · 🔁 ${tt.stats.shares || 0}`
        : '';

      await sendMediaFromUrl(conn, mek, from, vidUrl, {
        type: 'video',
        title,
        fileName: sanitizeFileName(title),
        caption: `🎵 *${title}*\n👤 *Creator:* ${author}${statsLine}`,
        mimetype: 'video/mp4',
        thumbnailUrl: tt.thumbnail || '',
        headers: tt.items?.[0]?.headers || {},
        botName
      });
    } catch (err) {
      await reply(`⚠️ TikTok download error: ${extractHttpError(err)}`);
    }
  }
);

cmd(
  {
    pattern: 'ttsearch',
    alias: ['tts', 'tiktoksearch'],
    desc: '🔎 Search TikTok videos or browse trending TikToks (no API key).',
    category: 'downloader',
    react: '🔎',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, q, sender, senderNumber, isMe, runtimeSettings, reply } = ctx;
    try {
      const { botName, mentionJid, mentionTag, orderQuote } = getMention(
        conn,
        from,
        sender,
        senderNumber,
        isMe,
        runtimeSettings,
        mek
      );

      let items = [];
      const query = (q || '').trim();

      if (!query || query.toLowerCase() === 'trending') {
        try {
          const res = await axios.get('https://www.tikwm.com/api/feed/list?region=US&count=10', {
            headers: { 'User-Agent': DEFAULT_UA },
            httpAgent,
            httpsAgent,
            timeout: 8000
          });
          const list = res.data?.data || [];
          items = list.slice(0, 10).map((v) => ({
            title: v.title || 'Trending TikTok',
            author: v.author?.unique_id ? `@${v.author.unique_id}` : 'TikTok',
            url: `https://www.tiktok.com/@${v.author?.unique_id || 'tiktok'}/video/${v.video_id}`,
            plays: v.play_count || 0,
            thumbnail: v.cover || '',
            duration: ''
          }));
        } catch {
          items = [];
        }
        if (!items.length) {
          items = await searchTikTokVideosKeyless('viral trending', 10);
        }
      } else {
        items = await searchTikTokVideosKeyless(query, 10);
      }

      if (!items.length) {
        return reply(`❌ No TikTok videos found for *${query}*. Try another keyword or \`${prefix}tts trending\`.`);
      }

      const thumbBuf = (await fetchSmallBuffer(items[0]?.thumbnail)) || getBannerBuffer();

      const rows = items.map((it, i) => ({
        header: it.author,
        title: `${i + 1}. ${it.title.slice(0, 62)}`,
        description: it.plays ? `▶️ ${it.plays} plays` : it.duration ? `⏱️ ${it.duration} · No Watermark` : 'Tap to download without watermark',
        id: `${prefix}tt ${it.url}`
      }));

      const lines = items.map(
        (it, i) =>
          `*${i + 1}.* 🎵 *${it.title.slice(0, 58)}${it.title.length > 58 ? '...' : ''}*\n` +
          `   👤 ${it.author}${it.duration ? ` · ⏱️ ${it.duration}` : ''}`
      );

      await conn.sendList(
        from,
        {
          title: `✨ ${botName} · TIKTOK SEARCH`,
          text:
            `╭─ 🎵 *TIKTOK RESULTS*\n` +
            `│ 👤 *User:* @${mentionTag}\n` +
            `│ 🔎 *Query:* ${query || 'trending'}\n` +
            `│ 📊 *Hits:* ${items.length}\n` +
            `╰─────────────\n\n` +
            `${lines.join('\n')}`,
          footer: `👇 Select any TikTok to download No-Watermark`,
          buttonText: '🎵 Select TikTok',
          image: thumbBuf,
          mentions: mentionJid ? [mentionJid] : [],
          sections: [{ title: '🔥 TikTok Videos', highlight_label: `${items.length}`, rows }]
        },
        orderQuote
      );
    } catch (err) {
      await reply(`⚠️ TikTok search error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 6. INSTAGRAM DOWNLOADER ====================
cmd(
  {
    pattern: 'ig',
    alias: ['igdl', 'insta', 'reels', 'instagram'],
    desc: '📸 Download public Instagram Reels / Posts (no API key).',
    category: 'downloader',
    react: '📸',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, q, quoted, runtimeSettings, reply } = ctx;
    const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
    try {
      const url = (q || '').trim() || (quoted?.body || quoted?.text || '').trim();
      if (!url || !isHttpUrl(url)) {
        return reply(`📸 *Usage:* \`${prefix}ig <instagram_reel_or_post_url>\``);
      }

      const ig = await resolveInstagramMedia(url);
      const item = ig.items?.[0];
      if (!item?.url) throw new Error('No Instagram media URL found');
      await sendMediaFromUrl(conn, mek, from, item.url, {
        type: item.type === 'image' ? 'image' : 'video',
        title: ig.title,
        fileName: sanitizeFileName(ig.title),
        caption: `📸 *Instagram ${item.type === 'image' ? 'Post' : 'Reel'}*\n📝 ${ig.title}`,
        mimetype: item.type === 'image' ? 'image/jpeg' : 'video/mp4',
        thumbnailUrl: ig.thumbnail,
        botName
      });
    } catch (err) {
      await reply(`⚠️ Instagram download error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 7. MEDIAFIRE DOWNLOADER ====================
cmd(
  {
    pattern: 'mediafire',
    alias: ['mf', 'mfdl'],
    desc: '📁 Download MediaFire files directly as WhatsApp Document.',
    category: 'downloader',
    react: '📁',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, q, quoted, runtimeSettings, reply } = ctx;
    const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
    try {
      const url = (q || '').trim() || (quoted?.body || quoted?.text || '').trim();
      if (!url || !url.includes('mediafire.com')) {
        return reply(`📁 *Usage:* \`${prefix}mf <mediafire_file_url>\``);
      }

      const page = await axios.get(url, {
        headers: { 'User-Agent': DEFAULT_UA },
        httpAgent,
        httpsAgent,
        timeout: 15000
      });

      const dlMatch = String(page.data).match(/href="(https:\/\/download[^"]+)"[^>]*id="downloadButton"/i) ||
        String(page.data).match(/id="downloadButton"[^>]*href="(https:\/\/[^"]+)"/i);

      if (!dlMatch?.[1]) {
        return reply('❌ Could not locate MediaFire direct download link (file may be removed).');
      }

      const directUrl = dlMatch[1];
      const fileNameRaw = decodeURIComponent(directUrl.split('/').pop()?.split('?')[0] || 'mediafire_file');

      await sendMediaFromUrl(conn, mek, from, directUrl, {
        type: 'document',
        title: fileNameRaw,
        fileName: fileNameRaw,
        caption: `📁 *MediaFire File*\n📄 *Name:* ${fileNameRaw}`,
        botName
      });
    } catch (err) {
      await reply(`⚠️ MediaFire error: ${extractHttpError(err)}`);
    }
  }
);
