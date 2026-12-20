'use strict';
require('./licenseGuard').guardFile('bot/lib/socialScrapers.js');

const crypto = require('crypto');
const axios = require('axios');
const { DEFAULT_UA, httpAgent, httpsAgent } = require('./mediaDelivery');
const { detectCloudProvider, resolveCloudDownload } = require('./cloudStorage');

function isHttpUrl(str = '') {
  return /^https?:\/\/\S+/i.test(String(str || '').trim());
}

function extractYouTubeId(url = '') {
  const m = String(url).match(
    /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/
  );
  return m ? m[1] : null;
}

function canonicalYouTubeUrl(url = '') {
  const id = extractYouTubeId(url);
  return id ? `https://www.youtube.com/watch?v=${id}` : String(url || '').trim();
}

function solveAltchaChallenge(ch) {
  const start = Date.now();
  const max = Number(ch?.maxNumber || ch?.maxnumber || 1000000);
  const salt = String(ch?.salt || '');
  const target = String(ch?.challenge || '');
  if (!salt || !target) throw new Error('Invalid ALTCHA challenge');

  for (let n = 0; n <= max; n++) {
    const hash = crypto.createHash('sha256').update(salt + n).digest('hex');
    if (hash === target) {
      return Buffer.from(
        JSON.stringify({
          algorithm: ch.algorithm || 'SHA-256',
          challenge: target,
          number: n,
          salt,
          signature: ch.signature || '',
          took: Date.now() - start
        })
      ).toString('base64');
    }
  }
  throw new Error('Failed to solve verification challenge');
}

async function resolveAmpMedia(youtubeUrl, kind = 'mp4', quality = '480p') {
  const cleanUrl = canonicalYouTubeUrl(youtubeUrl);
  const isAudio = kind === 'mp3';
  const host = isAudio ? 'amp3.cc' : 'amp4.cc';
  const chosenQuality = isAudio ? (quality || '128k') : (quality || '480p');

  const home = await axios.get(`https://${host}/`, {
    headers: { 'User-Agent': DEFAULT_UA, Accept: 'text/html' },
    httpAgent,
    httpsAgent,
    timeout: 10000
  });

  const cookies = (home.headers['set-cookie'] || [])
    .map((c) => c.split(';')[0])
    .filter(Boolean)
    .join('; ');
  const csrf = String(home.data).match(/name="csrf-token"\s+content="([^"]+)"/i)?.[1];
  if (!csrf) throw new Error(`${host} CSRF token missing`);

  const cap = await axios.get(`https://${host}/captcha?context=POST%3A%2Fconvert`, {
    headers: {
      'User-Agent': DEFAULT_UA,
      Cookie: cookies,
      Referer: `https://${host}/`
    },
    httpAgent,
    httpsAgent,
    timeout: 10000
  });

  const altchaToken = solveAltchaChallenge(cap.data);
  const payload = new URLSearchParams({
    url: cleanUrl,
    type: isAudio ? 'audio' : 'video',
    format: isAudio ? 'mp3' : 'mp4',
    quality: chosenQuality,
    ...(isAudio ? { playlist: 'false', playlist_start: '1' } : {}),
    altcha: altchaToken,
    altcha_context: 'POST:/convert',
    company_website: '',
    _token: csrf
  });

  const conv = await axios.post(`https://${host}/convert`, payload, {
    headers: {
      'User-Agent': DEFAULT_UA,
      Cookie: cookies,
      'X-CSRF-TOKEN': csrf,
      Origin: `https://${host}`,
      Referer: `https://${host}/`,
      Accept: 'application/json'
    },
    httpAgent,
    httpsAgent,
    timeout: 15000
  });

  const jobToken = conv.data?.data?.token;
  if (!conv.data?.ok || !jobToken) {
    throw new Error(conv.data?.error?.message || `${host} rejected conversion`);
  }

  const maxPolls = isAudio ? 28 : 35;
  for (let i = 0; i < maxPolls; i++) {
    await new Promise((ok) => setTimeout(ok, 1200));
    const st = await axios.get(`https://${host}/status?token=${encodeURIComponent(jobToken)}`, {
      headers: {
        'User-Agent': DEFAULT_UA,
        Cookie: cookies,
        Referer: `https://${host}/`,
        Accept: 'application/json'
      },
      httpAgent,
      httpsAgent,
      timeout: 9000
    });
    const sd = st.data?.data || st.data || {};
    if ((sd.done || sd.state === 'completed') && sd.download_url) {
      return {
        downloadUrl: sd.download_url,
        title: sd.title || 'YouTube Video',
        thumbnail: sd.thumbnail || '',
        uploader: sd.uploader || '',
        duration: sd.duration || '',
        headers: {
          Cookie: cookies,
          Referer: `https://${host}/`
        }
      };
    }
    if (sd.state === 'failed' || sd.error) {
      throw new Error(sd.error?.message || sd.message || `${host} conversion failed`);
    }
  }

  throw new Error(`${host} conversion timed out`);
}

function pickNoTubeHosts() {
  const pool = [];
  for (let n = 40; n <= 76; n++) pool.push(`s${n}.notube.net`);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return ['s80.notube.net', ...pool.slice(0, 3)];
}

async function resolveNoTubeSingleHost(host, youtubeUrl, format = 'mp4') {
  const cleanUrl = canonicalYouTubeUrl(youtubeUrl);
  const s1 = await axios.post(
    `https://${host}/recover_weight.php`,
    new URLSearchParams({ url: cleanUrl, format, lang: 'en', subscribed: 'false' }),
    {
      headers: { 'User-Agent': DEFAULT_UA, Origin: 'https://notube.net', Referer: 'https://notube.net/' },
      httpAgent,
      httpsAgent,
      timeout: 10000
    }
  );
  if (!s1.data?.token) throw new Error(`${host} token missing`);
  if (s1.data?.VideoDuration === '1' || s1.data?.VevoUSA === '1') {
    throw new Error(`${host} video restricted or over duration limit`);
  }

  const s2 = await axios.post(
    `https://${host}/recover_file.php`,
    new URLSearchParams({
      url: cleanUrl,
      format,
      name_mp4: s1.data.name_mp4 || '',
      token: s1.data.token,
      lang: 'en',
      subscribed: 'false',
      playlist: 'false',
      adblock: 'false'
    }),
    {
      headers: { 'User-Agent': DEFAULT_UA, Origin: 'https://notube.net', Referer: 'https://notube.net/' },
      httpAgent,
      httpsAgent,
      timeout: 18000
    }
  );

  if (typeof s2.data === 'string' && (s2.data.includes('turnstile') || s2.data.includes('<html'))) {
    throw new Error(`${host} challenge blocked`);
  }
  if (s2.data && typeof s2.data === 'object' && s2.data.retour && s2.data.retour !== 'OK') {
    throw new Error(`${host} conversion rejected`);
  }

  const dlToken = (typeof s2.data === 'object' && s2.data?.token) || s1.data.token;
  const page = await axios.get(`https://notube.net/en/download?token=${encodeURIComponent(dlToken)}`, {
    headers: { 'User-Agent': DEFAULT_UA },
    httpAgent,
    httpsAgent,
    timeout: 9000
  });

  const dlMatch = String(page.data).match(
    /https:\/\/s\d+\.notube\.net\/download\.php\?token=[^"'\s<>]+/
  );
  if (dlMatch?.[0] && !dlMatch[0].endsWith('key=')) {
    const title = decodeURIComponent(String(s1.data.titre_mp4 || 'YouTube Video').replace(/\+/g, ' '));
    return {
      downloadUrl: dlMatch[0],
      title,
      thumbnail: '',
      headers: { Referer: 'https://notube.net/' }
    };
  }
  throw new Error(`${host} download URL missing`);
}

async function resolveNoTubeFallback(youtubeUrl, format = 'mp4') {
  const hosts = pickNoTubeHosts();
  try {
    return await Promise.any(hosts.map((host) => resolveNoTubeSingleHost(host, youtubeUrl, format)));
  } catch (aggErr) {
    const firstErr = aggErr?.errors?.[0];
    throw firstErr || new Error('All YouTube download mirrors failed');
  }
}

async function resolveYouTubeViaClipto(youtubeUrl, kind = 'mp4', quality = '360p') {
  const cleanUrl = canonicalYouTubeUrl(youtubeUrl);
  const res = await axios.post(
    'https://www.clipto.com/api/youtube',
    { url: cleanUrl },
    {
      headers: {
        'User-Agent': DEFAULT_UA,
        Origin: 'https://www.clipto.com',
        Referer: 'https://www.clipto.com/'
      },
      httpAgent,
      httpsAgent,
      timeout: 15000
    }
  );

  if (!res.data?.success || !Array.isArray(res.data?.medias) || !res.data.medias.length) {
    throw new Error(res.data?.message || 'Clipto returned no YouTube streams');
  }

  const medias = res.data.medias;
  const title = String(res.data.title || 'YouTube Video').trim();
  const thumbnail = res.data.thumbnail || '';
  const duration = res.data.duration ? String(res.data.duration) : '';
  const uploader = res.data.author || '';

  const audioCandidates = medias.filter((m) => m.type === 'audio' && isHttpUrl(m.url));
  const bestM4a =
    audioCandidates.find((a) => a.extension === 'm4a' && /medium/i.test(String(a.audioQuality || ''))) ||
    audioCandidates.find((a) => a.extension === 'm4a') ||
    audioCandidates[0];

  if (kind === 'mp3') {
    if (!bestM4a?.url) throw new Error('Clipto found no YouTube audio stream');
    return {
      downloadUrl: bestM4a.url,
      title,
      thumbnail,
      uploader,
      duration,
      convertToMp3: true,
      headers: { Referer: 'https://www.youtube.com/' }
    };
  }

  const videoCandidates = medias.filter((m) => m.type === 'video' && isHttpUrl(m.url));
  const avcMp4 = videoCandidates.filter(
    (v) => v.extension === 'mp4' && /avc1/i.test(String(v.mimeType || ''))
  );
  const pool = avcMp4.length ? avcMp4 : videoCandidates.filter((v) => v.extension === 'mp4');
  if (!pool.length) throw new Error('Clipto found no MP4 video stream');

  const wantedQ = quality === '720p' ? ['720p', '480p', '360p'] : quality === '480p' ? ['480p', '360p', '240p'] : ['360p', '480p', '240p'];
  let chosen = null;
  for (const wq of wantedQ) {
    chosen = pool.find((v) => String(v.quality || '').toLowerCase() === wq);
    if (chosen) break;
  }
  chosen = chosen || pool[pool.length - 1] || pool[0];

  let itag = '';
  try {
    itag = new URL(chosen.url).searchParams.get('itag') || '';
  } catch {
    // Ignore
  }
  const isProgressive = itag === '18' || itag === '22' || Boolean(chosen.is_audio);

  return {
    downloadUrl: chosen.url,
    audioStreamUrl: !isProgressive && bestM4a?.url ? bestM4a.url : '',
    title,
    thumbnail,
    uploader,
    duration,
    headers: { Referer: 'https://www.youtube.com/' }
  };
}

async function resolveYouTubeVideo(youtubeUrl, quality = '480p') {
  try {
    return await Promise.any([
      resolveNoTubeFallback(youtubeUrl, 'mp4'),
      resolveAmpMedia(youtubeUrl, 'mp4', quality),
      resolveYouTubeViaClipto(youtubeUrl, 'mp4', quality)
    ]);
  } catch (aggErr) {
    const firstErr = aggErr?.errors?.[0];
    throw firstErr || new Error('YouTube download failed on all mirrors');
  }
}

function decodeSnapSavePayload(script = '') {
  const m = String(script).match(/\}\("([^"]+)",(\d+),"([^"]+)",(\d+),(\d+),(\d+)\)\)/);
  if (!m) return String(script);
  const [, h, , n, tStr, eStr] = m;
  const t = Number(tStr);
  const e = Number(eStr);
  const charset = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ+/';

  const decodeBase = (d, base) => {
    const hSet = charset.slice(0, base);
    const rev = d.split('').reverse();
    let j = 0;
    for (let c = 0; c < rev.length; c++) {
      const idx = hSet.indexOf(rev[c]);
      if (idx !== -1) j += idx * Math.pow(base, c);
    }
    return j;
  };

  let out = '';
  for (let i = 0; i < h.length; i++) {
    let s = '';
    while (h[i] !== n[e] && i < h.length) {
      s += h[i];
      i++;
    }
    for (let j = 0; j < n.length; j++) {
      s = s.split(n[j]).join(String(j));
    }
    out += String.fromCharCode(decodeBase(s, e) - t);
  }

  let decoded = out;
  try {
    decoded = decodeURIComponent(escape(out));
  } catch {
    // Keep ASCII
  }
  return decoded.replace(/\\"/g, '"').replace(/\\\//g, '/');
}

async function scrapeFacebookViaSiputzx(fbUrl) {
  const res = await axios.get(`https://api.siputzx.my.id/api/d/facebook?url=${encodeURIComponent(fbUrl)}`, {
    headers: { 'User-Agent': DEFAULT_UA },
    httpAgent,
    httpsAgent,
    timeout: 10000
  });
  const d = res.data?.data;
  const downloads = Array.isArray(d?.downloads) ? d.downloads : [];
  if (!res.data?.status || !downloads.length) {
    throw new Error('Siputzx FB extractor returned no videos');
  }
  const hd = downloads.find((x) => /720|1080|hd/i.test(String(x.quality || ''))) || downloads[0];
  const sd = downloads.find((x) => /360|480|sd/i.test(String(x.quality || ''))) || downloads[downloads.length - 1] || hd;
  return {
    title: String(d.title || 'Facebook Video').replace(/\s+/g, ' ').trim(),
    thumbnail: d.thumbnail || '',
    hdUrl: hd?.url || '',
    sdUrl: sd?.url || ''
  };
}

async function scrapeFacebookViaSnapSave(fbUrl) {
  const res = await axios.post(
    'https://snapsave.app/action.php?lang=en',
    new URLSearchParams({ url: fbUrl }),
    {
      headers: {
        'User-Agent': DEFAULT_UA,
        Origin: 'https://snapsave.app',
        Referer: 'https://snapsave.app/'
      },
      httpAgent,
      httpsAgent,
      timeout: 12000
    }
  );

  const html = decodeSnapSavePayload(res.data);
  const links = [];
  for (const m of html.matchAll(
    /<td class="video-quality">([^<]+)<\/td>[\s\S]*?href="(https:\/\/[^"]+)"/gi
  )) {
    const q = m[1].trim();
    const u = m[2].replace(/&amp;/g, '&').trim();
    if (isHttpUrl(u)) links.push({ quality: q, url: u });
  }

  if (!links.length) {
    for (const m of html.matchAll(/href="(https:\/\/d\.rapidcdn\.app\/v2[^"]+)"/gi)) {
      const u = m[1].replace(/&amp;/g, '&').trim();
      if (isHttpUrl(u)) links.push({ quality: 'HD', url: u });
    }
  }

  if (!links.length) {
    throw new Error('Could not extract Facebook video');
  }

  const hdEntry = links.find((l) => /hd|720|1080/i.test(l.quality)) || links[0];
  const sdEntry = links.find((l) => /sd|360|480/i.test(l.quality)) || links[links.length - 1] || hdEntry;
  const descM = html.match(/class="video-des"[^>]*>([\s\S]*?)<\/p>/i);
  const thumbM = html.match(/<img[^>]+src="(https:\/\/[^"]+)"/i);

  return {
    title: descM ? descM[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140) : 'Facebook Video',
    thumbnail: thumbM?.[1]?.replace(/&amp;/g, '&') || '',
    hdUrl: hdEntry.url,
    sdUrl: sdEntry.url
  };
}

async function scrapeFacebookViaDirectHtml(cleanUrl) {
  const res = await axios.get(cleanUrl, {
    headers: {
      'User-Agent': DEFAULT_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none'
    },
    httpAgent,
    httpsAgent,
    maxRedirects: 10,
    timeout: 8000
  });

  const raw = String(res.data)
    .replace(/\\\//g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/&amp;/g, '&');

  const hdMatch =
    raw.match(/"browser_native_hd_url":"(https:[^"]+)"/) ||
    raw.match(/"playable_url_quality_hd":"(https:[^"]+)"/) ||
    raw.match(/"hd_src":"(https:[^"]+)"/);

  const sdMatch =
    raw.match(/"browser_native_sd_url":"(https:[^"]+)"/) ||
    raw.match(/"playable_url":"(https:[^"]+)"/) ||
    raw.match(/"sd_src":"(https:[^"]+)"/);

  const titleMatch =
    raw.match(/<title[^>]*>([^<]+)<\/title>/i) ||
    raw.match(/property="og:title"\s+content="([^"]+)"/i);

  const thumbMatch = raw.match(/property="og:image"\s+content="([^"]+)"/i);

  const hdUrl = hdMatch?.[1] || '';
  const sdUrl = sdMatch?.[1] || '';
  if (!hdUrl && !sdUrl) {
    throw new Error('No direct video stream in Facebook HTML');
  }
  return {
    title: (titleMatch?.[1] || 'Facebook Video').replace(/\s*\|\s*Facebook.*$/i, '').trim(),
    thumbnail: thumbMatch?.[1] || '',
    hdUrl,
    sdUrl
  };
}

async function resolveFacebookVideo(fbUrl) {
  let cleanUrl = String(fbUrl || '').trim();
  if (/^https?:\/\/(?:m|mbasic|web)\.facebook\.com/i.test(cleanUrl)) {
    cleanUrl = cleanUrl.replace(/^https?:\/\/(?:m|mbasic|web)\.facebook\.com/i, 'https://www.facebook.com');
  }

  try {
    return await Promise.any([
      scrapeFacebookViaSiputzx(cleanUrl),
      scrapeFacebookViaDirectHtml(cleanUrl),
      scrapeFacebookViaSnapSave(cleanUrl)
    ]);
  } catch (aggErr) {
    const firstErr = aggErr?.errors?.[0];
    throw firstErr || new Error('Could not extract Facebook video');
  }
}

async function resolveTikTokViaClipto(ttUrl, { requireAudio = false } = {}) {
  const res = await axios.post(
    'https://www.clipto.com/api/youtube',
    { url: ttUrl },
    {
      headers: {
        'User-Agent': DEFAULT_UA,
        Origin: 'https://www.clipto.com',
        Referer: 'https://www.clipto.com/'
      },
      httpAgent,
      httpsAgent,
      timeout: 10000
    }
  );
  if (!res.data?.success || !Array.isArray(res.data?.medias) || !res.data.medias.length) {
    throw new Error(res.data?.message || 'Clipto returned no TikTok media');
  }
  const medias = res.data.medias;
  const videos = medias.filter((m) => m.type === 'video' && isHttpUrl(m.url));
  const images = medias.filter((m) => m.type === 'image' && isHttpUrl(m.url));
  const audio = medias.find((m) => m.type === 'audio' && isHttpUrl(m.url));
  const title = String(res.data.title || 'TikTok Video').trim();

  if (requireAudio && !audio?.url) {
    throw new Error('Clipto found no TikTok audio stream');
  }

  if (!videos.length && images.length) {
    return {
      platform: 'TikTok',
      title,
      thumbnail: res.data.thumbnail || '',
      audioUrl: audio?.url || '',
      items: images.slice(0, 6).map((img) => ({ type: 'image', url: img.url, headers: {} }))
    };
  }
  // Prefer standard no_watermark H.264 stream first (fastest & compatible with WhatsApp Status)
  const sdNoWm = videos.find((v) => String(v.quality || '').toLowerCase() === 'no_watermark');
  const hdNoWm = videos.find((v) => /no_watermark/i.test(String(v.quality || '')));
  const chosen = sdNoWm || hdNoWm || videos[0];
  if (!chosen?.url && !requireAudio) throw new Error('Clipto found no TikTok video URL');

  return {
    platform: 'TikTok',
    title,
    thumbnail: res.data.thumbnail || '',
    audioUrl: audio?.url || '',
    hdUrl: hdNoWm?.url || chosen?.url || '',
    sdUrl: sdNoWm?.url || chosen?.url || '',
    items: chosen?.url ? [{ type: 'video', url: chosen.url, headers: {} }] : []
  };
}

async function resolveTikTokViaSsstik(ttUrl) {
  const home = await axios.get('https://ssstik.io/en-1', {
    headers: { 'User-Agent': DEFAULT_UA },
    httpAgent,
    httpsAgent,
    timeout: 8000
  });
  const ttToken = String(home.data).match(/s_tt\s*=\s*['"]([^'"]+)['"]/i)?.[1];
  if (!ttToken) throw new Error('SSSTik token missing');

  const res = await axios.post(
    'https://ssstik.io/abc?url=dl',
    new URLSearchParams({ id: ttUrl, locale: 'en', tt: ttToken }),
    {
      headers: {
        'User-Agent': DEFAULT_UA,
        Origin: 'https://ssstik.io',
        Referer: 'https://ssstik.io/en-1',
        'HX-Request': 'true'
      },
      httpAgent,
      httpsAgent,
      timeout: 10000
    }
  );

  const html = String(res.data || '');
  const dlUrl =
    html.match(/href="(https:\/\/[^"]+)"[^>]*class="[^"]*download_link[^"]*"/i)?.[1] ||
    html.match(/href="(https:\/\/tikcdn\.io\/[^"]+)"/i)?.[1];
  if (!dlUrl || !isHttpUrl(dlUrl)) {
    throw new Error('SSSTik returned no download link');
  }
  const titleM = html.match(/class="maintext"[^>]*>([\s\S]*?)<\/p>/i);
  const title = titleM ? titleM[1].replace(/<[^>]+>/g, '').trim() : 'TikTok Video';
  return {
    platform: 'TikTok',
    title: title || 'TikTok Video',
    thumbnail: '',
    items: [{ type: 'video', url: dlUrl, headers: {} }]
  };
}

async function resolveTikTokViaTikwm(ttUrl) {
  let res;
  try {
    res = await axios.post(
      'https://www.tikwm.com/api/',
      new URLSearchParams({ url: ttUrl, hd: '1' }),
      {
        headers: { 'User-Agent': DEFAULT_UA },
        httpAgent,
        httpsAgent,
        timeout: 10000
      }
    );
  } catch {
    res = await axios.get(`https://www.tikwm.com/api/?url=${encodeURIComponent(ttUrl)}&hd=1`, {
      headers: { 'User-Agent': DEFAULT_UA },
      httpAgent,
      httpsAgent,
      timeout: 10000
    });
  }

  const d = res.data?.data;
  if (res.data?.code !== 0 || !d) {
    throw new Error(res.data?.msg || 'Failed to fetch TikTok media');
  }

  const fixUrl = (u) => (!u ? '' : u.startsWith('/') ? `https://www.tikwm.com${u}` : u);
  const title = d.title || 'TikTok Video';

  if (Array.isArray(d.images) && d.images.length > 0) {
    return {
      platform: 'TikTok',
      title,
      author: d.author?.unique_id ? `@${d.author.unique_id}` : 'TikTok',
      thumbnail: fixUrl(d.cover),
      audioUrl: fixUrl(d.music || d.music_info?.play),
      stats: { likes: d.digg_count || 0, comments: d.comment_count || 0, shares: d.share_count || 0 },
      items: d.images.slice(0, 6).map((imgUrl) => ({
        type: 'image',
        url: fixUrl(imgUrl),
        headers: {}
      }))
    };
  }

  // Prefer standard H.264 stream (d.play) over HEVC (d.hdplay) so WhatsApp Status plays reliably on all Android/iOS phones
  const vidUrl = fixUrl(d.play || d.hdplay || d.wmplay);
  if (!vidUrl) throw new Error('No TikTok video stream returned');

  return {
    platform: 'TikTok',
    title,
    author: d.author?.unique_id ? `@${d.author.unique_id}` : 'TikTok',
    thumbnail: fixUrl(d.cover),
    audioUrl: fixUrl(d.music || d.music_info?.play),
    hdUrl: fixUrl(d.hdplay || d.play || d.wmplay),
    sdUrl: fixUrl(d.play || d.hdplay || d.wmplay),
    stats: { likes: d.digg_count || 0, comments: d.comment_count || 0, shares: d.share_count || 0 },
    items: [{ type: 'video', url: vidUrl, headers: {} }]
  };
}

async function resolveTikTokMedia(ttUrl, { requireAudio = false } = {}) {
  try {
    if (requireAudio) {
      return await Promise.any([
        resolveTikTokViaClipto(ttUrl, { requireAudio: true }),
        resolveTikTokViaTikwm(ttUrl)
      ]);
    }
    return await Promise.any([
      resolveTikTokViaSsstik(ttUrl),
      resolveTikTokViaClipto(ttUrl),
      resolveTikTokViaTikwm(ttUrl)
    ]);
  } catch (aggErr) {
    const firstErr = aggErr?.errors?.[0];
    throw firstErr || new Error('TikTok download failed on all mirrors');
  }
}

async function resolveInstagramMedia(igUrl) {
  const m = String(igUrl).match(/instagram\.com\/(?:p|reel|tv|reels)\/([A-Za-z0-9_-]+)/i);
  if (!m) throw new Error('Invalid Instagram post or reel URL');

  const res = await axios.get(`https://www.instagram.com/p/${m[1]}/embed/captioned/`, {
    headers: {
      'User-Agent': DEFAULT_UA,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'en-US,en;q=0.9'
    },
    httpAgent,
    httpsAgent,
    timeout: 12000
  });

  const raw = String(res.data)
    .replace(/\\\//g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/&amp;/g, '&');

  const vidMatch = raw.match(/"video_url":"(https:[^"]+)"/);
  const imgMatch =
    raw.match(/class="EmbeddedMediaImage"[^>]*src="(https:[^"]+)"/) ||
    raw.match(/"display_url":"(https:[^"]+)"/);
  const capMatch = raw.match(/class="Caption"[^>]*>([\s\S]*?)<\/div>/i);
  const title = capMatch
    ? capMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140)
    : 'Instagram Media';

  if (vidMatch?.[1]) {
    return { platform: 'Instagram', title, thumbnail: imgMatch?.[1] || '', items: [{ type: 'video', url: vidMatch[1], headers: {} }] };
  }
  if (imgMatch?.[1]) {
    return { platform: 'Instagram', title, thumbnail: imgMatch[1], items: [{ type: 'image', url: imgMatch[1], headers: {} }] };
  }

  throw new Error('Could not extract Instagram media (post may be private)');
}

async function resolveStatusMediaFromUrl(rawUrl, { quality = '480p', preferSd = false } = {}) {
  const url = String(rawUrl || '').trim();
  if (!isHttpUrl(url)) throw new Error('Provide a valid http/https URL');

  // 1. YouTube / YouTube Shorts
  if (extractYouTubeId(url)) {
    const yt = await resolveYouTubeVideo(url, quality);
    const isShort = /\/shorts\//i.test(url);
    return {
      platform: isShort ? 'YouTube Shorts' : 'YouTube',
      title: yt.title || 'YouTube Video',
      items: [{ type: 'video', url: yt.downloadUrl, headers: yt.headers || {} }]
    };
  }

  // 2. TikTok
  if (/(?:^|\.)tiktok\.com/i.test(new URL(url).hostname)) {
    return resolveTikTokMedia(url);
  }

  // 3. Facebook (prefer lightweight SD for faster Status upload unless --hd was requested)
  if (/(?:facebook\.com|fb\.watch|fb\.com)/i.test(new URL(url).hostname)) {
    const fb = await resolveFacebookVideo(url);
    const preferHd = quality === '720p' && !preferSd;
    const chosen = preferHd ? (fb.hdUrl || fb.sdUrl) : (fb.sdUrl || fb.hdUrl);
    if (!chosen) throw new Error('No playable Facebook video found');
    return {
      platform: 'Facebook',
      title: fb.title || 'Facebook Video',
      items: [{ type: 'video', url: chosen, headers: {} }]
    };
  }

  // 4. Instagram
  if (/instagram\.com/i.test(new URL(url).hostname)) {
    return resolveInstagramMedia(url);
  }

  // 5. Cloud Storage Links (Pomf2 / Qu.ax / TmpFiles / GoFile)
  if (detectCloudProvider(url)) {
    const cloud = await resolveCloudDownload(url);
    const mediaFiles = cloud.files.filter((f) => {
      const ext = String(f.name || '').split('.').pop()?.toLowerCase() || '';
      const mime = String(f.mimetype || '').toLowerCase();
      return (
        mime.startsWith('video/') ||
        mime.startsWith('image/') ||
        ['mp4', 'mov', 'webm', 'mkv', 'jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)
      );
    });
    const chosen = mediaFiles[0] || cloud.files[0];
    const ext = String(chosen.name || '').split('.').pop()?.toLowerCase() || '';
    const isImg =
      String(chosen.mimetype || '').startsWith('image/') ||
      ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext);
    return {
      platform: cloud.provider,
      title: chosen.name || cloud.folderName || cloud.provider,
      items: [{ type: isImg ? 'image' : 'video', url: chosen.url, headers: chosen.headers || {} }]
    };
  }

  // 6. Direct Image/Video URL fallback
  return {
    platform: 'Direct URL',
    title: 'Direct Media',
    items: [{ type: 'auto', url, headers: {} }]
  };
}

async function resolveYouTubeMedia(youtubeUrl, kind = 'mp3', quality = '') {
  const format = kind === 'mp3' ? 'mp3' : 'mp4';
  try {
    return await Promise.any([
      resolveNoTubeFallback(youtubeUrl, format),
      resolveAmpMedia(youtubeUrl, kind, quality),
      resolveYouTubeViaClipto(youtubeUrl, kind, quality || (kind === 'mp3' ? '128k' : '360p'))
    ]);
  } catch (aggErr) {
    const firstErr = aggErr?.errors?.[0];
    throw firstErr || new Error('YouTube download failed on all mirrors');
  }
}

module.exports = {
  isHttpUrl,
  extractYouTubeId,
  resolveYouTubeMedia,
  resolveYouTubeVideo,
  resolveYouTubeViaClipto,
  resolveFacebookVideo,
  resolveTikTokMedia,
  resolveInstagramMedia,
  resolveStatusMediaFromUrl
};
