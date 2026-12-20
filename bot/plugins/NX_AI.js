'use strict';
require('../lib/licenseGuard').guardFile('bot/plugins/NX_AI.js');

const { cmd } = require('../command');
const { askScrapedAI, generateKeylessImage } = require('../lib/aiScraper');
const { extractHttpError } = require('../lib/mediaDelivery');

function parseAiArgs(rawText = '', defaultModel = 'gemini-2.5-flash') {
  let model = defaultModel;
  const tokens = String(rawText || '').trim().split(/\s+/).filter(Boolean);
  const kept = [];

  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (lower === '--pro' || lower === '-pro') {
      model = 'gemini-2.5-pro';
    } else if (lower === '--flash' || lower === '-flash') {
      model = 'gemini-2.5-flash';
    } else if (lower === '--3' || lower === '--gemini3' || lower === '--g3') {
      model = 'gemini-3-flash';
    } else if (lower === '--gpt' || lower === '--gpt5') {
      model = 'gpt-5';
    } else if (lower === '--gpt4o' || lower === '--4o') {
      model = 'gpt-4o-latest';
    } else if (lower === '--claude') {
      model = 'claude-sonnet-4';
    } else {
      kept.push(tok);
    }
  }

  return { model, prompt: kept.join(' ').trim() };
}

// ==================== 1. GEMINI / AI CHAT (.gemini / .ai / .ask) ====================
cmd(
  {
    pattern: 'gemini',
    alias: ['ai', 'ask', 'gem'],
    desc: '🤖 Ask Gemini 2.5 Flash / Gemini 3 / Pro via free web scraper (no API key).',
    category: 'ai',
    react: '🤖',
    filename: __filename
  },
  async (conn, mek, m, { prefix, q, quoted, reply }) => {
    try {
      const quotedText = (quoted?.body || quoted?.text || '').trim();
      const { model, prompt } = parseAiArgs(q, 'gemini-2.5-flash');
      const finalPrompt = prompt || (quotedText ? 'Explain and summarize this clearly:' : '');

      if (!finalPrompt) {
        return reply(
          `🤖 *KEYLESS GEMINI AI*\n\n` +
          `*Usage:* \`${prefix}gemini <question>\`\n` +
          `*Reply:* Quote any text + \`${prefix}gemini explain\`\n\n` +
          `*Free Models (No API Key):*\n` +
          `▪ Default: \`Gemini 2.5 Flash\`\n` +
          `▪ \`--3\` → Gemini 3 Flash\n` +
          `▪ \`--pro\` → Gemini 2.5 Pro\n` +
          `▪ \`--gpt\` → GPT-5\n` +
          `▪ \`--claude\` → Claude Sonnet 4`
        );
      }

      const result = await askScrapedAI(finalPrompt, { model, quotedText });
      const answer = String(result.text || '').slice(0, 3600);

      await reply(
        `╭─ 🤖 *QUEEN LASII MINI GEMINI*\n` +
        `│ ⚡ *Model:* ${result.modelLabel}\n` +
        `│ 🔓 *Mode:* Keyless Web Scrape\n` +
        `╰─────────────\n\n` +
        `${answer}`
      );
    } catch (err) {
      await reply(`⚠️ Gemini scrape error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 2. GPT-5 / CLAUDE SCRAPER (.gpt / .claude) ====================
cmd(
  {
    pattern: 'gpt',
    alias: ['gpt5', 'chatgpt', 'claude'],
    desc: '💬 Ask GPT-5 or Claude Sonnet 4 via free web scraper (no API key).',
    category: 'ai',
    react: '💬',
    filename: __filename
  },
  async (conn, mek, m, { command, prefix, q, quoted, reply }) => {
    try {
      const defaultModel = command === 'claude' ? 'claude-sonnet-4' : 'gpt-5';
      const quotedText = (quoted?.body || quoted?.text || '').trim();
      const { model, prompt } = parseAiArgs(q, defaultModel);
      const finalPrompt = prompt || (quotedText ? 'Explain and answer this:' : '');

      if (!finalPrompt) {
        return reply(
          `💬 *KEYLESS ${command === 'claude' ? 'CLAUDE' : 'GPT-5'}*\n\n` +
          `*Usage:* \`${prefix}${command} <question>\`\n` +
          `Example: \`${prefix}${command} Write a JavaScript debounce function\``
        );
      }

      const result = await askScrapedAI(finalPrompt, { model, quotedText });
      await reply(
        `╭─ 💬 *QUEEN LASII MINI AI*\n` +
        `│ ⚡ *Model:* ${result.modelLabel}\n` +
        `│ 🔓 *Mode:* Keyless Web Scrape\n` +
        `╰─────────────\n\n` +
        `${String(result.text || '').slice(0, 3600)}`
      );
    } catch (err) {
      await reply(`⚠️ AI scrape error: ${extractHttpError(err)}`);
    }
  }
);

// ==================== 3. KEYLESS AI IMAGE GENERATOR (.imagine) ====================
cmd(
  {
    pattern: 'imagine',
    alias: ['aiimg', 'genimg', 'art'],
    desc: '🎨 Generate AI images from text prompts with zero API keys.',
    category: 'ai',
    react: '🎨',
    filename: __filename
  },
  async (conn, mek, m, { from, prefix, q, reply }) => {
    try {
      const raw = String(q || '').trim();
      if (!raw) {
        return reply(
          `🎨 *KEYLESS AI IMAGE*\n\n` +
          `*Usage:* \`${prefix}imagine <prompt>\`\n` +
          `*Ratios:* add \`--wide\` (16:9) or \`--portrait\` (9:16)\n` +
          `Example: \`${prefix}imagine neon cyber samurai in Tokyo --wide\``
        );
      }

      let width = 768;
      let height = 768;
      if (/--wide\b/i.test(raw)) {
        width = 1024;
        height = 576;
      } else if (/--portrait\b/i.test(raw)) {
        width = 576;
        height = 1024;
      }
      const cleanPrompt = raw.replace(/--(wide|portrait|square)\b/gi, '').trim();
      if (!cleanPrompt) return reply(`🎨 Please provide a prompt after \`${prefix}imagine\`.`);

      const { buffer } = await generateKeylessImage(cleanPrompt, { width, height });
      await conn.sendMessage(
        from,
        {
          image: buffer,
          caption:
            `╭─ 🎨 *AI ART GENERATED*\n` +
            `│ 📐 *Size:* ${width}×${height}\n` +
            `│ 🔓 *Mode:* Keyless\n` +
            `╰─────────────\n` +
            `📝 ${cleanPrompt}`
        },
        { quoted: mek }
      );
    } catch (err) {
      await reply(`⚠️ Image generation error: ${extractHttpError(err)}`);
    }
  }
);
