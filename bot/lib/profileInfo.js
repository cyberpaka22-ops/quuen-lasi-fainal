'use strict';
require('./licenseGuard').guardFile('bot/lib/profileInfo.js');

const axios = require('axios');
const { jidNormalizedUser } = require('@rexxhayanasi/elaina-baileys');
const { DEFAULT_UA, httpAgent, httpsAgent, fetchSmallBuffer } = require('./mediaDelivery');

function decodeHtmlEntities(str = '') {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;|&#x27;/gi, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function formatCompactNumber(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return String(val || '0');
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2).replace(/\.00$/, '')}B (${n.toLocaleString('en-US')})`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.00$/, '')}M (${n.toLocaleString('en-US')})`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K (${n.toLocaleString('en-US')})`;
  return n.toLocaleString('en-US');
}

function cleanHandle(input = '', platformPattern = null) {
  let s = String(input || '').trim();
  if (platformPattern) {
    const m = s.match(platformPattern);
    if (m?.[1]) s = m[1];
  }
  return s.replace(/^@+/, '').split(/[/?#]/)[0].trim();
}

// ==================== 1. WHATSAPP PROFILE INFO ====================
async function fetchWhatsAppProfile(conn, targetInput = '', fallbackJid = '') {
  let jid = '';
  const raw = String(targetInput || '').trim();

  if (raw.includes('@')) {
    jid = jidNormalizedUser(raw);
  } else if (raw) {
    const digits = raw.replace(/[^0-9]/g, '');
    if (digits.length >= 7 && digits.length <= 16) {
      jid = `${digits}@s.whatsapp.net`;
    }
  } else if (fallbackJid) {
    jid = jidNormalizedUser(fallbackJid);
  }

  if (!jid) {
    throw new Error('Provide a phone number, @mention, or reply to a user.');
  }

  const numberPart = jid.split(':')[0].split('@')[0];
  let exists = true;
  let resolvedJid = jid;
  let lid = jid.endsWith('@lid') ? jid : '';

  if (jid.endsWith('@s.whatsapp.net') && typeof conn.onWhatsApp === 'function') {
    const [check] = await conn.onWhatsApp(numberPart).catch(() => []);
    if (check) {
      exists = Boolean(check.exists);
      if (check.jid) resolvedJid = jidNormalizedUser(check.jid);
      if (check.lid) lid = jidNormalizedUser(check.lid);
    }
  }

  if (!exists) {
    return {
      exists: false,
      number: numberPart,
      jid: resolvedJid
    };
  }

  const [ppUrl, statusRes, aboutRes, bizRes] = await Promise.all([
    conn
      .profilePictureUrl(resolvedJid, 'image')
      .catch(() => conn.profilePictureUrl(resolvedJid, 'preview').catch(() => null)),
    typeof conn.fetchStatus === 'function' ? conn.fetchStatus(resolvedJid).catch(() => null) : Promise.resolve(null),
    typeof conn.fetchAbout === 'function' ? conn.fetchAbout(resolvedJid).catch(() => null) : Promise.resolve(null),
    typeof conn.getBusinessProfile === 'function' ? conn.getBusinessProfile(resolvedJid).catch(() => null) : Promise.resolve(null)
  ]);

  const statusEntry = Array.isArray(statusRes) ? statusRes[0] : statusRes;
  const aboutText =
    statusEntry?.status?.status ??
    statusEntry?.status ??
    aboutRes?.status ??
    aboutRes?.about ??
    null;
  const setAtRaw = statusEntry?.status?.setAt || statusEntry?.setAt || aboutRes?.setAt || null;
  let aboutSetAt = '';
  if (setAtRaw) {
    const d = new Date(setAtRaw);
    if (!Number.isNaN(d.getTime()) && d.getFullYear() > 1971) {
      aboutSetAt = d.toISOString().slice(0, 10);
    }
  }

  const isBusiness = Boolean(bizRes && Object.keys(bizRes).length > 0);
  const website = Array.isArray(bizRes?.website) ? bizRes.website[0] : bizRes?.website || '';

  return {
    exists: true,
    jid: resolvedJid,
    lid,
    number: resolvedJid.endsWith('@s.whatsapp.net') ? resolvedJid.split('@')[0] : numberPart,
    ppUrl: ppUrl || null,
    about: aboutText ? String(aboutText).trim() : null,
    aboutSetAt,
    isBusiness,
    verifiedName: bizRes?.verifiedName || bizRes?.business_name || '',
    category: bizRes?.category || '',
    description: bizRes?.description || '',
    website: website || '',
    email: bizRes?.email || '',
    address: bizRes?.address || ''
  };
}

// ==================== 2. WHATSAPP CHANNEL (NEWSLETTER) INFO ====================
function parseWhatsAppChannelKey(input = '') {
  const s = String(input || '').trim();
  if (!s) return null;
  if (/@newsletter$/i.test(s)) {
    return { type: 'jid', key: s, inviteCode: '' };
  }
  const urlM = s.match(/whatsapp\.com\/channel\/([A-Za-z0-9_-]+)/i);
  if (urlM?.[1]) {
    return { type: 'invite', key: urlM[1], inviteCode: urlM[1] };
  }
  if (/^[A-Za-z0-9_-]{16,40}$/.test(s)) {
    return { type: 'invite', key: s, inviteCode: s };
  }
  return null;
}

async function fetchWhatsAppChannelInfo(conn, input = '') {
  const parsed = parseWhatsAppChannelKey(input);
  if (!parsed) {
    throw new Error('Provide a valid WhatsApp Channel link (https://whatsapp.com/channel/...) or JID.');
  }

  let meta = null;
  if (conn && typeof conn.newsletterMetadata === 'function') {
    meta = await conn
      .newsletterMetadata(parsed.type, parsed.key, {
        fetchCreationTime: true,
        fetchFullImage: true,
        fetchViewerMetadata: true
      })
      .catch(() => null);
  }

  const thread = meta?.thread_metadata || {};
  const inviteCode = thread?.invite || parsed.inviteCode || '';
  const inviteUrl = inviteCode ? `https://whatsapp.com/channel/${inviteCode}` : '';

  let ogTitle = '';
  let ogDesc = '';
  let ogImg = '';
  if (inviteUrl && (!meta || !thread?.picture?.direct_path)) {
    try {
      const htmlRes = await axios.get(inviteUrl, {
        headers: { 'User-Agent': 'WhatsApp/2.23.20.0', 'Accept-Language': 'en-US,en;q=0.9' },
        httpAgent,
        httpsAgent,
        timeout: 9000
      });
      const html = String(htmlRes.data || '');
      ogTitle = decodeHtmlEntities(
        html.match(/property="og:title"\s+content="([^"]+)"/i)?.[1] || ''
      ).trim();
      ogDesc = decodeHtmlEntities(
        html.match(/property="og:description"\s+content="([^"]+)"/i)?.[1] || ''
      ).trim();
      ogImg = decodeHtmlEntities(
        html.match(/property="og:image"\s+content="([^"]+)"/i)?.[1] || ''
      ).trim();
    } catch {
      // Ignore HTML fallback error
    }
  }

  if (!meta && (!ogTitle || ogTitle === 'WhatsApp Channel')) {
    throw new Error('WhatsApp Channel not found or inaccessible.');
  }

  const directPath = thread?.picture?.direct_path || thread?.preview?.direct_path || '';
  const picFromPath = directPath
    ? directPath.startsWith('http')
      ? directPath
      : `https://pps.whatsapp.net${directPath}`
    : '';
  const pictureUrl = picFromPath || (ogImg && !/whatsapp\.com\/img/i.test(ogImg) ? ogImg : '') || '';

  const createdSec = Number(thread?.creation_time || 0);
  const createdAt =
    createdSec > 0 ? new Date(createdSec * 1000).toISOString().slice(0, 10) : 'N/A';

  return {
    id: meta?.id || (parsed.type === 'jid' ? parsed.key : 'Hidden'),
    name: thread?.name?.text || (ogTitle !== 'WhatsApp Channel' ? ogTitle : '') || 'WhatsApp Channel',
    description: thread?.description?.text || ogDesc || '',
    subscribers:
      thread?.subscribers_count !== undefined && thread?.subscribers_count !== null
        ? Number(thread.subscribers_count)
        : null,
    verification: thread?.verification || 'UNVERIFIED',
    state: meta?.state?.type || 'ACTIVE',
    createdAt,
    inviteCode,
    inviteUrl,
    pictureUrl
  };
}

// ==================== 3. YOUTUBE CHANNEL INFO ====================
async function resolveYouTubeChannelUrl(input = '') {
  const s = String(input || '').trim();
  if (/^https?:\/\/(?:www\.|m\.)?youtube\.com\/(?:@[^/\s]+|channel\/[^/\s]+|c\/[^/\s]+|user\/[^/\s]+)/i.test(s)) {
    return s.replace(/\/(videos|shorts|streams|playlists|community|about|featured)\/?$/i, '');
  }
  if (/^@[A-Za-z0-9._-]{2,}$/.test(s)) {
    return `https://www.youtube.com/${s}`;
  }
  if (/^UC[A-Za-z0-9_-]{20,}$/.test(s)) {
    return `https://www.youtube.com/channel/${s}`;
  }

  // Search YouTube specifically with Channels filter (sp=EgIQAg%3D%3D)
  const searchRes = await axios.get(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(s)}&sp=EgIQAg%253D%253D`,
    {
      headers: { 'User-Agent': DEFAULT_UA, 'Accept-Language': 'en-US,en;q=0.9' },
      httpAgent,
      httpsAgent,
      timeout: 12000
    }
  );

  const m = String(searchRes.data).match(/var ytInitialData = (\{.+?\});<\/script>/);
  if (m) {
    const data = JSON.parse(m[1]);
    const secs =
      data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
    for (const sec of secs) {
      for (const item of sec?.itemSectionRenderer?.contents || []) {
        const ch = item?.channelRenderer;
        if (ch?.channelId) {
          const handleUrl = ch?.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url;
          return handleUrl
            ? `https://www.youtube.com${handleUrl}`
            : `https://www.youtube.com/channel/${ch.channelId}`;
        }
      }
    }
  }
  return `https://www.youtube.com/@${s.replace(/[^A-Za-z0-9._-]/g, '')}`;
}

async function fetchYouTubeChannelInfo(input = '') {
  const clean = String(input || '').trim();
  if (!clean) throw new Error('Provide a YouTube channel name, @handle, or URL.');

  const baseUrl = await resolveYouTubeChannelUrl(clean);
  const aboutUrl = `${baseUrl.replace(/\/+$/, '')}/about`;

  const res = await axios.get(aboutUrl, {
    headers: { 'User-Agent': DEFAULT_UA, 'Accept-Language': 'en-US,en;q=0.9' },
    httpAgent,
    httpsAgent,
    maxRedirects: 5,
    timeout: 12000
  });

  const html = String(res.data || '');
  const m = html.match(/var ytInitialData = (\{.+?\});<\/script>/);
  if (!m) throw new Error('YouTube channel not found.');

  const data = JSON.parse(m[1]);
  const meta = data?.metadata?.channelMetadataRenderer || {};
  if (!meta.title && !meta.externalId) {
    throw new Error('YouTube channel details could not be loaded.');
  }

  const rawJson = m[1];
  const headerModel = data?.header?.pageHeaderRenderer?.content?.pageHeaderViewModel;
  const headerStr = JSON.stringify(headerModel || {});

  const handleMatch =
    meta.vanityChannelUrl?.match(/youtube\.com\/(@[^/]+)/i)?.[1] ||
    rawJson.match(/"canonicalBaseUrl":"\/(@[^"]+)"/)?.[1] ||
    '';

  const subscribers =
    rawJson.match(/"subscriberCountText":"([^"]+)"/)?.[1] ||
    headerStr.match(/"content":"([^"]*subscribers?[^"]*)"/i)?.[1] ||
    'Hidden';
  const videos =
    rawJson.match(/"videoCountText":"([^"]+)"/)?.[1] ||
    headerStr.match(/"content":"([^"]*videos?[^"]*)"/i)?.[1] ||
    'N/A';
  const views = rawJson.match(/"viewCountText":"([^"]+)"/)?.[1] || 'N/A';
  const joined = rawJson.match(/"joinedDateText":\{"content":"([^"]+)"/)?.[1] || 'N/A';
  const country = rawJson.match(/"country":"([^"]+)"/)?.[1] || '';
  const verified =
    headerStr.includes('CHECK_CIRCLE_FILLED') ||
    rawJson.includes('"tooltip":"Verified"');

  const avatars = meta?.avatar?.thumbnails || [];
  const avatarUrl = avatars[avatars.length - 1]?.url || '';

  const bannerThumbs =
    headerModel?.banner?.imageBannerViewModel?.image?.sources ||
    data?.header?.c4TabbedHeaderRenderer?.banner?.thumbnails ||
    [];
  const bannerUrl = bannerThumbs[bannerThumbs.length - 1]?.url || '';

  return {
    channelId: meta.externalId || '',
    title: meta.title || 'YouTube Channel',
    handle: handleMatch || '',
    channelUrl: meta.channelUrl || baseUrl,
    subscribers,
    videos,
    views,
    joined,
    country,
    verified,
    description: String(meta.description || '').trim(),
    avatarUrl,
    bannerUrl
  };
}

// ==================== 4. TIKTOK PROFILE INFO ====================
async function fetchTikTokProfileInfo(input = '') {
  let username = cleanHandle(input, /tiktok\.com\/@([A-Za-z0-9._-]+)/i);
  if (!username) {
    throw new Error('Provide a TikTok @username or profile URL.');
  }

  // Primary: TikTok official public embed profile JSON
  try {
    const res = await axios.get(`https://www.tiktok.com/embed/@${encodeURIComponent(username)}`, {
      headers: { 'User-Agent': DEFAULT_UA, 'Accept-Language': 'en-US,en;q=0.9' },
      httpAgent,
      httpsAgent,
      timeout: 12000
    });

    const m = String(res.data).match(/<script id="__FRONTITY_CONNECT_STATE__"[^>]*>([\s\S]*?)<\/script>/);
    if (m) {
      const parsed = JSON.parse(m[1]);
      const dataMap = parsed?.source?.data || {};
      const key = Object.keys(dataMap).find((k) => dataMap[k]?.userInfo);
      const u = key ? dataMap[key].userInfo : null;
      if (u && (u.uniqueId || u.nickname)) {
        const videoList = Array.isArray(dataMap[key]?.videoList) ? dataMap[key].videoList : [];
        return {
          id: u.id || '',
          username: u.uniqueId || username,
          nickname: u.nickname || u.uniqueId || username,
          verified: Boolean(u.verified),
          privateAccount: Boolean(u.privateAccount),
          followers: u.followerCount ?? null,
          following: u.followingCount ?? null,
          likes: u.heartCount ?? u.heart ?? null,
          videos: u.videoCount ?? (videoList.length || null),
          bio: String(u.signature || '').trim(),
          avatarUrl: u.avatarLarger || u.avatarMedium || u.avatarThumbUrl || '',
          profileUrl: `https://www.tiktok.com/@${u.uniqueId || username}`,
          recentVideos: videoList.slice(0, 3).map((v) => ({
            id: v.id,
            desc: String(v.desc || v.title || 'TikTok Video').slice(0, 60),
            url: `https://www.tiktok.com/@${u.uniqueId || username}/video/${v.id}`
          }))
        };
      }
    }
  } catch {
    // Fallback below
  }

  // Secondary: tikwm.com API
  try {
    const r = await axios.get(
      `https://www.tikwm.com/api/user/info?unique_id=${encodeURIComponent(username)}`,
      {
        headers: { 'User-Agent': DEFAULT_UA, Referer: 'https://www.tikwm.com/' },
        httpAgent,
        httpsAgent,
        timeout: 10000
      }
    );
    const u = r.data?.data?.user;
    const st = r.data?.data?.stats;
    if (r.data?.code === 0 && u) {
      return {
        id: u.id || '',
        username: u.uniqueId || username,
        nickname: u.nickname || username,
        verified: Boolean(u.verified),
        privateAccount: Boolean(u.privateAccount),
        followers: st?.followerCount ?? null,
        following: st?.followingCount ?? null,
        likes: st?.heartCount ?? st?.heart ?? null,
        videos: st?.videoCount ?? null,
        bio: String(u.signature || '').trim(),
        avatarUrl: u.avatarLarger || u.avatarMedium || u.avatarThumb || '',
        profileUrl: `https://www.tiktok.com/@${u.uniqueId || username}`,
        recentVideos: []
      };
    }
  } catch {
    // Fallback below
  }

  // Tertiary: TikTok oEmbed (confirms display name + canonical handle)
  const oe = await axios
    .get(`https://www.tiktok.com/oembed?url=${encodeURIComponent(`https://www.tiktok.com/@${username}`)}`, {
      headers: { 'User-Agent': DEFAULT_UA },
      httpAgent,
      httpsAgent,
      timeout: 8000
    })
    .catch(() => null);

  if (oe?.data?.author_name) {
    return {
      id: '',
      username,
      nickname: oe.data.author_name,
      verified: false,
      privateAccount: false,
      followers: null,
      following: null,
      likes: null,
      videos: null,
      bio: oe.data.title || '',
      avatarUrl: oe.data.thumbnail_url || '',
      profileUrl: oe.data.author_url || `https://www.tiktok.com/@${username}`,
      recentVideos: []
    };
  }

  throw new Error(`TikTok profile "@${username}" not found or temporarily unavailable.`);
}

// ==================== 5. INSTAGRAM PROFILE INFO ====================
async function fetchInstagramProfileInfo(input = '') {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('Provide an Instagram @username or profile URL.');

  // If post/reel URL provided, resolve owner from embed first
  let username = '';
  const postM = raw.match(/instagram\.com\/(?:p|reel|tv|reels)\/([A-Za-z0-9_-]+)/i);
  if (postM) {
    try {
      const emb = await axios.get(`https://www.instagram.com/p/${postM[1]}/embed/captioned/`, {
        headers: { 'User-Agent': DEFAULT_UA, 'Accept-Language': 'en-US,en;q=0.9' },
        httpAgent,
        httpsAgent,
        timeout: 10000
      });
      const ownerM = String(emb.data).match(/"username":"([A-Za-z0-9._]+)"/);
      if (ownerM?.[1]) username = ownerM[1];
    } catch {
      // Ignore
    }
  }
  if (!username) {
    username = cleanHandle(raw, /instagram\.com\/([A-Za-z0-9._]+)/i);
  }
  if (!username || ['p', 'reel', 'reels', 'tv', 'explore', 'accounts'].includes(username.toLowerCase())) {
    throw new Error('Provide a valid Instagram @username or profile URL.');
  }

  // Mirror 1: Official Instagram Web Profile Info API (works on non-throttled IPs)
  try {
    const res = await axios.get(
      `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`,
      {
        headers: {
          'User-Agent': 'Instagram 219.0.0.12.117 Android',
          'x-ig-app-id': '936619743392459',
          'Accept-Language': 'en-US,en;q=0.9'
        },
        httpAgent,
        httpsAgent,
        timeout: 10000
      }
    );
    const u = res.data?.data?.user;
    if (u?.username) {
      return {
        id: u.id || '',
        username: u.username,
        fullName: u.full_name || u.username,
        verified: Boolean(u.is_verified),
        isPrivate: Boolean(u.is_private),
        isBusiness: Boolean(u.is_business_account || u.is_professional_account),
        category: u.category_name || '',
        followers: u.edge_followed_by?.count ?? null,
        following: u.edge_follow?.count ?? null,
        posts: u.edge_owner_to_timeline_media?.count ?? null,
        bio: String(u.biography || '').trim(),
        externalUrl: u.external_url || '',
        avatarUrl: u.profile_pic_url_hd || u.profile_pic_url || '',
        profileUrl: `https://www.instagram.com/${u.username}/`
      };
    }
  } catch {
    // Fall through
  }

  // Mirror 2: Direct Instagram HTML OpenGraph scrape
  try {
    const htmlRes = await axios.get(`https://www.instagram.com/${encodeURIComponent(username)}/`, {
      headers: {
        'User-Agent': DEFAULT_UA,
        'Accept-Language': 'en-US,en;q=0.9'
      },
      httpAgent,
      httpsAgent,
      timeout: 10000
    });
    const html = String(htmlRes.data || '');
    const title = decodeHtmlEntities(html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] || '');
    const ogDesc = decodeHtmlEntities(
      html.match(/property="og:description"\s+content="([^"]+)"/i)?.[1] || ''
    );
    const ogImg = decodeHtmlEntities(
      html.match(/property="og:image"\s+content="([^"]+)"/i)?.[1] || ''
    );
    if (ogDesc && !/login/i.test(title) && /Followers/i.test(ogDesc)) {
      const fM = ogDesc.match(/([\d.,KMB]+)\s+Followers/i);
      const foM = ogDesc.match(/([\d.,KMB]+)\s+Following/i);
      const pM = ogDesc.match(/([\d.,KMB]+)\s+Posts/i);
      const nameM = title.match(/^(.+?)\s*\(@/);
      return {
        id: '',
        username,
        fullName: nameM?.[1]?.trim() || username,
        verified: false,
        isPrivate: false,
        isBusiness: false,
        category: '',
        followers: fM?.[1] || null,
        following: foM?.[1] || null,
        posts: pM?.[1] || null,
        bio: ogDesc,
        externalUrl: '',
        avatarUrl: ogImg || '',
        profileUrl: `https://www.instagram.com/${username}/`
      };
    }
  } catch {
    // Fall through
  }

  // Mirror 3: Keyless public IG stalk API fallback
  try {
    const sRes = await axios.get(
      `https://api.siputzx.my.id/api/stalk/instagram?username=${encodeURIComponent(username)}`,
      {
        headers: { 'User-Agent': DEFAULT_UA },
        httpAgent,
        httpsAgent,
        timeout: 10000
      }
    );
    const d = sRes.data?.data;
    if (sRes.data?.status && d) {
      return {
        id: d.id || '',
        username: d.username || username,
        fullName: d.full_name || d.fullname || d.name || username,
        verified: Boolean(d.is_verified || d.verified),
        isPrivate: Boolean(d.is_private || d.private),
        isBusiness: Boolean(d.is_business),
        category: d.category || '',
        followers: d.followers_count ?? d.followers ?? null,
        following: d.following_count ?? d.following ?? null,
        posts: d.posts_count ?? d.posts ?? null,
        bio: String(d.biography || d.bio || '').trim(),
        externalUrl: d.external_url || '',
        avatarUrl: d.profile_pic_url_hd || d.profile_pic_url || d.avatar || '',
        profileUrl: `https://www.instagram.com/${d.username || username}/`
      };
    }
  } catch {
    // Fall through
  }

  throw new Error(
    `Instagram rate-limited this server IP for "@${username}" right now. Try again shortly or verify the username.`
  );
}

// ==================== 6. FACEBOOK PAGE / PROFILE INFO ====================
function parseJsonStringLiteral(raw = '') {
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return decodeHtmlEntities(raw);
  }
}

async function fetchFacebookProfileInfo(input = '') {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('Provide a Facebook page/profile URL or username.');

  let pageUrl = raw;
  if (!/^https?:\/\//i.test(pageUrl)) {
    const slug = pageUrl.replace(/^@+/, '').replace(/^\/+|\/+$/g, '');
    pageUrl = `https://www.facebook.com/${slug}`;
  } else {
    pageUrl = pageUrl.replace(/^https?:\/\/(?:m|mbasic|web)\.facebook\.com/i, 'https://www.facebook.com');
  }

  // Primary: Official Facebook Page Plugin embed endpoint (returns full JSON props without login!)
  try {
    const pluginUrl = `https://www.facebook.com/plugins/page.php?href=${encodeURIComponent(pageUrl)}&tabs=timeline&width=500&height=300`;
    const res = await axios.get(pluginUrl, {
      headers: {
        'User-Agent': DEFAULT_UA,
        'Accept-Language': 'en-US,en;q=0.9'
      },
      httpAgent,
      httpsAgent,
      timeout: 12000
    });

    const html = String(res.data || '');
    const idx = html.indexOf('"pageName":');
    if (idx >= 0) {
      const slice = html.slice(Math.max(0, idx - 120), idx + 6000);
      const grabStr = (key) => {
        const m = slice.match(new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`));
        return m ? parseJsonStringLiteral(m[1]).replace(/\\\//g, '/') : '';
      };
      const grabBool = (key) => {
        const m = slice.match(new RegExp(`"${key}":(true|false)`));
        return m ? m[1] === 'true' : false;
      };

      const pageName = grabStr('pageName');
      if (pageName) {
        return {
          pageId: grabStr('pageID'),
          name: pageName,
          pageUrl: grabStr('pageURL') || pageUrl,
          followers: grabStr('followerCountFormatted') || 'N/A',
          verified: grabBool('isVerified'),
          category: grabStr('pageCategory') || '',
          description: grabStr('pageDescription') || '',
          phone: grabStr('pagePhone') || '',
          instagram: grabStr('pageInstagram') || '',
          profilePicUrl: grabStr('profilePicURL') || '',
          coverPhotoUrl: grabStr('coverPhotoURL') || ''
        };
      }
    }
  } catch {
    // Fall through
  }

  // Fallback: Direct OpenGraph scrape
  try {
    const res = await axios.get(pageUrl, {
      headers: {
        'User-Agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
        'Accept-Language': 'en-US,en;q=0.9'
      },
      httpAgent,
      httpsAgent,
      timeout: 10000
    });
    const html = String(res.data || '');
    const ogTitle = decodeHtmlEntities(html.match(/property="og:title"\s+content="([^"]+)"/i)?.[1] || '');
    const ogDesc = decodeHtmlEntities(html.match(/property="og:description"\s+content="([^"]+)"/i)?.[1] || '');
    const ogImg = decodeHtmlEntities(html.match(/property="og:image"\s+content="([^"]+)"/i)?.[1] || '');
    if (ogTitle && !/log\s*in/i.test(ogTitle)) {
      return {
        pageId: '',
        name: ogTitle,
        pageUrl,
        followers: 'N/A',
        verified: false,
        category: '',
        description: ogDesc,
        phone: '',
        instagram: '',
        profilePicUrl: ogImg,
        coverPhotoUrl: ''
      };
    }
  } catch {
    // Fall through
  }

  throw new Error('Could not fetch Facebook page/profile (it may be private, personal-locked, or invalid).');
}

module.exports = {
  formatCompactNumber,
  fetchSmallBuffer,
  fetchWhatsAppProfile,
  parseWhatsAppChannelKey,
  fetchWhatsAppChannelInfo,
  fetchYouTubeChannelInfo,
  fetchTikTokProfileInfo,
  fetchInstagramProfileInfo,
  fetchFacebookProfileInfo
};
