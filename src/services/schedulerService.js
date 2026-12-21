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
    timezone = config.timezone,
  } = {}) {
    this.storage = storage;
    this.telegram = telegram;
    this.sheets = sheets;
    this.scheduleConfig = scheduleConfig;
    this.remindersConfig = remindersConfig;
    this.timezone = timezone;
    this.task = null;
    this.waterTask = null;
    this._monthlyLock = Promise.resolve();
    this._waterLock = Promise.resolve();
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
      const wbCfg = this.remindersConfig.waterBill;
      if (!force && !wbCfg.enabled) {
        return { skipped: true, reason: 'Water bill reminder disabled' };
      }

      const anchorMonth = await this.storage.getWaterBillAnchorMonth(wbCfg.anchorMonth);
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

      if (!force && (await this.storage.isWaterBillSnoozed(windowInfo.monthKey))) {
        return { skipped: true, reason: `Water bill snoozed for ${windowInfo.monthKey}` };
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
  }
}

export const schedulerService = new SchedulerService();
