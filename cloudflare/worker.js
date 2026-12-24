import { Buffer } from 'node:buffer';
import {
  formatMonthLabelKhmer,
  getCurrentMonthKey,
  getCurrentPayCycleKey,
  getNextWaterBillMonth,
  getPayCycleRange,
  getTodayDateString,
  isDateInRange,
  isMonthlyReportDay,
  isWaterBillReminderWindow,
  isWithinScheduleWindow,
} from '../src/utils/dateUtils.js';
import {
  formatMoney,
  fromSheetRow,
  isWaterBillTransaction,
  STANDARD_CATEGORIES,
  summarizeTransactions,
  toSheetRow,
} from '../src/utils/financeUtils.js';
import {
  attachLocationToRecentD1Transactions,
  claimInboxUpdate,
  countPendingInbox,
  countUnsyncedTransactions,
  deleteD1Transaction,
  getD1TransactionsByMonth,
  getD1TransactionsByRange,
  getRecentChatLocation,
  getRetryableInboxUpdates,
  getUnsyncedTransactions,
  insertTransactions,
  kvGet,
  kvSet,
  markInboxDone,
  markInboxRetryOrFailed,
  markTransactionsSynced,
  pruneOldInboxRows,
  registerOwnerChat,
  removeLastD1TransactionForChat,
  setRecentChatLocation,
  updateD1Transaction,
} from './d1Store.js';
import { parseFinanceInputWithGemini, testGeminiRestConnection } from './geminiRest.js';
import { buildFastMonthlyExcel } from './xlsxBuilder.js';

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function getWorkerConfig(env) {
  const allowedRaw = String(env.TELEGRAM_ALLOWED_CHAT_IDS || '');
  return {
    geminiRelay: env.GEMINI_RELAY || null,
    timezone: String(env.TIMEZONE || 'Asia/Phnom_Penh').trim(),
    botToken: String(env.TELEGRAM_BOT_TOKEN || '').trim(),
    webhookSecret: String(env.TELEGRAM_WEBHOOK_SECRET || '').trim(),
    cronSecret: String(env.CRON_SECRET || env.TELEGRAM_WEBHOOK_SECRET || '').trim(),
    allowedChatIds: [...new Set(allowedRaw.split(',').map((s) => s.trim()).filter(Boolean))],
    geminiApiKey: String(env.GEMINI_API_KEY || '').trim(),
    geminiModel: String(env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim(),
    sheetId: String(env.GOOGLE_SHEET_ID || '').trim(),
    sheetTab: String(env.GOOGLE_SHEET_TAB || 'Transactions').trim(),
    appsScriptUrl: String(env.GOOGLE_APPS_SCRIPT_URL || '').trim(),
    appsScriptSecret: String(env.GOOGLE_APPS_SCRIPT_SECRET || '').trim(),
    schedule: {
      day: Number(env.MONTHLY_REPORT_DAY ?? 27),
      cycleStartDay: Number(env.MONTHLY_REPORT_CYCLE_START_DAY ?? 28),
      hour: Number(env.MONTHLY_REPORT_HOUR ?? 16),
      minute: Number(env.MONTHLY_REPORT_MINUTE ?? 0),
    },
    waterBill: {
      enabled: String(env.WATER_BILL_ENABLED ?? 'true').toLowerCase() === 'true',
      anchorMonth: String(env.WATER_BILL_ANCHOR_MONTH || '2027-01').trim(),
      startDay: Number(env.WATER_BILL_START_DAY ?? 16),
      endDay: Number(env.WATER_BILL_END_DAY ?? 18),
      hour: Number(env.WATER_BILL_REMINDER_HOUR ?? 9),
      minute: Number(env.WATER_BILL_REMINDER_MINUTE ?? 0),
    },
  };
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

function inferMimeByExt(name = '', map = {}, fallback = '') {
  const lower = String(name || '').trim().toLowerCase();
  for (const [ext, mime] of Object.entries(map)) {
    if (lower.endsWith(ext)) return mime;
  }
  return fallback;
}

function detectDocumentMedia(doc) {
  if (!doc) return null;
  const rawMime = String(doc.mime_type || '').trim().toLowerCase();
  const fileName = String(doc.file_name || '').trim().toLowerCase();
  if (rawMime.startsWith('image/')) {
    return { mimeType: rawMime, messageType: 'photo_document' };
  }
  const imgByExt = inferMimeByExt(fileName, IMAGE_EXT_TO_MIME, '');
  if (imgByExt) {
    return { mimeType: imgByExt, messageType: 'photo_document' };
  }
  if (rawMime === 'application/pdf' || fileName.endsWith('.pdf')) {
    return { mimeType: 'application/pdf', messageType: 'pdf_document' };
  }
  if (rawMime.startsWith('audio/')) {
    return { mimeType: rawMime, messageType: 'voice_document' };
  }
  const audioByExt = inferMimeByExt(fileName, AUDIO_EXT_TO_MIME, '');
  if (audioByExt) {
    return { mimeType: audioByExt, messageType: 'voice_document' };
  }
  return null;
}

function pickOptimalPhotoSize(photos = []) {
  if (!Array.isArray(photos) || photos.length === 0) return null;
  // Pick the highest resolution image <= 950 KB for fast download + minimal memory/CPU; fallback to largest
  for (let i = photos.length - 1; i >= 0; i -= 1) {
    const size = Number(photos[i]?.file_size || 0);
    if (!size || size <= 950_000) {
      return photos[i];
    }
  }
  return photos[photos.length - 1];
}

function makeGeminiFetch(cfg, baseFetch = fetch) {
  if (!cfg?.geminiRelay || baseFetch !== fetch) {
    return baseFetch;
  }
  return async (url, init = {}) => {
    const id = cfg.geminiRelay.idFromName('gemini-us-west-v1');
    const stub = cfg.geminiRelay.get(id, { locationHint: 'wnam' });
    return stub.fetch('https://gemini-relay.internal/generate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-gemini-target-url': String(url),
        'x-goog-api-key': init?.headers?.['x-goog-api-key'] || '',
      },
      body: init.body,
    });
  };
}

export class GeminiUsRelay {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const targetUrl = request.headers.get('x-gemini-target-url');
    const apiKey = request.headers.get('x-goog-api-key');
    if (!targetUrl || !apiKey) {
      return new Response(JSON.stringify({ error: 'Missing relay target or key' }), { status: 400 });
    }
    const body = await request.text();
    const upstream = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body,
      signal: AbortSignal.timeout(22000),
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        'Content-Type': upstream.headers.get('Content-Type') || 'application/json',
      },
    });
  }
}
async function tgApi(botToken, method, body = null, fetchImpl = fetch) {
  if (!botToken) throw new Error('TELEGRAM_BOT_TOKEN missing');
  const url = `https://api.telegram.org/bot${botToken}/${method}`;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const res = await fetchImpl(url, {
      method: body ? 'POST' : 'GET',
      ...(body
        ? {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }
        : {}),
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      if (res.status >= 500 && attempt < 3) continue;
      throw new Error(`Telegram ${method} non-JSON (${res.status})`);
    }
    if (!data.ok) {
      const code = Number(data.error_code || res.status || 0);
      if ((code === 429 || code >= 500) && attempt < 3) {
        const waitMs = Math.min(3000, (Number(data?.parameters?.retry_after) || 1) * 1000);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw new Error(`Telegram ${method} failed: ${data.description || res.status}`);
    }
    return data.result;
  }
}

async function tgSendMessage(botToken, chatId, htmlText, extra = {}, fetchImpl = fetch) {
  return tgApi(
    botToken,
    'sendMessage',
    {
      chat_id: chatId,
      text: htmlText,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...extra,
    },
    fetchImpl
  );
}

async function tgEditMessage(botToken, chatId, messageId, htmlText, extra = {}, fetchImpl = fetch) {
  return tgApi(
    botToken,
    'editMessageText',
    {
      chat_id: chatId,
      message_id: messageId,
      text: htmlText,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...extra,
    },
    fetchImpl
  );
}

async function tgSendDocument(botToken, chatId, bytes, filename, caption = '', fetchImpl = fetch) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (caption) {
    form.append('caption', caption);
    form.append('parse_mode', 'HTML');
  }
  const blob = new Blob([bytes], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  form.append('document', blob, filename);

  const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendDocument`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram sendDocument failed: ${data.description || res.status}`);
  }
  return data.result;
}

async function tgDownloadBase64(botToken, fileId, fetchImpl = fetch) {
  const fileInfo = await tgApi(botToken, 'getFile', { file_id: fileId }, fetchImpl);
  const filePath = fileInfo.file_path;
  const res = await fetchImpl(`https://api.telegram.org/file/bot${botToken}/${filePath}`, {
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    throw new Error(`Telegram file download failed (${res.status})`);
  }
  const ab = await res.arrayBuffer();
  return {
    base64: Buffer.from(ab).toString('base64'),
    filePath,
  };
}

// ============================
// Google Apps Script Connector
// ============================
async function callAppsScript(cfg, payload, fetchImpl = fetch) {
  if (!cfg.appsScriptUrl) {
    throw new Error('GOOGLE_APPS_SCRIPT_URL not configured');
  }
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const res = await fetchImpl(cfg.appsScriptUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          secret: cfg.appsScriptSecret,
          ...payload,
        }),
        redirect: 'follow',
        signal: AbortSignal.timeout(18000),
      });
      const text = await res.text();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(`Apps Script returned non-JSON (${res.status})`);
      }
      if (!parsed.ok) {
        throw new Error(parsed.error || 'Apps Script error');
      }
      return parsed;
    } catch (err) {
      lastErr = err;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
  throw lastErr;
}

async function syncPendingD1ToSheet(db, cfg, fetchImpl = fetch) {
  if (!cfg.appsScriptUrl) {
    return { syncedCount: 0, mode: 'd1_only', message: 'GOOGLE_APPS_SCRIPT_URL not configured' };
  }
  const pending = await getUnsyncedTransactions(db, 40);
  if (!pending.length) {
    return { syncedCount: 0, mode: 'apps_script', message: 'All records are already synced.' };
  }
  const rows = pending.map(toSheetRow);
  await callAppsScript(cfg, { action: 'append', rows }, fetchImpl);
  await markTransactionsSynced(
    db,
    pending.map((t) => t.id)
  );
  return {
    syncedCount: pending.length,
    mode: 'apps_script',
    message: `Synced ${pending.length} pending transaction(s) to Google Sheet.`,
  };
}

function mergeSheetAndUnsyncedD1(sheetTxs = [], unsyncedD1Txs = []) {
  if (!unsyncedD1Txs.length) return sheetTxs;
  return [...sheetTxs, ...unsyncedD1Txs];
}

async function loadTransactionsForDateRange(db, cfg, startDate, endDate, fetchImpl = fetch) {
  if (cfg.appsScriptUrl) {
    try {
      const res = await callAppsScript(cfg, { action: 'list', month: '' }, fetchImpl);
      const allSheet = (res.rows || []).map((r, idx) => fromSheetRow(r, idx));
      const inRangeSheet = allSheet.filter((tx) => isDateInRange(tx.date, startDate, endDate));
      const unsynced = (await getUnsyncedTransactions(db, 100)).filter((tx) =>
        isDateInRange(tx.date, startDate, endDate)
      );
      if (allSheet.length > 0 || unsynced.length > 0) {
        return {
          transactions: mergeSheetAndUnsyncedD1(inRangeSheet, unsynced),
          source: 'google_sheet + cloudflare_d1',
        };
      }
    } catch (err) {
      console.warn('[Worker] Falling back to D1 for date range:', err.message);
    }
  }
  const d1Rows = await getD1TransactionsByRange(db, startDate, endDate);
  return { transactions: d1Rows, source: 'cloudflare_d1' };
}

async function loadTransactionsForMonth(db, cfg, monthKey, fetchImpl = fetch) {
  if (cfg.appsScriptUrl) {
    try {
      const res = await callAppsScript(cfg, { action: 'list', month: monthKey || '' }, fetchImpl);
      const sheetRows = (res.rows || []).map((r, idx) => fromSheetRow(r, idx));
      const unsynced = (await getUnsyncedTransactions(db, 100)).filter(
        (tx) => !monthKey || String(tx.date || '').startsWith(monthKey)
      );
      if (sheetRows.length > 0 || unsynced.length > 0) {
        return {
          transactions: mergeSheetAndUnsyncedD1(sheetRows, unsynced),
          source: 'google_sheet + cloudflare_d1',
        };
      }
    } catch (err) {
      console.warn('[Worker] Falling back to D1 for month:', err.message);
    }
  }
  const d1Rows = await getD1TransactionsByMonth(db, monthKey);
  return { transactions: d1Rows, source: 'cloudflare_d1' };
}

// ============================
// Reports & Reminders
// ============================
async function getTargetChatIds(db, cfg) {
  if (cfg.allowedChatIds.length > 0) {
    return [...new Set(cfg.allowedChatIds.map(String))];
  }
  const owners = (await kvGet(db, 'owner_chat_ids', [])) || [];
  return [...new Set(owners.map(String))];
}

async function sendMonthlyExcelReportToChat(db, cfg, chatId, monthKey, fetchImpl = fetch) {
  const targetCycle =
    monthKey || getCurrentPayCycleKey(new Date(), cfg.timezone, cfg.schedule.cycleStartDay);
  const range = getPayCycleRange(targetCycle, cfg.schedule.cycleStartDay, cfg.schedule.day);
  const { transactions, source } = range
    ? await loadTransactionsForDateRange(db, cfg, range.startDate, range.endDate, fetchImpl)
    : await loadTransactionsForMonth(db, cfg, targetCycle, fetchImpl);

  const periodLabel = range
    ? `${formatMonthLabelKhmer(targetCycle)} [${range.startDate} → ${range.endDate}]`
    : formatMonthLabelKhmer(targetCycle);

  const { bytes, summary, filename } = await buildFastMonthlyExcel(transactions, {
    monthKey: targetCycle,
    periodLabel,
    timezone: cfg.timezone,
  });

  const caption = [
    `📊 <b>របាយការណ៍ចំណូល-ចំណាយប្រចាំខែ ${escapeHtml(formatMonthLabelKhmer(targetCycle))}</b>`,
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

  await tgSendDocument(cfg.botToken, chatId, bytes, filename, caption, fetchImpl);
  return { filename, count: summary.count, summary };
}

export async function runScheduledMonthlyCheck(db, cfg, { force = false, monthKey = null, now = new Date(), fetchImpl = fetch } = {}) {
  const targetMonth =
    monthKey || getCurrentPayCycleKey(now, cfg.timezone, cfg.schedule.cycleStartDay);

  if (!force && !isMonthlyReportDay(now, cfg.timezone, cfg.schedule.day)) {
    return { skipped: true, reason: `Not monthly report day (day ${cfg.schedule.day})` };
  }
  if (!force && !isWithinScheduleWindow(now, cfg.timezone, cfg.schedule.hour, cfg.schedule.minute)) {
    return { skipped: true, reason: 'Outside scheduled report window' };
  }
  if (!force && (await kvGet(db, `monthly_report_sent:${targetMonth}`, false))) {
    return { skipped: true, reason: `Report for ${targetMonth} already sent` };
  }

  const chatIds = await getTargetChatIds(db, cfg);
  if (!chatIds.length) {
    return { skipped: true, reason: 'No target chat IDs' };
  }

  const results = [];
  const errors = [];
  for (const chatId of chatIds) {
    const chatLockKey = `monthly_report_sent:${targetMonth}:${chatId}`;
    if (!force && (await kvGet(db, chatLockKey, false))) continue;
    try {
      const res = await sendMonthlyExcelReportToChat(db, cfg, chatId, targetMonth, fetchImpl);
      if (!force) await kvSet(db, chatLockKey, new Date().toISOString());
      results.push({ chatId, ...res });
    } catch (err) {
      errors.push({ chatId, error: err.message });
    }
  }

  if (errors.length === 0) {
    await kvSet(db, `monthly_report_sent:${targetMonth}`, new Date().toISOString());
  }

  return { skipped: false, monthKey: targetMonth, results, ...(errors.length ? { errors } : {}) };
}

export async function runScheduledWaterBillCheck(db, cfg, { force = false, now = new Date(), fetchImpl = fetch } = {}) {
  const wb = cfg.waterBill;
  if (!force && !wb.enabled) {
    return { skipped: true, reason: 'Water bill reminder disabled' };
  }

  const windowInfo = isWaterBillReminderWindow(now, cfg.timezone, wb.anchorMonth, wb.startDay, wb.endDay);
  if (!force && !windowInfo.active) {
    return { skipped: true, reason: 'Outside bi-monthly water bill reminder window' };
  }
  if (!force && !isWithinScheduleWindow(now, cfg.timezone, wb.hour, wb.minute)) {
    return { skipped: true, reason: 'Outside scheduled reminder hour' };
  }
  if (!force && (await kvGet(db, `water_bill_reminded:${windowInfo.dateKey}`, false))) {
    return { skipped: true, reason: `Already reminded on ${windowInfo.dateKey}` };
  }

  const { transactions } = await loadTransactionsForMonth(db, cfg, windowInfo.monthKey, fetchImpl);
  if (!force && transactions.some(isWaterBillTransaction)) {
    return { skipped: true, reason: `Water bill already recorded for ${windowInfo.monthKey}` };
  }

  const chatIds = await getTargetChatIds(db, cfg);
  if (!chatIds.length) {
    return { skipped: true, reason: 'No target chat IDs' };
  }

  let sentCount = 0;
  const errors = [];
  const msg = [
    `💧 <b>រំលឹកបង់វិក្កយបត្រទឹក (${escapeHtml(formatMonthLabelKhmer(windowInfo.monthKey))})</b>`,
    ``,
    `ដល់វដ្តបង់វិក្កយបត្រទឹកហើយ (រៀងរាល់ ២ ខែម្តង · ថ្ងៃទី 16–18)។`,
    `ពេលបង់រួច សូមផ្ញើរូបវិក្កយបត្រ ឬកត់ចំណាយថ្លៃទឹកចូលទីនេះ ប្រព័ន្ធនឹងឈប់រំលឹកដោយស្វ័យប្រវត្តិ។`,
  ].join('\n');

  for (const chatId of chatIds) {
    const chatKey = `water_bill_reminded:${windowInfo.dateKey}:${chatId}`;
    if (!force && (await kvGet(db, chatKey, false))) continue;
    try {
      await tgSendMessage(cfg.botToken, chatId, msg, {}, fetchImpl);
      if (!force) await kvSet(db, chatKey, new Date().toISOString());
      sentCount += 1;
    } catch (err) {
      errors.push({ chatId, error: err.message });
    }
  }

  if (errors.length === 0) {
    await kvSet(db, `water_bill_reminded:${windowInfo.dateKey}`, new Date().toISOString());
  }

  return { skipped: false, dateKey: windowInfo.dateKey, sentCount, ...(errors.length ? { errors } : {}) };
}

// ============================
// Telegram Message Processing
// ============================
function formatConfirmationHtml(saved, statusLine) {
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

  return `${lines.join('\n\n')}\n\n${escapeHtml(statusLine)}\n<i>វាយ /undo បើចង់លុប ឬ /summary ដើម្បីមើលសរុប។</i>`;
}

async function handleBotCommand(db, cfg, chatId, text, fetchImpl = fetch) {
  const [cmdRaw, argRaw] = text.trim().split(/\s+/, 2);
  const cmd = cmdRaw.toLowerCase().split('@')[0];

  if (cmd === '/start' || cmd === '/help') {
    await registerOwnerChat(db, chatId);
    const msg = [
      `សួស្តី! 🤖 <b>ជំនួយការកត់ត្រាចំណូល-ចំណាយ AI (Cloudflare Edge 24/7)</b>`,
      ``,
      `អ្នកអាចផ្ញើមកខ្ញុំបានគ្រប់ទម្រង់:`,
      `1️⃣ <b>សារអក្សរ (ខ្មែរ/អង់គ្លេស):</b> ឧ. <i>"កាហ្វេ Amazon 2.5$ ABA នៅ BKK1"</i>`,
      `2️⃣ <b>សារសំឡេង (Voice):</b> និយាយប្រាប់ចំណូល ឬ ចំណាយជាភាសាខ្មែរ/អង់គ្លេស`,
      `3️⃣ <b>រូបភាពវិក្កយបត្រ / PDF:</b> ថតរូបវិក្កយបត្រ ឬ Screenshot ABA/ACLEDA/KHQR`,
      `4️⃣ <b>ទីតាំង (Location):</b> AI ចាប់យកឈ្មោះហាង អ្នកទទួល ឬទីកន្លែងដោយស្វ័យប្រវត្តិ`,
      ``,
      `<b>ពាក្យបញ្ជាសំខាន់ៗ:</b>`,
      `- /summary : មើលសង្ខេបថ្ងៃនេះ និងវដ្តប្រាក់ខែ (${cfg.schedule.cycleStartDay}→${cfg.schedule.day})`,
      `- /report : ទាញយក File Excel វដ្តប្រាក់ខែបច្ចុប្បន្ន`,
      `- /report 2026-12 : ទាញយក Excel វដ្តជាក់លាក់`,
      `- /undo : លុបកំណត់ត្រាចុងក្រោយ`,
      `- /sync : រុញទិន្នន័យដែលមិនទាន់ចូល Google Sheet`,
      `- /myid : មើល Chat ID (<code>${escapeHtml(chatId)}</code>)`,
    ].join('\n');

    await tgSendMessage(
      cfg.botToken,
      chatId,
      msg,
      {
        reply_markup: {
          keyboard: [[{ text: '/summary' }, { text: '/report' }]],
          resize_keyboard: true,
        },
      },
      fetchImpl
    );
    return;
  }

  if (cmd === '/myid') {
    await tgSendMessage(cfg.botToken, chatId, `🆔 Chat ID របស់អ្នកគឺ៖ <code>${escapeHtml(chatId)}</code>`, {}, fetchImpl);
    return;
  }

  if (cmd === '/location') {
    await tgSendMessage(
      cfg.botToken,
      chatId,
      'សូមចុចប៊ូតុង <b>"📍 Share Location (ចែករំលែកទីតាំង)"</b> ឬផ្ញើ Location pin ពី Telegram។',
      {
        reply_markup: {
          keyboard: [[{ text: '📍 Share Location (ចែករំលែកទីតាំង)', request_location: true }]],
          resize_keyboard: true,
        },
      },
      fetchImpl
    );
    return;
  }

  if (cmd === '/summary' || cmd === '/today') {
    const cycleKey = getCurrentPayCycleKey(new Date(), cfg.timezone, cfg.schedule.cycleStartDay);
    const range = getPayCycleRange(cycleKey, cfg.schedule.cycleStartDay, cfg.schedule.day);
    const todayKey = getTodayDateString(cfg.timezone);
    const { transactions } = await loadTransactionsForDateRange(
      db,
      cfg,
      range.startDate,
      range.endDate,
      fetchImpl
    );
    const monthSum = summarizeTransactions(transactions);
    const todaySum = summarizeTransactions(
      transactions.filter((t) => String(t.date || '').startsWith(todayKey))
    );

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

    await tgSendMessage(cfg.botToken, chatId, msg, {}, fetchImpl);
    return;
  }

  if (cmd === '/report') {
    const monthKey = /^\d{4}-\d{2}$/.test(argRaw || '')
      ? argRaw
      : getCurrentPayCycleKey(new Date(), cfg.timezone, cfg.schedule.cycleStartDay);
    const cooldownKey = `manual_report_cooldown:${chatId}:${monthKey}`;
    const lastTap = Number((await kvGet(db, cooldownKey, 0)) || 0);
    if (Date.now() - lastTap < 8000) return;
    await kvSet(db, cooldownKey, Date.now());
    await tgApi(cfg.botToken, 'sendChatAction', { chat_id: chatId, action: 'upload_document' }, fetchImpl).catch(() => {});
    await sendMonthlyExcelReportToChat(db, cfg, chatId, monthKey, fetchImpl);
    return;
  }

  if (cmd === '/undo') {
    const removed = await removeLastD1TransactionForChat(db, chatId);
    if (!removed) {
      if (cfg.appsScriptUrl) {
        const delSheet = await callAppsScript(cfg, { action: 'deleteLast' }, fetchImpl).catch(() => null);
        if (delSheet?.deleted) {
          await tgSendMessage(cfg.botToken, chatId, '🗑 បានលុបជួរចុងក្រោយពី Google Sheet រួចរាល់។', {}, fetchImpl);
          return;
        }
      }
      await tgSendMessage(cfg.botToken, chatId, 'មិនមានកំណត់ត្រាសម្រាប់លុបទេ។', {}, fetchImpl);
      return;
    }

    let sheetNote = '';
    if (removed.syncedToSheet && cfg.appsScriptUrl) {
      const res = await callAppsScript(cfg, { action: 'deleteLast' }, fetchImpl).catch(() => ({ deleted: false }));
      sheetNote = res.deleted ? '\n✅ បានលុបជួរចុងក្រោយពី Google Sheet ផងដែរ។' : '';
    }
    await tgSendMessage(
      cfg.botToken,
      chatId,
      `🗑 បានលុបកំណត់ត្រាចុងក្រោយ៖ <b>${escapeHtml(removed.type)}</b> ${escapeHtml(formatMoney(removed.amount, removed.currency))} (${escapeHtml(removed.categories)})${sheetNote}`,
      {},
      fetchImpl
    );
    return;
  }

  if (cmd === '/sync') {
    const res = await syncPendingD1ToSheet(db, cfg, fetchImpl);
    await tgSendMessage(cfg.botToken, chatId, `🔄 ${escapeHtml(res.message)}`, {}, fetchImpl);
    return;
  }

  if (cmd === '/waterbill') {
    const wb = cfg.waterBill;
    const nextMonth = getNextWaterBillMonth(new Date(), cfg.timezone, wb.anchorMonth, wb.endDay);
    const currentMonth = getCurrentMonthKey(cfg.timezone);
    const { transactions } = await loadTransactionsForMonth(db, cfg, currentMonth, fetchImpl);
    const paid = transactions.some(isWaterBillTransaction);
    const hh = String(wb.hour).padStart(2, '0');
    const mm = String(wb.minute).padStart(2, '0');
    const msg = [
      `💧 <b>ការរំលឹកបង់វិក្កយបត្រទឹកស្វ័យប្រវត្តិ (២ ខែម្តង)</b>`,
      `- ថ្ងៃរំលឹក: <b>ថ្ងៃទី ${wb.startDay} ដល់ ${wb.endDay}</b> (ម៉ោង ${hh}:${mm})`,
      `- ខែរំលឹកបន្ទាប់: <b>${escapeHtml(formatMonthLabelKhmer(nextMonth))}</b>`,
      `- ស្ថានភាពខែនេះ: ${paid ? '✅ បានបង់រួចហើយ' : '⏳ រំលឹកស្វ័យប្រវត្តិតាមវដ្ត'}`,
    ].join('\n');
    await tgSendMessage(cfg.botToken, chatId, msg, {}, fetchImpl);
    return;
  }

  await tgSendMessage(cfg.botToken, chatId, 'មិនស្គាល់ពាក្យបញ្ជានេះទេ។ វាយ /help ដើម្បីមើលការណែនាំ។', {}, fetchImpl);
}

export async function processTelegramUpdate(
  db,
  cfg,
  update,
  { existingStatusMessageId = null, attempts = 1, fetchImpl = fetch } = {}
) {
  const updateId = update?.update_id;

  if (update?.callback_query?.id) {
    await tgApi(cfg.botToken, 'answerCallbackQuery', { callback_query_id: update.callback_query.id }, fetchImpl).catch(() => {});
    await markInboxDone(db, updateId);
    return;
  }

  const message = update?.message || update?.edited_message;
  if (!message || !message.chat) {
    await markInboxDone(db, updateId);
    return;
  }

  const chatId = String(message.chat.id);
  if (cfg.allowedChatIds.length > 0 && !cfg.allowedChatIds.includes(chatId)) {
    await tgSendMessage(cfg.botToken, chatId, `⛔ Chat ID (${escapeHtml(chatId)}) មិនត្រូវបានអនុញ្ញាតទេ។`, {}, fetchImpl);
    await markInboxDone(db, updateId);
    return;
  }
  if (cfg.allowedChatIds.length === 0) {
    await registerOwnerChat(db, chatId);
  }

  try {
    const rawText = (message.text || '').trim();
    const captionText = (message.caption || '').trim();

    if (rawText.startsWith('/')) {
      await handleBotCommand(db, cfg, chatId, rawText, fetchImpl);
      await markInboxDone(db, updateId);
      return;
    }

    if (message.location || message.venue) {
      const loc = message.location || message.venue?.location;
      if (loc) {
        const coords = `${Number(loc.latitude).toFixed(5)}, ${Number(loc.longitude).toFixed(5)}`;
        const venueTitle = message.venue?.title
          ? `${message.venue.title} (${coords})`
          : `https://maps.google.com/?q=${loc.latitude},${loc.longitude}`;
        await setRecentChatLocation(db, chatId, {
          latitude: loc.latitude,
          longitude: loc.longitude,
          label: venueTitle,
        });
        const attached = await attachLocationToRecentD1Transactions(db, chatId, venueTitle);
        const reply =
          attached.length > 0
            ? `📍 បានចាប់ទីតាំង និងភ្ជាប់ទៅកំណត់ត្រាថ្មីៗចំនួន <b>${attached.length}</b> រួចហើយ៖\n<code>${escapeHtml(venueTitle)}</code>`
            : `📍 បានរក្សាទុកទីតាំងបច្ចុប្បន្នរួចហើយ (សម្រាប់ 30 នាទីខាងមុខ)៖\n<code>${escapeHtml(venueTitle)}</code>`;
        await tgSendMessage(cfg.botToken, chatId, reply, {}, fetchImpl);
      }
      await markInboxDone(db, updateId);
      return;
    }

    const defaultLocation = await getRecentChatLocation(db, chatId);
    let mediaBase64 = '';
    let mimeType = '';
    let messageType = 'text';

    if (message.voice || message.audio) {
      void tgApi(cfg.botToken, 'sendChatAction', { chat_id: chatId, action: 'typing' }, fetchImpl).catch(() => {});
      const mediaObj = message.voice || message.audio;
      const dl = await tgDownloadBase64(cfg.botToken, mediaObj.file_id, fetchImpl);
      mediaBase64 = dl.base64;
      mimeType = mediaObj.mime_type || 'audio/ogg';
      messageType = 'voice';
    } else if (Array.isArray(message.photo) && message.photo.length > 0) {
      void tgApi(cfg.botToken, 'sendChatAction', { chat_id: chatId, action: 'typing' }, fetchImpl).catch(() => {});
      const chosen = pickOptimalPhotoSize(message.photo);
      const dl = await tgDownloadBase64(cfg.botToken, chosen.file_id, fetchImpl);
      mediaBase64 = dl.base64;
      mimeType = inferMimeByExt(dl.filePath, IMAGE_EXT_TO_MIME, 'image/jpeg');
      messageType = 'photo';
    } else if (message.document && detectDocumentMedia(message.document)) {
      void tgApi(cfg.botToken, 'sendChatAction', { chat_id: chatId, action: 'typing' }, fetchImpl).catch(() => {});
      const docInfo = detectDocumentMedia(message.document);
      const dl = await tgDownloadBase64(cfg.botToken, message.document.file_id, fetchImpl);
      mediaBase64 = dl.base64;
      mimeType = docInfo.mimeType;
      messageType = docInfo.messageType;
    }

    const effectiveText = rawText || captionText;
    if (!mediaBase64 && !effectiveText) {
      await tgSendMessage(
        cfg.botToken,
        chatId,
        'សូមផ្ញើជាសារអក្សរ, សារសំឡេង (Voice), រូបភាពវិក្កយបត្រ, PDF, ឬ Location។',
        {},
        fetchImpl
      );
      await markInboxDone(db, updateId);
      return;
    }

    if (!mediaBase64) {
      void tgApi(cfg.botToken, 'sendChatAction', { chat_id: chatId, action: 'typing' }, fetchImpl).catch(() => {});
    }

    const parsed = await parseFinanceInputWithGemini({
      apiKey: cfg.geminiApiKey,
      preferredModel: cfg.geminiModel,
      timezone: cfg.timezone,
      text: effectiveText,
      mediaBase64,
      mimeType,
      defaultLocation,
      fetchImpl: makeGeminiFetch(cfg, fetchImpl),
    });

    if (!parsed.isTransaction || !parsed.transactions.length) {
      const textReply = parsed.replyText
        ? `🤖 ${escapeHtml(parsed.replyText)}`
        : '🤔 ខ្ញុំមិនទាន់យល់ពីចំនួនទឹកប្រាក់ទេ។ សូមបញ្ជាក់ចំនួនទឹកប្រាក់ និងប្រភេទចំណូល/ចំណាយ (ឧ. "កាហ្វេ 2.5$ ABA")។';
      if (existingStatusMessageId) {
        await tgEditMessage(cfg.botToken, chatId, existingStatusMessageId, textReply, {}, fetchImpl).catch(() =>
          tgSendMessage(cfg.botToken, chatId, textReply, {}, fetchImpl)
        );
      } else {
        await tgSendMessage(cfg.botToken, chatId, textReply, {}, fetchImpl);
      }
      await markInboxDone(db, updateId);
      return;
    }

    // 1) Save durably to Cloudflare D1 SQLite first so data is NEVER lost
    const saved = await insertTransactions(db, parsed.transactions, {
      chatId,
      messageType,
      syncedToSheet: false,
    });
    // Mark inbox item done immediately after durable D1 insert so retry cron never duplicates the transaction!
    await markInboxDone(db, updateId);

    if (!cfg.appsScriptUrl) {
      const body = formatConfirmationHtml(saved, '💾 រក្សាទុកក្នុង Cloud Database រួចរាល់!');
      if (existingStatusMessageId) {
        await tgEditMessage(cfg.botToken, chatId, existingStatusMessageId, body, {}, fetchImpl).catch(() => {});
      } else {
        await tgSendMessage(cfg.botToken, chatId, body, {}, fetchImpl);
      }
      return;
    }

    // 2) Confirm immediately to user, then sync to Google Sheet
    const pendingHtml = formatConfirmationHtml(saved, '⏳ កំពុងបញ្ជូនចូល Google Sheet...');
    let msgId = existingStatusMessageId;
    if (msgId) {
      await tgEditMessage(cfg.botToken, chatId, msgId, pendingHtml, {}, fetchImpl).catch(() => {
        msgId = null;
      });
    }
    if (!msgId) {
      const sent = await tgSendMessage(cfg.botToken, chatId, pendingHtml, {}, fetchImpl);
      msgId = sent?.message_id;
    }

    try {
      await callAppsScript(cfg, { action: 'append', rows: saved.map(toSheetRow) }, fetchImpl);
      await markTransactionsSynced(
        db,
        saved.map((t) => t.id)
      );
      if (msgId) {
        await tgEditMessage(
          cfg.botToken,
          chatId,
          msgId,
          formatConfirmationHtml(saved, '📊 កត់ចូល Google Sheet រួចរាល់!'),
          {},
          fetchImpl
        ).catch(() => {});
      }
      // Also flush any older unsynced rows opportunistically
      void syncPendingD1ToSheet(db, cfg, fetchImpl).catch(() => {});
    } catch (sheetErr) {
      console.warn('[Worker] Sheet sync deferred to D1 queue:', sheetErr.message);
      if (msgId) {
        await tgEditMessage(
          cfg.botToken,
          chatId,
          msgId,
          formatConfirmationHtml(
            saved,
            '💾 រក្សាទុកក្នុង Cloud Database រួចហើយ (Google Sheet នឹង Sync ស្វ័យប្រវត្តិក្នុង ២ នាទី)'
          ),
          {},
          fetchImpl
        ).catch(() => {});
      }
    }
  } catch (err) {
    console.error('[WorkerUpdateError]', err);
    // Queue in D1 for automatic 2-minute Cron retry so transient Gemini/Telegram blips NEVER lose a receipt!
    let statusMsgId = existingStatusMessageId;
    const { willRetry } = await markInboxRetryOrFailed(db, updateId, {
      error: err.message,
      statusMessageId: statusMsgId,
      attempts,
      maxAttempts: 5,
    });

    if (willRetry && !statusMsgId) {
      const notice = await tgSendMessage(
        cfg.botToken,
        chatId,
        '⏳ ប្រព័ន្ធ AI កំពុងមមាញឹកបន្តិច សាររបស់អ្នកត្រូវបានរក្សាទុកក្នុង Queue ហើយនឹងកត់ត្រាស្វ័យប្រវត្តិក្នុងពេលបន្តិចទៀត...',
        {},
        fetchImpl
      ).catch(() => null);
      if (notice?.message_id) {
        await markInboxRetryOrFailed(db, updateId, {
          error: err.message,
          statusMessageId: notice.message_id,
          attempts,
          maxAttempts: 5,
        });
      }
    } else if (!willRetry) {
      const failText = `❌ មិនអាចដំណើរការសារនេះបានទេបន្ទាប់ពីព្យាយាមច្រើនដង៖ <code>${escapeHtml(err.message)}</code>`;
      if (statusMsgId) {
        await tgEditMessage(cfg.botToken, chatId, statusMsgId, failText, {}, fetchImpl).catch(() => {});
      } else {
        await tgSendMessage(cfg.botToken, chatId, failText, {}, fetchImpl).catch(() => {});
      }
    }
  }
}

export async function drainRetryQueueAndSync(db, cfg, fetchImpl = fetch) {
  const retryItems = await getRetryableInboxUpdates(db, 5);
  let retriedCount = 0;

  for (const row of retryItems) {
    try {
      const update = JSON.parse(row.payload_json);
      const claim = await claimInboxUpdate(db, row.update_id, row.chat_id, row.payload_json);
      if (!claim.claimed) continue;
      retriedCount += 1;
      await processTelegramUpdate(db, cfg, update, {
        existingStatusMessageId: claim.statusMessageId || row.status_message_id,
        attempts: claim.attempts,
        fetchImpl,
      });
    } catch (err) {
      console.error('[WorkerRetryCronError]', err.message);
    }
  }

  let sheetSync = { syncedCount: 0 };
  try {
    sheetSync = await syncPendingD1ToSheet(db, cfg, fetchImpl);
  } catch (err) {
    console.warn('[WorkerSheetSyncCronWarning]', err.message);
  }

  await pruneOldInboxRows(db).catch(() => {});
  return { retriedCount, syncedToSheet: sheetSync.syncedCount };
}

// ============================
// HTTP & Cron Entrypoints
// ============================
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    const cfg = getWorkerConfig(env);
    const db = env.DB;

    if (pathname === '/api/health') {
      return jsonResponse({
        ok: true,
        runtime: 'cloudflare-workers',
        alwaysOnEdge: true,
        time: new Date().toISOString(),
      });
    }

    if (pathname === '/webhook/telegram' && request.method === 'POST') {
      const incomingSecret = request.headers.get('x-telegram-bot-api-secret-token') || '';
      if (cfg.webhookSecret && incomingSecret !== cfg.webhookSecret) {
        return jsonResponse({ ok: false, error: 'Invalid webhook secret' }, 403);
      }

      const rawPayload = await request.text();
      let update;
      try {
        update = JSON.parse(rawPayload);
      } catch {
        return jsonResponse({ ok: false, error: 'Invalid JSON' }, 400);
      }

      const msg = update?.message || update?.edited_message || update?.callback_query?.message;
      const chatId = msg?.chat?.id ? String(msg.chat.id) : '';
      const claim = await claimInboxUpdate(db, update?.update_id, chatId, rawPayload);
      if (!claim.claimed) {
        return jsonResponse({ ok: true, duplicate: true });
      }

      ctx.waitUntil(
        processTelegramUpdate(db, cfg, update, {
          existingStatusMessageId: claim.statusMessageId,
          attempts: claim.attempts,
        })
      );
      return jsonResponse({ ok: true });
    }

    if (pathname === '/api/status' && request.method === 'GET') {
      const pendingSyncCount = await countUnsyncedTransactions(db);
      const pendingInboxCount = await countPendingInbox(db);
      const owners = (await kvGet(db, 'owner_chat_ids', [])) || [];
      const currentCycle = getCurrentPayCycleKey(
        new Date(),
        cfg.timezone,
        cfg.schedule.cycleStartDay
      );
      const cycleRange = getPayCycleRange(currentCycle, cfg.schedule.cycleStartDay, cfg.schedule.day);

      return jsonResponse({
        ok: true,
        runtime: 'cloudflare-workers-d1',
        timezone: cfg.timezone,
        currentMonth: getCurrentMonthKey(cfg.timezone),
        currentCycle,
        cycleRange,
        categories: STANDARD_CATEGORIES,
        telegram: {
          configured: Boolean(cfg.botToken),
          mode: 'webhook',
          username: 'my_ai_teller_bot',
          webhookUrl: `${url.origin}/webhook/telegram`,
          ownerChatIds: owners,
          pendingInboxCount,
        },
        ngrok: {
          publicUrl: url.origin,
        },
        gemini: {
          configured: Boolean(cfg.geminiApiKey),
          model: cfg.geminiModel,
        },
        googleSheet: {
          sheetId: cfg.sheetId,
          sheetUrl: cfg.sheetId ? `https://docs.google.com/spreadsheets/d/${cfg.sheetId}/edit` : null,
          mode: cfg.appsScriptUrl ? 'apps_script' : 'local_only',
          appsScriptConfigured: Boolean(cfg.appsScriptUrl),
          pendingSyncCount,
        },
        schedule: cfg.schedule,
        reminders: { waterBill: cfg.waterBill },
      });
    }

    if (pathname === '/api/test-connections' && request.method === 'POST') {
      const results = { gemini: { ok: false }, telegram: { ok: false }, googleSheet: { ok: false } };
      results.gemini = await testGeminiRestConnection({
        apiKey: cfg.geminiApiKey,
        preferredModel: cfg.geminiModel,
        fetchImpl: makeGeminiFetch(cfg),
      });
      try {
        const me = await tgApi(cfg.botToken, 'getMe');
        results.telegram = { ok: true, username: me.username, id: me.id };
      } catch (err) {
        results.telegram = { ok: false, error: err.message };
      }
      try {
        const ping = await callAppsScript(cfg, { action: 'ping' });
        results.googleSheet = { ok: true, mode: 'apps_script', details: ping };
      } catch (err) {
        results.googleSheet = { ok: false, error: err.message };
      }
      return jsonResponse({ ok: true, results });
    }

    if (pathname === '/api/transactions' && request.method === 'GET') {
      const cycle = String(url.searchParams.get('cycle') || '').trim();
      const month = String(url.searchParams.get('month') || '').trim();
      const type = String(url.searchParams.get('type') || '').trim();
      const currency = String(url.searchParams.get('currency') || '').trim();
      const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
      const sourceParam = String(url.searchParams.get('source') || 'auto').trim();

      const range = cycle
        ? getPayCycleRange(cycle, cfg.schedule.cycleStartDay, cfg.schedule.day)
        : null;

      let loaded;
      if (sourceParam === 'd1' || sourceParam === 'local') {
        const txs = range
          ? await getD1TransactionsByRange(db, range.startDate, range.endDate)
          : await getD1TransactionsByMonth(db, month);
        loaded = { transactions: txs, source: 'cloudflare_d1' };
      } else if (range) {
        loaded = await loadTransactionsForDateRange(db, cfg, range.startDate, range.endDate);
      } else {
        loaded = await loadTransactionsForMonth(db, cfg, month);
      }

      const filtered = loaded.transactions.filter((tx) => {
        if (type && tx.type !== type) return false;
        if (currency && tx.currency !== currency) return false;
        if (q) {
          const hay = `${tx.categories} ${tx.description} ${tx.paymentMethod} ${tx.location} ${tx.date}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      filtered.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
      return jsonResponse({
        ok: true,
        source: loaded.source,
        summary: summarizeTransactions(filtered),
        transactions: filtered,
      });
    }

    if (pathname === '/api/transactions' && request.method === 'POST') {
      try {
        const body = await request.json();
        let records = [];
        if (body?.useAi && body?.text) {
          const parsed = await parseFinanceInputWithGemini({
            apiKey: cfg.geminiApiKey,
            preferredModel: cfg.geminiModel,
            timezone: cfg.timezone,
            text: String(body.text),
            fetchImpl: makeGeminiFetch(cfg),
          });
          if (!parsed.isTransaction) {
            return jsonResponse(
              { ok: false, error: parsed.replyText || 'AI could not detect a transaction.' },
              400
            );
          }
          records = parsed.transactions;
        } else {
          records = [body];
        }

        const saved = await insertTransactions(db, records, {
          messageType: body?.useAi ? 'web_ai' : 'web_manual',
          syncedToSheet: false,
        });

        let syncResult = { synced: false };
        if (cfg.appsScriptUrl) {
          try {
            await callAppsScript(cfg, { action: 'append', rows: saved.map(toSheetRow) });
            await markTransactionsSynced(
              db,
              saved.map((t) => t.id)
            );
            syncResult = { synced: true, mode: 'apps_script' };
          } catch (err) {
            syncResult = { synced: false, error: err.message };
          }
        }
        return jsonResponse({ ok: true, transactions: saved, syncResult }, 201);
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message }, 400);
      }
    }

    if (pathname.startsWith('/api/transactions/') && (request.method === 'PUT' || request.method === 'DELETE')) {
      const id = decodeURIComponent(pathname.slice('/api/transactions/'.length));
      if (request.method === 'PUT') {
        const body = await request.json();
        const updated = await updateD1Transaction(db, id, body);
        if (!updated) return jsonResponse({ ok: false, error: 'Not found' }, 404);
        return jsonResponse({ ok: true, transaction: updated });
      }
      const removed = await deleteD1Transaction(db, id);
      if (!removed) return jsonResponse({ ok: false, error: 'Not found' }, 404);
      return jsonResponse({ ok: true, removed });
    }

    if (pathname === '/api/sync' && request.method === 'POST') {
      try {
        const res = await syncPendingD1ToSheet(db, cfg);
        return jsonResponse({ ok: true, ...res });
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message }, 500);
      }
    }

    if (pathname === '/api/report/excel' && request.method === 'GET') {
      const monthKey =
        String(url.searchParams.get('month') || '').trim() ||
        getCurrentPayCycleKey(new Date(), cfg.timezone, cfg.schedule.cycleStartDay);
      const range = getPayCycleRange(monthKey, cfg.schedule.cycleStartDay, cfg.schedule.day);
      const { transactions } = range
        ? await loadTransactionsForDateRange(db, cfg, range.startDate, range.endDate)
        : await loadTransactionsForMonth(db, cfg, monthKey);
      const periodLabel = range
        ? `${formatMonthLabelKhmer(monthKey)} [${range.startDate} → ${range.endDate}]`
        : formatMonthLabelKhmer(monthKey);

      const { bytes, filename } = await buildFastMonthlyExcel(transactions, {
        monthKey,
        periodLabel,
        timezone: cfg.timezone,
      });

      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="${filename}"`,
        },
      });
    }

    if (pathname === '/api/report/send-telegram' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const monthKey =
        String(body?.month || '').trim() ||
        getCurrentPayCycleKey(new Date(), cfg.timezone, cfg.schedule.cycleStartDay);
      const chatIds = body?.chatId ? [String(body.chatId)] : await getTargetChatIds(db, cfg);
      if (!chatIds.length) {
        return jsonResponse({ ok: false, error: 'No Telegram chat ID configured.' }, 400);
      }
      const results = [];
      for (const id of chatIds) {
        results.push(await sendMonthlyExcelReportToChat(db, cfg, id, monthKey));
      }
      return jsonResponse({ ok: true, monthKey, sentTo: chatIds, results });
    }

    if (pathname === '/api/cron/monthly-report') {
      const secret = String(url.searchParams.get('secret') || request.headers.get('x-cron-secret') || '').trim();
      if (cfg.cronSecret && secret !== cfg.cronSecret) {
        return jsonResponse({ ok: false, error: 'Invalid cron secret' }, 403);
      }
      const force = String(url.searchParams.get('force') || '').toLowerCase() === 'true';
      const monthKey = String(url.searchParams.get('month') || '').trim() || null;
      const res = await runScheduledMonthlyCheck(db, cfg, { force, monthKey });
      return jsonResponse({ ok: true, ...res });
    }

    if (pathname === '/api/cron/reminders') {
      const secret = String(url.searchParams.get('secret') || request.headers.get('x-cron-secret') || '').trim();
      if (cfg.cronSecret && secret !== cfg.cronSecret) {
        return jsonResponse({ ok: false, error: 'Invalid cron secret' }, 403);
      }
      const force = String(url.searchParams.get('force') || '').toLowerCase() === 'true';
      const waterBill = await runScheduledWaterBillCheck(db, cfg, { force });
      return jsonResponse({ ok: true, waterBill });
    }

    if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      return env.ASSETS.fetch(request);
    }

    return jsonResponse({ ok: true, service: 'khmer-finance-telegram-bot', runtime: 'cloudflare-workers' });
  },

  async scheduled(_controller, env, ctx) {
    const cfg = getWorkerConfig(env);
    const db = env.DB;

    ctx.waitUntil(
      (async () => {
        await drainRetryQueueAndSync(db, cfg);
        await runScheduledMonthlyCheck(db, cfg);
        await runScheduledWaterBillCheck(db, cfg);
      })()
    );
  },
};
