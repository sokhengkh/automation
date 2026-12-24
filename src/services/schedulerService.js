import cron from 'node-cron';
import { config } from '../config.js';
import {
  getCurrentPayCycleKey,
  isMonthlyReportDay,
  isWaterBillReminderWindow,
  isWithinScheduleWindow,
} from '../utils/dateUtils.js';
import { isWaterBillTransaction } from '../utils/financeUtils.js';
import { sheetsService } from './sheetsService.js';
import { storageService } from './storageService.js';
import { telegramService } from './telegramService.js';

export class SchedulerService {
  constructor({
    storage = storageService,
    telegram = telegramService,
    sheets = sheetsService,
    scheduleConfig = config.schedule,
    remindersConfig = config.reminders,
    keepAliveConfig = config.keepAlive,
    publicUrl = null,
    fetchImpl = globalThis.fetch,
    timezone = config.timezone,
  } = {}) {
    this.storage = storage;
    this.telegram = telegram;
    this.sheets = sheets;
    this.scheduleConfig = scheduleConfig;
    this.remindersConfig = remindersConfig;
    this.keepAliveConfig = keepAliveConfig;
    this._explicitPublicUrl = publicUrl;
    this.fetchImpl = fetchImpl;
    this.timezone = timezone;
    this.task = null;
    this.waterTask = null;
    this.keepAliveTimer = null;
    this.keepAliveStats = {
      enabled: false,
      targetUrl: null,
      intervalMs: Number(keepAliveConfig?.intervalMs || 8 * 60 * 1000),
      pingCount: 0,
      lastPingAt: null,
      lastPingOk: null,
      lastError: null,
    };
    this._monthlyLock = Promise.resolve();
    this._waterLock = Promise.resolve();
  }

  getKeepAliveTargetUrl() {
    const rawBase = String(
      this._explicitPublicUrl !== null && this._explicitPublicUrl !== undefined
        ? this._explicitPublicUrl
        : config.publicUrl || ''
    )
      .trim()
      .replace(/\/+$/, '');
    if (!rawBase || !/^https?:\/\//i.test(rawBase)) return '';
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(rawBase)) return '';
    return `${rawBase}/api/health`;
  }

  getKeepAliveStatus() {
    return { ...this.keepAliveStats };
  }

  async runKeepAlivePing() {
    const targetUrl = this.getKeepAliveTargetUrl();
    if (!targetUrl) {
      return { skipped: true, reason: 'No public cloud URL configured' };
    }

    let pingOk = false;
    let pingErr = null;
    try {
      const res = await this.fetchImpl(`${targetUrl}?source=self-keepalive&ts=${Date.now()}`, {
        method: 'GET',
        headers: {
          'Cache-Control': 'no-cache, no-store',
          'User-Agent': 'KhmerFinanceBot-SelfKeepAlive/1.0',
        },
        signal: AbortSignal.timeout(20000),
      });
      pingOk = res.ok;
      if (!res.ok) {
        pingErr = `HTTP ${res.status}`;
      }
    } catch (err) {
      pingErr = err.message;
    }

    this.keepAliveStats.pingCount += 1;
    this.keepAliveStats.lastPingAt = new Date().toISOString();
    this.keepAliveStats.lastPingOk = pingOk;
    this.keepAliveStats.lastError = pingErr;

    // Opportunistically flush any unsynced local transactions before Render container rotation
    try {
      if (this.storage && this.sheets && typeof this.storage.getAllTransactions === 'function') {
        const all = await this.storage.getAllTransactions();
        if (Array.isArray(all) && all.some((tx) => !tx.syncedToSheet)) {
          await this.sheets.syncPending();
        }
      }
    } catch (err) {
      console.warn('[KeepAlive] Pending sheet sync retry failed:', err.message);
    }

    // Opportunistically verify Telegram webhook queue is healthy and not stuck in backoff
    try {
      if (this.telegram && typeof this.telegram.checkWebhookHealth === 'function') {
        await this.telegram.checkWebhookHealth();
      }
    } catch (err) {
      console.warn('[KeepAlive] Webhook health check warning:', err.message);
    }

    return { skipped: false, ok: pingOk, targetUrl, ...(pingErr ? { error: pingErr } : {}) };
  }

  _enqueueMonthly(fn) {
    const next = this._monthlyLock.then(fn, fn);
    this._monthlyLock = next.catch(() => {});
    return next;
  }

  _enqueueWater(fn) {
    const next = this._waterLock.then(fn, fn);
    this._waterLock = next.catch(() => {});
    return next;
  }

  async runMonthlyCheck({ force = false, monthKey = null, now = new Date() } = {}) {
    return this._enqueueMonthly(async () => {
      if (!force && (this.telegram?.mode === 'standby_cloudflare' || config.telegram.mode === 'disabled')) {
        return { skipped: true, reason: 'Primary bot active on Cloudflare Workers' };
      }
      const targetMonth =
        monthKey || getCurrentPayCycleKey(now, this.timezone, this.scheduleConfig.cycleStartDay);

      if (!force && !isMonthlyReportDay(now, this.timezone, this.scheduleConfig.day)) {
        return {
          skipped: true,
          reason: `Not monthly report day (day ${this.scheduleConfig.day})`,
        };
      }

      if (
        !force &&
        !isWithinScheduleWindow(
          now,
          this.timezone,
          this.scheduleConfig.hour,
          this.scheduleConfig.minute
        )
      ) {
        return {
          skipped: true,
          reason: `Outside scheduled report window (${String(this.scheduleConfig.hour).padStart(2, '0')}:${String(this.scheduleConfig.minute).padStart(2, '0')})`,
        };
      }

      if (!force && (await this.storage.wasMonthlyReportSent(targetMonth))) {
        return { skipped: true, reason: `Report for ${targetMonth} already sent` };
      }

      const rawChatIds = await this.telegram.getTargetReportChatIds();
      const chatIds = [...new Set((rawChatIds || []).map((id) => String(id).trim()).filter(Boolean))];
      if (!chatIds.length) {
        console.warn('[Scheduler] No Telegram chatId registered yet. Send /start to the bot first.');
        return { skipped: true, reason: 'No target chat IDs' };
      }

      const targetChats = [];
      for (const chatId of chatIds) {
        if (force || !(await this.storage.wasMonthlyReportSentForChat(targetMonth, chatId))) {
          targetChats.push(chatId);
        }
      }

      if (!targetChats.length) {
        await this.storage.markMonthlyReportSent(targetMonth);
        return { skipped: true, reason: `Report for ${targetMonth} already sent` };
      }

      const results = [];
      const errors = [];
      for (const chatId of targetChats) {
        try {
          const res = await this.telegram.sendMonthlyReportToChat(chatId, targetMonth);
          if (!force) {
            await this.storage.markMonthlyReportSentForChat(targetMonth, chatId);
          }
          results.push({ chatId, ...res });
        } catch (err) {
          console.error(`[Scheduler] Failed sending monthly report to ${chatId}:`, err.message);
          errors.push({ chatId, error: err.message });
        }
      }

      if (errors.length === 0) {
        await this.storage.markMonthlyReportSent(targetMonth);
      }

      if (results.length === 0 && errors.length > 0) {
        throw new Error(errors.map((e) => `${e.chatId}: ${e.error}`).join('; '));
      }

      console.log(`[Scheduler] Monthly Excel report for ${targetMonth} sent to ${results.length} chat(s).`);
      return {
        skipped: false,
        monthKey: targetMonth,
        results,
        ...(errors.length > 0 ? { errors } : {}),
      };
    });
  }

  async runWaterBillCheck({ force = false, now = new Date() } = {}) {
    return this._enqueueWater(async () => {
      if (!force && (this.telegram?.mode === 'standby_cloudflare' || config.telegram.mode === 'disabled')) {
        return { skipped: true, reason: 'Primary bot active on Cloudflare Workers' };
      }
      const wbCfg = this.remindersConfig.waterBill;
      if (!force && !wbCfg.enabled) {
        return { skipped: true, reason: 'Water bill reminder disabled' };
      }

      const anchorMonth = wbCfg.anchorMonth;
      const windowInfo = isWaterBillReminderWindow(
        now,
        this.timezone,
        anchorMonth,
        wbCfg.startDay,
        wbCfg.endDay
      );

      if (!force && !windowInfo.active) {
        return {
          skipped: true,
          reason: `Outside water bill reminder window (${wbCfg.startDay}-${wbCfg.endDay} of bi-monthly cycle from ${anchorMonth})`,
        };
      }

      if (
        !force &&
        !isWithinScheduleWindow(now, this.timezone, wbCfg.hour, wbCfg.minute)
      ) {
        return {
          skipped: true,
          reason: `Outside scheduled reminder window (${String(wbCfg.hour).padStart(2, '0')}:${String(wbCfg.minute).padStart(2, '0')})`,
        };
      }

      if (!force && (await this.storage.wasWaterBillRemindedToday(windowInfo.dateKey))) {
        return { skipped: true, reason: `Already reminded on ${windowInfo.dateKey}` };
      }

      const { transactions } = await this.sheets.getTransactionsForMonth(windowInfo.monthKey);
      if (!force && transactions.some(isWaterBillTransaction)) {
        return { skipped: true, reason: `Water bill already recorded for ${windowInfo.monthKey}` };
      }

      const rawChatIds = await this.telegram.getTargetReportChatIds();
      const chatIds = [...new Set((rawChatIds || []).map((id) => String(id).trim()).filter(Boolean))];
      if (!chatIds.length) {
        return { skipped: true, reason: 'No target chat IDs' };
      }

      const targetChats = [];
      for (const chatId of chatIds) {
        if (force || !(await this.storage.wasWaterBillRemindedTodayForChat(windowInfo.dateKey, chatId))) {
          targetChats.push(chatId);
        }
      }

      if (!targetChats.length) {
        await this.storage.markWaterBillReminded(windowInfo.dateKey);
        return { skipped: true, reason: `Already reminded on ${windowInfo.dateKey}` };
      }

      let sentCount = 0;
      const errors = [];
      for (const chatId of targetChats) {
        try {
          await this.telegram.sendWaterBillReminderToChat(chatId, windowInfo.monthKey);
          if (!force) {
            await this.storage.markWaterBillRemindedForChat(windowInfo.dateKey, chatId);
          }
          sentCount += 1;
        } catch (err) {
          console.error(`[Scheduler] Failed sending water bill reminder to ${chatId}:`, err.message);
          errors.push({ chatId, error: err.message });
        }
      }

      if (errors.length === 0) {
        await this.storage.markWaterBillReminded(windowInfo.dateKey);
      }

      if (sentCount === 0 && errors.length > 0) {
        throw new Error(errors.map((e) => `${e.chatId}: ${e.error}`).join('; '));
      }

      console.log(`[Scheduler] Water bill reminder sent for ${windowInfo.dateKey} to ${sentCount} chat(s).`);
      return {
        skipped: false,
        dateKey: windowInfo.dateKey,
        monthKey: windowInfo.monthKey,
        sentCount,
        ...(errors.length > 0 ? { errors } : {}),
      };
    });
  }

  start() {
    const minute = Number.isFinite(this.scheduleConfig.minute) ? this.scheduleConfig.minute : 0;
    const hour = Number.isFinite(this.scheduleConfig.hour) ? this.scheduleConfig.hour : 16;
    const expression = `${minute} ${hour} * * *`;

    this.task = cron.schedule(
      expression,
      async () => {
        try {
          await this.runMonthlyCheck();
        } catch (err) {
          console.error('[Scheduler] Monthly report error:', err);
        }
      },
      { timezone: this.timezone }
    );

    const wb = this.remindersConfig.waterBill;
    if (wb.enabled) {
      const wbExpr = `${Number.isFinite(wb.minute) ? wb.minute : 0} ${Number.isFinite(wb.hour) ? wb.hour : 9} * * *`;
      this.waterTask = cron.schedule(
        wbExpr,
        async () => {
          try {
            await this.runWaterBillCheck();
          } catch (err) {
            console.error('[Scheduler] Water bill reminder error:', err);
          }
        },
        { timezone: this.timezone }
      );
      console.log(
        `[Scheduler] Water bill bi-monthly check armed: ${String(wb.hour).padStart(2, '0')}:${String(wb.minute).padStart(2, '0')} (${this.timezone}, days ${wb.startDay}-${wb.endDay})`
      );
    }

    console.log(
      `[Scheduler] Monthly payday-cycle report check armed: day ${this.scheduleConfig.day} at ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} (${this.timezone}, cycle ${this.scheduleConfig.cycleStartDay}->${this.scheduleConfig.day})`
    );

    const keepAliveUrl = this.getKeepAliveTargetUrl();
    const isStandby = this.telegram?.mode === 'standby_cloudflare' || config.telegram.mode === 'disabled';
    const keepAliveEnabled = !isStandby && this.keepAliveConfig?.enabled !== false && Boolean(keepAliveUrl);
    const intervalMs = Math.max(60000, Number(this.keepAliveConfig?.intervalMs || 8 * 60 * 1000));
    this.keepAliveStats.enabled = keepAliveEnabled;
    this.keepAliveStats.targetUrl = keepAliveUrl || null;
    this.keepAliveStats.intervalMs = intervalMs;

    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }

    if (keepAliveEnabled) {
      this.keepAliveTimer = setInterval(() => {
        void this.runKeepAlivePing();
      }, intervalMs);
      if (typeof this.keepAliveTimer.unref === 'function') {
        this.keepAliveTimer.unref();
      }
      console.log(
        `[Scheduler] Cloud keep-alive armed: ${keepAliveUrl} every ${Math.round(intervalMs / 60000)} min`
      );
    }
  }

  stop() {
    if (this.task) {
      this.task.stop();
      this.task = null;
    }
    if (this.waterTask) {
      this.waterTask.stop();
      this.waterTask = null;
    }
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }
}

export const schedulerService = new SchedulerService();
