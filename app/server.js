'use strict';
/**
 * 本地面板服务：给浏览器一个设置界面 + 查看状态。
 * 同一局域网内的手机/其他电脑也能打开（方便从别的设备看今天写了什么）。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const util = require('./util');
const poetry = require('./poetry');
const { GitHub } = require('./github');
const { readiness, notices } = require('./config');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8'
};

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error('JSON 解析失败'));
      }
    });
    req.on('error', reject);
  });
}

function localIPs() {
  const os = require('os');
  const out = [];
  const nets = os.networkInterfaces();
  Object.keys(nets).forEach((k) => {
    (nets[k] || []).forEach((n) => {
      if (n.family === 'IPv4' && !n.internal) out.push(n.address);
    });
  });
  return out;
}

function createServer({ store, engine, logger, uiDir, onRestart, githubApiBase }) {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const p = u.pathname;
    try {
      /* ---------------- 静态 ---------------- */
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        const file = path.join(uiDir, 'dashboard.html');
        const buf = fs.readFileSync(file);
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
        return res.end(buf);
      }
      if (req.method === 'GET' && /^\/(ui\/)?[\w.-]+\.(css|js|png|ico|svg)$/.test(p)) {
        const name = path.basename(p);
        const file = path.join(uiDir, name);
        if (fs.existsSync(file)) {
          const buf = fs.readFileSync(file);
          res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Content-Length': buf.length });
          return res.end(buf);
        }
      }
      if (p === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }
      if (p === '/health') return sendJson(res, 200, { ok: true, at: new Date().toISOString() });

      /* ---------------- API ---------------- */
      if (p === '/api/status' && req.method === 'GET') {
        store.__problems = readiness(store);
        return sendJson(res, 200, Object.assign(engine.status(), { problems: store.__problems, notices: notices(store), ips: localIPs() }));
      }

      if (p === '/api/config' && req.method === 'GET') {
        return sendJson(res, 200, Object.assign(store.publicConfig(), { problems: readiness(store) }));
      }

      if (p === '/api/config' && req.method === 'POST') {
        const body = await readBody(req);
        const patch = body.config || {};
        // 只接受已知的字段，避免前端误传
        const safe = {};
        ['github', 'ai', 'network', 'rhythm', 'app'].forEach((k) => {
          if (patch[k] && typeof patch[k] === 'object') safe[k] = patch[k];
        });
        if (body.secrets && typeof body.secrets === 'object') {
          if (typeof body.secrets.ghToken === 'string' && body.secrets.ghToken.trim() !== '') store.setSecret('ghToken', body.secrets.ghToken);
          if (typeof body.secrets.aiKey === 'string' && body.secrets.aiKey.trim() !== '') store.setSecret('aiKey', body.secrets.aiKey);
          if (body.secrets.clearToken) store.setSecret('ghToken', '');
          if (body.secrets.clearAiKey) store.setSecret('aiKey', '');
        }
        store.update(safe);
        engine.rhythm.update(store.cfg.rhythm);
        engine.ensureToday(true);
        store.__problems = readiness(store);
        if (!store.__problems.length) engine.reviveToday();
        logger.info('配置已保存');
        return sendJson(res, 200, Object.assign(store.publicConfig(), { ok: true, problems: store.__problems }));
      }

      if (p === '/api/test-github' && req.method === 'POST') {
        const body = await readBody(req);
        // 面板会带上还没保存的表单值，先按这个测；没带就用已保存的配置
        const draft = body && body.draft && typeof body.draft === 'object' ? body.draft : null;
        let target = store;
        if (draft) {
          const cfg = JSON.parse(JSON.stringify(store.cfg));
          const g = cfg.github || (cfg.github = {});
          if (typeof draft.repo === 'string') g.repo = draft.repo.trim();
          if (typeof draft.branch === 'string') g.branch = draft.branch.trim();
          if (typeof draft.name === 'string') g.authorName = draft.name.trim();
          if (typeof draft.email === 'string') g.authorEmail = draft.email.trim();
          const typed = typeof draft.token === 'string' ? draft.token.trim() : '';
          const token = typed || store.getSecret('ghToken') || '';
          target = {
            cfg: cfg,
            getSecret: (k) => (k === 'ghToken' ? token : store.getSecret(k)),
            setSecret: store.setSecret.bind(store),
          };
        }
        if (!target.cfg.github.repo) return sendJson(res, 200, { ok: false, steps: ['仓库还没填：在第一栏「仓库」里写 用户名/仓库名'] });
        if (!target.getSecret('ghToken')) return sendJson(res, 200, { ok: false, steps: ['访问令牌还没填：在「访问令牌」里粘贴 ghp_ 开头的那串'] });
        const gh = new GitHub(target, logger, githubApiBase ? { apiBase: githubApiBase } : {});
        const r = await gh.test();
        return sendJson(res, 200, r);
      }

      if (p === '/api/test-ai' && req.method === 'POST') {
        const body = await readBody(req);
        const dateStr = body.date || util.ymd(new Date());
        // 允许直接用面板上「还没保存」的接口地址/模型/密钥来试写，不用先保存
        const d = body.draft || {};
        const pick = (v, fallback) => (typeof v === 'string' && v.trim() ? v.trim() : fallback);
        const tmp = Object.create(Object.getPrototypeOf(store));
        Object.assign(tmp, store);
        tmp.cfg = Object.assign({}, store.cfg, {
          ai: Object.assign({}, store.cfg.ai, {
            enabled: typeof d.enabled === 'boolean' ? d.enabled : store.cfg.ai.enabled,
            baseUrl: pick(d.baseUrl, store.cfg.ai.baseUrl),
            model: pick(d.model, store.cfg.ai.model)
          })
        });
        const draftKey = typeof d.key === 'string' ? d.key.trim() : '';
        tmp.getSecret = (n) => (n === 'aiKey' && draftKey ? draftKey : store.getSecret(n));
        const poem = await poetry.compose(tmp, logger, dateStr);
        return sendJson(res, 200, { ok: true, poem, aiError: poetry.aiError(), usedDraft: Boolean(draftKey) });
      }

      if (p === '/api/run-now' && req.method === 'POST') {
        const problems = readiness(store);
        if (problems.length) return sendJson(res, 200, { ok: false, error: problems[0] });
        try {
          const r = await engine.runNow();
          return sendJson(res, 200, { ok: true, commit: r });
        } catch (e) {
          return sendJson(res, 200, { ok: false, error: e.message });
        }
      }

      if (p === '/api/pause' && req.method === 'POST') {
        const body = await readBody(req);
        engine.setPaused(Boolean(body.paused));
        return sendJson(res, 200, { ok: true, paused: engine.paused });
      }

      if (p === '/api/preview' && req.method === 'POST') {
        const body = await readBody(req);
        const now = new Date();
        const year = Number(body.year) || now.getFullYear();
        const month = typeof body.month === 'number' ? body.month : now.getMonth();
        return sendJson(res, 200, { ok: true, year, month, grid: engine.monthGrid(year, month) });
      }

      if (p === '/api/makeup' && req.method === 'POST') {
        const r = await engine.catchUp();
        return sendJson(res, 200, Object.assign({ ok: true }, r));
      }

      if (p === '/api/open-data' && req.method === 'POST') {
        util.openBrowser(store.dataDir);
        return sendJson(res, 200, { ok: true, path: store.dataDir });
      }

      if (p === '/api/restart' && req.method === 'POST') {
        sendJson(res, 200, { ok: true });
        setTimeout(() => onRestart && onRestart(), 300);
        return;
      }

      return sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (e) {
      logger.warn(`接口 ${p} 出错：${e.message}`);
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  });

  return server;
}

/** 端口被占用时自动往后找 */
function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    let tries = 0;
    const attempt = (p) => {
      const onError = (err) => {
        server.removeListener('listening', onOk);
        if (err.code === 'EADDRINUSE' && tries < 20) {
          tries++;
          attempt(p + 1);
        } else reject(err);
      };
      const onOk = () => {
        server.removeListener('error', onError);
        const addr = server.address();
        resolve(addr && addr.port ? addr.port : p);
      };
      server.once('error', onError);
      server.once('listening', onOk);
      server.listen(p, host);
    };
    attempt(port);
  });
}

module.exports = { createServer, listen, localIPs };
