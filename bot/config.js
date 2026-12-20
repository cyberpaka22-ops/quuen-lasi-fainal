'use strict';

const _lg = require('./lib/licenseGuard');
_lg.guardFile('bot/config.js');
_lg.registerSegment(0, '3248055f17236451', 0);

module.exports = {
  BOT_NAME: process.env.BOT_NAME || 'Queen Lasii Mini',
  OWNER_NUMBER: (process.env.BOT_OWNER_NUMBER || '').replace(/[^0-9]/g, ''),
  PREFIX: '.',
  BOT_MODE: 'public', // 'public' | 'private' | 'groups' | 'inbox'

  // Status Automation & Auto Reply
  AUTO_READ_STATUS: true,
  AUTO_REACT_STATUS: true,
  STATUS_REACT_EMOJIS: ['🖤', '🤍', '⚡', '▪'],
  AUTO_REPLY_STATUS: false,
  STATUS_REPLY_MESSAGE: 'Status viewed — {name}',
  STATUS_REPLY_COOLDOWN_MIN: 30,

  // Chat Behavior
  AUTO_READ_MESSAGES: false,
  AUTO_REACT: false,
  REACT_EMOJIS: ['🖤', '🤍', '⚡'],
  AUTO_TYPING: false,
  AUTO_RECORDING: false,

  // Protection & Group Events
  ANTI_CALL: false,
  ANTI_CALL_MESSAGE: 'Calls are not accepted by this automated assistant. Please send a text message.',
  ANTI_DELETE: false,
  WELCOME_ENABLED: true,

  // Nexa AI Assistant (Keyless + Optional GEMINI_API_KEY)
  AI_ENABLED: true,
  AI_PREFIXLESS_WAKE: true,
  AI_VOICE_WAKE: true,
  AI_PROVIDER: 'auto', // 'auto' | 'gemini' | 'claude' | 'llama'

  // Per-session disabled commands (isolated per bot)
  DISABLED_COMMANDS: []
};
