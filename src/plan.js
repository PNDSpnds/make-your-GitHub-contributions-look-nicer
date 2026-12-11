'use strict';
/**
 * 节奏规划：以「种子 + 日期」确定性生成每天的提交计划。
 * 同一天无论被算多少次（预览/补录/重跑），结果完全一致。
 */
const { rngFor, poisson, parseYmd, ymd, parseHHMM, minutesToHHMM } = require('./util');

const VACATION_REASONS = ['年假', '出差', '旅行', '回老家', '陪家人', '项目封闭开发'];
const BUSY_REASONS = ['赶版本', '上线周', '重构冲刺'];

class Rhythm {
  constructor(rhythmCfg) {
    this.cfg = rhythmCfg;
    this.yearCache = new Map();
  }

  update(rhythmCfg) {
    this.cfg = rhythmCfg;
    this.yearCache.clear();
  }

  /** 每年的「长假」和「忙碌期」：由种子决定，跨年也稳定 */
  yearProfile(year) {
    if (this.yearCache.has(year)) return this.yearCache.get(year);
    const c = this.cfg;
    const rng = rngFor(`${c.seed}|year|${year}`);
    const vacations = [];
    const n = Math.max(0, Math.round(c.vacationPerYear));
    for (let i = 0; i < n; i++) {
      // 避免都挤在同一个月
      const month = Math.min(11, Math.floor((i * 12) / Math.max(1, n) + rng() * (12 / Math.max(1, n))));
      const day = 1 + Math.floor(rng() * 27);
      const days = c.vacationMin + Math.floor(rng() * (c.vacationMax - c.vacationMin + 1));
      vacations.push({
        start: new Date(year, month, day),
        days,
        reason: VACATION_REASONS[Math.floor(rng() * VACATION_REASONS.length)]
      });
    }
    const busy = [];
    const nb = 1 + Math.floor(rng() * 3);
    for (let i = 0; i < nb; i++) {
      const month = Math.floor(rng() * 12);
      const day = 1 + Math.floor(rng() * 26);
      busy.push({
        start: new Date(year, month, day),
        days: 3 + Math.floor(rng() * 4),
        mult: 1.5 + rng() * 0.8,
        reason: BUSY_REASONS[Math.floor(rng() * BUSY_REASONS.length)]
      });
    }
    const profile = { vacations, busy };
    this.yearCache.set(year, profile);
    return profile;
  }

  vacationOf(date) {
    const list = [date.getFullYear(), date.getFullYear() - 1];
    for (const y of list) {
      for (const v of this.yearProfile(y).vacations) {
        const delta = Math.round((date - new Date(v.start.getFullYear(), v.start.getMonth(), v.start.getDate())) / 86400000);
        if (delta >= 0 && delta < v.days) return v;
      }
    }
    return null;
  }

  busyMultOf(date) {
    for (const y of [date.getFullYear(), date.getFullYear() - 1]) {
      for (const b of this.yearProfile(y).busy) {
        const delta = Math.round((date - new Date(b.start.getFullYear(), b.start.getMonth(), b.start.getDate())) / 86400000);
        if (delta >= 0 && delta < b.days) return { mult: b.mult, reason: b.reason };
      }
    }
    return null;
  }

  /**
   * 生成某一天的计划
   * @returns {{date:string, count:number, times:string[], minutes:number[], kind:string, note:string}}
   */
  plan(dateInput) {
    const date = typeof dateInput === 'string' ? parseYmd(dateInput) : dateInput;
    const dateStr = ymd(date);
    const c = this.cfg;
    const rng = rngFor(`${c.seed}|day|${dateStr}`);
    const dow = date.getDay();
    const weekend = dow === 0 || dow === 6;

    const vac = this.vacationOf(date);
    if (vac) {
      return { date: dateStr, count: 0, times: [], minutes: [], kind: 'vacation', note: vac.reason };
    }

    const zeroRatio = c.zeroRatio * (weekend ? c.weekendZeroBoost : 1);
    if (rng() < Math.min(0.75, zeroRatio)) {
      return { date: dateStr, count: 0, times: [], minutes: [], kind: weekend ? 'rest' : 'off', note: weekend ? '周末休息' : '这天没写' };
    }

    const busy = this.busyMultOf(date);
    const lambda = c.mean * (weekend ? c.weekendFactor : 1) * (busy ? busy.mult : 1);
    let count = 0;
    for (let i = 0; i < 8; i++) {
      count = poisson(rng, lambda);
      if (count > 0) break;
    }
    if (count < 1) count = 1;
    count = Math.min(c.cap, count);

    // 时间点：真人一天里往往只有 1~2 个「时段」，同一时段内提交间隔很近
    const start = parseHHMM(c.windowStart);
    const end = parseHHMM(c.windowEnd);
    const span = Math.max(30, end - start);
    const sessions = count > 2 && rng() < 0.4 ? 2 : 1;
    const centers = [];
    for (let i = 0; i < sessions; i++) centers.push(start + Math.floor(rng() * span));
    centers.sort((a, b) => a - b);

    const minutes = [];
    const used = new Set();
    for (let i = 0; i < count; i++) {
      const center = centers[i % sessions];
      let m = Math.round(center + (rng() * 2 - 1) * Math.max(15, Math.min(45, span / 6)));
      m = Math.max(start, Math.min(end, m));
      let guard = 0;
      while (used.has(m) && guard++ < 200) m = m >= end ? start : m + 1;
      used.add(m);
      minutes.push(m);
    }
    minutes.sort((a, b) => a - b);

    return {
      date: dateStr,
      count: minutes.length,
      times: minutes.map(minutesToHHMM),
      minutes,
      kind: busy ? 'busy' : 'normal',
      note: busy ? busy.reason : ''
    };
  }

  /** 某一年的全部计划，供面板日历预览 */
  planYear(year) {
    const out = [];
    for (let m = 0; m < 12; m++) {
      const days = new Date(year, m + 1, 0).getDate();
      for (let d = 1; d <= days; d++) out.push(this.plan(new Date(year, m, d)));
    }
    return out;
  }
}

module.exports = { Rhythm };
