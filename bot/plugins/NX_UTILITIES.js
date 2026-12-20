'use strict';
require('../lib/licenseGuard').guardFile('bot/plugins/NX_UTILITIES.js');

const axios = require('axios');
const { downloadMediaMessage, getContentType } = require('@rexxhayanasi/elaina-baileys');
const { cmd } = require('../command');
const {
  DEFAULT_UA,
  httpAgent,
  httpsAgent,
  extractHttpError
} = require('../lib/mediaDelivery');
const { searchWebKeyless } = require('../lib/webSearch');

function weatherEmoji(code = 0) {
  if (code === 0) return '☀️ Clear';
  if (code <= 3) return '⛅ Partly Cloudy';
  if (code <= 48) return '🌫️ Foggy';
  if (code <= 67) return '🌧️ Rainy';
  if (code <= 77) return '❄️ Snowy';
  if (code <= 82) return '🌦️ Showers';
  return '⛈️ Thunderstorm';
}

// ==================== 1. STATUS / MEDIA SAVER (.save) ====================
cmd(
  {
    pattern: 'save',
    alias: ['getstatus', 'sv'],
    desc: '💾 Save any quoted WhatsApp Status photo/video into chat.',
    category: 'utilities',
    react: '💾',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, reply }) => {
    try {
      const qMsg = m.quoted?.fakeObj?.message || m.quoted?.message || mek.message?.extendedTextMessage?.contextInfo?.quotedMessage;
      if (!qMsg) {
        return reply(`💾 *Usage:* Reply to any status image or video with \`${prefix}save\``);
      }

      const mediaType = getContentType(qMsg);
      if (!['imageMessage', 'videoMessage'].includes(mediaType)) {
        return reply('❌ Reply to an image or video status.');
      }

      const buffer = await downloadMediaMessage(
        { key: m.quoted?.key || mek.key, message: qMsg },
        'buffer',
        {},
        { reuploadRequest: conn.updateMediaMessage }
      );
      const caption = qMsg[mediaType]?.caption || '💾 *Saved Media*';

      if (mediaType === 'imageMessage') {
        await conn.sendMessage(from, { image: buffer, caption }, { quoted: mek });
      } else {
        await conn.sendMessage(from, { video: buffer, caption, mimetype: 'video/mp4' }, { quoted: mek });
      }
    } catch (err) {
      await reply(`⚠️ Save failed: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 3. TRANSLATE (.trt) ====================
cmd(
  {
    pattern: 'trt',
    alias: ['translate', 'tr'],
    desc: '🌐 Translate text to any language (e.g. .trt si Hello world) — no API key.',
    category: 'utilities',
    react: '🌐',
    filename: __filename
  },
  async (conn, mek, m, { prefix, q, quoted, reply }) => {
    try {
      const parts = (q || '').trim().split(/\s+/);
      let targetLang = 'si';
      let text = '';

      if (parts[0] && /^[a-z]{2}(?:-[A-Z]{2})?$/i.test(parts[0]) && (parts.length > 1 || quoted)) {
        targetLang = parts[0].toLowerCase();
        text = parts.slice(1).join(' ');
      } else {
        text = (q || '').trim();
      }

      if (!text) text = (quoted?.body || quoted?.text || '').trim();
      if (!text) {
        return reply(
          `🌐 *Usage:* \`${prefix}trt <lang_code> <text>\`\n` +
          `Example: \`${prefix}trt si Good morning everyone\`\n` +
          `Codes: \`si\` (Sinhala), \`en\` (English), \`ta\` (Tamil), \`hi\`, \`ja\`, \`ko\``
        );
      }

      // Detect likely source if target is si/en
      const isNonAscii = /[^\x00-\x7F]/.test(text);
      const sourceLang = isNonAscii && targetLang === 'en' ? 'si' : targetLang === 'en' ? 'auto' : 'en';
      const langpair = `${sourceLang === 'auto' ? 'si' : sourceLang}|${targetLang}`;

      const res = await axios.get('https://api.mymemory.translated.net/get', {
        params: { q: text.slice(0, 500), langpair },
        httpAgent,
        httpsAgent,
        timeout: 10000
      });

      const translated = res.data?.responseData?.translatedText;
      if (!translated) return reply('❌ Translation unavailable right now.');

      await reply(
        `╭─ 🌐 *TRANSLATOR*\n` +
        `│ 🗣️ *Pair:* ${langpair.toUpperCase()}\n` +
        `╰─────────────\n\n` +
        `✨ *Result:*\n${translated}`
      );
    } catch (err) {
      await reply(`⚠️ Translate error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 4. WEATHER (.weather) ====================
cmd(
  {
    pattern: 'weather',
    alias: ['wtr', 'forecast'],
    desc: '🌤️ Live weather & 3-day forecast for any city (no API key).',
    category: 'utilities',
    react: '🌤️',
    filename: __filename
  },
  async (conn, mek, m, { prefix, q, reply }) => {
    try {
      const city = (q || '').trim();
      if (!city) return reply(`🌤️ *Usage:* \`${prefix}weather <city>\`\nExample: \`${prefix}weather Colombo\``);

      const geo = await axios.get('https://geocoding-api.open-meteo.com/v1/search', {
        params: { name: city, count: 1, language: 'en', format: 'json' },
        httpAgent,
        httpsAgent,
        timeout: 9000
      });

      const loc = geo.data?.results?.[0];
      if (!loc) return reply(`❌ City not found: *${city}*`);

      const wx = await axios.get('https://api.open-meteo.com/v1/forecast', {
        params: {
          latitude: loc.latitude,
          longitude: loc.longitude,
          current: 'temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m',
          daily: 'weather_code,temperature_2m_max,temperature_2m_min',
          timezone: 'auto',
          forecast_days: 3
        },
        httpAgent,
        httpsAgent,
        timeout: 9000
      });

      const cur = wx.data?.current || {};
      const daily = wx.data?.daily || {};
      const forecastLines = (daily.time || [])
        .map(
          (d, i) =>
            `▪ *${d}:* ${weatherEmoji(daily.weather_code?.[i])} (${daily.temperature_2m_min?.[i]}°–${daily.temperature_2m_max?.[i]}°C)`
        )
        .join('\n');

      await reply(
        `╭─ 🌤️ *WEATHER LIVE*\n` +
        `│ 📍 *Place:* ${loc.name}, ${loc.country || ''}\n` +
        `│ 🌡️ *Temp:* ${cur.temperature_2m}°C (Feels ${cur.apparent_temperature}°C)\n` +
        `│ ☁️ *Sky:* ${weatherEmoji(cur.weather_code)}\n` +
        `│ 💧 *Humidity:* ${cur.relative_humidity_2m}%\n` +
        `│ 💨 *Wind:* ${cur.wind_speed_10m} km/h\n` +
        `╰─────────────\n\n` +
        `📅 *3-Day Forecast:*\n${forecastLines}`
      );
    } catch (err) {
      await reply(`⚠️ Weather error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 5. WIKIPEDIA (.wiki) ====================
cmd(
  {
    pattern: 'wiki',
    alias: ['wikipedia'],
    desc: '📚 Get instant Wikipedia summary with image (no API key).',
    category: 'search',
    react: '📚',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, q, reply }) => {
    try {
      const topic = (q || '').trim();
      if (!topic) return reply(`📚 *Usage:* \`${prefix}wiki <topic>\``);

      const search = await axios.get('https://en.wikipedia.org/w/api.php', {
        params: { action: 'opensearch', search: topic, limit: 1, format: 'json' },
        headers: { 'User-Agent': 'QueenLasiiMini/2.0' },
        httpAgent,
        httpsAgent,
        timeout: 8000
      });

      const bestTitle = search.data?.[1]?.[0] || topic;
      const sum = await axios.get(
        `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(bestTitle)}`,
        {
          headers: { 'User-Agent': 'QueenLasiiMini/2.0' },
          httpAgent,
          httpsAgent,
          timeout: 8000
        }
      );

      const d = sum.data;
      const caption =
        `╭─ 📚 *WIKIPEDIA*\n` +
        `│ 📌 *Title:* ${d.title}\n` +
        (d.description ? `│ 🏷️ *Topic:* ${d.description}\n` : '') +
        `╰─────────────\n\n` +
        `${d.extract || 'No summary available.'}\n\n` +
        `🔗 ${d.content_urls?.desktop?.page || ''}`;

      if (d.thumbnail?.source) {
        await conn.sendMessage(from, { image: { url: d.thumbnail.source }, caption }, { quoted: mek });
      } else {
        await reply(caption);
      }
    } catch (err) {
      await reply(`⚠️ Wikipedia error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 6. SONG LYRICS (.lyrics) ====================
function buildLyricsQueries(rawSong = '') {
  const clean = String(rawSong || '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\b(?:official|music\s*video|lyric\s*video|audio|hd|4k|remix|tv\s*size)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const candidates = [];
  const pushQ = (s) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    if (t && t.length >= 2 && !candidates.includes(t)) candidates.push(t);
  };

  pushQ(rawSong);
  pushQ(clean);

  // Strip secondary featured artists after comma, &, feat., ft., with
  const primaryOnly = clean.split(/[,&;]|\b(?:feat\.?|ft\.?|with|vs\.?)\b/i)[0].trim();
  pushQ(primaryOnly);

  if (primaryOnly.includes(' - ')) {
    const [left, right] = primaryOnly.split(/\s+-\s+/, 2);
    pushQ(`${left} ${right}`);
    pushQ(right);
    pushQ(left);
  }

  const words = primaryOnly.split(/\s+/).filter(Boolean);
  if (words.length >= 3) pushQ(words.slice(0, 3).join(' '));
  if (words.length >= 2) pushQ(words.slice(0, 2).join(' '));
  if (words.length >= 1 && words[0].length >= 3) pushQ(words[0]);

  return candidates.slice(0, 6);
}

function pickBestLrcHit(list = [], rawHint = '') {
  if (!Array.isArray(list) || !list.length) return null;
  const withLyrics = list.filter((x) => x?.plainLyrics && String(x.plainLyrics).trim().length > 20);
  if (!withLyrics.length) return null;

  const tokens = String(rawHint || '')
    .toLowerCase()
    .split(/[^a-z0-9\u0D80-\u0DFF]+/)
    .filter((w) => w.length >= 3);

  let best = withLyrics[0];
  let bestScore = -1;
  for (const item of withLyrics) {
    const hay = `${item.trackName || ''} ${item.artistName || ''} ${item.albumName || ''}`.toLowerCase();
    let score = 0;
    for (const t of tokens) {
      if (hay.includes(t)) score += 2;
    }
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

async function fetchLyricsProgressive(rawSong = '') {
  const queries = buildLyricsQueries(rawSong);

  // 1. Progressive LrcLib queries (handles comma/& multi-artist strings cleanly)
  for (const q of queries) {
    try {
      const res = await axios.get('https://lrclib.net/api/search', {
        params: { q },
        httpAgent,
        httpsAgent,
        timeout: 8000
      });
      const hit = pickBestLrcHit(res.data, rawSong);
      if (hit) {
        return {
          trackName: hit.trackName || hit.name || q,
          artistName: hit.artistName || 'Unknown',
          plainLyrics: String(hit.plainLyrics).trim()
        };
      }
    } catch {
      // Try next candidate
    }
  }

  // 2. iTunes lookup -> split canonical trackName + primary artist -> retry LrcLib & Lyrics.ovh
  try {
    const itRes = await axios.get('https://itunes.apple.com/search', {
      params: { term: queries[1] || queries[0], entity: 'song', limit: 1 },
      httpAgent,
      httpsAgent,
      timeout: 7000
    });
    const it = itRes.data?.results?.[0];
    if (it?.trackName && it?.artistName) {
      const primaryArtist = String(it.artistName).split(/[,&;]|\bfeat\.?\b/i)[0].trim();
      const cleanTrack = String(it.trackName).replace(/\([^)]*\)/g, '').trim();

      for (const lrcQ of [`${cleanTrack} ${primaryArtist}`, cleanTrack]) {
        const res = await axios
          .get('https://lrclib.net/api/search', {
            params: { q: lrcQ },
            httpAgent,
            httpsAgent,
            timeout: 7000
          })
          .catch(() => null);
        const hit = pickBestLrcHit(res?.data, `${it.trackName} ${it.artistName}`);
        if (hit) {
          return {
            trackName: hit.trackName || it.trackName,
            artistName: hit.artistName || it.artistName,
            plainLyrics: String(hit.plainLyrics).trim()
          };
        }
      }

      const ovh = await axios
        .get(
          `https://api.lyrics.ovh/v1/${encodeURIComponent(primaryArtist)}/${encodeURIComponent(cleanTrack)}`,
          { httpAgent, httpsAgent, timeout: 7000 }
        )
        .catch(() => null);
      if (ovh?.data?.lyrics && String(ovh.data.lyrics).trim().length > 25) {
        return {
          trackName: it.trackName,
          artistName: it.artistName,
          plainLyrics: String(ovh.data.lyrics).trim()
        };
      }
    }
  } catch {
    // Fall through
  }

  // 3. Direct Lyrics.ovh if formatted as "Artist - Title"
  if (rawSong.includes(' - ')) {
    const [aPart, tPart] = rawSong.split(/\s+-\s+/, 2);
    const primaryA = aPart.split(/[,&]/)[0].trim();
    const ovhDirect = await axios
      .get(`https://api.lyrics.ovh/v1/${encodeURIComponent(primaryA)}/${encodeURIComponent(tPart.trim())}`, {
        httpAgent,
        httpsAgent,
        timeout: 7000
      })
      .catch(() => null);
    if (ovhDirect?.data?.lyrics) {
      return {
        trackName: tPart.trim(),
        artistName: primaryA,
        plainLyrics: String(ovhDirect.data.lyrics).trim()
      };
    }
  }

  return null;
}

cmd(
  {
    pattern: 'lyrics',
    alias: ['lyric', 'lrc'],
    desc: '🎶 Fetch full song lyrics instantly (no API key).',
    category: 'search',
    react: '🎶',
    filename: __filename
  },
  async (conn, mek, m, { prefix, q, reply }) => {
    try {
      const song = (q || '').trim();
      if (!song) return reply(`🎶 *Usage:* \`${prefix}lyrics <song name>\``);

      const hit = await fetchLyricsProgressive(song);
      if (hit?.plainLyrics) {
        return await reply(
          `╭─ 🎶 *SONG LYRICS*\n` +
            `│ 🎵 *Track:* ${hit.trackName}\n` +
            `│ 👤 *Artist:* ${hit.artistName}\n` +
            `╰─────────────\n\n` +
            `${hit.plainLyrics.slice(0, 3200)}`
        );
      }

      // Final web lyrics search fallback
      const web = await searchWebKeyless(`${buildLyricsQueries(song)[1] || song} lyrics`, {
        maxResults: 4,
        includeYouTubeIfFew: false
      }).catch(() => ({ instant: '', results: [] }));

      if (web.instant || web.results.length) {
        const links = web.results.map((r, i) => `*${i + 1}.* ${r.title}\n   🔗 ${r.url}`).join('\n');
        return await reply(
          `╭─ 🎶 *LYRICS WEB MATCHES*\n` +
            `│ 🏷️ *Query:* ${song}\n` +
            `╰─────────────\n\n` +
            (web.instant ? `${web.instant}\n\n` : '') +
            `${links}`
        );
      }

      return reply(`❌ Lyrics not found for *${song}*.`);
    } catch (err) {
      await reply(`⚠️ Lyrics error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 7. QR GENERATOR & URL SHORTENER ====================
cmd(
  {
    pattern: 'qr',
    alias: ['qrcode'],
    desc: '🔲 Generate a high-res QR code image for any text or link.',
    category: 'utilities',
    react: '🔲',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, q, quoted, reply }) => {
    try {
      const data = (q || '').trim() || (quoted?.body || quoted?.text || '').trim();
      if (!data) return reply(`🔲 *Usage:* \`${prefix}qr <text or link>\``);

      const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=600x600&margin=16&data=${encodeURIComponent(data)}`;
      await conn.sendMessage(
        from,
        {
          image: { url: qrUrl },
          caption: `🔲 *QR Code Ready*\n📝 ${data.slice(0, 180)}`
        },
        { quoted: mek }
      );
    } catch (err) {
      await reply(`⚠️ QR error: ${extractHttpError(err)}`);
    }
  }
);

cmd(
  {
    pattern: 'short',
    alias: ['tinyurl', 'shorten'],
    desc: '🔗 Shorten any long URL using is.gd / TinyURL (no API key).',
    category: 'utilities',
    react: '🔗',
    filename: __filename
  },
  async (conn, mek, m, { prefix, q, quoted, reply }) => {
    try {
      const url = (q || '').trim() || (quoted?.body || quoted?.text || '').trim();
      if (!/^https?:\/\//i.test(url)) {
        return reply(`🔗 *Usage:* \`${prefix}short <https://...>\``);
      }

      let shortUrl = '';
      try {
        const r1 = await axios.get(
          `https://is.gd/create.php?format=simple&url=${encodeURIComponent(url)}`,
          { httpAgent, httpsAgent, timeout: 8000 }
        );
        if (String(r1.data).startsWith('https://')) shortUrl = String(r1.data).trim();
      } catch {
        // Fallback TinyURL
      }

      if (!shortUrl) {
        const r2 = await axios.get(
          `https://tinyurl.com/api-create.php?url=${encodeURIComponent(url)}`,
          { httpAgent, httpsAgent, timeout: 8000 }
        );
        shortUrl = String(r2.data).trim();
      }

      await reply(`🔗 *Shortened Link:*\n${shortUrl}`);
    } catch (err) {
      await reply(`⚠️ Shorten error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 8. DEVELOPER TOOLS (.npm / .github) ====================
cmd(
  {
    pattern: 'npm',
    desc: '📦 Look up any NPM package details (no API key).',
    category: 'search',
    react: '📦',
    filename: __filename
  },
  async (conn, mek, m, { prefix, q, reply }) => {
    try {
      const pkg = (q || '').trim();
      if (!pkg) return reply(`📦 *Usage:* \`${prefix}npm <package_name>\``);

      const res = await axios.get(`https://registry.npmjs.org/${encodeURIComponent(pkg)}`, {
        httpAgent,
        httpsAgent,
        timeout: 9000
      });
      const d = res.data;
      const latest = d['dist-tags']?.latest || 'N/A';

      await reply(
        `╭─ 📦 *NPM PACKAGE*\n` +
        `│ 🏷️ *Name:* ${d.name}\n` +
        `│ 🔖 *Latest:* v${latest}\n` +
        `│ 📜 *License:* ${d.license || 'N/A'}\n` +
        `╰─────────────\n\n` +
        `📝 ${d.description || 'No description'}\n` +
        `🔗 https://www.npmjs.com/package/${d.name}`
      );
    } catch (err) {
      await reply(`⚠️ NPM error: ${extractHttpError(err)}`);
    }
  }
);

cmd(
  {
    pattern: 'github',
    alias: ['gh', 'git'],
    desc: '🐙 Look up any GitHub user or repository (no API key).',
    category: 'search',
    react: '🐙',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, q, reply }) => {
    try {
      const target = (q || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '');
      if (!target) return reply(`🐙 *Usage:* \`${prefix}github <username>\` or \`${prefix}github <user/repo>\``);

      const isRepo = target.includes('/');
      const endpoint = isRepo
        ? `https://api.github.com/repos/${target}`
        : `https://api.github.com/users/${target}`;

      const res = await axios.get(endpoint, {
        headers: { 'User-Agent': DEFAULT_UA },
        httpAgent,
        httpsAgent,
        timeout: 9000
      });
      const d = res.data;

      if (isRepo) {
        return reply(
          `╭─ 🐙 *GITHUB REPO*\n` +
          `│ 📦 *Repo:* ${d.full_name}\n` +
          `│ ⭐ *Stars:* ${d.stargazers_count} · 🍴 *Forks:* ${d.forks_count}\n` +
          `│ 💻 *Lang:* ${d.language || 'N/A'}\n` +
          `╰─────────────\n\n` +
          `📝 ${d.description || 'No description'}\n` +
          `🔗 ${d.html_url}`
        );
      }

      const caption =
        `╭─ 🐙 *GITHUB USER*\n` +
        `│ 👤 *User:* ${d.name || d.login} (@${d.login})\n` +
        `│ 📦 *Repos:* ${d.public_repos} · 👥 *Followers:* ${d.followers}\n` +
        `╰─────────────\n\n` +
        (d.bio ? `📝 ${d.bio}\n` : '') +
        `🔗 ${d.html_url}`;

      if (d.avatar_url) {
        await conn.sendMessage(from, { image: { url: d.avatar_url }, caption }, { quoted: mek });
      } else {
        await reply(caption);
      }
    } catch (err) {
      await reply(`⚠️ GitHub error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 9. ANIME SEARCH (.anime) & ART (.waifu / .neko) ====================
cmd(
  {
    pattern: 'anime',
    alias: ['anilist'],
    desc: 'Search any anime via AniList with cover art & score (no API key).',
    category: 'search',
    react: '⛩️',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, q, reply }) => {
    try {
      const search = (q || '').trim();
      if (!search) return reply(`⛩️ *Usage:* \`${prefix}anime <title>\`\nExample: \`${prefix}anime Solo Leveling\``);

      const query = `
        query ($search: String) {
          Media(search: $search, type: ANIME) {
            title { romaji english native }
            episodes
            status
            averageScore
            seasonYear
            genres
            description(asHtml: false)
            coverImage { extraLarge large }
            siteUrl
          }
        }
      `;
      const res = await axios.post(
        'https://graphql.anilist.co',
        { query, variables: { search } },
        { httpAgent, httpsAgent, timeout: 10000 }
      );
      const a = res.data?.data?.Media;
      if (!a) return reply(`❌ Anime not found: *${search}*`);

      const cleanDesc = String(a.description || '')
        .replace(/<[^>]+>/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 420);
      const title = a.title?.english || a.title?.romaji || search;
      const caption =
        `╭─ ⛩️ *ANIME INFO*\n` +
        `│ 🎬 *Title:* ${title}\n` +
        `│ 🇯🇵 *Romaji:* ${a.title?.romaji || '-'}\n` +
        `│ ⭐ *Score:* ${a.averageScore ? `${a.averageScore}%` : 'N/A'} · *Ep:* ${a.episodes || '?'}\n` +
        `│ 📅 *Year:* ${a.seasonYear || '?'} · *Status:* ${a.status || '-'}\n` +
        `│ 🏷️ *Genres:* ${(a.genres || []).slice(0, 4).join(', ')}\n` +
        `╰─────────────\n\n` +
        `${cleanDesc}...\n\n` +
        `🔗 ${a.siteUrl}`;

      const img = a.coverImage?.extraLarge || a.coverImage?.large;
      if (img) {
        await conn.sendMessage(from, { image: { url: img }, caption }, { quoted: mek });
      } else {
        await reply(caption);
      }
    } catch (err) {
      await reply(`⚠️ Anime search error: ${extractHttpError(err)}`);
    }
  }
);

cmd(
  {
    pattern: 'waifu',
    alias: ['neko', 'animepic'],
    desc: 'Get a crisp anime character artwork (no API key).',
    category: 'utilities',
    react: '🌸',
    filename: __filename
  },
  async (conn, mek, m, { from, command, reply }) => {
    try {
      const cat = command === 'neko' ? 'neko' : 'waifu';
      const res = await axios.get(`https://nekos.best/api/v2/${cat}`, {
        httpAgent,
        httpsAgent,
        timeout: 9000
      });
      const hit = res.data?.results?.[0];
      if (!hit?.url) return reply('❌ Could not fetch anime artwork right now.');
      await conn.sendMessage(
        from,
        {
          image: { url: hit.url },
          caption: `🌸 *${cat.toUpperCase()} ARTWORK*\n🎨 *Artist:* ${hit.artist_name || 'Unknown'}`
        },
        { quoted: mek }
      );
    } catch (err) {
      await reply(`⚠️ Artwork error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 10. DICTIONARY (.dict), CURRENCY (.fx), CALC (.calc) ====================
cmd(
  {
    pattern: 'dict',
    alias: ['define', 'meaning'],
    desc: 'English dictionary word meaning & examples (no API key).',
    category: 'utilities',
    react: '📖',
    filename: __filename
  },
  async (conn, mek, m, { prefix, q, reply }) => {
    try {
      const word = (q || '').trim().split(/\s+/)[0];
      if (!word) return reply(`📖 *Usage:* \`${prefix}dict <word>\``);

      const res = await axios.get(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`, {
        httpAgent,
        httpsAgent,
        timeout: 9000
      });
      const entry = res.data?.[0];
      const meaning = entry?.meanings?.[0];
      const def = meaning?.definitions?.[0];
      if (!def) return reply(`❌ No definition found for *${word}*.`);

      await reply(
        `╭─ 📖 *DICTIONARY*\n` +
        `│ 🔤 *Word:* ${entry.word} ${entry.phonetic || ''}\n` +
        `│ 🏷️ *Part:* ${meaning.partOfSpeech}\n` +
        `╰─────────────\n\n` +
        `💡 *Meaning:* ${def.definition}` +
        (def.example ? `\n\n📝 *Example:* _"${def.example}"_` : '')
      );
    } catch (err) {
      await reply(`⚠️ Dictionary error: ${extractHttpError(err)}`);
    }
  }
);

cmd(
  {
    pattern: 'fx',
    alias: ['currency', 'rate'],
    desc: 'Live currency converter (e.g. .fx 100 USD LKR) — no API key.',
    category: 'utilities',
    react: '💱',
    filename: __filename
  },
  async (conn, mek, m, { prefix, q, reply }) => {
    try {
      const parts = String(q || '').trim().toUpperCase().split(/\s+/);
      let amount = 1;
      let fromCur = 'USD';
      let toCur = 'LKR';

      if (parts.length === 3 && !Number.isNaN(Number(parts[0]))) {
        amount = Number(parts[0]);
        fromCur = parts[1];
        toCur = parts[2];
      } else if (parts.length === 2 && parts[0]) {
        fromCur = parts[0];
        toCur = parts[1];
      } else if (parts[0] && parts[0].length === 3) {
        fromCur = parts[0];
      } else if (q && q.trim()) {
        return reply(`💱 *Usage:* \`${prefix}fx 100 USD LKR\``);
      }

      const res = await axios.get(`https://open.er-api.com/v6/latest/${encodeURIComponent(fromCur)}`, {
        httpAgent,
        httpsAgent,
        timeout: 9000
      });
      const rate = res.data?.rates?.[toCur];
      if (!rate) return reply(`❌ Unknown currency pair: *${fromCur} -> ${toCur}*`);

      const converted = (amount * rate).toLocaleString('en-US', { maximumFractionDigits: 2 });
      await reply(
        `╭─ 💱 *CURRENCY EXCHANGE*\n` +
        `│ 💵 *From:* ${amount} ${fromCur}\n` +
        `│ 💰 *To:* ${converted} ${toCur}\n` +
        `│ 📈 *Rate:* 1 ${fromCur} = ${rate.toFixed(4)} ${toCur}\n` +
        `╰─────────────`
      );
    } catch (err) {
      await reply(`⚠️ Currency error: ${extractHttpError(err)}`);
    }
  }
);

function safeEvaluateMath(expr) {
  const cleaned = String(expr || '')
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
    .replace(/\^/g, '**')
    .replace(/\s+/g, '');
  if (!cleaned || !/^[0-9+\-*/().%]+$/.test(cleaned)) {
    throw new Error('Only numbers and +, -, *, /, %, ^, () are allowed.');
  }
  const fn = new Function(`"use strict"; return (${cleaned});`);
  const out = fn();
  if (typeof out !== 'number' || !Number.isFinite(out)) {
    throw new Error('Invalid mathematical expression.');
  }
  return out;
}

cmd(
  {
    pattern: 'calc',
    alias: ['math', 'cal'],
    desc: 'Calculate math expressions instantly.',
    category: 'utilities',
    react: '🧮',
    filename: __filename
  },
  async (conn, mek, m, { prefix, q, reply }) => {
    try {
      if (!q || !q.trim()) return reply(`🧮 *Usage:* \`${prefix}calc (25 * 4) + 12.5\``);
      const result = safeEvaluateMath(q);
      await reply(`🧮 *Result:*\n\`${q.trim()}\` = *${result}*`);
    } catch (e) {
      await reply(`⚠️ Calc error: ${e.message}`);
    }
  }
);

// ==================== 11. QUOTES, FACTS, IP, FANCY TEXT & READMORE ====================
cmd(
  {
    pattern: 'quote',
    alias: ['quotes'],
    desc: 'Get an inspiring quote (no API key).',
    category: 'utilities',
    react: '💬',
    filename: __filename
  },
  async (conn, mek, m, { reply }) => {
    try {
      const res = await axios.get('https://zenquotes.io/api/random', {
        httpAgent,
        httpsAgent,
        timeout: 8000
      });
      const item = res.data?.[0];
      if (!item?.q) return reply('❌ No quote returned.');
      await reply(`💬 _"${item.q}"_\n\n— *${item.a || 'Unknown'}*`);
    } catch (err) {
      await reply(`⚠️ Quote error: ${extractHttpError(err)}`);
    }
  }
);

cmd(
  {
    pattern: 'fact',
    alias: ['facts'],
    desc: 'Get an interesting random fact (no API key).',
    category: 'utilities',
    react: '🧠',
    filename: __filename
  },
  async (conn, mek, m, { reply }) => {
    try {
      const res = await axios.get('https://uselessfacts.jsph.pl/api/v2/facts/random?language=en', {
        httpAgent,
        httpsAgent,
        timeout: 8000
      });
      const text = res.data?.text;
      if (!text) return reply('❌ No fact returned.');
      await reply(`🧠 *Did you know?*\n\n${text}`);
    } catch (err) {
      await reply(`⚠️ Fact error: ${extractHttpError(err)}`);
    }
  }
);

cmd(
  {
    pattern: 'ip',
    alias: ['iplookup', 'whois'],
    desc: 'Look up IP address or domain geolocation (no API key).',
    category: 'utilities',
    react: '📡',
    filename: __filename
  },
  async (conn, mek, m, { prefix, q, reply }) => {
    try {
      const target = (q || '').trim().replace(/^https?:\/\//i, '').split('/')[0];
      if (!target) return reply(`📡 *Usage:* \`${prefix}ip 1.1.1.1\` or \`${prefix}ip google.com\``);

      const res = await axios.get(`http://ip-api.com/json/${encodeURIComponent(target)}`, {
        httpAgent,
        timeout: 8000
      });
      const d = res.data;
      if (d?.status !== 'success') return reply(`❌ Lookup failed: ${d?.message || 'Invalid target'}`);

      await reply(
        `╭─ 📡 *IP / DOMAIN INFO*\n` +
        `│ 🌐 *Query:* ${d.query}\n` +
        `│ 🏳️ *Country:* ${d.country} (${d.countryCode})\n` +
        `│ 🏙️ *City:* ${d.city}, ${d.regionName}\n` +
        `│ 🏢 *ISP:* ${d.isp}\n` +
        `│ 🕒 *Timezone:* ${d.timezone}\n` +
        `╰─────────────`
      );
    } catch (err) {
      await reply(`⚠️ IP lookup error: ${extractHttpError(err)}`);
    }
  }
);

const FANCY_STYLES = [
  {
    name: 'Bold Serif',
    map: (ch) => {
      const code = ch.charCodeAt(0);
      if (code >= 65 && code <= 90) return String.fromCodePoint(0x1d400 + (code - 65));
      if (code >= 97 && code <= 122) return String.fromCodePoint(0x1d41a + (code - 97));
      if (code >= 48 && code <= 57) return String.fromCodePoint(0x1d7ce + (code - 48));
      return ch;
    }
  },
  {
    name: 'Bold Sans',
    map: (ch) => {
      const code = ch.charCodeAt(0);
      if (code >= 65 && code <= 90) return String.fromCodePoint(0x1d5d4 + (code - 65));
      if (code >= 97 && code <= 122) return String.fromCodePoint(0x1d5ee + (code - 97));
      if (code >= 48 && code <= 57) return String.fromCodePoint(0x1d7ec + (code - 48));
      return ch;
    }
  },
  {
    name: 'Monospace',
    map: (ch) => {
      const code = ch.charCodeAt(0);
      if (code >= 65 && code <= 90) return String.fromCodePoint(0x1d670 + (code - 65));
      if (code >= 97 && code <= 122) return String.fromCodePoint(0x1d68a + (code - 97));
      if (code >= 48 && code <= 57) return String.fromCodePoint(0x1d7f6 + (code - 48));
      return ch;
    }
  },
  {
    name: 'Italic Script',
    map: (ch) => {
      const code = ch.charCodeAt(0);
      if (code >= 65 && code <= 90) return String.fromCodePoint(0x1d4d0 + (code - 65));
      if (code >= 97 && code <= 122) return String.fromCodePoint(0x1d4ea + (code - 97));
      return ch;
    }
  }
];

cmd(
  {
    pattern: 'fancy',
    alias: ['font', 'styletext'],
    desc: 'Convert text into stylish Unicode fonts for WhatsApp bios & names.',
    category: 'utilities',
    react: '✨',
    filename: __filename
  },
  async (conn, mek, m, { prefix, q, quoted, reply }) => {
    const input = (q || '').trim() || (quoted?.body || quoted?.text || '').trim();
    if (!input) return reply(`✨ *Usage:* \`${prefix}fancy Queen Lasii Mini\``);

    const out = FANCY_STYLES.map((st) => {
      const converted = Array.from(input.slice(0, 120)).map(st.map).join('');
      return `▪ *${st.name}:*\n${converted}`;
    }).join('\n\n');
    await reply(`✨ *FANCY TEXT STYLES*\n\n${out}`);
  }
);

cmd(
  {
    pattern: 'readmore',
    alias: ['rm', 'spoiler'],
    desc: 'Create a WhatsApp Read-More message (e.g. .readmore Top Text | Hidden Text).',
    category: 'utilities',
    react: '📜',
    filename: __filename
  },
  async (conn, mek, m, { prefix, q, reply }) => {
    const raw = (q || '').trim();
    if (!raw) return reply(`📜 *Usage:* \`${prefix}readmore Tap to reveal | Secret message!\``);
    const [top, bottom] = raw.includes('|') ? raw.split('|').map((s) => s.trim()) : [raw, ''];
    const more = '\u200B'.repeat(4001);
    await reply(`${top}${more}${bottom ? `\n${bottom}` : ''}`);
  }
);
