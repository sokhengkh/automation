import { normalizeTransactionRecord } from '../src/utils/financeUtils.js';

/**
 * Cloudflare D1 (SQLite) durable storage layer for:
 * - telegram_inbox (idempotent update_id deduplication + persistent retry queue)
 * - transactions (durable finance records + Google Sheet sync tracking)
 * - bot_kv (persistent state: recent GPS location, owner chats, monthly report / water bill locks)
 */

function rowToTransaction(row) {
  return {
    id: row.id,
    date: row.date,
    type: row.type,
    categories: row.categories,
    amount: Number(row.amount || 0),
    currency: row.currency,
    description: row.description || '',
    paymentMethod: row.payment_method || '',
    location: row.location || '',
    chatId: row.chat_id || '',
    messageType: row.message_type || 'text',
    syncedToSheet: Boolean(row.synced_to_sheet),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    source: 'cloudflare_d1',
  };
}

export async function claimInboxUpdate(db, updateId, chatId, payloadJson) {
  if (updateId === undefined || updateId === null) {
    return { claimed: true, row: null };
  }
  const nowIso = new Date().toISOString();
  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO telegram_inbox
       (update_id, chat_id, payload_json, status, attempts, created_at, updated_at)
       VALUES (?, ?, ?, 'processing', 1, ?, ?)`
    )
    .bind(Number(updateId), String(chatId || ''), payloadJson, nowIso, nowIso)
    .run();

  if ((res?.meta?.changes || 0) > 0) {
    return { claimed: true, isRetry: false, statusMessageId: null, attempts: 1 };
  }

  const existing = await db
    .prepare(`SELECT status, attempts, status_message_id, updated_at FROM telegram_inbox WHERE update_id = ?`)
    .bind(Number(updateId))
    .first();

  if (!existing) {
    return { claimed: false };
  }

  // If already completed or actively processing within last 90s, ignore duplicate webhook delivery
  const ageMs = Date.now() - new Date(existing.updated_at || 0).getTime();
  if (existing.status === 'done' || existing.status === 'failed') {
    return { claimed: false, duplicate: true };
  }
  if (existing.status === 'processing' && ageMs < 90_000) {
    return { claimed: false, inProgress: true };
  }

  const nextAttempts = Number(existing.attempts || 1) + 1;
  await db
    .prepare(`UPDATE telegram_inbox SET status = 'processing', attempts = ?, updated_at = ? WHERE update_id = ?`)
    .bind(nextAttempts, nowIso, Number(updateId))
    .run();

  return {
    claimed: true,
    isRetry: true,
    statusMessageId: existing.status_message_id || null,
    attempts: nextAttempts,
  };
}

export async function markInboxDone(db, updateId) {
  if (updateId === undefined || updateId === null) return;
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `UPDATE telegram_inbox
       SET status = 'done', payload_json = '{}', last_error = '', updated_at = ?
       WHERE update_id = ?`
    )
    .bind(nowIso, Number(updateId))
    .run();
}

export async function markInboxRetryOrFailed(
  db,
  updateId,
  { error = '', statusMessageId = null, attempts = 1, maxAttempts = 6 } = {}
) {
  if (updateId === undefined || updateId === null) return { willRetry: false };
  const nowIso = new Date().toISOString();
  const willRetry = attempts < maxAttempts;
  const nextStatus = willRetry ? 'retry_pending' : 'failed';
  const delaySec = Math.min(300, 30 * attempts);
  const nextRetryAt = Math.floor(Date.now() / 1000) + delaySec;

  await db
    .prepare(
      `UPDATE telegram_inbox
       SET status = ?, status_message_id = COALESCE(?, status_message_id),
           last_error = ?, next_retry_at = ?, updated_at = ?
       WHERE update_id = ?`
    )
    .bind(
      nextStatus,
      statusMessageId ? Number(statusMessageId) : null,
      String(error || '').slice(0, 500),
      nextRetryAt,
      nowIso,
      Number(updateId)
    )
    .run();

  return { willRetry, nextStatus };
}

export async function getRetryableInboxUpdates(db, limit = 5) {
  const nowSec = Math.floor(Date.now() / 1000);
  const staleIso = new Date(Date.now() - 95_000).toISOString();

  const { results } = await db
    .prepare(
      `SELECT update_id, chat_id, payload_json, attempts, status_message_id
       FROM telegram_inbox
       WHERE ((status = 'retry_pending' AND next_retry_at <= ?)
              OR (status = 'processing' AND updated_at <= ?))
         AND attempts < 6
         AND payload_json != '{}'
       ORDER BY created_at ASC
       LIMIT ?`
    )
    .bind(nowSec, staleIso, limit)
    .all();

  return results || [];
}

export async function pruneOldInboxRows(db) {
  const cutoffIso = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString();
  await db
    .prepare(`DELETE FROM telegram_inbox WHERE status IN ('done', 'failed') AND updated_at < ?`)
    .bind(cutoffIso)
    .run();
}

export async function insertTransactions(db, records, meta = {}) {
  const nowIso = new Date().toISOString();
  const created = [];
  const statements = [];

  for (const rec of records) {
    const norm = normalizeTransactionRecord(rec);
    const id = rec.id || crypto.randomUUID();
    const synced = meta.syncedToSheet ? 1 : 0;
    const item = {
      id,
      ...norm,
      chatId: meta.chatId ? String(meta.chatId) : '',
      messageType: meta.messageType || 'text',
      syncedToSheet: Boolean(synced),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    created.push(item);

    statements.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO transactions
           (id, date, type, categories, amount, currency, description, payment_method, location, chat_id, message_type, synced_to_sheet, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          item.id,
          item.date,
          item.type,
          item.categories,
          item.amount,
          item.currency,
          item.description,
          item.paymentMethod,
          item.location,
          item.chatId,
          item.messageType,
          synced,
          nowIso,
          nowIso
        )
    );
  }

  if (statements.length > 0) {
    await db.batch(statements);
  }
  return created;
}

export async function markTransactionsSynced(db, ids = []) {
  if (!ids.length) return;
  const nowIso = new Date().toISOString();
  const stmts = ids.map((id) =>
    db
      .prepare(`UPDATE transactions SET synced_to_sheet = 1, updated_at = ? WHERE id = ?`)
      .bind(nowIso, id)
  );
  await db.batch(stmts);
}

export async function getUnsyncedTransactions(db, limit = 40) {
  const { results } = await db
    .prepare(
      `SELECT * FROM transactions
       WHERE synced_to_sheet = 0
       ORDER BY created_at ASC
       LIMIT ?`
    )
    .bind(limit)
    .all();
  return (results || []).map(rowToTransaction);
}

export async function countUnsyncedTransactions(db) {
  const row = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM transactions WHERE synced_to_sheet = 0`)
    .first();
  return Number(row?.cnt || 0);
}

export async function countPendingInbox(db) {
  const row = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM telegram_inbox WHERE status IN ('processing', 'retry_pending')`)
    .first();
  return Number(row?.cnt || 0);
}

export async function getD1TransactionsByRange(db, startDate, endDate) {
  const { results } = await db
    .prepare(
      `SELECT * FROM transactions
       WHERE substr(date, 1, 10) >= ? AND substr(date, 1, 10) <= ?
       ORDER BY date DESC`
    )
    .bind(startDate, endDate)
    .all();
  return (results || []).map(rowToTransaction);
}

export async function getD1TransactionsByMonth(db, monthKey) {
  if (!monthKey) {
    const { results } = await db
      .prepare(`SELECT * FROM transactions ORDER BY date DESC LIMIT 500`)
      .all();
    return (results || []).map(rowToTransaction);
  }
  const { results } = await db
    .prepare(`SELECT * FROM transactions WHERE substr(date, 1, 7) = ? ORDER BY date DESC`)
    .bind(monthKey)
    .all();
  return (results || []).map(rowToTransaction);
}

export async function updateD1Transaction(db, id, updates) {
  const existing = await db.prepare(`SELECT * FROM transactions WHERE id = ?`).bind(id).first();
  if (!existing) return null;
  const current = rowToTransaction(existing);
  const merged = normalizeTransactionRecord({ ...current, ...updates });
  const nowIso = new Date().toISOString();

  await db
    .prepare(
      `UPDATE transactions
       SET date = ?, type = ?, categories = ?, amount = ?, currency = ?, description = ?, payment_method = ?, location = ?, updated_at = ?
       WHERE id = ?`
    )
    .bind(
      merged.date,
      merged.type,
      merged.categories,
      merged.amount,
      merged.currency,
      merged.description,
      merged.paymentMethod,
      merged.location,
      nowIso,
      id
    )
    .run();

  return { ...current, ...merged, updatedAt: nowIso };
}

export async function deleteD1Transaction(db, id) {
  const existing = await db.prepare(`SELECT * FROM transactions WHERE id = ?`).bind(id).first();
  if (!existing) return null;
  await db.prepare(`DELETE FROM transactions WHERE id = ?`).bind(id).run();
  return rowToTransaction(existing);
}

export async function removeLastD1TransactionForChat(db, chatId) {
  const target = String(chatId || '');
  const existing = target
    ? await db
        .prepare(`SELECT * FROM transactions WHERE chat_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
        .bind(target)
        .first()
    : await db
        .prepare(`SELECT * FROM transactions ORDER BY created_at DESC, rowid DESC LIMIT 1`)
        .first();

  if (!existing) return null;
  await db.prepare(`DELETE FROM transactions WHERE id = ?`).bind(existing.id).run();
  return rowToTransaction(existing);
}

export async function attachLocationToRecentD1Transactions(db, chatId, locationLabel, maxAgeMs = 2 * 60 * 1000) {
  const cutoffIso = new Date(Date.now() - maxAgeMs).toISOString();
  const { results } = await db
    .prepare(
      `SELECT * FROM transactions
       WHERE chat_id = ? AND created_at >= ? AND (location IS NULL OR location = '')
       ORDER BY created_at ASC`
    )
    .bind(String(chatId), cutoffIso)
    .all();

  const rows = results || [];
  if (!rows.length) return [];

  const nowIso = new Date().toISOString();
  const stmts = rows.map((r) =>
    db
      .prepare(`UPDATE transactions SET location = ?, updated_at = ? WHERE id = ?`)
      .bind(locationLabel, nowIso, r.id)
  );
  await db.batch(stmts);
  return rows.map((r) => ({ ...rowToTransaction(r), location: locationLabel }));
}

export async function kvGet(db, key, fallback = null) {
  const row = await db.prepare(`SELECT value_json FROM bot_kv WHERE key = ?`).bind(key).first();
  if (!row) return fallback;
  try {
    return JSON.parse(row.value_json);
  } catch {
    return fallback;
  }
}

export async function kvSet(db, key, value) {
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO bot_kv (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    )
    .bind(key, JSON.stringify(value), nowIso)
    .run();
}

export async function registerOwnerChat(db, chatId) {
  const id = String(chatId);
  const current = (await kvGet(db, 'owner_chat_ids', [])) || [];
  if (!current.includes(id)) {
    current.push(id);
    await kvSet(db, 'owner_chat_ids', current);
  }
  return current;
}

export async function setRecentChatLocation(db, chatId, locationData) {
  await kvSet(db, `recent_location:${chatId}`, {
    ...locationData,
    savedAt: Date.now(),
  });
}

export async function getRecentChatLocation(db, chatId, maxAgeMs = 30 * 60 * 1000) {
  const entry = await kvGet(db, `recent_location:${chatId}`, null);
  if (!entry) return '';
  if (Date.now() - Number(entry.savedAt || 0) > maxAgeMs) return '';
  return entry.label || '';
}
