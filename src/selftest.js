'use strict';
/**
 * 离线自测：不需要真实 GitHub / AI 也能验证核心链路。
 * 用法：运行时\node.exe app\selftest.js
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const util = require('./util');
const { Rhythm } = require('./plan');
const poetry = require('./poetry');
const { Store, readiness, notices } = require('./config');
const { Engine } = require('./engine');
const { createServer, listen } = require('./server');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, extra) {
  if (cond) {
    pass++;
    process.stdout.write(`  ✔ ${name}\n`);
  } else {
    fail++;
    failures.push(name + (extra ? '｜' + extra : ''));
    process.stdout.write(`  ✘ ${name}${extra ? '  → ' + extra : ''}\n`);
  }
}

/* ----------------------------- 假的 GitHub ----------------------------- */

function startMockGitHub() {
  const db = {
    refs: {},
    commits: {},
    trees: {},
    blobs: {},
    files: {},
    seq: 0,
    requests: []
  };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch (_) {}
      db.requests.push({ method: req.method, path: p, body });
      const json = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      if (p === '/user') return json(200, { login: 'tester' });
      if (/^\/repos\/[^/]+\/[^/]+$/.test(p))
        return json(200, { default_branch: 'main', private: false, permissions: { push: true } });

      if (p.endsWith('/git/ref/heads/main')) {
        if (!db.refs.main) return json(404, { message: 'Not Found' });
        return json(200, { object: { sha: db.refs.main } });
      }
      if (p.endsWith('/git/refs') && req.method === 'POST') {
        db.refs.main = body.sha;
        return json(201, { ref: body.ref });
      }
      if (/\/git\/refs\/heads\/main$/.test(p) && req.method === 'PATCH') {
        if (db.refs.main && body.sha && !db.commits[body.sha]) return json(422, { message: 'bad sha' });
        db.refs.main = body.sha;
        return json(200, { object: { sha: body.sha } });
      }

      let m = /\/git\/commits\/([0-9a-z]+)$/.exec(p);
      if (m && req.method === 'GET') {
        const c = db.commits[m[1]];
        if (!c) return json(404, { message: 'Not Found' });
        return json(200, { sha: m[1], tree: { sha: c.tree }, parents: c.parents });
      }
      if (p.endsWith('/git/commits') && req.method === 'POST') {
        if (!db.refs.main) return json(409, { message: 'Git Repository is empty.' });
        const sha = 'c' + ++db.seq;
        db.commits[sha] = { tree: body.tree, parents: body.parents, message: body.message, author: body.author };
        return json(201, { sha });
      }
      if (p.endsWith('/git/blobs') && req.method === 'POST') {
        if (!db.refs.main) return json(409, { message: 'Git Repository is empty.' });
        const sha = 'b' + ++db.seq;
        db.blobs[sha] = body.content;
        return json(201, { sha });
      }
      if (p.endsWith('/git/trees') && req.method === 'POST') {
        if (!db.refs.main) return json(409, { message: 'Git Repository is empty.' });
        const sha = 't' + ++db.seq;
        db.trees[sha] = body;
        body.tree.forEach((t) => {
          if (t.sha && db.blobs[t.sha] !== undefined) db.files[t.path] = db.blobs[t.sha];
        });
        return json(201, { sha });
      }

      m = /\/contents\/(.+)$/.exec(p);
      if (m && req.method === 'PUT') {
        const file = decodeURIComponent(m[1]);
        if (db.files[file] !== undefined) return json(422, { message: 'sha does not match' });
        const sha = 'c' + ++db.seq;
        db.files[file] = Buffer.from(String(body.content || ''), 'base64').toString('utf8');
        db.commits[sha] = { tree: 't0', parents: db.refs.main ? [db.refs.main] : [], message: body.message, author: body.author };
        db.refs.main = sha;
        return json(201, { content: { path: file }, commit: { sha } });
      }

      m = /\/contents\/(.+)$/.exec(p);
      if (m && req.method === 'GET') {
        const file = decodeURIComponent(m[1]);
        if (db.files[file] === undefined) return json(404, { message: 'Not Found' });
        return json(200, {
          content: Buffer.from(db.files[file], 'utf8').toString('base64'),
          encoding: 'base64',
          path: file
        });
      }
      return json(404, { message: 'Not Found ' + p });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, db, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

function startMockAI() {
  return tinyAi();
}

/* 假 AI 服务：默认给一首合格的四句七言，审校一律通过 */
function tinyAi(opts = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch (_) {}
      const isVerify = /古诗审校/.test(JSON.stringify(body || {}));
      calls.push({ path: u.pathname, isVerify, body });
      let out = opts.serve ? opts.serve({ pathname: u.pathname, isVerify, body, call: calls.length }) : {};
      if (typeof out === 'number') out = { status: out };
      const status = out.status || 200;
      if (status !== 200) {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'nope' } }));
      }
      const json =
        out.json ||
        (isVerify
          ? { ok: true, reason: '合格' }
          : { title: '寒窗', lines: ['山色入寒窗', '灯火照残书', '一灯相对坐', '不觉夜已深'] });
      const msg = { content: typeof json === 'string' ? json : JSON.stringify(json) };
      if (out.empty) msg.content = '';
      if (out.reasoning) {
        msg.content = '';
        msg.reasoning_content = out.reasoning;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: msg, finish_reason: out.finish || 'stop' }] }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, base: `http://127.0.0.1:${server.address().port}`, calls })
    );
  });
}

/* --------------------------------- 测试 --------------------------------- */

async function main() {
  process.stdout.write('\n诗签 自测\n');

  /* 1. 时间与随机 */
  process.stdout.write('\n[1] 时间格式\n');
  const d = new Date(2026, 11, 10, 21, 42, 0);
  ok('ISO 带 +08:00', util.isoWithOffset(d).endsWith('+08:00'), util.isoWithOffset(d));
  ok('ISO 内容正确', util.isoWithOffset(d).startsWith('2026-12-10T21:42:00'), util.isoWithOffset(d));
  ok('HH:MM 解析', util.parseHHMM('09:30') === 570);
  ok('分钟转 HH:MM', util.minutesToHHMM(1305) === '21:45');
  ok('随机源可复现', util.rngFor('a')() === util.rngFor('a')());

  /* 2. 节奏规划 */
  process.stdout.write('\n[2] 节奏规划\n');
  const rc = {
    seed: 'testseed',
    mean: 2.3,
    zeroRatio: 0.1,
    weekendFactor: 0.6,
    weekendZeroBoost: 1.8,
    cap: 8,
    windowStart: '09:00',
    windowEnd: '23:30',
    vacationPerYear: 2,
    vacationMin: 3,
    vacationMax: 7,
    maxMakeupDays: 3
  };
  const r1 = new Rhythm(rc);
  const r2 = new Rhythm(Object.assign({}, rc));
  let same = true;
  for (let i = 0; i < 40; i++) {
    const day = util.addDays(new Date(2026, 0, 1), i * 9);
    if (JSON.stringify(r1.plan(day)) !== JSON.stringify(r2.plan(day))) same = false;
  }
  ok('同种子结果一致', same);

  const year = r1.planYear(2026);
  const total = year.reduce((a, b) => a + b.count, 0);
  const zeroDays = year.filter((x) => x.count === 0).length;
  const maxDay = Math.max(...year.map((x) => x.count));
  ok('全年总量落在合理区间', total > 400 && total < 1300, '总量 ' + total);
  ok('空白天数 5%~45%', zeroDays / year.length > 0.05 && zeroDays / year.length < 0.45, (zeroDays / 365 * 100).toFixed(1) + '%');
  ok('单日不超过上限', maxDay <= rc.cap, '最大 ' + maxDay);
  const vac = year.filter((x) => x.kind === 'vacation').length;
  ok('存在连续空白（长假）', vac >= 3, vac + ' 天');
  const badTime = year.find((x) => x.times.some((t) => util.parseHHMM(t) < 540 || util.parseHHMM(t) > 1410));
  ok('时间都在时段内', !badTime, badTime ? badTime.date : '');
  const unsorted = year.find((x) => x.times.some((t, i) => i > 0 && util.parseHHMM(t) <= util.parseHHMM(x.times[i - 1])));
  ok('时间升序且不重复', !unsorted, unsorted ? unsorted.date : '');
  const weekendAvg = (() => {
    const w = year.filter((x) => [0, 6].includes(new Date(x.date + 'T00:00:00').getDay()));
    return w.reduce((a, b) => a + b.count, 0) / w.length;
  })();
  const workAvg = (() => {
    const w = year.filter((x) => ![0, 6].includes(new Date(x.date + 'T00:00:00').getDay()));
    return w.reduce((a, b) => a + b.count, 0) / w.length;
  })();
  ok('周末比工作日少', weekendAvg < workAvg, `${weekendAvg.toFixed(2)} vs ${workAvg.toFixed(2)}`);

  /* 3. 诗句 */
  process.stdout.write('\n[3] 诗句生成\n');
  const lp = poetry.localCompose('2026-12-10');
  ok('集句有 4 句', lp.lines.length === 4, JSON.stringify(lp.lines));
  ok('集句不重复出处', new Set(lp.credit.split('、')).size === lp.credit.split('、').length);
  const lp2 = poetry.localCompose('2026-12-10');
  ok('集句可复现', JSON.stringify(lp) === JSON.stringify(lp2));
  const md = poetry.renderEntry(lp, '21:42');
  ok('Markdown 结构正确', md.startsWith('## 21:42') && md.includes('> 《'), md.slice(0, 30));
  ok('文件里不写署名和解释', !/<sub>|AI ·|集句 ·/.test(md), md.slice(0, 60));
  ok('commit message 含标题', poetry.commitMessage(lp, '2026-12-10', '21:42').includes(lp.title));

  /* 4. 密钥加密 */
  process.stdout.write('\n[4] 密钥加密\n');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'poem-test-'));
  const store = new Store(tmp);
  store.load();
  store.setSecret('ghToken', 'ghp_test_value_123');
  store.setSecret('aiKey', 'sk_test_value_456');
  ok('密钥可读回', store.getSecret('ghToken') === 'ghp_test_value_123');
  const rawSecret = fs.readFileSync(path.join(tmp, 'data', 'secret.json'), 'utf8');
  ok('盘上不是明文', !rawSecret.includes('ghp_test_value_123'));
  ok('配置默认值存在', store.cfg.rhythm.cap === 8 && store.cfg.app.port === 17860);

  /* 4b. 就绪判断：AI 未填不该拦提交 */
  process.stdout.write('\n[4b] 就绪判断\n');
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'poem-test2-'));
  const store2 = new Store(tmp2);
  store2.load();
  store2.setSecret('ghToken', 'ghp_test_value_789');
  store2.update({ github: { repo: 'me/poems', authorEmail: 'me@example.com' }, ai: { enabled: true } });
  ok('填好 GitHub 后无阻塞项', readiness(store2).length === 0);
  ok('AI 未填只算提示', notices(store2).some(t => t.indexOf('AI 密钥') >= 0));
  store2.update({ github: { repo: '' } });
  ok('仓库为空算阻塞项', readiness(store2).length === 1);
  fs.rmSync(tmp2, { recursive: true, force: true });

  /* 5. GitHub 提交链路（假服务） */
  process.stdout.write('\n[5] GitHub 提交链路\n');
  const mock = await startMockGitHub();
  const mockAi = await startMockAI();
  store.update({
    github: { repo: 'tester/poems', branch: '', authorName: '诗签', authorEmail: 'tester@example.com' },
    ai: { enabled: true, baseUrl: mockAi.base, model: 'mock-model' },
    rhythm: Object.assign({}, rc, { maxMakeupDays: 0 })
  });
  process.env.POEM_GH_API = mock.base;

  const logger = new util.Logger(null, { quiet: true });
  const engine = new Engine(store, logger, { apiBase: mock.base });

  const res1 = await engine.commitAt('2026-12-01', '09:30');
  ok('第一次提交成功', Boolean(res1 && res1.sha), JSON.stringify(res1));
  ok('空仓库自动建分支', Boolean(mock.db.refs.main));
  ok(
    '空仓库第一次提交走 Contents API（Git Data API 会 409）',
    mock.db.requests.some((r) => r.method === 'PUT' && /\/contents\//.test(r.path))
  );
  const file1 = mock.db.files['2026/12/2026-12-01.md'];
  ok('文件写入正确路径', Boolean(file1), Object.keys(mock.db.files).join(','));
  ok('文件含标题行', file1 && file1.includes('# 2026-12-01'));
  ok('文件含诗', file1 && file1.includes('山色入寒窗'));
  const c1 = mock.db.commits[mock.db.refs.main];
  ok('提交时间是过去日期的 09:30', c1 && c1.author.date === '2026-12-01T09:30:00+08:00', c1 && c1.author.date);
  ok('作者邮箱正确', c1 && c1.author.email === 'tester@example.com');
  ok('提交信息含诗', c1 && c1.message.startsWith('诗：'));

  const res2 = await engine.commitAt('2026-12-01', '21:10');
  ok('同一天第二次提交成功', Boolean(res2 && res2.sha));
  const file2 = mock.db.files['2026/12/2026-12-01.md'];
  ok('同日内容追加而非覆盖', (file2.match(/## /g) || []).length === 2, String((file2.match(/## /g) || []).length));
  ok('第二次提交的父提交正确', mock.db.commits[mock.db.refs.main].parents[0] === res1.sha);

  /* 6. 引擎状态 */
  process.stdout.write('\n[6] 引擎状态\n');
  ok('统计累计 2 次', engine.state.stats.total === 2, String(engine.state.stats.total));
  ok('AI 计数为 2', engine.state.stats.ai === 2, `ai=${engine.state.stats.ai} local=${engine.state.stats.local}`);
  ok('当天记录 2 个时间点', engine.state.days['2026-12-01'].times.length === 2);
  ok('最后一条有链接', Boolean(engine.state.last && engine.state.last.url));
  const status = engine.status();
  ok('状态含今日计划', status.today && typeof status.today.planned === 'number');
  ok('状态含月历', status.month.length >= 28);

  /* 7. AI 写诗：只认「四句五言/七言」，审校不过就重写 */
  process.stdout.write('\n[7] AI 写诗与审校\n');
  store.update({ ai: { baseUrl: 'http://127.0.0.1:1/v1', timeoutMs: 5000 } });
  const poem = await poetry.compose(store, logger, '2026-12-02');
  ok('AI 不可用时用本地题库', poem.source === 'local', poem.source);
  ok('兜底也有 4 句', poem.lines.length === 4);
  ok('失败原因能报给面板', /请求失败|HTTP/.test(poetry.aiError()), poetry.aiError());

  const twoLine = poetry.readPoem({ title: '冬夜课', lines: ['袅袅欲寻云外鹤', '余香犹在竹炉边'] }, '冬');
  ok('只给两句会被打回', /四句/.test(twoLine.problems.join('；')), JSON.stringify(twoLine.problems));
  const good = poetry.readPoem({ title: '冬夜课', lines: ['孤舟蓑笠翁', '独钓寒江雪', '山色入寒窗', '灯火照残书'] }, '冬');
  ok('四句五言结构合格', good.problems.length === 0, JSON.stringify(good.problems));
  const junk = poetry.readPoem({ title: '冬夜课', lines: ['不要标题编号解释署名', '日期2026冬季', '需要写七言绝句四句', '围绕茶烟冬季'] }, '冬');
  ok('提示词回显过不了结构检查', junk.problems.length >= 3, JSON.stringify(junk.problems));
  const fenced = poetry.parseJsonObject('好的：\n```json\n{"title":"冬夜","lines":["孤舟蓑笠翁"]}\n```');
  ok('围栏和废话里的 JSON 能读出来', Boolean(fenced && fenced.title === '冬夜'));

  /* 7.1 接口地址带不带 /v1 都要能用（404 时自动换另一种） */
  const onlyPlain = await tinyAi({ serve: (c) => ({ status: /\/v1\/chat\/completions$/.test(c.pathname) ? 404 : 200 }) });
  store.update({ ai: { enabled: true, baseUrl: onlyPlain.base + '/v1', model: 'm', timeoutMs: 5000 } });
  const p1 = await poetry.compose(store, logger, '2026-12-03');
  ok('填了 /v1 但那家要裸地址 → 自动改用裸地址', p1.source === 'ai', poetry.aiError());
  const onlyV1 = await tinyAi({ serve: (c) => ({ status: /\/v1\/chat\/completions$/.test(c.pathname) ? 200 : 404 }) });
  store.update({ ai: { baseUrl: onlyV1.base, model: 'm' } });
  const p2 = await poetry.compose(store, logger, '2026-12-04');
  ok('填了裸地址但那家要 /v1 → 自动补 /v1', p2.source === 'ai', poetry.aiError());
  const broken = await tinyAi({ serve: () => 500 });
  store.update({ ai: { baseUrl: broken.base, model: 'm' } });
  const p3 = await poetry.compose(store, logger, '2026-12-05');
  ok('HTTP 500 时兜底且带上状态码', p3.source === 'local' && /HTTP 500/.test(poetry.aiError()), poetry.aiError());
  // 思考型模型：预算被「想」吃光时正文是空的，应该自动加预算再来一次
  const trunc = await tinyAi({
    serve: (c) => (c.isVerify ? {} : c.call === 1 ? { finish: 'length', empty: true } : {})
  });
  store.update({ ai: { baseUrl: trunc.base, model: 'm' } });
  const p4 = await poetry.compose(store, logger, '2026-12-06');
  const retryBody = trunc.calls.length >= 2 ? trunc.calls[1].body : null;
  ok('正文为空（length）会自动加预算重试', p4.source === 'ai' && trunc.calls.length >= 2, `调用 ${trunc.calls.length} 次`);
  ok('重试时预算翻倍', Boolean(retryBody) && retryBody.max_tokens > 1600, retryBody ? `max_tokens=${retryBody.max_tokens}` : '没抓到重试请求');
  ok('请求带上了 reasoning_effort', Boolean(retryBody) && retryBody.reasoning_effort === 'low', retryBody ? String(retryBody.reasoning_effort) : '');

  // 思考内容不算作品：只回 reasoning_content 时必须退回题库，不能把草稿当诗
  const thinkOnly = await tinyAi({
    serve: (c) =>
      c.isVerify
        ? {}
        : { reasoning: JSON.stringify({ title: '春江', lines: ['春江潮水连海平', '海上明月共潮生', '滟滟随波千万里', '何处春江无月明'] }) }
  });
  store.update({ ai: { baseUrl: thinkOnly.base, model: 'm' } });
  const p4b = await poetry.compose(store, logger, '2026-12-06');
  ok('只有 reasoning_content 时不当作诗', p4b.source === 'local', `source=${p4b.source} err=${poetry.aiError()}`);

  /* 7.2 审校不过 → 带着意见重写 */
  let verifyCount = 0;
  const picky = await tinyAi({
    serve: (c) => {
      if (!c.isVerify) return {};
      verifyCount += 1;
      return verifyCount === 1 ? { json: { ok: false, reason: '第三句出韵' } } : {};
    }
  });
  store.update({ ai: { baseUrl: picky.base, model: 'm' } });
  const p5 = await poetry.compose(store, logger, '2026-12-07');
  ok('审校不过会重写一轮再收下', p5.source === 'ai' && verifyCount === 2, `source=${p5.source} 审校=${verifyCount}`);
  const asked = picky.calls.filter((c) => !c.isVerify).length;
  ok('重写时把意见带给了模型', asked === 2, `生成请求 ${asked} 次`);

  let neverCount = 0;
  const never = await tinyAi({
    serve: (c) => {
      if (!c.isVerify) return {};
      neverCount += 1;
      return { json: { ok: false, reason: '不像一首诗' } };
    }
  });
  store.update({ ai: { baseUrl: never.base, model: 'm' } });
  const p6 = await poetry.compose(store, logger, '2026-12-08');
  ok('三轮都不过就退回本地题库', p6.source === 'local' && neverCount === 3, `source=${p6.source} 审校=${neverCount}`);

  onlyPlain.server.close();
  onlyV1.server.close();
  broken.server.close();
  trunc.server.close();
  thinkOnly.server.close();
  picky.server.close();
  never.server.close();

  /* 8. 面板服务 */
  process.stdout.write('\n[8] 面板服务\n');
  store.update({ ai: { enabled: false } });
  engine.ensureToday();
  const uiDir = path.join(__dirname, 'ui');
  const server = createServer({ store, engine, logger, uiDir, onRestart: () => {}, githubApiBase: mock.base });
  const port = await listen(server, 0, '127.0.0.1');
  const getJson = (p) =>
    new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: p }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode, text: b, type: res.headers['content-type'] }));
      }).on('error', reject);
    });
  const postJson = (p, obj) =>
    new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(obj || {}), 'utf8');
      const req = http.request(
        { host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length } },
        (res) => {
          let b = '';
          res.on('data', (c) => (b += c));
          res.on('end', () => {
            let j = null;
            try {
              j = JSON.parse(b);
            } catch (_) {}
            resolve({ status: res.statusCode, json: j, text: b });
          });
        }
      );
      req.on('error', reject);
      req.end(data);
    });
  const idx = await getJson('/');
  ok('首页返回 HTML', idx.status === 200 && /诗签/.test(idx.text), String(idx.status));
  const st = await getJson('/api/status');
  let stj = null;
  try {
    stj = JSON.parse(st.text);
  } catch (_) {}
  ok('/api/status 返回 JSON', st.status === 200 && stj && stj.today, String(st.status));
  const cfg = await getJson('/api/config');
  ok('/api/config 不含令牌明文', cfg.status === 200 && !cfg.text.includes('ghp_test_value_123'));
  const h = await getJson('/health');
  ok('/health 正常', h.status === 200);

  /* 测试仓库：用面板里还没保存的表单值直接测 */
  store.update({ github: { repo: '' } });
  const gd1 = await postJson('/api/test-github', { draft: { repo: '', token: '' } });
  ok('测试仓库：没填仓库时提示仓库', gd1.json && gd1.json.ok === false && /仓库/.test(gd1.json.steps[0]), gd1.text);
  const gd2 = await postJson('/api/test-github', {
    draft: { repo: 'tester/poems', branch: '', name: '诗签', email: 'tester@example.com' }
  });
  ok('测试仓库：用表单值直接测（不用先保存）', gd2.json && gd2.json.ok === true, gd2.text);
  store.update({ github: { repo: 'tester/poems' } });

  /* 试写一首：同样允许用面板上还没保存的地址/模型/密钥 */
  const dAi = await tinyAi(() => 200);
  const ai1 = await postJson('/api/test-ai', {
    draft: { enabled: true, baseUrl: dAi.base, model: 'm', key: 'sk-draft-test' }
  });
  ok(
    '试写一首：不用先保存也能测',
    ai1.json && ai1.json.poem && ai1.json.poem.source === 'ai' && ai1.json.usedDraft === true,
    ai1.text
  );
  store.setSecret('aiKey', '');
  const ai2 = await postJson('/api/test-ai', {
    draft: { enabled: true, baseUrl: dAi.base, model: 'm', key: '' }
  });
  ok(
    '试写一首：没填密钥时走题库兜底',
    ai2.json && ai2.json.poem && ai2.json.poem.source === 'local',
    ai2.text
  );
  dAi.server.close();

  /* 配好之后，今天「失败满 3 次已放弃」的点位要能重新生效 */
  const today = util.ymd(new Date());
  engine.state.today = { date: today, planned: 1, times: ['09:00'], kind: 'test', note: '', done: 0 };
  engine.state.keys[`${today}|09:00`] = { s: 'fail', n: 3, at: new Date().toISOString() };
  const revived = engine.reviveToday();
  ok('配好后今天被放弃的点位重新生效', revived === 1 && !engine.state.keys[`${today}|09:00`], String(revived));
  engine.state.keys[`${today}|09:00`] = { s: 'done', n: 1, at: new Date().toISOString() };
  const revived2 = engine.reviveToday();
  ok('已提交的点位不会被重排', revived2 === 0, String(revived2));

  server.close();

  /* 收尾 */
  mock.server.close();
  mockAi.server.close();
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch (_) {}

  process.stdout.write(`\n结果：${pass} 通过，${fail} 失败\n`);
  if (fail) {
    process.stdout.write('失败项：\n' + failures.map((f) => '  - ' + f).join('\n') + '\n');
    process.exit(1);
  }
  process.stdout.write('全部通过 ✔\n');
}

main().catch((e) => {
  process.stdout.write('\n自测异常：' + (e && e.stack ? e.stack : e) + '\n');
  process.exit(1);
});
