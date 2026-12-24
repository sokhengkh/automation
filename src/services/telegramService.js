import { config } from '../config.js';
import {
  formatMonthLabelKhmer,
  getCurrentMonthKey,
  getCurrentPayCycleKey,
  getNextWaterBillMonth,
  getPayCycleRange,
  getTodayDateString,
} from '../utils/dateUtils.js';
import {
  formatMoney,
  isWaterBillTransaction,
  summarizeTransactions,
} from '../utils/financeUtils.js';
import { buildMonthlyExcelBuffer } from './excelService.js';
import { geminiService } from './geminiService.js';
import { sheetsService } from './sheetsService.js';
import { storageService } from './storageService.js';

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const IMAGE_EXT_TO_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
};

const AUDIO_EXT_TO_MIME = {
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
};

function inferImageMimeFromPath(fileNameOrPath = '', fallback = '') {
  const lower = String(fileNameOrPath || '').trim().toLowerCase();
  for (const [ext, mime] of Object.entries(IMAGE_EXT_TO_MIME)) {
    if (lower.endsWith(ext)) return mime;
  }
  return fallback;
}

function inferAudioMimeFromPath(fileNameOrPath = '', fallback = '') {
  const lower = String(fileNameOrPath || '').trim().toLowerCase();
  for (const [ext, mime] of Object.entries(AUDIO_EXT_TO_MIME)) {
    if (lower.endsWith(ext)) return mime;
  }
  return fallback;
}

export function detectDocumentImageMime(doc) {
  if (!doc) return '';
  const rawMime = String(doc.mime_type || '').trim().toLowerCase();
  if (rawMime.startsWith('image/')) return rawMime;
  return inferImageMimeFromPath(doc.file_name, '');
}

export function detectSupportedDocumentMedia(doc) {
  if (!doc) return null;
  const imgMime = detectDocumentImageMime(doc);
  if (imgMime) {
    return { mimeType: imgMime, messageType: 'photo_document' };
  }
  const rawMime = String(doc.mime_type || '').trim().toLowerCase();
  const lowerName = String(doc.file_name || '').trim().toLowerCase();
  if (rawMime === 'application/pdf' || lowerName.endsWith('.pdf')) {
    return { mimeType: 'application/pdf', messageType: 'pdf_document' };
  }
  if (rawMime.startsWith('audio/')) {
    return { mimeType: rawMime, messageType: 'voice_document' };
  }
  const audioMime = inferAudioMimeFromPath(lowerName, '');
  if (audioMime) {
    return { mimeType: audioMime, messageType: 'voice_document' };
  }
  return null;
}

function isTransientNetworkError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    err?.name === 'AbortError' ||
    err?.name === 'TimeoutError' ||
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('aborted') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('socket')
  );
}

export class TelegramService {
  constructor() {
    this.token = config.telegram.botToken;
    this.mode = 'idle'; // 'webhook' | 'polling' | 'idle'
    this.webhookUrl = '';
    this.pollingActive = false;
    this.pollingOffset = 0;
    this.botInfo = null;
    this._seenUpdateIds = new Map();
    this._updateQueue = Promise.resolve();
    this._inFlightManualReports = new Set();
    this._recentManualReports = new Map();
    this._postBootTimer = null;
    this._watchdogTimer = null;
    this._recoveryPromise = null;
    this._lastObservedPendingCount = 0;
    this.lastWebhookCheckAt = null;
    this.recoveredUpdatesCount = 0;
  }

  _clearPostBootTimer() {
    if (this._postBootTimer) {
      clearTimeout(this._postBootTimer);
      this._postBootTimer = null;
    }
  }

  _clearWatchdogTimer() {
    if (this._watchdogTimer) {
      clearInterval(this._watchdogTimer);
      this._watchdogTimer = null;
    }
  }

  isDuplicateUpdate(update) {
    const updateId = update?.update_id;
    if (updateId === undefined || updateId === null) return false;
    const key = String(updateId);
    if (this._seenUpdateIds.has(key)) {
      return true;
    }
    this._seenUpdateIds.set(key, Date.now());
    if (this._seenUpdateIds.size > 1000) {
      const oldestKey = this._seenUpdateIds.keys().next().value;
      this._seenUpdateIds.delete(oldestKey);
    }
    return false;
  }

  enqueueUpdate(update) {
    const task = this._updateQueue.then(
      () => this.handleUpdate(update),
      () => this.handleUpdate(update)
    );
    this._updateQueue = task.catch((err) => {
      console.error('[TelegramQueueError]', err);
    });
    return task;
  }

  async waitForIdle() {
    await this._updateQueue;
  }

  isConfigured() {
    return Boolean(this.token);
  }

  async apiCall(method, body = null) {
    if (!this.token) throw new Error('TELEGRAM_BOT_TOKEN missing');
    const url = `https://api.telegram.org/bot${this.token}/${method}`;
    const longPollSec = method === 'getUpdates' ? Number(body?.timeout || 0) : 0;
    const timeoutMs = Math.max(25000, (longPollSec + 20) * 1000);
    const maxAttempts = 3;
    let lastErr;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const options = body
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(timeoutMs),
            }
          : {
              method: 'GET',
              signal: AbortSignal.timeout(timeoutMs),
            };

        const res = await fetch(url, options);
        const rawText = await res.text();
        let data = null;
        try {
          data = JSON.parse(rawText);
        } catch {
          if (res.status >= 500 && attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 400 * attempt));
            continue;
          }
          throw new Error(`Telegram API ${method} returned non-JSON (${res.status})`);
        }

        if (!data.ok) {
          const code = Number(data.error_code || res.status || 0);
          if (code === 429 && attempt < maxAttempts) {
            const retryAfterMs = Math.min(5000, (Number(data?.parameters?.retry_after) || 1) * 1000);
            await new Promise((r) => setTimeout(r, retryAfterMs));
            continue;
          }
          if (code >= 500 && attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 400 * attempt));
            continue;
          }
          throw new Error(`Telegram API ${method} failed: ${data.description || res.status}`);
        }
        return data.result;
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts && isTransientNetworkError(err)) {
          await new Promise((r) => setTimeout(r, 400 * attempt));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  async sendMessage(chatId, htmlText, extra = {}) {
    return this.apiCall('sendMessage', {
      chat_id: chatId,
      text: htmlText,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...extra,
    });
  }

  async editMessageText(chatId, messageId, htmlText, extra = {}) {
    return this.apiCall('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: htmlText,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...extra,
    });
  }

  async answerCallbackQuery(callbackQueryId, text = '') {
    try {
      await this.apiCall('answerCallbackQuery', {
        callback_query_id: callbackQueryId,
        text,
      });
    } catch {
      // Ignore expired callback query warnings
    }
  }

  async sendChatAction(chatId, action = 'typing') {
    try {
      await this.apiCall('sendChatAction', { chat_id: chatId, action });
    } catch {
      // Ignore typing indicator errors
    }
  }

  async sendDocument(chatId, buffer, filename, caption = '') {
    if (!this.token) throw new Error('TELEGRAM_BOT_TOKEN missing');
    const maxAttempts = 2;
    let lastErr;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const form = new FormData();
        form.append('chat_id', String(chatId));
        if (caption) {
          form.append('caption', caption);
          form.append('parse_mode', 'HTML');
        }
        const blob = new Blob([buffer], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        });
        form.append('document', blob, filename);

        const res = await fetch(`https://api.telegram.org/bot${this.token}/sendDocument`, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(45000),
        });
        const data = await res.json();
        if (!data.ok) {
          const code = Number(data.error_code || res.status || 0);
          if ((code === 429 || code >= 500) && attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 1000 * attempt));
            continue;
          }
          throw new Error(`Telegram sendDocument failed: ${data.description || res.status}`);
        }
        return data.result;
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts && isTransientNetworkError(err)) {
          await new Promise((r) => setTimeout(r, 800 * attempt));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  async downloadFile(fileId) {
    const fileInfo = await this.apiCall('getFile', { file_id: fileId });
    const filePath = fileInfo.file_path;
    const maxAttempts = 3;
    let lastErr;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const res = await fetch(`https://api.telegram.org/file/bot${this.token}/${filePath}`, {
          signal: AbortSignal.timeout(30000),
        });
        if (!res.ok) {
          if (res.status >= 500 && attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 400 * attempt));
            continue;
          }
          throw new Error(`Failed to download Telegram file (${res.status})`);
        }
        const arrayBuffer = await res.arrayBuffer();
        return {
          buffer: Buffer.from(arrayBuffer),
          filePath,
        };
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts && isTransientNetworkError(err)) {
          await new Promise((r) => setTimeout(r, 400 * attempt));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  async isChatAllowed(chatId) {
    const id = String(chatId);
    if (config.telegram.allowedChatIds.length > 0) {
      return config.telegram.allowedChatIds.includes(id);
    }
    // Auto-remember active chat ID as owner when allowed list isn't locked
    await storageService.registerOwnerChatId(id);
    return true;
  }

  async getTargetReportChatIds() {
    if (config.telegram.allowedChatIds.length > 0) {
      return [...new Set(config.telegram.allowedChatIds.map(String))];
    }
    const state = await storageService.getState();
    return [...new Set((state.ownerChatIds || []).map(String))];
  }

  async sendMonthlyReportToChat(
    chatId,
    monthKey = getCurrentPayCycleKey(new Date(), config.timezone, config.schedule.cycleStartDay)
  ) {
    const range = getPayCycleRange(
      monthKey,
      config.schedule.cycleStartDay,
      config.schedule.day
    );
    const { transactions, source } = range
      ? await sheetsService.getTransactionsForDateRange(range.startDate, range.endDate)
      : await sheetsService.getTransactionsForMonth(monthKey);

    const periodLabel = range
      ? `${formatMonthLabelKhmer(monthKey)} [${range.startDate} → ${range.endDate}]`
      : formatMonthLabelKhmer(monthKey);

    const { buffer, summary, filename } = await buildMonthlyExcelBuffer(transactions, {
      monthKey,
      periodLabel,
      timezone: config.timezone,
    });

    const caption = [
      `📊 <b>របាយការណ៍ចំណូល-ចំណាយប្រចាំខែ ${escapeHtml(formatMonthLabelKhmer(monthKey))}</b>`,
      range ? `📅 វដ្ត: <b>${escapeHtml(range.startDate)}</b> ដល់ <b>${escapeHtml(range.endDate)}</b>` : null,
      `- ប្រតិបត្តិការសរុប: <b>${summary.count}</b>`,
      `- ចំណូល USD: <b>${escapeHtml(formatMoney(summary.totals.USD.income, '$'))}</b> | ចំណាយ: <b>${escapeHtml(formatMoney(summary.totals.USD.expense, '$'))}</b>`,
      `- សមតុល្យ USD: <b>${escapeHtml(formatMoney(summary.totals.USD.net, '$'))}</b>`,
      `- ចំណូល KHR: <b>${escapeHtml(formatMoney(summary.totals.KHR.income, '៛'))}</b> | ចំណាយ: <b>${escapeHtml(formatMoney(summary.totals.KHR.expense, '៛'))}</b>`,
      `- សមតុល្យ KHR: <b>${escapeHtml(formatMoney(summary.totals.KHR.net, '៛'))}</b>`,
      `📁 មាន ២ Sheets: <i>Summary (សរុប)</i> និង <i>Transactions (លម្អិត)</i>`,
      `<i>ប្រភពទិន្នន័យ: ${escapeHtml(source)}</i>`,
    ]
      .filter(Boolean)
      .join('\n');

    await this.sendDocument(chatId, buffer, filename, caption);
    return { filename, count: summary.count, summary };
  }

  async sendWaterBillReminderToChat(chatId, monthKey = getCurrentMonthKey(config.timezone)) {
    const msg = [
      `💧 <b>រំលឹកបង់វិក្កយបត្រទឹក (${escapeHtml(formatMonthLabelKhmer(monthKey))})</b>`,
      ``,
      `ដល់វដ្តបង់វិក្កយបត្រទឹកហើយ (រៀងរាល់ ២ ខែម្តង · ថ្ងៃទី 16–18)។`,
      `ពេលបង់រួច សូមផ្ញើរូបវិក្កយបត្រ ឬកត់ចំណាយថ្លៃទឹកចូលទីនេះ ប្រព័ន្ធនឹងឈប់រំលឹកដោយស្វ័យប្រវត្តិ។`,
    ].join('\n');

    await this.sendMessage(chatId, msg);
  }

  async sendWaterBillStatusToChat(chatId) {
    const wbCfg = config.reminders.waterBill;
    const anchorMonth = wbCfg.anchorMonth;
    const nextMonth = getNextWaterBillMonth(new Date(), config.timezone, anchorMonth, wbCfg.endDay);
    const currentMonth = getCurrentMonthKey(config.timezone);
    const { transactions } = await sheetsService.getTransactionsForMonth(currentMonth);
    const paidThisMonth = transactions.some(isWaterBillTransaction);
    const hh = String(wbCfg.hour).padStart(2, '0');
    const mm = String(wbCfg.minute).padStart(2, '0');

    const msg = [
      `💧 <b>ការរំលឹកបង់វិក្កយបត្រទឹកស្វ័យប្រវត្តិ (២ ខែម្តង)</b>`,
      `- ថ្ងៃរំលឹក: <b>ថ្ងៃទី ${wbCfg.startDay} ដល់ ${wbCfg.endDay}</b> (ម៉ោង ${hh}:${mm})`,
      `- ខែរំលឹកបន្ទាប់: <b>${escapeHtml(formatMonthLabelKhmer(nextMonth))}</b>`,
      `- ស្ថានភាពខែនេះ: ${paidThisMonth ? '✅ បានបង់រួចហើយ' : '⏳ រំលឹកស្វ័យប្រវត្តិតាមវដ្ត'}`,
    ].join('\n');

    await this.sendMessage(chatId, msg);
  }

  async handleCommand(chatId, text) {
    const [cmdRaw, argRaw] = text.trim().split(/\s+/, 2);
    const cmd = cmdRaw.toLowerCase().split('@')[0];

    if (cmd === '/start' || cmd === '/help') {
      await storageService.registerOwnerChatId(chatId);
      const replyMarkup = {
        keyboard: [
          [{ text: '/summary' }, { text: '/report' }],
        ],
        resize_keyboard: true,
      };

      const msg = [
        `សួស្តី! 🤖 <b>ជំនួយការកត់ត្រាចំណូល-ចំណាយ AI</b>`,
        ``,
        `អ្នកអាចផ្ញើមកខ្ញុំបានគ្រប់ទម្រង់:`,
        `1️⃣ <b>សារអក្សរ (ខ្មែរ/អង់គ្លេស):</b> ឧ. <i>"កាហ្វេ Amazon 2.5$ ABA នៅ BKK1"</i> ឬ <i>"ទទួលប្រាក់ខែ 800$ ACLEDA"</i>`,
        `2️⃣ <b>សារសំឡេង (Voice):</b> និយាយប្រាប់ចំណូល ឬ ចំណាយជាភាសាខ្មែរ/អង់គ្លេស`,
        `3️⃣ <b>រូបភាពវិក្កយបត្រ (Receipt Photo):</b> ថតរូបវិក្កយបត្រ ឬ Screenshot ផ្ទេរប្រាក់ ABA/ACLEDA`,
        `4️⃣ <b>ទីតាំង (Location):</b> AI ចាប់យកឈ្មោះហាង អ្នកទទួល ឬទីកន្លែងដោយស្វ័យប្រវត្តិពីសារ សំឡេង និងវិក្កយបត្រ`,
        ``,
        `<b>ពាក្យបញ្ជាសំខាន់ៗ:</b>`,
        `- /summary : មើលសង្ខេបថ្ងៃនេះ និងវដ្តប្រាក់ខែ (${config.schedule.cycleStartDay}→${config.schedule.day})`,
        `- /report : ទាញយក File Excel វដ្តប្រាក់ខែបច្ចុប្បន្ន (${config.schedule.cycleStartDay}→${config.schedule.day})`,
        `- /report 2026-12 : ទាញយក Excel វដ្តជាក់លាក់ (2026-11-28 → 2026-12-27)`,
        `- /undo : លុបកំណត់ត្រាចុងក្រោយ`,
        `- /sync : រុញទិន្នន័យដែលមិនទាន់ចូល Google Sheet`,
        `- /myid : មើល Chat ID របស់អ្នក (<code>${escapeHtml(chatId)}</code>)`,
      ].join('\n');

      await this.sendMessage(chatId, msg, { reply_markup: replyMarkup });
      return;
    }

    if (cmd === '/myid') {
      await this.sendMessage(chatId, `🆔 Chat ID របស់អ្នកគឺ៖ <code>${escapeHtml(chatId)}</code>`);
      return;
    }

    if (cmd === '/location') {
      await this.sendMessage(
        chatId,
        'សូមចុចប៊ូតុង <b>"📍 Share Location (ចែករំលែកទីតាំង)"</b> ឬផ្ញើ Location pin ពី Telegram (📎 → Location)។',
        {
          reply_markup: {
            keyboard: [[{ text: '📍 Share Location (ចែករំលែកទីតាំង)', request_location: true }]],
            resize_keyboard: true,
          },
        }
      );
      return;
    }

    if (cmd === '/summary' || cmd === '/today') {
      const cycleKey = getCurrentPayCycleKey(
        new Date(),
        config.timezone,
        config.schedule.cycleStartDay
      );
      const range = getPayCycleRange(cycleKey, config.schedule.cycleStartDay, config.schedule.day);
      const todayKey = getTodayDateString(config.timezone);
      const { transactions } = await sheetsService.getTransactionsForDateRange(
        range.startDate,
        range.endDate
      );
      const monthSum = summarizeTransactions(transactions);
      const todayTxs = transactions.filter((t) => String(t.date || '').startsWith(todayKey));
      const todaySum = summarizeTransactions(todayTxs);

      const msg = [
        `📈 <b>សង្ខេបចំណូល-ចំណាយ</b>`,
        ``,
        `<b>📅 ថ្ងៃនេះ (${escapeHtml(todayKey)}) (${todaySum.count} ប្រតិបត្តិការ):</b>`,
        `- USD ($): ចំណូល <b>${escapeHtml(formatMoney(todaySum.totals.USD.income, '$'))}</b> | ចំណាយ <b>${escapeHtml(formatMoney(todaySum.totals.USD.expense, '$'))}</b>`,
        `- KHR (៛): ចំណូល <b>${escapeHtml(formatMoney(todaySum.totals.KHR.income, '៛'))}</b> | ចំណាយ <b>${escapeHtml(formatMoney(todaySum.totals.KHR.expense, '៛'))}</b>`,
        ``,
        `<b>🗓 វដ្តប្រាក់ខែ (${escapeHtml(range.startDate)} → ${escapeHtml(range.endDate)}) (${monthSum.count} ប្រតិបត្តិការ):</b>`,
        `- USD ($): ចំណូល <b>${escapeHtml(formatMoney(monthSum.totals.USD.income, '$'))}</b> | ចំណាយ <b>${escapeHtml(formatMoney(monthSum.totals.USD.expense, '$'))}</b> | សល់ <b>${escapeHtml(formatMoney(monthSum.totals.USD.net, '$'))}</b>`,
        `- KHR (៛): ចំណូល <b>${escapeHtml(formatMoney(monthSum.totals.KHR.income, '៛'))}</b> | ចំណាយ <b>${escapeHtml(formatMoney(monthSum.totals.KHR.expense, '៛'))}</b> | សល់ <b>${escapeHtml(formatMoney(monthSum.totals.KHR.net, '៛'))}</b>`,
      ].join('\n');

      await this.sendMessage(chatId, msg);
      return;
    }

    if (cmd === '/report') {
      const monthKey = /^\d{4}-\d{2}$/.test(argRaw || '')
        ? argRaw
        : getCurrentPayCycleKey(new Date(), config.timezone, config.schedule.cycleStartDay);
      const reportKey = `${chatId}:${monthKey}`;
      const lastSentAt = this._recentManualReports.get(reportKey) || 0;
      if (this._inFlightManualReports.has(reportKey) || Date.now() - lastSentAt < 8000) {
        return;
      }
      this._inFlightManualReports.add(reportKey);
      try {
        await this.sendChatAction(chatId, 'upload_document');
        await this.sendMonthlyReportToChat(chatId, monthKey);
        this._recentManualReports.set(reportKey, Date.now());
      } finally {
        this._inFlightManualReports.delete(reportKey);
      }
      return;
    }

    if (cmd === '/undo') {
      const removed = await storageService.removeLastTransactionForChat(chatId);
      if (!removed) {
        await this.sendMessage(chatId, 'មិនមានកំណត់ត្រាសម្រាប់លុបទេ។');
        return;
      }
      let sheetNote = '';
      if (removed.syncedToSheet) {
        const res = await sheetsService.deleteLastRowFromSheet();
        sheetNote = res.deleted
          ? '\n✅ បានលុបជួរចុងក្រោយពី Google Sheet ផងដែរ។'
          : '\nℹ️ កំណត់ត្រានៅលើ Google Sheet អាចត្រូវលុបដោយដៃបើអ្នកប្រើ Service Account។';
      }
      await this.sendMessage(
        chatId,
        `🗑 បានលុបកំណត់ត្រាចុងក្រោយ៖ <b>${escapeHtml(removed.type)}</b> ${escapeHtml(formatMoney(removed.amount, removed.currency))} (${escapeHtml(removed.categories)})${sheetNote}`
      );
      return;
    }

    if (cmd === '/sync') {
      const res = await sheetsService.syncPending();
      await this.sendMessage(chatId, `🔄 ${escapeHtml(res.message)}`);
      return;
    }

    if (cmd === '/waterbill') {
      await this.sendWaterBillStatusToChat(chatId);
      return;
    }

    await this.sendMessage(chatId, 'មិនស្គាល់ពាក្យបញ្ជានេះទេ។ វាយ /help ដើម្បីមើលការណែនាំ។');
  }

  async handleCallbackQuery(callbackQuery) {
    if (callbackQuery?.id) {
      await this.answerCallbackQuery(callbackQuery.id);
    }
  }

  async handleLocationMessage(chatId, message) {
    const loc = message.location || message.venue?.location;
    if (!loc) return;

    const coords = `${Number(loc.latitude).toFixed(5)}, ${Number(loc.longitude).toFixed(5)}`;
    const venueTitle = message.venue?.title ? `${message.venue.title} (${coords})` : `https://maps.google.com/?q=${loc.latitude},${loc.longitude}`;

    await storageService.setRecentLocation(chatId, {
      latitude: loc.latitude,
      longitude: loc.longitude,
      label: venueTitle,
    });

    const attached = await storageService.attachLocationToRecentTransactions(chatId, venueTitle);
    if (attached.length > 0) {
      await this.sendMessage(
        chatId,
        `📍 បានចាប់ទីតាំង និងភ្ជាប់ទៅកំណត់ត្រាថ្មីៗចំនួន <b>${attached.length}</b> រួចហើយ៖\n<code>${escapeHtml(venueTitle)}</code>\n<i>(ទីតាំងនេះក៏នឹងប្រើដោយស្វ័យប្រវត្តិសម្រាប់សារបន្ទាប់ក្នុងរយៈពេល 30 នាទី)</i>`
      );
    } else {
      await this.sendMessage(
        chatId,
        `📍 បានរក្សាទុកទីតាំងបច្ចុប្បន្នរួចហើយ៖\n<code>${escapeHtml(venueTitle)}</code>\n<i>(រាល់ការផ្ញើសារ សំឡេង ឬវិក្កយបត្រក្នុងរយៈពេល 30 នាទីខាងមុខ នឹងភ្ជាប់ទីតាំងនេះដោយស្វ័យប្រវត្តិ)</i>`
      );
    }
  }

  async saveAndConfirmTransactions(chatId, parsed, messageType) {
    if (!parsed.isTransaction || !parsed.transactions.length) {
      await this.sendMessage(
        chatId,
        parsed.replyText
          ? `🤖 ${escapeHtml(parsed.replyText)}`
          : '🤔 ខ្ញុំមិនទាន់យល់ពីចំនួនទឹកប្រាក់ទេ។ សូមសរសេរ ឬនិយាយបញ្ជាក់ចំនួនទឹកប្រាក់ និងប្រភេទចំណូល/ចំណាយ (ឧ. "កាហ្វេ 2.5$ ABA")។'
      );
      return;
    }

    const saved = await storageService.addTransactions(parsed.transactions, {
      chatId,
      messageType,
      syncedToSheet: false,
    });

    const lines = saved.map((tx, i) => {
      const icon = tx.type === 'ចំណូល' ? '🟢' : '🔴';
      const prefix = saved.length > 1 ? `#${i + 1} ` : '';
      return [
        `${prefix}${icon} <b>${escapeHtml(tx.type)}: ${escapeHtml(formatMoney(tx.amount, tx.currency))}</b>`,
        `📅 កាលបរិច្ឆេទ: ${escapeHtml(tx.date)}`,
        `🏷 ប្រភេទ: ${escapeHtml(tx.categories)}`,
        tx.description ? `📝 ពណ៌នា: ${escapeHtml(tx.description)}` : null,
        tx.paymentMethod ? `💳 ទូទាត់: ${escapeHtml(tx.paymentMethod)}` : null,
        tx.location ? `📍 ទីតាំង: ${escapeHtml(tx.location)}` : null,
      ]
        .filter(Boolean)
        .join('\n');
    });

    const buildBody = (statusLine) =>
      `${lines.join('\n\n')}\n\n${escapeHtml(statusLine)}\n<i>វាយ /undo បើចង់លុប ឬ /summary ដើម្បីមើលសរុប។</i>`;

    const sheetMode = await sheetsService.getMode();
    if (sheetMode === 'local_only') {
      await this.sendMessage(
        chatId,
        buildBody('💾 រក្សាទុកក្នុង Local (មិនទាន់ភ្ជាប់ Google Sheet ទេ)')
      );
      return;
    }

    // Reply immediately after AI parsing, then sync to Google Sheet and update status
    const sentMsg = await this.sendMessage(chatId, buildBody('⏳ កំពុងបញ្ជូនចូល Google Sheet...'));

    try {
      const syncRes = await sheetsService.appendTransactions(saved);
      const finalStatus = syncRes.synced
        ? '📊 កត់ចូល Google Sheet រួចរាល់!'
        : '💾 រក្សាទុកក្នុង Local (មិនទាន់ភ្ជាប់ Google Sheet ទេ)';
      await this.editMessageText(chatId, sentMsg.message_id, buildBody(finalStatus)).catch(() => {});
    } catch (err) {
      console.error('[SheetsSyncError]', err);
      await this.editMessageText(
        chatId,
        sentMsg.message_id,
        buildBody(`⚠️ រក្សាទុកក្នុង Local រួច តែភ្ជាប់ Google Sheet មានបញ្ហា៖ ${err.message}`)
      ).catch(() => {});
    }
  }

  async handleUpdate(update) {
    if (this.isDuplicateUpdate(update)) {
      console.log(`[Telegram] Skipping duplicate update_id=${update.update_id}`);
      return { duplicate: true };
    }

    if (update?.callback_query) {
      await this.handleCallbackQuery(update.callback_query);
      return;
    }

    const message = update?.message || update?.edited_message;
    if (!message || !message.chat) return;

    const chatId = message.chat.id;
    const allowed = await this.isChatAllowed(chatId);
    if (!allowed) {
      await this.sendMessage(chatId, `⛔ Chat ID (${escapeHtml(chatId)}) មិនត្រូវបានអនុញ្ញាតទេ។`);
      return;
    }

    try {
      const rawText = (message.text || '').trim();
      const captionText = (message.caption || '').trim();
      if (rawText.startsWith('/')) {
        await this.handleCommand(chatId, rawText);
        return;
      }

      if (message.location || message.venue) {
        await this.handleLocationMessage(chatId, message);
        return;
      }

      const defaultLocation = await storageService.getRecentLocation(chatId);

      if (message.voice || message.audio) {
        void this.sendChatAction(chatId, 'typing');
        const mediaObj = message.voice || message.audio;
        const { buffer } = await this.downloadFile(mediaObj.file_id);
        const mimeType = mediaObj.mime_type || 'audio/ogg';
        const parsed = await geminiService.parseInput({
          text: captionText,
          mediaBuffer: buffer,
          mimeType,
          defaultLocation,
        });
        await this.saveAndConfirmTransactions(chatId, parsed, 'voice');
        return;
      }

      if (Array.isArray(message.photo) && message.photo.length > 0) {
        void this.sendChatAction(chatId, 'typing');
        const largest = message.photo[message.photo.length - 1];
        const { buffer, filePath } = await this.downloadFile(largest.file_id);
        const mimeType = inferImageMimeFromPath(filePath, 'image/jpeg');
        const parsed = await geminiService.parseInput({
          text: captionText,
          mediaBuffer: buffer,
          mimeType,
          defaultLocation,
        });
        await this.saveAndConfirmTransactions(chatId, parsed, 'photo');
        return;
      }

      const docMedia = detectSupportedDocumentMedia(message.document);
      if (message.document && docMedia) {
        void this.sendChatAction(chatId, 'typing');
        const { buffer, filePath } = await this.downloadFile(message.document.file_id);
        let mimeType = docMedia.mimeType;
        if (docMedia.messageType === 'photo_document') {
          mimeType = inferImageMimeFromPath(filePath, docMedia.mimeType);
        } else if (docMedia.messageType === 'voice_document') {
          mimeType = inferAudioMimeFromPath(filePath, docMedia.mimeType);
        }
        const parsed = await geminiService.parseInput({
          text: captionText,
          mediaBuffer: buffer,
          mimeType,
          defaultLocation,
        });
        await this.saveAndConfirmTransactions(chatId, parsed, docMedia.messageType);
        return;
      }

      const text = rawText || captionText;
      if (text) {
        void this.sendChatAction(chatId, 'typing');
        const parsed = await geminiService.parseInput({
          text,
          defaultLocation,
        });
        await this.saveAndConfirmTransactions(chatId, parsed, 'text');
        return;
      }

      await this.sendMessage(
        chatId,
        'សូមផ្ញើជាសារអក្សរ, សារសំឡេង (Voice), រូបភាពវិក្កយបត្រ, ឬ Location។'
      );
    } catch (err) {
      console.error('[TelegramUpdateError]', err);
      await this.sendMessage(
        chatId,
        `❌ មានបញ្ហាក្នុងការដំណើរការ៖ <code>${escapeHtml(err.message)}</code>`
      );
    }
  }

  async _setWebhookConfig(webhookUrl) {
    await this.apiCall('setWebhook', {
      url: webhookUrl,
      secret_token: config.telegram.webhookSecret,
      allowed_updates: ['message', 'edited_message', 'callback_query'],
    });
  }

  async recoverPendingWebhookUpdates(webhookUrl) {
    if (this._recoveryPromise) {
      return this._recoveryPromise;
    }
    this._recoveryPromise = this._recoverPendingWebhookUpdatesImpl(webhookUrl).finally(() => {
      this._recoveryPromise = null;
    });
    return this._recoveryPromise;
  }

  async _recoverPendingWebhookUpdatesImpl(webhookUrl) {
    let info = null;
    try {
      info = await this.apiCall('getWebhookInfo');
      this.lastWebhookCheckAt = new Date().toISOString();
    } catch (err) {
      console.warn('[Telegram] Could not inspect webhook info:', err.message);
      await this._setWebhookConfig(webhookUrl);
      return 0;
    }

    const pendingCount = Number(info?.pending_update_count || 0);
    if (pendingCount <= 0) {
      this._lastObservedPendingCount = 0;
      if (info?.url !== webhookUrl) {
        await this._setWebhookConfig(webhookUrl);
      } else {
        await this._setWebhookConfig(webhookUrl);
      }
      return 0;
    }

    console.log(
      `[Telegram] Found ${pendingCount} pending webhook update(s)${
        info?.last_error_message ? ` (last error: ${info.last_error_message})` : ''
      }; draining immediately...`
    );

    const recovered = [];
    try {
      await this.apiCall('deleteWebhook', { drop_pending_updates: false });
      let offset = 0;
      for (let batchIdx = 0; batchIdx < 20; batchIdx += 1) {
        const params = {
          limit: 100,
          timeout: 0,
          allowed_updates: ['message', 'edited_message', 'callback_query'],
        };
        if (offset > 0) {
          params.offset = offset;
        }
        const batch = await this.apiCall('getUpdates', params);
        if (!Array.isArray(batch) || batch.length === 0) {
          break;
        }
        for (const upd of batch) {
          recovered.push(upd);
          if (typeof upd?.update_id === 'number') {
            offset = Math.max(offset, upd.update_id + 1);
          }
        }
      }
    } catch (err) {
      console.warn('[Telegram] Error while draining pending updates:', err.message);
    } finally {
      await this._setWebhookConfig(webhookUrl);
    }

    this._lastObservedPendingCount = 0;
    this.recoveredUpdatesCount += recovered.length;

    for (const upd of recovered) {
      void this.enqueueUpdate(upd);
    }

    if (recovered.length > 0) {
      console.log(`[Telegram] Enqueued ${recovered.length} recovered update(s).`);
    }
    return recovered.length;
  }

  async checkWebhookHealth(webhookUrl = this.webhookUrl) {
    if (this.mode !== 'webhook' || !webhookUrl) {
      return { skipped: true, reason: 'not_in_webhook_mode' };
    }
    if (this._recoveryPromise) {
      return { skipped: true, reason: 'recovery_in_progress' };
    }

    const info = await this.apiCall('getWebhookInfo');
    this.lastWebhookCheckAt = new Date().toISOString();
    if (
      webhookUrl.includes('.onrender.com') &&
      String(info?.url || '').includes('.workers.dev/webhook/telegram')
    ) {
      console.log(
        `[Telegram] Cloudflare Worker webhook detected (${info.url}); stopping Render webhook watchdog.`
      );
      this.mode = 'standby_cloudflare';
      this.webhookUrl = info.url;
      this._clearWatchdogTimer();
      return { ok: true, recovered: 0, reason: 'cloudflare_primary_active' };
    }
    const pending = Number(info?.pending_update_count || 0);
    const urlMismatch = info?.url !== webhookUrl;
    const hasWebhookError = Boolean(info?.last_error_date || info?.last_error_message);
    const stuckAcrossChecks = pending > 0 && this._lastObservedPendingCount > 0;
    this._lastObservedPendingCount = pending;

    if (urlMismatch) {
      console.warn(`[Telegram] Webhook URL drifted (${info?.url || 'empty'}), restoring ${webhookUrl}...`);
      const recovered = await this.recoverPendingWebhookUpdates(webhookUrl);
      return { ok: true, recovered, reason: 'url_mismatch' };
    }

    if (pending > 0 && (hasWebhookError || stuckAcrossChecks)) {
      const recovered = await this.recoverPendingWebhookUpdates(webhookUrl);
      return { ok: true, recovered, reason: hasWebhookError ? 'webhook_error_backoff' : 'pending_stuck' };
    }

    return { ok: true, recovered: 0, pending };
  }

  async startWebhook(
    publicHttpsUrl,
    { schedulePostBootCheck = true, watchdogIntervalMs = 2 * 60 * 1000 } = {}
  ) {
    const cleanBase = publicHttpsUrl.replace(/\/+$/, '');
    const webhookUrl = `${cleanBase}/webhook/telegram`;
    await this.recoverPendingWebhookUpdates(webhookUrl);
    this.mode = 'webhook';
    this.webhookUrl = webhookUrl;
    this.pollingActive = false;
    console.log(`[Telegram] Webhook active: ${webhookUrl}`);

    this._clearPostBootTimer();
    this._clearWatchdogTimer();

    if (schedulePostBootCheck) {
      this._postBootTimer = setTimeout(async () => {
        this._postBootTimer = null;
        if (this.mode !== 'webhook' || this.webhookUrl !== webhookUrl) return;
        try {
          await this.checkWebhookHealth(webhookUrl);
        } catch (err) {
          console.warn('[Telegram] Post-boot webhook check failed:', err.message);
        }
      }, 15000);
      if (typeof this._postBootTimer.unref === 'function') {
        this._postBootTimer.unref();
      }

      if (watchdogIntervalMs > 0) {
        this._watchdogTimer = setInterval(async () => {
          if (this.mode !== 'webhook' || this.webhookUrl !== webhookUrl) return;
          try {
            await this.checkWebhookHealth(webhookUrl);
          } catch (err) {
            console.warn('[Telegram] Periodic webhook watchdog failed:', err.message);
          }
        }, watchdogIntervalMs);
        if (typeof this._watchdogTimer.unref === 'function') {
          this._watchdogTimer.unref();
        }
      }
    }
  }

  async startPolling() {
    await this.apiCall('deleteWebhook', { drop_pending_updates: false });
    this.mode = 'polling';
    this.webhookUrl = '';
    this.pollingActive = true;
    console.log('[Telegram] Long polling started');
    this._pollLoop();
  }

  async _pollLoop() {
    while (this.pollingActive) {
      try {
        const updates = await this.apiCall('getUpdates', {
          offset: this.pollingOffset,
          timeout: 25,
          allowed_updates: ['message', 'edited_message', 'callback_query'],
        });
        for (const update of updates) {
          this.pollingOffset = Math.max(this.pollingOffset, update.update_id + 1);
          await this.handleUpdate(update);
        }
      } catch (err) {
        console.error('[TelegramPollingError]', err.message);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }

  async initialize(publicHttpsUrl = '') {
    if (!this.isConfigured()) {
      console.warn('[Telegram] TELEGRAM_BOT_TOKEN not configured.');
      return;
    }
    this.botInfo = await this.apiCall('getMe');
    console.log(`[Telegram] Connected bot @${this.botInfo.username}`);

    if (config.telegram.mode === 'disabled' || config.telegram.mode === 'off') {
      console.log('[Telegram] TELEGRAM_MODE=disabled; skipping Telegram bot startup on this host.');
      return;
    }

    // If running on Render backup host while primary webhook is already live on Cloudflare Workers, do not hijack it
    if (publicHttpsUrl && publicHttpsUrl.includes('.onrender.com')) {
      try {
        const currentInfo = await this.apiCall('getWebhookInfo');
        if (String(currentInfo?.url || '').includes('.workers.dev/webhook/telegram')) {
          console.log(
            `[Telegram] Primary Cloudflare Worker webhook is active (${currentInfo.url}); Render instance standing down.`
          );
          this.mode = 'standby_cloudflare';
          this.webhookUrl = currentInfo.url;
          return;
        }
      } catch (err) {
        console.warn('[Telegram] Pre-check of existing webhook failed:', err.message);
      }
    }

    if (config.telegram.mode === 'polling') {
      await this.startPolling();
      return;
    }

    if (publicHttpsUrl) {
      try {
        await this.startWebhook(publicHttpsUrl);
        return;
      } catch (err) {
        console.warn('[Telegram] Webhook setup failed, falling back to polling:', err.message);
      }
    }

    if (config.telegram.mode === 'webhook') {
      console.warn('[Telegram] TELEGRAM_MODE=webhook but no public HTTPS URL was available; starting polling fallback.');
    }
    await this.startPolling();
  }

  stop() {
    this.pollingActive = false;
    this._clearPostBootTimer();
    this._clearWatchdogTimer();
  }
}

export const telegramService = new TelegramService();
