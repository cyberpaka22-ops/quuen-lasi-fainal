'use strict';
require('../lib/licenseGuard').guardFile('bot/plugins/NX_MEDIA_ID.js');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const axios = require('axios');
const { downloadMediaMessage, getContentType } = require('@rexxhayanasi/elaina-baileys');
const { Shazam, s16LEToSamplesArray } = require('shazam-api');
const { cmd } = require('../command');
const { getBannerBuffer, buildOrderQuote, resolveMentionJid } = require('../lib/buttons');
const {
  TMP_DIR,
  ensureTmpDir,
  httpAgent,
  httpsAgent,
  fetchVerifiedImageBuffer,
  normalizeImageToJpegBuffer,
  extractVisualOrQuotedMedia,
  extractHttpError,
  resolveFfmpegBin,
  probeVideoMetadata
} = require('../lib/mediaDelivery');
const { uploadImageBufferTemp, yandexReverseImageSearch } = require('../lib/reverseImageSocial');

const execFileAsync = promisify(execFile);

function normalizeExternalUrl(rawUrl = '') {
  let s = String(rawUrl || '').trim();
  if (!s) return '';
  if (s.startsWith('intent://')) {
    const schemeM = s.match(/;scheme=([a-z0-9+.-]+)/i);
    const scheme = schemeM?.[1] === 'http' || schemeM?.[1] === 'https' ? 'https' : schemeM?.[1] || 'https';
    s = `${scheme}://${s.replace(/^intent:\/\//i, '').split('#Intent;')[0]}`;
  }
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' && /music\.apple\.com$/i.test(u.hostname)) {
      u.protocol = 'https:';
    }
    for (const param of ['mttnagencyid', 'mttnsiteid', 'mttn3pid', 'mttnsub1', 'mttnsub2', 'itscg', 'itsct', 'app']) {
      u.searchParams.delete(param);
    }
    return u.toString();
  } catch {
    return s;
  }
}

function cleanPrimaryArtist(artist = '') {
  return String(artist || '')
    .split(/[,&;]|\b(?:feat\.?|ft\.?|x|with)\b/i)[0]
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMediaFromContext(mek, m, allowed = ['audioMessage', 'videoMessage', 'imageMessage', 'documentMessage']) {
  return extractVisualOrQuotedMedia(mek, m, allowed);
}

async function decodeBufferToPcmSamples(buffer, ext = 'mp3', durationSec = 12) {
  ensureTmpDir();
  const id = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const inPath = path.join(TMP_DIR, `shz_in_${id}.${ext}`);
  const pcmPath = path.join(TMP_DIR, `shz_out_${id}.s16le`);
  try {
    await fs.promises.writeFile(inPath, buffer);
    await execFileAsync(
      resolveFfmpegBin(),
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        inPath,
        '-vn',
        '-t',
        String(durationSec),
        '-ac',
        '1',
        '-ar',
        '16000',
        '-f',
        's16le',
        '-acodec',
        'pcm_s16le',
        pcmPath
      ],
      { timeout: 25000 }
    );
    const pcmBuf = await fs.promises.readFile(pcmPath);
    if (!pcmBuf || pcmBuf.length < 16000) return null;
    return s16LEToSamplesArray(pcmBuf);
  } finally {
    await fs.promises.unlink(inPath).catch(() => {});
    await fs.promises.unlink(pcmPath).catch(() => {});
  }
}

async function extractRepresentativeVideoFrame(videoBuffer, ext = 'mp4') {
  ensureTmpDir();
  const id = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const inPath = path.join(TMP_DIR, `vid_id_${id}.${ext}`);
  try {
    await fs.promises.writeFile(inPath, videoBuffer);
    const meta = await probeVideoMetadata(inPath).catch(() => ({ seconds: 0 }));
    const seekSec = meta.seconds >= 6 ? Math.min(Math.round(meta.seconds * 0.35), 18) : meta.seconds >= 2 ? 1.5 : 0.2;
    const { stdout } = await execFileAsync(
      resolveFfmpegBin(),
      [
        '-loglevel',
        'error',
        '-ss',
        String(seekSec),
        '-i',
        inPath,
        '-an',
        '-sn',
        '-dn',
        '-frames:v',
        '1',
        '-vf',
        'scale=720:-1',
        '-c:v',
        'mjpeg',
        '-q:v',
        '3',
        '-f',
        'image2pipe',
        'pipe:1'
      ],
      { encoding: 'buffer', timeout: 15000, maxBuffer: 4 * 1024 * 1024 }
    );
    return Buffer.isBuffer(stdout) && stdout.length > 500 ? stdout : null;
  } finally {
    await fs.promises.unlink(inPath).catch(() => {});
  }
}

async function recognizeTrackFromBuffer(buffer, ext = 'mp3') {
  const samples = await decodeBufferToPcmSamples(buffer, ext, 12);
  if (!samples || !samples.length) return null;
  const shazam = new Shazam();
  const full = await shazam.fullRecognizeSong(samples);
  const track = full?.track;
  if (!track?.title) return null;

  const songSection = Array.isArray(track.sections)
    ? track.sections.find((s) => s.type === 'SONG')
    : null;
  const metaList = Array.isArray(songSection?.metadata) ? songSection.metadata : [];
  const getMeta = (k) => metaList.find((x) => x.title === k)?.text || '';

  let appleMusicUrl = '';
  for (const opt of track.hub?.options || []) {
    for (const act of opt.actions || []) {
      if (act?.uri && /apple\.com|music\.apple/i.test(act.uri)) {
        appleMusicUrl = normalizeExternalUrl(act.uri);
        break;
      }
    }
    if (appleMusicUrl) break;
  }
  if (!appleMusicUrl && Array.isArray(track.hub?.providers)) {
    for (const prov of track.hub.providers) {
      for (const act of prov.actions || []) {
        if (act?.uri && /apple\.com/i.test(act.uri)) {
          appleMusicUrl = normalizeExternalUrl(act.uri);
          break;
        }
      }
      if (appleMusicUrl) break;
    }
  }

  return {
    title: String(track.title).trim(),
    artist: String(track.subtitle || 'Unknown Artist').trim(),
    primaryArtist: cleanPrimaryArtist(track.subtitle || ''),
    album: getMeta('Album'),
    released: getMeta('Released'),
    genre: track.genres?.primary || '',
    shazamUrl: normalizeExternalUrl(track.share?.href || track.url || ''),
    appleMusicUrl,
    coverUrl: track.images?.coverarthq || track.images?.coverart || ''
  };
}

async function queryTraceMoe(imageBuffer) {
  const res = await axios.post('https://api.trace.moe/search?anilistInfo', imageBuffer, {
    headers: { 'Content-Type': 'image/jpeg' },
    httpAgent,
    httpsAgent,
    timeout: 12000
  });
  const top = res.data?.result?.[0];
  if (!top) return null;

  const ani = top.anilist || {};
  const titles = ani.title || {};
  const fmtSec = (sec) => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };

  return {
    similarity: Number(top.similarity || 0),
    title: titles.english || titles.romaji || titles.native || top.filename || 'Anime',
    romaji: titles.romaji || '',
    episode: top.episode || null,
    from: fmtSec(top.from),
    to: fmtSec(top.to),
    anilistUrl: ani.id ? `https://anilist.co/anime/${ani.id}` : '',
    isAdult: Boolean(ani.isAdult)
  };
}

// ==================== 1. SONG ID (.songid / .shazam) ====================
cmd(
  {
    pattern: 'songid',
    alias: ['shazam', 'findsong', 'whatsong'],
    desc: '🎵 Identify any song from an audio, voice note, or video clip (no API key).',
    category: 'search',
    react: '🎵',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, sender, senderNumber, isMe, pushname, runtimeSettings, reply } = ctx;
    const botName = runtimeSettings?.BOT_NAME || 'Queen Lasii Mini';

    try {
      const target = extractMediaFromContext(mek, m, ['audioMessage', 'videoMessage', 'documentMessage']);
      if (!target) {
        return reply(`🎵 *Usage:* Reply to any audio, voice note, or video clip with \`${prefix}songid\``);
      }

      const buf = await downloadMediaMessage(
        { key: target.key, message: target.message },
        'buffer',
        {},
        { reuploadRequest: conn.updateMediaMessage }
      );
      if (!buf || buf.length < 1000) {
        return reply('❌ Failed to download audio/video clip from chat.');
      }

      const ext =
        target.mediaType === 'videoMessage'
          ? 'mp4'
          : target.mimetype.includes('ogg')
            ? 'ogg'
            : target.mimetype.includes('m4a') || target.mimetype.includes('mp4')
              ? 'm4a'
              : 'mp3';

      const track = await recognizeTrackFromBuffer(buf, ext);
      if (!track) {
        return reply('❌ Could not recognize any song from this audio clip. Try a clearer 5–12s section.');
      }

      const mentionJid = resolveMentionJid(from, sender, conn, isMe);
      const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber || '';
      const orderQuote = buildOrderQuote({
        botName,
        mentionTag,
        displayName: pushname || mek?.pushName || '',
        statusLabel: 'Song ID',
        messageId: mek?.key?.id || `QLM_SONGID_${Date.now()}`
      });

      const coverBuf = (track.coverUrl ? await fetchVerifiedImageBuffer(track.coverUrl, {}, 8000) : null) || getBannerBuffer();
      const shortSearch = track.primaryArtist ? `${track.title} ${track.primaryArtist}` : track.title;

      const text =
        `╭─ 🎶 *SONG IDENTIFIED*\n` +
        `│ 🎵 *Title:* ${track.title}\n` +
        `│ 👤 *Artist:* ${track.artist}\n` +
        (track.album ? `│ 💿 *Album:* ${track.album}\n` : '') +
        (track.genre ? `│ 🎧 *Genre:* ${track.genre}\n` : '') +
        (track.released ? `│ 📅 *Released:* ${track.released}\n` : '') +
        `│ ⚡ *Engine:* Shazam Acoustic Fingerprint (No API Key)\n` +
        `╰─────────────\n\n` +
        (track.shazamUrl ? `🔗 *Shazam:* ${track.shazamUrl}\n` : '') +
        (track.appleMusicUrl ? `🍎 *Apple Music:* ${track.appleMusicUrl}\n` : '');

      await conn.sendList(
        from,
        {
          title: `🎵 ${botName} · SONG ID`,
          text: text.trim(),
          footer: `Tap below to download MP3, Video, or Full Lyrics`,
          buttonText: '⚡ Download & Lyrics',
          image: coverBuf,
          mentions: mentionJid ? [mentionJid] : [],
          sections: [
            {
              title: '🎶 Actions',
              rows: [
                {
                  header: 'MP3 AUDIO',
                  title: `🎧 Download MP3: ${track.title.slice(0, 36)}`,
                  description: `${track.primaryArtist || track.artist}`,
                  id: `${prefix}song ${shortSearch}`
                },
                {
                  header: 'MP4 VIDEO',
                  title: `🎬 Download Video: ${track.title.slice(0, 36)}`,
                  description: `${track.primaryArtist || track.artist}`,
                  id: `${prefix}video ${shortSearch}`
                },
                {
                  header: 'LYRICS',
                  title: '📝 Get Full Song Lyrics',
                  description: 'Fetch complete synced/plain lyrics',
                  id: `${prefix}lyrics ${shortSearch}`
                },
                {
                  header: 'WEB SEARCH',
                  title: '🌐 Search Song Details on Google',
                  description: 'Track info, artists & links',
                  id: `${prefix}google ${shortSearch}`
                }
              ]
            }
          ]
        },
        orderQuote
      );
    } catch (err) {
      await reply(`⚠️ Song recognition error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 2. VIDEO / SCENE ID (.videoid / .whatanime) ====================
cmd(
  {
    pattern: 'videoid',
    alias: ['sceneid', 'findvideo', 'whatanime', 'animeid'],
    desc: '🎬 Identify any video scene, anime episode, or music clip with source links (no API key).',
    category: 'search',
    react: '🎬',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, sender, senderNumber, isMe, pushname, runtimeSettings, reply } = ctx;
    const botName = runtimeSettings?.BOT_NAME || 'Queen Lasii Mini';

    try {
      const target = extractMediaFromContext(mek, m, ['videoMessage', 'imageMessage']);
      if (!target) {
        return reply(`🎬 *Usage:* Send or reply to any video clip or scene screenshot with \`${prefix}videoid\``);
      }

      const rawBuf = await downloadMediaMessage(
        { key: target.key, message: target.message },
        'buffer',
        {},
        { reuploadRequest: conn.updateMediaMessage }
      );
      if (!rawBuf || rawBuf.length < 500) {
        return reply('❌ Failed to download video/image from chat.');
      }

      let frameBuf = rawBuf;
      let audioTrack = null;
      if (target.mediaType === 'videoMessage') {
        const [f, tr] = await Promise.all([
          extractRepresentativeVideoFrame(rawBuf, 'mp4').catch(() => null),
          recognizeTrackFromBuffer(rawBuf, 'mp4').catch(() => null)
        ]);
        if (f) frameBuf = f;
        audioTrack = tr;
      }

      const [traceRes, yandexRes] = await Promise.allSettled([
        queryTraceMoe(frameBuf),
        (async () => {
          const url = await uploadImageBufferTemp(frameBuf, 'image/jpeg');
          return yandexReverseImageSearch(url);
        })()
      ]);

      const traceHit = traceRes.status === 'fulfilled' ? traceRes.value : null;
      const visual = yandexRes.status === 'fulfilled' ? yandexRes.value : null;

      // Guard against false-positive anime matches on music videos / real-life scenes
      const hasAnimeEvidenceInWeb = (visual?.sites || []).some((s) =>
        /anilist|myanimelist|crunchyroll|fancaps|anime|manga|funimation/i.test(`${s.url} ${s.title}`)
      );
      const isConfidentAnime =
        Boolean(traceHit) &&
        (traceHit.similarity >= 0.89 || (traceHit.similarity >= 0.84 && hasAnimeEvidenceInWeb)) &&
        !(audioTrack && !hasAnimeEvidenceInWeb && traceHit.similarity < 0.91);

      const confidentSites = visual?.confidentMatch ? visual.sites || [] : [];
      if (!isConfidentAnime && !audioTrack && !(confidentSites.length || visual?.entityTitle)) {
        return reply('❌ Could not identify this scene or video clip. Try a clearer frame or longer audio.');
      }

      const mentionJid = resolveMentionJid(from, sender, conn, isMe);
      const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber || '';
      const orderQuote = buildOrderQuote({
        botName,
        mentionTag,
        displayName: pushname || mek?.pushName || '',
        statusLabel: 'Video ID',
        messageId: mek?.key?.id || `QLM_VIDID_${Date.now()}`
      });

      const primarySearchSubject = isConfidentAnime
        ? traceHit.title
        : audioTrack
          ? `${audioTrack.title} ${audioTrack.primaryArtist || ''}`.trim()
          : visual?.entityTitle || confidentSites[0]?.title || '';

      const cleanWebQuery = String(primarySearchSubject || '')
        .replace(/[—–|•]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);

      const lines = [
        `╭─ 🎬 *VIDEO / SCENE IDENTIFIED*`,
        isConfidentAnime ? `│ 🍥 *Anime:* ${traceHit.title}` : '',
        isConfidentAnime && traceHit.romaji && traceHit.romaji !== traceHit.title ? `│ 🈶 *Romaji:* ${traceHit.romaji}` : '',
        isConfidentAnime && traceHit.episode ? `│ 📺 *Episode:* ${traceHit.episode}` : '',
        isConfidentAnime
          ? `│ ⏱️ *Scene:* ${traceHit.from} – ${traceHit.to} (${(traceHit.similarity * 100).toFixed(1)}% match)`
          : '',
        !isConfidentAnime && visual?.entityTitle ? `│ 🏷️ *Visual Match:* ${visual.entityTitle}` : '',
        audioTrack ? `│ 🎵 *Audio/OST:* ${audioTrack.title} — ${audioTrack.artist}` : '',
        `╰─────────────`
      ].filter(Boolean);

      if (isConfidentAnime && traceHit.anilistUrl) {
        lines.push('', `🔗 *AniList:* ${traceHit.anilistUrl}`);
      }

      if (confidentSites.length) {
        lines.push('', '🌐 *Top Matching Sources:*');
        for (const s of confidentSites.slice(0, 4)) {
          lines.push(`• *${(s.title || s.domain).slice(0, 75)}*\n  🔗 ${s.url}`);
        }
      }

      const rows = [];
      if (audioTrack) {
        const songQuery = `${audioTrack.title} ${audioTrack.primaryArtist || ''}`.trim();
        rows.push({
          header: 'AUDIO / OST',
          title: `🎵 Download Song: ${audioTrack.title.slice(0, 36)}`,
          description: `${audioTrack.artist} (MP3)`,
          id: `${prefix}song ${songQuery}`
        });
        rows.push({
          header: 'LYRICS',
          title: `📝 Get Lyrics: ${audioTrack.title.slice(0, 36)}`,
          description: 'Full track lyrics',
          id: `${prefix}lyrics ${songQuery}`
        });
      }
      if (cleanWebQuery) {
        rows.push({
          header: 'WEB SEARCH',
          title: '🌐 Search Full Details on Google',
          description: 'Cast, plot, reviews & links',
          id: `${prefix}google ${cleanWebQuery}`
        });
      }
      if (isConfidentAnime) {
        rows.push({
          header: 'ANILIST',
          title: `⛩️ Full Anime Info: ${traceHit.title.slice(0, 34)}`,
          description: 'Episodes, score, synopsis & cover',
          id: `${prefix}anime ${traceHit.title}`
        });
      }

      const safeFrameBuf = (await normalizeImageToJpegBuffer(frameBuf)) || getBannerBuffer();
      const caption = lines.join('\n').slice(0, 3500);
      if (rows.length > 0) {
        await conn.sendList(
          from,
          {
            title: `🎬 ${botName} · VIDEO ID`,
            text: caption,
            footer: 'Keyless Visual + Audio Scene Recognition',
            buttonText: '⚡ Watch, Audio & Info',
            image: safeFrameBuf,
            mentions: mentionJid ? [mentionJid] : [],
            sections: [{ title: '⚡ Quick Actions', rows: rows.slice(0, 6) }]
          },
          orderQuote
        );
      } else {
        await conn.sendMessage(
          from,
          { image: safeFrameBuf, caption },
          { quoted: orderQuote }
        );
      }
    } catch (err) {
      await reply(`⚠️ Video ID error: ${extractHttpError(err)}`);
    }
  }
);
