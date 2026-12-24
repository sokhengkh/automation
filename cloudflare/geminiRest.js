import { getNowDateTimeString, getTodayDateString } from '../src/utils/dateUtils.js';
import { normalizeTransactionRecord, STANDARD_CATEGORIES } from '../src/utils/financeUtils.js';

/**
 * Lightweight, zero-SDK Gemini REST client for Cloudflare Workers.
 * Uses native fetch() (~0.2ms CPU) + automatic multi-model fallback + receipt/voice rescue.
 */

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    isTransaction: {
      type: 'boolean',
      description: 'True if the input describes one or more income/expense transactions or a receipt; false otherwise.',
    },
    replyText: {
      type: 'string',
      description: 'Short helpful Khmer/English summary, transcript, or reason if not a transaction.',
    },
    transactions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          date: {
            type: 'string',
            description: 'Transaction date/time in YYYY-MM-DD HH:mm format.',
          },
          type: {
            type: 'string',
            enum: ['ចំណូល', 'ចំណាយ'],
          },
          categories: {
            type: 'string',
            description: `Best matching category from: ${STANDARD_CATEGORIES.join(', ')}`,
          },
          amount: {
            type: 'number',
          },
          currency: {
            type: 'string',
            enum: ['$', '៛'],
          },
          description: {
            type: 'string',
          },
          paymentMethod: {
            type: 'string',
          },
          location: {
            type: 'string',
          },
        },
        required: ['date', 'type', 'categories', 'amount', 'currency', 'description', 'paymentMethod', 'location'],
      },
    },
  },
  required: ['isTransaction', 'replyText', 'transactions'],
};

const FALLBACK_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-2.5-flash',
  'gemini-flash-latest',
];

const UPGRADE_MODELS = ['gemini-3.5-flash', 'gemini-2.5-flash'];

function buildSystemInstruction(timeZone) {
  const nowStr = getNowDateTimeString(timeZone);
  const todayStr = getTodayDateString(timeZone);

  return `You are a bilingual Khmer & English Personal Finance AI Assistant in Cambodia.
Current local date/time (${timeZone}): ${nowStr} (Today is ${todayStr}).

Extract ALL income or expense transactions from the user's text, Khmer/English voice recording, or receipt image/PDF into JSON.

Rules:
1. Understand Khmer, English, mixed Khmer+English, Khmer numerals (១២០០០), colloquial amounts ("២ម៉ឺន"=20000, "៥ពាន់"=5000, "20k"=20000).
2. Currency: Only "$" (USD/dollar/ដុល្លារ) or "៛" (KHR/riel/រៀល). If omitted: >= 500 multiples of 100 are usually "៛"; small amounts like 2.5, 15, 50 are usually "$".
3. Type: "ចំណូល" for salary/income/received funds; "ចំណាយ" for purchases/bills/transfers out.
4. Categories: Prefer one of: ${STANDARD_CATEGORIES.join(', ')}.
5. Date: "YYYY-MM-DD HH:mm". Extract receipt date/time if shown; "ម្សិលមិញ" = subtract 1 day from ${todayStr}; otherwise "${nowStr}".
6. Payment Method: Extract ABA, ACLEDA, Wing, KHQR, Cash, Card, etc. if shown/mentioned; else "".
7. Location: Extract shop, merchant, recipient, branch, or place from text, voice, receipts, or ABA/ACLEDA/KHQR screenshots (e.g. "To: TEST COFFEE 2" -> "TEST COFFEE 2"). Else "".
8. Multiple separate items -> multiple entries in "transactions". Single receipt with line items -> ONE combined total transaction.
9. Bank transfer & QR payment screenshots (ABA, ACLEDA, Wing, KHQR/Bakong, POS slips, bills) ARE valid transactions (isTransaction=true, default "ចំណាយ" unless clearly received).
10. If truly NOT a transaction, set isTransaction=false, transactions=[], and explain politely in Khmer inside replyText.`;
}

function parseJsonResponse(rawText) {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) {
    throw new Error('Gemini returned empty JSON response');
  }
  return JSON.parse(cleaned);
}

function isRetryableStatusOrError(status, err) {
  if (status === 404 || status === 408 || status === 429 || status >= 500) return true;
  if (err instanceof SyntaxError) return true;
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    err?.name === 'AbortError' ||
    err?.name === 'TimeoutError' ||
    msg.includes('fetch failed') ||
    msg.includes('timeout') ||
    msg.includes('aborted') ||
    msg.includes('empty json') ||
    msg.includes('unexpected') ||
    msg.includes('unavailable') ||
    msg.includes('high demand') ||
    msg.includes('overloaded')
  );
}

async function callGeminiModel({
  apiKey,
  model,
  parts,
  systemInstruction,
  expectJson = true,
  timeoutMs = 16000,
  fetchImpl = fetch,
}) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const generationConfig = expectJson
    ? {
        temperature: 0.1,
        responseMimeType: 'application/json',
        responseJsonSchema: RESPONSE_SCHEMA,
      }
    : { temperature: 0 };

  if (model.startsWith('gemini-2.5-')) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const body = {
    contents: [{ role: 'user', parts }],
    ...(systemInstruction
      ? { systemInstruction: { parts: [{ text: systemInstruction }] } }
      : {}),
    generationConfig,
  };

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const rawBody = await res.text();
  if (!res.ok) {
    const err = new Error(`Gemini ${model} HTTP ${res.status}: ${rawBody.slice(0, 220)}`);
    err.status = res.status;
    throw err;
  }

  const data = JSON.parse(rawBody);
  const textParts = data?.candidates?.[0]?.content?.parts || [];
  const combinedText = textParts
    .map((p) => (typeof p?.text === 'string' && !p?.thought ? p.text : ''))
    .join('')
    .trim();

  if (!expectJson) {
    return { text: combinedText, modelUsed: model };
  }

  return {
    parsedJson: parseJsonResponse(combinedText),
    modelUsed: model,
  };
}

export async function parseFinanceInputWithGemini({
  apiKey,
  preferredModel = 'gemini-3.5-flash-lite',
  timezone = 'Asia/Phnom_Penh',
  text = '',
  mediaBase64 = '',
  mimeType = '',
  defaultLocation = '',
  fetchImpl = fetch,
}) {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured');
  }

  const parts = [];
  const hasMedia = Boolean(mediaBase64 && mimeType);
  if (hasMedia) {
    parts.push({
      inlineData: {
        mimeType,
        data: mediaBase64,
      },
    });
  }

  const promptText = text
    ? `User input / caption: ${text}`
    : mimeType.startsWith('audio/')
      ? 'Transcribe this Khmer/English voice message and extract all income/expense transactions.'
      : 'Read this receipt/document/image carefully and extract the income/expense transaction details.';
  parts.push({ text: promptText });

  const systemInstruction = buildSystemInstruction(timezone);
  const modelsToTry = [...new Set([preferredModel, ...FALLBACK_MODELS].filter(Boolean))];
  const timeoutMs = hasMedia ? 18000 : 12000;

  let winner = null;
  let lastError = null;

  for (const model of modelsToTry) {
    try {
      winner = await callGeminiModel({
        apiKey,
        model,
        parts,
        systemInstruction,
        expectJson: true,
        timeoutMs,
        fetchImpl,
      });
      break;
    } catch (err) {
      lastError = err;
      if (!isRetryableStatusOrError(err?.status || 0, err)) {
        throw err;
      }
    }
  }

  if (!winner) {
    const finalErr = lastError || new Error('All Gemini Flash models failed temporarily');
    finalErr.retryable = true;
    throw finalErr;
  }

  const defaultDate = getNowDateTimeString(timezone);
  const normalizeList = (payload) =>
    Array.isArray(payload?.transactions)
      ? payload.transactions
          .map((tx) => normalizeTransactionRecord(tx, { defaultDate, defaultLocation }))
          .filter((tx) => tx.amount > 0)
      : [];

  let transactions = normalizeList(winner.parsedJson);
  let finalJson = winner.parsedJson;
  let modelUsed = winner.modelUsed;

  // If a Lite model failed to detect an amount on a receipt image/PDF/voice note, verify once with a full Flash model
  if (transactions.length === 0 && hasMedia && String(modelUsed).includes('lite')) {
    for (const fullModel of UPGRADE_MODELS) {
      try {
        const upgraded = await callGeminiModel({
          apiKey,
          model: fullModel,
          parts,
          systemInstruction,
          expectJson: true,
          timeoutMs: 18000,
          fetchImpl,
        });
        const upgradedTxs = normalizeList(upgraded.parsedJson);
        if (upgradedTxs.length > 0) {
          transactions = upgradedTxs;
          finalJson = upgraded.parsedJson;
          modelUsed = upgraded.modelUsed;
        }
        break;
      } catch {
        // Ignore secondary upgrade errors and return primary response
      }
    }
  }

  return {
    isTransaction: Boolean(finalJson?.isTransaction) && transactions.length > 0,
    replyText: String(finalJson?.replyText || '').trim(),
    transactions,
    modelUsed,
  };
}

export async function testGeminiRestConnection({
  apiKey,
  preferredModel = 'gemini-3.5-flash-lite',
  fetchImpl = fetch,
}) {
  if (!apiKey) return { ok: false, error: 'GEMINI_API_KEY missing' };
  const models = [...new Set([preferredModel, ...FALLBACK_MODELS].filter(Boolean))];
  let lastErr;
  for (const model of models) {
    try {
      const res = await callGeminiModel({
        apiKey,
        model,
        parts: [{ text: 'Reply with OK only.' }],
        systemInstruction: '',
        expectJson: false,
        timeoutMs: 10000,
        fetchImpl,
      });
      return { ok: true, reply: res.text, model: res.modelUsed };
    } catch (err) {
      lastErr = err;
    }
  }
  return { ok: false, error: lastErr?.message || 'Gemini connection failed' };
}
