'use strict';
require('../lib/licenseGuard').guardFile('bot/plugins/NX_WEBTOOLS.js');

const dns = require('dns').promises;
const net = require('net');
const axios = require('axios');
const { cmd } = require('../command');
const { getBannerBuffer, buildOrderQuote, resolveMentionJid } = require('../lib/buttons');
const {
  DEFAULT_UA,
  httpAgent,
  httpsAgent,
  sanitizeFileName,
  formatBytes,
  extractHttpError
} = require('../lib/mediaDelivery');
const { searchWebKeyless } = require('../lib/webSearch');

function isPrivateIp(ip = '') {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    return false;
  }
  const lower = ip.toLowerCase();
  return lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80');
}

async function assertPublicHttpUrl(rawInput = '') {
  let str = String(rawInput || '').trim();
  if (!str) throw new Error('Provide a website URL');
  if (!/^https?:\/\//i.test(str)) str = `https://${str}`;

  const u = new URL(str);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are supported');
  }
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Private or local hostnames are blocked');
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Private IP addresses are blocked');
  } else {
    const records = await dns.lookup(host, { all: true }).catch(() => []);
    for (const r of records) {
      if (isPrivateIp(r.address)) throw new Error('Target resolves to a private network IP');
    }
  }
  return u.toString();
}

function decodeBingUrl(rawHref = '') {
  try {
    const clean = rawHref.replace(/&amp;/g, '&');
    const u = new URL(clean);
    const enc = u.searchParams.get('u');
    if (enc && enc.startsWith('a1')) {
      return Buffer.from(enc.slice(2), 'base64url').toString('utf8');
    }
    return clean;
  } catch {
    return rawHref;
  }
}

// ==================== 1. WEB SCREENSHOT ====================
cmd(
  {
    pattern: 'webss',
    alias: ['ss', 'screenshot'],
    desc: '📸 Capture a live desktop screenshot of any website (no API key).',
    category: 'web tools',
    react: '📸',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, q, quoted, runtimeSettings, reply } = ctx;
    const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
    try {
      const raw = (q || '').trim() || (quoted?.body || quoted?.text || '').trim();
      if (!raw) {
        return reply(`📸 *Usage:* \`${prefix}webss <url>\`\nExample: \`${prefix}webss https://github.com\``);
      }

      const targetUrl = await assertPublicHttpUrl(raw);
      const start = Date.now();
      let imageBuffer = null;
      let providerUsed = '';

      // Mirror 1: thum.io (fast PNG)
      try {
        const r1 = await axios.get(
          `https://image.thum.io/get/width/1280/crop/800/noanimate/${targetUrl}`,
          {
            responseType: 'arraybuffer',
            timeout: 18000,
            maxContentLength: 8 * 1024 * 1024,
            httpAgent,
            httpsAgent,
            headers: { 'User-Agent': DEFAULT_UA }
          }
        );
        if (String(r1.headers['content-type'] || '').startsWith('image/') && r1.data.byteLength > 2000) {
          imageBuffer = Buffer.from(r1.data);
          providerUsed = 'Thum.io HD';
        }
      } catch {
        // Fallback next
      }

      // Mirror 2: WordPress mShots
      if (!imageBuffer) {
        try {
          const r2 = await axios.get(
            `https://s0.wp.com/mshots/v1/${encodeURIComponent(targetUrl)}?w=1280&h=800`,
            {
              responseType: 'arraybuffer',
              timeout: 18000,
              maxContentLength: 8 * 1024 * 1024,
              httpAgent,
              httpsAgent,
              headers: { 'User-Agent': DEFAULT_UA }
            }
          );
          if (String(r2.headers['content-type'] || '').startsWith('image/') && r2.data.byteLength > 2000) {
            imageBuffer = Buffer.from(r2.data);
            providerUsed = 'mShots HD';
          }
        } catch {
          // Fallback next
        }
      }

      // Mirror 3: Microlink screenshot API
      if (!imageBuffer) {
        const r3 = await axios.get(
          `https://api.microlink.io/?url=${encodeURIComponent(targetUrl)}&screenshot=true&meta=false`,
          { timeout: 20000, httpAgent, httpsAgent }
        );
        const shotUrl = r3.data?.data?.screenshot?.url;
        if (shotUrl) {
          const imgRes = await axios.get(shotUrl, {
            responseType: 'arraybuffer',
            timeout: 15000,
            httpAgent,
            httpsAgent
          });
          imageBuffer = Buffer.from(imgRes.data);
          providerUsed = 'Microlink';
        }
      }

      if (!imageBuffer) {
        return reply('❌ Failed to capture website screenshot. Verify the URL is reachable.');
      }

      const elapsed = Date.now() - start;
      await conn.sendMessage(
        from,
        {
          image: imageBuffer,
          caption:
            `╭─ 📸 *WEB SCREENSHOT*\n` +
            `│ 🌐 *URL:* ${targetUrl}\n` +
            `│ ⚡ *Speed:* ${elapsed} ms\n` +
            `│ 🖥️ *Engine:* ${providerUsed}\n` +
            `╰─────────────\n` +
            `_${botName}_`
        },
        { quoted: mek }
      );
    } catch (err) {
      await reply(`⚠️ Screenshot error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 2. WEB SOURCE & INSPECTOR ====================
cmd(
  {
    pattern: 'websource',
    alias: ['source', 'viewsource', 'html'],
    desc: '📄 Inspect website metadata/headers and download full HTML source file.',
    category: 'web tools',
    react: '📄',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, q, quoted, runtimeSettings, reply } = ctx;
    const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
    try {
      const raw = (q || '').trim() || (quoted?.body || quoted?.text || '').trim();
      if (!raw) {
        return reply(`📄 *Usage:* \`${prefix}websource <url>\`\nExample: \`${prefix}websource https://example.com\``);
      }

      const targetUrl = await assertPublicHttpUrl(raw);
      const start = Date.now();
      const res = await axios.get(targetUrl, {
        responseType: 'text',
        timeout: 16000,
        maxContentLength: 5 * 1024 * 1024,
        httpAgent,
        httpsAgent,
        headers: {
          'User-Agent': DEFAULT_UA,
          Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8'
        },
        validateStatus: (s) => s >= 200 && s < 500
      });

      const elapsed = Date.now() - start;
      const html = typeof res.data === 'string' ? res.data : JSON.stringify(res.data, null, 2);
      const buf = Buffer.from(html, 'utf8');

      const titleM = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const descM =
        html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i);
      const scriptsCount = (html.match(/<script\b/gi) || []).length;
      const linksCount = (html.match(/<link\b/gi) || []).length;
      const host = new URL(targetUrl).hostname;
      const contentType = String(res.headers['content-type'] || 'text/html').split(';')[0];
      const serverHeader = res.headers.server || res.headers['x-powered-by'] || 'Hidden';

      const caption =
        `╭─ 📄 *WEB SOURCE*\n` +
        `│ 🌐 *Host:* ${host}\n` +
        `│ 🚦 *Status:* HTTP ${res.status}\n` +
        `│ ⚡ *Latency:* ${elapsed} ms\n` +
        `│ 📦 *Size:* ${formatBytes(buf.length)}\n` +
        `│ 🖥️ *Server:* ${serverHeader}\n` +
        `│ 🧩 *Tags:* ${scriptsCount} scripts · ${linksCount} links\n` +
        `╰─────────────\n` +
        (titleM ? `\n📌 *Title:* ${titleM[1].replace(/\s+/g, ' ').trim().slice(0, 120)}` : '') +
        (descM ? `\n📝 *Desc:* ${descM[1].trim().slice(0, 160)}` : '') +
        `\n_${botName}_`;

      const ext = contentType.includes('json') ? 'json' : 'html';
      await conn.sendMessage(
        from,
        {
          document: buf,
          mimetype: contentType.includes('json') ? 'application/json' : 'text/html',
          fileName: `${sanitizeFileName(host)}_source.${ext}`,
          caption
        },
        { quoted: mek }
      );
    } catch (err) {
      await reply(`⚠️ Source fetch error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 3. WEB SEARCH (BING + DDG) ====================
cmd(
  {
    pattern: 'google',
    alias: ['search', 'gsearch', 'websearch'],
    desc: '🔎 Search the web cleanly with zero API keys.',
    category: 'search',
    react: '🔎',
    filename: __filename
  },
  async (conn, mek, m, ctx) => {
    const { from, prefix, q, pushname, sender, senderNumber, isMe, runtimeSettings, reply } = ctx;
    try {
      const query = (q || '').trim();
      if (!query) {
        return reply(`🔎 *Usage:* \`${prefix}google <search query>\``);
      }

      const { instant, results } = await searchWebKeyless(query, { maxResults: 8, includeYouTubeIfFew: true });
      if (!results.length && !instant) {
        return reply(`❌ No web results found for *${query}*.`);
      }

      const botName = runtimeSettings.BOT_NAME || 'Queen Lasii Mini';
      const mentionJid = resolveMentionJid(from, sender, conn, isMe);
      const mentionTag = mentionJid ? mentionJid.split('@')[0] : senderNumber;
      const orderQuote = buildOrderQuote({ botName, mentionTag, displayName: pushname, statusLabel: 'Web Search', messageId: mek?.key?.id });

      const formatted = results
        .map(
          (r, i) =>
            `*${i + 1}.* 🌐 *${r.title}*\n` +
            (r.snippet ? `   _${r.snippet.slice(0, 120)}_\n` : '') +
            `   🔗 ${r.url}`
        )
        .join('\n\n');

      const text =
        `╭─ 🔎 *WEB SEARCH*\n` +
        `│ 👤 *User:* @${mentionTag}\n` +
        `│ 🏷️ *Query:* ${query}\n` +
        `│ 📊 *Results:* ${results.length}\n` +
        `╰─────────────\n\n` +
        (instant ? `💡 *Quick Summary:*\n${instant.slice(0, 280)}\n\n` : '') +
        `${formatted}`;

      const rows = results.slice(0, 6).map((r, i) => ({
        header: `WEB #${i + 1}`,
        title: `📸 Screenshot: ${r.title.slice(0, 48)}`,
        description: r.url.slice(0, 64),
        id: `${prefix}webss ${r.url}`
      }));

      if (rows.length > 0) {
        await conn.sendList(
          from,
          {
            title: `✨ ${botName} · WEB SEARCH`,
            text,
            footer: `👇 Select a link to capture its live screenshot`,
            buttonText: '📸 Inspect Site',
            image: getBannerBuffer(),
            mentions: mentionJid ? [mentionJid] : [],
            sections: [{ title: '🌐 Top Results', rows }]
          },
          orderQuote
        );
      } else {
        await conn.sendMessage(
          from,
          { text, ...(mentionJid ? { mentions: [mentionJid] } : {}) },
          { quoted: orderQuote }
        );
      }
    } catch (err) {
      await reply(`⚠️ Web search error: ${extractHttpError(err)}`);
    }
  }
);
