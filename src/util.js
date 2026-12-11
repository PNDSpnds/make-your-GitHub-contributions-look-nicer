'use strict';
/**
 * 通用工具：时间、随机、日志、HTTP 客户端（自带代理，零第三方依赖）
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const tls = require('tls');
const zlib = require('zlib');
const { spawn } = require('child_process');

const pad2 = (n) => String(n).padStart(2, '0');

/* ---------------------------------- 随机 ---------------------------------- */

function hash32(str) {
  let h = 2166136261 >>> 0;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 由任意字符串得到确定性随机源 */
function rngFor(seed) {
  return mulberry32(hash32(seed));
}

/** 泊松分布抽样（Knuth，lambda 较小时够用） */
function poisson(rng, lambda) {
  const L = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= rng();
  } while (p > L && k < 200);
  return k - 1;
}

function randomSeed(len = 16) {
  const chars = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const buf = require('crypto').randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += chars[buf[i] % chars.length];
  return out;
}

/* ---------------------------------- 时间 ---------------------------------- */

function ymd(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function pad2v(n) {
  return pad2(n);
}

function parseYmd(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s).trim());
  if (!m) throw new Error('日期格式应为 YYYY-MM-DD：' + s);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
}

function addDays(d, n) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
  x.setDate(x.getDate() + n);
  return x;
}

function parseHHMM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s).trim());
  if (!m) return 0;
  return Math.min(23 * 60 + 59, Number(m[1]) * 60 + Number(m[2]));
}

function minutesToHHMM(mins) {
  const m = Math.max(0, Math.min(24 * 60 - 1, Math.round(mins)));
  return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
}

/** 本地时间 + 时区偏移，例如 2026-12-10T21:42:00+08:00 */
function isoWithOffset(d) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  const y = d.getFullYear();
  const mo = pad2(d.getMonth() + 1);
  const da = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const mi = pad2(d.getMinutes());
  const ss = pad2(d.getSeconds());
  return `${y}-${mo}-${da}T${hh}:${mi}:${ss}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function dayOfYear(d) {
  const start = Date.UTC(d.getFullYear(), 0, 1);
  const cur = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.floor((cur - start) / 86400000) + 1;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function stamp(d = new Date()) {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/* ---------------------------------- 日志 ---------------------------------- */

class Logger {
  constructor(dir, { quiet = false, maxRing = 800 } = {}) {
    this.dir = dir;
    this.quiet = quiet;
    this.ring = [];
    this.maxRing = maxRing;
  }

  _write(level, msg) {
    const d = new Date();
    const line = `[${isoWithOffset(d)}] ${level} ${msg}`;
    this.ring.push(line);
    if (this.ring.length > this.maxRing) this.ring.splice(0, this.ring.length - this.maxRing);
    if (!this.quiet) {
      const prefix = { INFO: '', WARN: '! ', ERROR: 'x ' }[level] || '';
      process.stdout.write(`${prefix}${stamp(d)} ${msg}\n`);
    }
    if (this.dir) {
      try {
        fs.mkdirSync(path.join(this.dir, 'logs'), { recursive: true });
        fs.appendFileSync(path.join(this.dir, 'logs', `${ymd(d)}.log`), line + '\n', 'utf8');
      } catch (_) {
        /* 磁盘不可写时静默 */
      }
    }
  }

  info(msg) {
    this._write('INFO', msg);
  }
  warn(msg) {
    this._write('WARN', msg);
  }
  error(msg) {
    this._write('ERROR', msg);
  }
  recent(n = 200) {
    return this.ring.slice(-n);
  }
}

/* ------------------------------ 简易 HTTP ------------------------------ */

function decodeChunked(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const e = buf.indexOf('\r\n', i);
    if (e < 0) break;
    const size = parseInt(buf.slice(i, e).toString('ascii').split(';')[0].trim(), 16);
    if (!isFinite(size) || size === 0) break;
    out.push(buf.slice(e + 2, e + 2 + size));
    i = e + 2 + size + 2;
  }
  return Buffer.concat(out);
}

function parseResponse(buf) {
  const idx = buf.indexOf('\r\n\r\n');
  if (idx < 0) throw new Error('响应格式异常（未找到头部结束符）');
  const lines = buf.slice(0, idx).toString('utf8').split('\r\n');
  const status = parseInt((lines[0] || '').split(' ')[1], 10);
  const headers = {};
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].indexOf(':');
    if (p > 0) headers[lines[i].slice(0, p).trim().toLowerCase()] = lines[i].slice(p + 1).trim();
  }
  let body = buf.slice(idx + 4);
  if (/chunked/i.test(headers['transfer-encoding'] || '')) body = decodeChunked(body);
  const enc = String(headers['content-encoding'] || '').toLowerCase();
  try {
    if (enc === 'gzip') body = zlib.gunzipSync(body);
    else if (enc === 'deflate') body = zlib.inflateSync(body);
    else if (enc === 'br') body = zlib.brotliDecompressSync(body);
  } catch (_) {
    /* 解压失败就用原始内容 */
  }
  return { status, headers, text: body.toString('utf8'), body };
}

function parseProxy(str) {
  if (!str) return null;
  let s = String(str).trim();
  if (!/^[a-z0-9]+:\/\//i.test(s)) s = 'http://' + s;
  let u;
  try {
    u = new URL(s);
  } catch (_) {
    throw new Error('代理地址无法解析：' + str);
  }
  const proto = u.protocol.replace(':', '').toLowerCase();
  const proxy = {
    socks: proto.startsWith('socks'),
    host: u.hostname,
    port: Number(u.port || (proto.startsWith('socks') ? 1080 : 8080)),
    user: decodeURIComponent(u.username || ''),
    pass: decodeURIComponent(u.password || '')
  };
  if (proxy.user) {
    proxy.authBasic = Buffer.from(`${proxy.user}:${proxy.pass}`).toString('base64');
  }
  return proxy;
}

function connectSocks(sock, proxy, host, port) {
  return new Promise((resolve, reject) => {
    let stage = 0;
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0) {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05) return reject(new Error('SOCKS 代理响应异常'));
        const method = buf[1];
        buf = buf.slice(2);
        if (method === 0x02) {
          const u = Buffer.from(proxy.user, 'utf8');
          const p = Buffer.from(proxy.pass, 'utf8');
          sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
          stage = 1;
          return;
        }
        if (method === 0x00) {
          stage = 2;
          sendConnect();
          return;
        }
        return reject(new Error('SOCKS 代理要求不支持的认证方式'));
      }
      if (stage === 1) {
        if (buf.length < 2) return;
        if (buf[1] !== 0x00) return reject(new Error('SOCKS 代理认证失败'));
        buf = buf.slice(2);
        stage = 2;
        sendConnect();
        return;
      }
      if (stage === 2) {
        if (buf.length < 5) return;
        if (buf[1] !== 0x00) return reject(new Error('SOCKS 代理连接失败，代码 ' + buf[1]));
        const atyp = buf[3];
        const need = atyp === 0x01 ? 4 + 6 : atyp === 0x04 ? 4 + 18 : 4 + 1 + buf[4] + 2;
        if (buf.length < need) return;
        sock.removeListener('data', onData);
        resolve();
      }
    };
    const sendConnect = () => {
      const addr = Buffer.from(host, 'utf8');
      sock.write(
        Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, addr.length]), addr, Buffer.from([port >> 8, port & 0xff])])
      );
    };
    sock.on('data', onData);
    sock.on('error', reject);
    if (proxy.authBasic) sock.write(Buffer.from([0x05, 0x02, 0x00, 0x02]));
    else sock.write(Buffer.from([0x05, 0x01, 0x00]));
  });
}

function connectTunnel(sock, proxy, host, port) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      const head = buf.slice(0, idx).toString('utf8');
      const status = parseInt(head.split(' ')[1], 10);
      sock.removeListener('data', onData);
      if (status !== 200) return reject(new Error('代理 CONNECT 失败，状态 ' + status));
      resolve();
    };
    sock.on('data', onData);
    sock.on('error', reject);
    sock.write(
      `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${
        proxy.authBasic ? `Proxy-Authorization: Basic ${proxy.authBasic}\r\n` : ''
      }\r\n`
    );
  });
}

/**
 * 一次 HTTP 请求（自实现，支持 http/https + HTTP(S)/SOCKS5 代理 + 重定向）
 * @returns {Promise<{status:number, headers:object, text:string, body:Buffer}>}
 */
function httpRequest(opts) {
  const method = String(opts.method || 'GET').toUpperCase();
  const timeoutMs = opts.timeoutMs || 30000;
  const proxy = opts.proxy ? parseProxy(opts.proxy) : null;
  const bodyBuf = opts.body == null ? null : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(String(opts.body), 'utf8');

  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(opts.url);
    } catch (e) {
      return reject(new Error('URL 无效：' + opts.url));
    }
    const isHttps = url.protocol === 'https:';
    const host = url.hostname;
    const port = Number(url.port || (isHttps ? 443 : 80));
    const displayHost = url.host;

    let finished = false;
    const sockets = [];
    const fail = (err) => {
      if (finished) return;
      finished = true;
      sockets.forEach((s) => {
        try {
          s.destroy();
        } catch (_) {}
      });
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const start = async () => {
      let raw;
      try {
        if (!proxy) {
          raw = isHttps
            ? tls.connect({ host, port, servername: host, ALPNProtocols: ['http/1.1'] })
            : net.connect({ host, port });
          sockets.push(raw);
          await new Promise((res, rej) => {
            raw.once('secureConnect', res);
            raw.once(isHttps ? 'secureConnect' : 'connect', res);
            raw.once('error', rej);
          });
        } else {
          const ps = net.connect({ host: proxy.host, port: proxy.port });
          sockets.push(ps);
          await new Promise((res, rej) => {
            ps.once('connect', res);
            ps.once('error', rej);
          });
          if (proxy.socks) {
            await connectSocks(ps, proxy, host, port);
          } else {
            await connectTunnel(ps, proxy, host, port);
          }
          if (isHttps) {
            const ts = tls.connect({ socket: ps, servername: host, ALPNProtocols: ['http/1.1'] });
            sockets.push(ts);
            await new Promise((res, rej) => {
              ts.once('secureConnect', res);
              ts.once('error', rej);
            });
            raw = ts;
          } else {
            raw = ps;
          }
        }
      } catch (e) {
        return fail(new Error(`连接 ${displayHost} 失败：${e.message}`));
      }

      raw.setTimeout(timeoutMs, () => fail(new Error(`请求超时（${timeoutMs}ms）：${displayHost}`)));
      raw.on('error', (e) => fail(new Error(`连接 ${displayHost} 出错：${e.message}`)));

      const headers = {
        Host: displayHost,
        Connection: 'close',
        Accept: '*/*',
        'User-Agent': opts.userAgent || 'PoemCommit/1.0'
      };
      if (bodyBuf) headers['Content-Length'] = String(bodyBuf.length);
      else if (method !== 'GET' && method !== 'HEAD') headers['Content-Length'] = '0';
      Object.assign(headers, opts.headers || {});

      // 走 HTTP 代理且目标是 http 时，请求行要用绝对地址
      const useAbsolute = proxy && !proxy.socks && !isHttps;
      const target = useAbsolute ? url.href : url.pathname + (url.search || '');
      let head = `${method} ${target} HTTP/1.1\r\n`;
      Object.keys(headers).forEach((k) => {
        if (headers[k] === undefined || headers[k] === null) return;
        head += `${k}: ${headers[k]}\r\n`;
      });
      if (useAbsolute && proxy.authBasic) head += `Proxy-Authorization: Basic ${proxy.authBasic}\r\n`;
      head += '\r\n';

      const chunks = [];
      let settled = false;
      const finish = () => {
        if (settled || finished) return;
        settled = true;
        finished = true;
        clearTimeout(timer);
        try {
          resolve(parseResponse(Buffer.concat(chunks)));
        } catch (e) {
          reject(e);
        }
      };
      const timer = setTimeout(() => fail(new Error(`请求超时（${timeoutMs}ms）：${displayHost}`)), timeoutMs + 500);

      raw.on('data', (c) => chunks.push(c));
      raw.on('end', finish);
      raw.on('close', () => {
        if (chunks.length) finish();
      });
      raw.on('error', () => {});
      try {
        raw.write(head);
        if (bodyBuf) raw.write(bodyBuf);
      } catch (e) {
        return fail(new Error('发送请求失败：' + e.message));
      }
    };

    start().catch(fail);
  });
}

/** 带重定向跟随的请求 */
async function request(opts, depth = 0) {
  const res = await httpRequest(opts);
  const loc = res.headers.location;
  if ([301, 302, 303, 307, 308].includes(res.status) && loc && depth < (opts.maxRedirects || 3)) {
    const next = new URL(loc, opts.url).href;
    const is303 = res.status === 303;
    return request(
      Object.assign({}, opts, {
        url: next,
        method: is303 ? 'GET' : opts.method,
        body: is303 ? null : opts.body
      }),
      depth + 1
    );
  }
  return res;
}

function openBrowser(url) {
  try {
    const child = spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  pad2: pad2v,
  hash32,
  mulberry32,
  rngFor,
  poisson,
  randomSeed,
  ymd,
  parseYmd,
  addDays,
  parseHHMM,
  minutesToHHMM,
  isoWithOffset,
  dayOfYear,
  sleep,
  Logger,
  httpRequest,
  request,
  parseProxy,
  openBrowser
};
