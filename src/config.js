'use strict';
/**
 * 配置与密钥。
 * 配置：<root>/data/config.json（明文，可提交/可拷贝）
 * 密钥：<root>/data/secret.json（用 Windows DPAPI 绑定当前用户加密；拷到别的机器后需重新填写）
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { randomSeed } = require('./util');

const DEFAULTS = {
  version: 1,
  github: {
    repo: '', // owner/name
    branch: '', // 留空=用仓库默认分支
    authorName: '',
    authorEmail: ''
  },
  ai: {
    enabled: true,
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    temperature: 0.8,
    // 这家的模型先「想」再「写」，思考也吃 max_tokens。给 500 时正文会整段为空，
    // 诗要么退回题库、要么只剩思考过程的碎片——实测 1600 才够思考 + 四句 JSON。
    maxTokens: 1600,
    // low / high / max；浅吟一首用 low 就够，省一半思考时间。
    effort: 'low',
    timeoutMs: 60000
  },
  network: { proxy: '' },
  rhythm: {
    seed: '',
    mean: 2.3, // 日均提交次数（含 0 次的天）
    zeroRatio: 0.1, // 完全不提交的天数占比
    weekendFactor: 0.6, // 周末提交量系数
    weekendZeroBoost: 1.8, // 周末更容易一整天不提交
    cap: 8, // 单日上限
    windowStart: '09:00',
    windowEnd: '23:30',
    vacationPerYear: 2, // 每年几段连续空白（假装休假）
    vacationMin: 3,
    vacationMax: 7,
    maxMakeupDays: 3 // 关机/断网后最多回溯补几天
  },
  // lan 默认关：只听 127.0.0.1，Windows 就不会弹「防火墙是否允许 Node.js 访问」，
  // 一台常年开机的机器被别人扫到面板地址也没意义。想手机看就把这里改 true。
  app: { port: 17860, paused: false, autoStart: false, lan: false }
};

function clone(o) {
  return JSON.parse(JSON.stringify(o));
}

function deepMerge(base, patch) {
  const out = clone(base);
  if (!patch || typeof patch !== 'object') return out;
  Object.keys(patch).forEach((k) => {
    const v = patch[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  });
  return out;
}

function clamp(n, min, max, fallback) {
  const x = Number(n);
  if (!isFinite(x)) return fallback;
  return Math.min(max, Math.max(min, x));
}

function normalize(cfg) {
  const c = deepMerge(DEFAULTS, cfg);
  c.github.repo = String(c.github.repo || '')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  c.github.branch = String(c.github.branch || '').trim();
  c.github.authorName = String(c.github.authorName || '').trim();
  c.github.authorEmail = String(c.github.authorEmail || '').trim();
  c.ai.baseUrl = String(c.ai.baseUrl || '').trim().replace(/\/+$/, '');
  c.ai.model = String(c.ai.model || '').trim();
  c.ai.temperature = clamp(c.ai.temperature, 0, 2, 0.8);
  c.ai.maxTokens = Math.round(clamp(c.ai.maxTokens, 200, 8000, 1600));
  c.ai.effort = /^(low|high|max)$/.test(String(c.ai.effort || '')) ? String(c.ai.effort) : 'low';
  c.ai.timeoutMs = clamp(c.ai.timeoutMs, 5000, 180000, 60000);
  c.network.proxy = String(c.network.proxy || '').trim();
  const r = c.rhythm;
  r.mean = clamp(r.mean, 0.3, 12, 2.3);
  r.zeroRatio = clamp(r.zeroRatio, 0, 0.7, 0.1);
  r.weekendFactor = clamp(r.weekendFactor, 0, 1.5, 0.6);
  r.weekendZeroBoost = clamp(r.weekendZeroBoost, 0.5, 4, 1.8);
  r.cap = Math.round(clamp(r.cap, 1, 20, 8));
  r.windowStart = /^\d{1,2}:\d{2}$/.test(r.windowStart) ? r.windowStart : '09:00';
  r.windowEnd = /^\d{1,2}:\d{2}$/.test(r.windowEnd) ? r.windowEnd : '23:30';
  r.vacationPerYear = Math.round(clamp(r.vacationPerYear, 0, 12, 2));
  r.vacationMin = Math.round(clamp(r.vacationMin, 1, 30, 3));
  r.vacationMax = Math.round(clamp(r.vacationMax, r.vacationMin, 30, 7));
  r.maxMakeupDays = Math.round(clamp(r.maxMakeupDays, 0, 30, 3));
  c.app.port = Math.round(clamp(c.app.port, 1024, 65000, 17860));
  return c;
}

/* ------------------------------- DPAPI 加解密 ------------------------------- */

const PS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const dpapiCache = new Map();
let dpapiBroken = false;

function dpapi(mode, b64) {
  if (dpapiBroken) return null;
  const key = mode + '|' + b64;
  if (dpapiCache.has(key)) return dpapiCache.get(key);
  const script =
    `$b=[Convert]::FromBase64String($env:PC_IN);` +
    `$p=[Security.Cryptography.ProtectedData]::${mode === 'protect' ? 'Protect' : 'Unprotect'}(` +
    `$b,$null,'CurrentUser');` +
    `[Convert]::ToBase64String($p)`;
  try {
    const r = spawnSync(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      env: Object.assign({}, process.env, { PC_IN: b64 }),
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true
    });
    const out = String(r.stdout || '').trim();
    if (r.status !== 0 || !out) {
      dpapiBroken = true;
      return null;
    }
    const val = out.split(/\r?\n/).filter(Boolean).pop();
    dpapiCache.set(key, val);
    return val;
  } catch (_) {
    dpapiBroken = true;
    return null;
  }
}

function protectSecret(plain) {
  const b64 = Buffer.from(String(plain), 'utf8').toString('base64');
  const enc = dpapi('protect', b64);
  if (enc) return { v: enc, prot: 'dpapi' };
  return { v: b64, prot: 'plain' };
}

function revealSecret(obj) {
  if (!obj || !obj.v) return '';
  if (obj.prot === 'dpapi') {
    const dec = dpapi('unprotect', obj.v);
    if (!dec) return '';
    try {
      return Buffer.from(dec, 'base64').toString('utf8');
    } catch (_) {
      return '';
    }
  }
  try {
    return Buffer.from(obj.v, 'base64').toString('utf8');
  } catch (_) {
    return '';
  }
}

/* --------------------------------- 存取 --------------------------------- */

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

class Store {
  constructor(root) {
    this.root = root;
    this.dataDir = path.join(root, 'data');
    this.configPath = path.join(this.dataDir, 'config.json');
    this.secretPath = path.join(this.dataDir, 'secret.json');
    this.cfg = normalize({}); // 未 load 时也有可用的默认值，readiness/notices 不会炸
    this.secrets = {};
  }

  load() {
    ensureDir(this.dataDir);
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
    } catch (_) {
      raw = null;
    }
    this.cfg = normalize(raw || {});
    let first = !raw;
    if (!this.cfg.rhythm.seed) {
      this.cfg.rhythm.seed = randomSeed(12);
      first = true;
    }
    try {
      this.secrets = JSON.parse(fs.readFileSync(this.secretPath, 'utf8')) || {};
    } catch (_) {
      this.secrets = {};
    }
    if (first) this.save();
    return this.cfg;
  }

  save() {
    ensureDir(this.dataDir);
    fs.writeFileSync(this.configPath, JSON.stringify(this.cfg, null, 2), 'utf8');
  }

  saveSecrets() {
    ensureDir(this.dataDir);
    fs.writeFileSync(this.secretPath, JSON.stringify(this.secrets, null, 2), 'utf8');
  }

  update(patch) {
    this.cfg = normalize(deepMerge(this.cfg, patch));
    this.save();
    return this.cfg;
  }

  getSecret(name) {
    return revealSecret(this.secrets[name]);
  }

  hasSecret(name) {
    return Boolean(this.secrets[name] && this.secrets[name].v && revealSecret(this.secrets[name]));
  }

  secretBroken(name) {
    const s = this.secrets[name];
    return Boolean(s && s.v && s.prot === 'dpapi' && !revealSecret(s));
  }

  setSecret(name, value) {
    const v = String(value == null ? '' : value).trim();
    if (!v) {
      delete this.secrets[name];
    } else {
      this.secrets[name] = protectSecret(v);
    }
    this.saveSecrets();
  }

  /** 给前端看的配置（不含密钥本体） */
  publicConfig() {
    return {
      config: this.cfg,
      secrets: {
        hasToken: this.hasSecret('ghToken'),
        hasAiKey: this.hasSecret('aiKey'),
        tokenBroken: this.secretBroken('ghToken'),
        aiKeyBroken: this.secretBroken('aiKey'),
        protected: (this.secrets.ghToken || {}).prot === 'dpapi'
      }
    };
  }
}

function readiness(store) {
  const c = store.cfg;
  const problems = [];
  if (!/^[\w.-]+\/[\w.-]+$/.test(c.github.repo)) problems.push('GitHub 仓库地址未填写或格式不对（应形如 用户名/仓库名）');
  if (!c.github.authorEmail) problems.push('提交邮箱未填写（必须是 GitHub 账号已验证的邮箱）');
  if (!store.hasSecret('ghToken')) problems.push('GitHub 访问令牌未填写');
  return problems;
}

/** AI 未填密钥只是降级为内置集句，不算阻塞项，但值得提示一句 */
function notices(store) {
  const c = store.cfg;
  const out = [];
  if (c.ai.enabled && c.ai.baseUrl && !store.hasSecret('aiKey')) out.push('AI 密钥未填写，将使用内置古句自动集句');
  if (!c.github.authorName) out.push('未填显示名，将用令牌对应的账号名');
  return out;
}

module.exports = { DEFAULTS, normalize, Store, readiness, notices, protectSecret, revealSecret };
