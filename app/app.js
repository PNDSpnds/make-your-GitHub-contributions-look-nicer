'use strict';
/**
 * 程序入口。
 * 目录约定（打包后）：
 *   诗签.exe
 *   运行时\node.exe
 *   app\app.js  ← 本文件
 *   data\       配置 / 状态 / 日志（运行时生成）
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const util = require('./util');
const { Store, readiness } = require('./config');
const { Engine } = require('./engine');
const { createServer, listen, localIPs } = require('./server');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const hasFlag = (f) => args.includes(f);
const argValue = (f) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : '';
};

const store = new Store(ROOT);
const logger = new util.Logger(store.dataDir, { quiet: hasFlag('--hidden') });
let PORT = Number(argValue('--port')) || 0;

/** 是否已有实例在跑 */
function probe(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1200 }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          resolve(Boolean(j && j.ok));
        } catch (_) {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

async function main() {
  store.load();
  if (!PORT) PORT = store.cfg.app.port || 17860;
  store.__problems = readiness(store);
  logger.info(`诗签 v1.0 启动｜目录 ${ROOT}`);

  const already = await probe(PORT);
  if (already && !hasFlag('--restart-child')) {
    logger.info(`已有实例在 ${PORT} 端口正常运行，这次不再重复启动（面板请用托盘图标打开）`);
    setTimeout(() => process.exit(0), 800);
    return;
  }

  const engine = new Engine(store, logger);
  const uiDir = path.join(__dirname, 'ui');

  const server = createServer({
    store,
    engine,
    logger,
    uiDir,
    onRestart: () => {
      logger.info('正在重启…');
      restartSelf();
    }
  });

  const lan = store.cfg.app.lan !== false;
  const host = lan ? '0.0.0.0' : '127.0.0.1';
  const port = await listen(server, PORT, host);
  const url = `http://127.0.0.1:${port}/`;
  const lanUrls = lan ? localIPs().map((ip) => `http://${ip}:${port}/`) : [];
  logger.info(`面板地址：${url}`);
  lanUrls.forEach((u) => logger.info(`局域网地址：${u}`));

  engine.start();

  // 后台进程不开浏览器：开不开面板是启动器的决定（它是唯一见过「用户手动双击」的那一层）。
  // 这里只把「设置没填完」写进日志，启动器那边会读到同一个提示。
  if (store.__problems.length) {
    logger.warn('还有设置没填完：' + store.__problems.join('；'));
    logger.warn('打开托盘图标 →「打开面板」即可填，只有这一个入口会开浏览器');
  }

  const tick = setInterval(() => {
    // 心跳：避免极端情况下事件循环被意外清空
    engine.state.lastTick = new Date().toISOString();
  }, 60000);
  tick.unref();

  process.on('SIGINT', () => {
    logger.info('收到退出信号，正在保存状态');
    engine.save();
    process.exit(0);
  });
  process.on('uncaughtException', (e) => {
    logger.error('未捕获异常：' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e));
  });
  process.on('unhandledRejection', (e) => {
    logger.error('未处理的 Promise 拒绝：' + (e && e.message ? e.message : e));
  });
}

function restartSelf() {
  try {
    const child = spawn(process.execPath, [__filename, ...args.filter((a) => a !== '--restart-child'), '--restart-child'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: ROOT
    });
    child.unref();
    setTimeout(() => process.exit(0), 500);
  } catch (e) {
    logger.error('重启失败：' + e.message);
    process.exit(1);
  }
}

main().catch((e) => {
  logger.error('启动失败：' + (e && e.stack ? e.stack : e));
  if (!hasFlag('--hidden')) process.stdout.write('启动失败，详见 data/logs\n');
  setTimeout(() => process.exit(1), 1500);
});
