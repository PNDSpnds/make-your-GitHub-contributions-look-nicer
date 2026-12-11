'use strict';
/**
 * 调度引擎：每天按计划在随机时间点写诗并提交；关机/断网后自动补最近几天。
 */
const fs = require('fs');
const path = require('path');
const util = require('./util');
const { Rhythm } = require('./plan');
const { GitHub } = require('./github');
const poetry = require('./poetry');

const WEEK = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const TICK_MS = 15000;
const STATE_FILE = 'state.json';

function blankState() {
  return {
    createdAt: new Date().toISOString(),
    lastTick: '',
    today: null,
    days: {},
    keys: {},
    stats: { total: 0, fail: 0, ai: 0, local: 0 },
    last: null,
    lastError: '',
    lastErrorAt: '',
    pausedSince: ''
  };
}

class Engine {
  constructor(store, logger, opts = {}) {
    this.store = store;
    this.logger = logger;
    this.apiBase = opts.apiBase || '';
    this.rhythm = new Rhythm(store.cfg.rhythm);
    this.statePath = path.join(store.dataDir, STATE_FILE);
    this.state = blankState();
    this.timer = null;
    this.ticking = false;
    this.catchUpRunning = false;
    this.started = false;
  }

  /* ------------------------------- 状态持久化 ------------------------------- */

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      this.state = Object.assign(blankState(), raw);
      this.state.stats = Object.assign({ total: 0, fail: 0, ai: 0, local: 0 }, raw.stats || {});
    } catch (_) {
      this.state = blankState();
    }
    return this.state;
  }

  save() {
    try {
      const dir = path.dirname(this.statePath);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.statePath, JSON.stringify(this.state, null, 2), 'utf8');
    } catch (e) {
      this.logger.warn('状态保存失败：' + e.message);
    }
  }

  /* --------------------------------- 生命周期 -------------------------------- */

  start() {
    if (this.timer) return;
    this.load();
    this.started = true;
    this.ensureToday();
    this.reviveToday();
    this.logger.info(`调度启动｜今日计划 ${this.state.today.planned} 次${this.state.today.note ? '（' + this.state.today.note + '）' : ''}`);
    this.timer = setInterval(() => this.tick().catch((e) => this.logger.error('tick 异常：' + e.message)), TICK_MS);
    // 启动后 10 秒先跑一次，处理补交与已到点的任务
    setTimeout(() => this.tick().catch(() => {}), 10000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.started = false;
  }

  get paused() {
    return Boolean(this.store.cfg.app.paused);
  }

  setPaused(v) {
    this.store.update({ app: { paused: Boolean(v) } });
    const now = new Date();
    if (v) {
      this.state.pausedSince = now.toISOString();
      this.logger.info('已暂停：不再产生新的提交');
    } else {
      // 暂停期间的点位一律跳过，恢复后不集中补发
      this.skipDueUntil(now);
      this.state.pausedSince = '';
      this.logger.info('已恢复');
    }
    this.save();
  }

  skipDueUntil(now) {
    const t = this.state.today;
    if (!t) return;
    const nowMin = now.getHours() * 60 + now.getMinutes();
    t.times.forEach((hhmm) => {
      const m = util.parseHHMM(hhmm);
      if (m <= nowMin) {
        const key = `${t.date}|${hhmm}`;
        if (!this.state.keys[key]) this.state.keys[key] = { s: 'skip', n: 0, at: now.toISOString() };
      }
    });
  }

  /* 仓库/令牌补齐之后，把今天已经放弃（失败满 3 次）的点位放回来。
     否则配好当天会出现「0/2 次 · 今天已无待写」，一整天都没得写。 */
  reviveToday() {
    const gh = this.store.cfg.github && this.store.cfg.github.repo;
    if (!gh || !this.store.getSecret('ghToken')) return 0;
    const t = this.state.today;
    if (!t || t.date !== util.ymd(new Date())) return 0;
    let n = 0;
    t.times.forEach((hhmm) => {
      const key = `${t.date}|${hhmm}`;
      const rec = this.state.keys[key];
      if (rec && rec.s === 'fail') {
        delete this.state.keys[key];
        n++;
      }
    });
    if (n) {
      this.save();
      this.logger.info(`配置已就绪，今天剩下的 ${n} 个时间点重新生效`);
    }
    return n;
  }

  /* ---------------------------------- 计划 ---------------------------------- */

  ensureToday(force = false) {
    const now = new Date();
    const dateStr = util.ymd(now);
    const t = this.state.today;
    if (!force && t && t.date === dateStr) {
      // 已完成的点位保留，未被认领的重算一次（配置改动后仍然合理）
      return t;
    }
    const plan = this.rhythm.plan(dateStr);
    const prevDone = t && t.date === dateStr ? t.times.filter((x) => this.state.keys[`${dateStr}|${x}`]?.s === 'done') : [];
    const times = plan.times.filter((x) => prevDone.includes(x));
    plan.times.forEach((x) => {
      if (!times.includes(x)) times.push(x);
    });
    times.sort((a, b) => util.parseHHMM(a) - util.parseHHMM(b));
    const day = this.state.days[dateStr] || {};
    this.state.today = {
      date: dateStr,
      planned: times.length,
      times,
      kind: plan.kind,
      note: plan.note,
      done: (day.times || []).length
    };
    this.save();
    return this.state.today;
  }

  dueEntries(now = new Date()) {
    const t = this.state.today;
    if (!t || t.date !== util.ymd(now)) return [];
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const out = [];
    for (const hhmm of t.times) {
      const key = `${t.date}|${hhmm}`;
      const rec = this.state.keys[key];
      if (rec && (rec.s === 'done' || rec.s === 'skip')) continue;
      if (rec && rec.s === 'fail' && (rec.n || 0) >= 3) continue;
      if (rec && rec.s === 'fail' && Date.now() - new Date(rec.at).getTime() < 10 * 60 * 1000) continue;
      if (util.parseHHMM(hhmm) <= nowMin) out.push({ time: hhmm, key });
    }
    return out;
  }

  nextDueAt() {
    const t = this.state.today;
    if (!t) return null;
    const now = new Date();
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const pending = t.times
      .filter((hhmm) => {
        const rec = this.state.keys[`${t.date}|${hhmm}`];
        return !rec || rec.s === 'fail';
      })
      .map((hhmm) => ({ hhmm, m: util.parseHHMM(hhmm) }));
    const future = pending.filter((p) => p.m > nowMin).sort((a, b) => a.m - b.m);
    if (!future.length) return null;
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, future[0].m, 0, 0);
    return d;
  }

  /* ---------------------------------- 定时 ---------------------------------- */

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = new Date();
      this.state.lastTick = now.toISOString();
      const dateStr = util.ymd(now);
      if (!this.state.today || this.state.today.date !== dateStr) {
        const old = this.state.today;
        this.ensureToday();
        this.logger.info(`新的一天｜${dateStr} 计划 ${this.state.today.planned} 次`);
        if (old && old.date !== dateStr) {
          await this.catchUp().catch((e) => this.logger.warn('补交失败：' + e.message));
        }
      }
      if (this.paused) {
        this.save();
        return;
      }
      const due = this.dueEntries(now);
      if (!due.length) {
        this.save();
        return;
      }
      this.logger.info(`到点：${due.map((d) => d.time).join('、')}，开始提交`);
      for (const d of due) {
        if (this.paused) break;
        await this.commitAt(this.state.today.date, d.time).catch((e) => this.logger.error('提交失败：' + e.message));
        await util.sleep(1500 + Math.floor(Math.random() * 2500));
      }
      this.save();
    } finally {
      this.ticking = false;
    }
  }

  /* -------------------------------- 补交逻辑 -------------------------------- */

  async catchUp() {
    if (this.catchUpRunning) return { done: 0 };
    this.catchUpRunning = true;
    let done = 0;
    try {
      const today = new Date();
      const max = this.store.cfg.rhythm.maxMakeupDays;
      const created = new Date(this.state.createdAt);
      for (let i = max; i >= 1; i--) {
        const d = util.addDays(today, -i);
        if (d < new Date(created.getFullYear(), created.getMonth(), created.getDate())) continue;
        const dateStr = util.ymd(d);
        if (this.state.days[dateStr] && this.state.days[dateStr].closed) continue;
        const plan = this.rhythm.plan(dateStr);
        if (!plan.count) continue;
        const day = this.state.days[dateStr] || { planned: plan.count, done: 0, times: [] };
        const missing = plan.times.filter((x) => !(day.times || []).includes(x));
        let n = 0;
        for (const hhmm of missing) {
          if (n >= 4 || done >= 8) break;
          const key = `${dateStr}|${hhmm}`;
          const rec = this.state.keys[key];
          if (rec && rec.s === 'done') continue;
          if (rec && rec.s === 'fail' && (rec.n || 0) >= 2) continue;
          this.logger.info(`补交 ${dateStr} ${hhmm}`);
          await this.commitAt(dateStr, hhmm, { makeup: true }).catch((e) => this.logger.warn('补交失败：' + e.message));
          await util.sleep(2000 + Math.floor(Math.random() * 3000));
          done++;
          n++;
        }
      }
      if (done) this.logger.info(`补交完成，共 ${done} 次`);
    } finally {
      this.catchUpRunning = false;
      this.save();
    }
    return { done };
  }

  /* --------------------------------- 写提交 --------------------------------- */

  async commitAt(dateStr, hhmm, opts = {}) {
    const store = this.store;
    const cfg = store.cfg;
    const key = `${dateStr}|${hhmm}`;
    const rec = this.state.keys[key] || { s: 'new', n: 0 };
    rec.n = (rec.n || 0) + 1;
    rec.at = new Date().toISOString();
    this.state.keys[key] = rec;

    if (!/^[\w.-]+\/[\w.-]+$/.test(cfg.github.repo)) throw new Error('请先填写 GitHub 仓库（形如 用户名/仓库名）');
    if (!cfg.github.authorEmail) throw new Error('请先填写提交邮箱');
    if (!store.hasSecret('ghToken')) throw new Error('请先填写 GitHub 访问令牌');

    const [y, m, d] = dateStr.split('-');
    const path_ = `${y}/${m}/${dateStr}.md`;
    const date = new Date(Number(y), Number(m) - 1, Number(d), 0, 0, 0, 0);
    date.setMinutes(util.parseHHMM(hhmm));
    const timeStr = util.minutesToHHMM(util.parseHHMM(hhmm));

    const gh = new GitHub(store, this.logger, { apiBase: this.apiBase });
    const poem = await poetry.compose(store, this.logger, dateStr);
    const entry = poetry.renderEntry(poem, timeStr);
    const existing = (await gh.readFile(path_, await gh.branch())) || '';
    const header = existing ? '' : `# ${dateStr} ${WEEK[date.getDay()]}\n\n`;
    const content = existing + header + entry;
    const message = poetry.commitMessage(poem, dateStr, timeStr);
    const res = await gh.commitFile({ path: path_, content, message, date });

    rec.s = 'done';
    rec.url = res.url;
    rec.title = poem.title;

    const day = this.state.days[dateStr] || { planned: 0, done: 0, times: [], kind: '', note: '' };
    if (!(day.times || []).includes(timeStr)) day.times = (day.times || []).concat(timeStr).sort();
    day.planned = Math.max(day.planned || 0, this.rhythm.plan(dateStr).count);
    day.done = day.times.length;
    this.state.days[dateStr] = day;

    this.state.stats.total++;
    this.state.stats[poem.source === 'ai' ? 'ai' : 'local']++;
    this.state.last = {
      date: dateStr,
      time: timeStr,
      title: poem.title,
      line: poem.lines[0],
      source: poem.source,
      url: res.url,
      sha: res.sha,
      at: new Date().toISOString()
    };
    this.state.lastError = '';
    if (this.state.today && this.state.today.date === dateStr) this.state.today.done = day.done;

    this.logger.info(`✔ ${dateStr} ${timeStr} 提交成功《${poem.title}》[${poem.source}] ${poem.lines[0]}`);
    this.save();
    return res;
  }

  /** 立刻写一次（不占用当天计划的点位） */
  async runNow() {
    const now = new Date();
    const dateStr = util.ymd(now);
    const hhmm = util.minutesToHHMM(now.getHours() * 60 + now.getMinutes());
    this.ensureToday();
    // 用当前时间戳直接提交，键位加 manual 标记以免和计划点冲突
    const key = `${dateStr}|${hhmm}`;
    const before = this.state.keys[key];
    this.state.keys[key] = { s: 'new', n: 0, at: now.toISOString(), manual: true };
    try {
      const res = await this.commitAt(dateStr, hhmm);
      return res;
    } catch (e) {
      if (before) this.state.keys[key] = before;
      else delete this.state.keys[key];
      this.recordError(e);
      throw e;
    }
  }

  recordError(e) {
    this.state.lastError = e.message;
    this.state.lastErrorAt = new Date().toISOString();
    this.state.stats.fail++;
    this.logger.error(e.message);
    this.save();
  }

  /* --------------------------------- 概览数据 -------------------------------- */

  monthGrid(year, month) {
    const out = [];
    const days = new Date(year, month + 1, 0).getDate();
    for (let d = 1; d <= days; d++) {
      const date = new Date(year, month, d);
      const dateStr = util.ymd(date);
      const plan = this.rhythm.plan(date);
      const day = this.state.days[dateStr];
      out.push({
        date: dateStr,
        planned: plan.count,
        done: day ? day.times.length : 0,
        kind: plan.kind,
        note: plan.note
      });
    }
    return out;
  }

  status() {
    const cfg = this.store.cfg;
    const t = this.state.today || { date: '', planned: 0, times: [], done: 0, kind: '', note: '' };
    const now = new Date();
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const upcoming = t.times
      .filter((hhmm) => {
        const rec = this.state.keys[`${t.date}|${hhmm}`];
        return util.parseHHMM(hhmm) >= nowMin && (!rec || rec.s !== 'done');
      })
      .slice(0, 6);
    const next = this.nextDueAt();
    const year = now.getFullYear();
    let yearTotal = 0;
    Object.keys(this.state.days).forEach((k) => {
      if (k.startsWith(String(year))) yearTotal += (this.state.days[k].times || []).length;
    });
    return {
      running: this.started,
      paused: this.paused,
      ready: this.store.__problems || [],
      now: util.isoWithOffset(now),
      today: {
        date: t.date,
        planned: t.times.length,
        done: this.state.days[t.date] ? this.state.days[t.date].times.length : 0,
        doneTimes: this.state.days[t.date] ? this.state.days[t.date].times : [],
        upcoming,
        nextAt: next ? util.isoWithOffset(next) : '',
        kind: t.kind,
        note: t.note
      },
      repo: cfg.github.repo,
      branch: cfg.github.branch || '(默认分支)',
      stats: {
        total: this.state.stats.total,
        ai: this.state.stats.ai,
        local: this.state.stats.local,
        fail: this.state.stats.fail,
        yearTotal
      },
      last: this.state.last,
      lastError: this.state.lastError,
      lastErrorAt: this.state.lastErrorAt,
      logs: this.logger.recent(120),
      month: this.monthGrid(now.getFullYear(), now.getMonth())
    };
  }
}

module.exports = { Engine, WEEK };
