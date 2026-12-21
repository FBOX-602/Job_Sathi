'use strict';

/**
 * Minimal Telegram Bot API helper.
 *
 * Telegram is the cheapest reliable channel for this project:
 *   - free, no domain/email verification, no SMTP configuration
 *   - works from a serverless function (one HTTPS POST, no SDK)
 *   - push reaches the phone instantly, so new circulars are seen quickly
 *
 * The token can come from two places:
 *   1. the admin dashboard (`/admin-teletalk.html` → সেটিংস কার্ড), stored in
 *      `teletalk_watch_settings` — no Vercel env / redeploy needed, or
 *   2. `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` env vars (legacy/quiet path).
 * The dashboard value wins when both exist, so a wrong env value can be fixed
 * without a redeploy. Anything missing simply disables the channel — the
 * watcher keeps recording findings so the dashboard still shows them.
 *
 * The token is never sent back to the browser: `describe()` only returns a mask.
 */

const API_BASE = 'https://api.telegram.org';

const TOKEN_PATTERN = /^\d{5,16}:[A-Za-z0-9_-]{30,}$/;
const CHAT_ID_PATTERN = /^(-?\d{4,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;

/**
 * Accepts the token exactly as BotFather shows it, but also tolerates the
 * copy/paste slips people actually make: surrounding quotes, spaces, a
 * "bot" prefix, or a pasted API URL.
 */
function normaliseBotToken(raw) {
  let token = String(raw ?? '').trim();
  if (!token) return { ok: false, token: '', reason: 'টোকেন খালি' };

  token = token.replace(/^["'`]+|["'`]+$/g, '').trim();
  // https://api.telegram.org/bot<TOKEN>/getUpdates
  const fromUrl = token.match(/api\.telegram\.org\/bot([^/\s?]+)/i);
  if (fromUrl) token = fromUrl[1];
  token = token.replace(/^bot(?=\d)/i, '').replace(/\s+/g, '');

  if (!TOKEN_PATTERN.test(token)) {
    return { ok: false, token: '', reason: 'টোকেনের ফরম্যাট ভুল (হবে যেমন 123456789:AAH...)। BotFather-এর মেসেজ থেকে আবার কপি করুন।' };
  }
  return { ok: true, token, reason: null };
}

function normaliseChatId(raw) {
  const value = String(raw ?? '').trim().replace(/^["'`]+|["'`]+$/g, '');
  if (!value) return { ok: false, chatId: '', reason: 'চ্যাট আইডি খালি' };
  if (!CHAT_ID_PATTERN.test(value)) {
    return { ok: false, chatId: '', reason: 'চ্যাট আইডি ভুল (নম্বর হবে যেমন 123456789, অথবা @channelname)।' };
  }
  return { ok: true, chatId: value, reason: null };
}

/** "123456789:AAH..._ab" -> "123456789:••••••_ab" — safe to show in the UI. */
function maskToken(token) {
  const value = String(token || '');
  if (!value) return '';
  const [id, secret = ''] = value.split(':');
  const tail = secret.slice(-4);
  return `${id}:••••••${tail}`;
}

function maskChatId(chatId) {
  const value = String(chatId || '');
  if (!value) return '';
  if (value.startsWith('@')) return value;
  if (value.length <= 4) return value;
  return `${'•'.repeat(Math.max(0, value.length - 4))}${value.slice(-4)}`;
}

async function telegramCall({ token, method, body, fetchImpl, timeoutMs = 12000 } = {}) {
  const request = fetchImpl || globalThis.fetch;
  if (typeof request !== 'function') return { ok: false, reason: 'network_unavailable', description: 'fetch পাওয়া যাচ্ছে না।' };

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const response = await request(`${API_BASE}/bot${String(token || '').trim()}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: controller ? controller.signal : undefined
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload?.ok === false) {
      return {
        ok: false,
        status: response.status,
        errorCode: payload?.error_code || response.status,
        reason: payload?.description || `HTTP ${response.status}`,
        description: payload?.description || `HTTP ${response.status}`,
        result: null
      };
    }
    return { ok: true, status: response.status, errorCode: null, reason: null, result: payload?.result ?? null };
  } catch (error) {
    const reason = error?.name === 'AbortError' ? 'timeout' : error?.message || 'network_error';
    return { ok: false, status: 0, errorCode: null, reason, description: reason, result: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Who is this token? Used by the dashboard "টোকেন যাচাই" step. */
async function getBotIdentity({ token, fetchImpl } = {}) {
  const call = await telegramCall({ token, method: 'getMe', body: {}, fetchImpl });
  if (!call.ok) {
    const hint = Number(call.errorCode) === 404 || /not found/i.test(call.reason || '')
      ? 'টোকেন ঠিক নেই — BotFather-এর দেওয়া পুরো টোকেনটা আবার কপি করুন (নতুন হলে পুরোনোটা বাতিল হয়ে থাকতে পারে)।'
      : Number(call.errorCode) === 401
        ? 'টোকেন বাতিল করা হয়েছে — BotFather থেকে নতুন টোকেন নিন (Revoke)।'
        : 'Telegram-এ পৌঁছানো যায়নি — কিছুক্ষণ পরে আবার চেষ্টা করুন।';
    return { ok: false, reason: call.reason, hint, bot: null };
  }
  return {
    ok: true,
    bot: {
      id: call.result?.id || null,
      username: call.result?.username || '',
      name: call.result?.first_name || ''
    },
    hint: null
  };
}

/**
 * Every chat that has ever messaged this bot. `getUpdates` is the only
 * key-free way to learn a chat id, and it is exactly the step people get
 * wrong, so the dashboard does it for them.
 */
async function listRecentChats({ token, fetchImpl, limit = 10 } = {}) {
  const call = await telegramCall({ token, method: 'getUpdates', body: { limit: 100, timeout: 0 }, fetchImpl });
  if (!call.ok) return { ok: false, reason: call.reason, errorCode: call.errorCode, chats: [] };

  const updates = Array.isArray(call.result) ? call.result : [];
  const chats = [];
  for (const update of updates) {
    const chat = update?.message?.chat || update?.channel_post?.chat || update?.edited_message?.chat;
    if (!chat || chat.id === undefined) continue;
    if (chats.some((item) => item.id === chat.id)) continue;
    chats.push({
      id: chat.id,
      type: chat.type || '',
      title: chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || '',
      username: chat.username || ''
    });
  }
  return { ok: true, reason: null, chats: chats.slice(0, limit), empty: chats.length === 0 };
}

async function sendTestMessage({ token, chatId, fetchImpl, text } = {}) {
  const body = {
    chat_id: String(chatId),
    text: text || '✅ <b>eApplyBD</b> — Telegram সংযোগ সফল হয়েছে। নতুন সরকারি সার্কুলার এলে এখানেই জানানো হবে।',
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };
  const call = await telegramCall({ token, method: 'sendMessage', body, fetchImpl });
  if (call.ok) return { ok: true, reason: null, messageId: call.result?.message_id || null };

  const description = String(call.reason || '');
  let hint = 'মেসেজ পাঠানো যায়নি।';
  if (/chat not found/i.test(description)) hint = 'চ্যাট আইডি ভুল — বটকে একবার মেসেজ পাঠিয়ে চ্যাট আইডি আবার নিন।';
  else if (/bot was blocked|blocked by the user/i.test(description)) hint = 'আপনি বটটিকে ব্লক করেছেন — Telegram-এ বট খুলে Unblock/Start চাপুন।';
  else if (/not found/i.test(description)) hint = 'টোকেন ঠিক নেই — BotFather থেকে আবার কপি করুন।';
  else if (/unauthorized/i.test(description)) hint = 'টোকেন বাতিল হয়েছে — BotFather থেকে নতুন টোকেন নিন।';
  return { ok: false, reason: description, hint };
}

function createTelegramNotifier({ token, chatId, logger, fetchImpl, timeoutMs = 12000, source = 'env' } = {}) {
  const normalised = normaliseBotToken(token);
  const target = normaliseChatId(chatId);
  const botToken = normalised.ok ? normalised.token : '';
  const targetChat = target.ok ? target.chatId : '';
  const request = fetchImpl || globalThis.fetch;
  const enabled = Boolean(botToken && targetChat && typeof request === 'function');

  async function send(message) {
    if (!enabled) return { ok: false, skipped: true, reason: 'telegram_not_configured' };
    if (!message) return { ok: false, skipped: true, reason: 'empty_message' };

    const call = await telegramCall({
      token: botToken,
      method: 'sendMessage',
      body: {
        chat_id: targetChat,
        text: String(message).slice(0, 4000),
        parse_mode: 'HTML',
        disable_web_page_preview: false
      },
      fetchImpl: request,
      timeoutMs
    });

    if (!call.ok) {
      logger?.warn?.('[telegram] send failed', { reason: call.reason });
      return { ok: false, reason: call.reason };
    }
    return { ok: true };
  }

  return {
    enabled,
    channel: 'telegram',
    source,
    send,
    describe() {
      return {
        channel: 'telegram',
        enabled,
        source,
        chatId: targetChat ? maskChatId(targetChat) : '',
        token: botToken ? maskToken(botToken) : '',
        reason: enabled
          ? null
          : !botToken
            ? `টোকেন ঠিক নেই${normalised.reason ? `: ${normalised.reason}` : ''}`
            : !targetChat
              ? `চ্যাট আইডি ঠিক নেই${target.reason ? `: ${target.reason}` : ''}`
              : 'fetch পাওয়া যাচ্ছে না'
      };
    }
  };
}

module.exports = {
  API_BASE,
  TOKEN_PATTERN,
  CHAT_ID_PATTERN,
  normaliseBotToken,
  normaliseChatId,
  maskToken,
  maskChatId,
  telegramCall,
  getBotIdentity,
  listRecentChats,
  sendTestMessage,
  createTelegramNotifier
};
