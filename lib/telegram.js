'use strict';

/**
 * Minimal Telegram Bot API sender.
 *
 * Telegram is the cheapest reliable channel for this project:
 *   - free, no domain/email verification, no SMTP configuration
 *   - works from a serverless function (one HTTPS POST, no SDK)
 *   - push reaches the phone instantly, so new circulars are seen quickly
 *
 * Setup (2 minutes, no coding):
 *   1. Telegram-এ @BotFather কে /newbot দিয়ে একটা বট বানান → টোকেন কপি করুন
 *   2. নিজের বটকে একটা মেসেজ পাঠান (Start চাপুন)
 *   3. https://api.telegram.org/bot<TOKEN>/getUpdates খুলে "chat":{"id":...} কপি করুন
 *   4. Vercel-এ TELEGRAM_BOT_TOKEN আর TELEGRAM_CHAT_ID সেট করুন
 * Anything missing simply disables the channel — the watcher keeps recording
 * findings so the admin dashboard still shows them.
 */

const API_BASE = 'https://api.telegram.org';

function createTelegramNotifier({ token, chatId, logger, fetchImpl, timeoutMs = 12000 } = {}) {
  const botToken = String(token || '').trim();
  const targetChat = String(chatId || '').trim();
  const request = fetchImpl || globalThis.fetch;
  const enabled = Boolean(botToken && targetChat && typeof request === 'function');

  async function send(message) {
    if (!enabled) return { ok: false, skipped: true, reason: 'telegram_not_configured' };
    if (!message) return { ok: false, skipped: true, reason: 'empty_message' };

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
      const response = await request(`${API_BASE}/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: targetChat,
          text: String(message).slice(0, 4000),
          parse_mode: 'HTML',
          disable_web_page_preview: false
        }),
        signal: controller ? controller.signal : undefined
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload?.ok === false) {
        const reason = payload?.description || `HTTP ${response.status}`;
        logger?.warn?.('[telegram] send failed', { reason });
        return { ok: false, reason };
      }
      return { ok: true };
    } catch (error) {
      const reason = error?.name === 'AbortError' ? 'timeout' : error?.message || 'network_error';
      logger?.warn?.('[telegram] send threw', { reason });
      return { ok: false, reason };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    enabled,
    channel: 'telegram',
    send,
    describe() {
      return {
        channel: 'telegram',
        enabled,
        reason: enabled ? null : 'TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID missing'
      };
    }
  };
}

module.exports = { createTelegramNotifier, API_BASE };
