'use strict';
require('./licenseGuard').guardFile('bot/lib/reverseImageSocial.js');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const { DEFAULT_UA, TMP_DIR, ensureTmpDir, httpAgent, httpsAgent, normalizeImageToJpegBuffer } = require('./mediaDelivery');
const { uploadToPomf2, uploadToTmpFiles } = require('./cloudStorage');
const { searchWebKeyless } = require('./webSearch');
const { analyzeImageBuffer } = require('./nexaAi');
const {
  fetchFacebookProfileInfo,
  fetchInstagramProfileInfo,
  fetchTikTokProfileInfo,
  fetchYouTubeChannelInfo
} = require('./profileInfo');

function decodeHtml(str = '') {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;|&#x27;/gi, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTrackingParams(rawUrl = '') {
  try {
    const u = new URL(rawUrl);
    for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'igshid']) {
      u.searchParams.delete(k);
    }
    return u.toString();
  } catch {
    return String(rawUrl || '').trim();
  }
}

async function uploadImageBufferTemp(buffer, mimetype = 'image/jpeg') {
  ensureTmpDir();
  const normalized = (await normalizeImageToJpegBuffer(buffer, { maxWidth: 1200 })) || buffer;
  const isJpeg = Buffer.isBuffer(normalized) && normalized[0] === 0xff && normalized[1] === 0xd8;
  const finalMime = isJpeg ? 'image/jpeg' : mimetype;
  const ext = isJpeg ? 'jpg' : mimetype.includes('png') ? 'png' : mimetype.includes('webp') ? 'webp' : 'jpg';
  const tmpPath = path.join(TMP_DIR, `rev_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`);
  await fs.promises.writeFile(tmpPath, normalized);

  try {
    try {
      const up = await uploadToPomf2(tmpPath, `lookup.${ext}`, finalMime);
      if (up?.url) return up.url;
    } catch {
      // Fallback below
    }
    const up2 = await uploadToTmpFiles(tmpPath, `lookup.${ext}`, finalMime);
    if (up2?.url) return up2.url;
    throw new Error('Could not upload image for visual lookup');
  } finally {
    await fs.promises.unlink(tmpPath).catch(() => {});
  }
}

function parseYandexCbirHtml(html = '') {
  const s = String(html || '');
  const sectionTitles = [...s.matchAll(/class="[^"]*CbirSection-Title[^"]*"[^>]*>([\s\S]*?)<\/(?:div|h2|h3|span)>/gi)]
    .map((m) => decodeHtml(m[1].replace(/<[^>]+>/g, ' ')))
    .filter(Boolean);

  const entityTitle = decodeHtml(
    (s.match(/class="[^"]*CbirObjectResponse-Title[^"]*"[^>]*>([\s\S]*?)<\/h2>/i)?.[1] || '').replace(/<[^>]+>/g, ' ')
  );
  const entityDesc = decodeHtml(
    (s.match(/class="[^"]*CbirObjectResponse-Description[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] || '').replace(/<[^>]+>/g, ' ')
  );

  const hasExactSizes = sectionTitles.some((t) => /in other sizes|другие размеры|та же картинка/i.test(t));
  const hasEntity = Boolean(entityTitle);
  const defaultMatchType = hasExactSizes || hasEntity ? 'exact_image_page' : 'visual_similar';

  const tags = [];
  const seenTags = new Set();
  const tagsSection = s.match(/class="[^"]*CbirTags[^"]*"([\s\S]*?)<\/section>/i)?.[1] || '';
  for (const m of tagsSection.matchAll(/class="Button-Text"[^>]*>([^<]{2,60})<\/span>/gi)) {
    const t = decodeHtml(m[1]);
    const key = t.toLowerCase();
    if (t && !seenTags.has(key)) {
      seenTags.add(key);
      tags.push(t);
    }
  }

  const sites = [];
  const seenUrls = new Set();
  for (const blockM of s.matchAll(/<li class="CbirSites-Item">([\s\S]*?)<\/li>/gi)) {
    const block = blockM[1];
    const titleM = block.match(/class="CbirSites-ItemTitle"[\s\S]*?href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    const domM = block.match(/class="[^"]*CbirSites-ItemDomain[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
    const descM = block.match(/class="[^"]*CbirSites-ItemDescription[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    if (!titleM?.[1]) continue;

    const cleanUrl = stripTrackingParams(decodeHtml(titleM[1]));
    if (!/^https?:\/\//i.test(cleanUrl) || seenUrls.has(cleanUrl)) continue;
    seenUrls.add(cleanUrl);

    sites.push({
      url: cleanUrl,
      title: decodeHtml(titleM[2].replace(/<[^>]+>/g, ' ')),
      domain: decodeHtml((domM?.[1] || '').replace(/<[^>]+>/g, ' ')).toLowerCase(),
      description: decodeHtml((descM?.[1] || '').replace(/<[^>]+>/g, ' ')),
      matchType: defaultMatchType
    });
  }

  const cbirIdM = s.match(/cbir_id=([A-Za-z0-9%/_-]+)/i);
  const cbirId = cbirIdM ? decodeURIComponent(cbirIdM[1]) : '';

  return { sectionTitles, hasExactSizes, hasEntity, entityTitle, entityDesc, tags, sites, cbirId };
}

async function yandexReverseImageSearch(imageUrl) {
  const headers = {
    'User-Agent': DEFAULT_UA,
    'Accept-Language': 'en-US,en;q=0.9'
  };

  const firstRes = await axios.get(
    `https://yandex.com/images/search?rpt=imageview&lr=84&lang=en&url=${encodeURIComponent(imageUrl)}`,
    { headers, httpAgent, httpsAgent, timeout: 16000 }
  );
  const first = parseYandexCbirHtml(firstRes.data);
  const confidentMatch = Boolean(first.hasExactSizes || first.hasEntity);

  const mergedSites = first.sites.map((s) => ({
    ...s,
    matchType: confidentMatch ? 'exact_image_page' : 'visual_similar'
  }));
  const seen = new Set(mergedSites.map((x) => x.url));

  if (first.cbirId && confidentMatch) {
    try {
      const sitesRes = await axios.get(
        `https://yandex.com/images/search?rpt=imageview&lr=84&lang=en&cbir_id=${encodeURIComponent(first.cbirId)}&cbir_page=sites&url=${encodeURIComponent(imageUrl)}`,
        { headers, httpAgent, httpsAgent, timeout: 15000 }
      );
      const more = parseYandexCbirHtml(sitesRes.data);
      for (const s of more.sites) {
        if (!seen.has(s.url)) {
          seen.add(s.url);
          mergedSites.push({
            ...s,
            matchType: 'exact_image_page'
          });
        }
      }
    } catch {
      // Keep first-pass sites
    }
  }

  return {
    sectionTitles: first.sectionTitles,
    hasExactSizes: first.hasExactSizes,
    hasEntity: first.hasEntity,
    confidentMatch,
    entityTitle: first.entityTitle,
    entityDesc: first.entityDesc,
    tags: first.tags,
    sites: mergedSites
  };
}

const RESERVED_FB_SLUGS = new Set([
  'watch', 'reel', 'reels', 'share', 'sharer', 'photo', 'photos', 'video', 'videos',
  'story.php', 'permalink.php', 'groups', 'events', 'marketplace', 'gaming', 'login',
  'help', 'pages', 'hashtag', 'search', 'public', 'profile.php'
]);

const RESERVED_IG_SLUGS = new Set([
  'p', 'reel', 'reels', 'tv', 'stories', 'explore', 'accounts', 'direct', 'about', 'legal'
]);

function parseSocialCandidateFromUrl(rawUrl = '', title = '', description = '', matchType = 'exact_image_page') {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\.|^m\.|^mbasic\.|^mobile\./, '');
    const parts = u.pathname.split('/').filter(Boolean);

    // 1. Facebook
    if (host === 'facebook.com' || host === 'fb.com') {
      if (u.pathname === '/profile.php' && u.searchParams.get('id')) {
        const id = u.searchParams.get('id');
        return {
          platform: 'facebook',
          label: 'Facebook',
          handle: id,
          profileUrl: `https://www.facebook.com/profile.php?id=${id}`,
          sourceUrl: rawUrl,
          title,
          description,
          matchType
        };
      }
      if (parts[0] === 'people' && parts[1] && parts[2]) {
        return {
          platform: 'facebook',
          label: 'Facebook',
          handle: parts[1],
          profileUrl: `https://www.facebook.com/people/${parts[1]}/${parts[2]}`,
          sourceUrl: rawUrl,
          title,
          description,
          matchType
        };
      }
      if (parts[0] === 'pg' && parts[1]) {
        return {
          platform: 'facebook',
          label: 'Facebook',
          handle: parts[1],
          profileUrl: `https://www.facebook.com/${parts[1]}`,
          sourceUrl: rawUrl,
          title,
          description,
          matchType
        };
      }
      const NON_PROFILE_FB_SLUGS = new Set([
        'public', 'search', 'hashtag', 'login', 'help', 'marketplace', 'gaming', 'events', 'groups'
      ]);
      if (parts[0] && NON_PROFILE_FB_SLUGS.has(parts[0].toLowerCase())) {
        return null;
      }
      if (parts[0] && !RESERVED_FB_SLUGS.has(parts[0].toLowerCase())) {
        return {
          platform: 'facebook',
          label: 'Facebook',
          handle: parts[0],
          profileUrl: `https://www.facebook.com/${parts[0]}`,
          sourceUrl: rawUrl,
          title,
          description,
          matchType
        };
      }
      return {
        platform: 'facebook',
        label: 'Facebook Post',
        handle: '',
        profileUrl: rawUrl,
        sourceUrl: rawUrl,
        title,
        description,
        matchType
      };
    }

    // 2. Instagram
    if (host === 'instagram.com' || host === 'instagr.am') {
      if ((parts[0] === 'p' || parts[0] === 'reel' || parts[0] === 'reels' || parts[0] === 'tv') && parts[1]) {
        return {
          platform: 'instagram',
          label: 'Instagram',
          handle: parts[1],
          profileUrl: `https://www.instagram.com/${parts[0]}/${parts[1]}/`,
          sourceUrl: rawUrl,
          title,
          description,
          matchType
        };
      }
      if (parts[0] && !RESERVED_IG_SLUGS.has(parts[0].toLowerCase())) {
        return {
          platform: 'instagram',
          label: 'Instagram',
          handle: parts[0].replace(/^@/, ''),
          profileUrl: `https://www.instagram.com/${parts[0].replace(/^@/, '')}/`,
          sourceUrl: rawUrl,
          title,
          description,
          matchType
        };
      }
    }

    // 3. TikTok
    if (host === 'tiktok.com') {
      const atM = u.pathname.match(/^\/@([A-Za-z0-9._-]+)/);
      if (atM?.[1]) {
        return {
          platform: 'tiktok',
          label: 'TikTok',
          handle: atM[1],
          profileUrl: `https://www.tiktok.com/@${atM[1]}`,
          sourceUrl: rawUrl,
          title,
          description,
          matchType
        };
      }
    }

    // 4. YouTube
    if (host === 'youtube.com' || host === 'youtu.be') {
      if (u.pathname.startsWith('/@')) {
        const h = parts[0];
        return {
          platform: 'youtube',
          label: 'YouTube',
          handle: h,
          profileUrl: `https://www.youtube.com/${h}`,
          sourceUrl: rawUrl,
          title,
          description,
          matchType
        };
      }
      if ((parts[0] === 'channel' || parts[0] === 'c' || parts[0] === 'user') && parts[1]) {
        return {
          platform: 'youtube',
          label: 'YouTube',
          handle: parts[1],
          profileUrl: `https://www.youtube.com/${parts[0]}/${parts[1]}`,
          sourceUrl: rawUrl,
          title,
          description,
          matchType
        };
      }
    }

    // 5. X / Twitter
    if (host === 'x.com' || host === 'twitter.com') {
      const reserved = new Set(['search', 'explore', 'home', 'i', 'hashtag', 'intent', 'share']);
      if (parts[0] && !reserved.has(parts[0].toLowerCase())) {
        return {
          platform: 'x',
          label: 'X / Twitter',
          handle: parts[0].replace(/^@/, ''),
          profileUrl: `https://x.com/${parts[0].replace(/^@/, '')}`,
          sourceUrl: rawUrl,
          title,
          description,
          matchType
        };
      }
    }

    // 6. Threads
    if (host === 'threads.net' || host === 'threads.com') {
      const atM = u.pathname.match(/^\/@([A-Za-z0-9._-]+)/);
      if (atM?.[1]) {
        return {
          platform: 'threads',
          label: 'Threads',
          handle: atM[1],
          profileUrl: `https://www.threads.net/@${atM[1]}`,
          sourceUrl: rawUrl,
          title,
          description,
          matchType
        };
      }
    }

    // 7. LinkedIn / GitHub
    if (host === 'linkedin.com' && (parts[0] === 'in' || parts[0] === 'company') && parts[1]) {
      return {
        platform: 'linkedin',
        label: 'LinkedIn',
        handle: parts[1],
        profileUrl: `https://www.linkedin.com/${parts[0]}/${parts[1]}`,
        sourceUrl: rawUrl,
        title,
        description,
        matchType
      };
    }
    if (host === 'github.com' && parts[0]) {
      return {
        platform: 'github',
        label: 'GitHub',
        handle: parts[0],
        profileUrl: `https://github.com/${parts[0]}`,
        sourceUrl: rawUrl,
        title,
        description,
        matchType
      };
    }
  } catch {
    // Ignore invalid URL
  }
  return null;
}

const GENERIC_IMAGE_TAG_REGEX =
  /^(?:portrait|man|woman|girl|boy|person|people|celebrity|celebrities|actor|actress|singer|rapper|photo|photography|picture|wallpaper|avatar|instagram|facebook|tiktok|youtube|music|hd|image|black|white|blue|red|green|yellow|pink|purple|brown|blonde|brunette|dark|night|aesthetic|selfie|model|fashion|beauty|cute|style|hair|curly hair|long hair|short hair|black hair|brown hair|blue shirt|t-shirt|shirt|dress|smile|eyes|face|back|back view|behind|outdoor|indoor|art|anime|cartoon|illustration|drawing|meme|gif|sticker|logo|icon|symbol|emblem|png|jpg|pexels|unsplash|shutterstock)$/i;

function isGenericVisualDescriptor(text = '') {
  const clean = String(text || '').trim().toLowerCase();
  if (!clean || clean.length < 2) return true;
  if (GENERIC_IMAGE_TAG_REGEX.test(clean)) return true;
  if (
    /^(?:a|an|the|young|old|pretty|handsome|curly|straight|wavy|long|short|dark|light|blue|black|white|red|green|back|rear|front)\s+(?:man|woman|girl|boy|person|hair|shirt|dress|jacket|portrait|photo|view|picture)$/i.test(
      clean
    )
  ) {
    return true;
  }
  return false;
}

function cleanEntityTagText(tag = '') {
  return String(tag || '')
    .replace(/\b(?:logo|icon|png|jpg|hd|4k|wallpaper|avatar|profile picture|pfp|photo|images?|memes?)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractSocialSignalsFromOcr(ocrText = '') {
  const text = String(ocrText || '');
  const urls = [];
  const handles = [];
  if (!text.trim()) return { urls, handles };

  const seenUrl = new Set();
  for (const m of text.matchAll(
    /\b(?:https?:\/\/)?(?:www\.|m\.)?(?:facebook\.com|instagram\.com|tiktok\.com|youtube\.com|x\.com|twitter\.com|threads\.net)\/[^\s<>"')]+/gi
  )) {
    const raw = m[0].startsWith('http') ? m[0] : `https://${m[0]}`;
    const parsed = parseSocialCandidateFromUrl(raw, '', 'Detected in image text', 'ocr_handle');
    if (parsed && !seenUrl.has(parsed.profileUrl)) {
      seenUrl.add(parsed.profileUrl);
      urls.push(parsed);
    }
  }

  const seenHandle = new Set();
  const noiseHandles = new Set(['username', 'user', 'handle', 'mention', 'someone', 'everyone', 'here', 'instagram', 'facebook', 'tiktok', 'youtube']);
  for (const m of text.matchAll(/(?:^|[\s(|•,])@([A-Za-z0-9._]{3,30})\b/g)) {
    const h = m[1].replace(/[.,]+$/, '');
    const key = h.toLowerCase();
    if (h && !noiseHandles.has(key) && !seenHandle.has(key)) {
      seenHandle.add(key);
      handles.push(h);
    }
  }

  return { urls, handles, lowerText: text.toLowerCase() };
}

function determineVerifiedSubject({
  entityTitle = '',
  tags = [],
  sites = [],
  ocrHandles = [],
  hint = '',
  hasExactSizes = false,
  hasEntity = false
}) {
  if (hint && hint.trim().length >= 2) {
    return { detectedName: hint.trim(), source: 'user_hint' };
  }

  // 1. Verified entity from Yandex Knowledge Card (CbirObjectResponse-Title)
  if (hasEntity && entityTitle) {
    const isAsciiEntity = /^[A-Za-z0-9\s._'-]{2,55}$/.test(entityTitle);
    if (isAsciiEntity) {
      return { detectedName: entityTitle, source: 'verified_entity' };
    }
    // Yandex sometimes puts Cyrillic in CbirObjectResponse-Title even with lang=en,
    // while keeping the clean Latin name in CbirTags (e.g. "Томас Престон" -> "tom preston werner").
    const latinTags = tags
      .map((t) => cleanEntityTagText(t))
      .filter((t) => /^[A-Za-z0-9\s._'-]{3,50}$/.test(t) && !isGenericVisualDescriptor(t))
      .sort((a, b) => b.length - a.length);
    if (latinTags[0]) {
      return { detectedName: latinTags[0], source: 'verified_entity' };
    }
    return { detectedName: entityTitle, source: 'verified_entity' };
  }

  // 2. Exact visual match (`In other sizes` confirmed) -> accept non-generic proper tags or repeated site subjects
  if (hasExactSizes) {
    const specificTags = tags
      .map((t) => cleanEntityTagText(t))
      .filter((t) => /^[A-Za-z0-9\s._'-]{3,48}$/.test(t) && !isGenericVisualDescriptor(t));
    if (specificTags[0]) {
      // Collapse "mr. beast" / "mrbeast gaming" nicely if needed
      return { detectedName: specificTags[0], source: 'exact_image_match' };
    }

    // Require consensus across at least 2 exact matching site titles before inferring a subject
    const normalizedTitles = [];
    for (const s of sites.slice(0, 6)) {
      const t = String(s.title || '')
        .replace(/\s*[-–|•:]\s*(?:Wikipedia|YouTube|Instagram|Facebook|TikTok|IMDb|Fandom|Social Blade|Price, Chart).*$/i, '')
        .replace(/\([^)]*\)/g, '')
        .trim();
      if (t.length >= 3 && t.length <= 42 && !isGenericVisualDescriptor(t)) {
        normalizedTitles.push(t);
      }
    }
    for (let i = 0; i < normalizedTitles.length; i++) {
      const a = normalizedTitles[i].toLowerCase();
      const firstToken = a.split(/\s+/)[0];
      if (firstToken.length >= 3 && normalizedTitles.some((b, idx) => idx !== i && b.toLowerCase().includes(firstToken))) {
        return { detectedName: normalizedTitles[i], source: 'exact_image_match' };
      }
    }
  }

  // 3. Explicit @handle visible in image OCR
  if (ocrHandles.length > 0) {
    return { detectedName: `@${ocrHandles[0]}`, source: 'ocr_handle' };
  }

  return { detectedName: '', source: '' };
}

function getSignificantNameTokens(subject = '') {
  return String(subject || '')
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[^a-z0-9\s._-]/gi, ' ')
    .split(/[\s._-]+/)
    .filter((w) => w.length >= 3 && !new Set(['the', 'and', 'for', 'official', 'gaming', 'page']).has(w));
}

function doesCandidateMatchSubject(cand, subject = '') {
  const tokens = getSignificantNameTokens(subject);
  if (!tokens.length) return true;
  const hay = [
    cand.title,
    cand.handle,
    cand.profileUrl,
    cand.hydrated?.name,
    cand.hydrated?.handle
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  const joined = tokens.join('');
  if (joined.length >= 4 && hay.replace(/[^a-z0-9]/g, '').includes(joined)) {
    return true;
  }
  const matchedCount = tokens.filter((t) => hay.includes(t)).length;
  return tokens.length === 1 ? matchedCount >= 1 : matchedCount >= Math.min(2, tokens.length);
}

async function hydrateProfile(candidate) {
  const base = { ...candidate, hydrated: null };
  try {
    if (candidate.platform === 'facebook' && candidate.profileUrl && !RESERVED_FB_SLUGS.has(candidate.handle?.toLowerCase())) {
      const fb = await fetchFacebookProfileInfo(candidate.profileUrl);
      base.hydrated = {
        name: fb.name,
        handle: candidate.handle || fb.pageId || '',
        verified: Boolean(fb.verified),
        followers: fb.followers || '',
        bio: fb.description || '',
        category: fb.category || '',
        avatarUrl: fb.profilePicUrl || fb.coverPhotoUrl || '',
        profileUrl: fb.pageUrl || candidate.profileUrl
      };
    } else if (candidate.platform === 'instagram') {
      const ig = await fetchInstagramProfileInfo(candidate.profileUrl || candidate.handle);
      base.handle = ig.username || base.handle;
      base.profileUrl = ig.profileUrl || base.profileUrl;
      base.hydrated = {
        name: ig.fullName || ig.username,
        handle: `@${ig.username}`,
        verified: Boolean(ig.verified),
        followers: ig.followers !== null ? String(ig.followers) : '',
        bio: ig.bio || '',
        category: ig.category || '',
        avatarUrl: ig.avatarUrl || '',
        profileUrl: ig.profileUrl
      };
    } else if (candidate.platform === 'tiktok') {
      const tt = await fetchTikTokProfileInfo(candidate.profileUrl || candidate.handle);
      base.handle = tt.username || base.handle;
      base.profileUrl = tt.profileUrl || base.profileUrl;
      base.hydrated = {
        name: tt.nickname || tt.username,
        handle: `@${tt.username}`,
        verified: Boolean(tt.verified),
        followers: tt.followers !== null ? String(tt.followers) : '',
        bio: tt.bio || '',
        category: tt.privateAccount ? 'Private' : 'Public',
        avatarUrl: tt.avatarUrl || '',
        profileUrl: tt.profileUrl
      };
    } else if (candidate.platform === 'youtube' && !/watch\?v=/i.test(candidate.profileUrl)) {
      const yt = await fetchYouTubeChannelInfo(candidate.profileUrl);
      base.hydrated = {
        name: yt.title,
        handle: yt.handle || '',
        verified: Boolean(yt.verified),
        followers: yt.subscribers || '',
        bio: yt.description || '',
        category: yt.videos ? `${yt.videos} videos` : '',
        avatarUrl: yt.avatarUrl || '',
        profileUrl: yt.channelUrl || candidate.profileUrl
      };
    }
  } catch {
    // Non-fatal: keep base parsed link & snippet unless verification requires hydration
  }
  return base;
}

async function findSocialProfilesFromImage(imageBuffer, { mimetype = 'image/jpeg', hint = '', platformFilter = '' } = {}) {
  const [imageUrl, ocrInfo] = await Promise.all([
    uploadImageBufferTemp(imageBuffer, mimetype),
    analyzeImageBuffer(imageBuffer, mimetype, 'Extract any visible person name, brand, or social media @username handle.').catch(
      () => ({ visualCaption: '', ocrText: '' })
    )
  ]);

  const visual = await yandexReverseImageSearch(imageUrl);
  const directCandidates = [];
  const seenKey = new Set();

  const addCandidate = (cand) => {
    if (!cand?.profileUrl) return;
    const key = `${cand.platform}:${cand.profileUrl.toLowerCase().replace(/\/+$/, '')}`;
    if (seenKey.has(key)) return;
    seenKey.add(key);
    directCandidates.push(cand);
  };

  // 1. Only trust social URLs directly from Yandex when visual lookup confirmed an exact image / entity match
  if (visual.confidentMatch) {
    for (const site of visual.sites) {
      const parsed = parseSocialCandidateFromUrl(site.url, site.title, site.description, 'exact_image_page');
      if (parsed) addCandidate(parsed);
    }
  }

  // 2. Always honor explicit social links or @handles read directly from the image (screenshots)
  const ocrText = String(ocrInfo?.ocrText || '');
  const ocrSignals = extractSocialSignalsFromOcr(ocrText);
  for (const urlCand of ocrSignals.urls) {
    addCandidate(urlCand);
  }

  const subject = determineVerifiedSubject({
    entityTitle: visual.entityTitle,
    tags: visual.tags,
    sites: visual.confidentMatch ? visual.sites : [],
    ocrHandles: ocrSignals.handles,
    hint,
    hasExactSizes: visual.hasExactSizes,
    hasEntity: visual.hasEntity
  });
  const detectedName = subject.detectedName;
  const detectionSource = subject.source;

  // 3. If OCR detected an explicit @handle (e.g. from IG/TT/YT profile screenshot), look up & verify that handle directly
  if (ocrSignals.handles.length > 0) {
    const primaryHandle = ocrSignals.handles[0];
    const platTasks = [];
    if (!platformFilter || platformFilter === 'ig') {
      platTasks.push(
        hydrateProfile({
          platform: 'instagram',
          label: 'Instagram',
          handle: primaryHandle,
          profileUrl: `https://www.instagram.com/${primaryHandle}/`,
          sourceUrl: `https://www.instagram.com/${primaryHandle}/`,
          title: `@${primaryHandle}`,
          description: 'Handle detected from image',
          matchType: 'ocr_handle'
        })
      );
    }
    if (!platformFilter || platformFilter === 'tt') {
      platTasks.push(
        hydrateProfile({
          platform: 'tiktok',
          label: 'TikTok',
          handle: primaryHandle,
          profileUrl: `https://www.tiktok.com/@${primaryHandle}`,
          sourceUrl: `https://www.tiktok.com/@${primaryHandle}`,
          title: `@${primaryHandle}`,
          description: 'Handle detected from image',
          matchType: 'ocr_handle'
        })
      );
    }
    if (!platformFilter || platformFilter === 'yt') {
      platTasks.push(
        hydrateProfile({
          platform: 'youtube',
          label: 'YouTube',
          handle: `@${primaryHandle}`,
          profileUrl: `https://www.youtube.com/@${primaryHandle}`,
          sourceUrl: `https://www.youtube.com/@${primaryHandle}`,
          title: `@${primaryHandle}`,
          description: 'Handle detected from image',
          matchType: 'ocr_handle'
        })
      );
    }
    const ocrChecked = await Promise.all(platTasks);
    for (const c of ocrChecked) {
      if (c.hydrated?.name) {
        addCandidate(c);
      }
    }
  }

  // 4. Search Facebook / Instagram / TikTok ONLY when we have a VERIFIED subject (entity, exact match, hint, or OCR handle)
  const cleanSearchName = detectedName.replace(/^@/, '').trim();
  const hasFb = directCandidates.some((c) => c.platform === 'facebook');
  const hasIg = directCandidates.some((c) => c.platform === 'instagram');
  const hasTt = directCandidates.some((c) => c.platform === 'tiktok');

  if (cleanSearchName && (!hasFb || !hasIg || !hasTt || platformFilter)) {
    const searchTasks = [];
    if ((!hasFb && !platformFilter) || platformFilter === 'fb') {
      searchTasks.push(
        searchWebKeyless(`site:facebook.com "${cleanSearchName}"`, { maxResults: 3, includeYouTubeIfFew: false })
          .then((r) => ({ plat: 'facebook', results: r.results }))
          .catch(() => ({ plat: 'facebook', results: [] }))
      );
    }
    if ((!hasIg && !platformFilter) || platformFilter === 'ig') {
      searchTasks.push(
        searchWebKeyless(`site:instagram.com "${cleanSearchName}"`, { maxResults: 3, includeYouTubeIfFew: false })
          .then((r) => ({ plat: 'instagram', results: r.results }))
          .catch(() => ({ plat: 'instagram', results: [] }))
      );
    }
    if ((!hasTt && !platformFilter) || platformFilter === 'tt') {
      searchTasks.push(
        searchWebKeyless(`site:tiktok.com "${cleanSearchName}"`, { maxResults: 3, includeYouTubeIfFew: false })
          .then((r) => ({ plat: 'tiktok', results: r.results }))
          .catch(() => ({ plat: 'tiktok', results: [] }))
      );
    }

    const searchRes = await Promise.all(searchTasks);
    for (const block of searchRes) {
      for (const hit of block.results) {
        const parsed = parseSocialCandidateFromUrl(hit.url, hit.title, hit.snippet, 'entity_profile_search');
        if (parsed && doesCandidateMatchSubject(parsed, cleanSearchName)) {
          addCandidate(parsed);
          break;
        }
      }
    }
  }

  // Filter by requested platform if user typed `.imgprofile fb` or `.imgprofile ig`
  const filtered = platformFilter
    ? directCandidates.filter((c) => {
        if (platformFilter === 'fb') return c.platform === 'facebook';
        if (platformFilter === 'ig') return c.platform === 'instagram';
        if (platformFilter === 'tt') return c.platform === 'tiktok';
        if (platformFilter === 'yt') return c.platform === 'youtube';
        return true;
      })
    : directCandidates;

  const pool = filtered.length ? filtered : directCandidates;

  // Sort so subject-matching & OCR handles beat unrelated copycat channels within the same platform
  const rankedPool = [...pool].sort((a, b) => {
    const score = (c) => {
      let sc = 0;
      if (c.matchType === 'ocr_handle') sc += 6;
      if (cleanSearchName && doesCandidateMatchSubject(c, cleanSearchName)) sc += 4;
      if (c.matchType === 'exact_image_page') sc += 2;
      return sc;
    };
    return score(b) - score(a);
  });

  // Pick diverse top profiles across platforms (max 2 per platform so fan clones don't flood results)
  let topTargets = [];
  if (!platformFilter) {
    const pickedKeys = new Set();
    const platCount = {};
    const byPlatform = ['facebook', 'instagram', 'tiktok', 'youtube', 'x', 'threads', 'linkedin', 'github'];
    for (const plat of byPlatform) {
      const hit = rankedPool.find((c) => c.platform === plat);
      if (hit) {
        topTargets.push(hit);
        pickedKeys.add(hit.profileUrl);
        platCount[plat] = 1;
      }
    }
    for (const c of rankedPool) {
      if (topTargets.length >= 6) break;
      if (!pickedKeys.has(c.profileUrl) && (platCount[c.platform] || 0) < 2) {
        topTargets.push(c);
        pickedKeys.add(c.profileUrl);
        platCount[c.platform] = (platCount[c.platform] || 0) + 1;
      }
    }
    topTargets = topTargets.slice(0, 6);
  } else {
    topTargets = rankedPool.slice(0, 5);
  }

  const hydratedRaw = await Promise.all(topTargets.map((c) => (c.hydrated ? c : hydrateProfile(c))));

  // Verify entity-discovered profiles still match the verified subject after hydration
  const hydratedProfiles = hydratedRaw.filter((c) => {
    if (c.matchType !== 'entity_profile_search' || !cleanSearchName) return true;
    return doesCandidateMatchSubject(c, cleanSearchName);
  });

  const isConfident = Boolean(
    visual.confidentMatch || ocrSignals.urls.length > 0 || hydratedProfiles.length > 0 || Boolean(hint?.trim())
  );

  return {
    uploadedUrl: imageUrl,
    confidentMatch: isConfident,
    hasExactSizes: visual.hasExactSizes,
    hasEntity: visual.hasEntity,
    entityTitle: visual.entityTitle,
    entityDesc: visual.entityDesc,
    detectedName,
    detectionSource,
    tags: visual.confidentMatch ? visual.tags.slice(0, 6) : [],
    visualCaption: ocrInfo?.visualCaption || '',
    ocrText: ocrText.slice(0, 300),
    profiles: hydratedProfiles,
    allSites: visual.confidentMatch ? visual.sites.slice(0, 6) : []
  };
}

module.exports = {
  uploadImageBufferTemp,
  yandexReverseImageSearch,
  parseSocialCandidateFromUrl,
  findSocialProfilesFromImage
};
