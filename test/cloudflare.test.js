import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import ExcelJS from 'exceljs';

import { SHEET_HEADERS } from '../src/utils/financeUtils.js';
import { buildFastMonthlyExcel } from '../cloudflare/xlsxBuilder.js';
import { parseFinanceInputWithGemini } from '../cloudflare/geminiRest.js';
import worker, {
  drainRetryQueueAndSync,
  processTelegramUpdate,
} from '../cloudflare/worker.js';

/**
 * Lightweight adapter wrapping Node's built-in SQLite DatabaseSync
 * with Cloudflare D1's asynchronous prepare/bind/run/first/all/batch interface.
 */
async function createMockD1() {
  const sqlite = new DatabaseSync(':memory:');
  const schemaSql = await fs.readFile(
    path.resolve('cloudflare/schema.sql'),
    'utf8'
  );
  sqlite.exec(schemaSql);

  function makePrepared(sql, boundArgs = []) {
    return {
      bind(...args) {
        return makePrepared(sql, args);
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...boundArgs);
        return {
          success: true,
          meta: {
            changes: Number(info.changes || 0),
            last_row_id: Number(info.lastInsertRowid || 0),
          },
        };
      },
      async first() {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...boundArgs);
        return row === undefined ? null : row;
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const results = stmt.all(...boundArgs);
        return { success: true, results };
      },
    };
  }

  return {
    prepare(sql) {
      return makePrepared(sql);
    },
    async batch(statements) {
      const out = [];
      for (const s of statements) {
        out.push(await s.run());
      }
      return out;
    },
  };
}

test('cloudflare xlsxBuilder: builds valid 2-sheet styled .xlsx readable by ExcelJS in minimal CPU time', async () => {
  const txs = Array.from({ length: 80 }, (_, idx) => ({
    date: `2026-12-${String((idx % 27) + 1).padStart(2, '0')} 08:00`,
    type: idx === 0 ? 'ចំណូល' : 'ចំណាយ',
    categories: idx === 0 ? 'Salary (ប្រាក់ខែ)' : 'Food & Drink (អាហារ)',
    amount: idx === 0 ? 850 : 5000,
    currency: idx === 0 ? '$' : '៛',
    description: idx === 0 ? 'Salary & Bonus <Dec>' : 'កាហ្វេ "TEST COFFEE 2"',
    paymentMethod: 'ABA',
    location: 'TEST COFFEE 2 & BKK1',
  }));

  // Warmup once, then measure active generation speed
  await buildFastMonthlyExcel(txs.slice(0, 2), { monthKey: '2026-12' });

  const t0 = performance.now();
  const { bytes, filename, summary } = await buildFastMonthlyExcel(txs, {
    monthKey: '2026-12',
    periodLabel: 'ធ្នូ 2026 (2026-12) [2026-11-28 → 2026-12-27]',
  });
  const elapsedMs = performance.now() - t0;

  assert.equal(filename, 'Finance_Report_2026-12.xlsx');
  assert.equal(summary.count, 80);
  assert.equal(summary.totals.USD.income, 850);
  assert.equal(summary.totals.KHR.expense, 79 * 5000);
  assert.ok(bytes.byteLength > 1500, 'Expected non-empty compressed .xlsx archive');
  assert.ok(elapsedMs < 80, `Expected ultra-fast generation, took ${elapsedMs.toFixed(2)}ms`);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(bytes));

  assert.equal(wb.worksheets.length, 2);
  assert.equal(wb.worksheets[0].name, 'Summary (សរុប)');
  assert.equal(wb.worksheets[1].name, 'Transactions (លម្អិត)');

  const detail = wb.getWorksheet('Transactions (លម្អិត)');
  assert.deepEqual(detail.getRow(1).values.slice(1), SHEET_HEADERS);
  assert.equal(detail.getRow(1).getCell(1).font.name, 'Kantumruy Pro');
  assert.equal(detail.getRow(2).getCell(4).value, 850);
  assert.equal(detail.getRow(2).getCell(6).value, 'Salary & Bonus <Dec>');
  assert.equal(detail.getRow(3).getCell(4).value, 5000);
  assert.equal(detail.getRow(3).getCell(8).value, 'TEST COFFEE 2 & BKK1');
});

test('cloudflare geminiRest: auto-falls back on 503/bad JSON and rescues receipt photos via full Flash model', async () => {
  const calledUrls = [];
  const mockFetch = async (url) => {
    calledUrls.push(url);
    if (url.includes('gemini-3.5-flash-lite')) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      isTransaction: false,
                      replyText: 'មើលមិនច្បាស់',
                      transactions: [],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    isTransaction: true,
                    replyText: 'កាហ្វេ 5000៛',
                    transactions: [
                      {
                        date: '2026-12-24 07:55',
                        type: 'ចំណាយ',
                        categories: 'Food & Drink (អាហារ)',
                        amount: 5000,
                        currency: '៛',
                        description: 'ទូទាត់ KHQR',
                        paymentMethod: 'ACLEDA',
                        location: 'TEST COFFEE 2',
                      },
                    ],
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200 }
    );
  };

  const res = await parseFinanceInputWithGemini({
    apiKey: 'fake-key',
    preferredModel: 'gemini-3.5-flash-lite',
    mediaBase64: Buffer.from('receipt-bytes').toString('base64'),
    mimeType: 'image/jpeg',
    fetchImpl: mockFetch,
  });

  assert.equal(res.isTransaction, true);
  assert.equal(res.modelUsed, 'gemini-3.5-flash');
  assert.equal(res.transactions[0].amount, 5000);
  assert.equal(res.transactions[0].location, 'TEST COFFEE 2');
  assert.equal(calledUrls.length, 2);
});

test('cloudflare worker + D1 queue: deduplicates webhooks and recovers receipts automatically after Gemini & Sheet outages', async () => {
  const db = await createMockD1();
  const env = {
    DB: db,
    TIMEZONE: 'Asia/Phnom_Penh',
    TELEGRAM_BOT_TOKEN: 'test-token',
    TELEGRAM_WEBHOOK_SECRET: 'sec-123',
    TELEGRAM_ALLOWED_CHAT_IDS: '5947328123',
    GEMINI_API_KEY: 'gem-key',
    GEMINI_MODEL: 'gemini-3.5-flash-lite',
    GOOGLE_SHEET_ID: 'sheet-id',
    GOOGLE_APPS_SCRIPT_URL: 'https://script.google.com/macros/s/fake/exec',
    GOOGLE_APPS_SCRIPT_SECRET: 'sheet-sec',
  };

  let geminiOutage = true;
  let sheetOutage = true;
  const tgCalls = [];
  const sheetAppends = [];

  const mockFetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org/bottest-token/')) {
      const method = u.split('/').pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      tgCalls.push({ method, body });
      if (method === 'getFile') {
        return new Response(JSON.stringify({ ok: true, result: { file_path: 'photos/slip.jpg' } }));
      }
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 100 + tgCalls.length } })
      );
    }
    if (u.includes('api.telegram.org/file/bottest-token/')) {
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    }
    if (u.includes('generativelanguage.googleapis.com')) {
      if (geminiOutage) {
        return new Response('{"error":{"code":503,"status":"UNAVAILABLE"}}', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      isTransaction: true,
                      replyText: 'OK',
                      transactions: [
                        {
                          date: '2026-12-24 08:30',
                          type: 'ចំណាយ',
                          categories: 'Food & Drink (អាហារ)',
                          amount: 5000,
                          currency: '៛',
                          description: 'កាហ្វេព្រឹក',
                          paymentMethod: 'ABA',
                          location: 'TEST COFFEE 2',
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes('script.google.com')) {
      if (sheetOutage) {
        return new Response('<!DOCTYPE html>502 Bad Gateway', { status: 502 });
      }
      const payload = JSON.parse(opts.body);
      if (payload.action === 'append') {
        sheetAppends.push(...payload.rows);
      }
      return new Response(JSON.stringify({ ok: true, appended: (payload.rows || []).length }));
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const photoUpdate = {
    update_id: 88001,
    message: {
      chat: { id: 5947328123 },
      photo: [{ file_id: 'file_small', file_size: 12000 }, { file_id: 'file_large', file_size: 180000 }],
    },
  };

  // 1) Webhook endpoint checks secret & deduplicates identical update_id
  const tasks = [];
  const ctx = { waitUntil: (p) => tasks.push(p) };
  const origFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    const res1 = await worker.fetch(
      new Request('https://bot.workers.dev/webhook/telegram', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-telegram-bot-api-secret-token': 'sec-123',
        },
        body: JSON.stringify(photoUpdate),
      }),
      env,
      ctx
    );
    assert.equal(res1.status, 200);

    // Immediate duplicate retry from Telegram is blocked at D1 inbox gate
    const resDup = await worker.fetch(
      new Request('https://bot.workers.dev/webhook/telegram', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-telegram-bot-api-secret-token': 'sec-123',
        },
        body: JSON.stringify(photoUpdate),
      }),
      env,
      ctx
    );
    const dupBody = await resDup.json();
    assert.equal(dupBody.duplicate, true);

    await Promise.all(tasks);
  } finally {
    globalThis.fetch = origFetch;
  }

  // Because Gemini had a 503 outage, inbox item must be saved in D1 as 'retry_pending' (NOT lost!)
  const inboxRow = await db
    .prepare('SELECT status, status_message_id FROM telegram_inbox WHERE update_id = 88001')
    .first();
  assert.equal(inboxRow.status, 'retry_pending');
  assert.ok(inboxRow.status_message_id > 0);

  // 2) Now Gemini recovers, while Google Sheet still has a 502 outage -> Cron retries & saves transaction into D1!
  geminiOutage = false;
  await db.prepare('UPDATE telegram_inbox SET next_retry_at = 0 WHERE update_id = 88001').run();

  const cfgForCron = {
    timezone: 'Asia/Phnom_Penh',
    botToken: 'test-token',
    webhookSecret: 'sec-123',
    cronSecret: 'sec-123',
    allowedChatIds: ['5947328123'],
    geminiApiKey: 'gem-key',
    geminiModel: 'gemini-3.5-flash-lite',
    sheetId: 'sheet-id',
    sheetTab: 'Transactions',
    appsScriptUrl: 'https://script.google.com/macros/s/fake/exec',
    appsScriptSecret: 'sheet-sec',
    schedule: { day: 27, cycleStartDay: 28, hour: 16, minute: 0 },
    waterBill: { enabled: true, anchorMonth: '2027-01', startDay: 16, endDay: 18, hour: 9, minute: 0 },
  };

  const cronRun1 = await drainRetryQueueAndSync(db, cfgForCron, mockFetch);
  assert.equal(cronRun1.retriedCount, 1);

  // Transaction is now durably saved in D1 (synced_to_sheet = 0 because Sheet was 502), and inbox is 'done'!
  const inboxAfter = await db
    .prepare('SELECT status FROM telegram_inbox WHERE update_id = 88001')
    .first();
  assert.equal(inboxAfter.status, 'done');

  const d1TxsBeforeSheet = await db.prepare('SELECT * FROM transactions').all();
  assert.equal(d1TxsBeforeSheet.results.length, 1);
  assert.equal(d1TxsBeforeSheet.results[0].amount, 5000);
  assert.equal(d1TxsBeforeSheet.results[0].synced_to_sheet, 0);

  // 3) Next Cron tick: Google Sheet recovers -> unsynced D1 row is pushed to Google Sheet automatically (0 duplicates!)
  sheetOutage = false;
  const cronRun2 = await drainRetryQueueAndSync(db, cfgForCron, mockFetch);
  assert.equal(cronRun2.retriedCount, 0);
  assert.equal(cronRun2.syncedToSheet, 1);
  assert.equal(sheetAppends.length, 1);
  assert.equal(sheetAppends[0][3], 5000);

  const d1TxsAfterSheet = await db.prepare('SELECT * FROM transactions').all();
  assert.equal(d1TxsAfterSheet.results[0].synced_to_sheet, 1);
});
