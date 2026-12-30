'use strict';

const http = require('http');
const path = require('path');
const express = require('express');
const { openDatabase } = require('./db');
const { createMailer } = require('./mail');
const { createAuth } = require('./auth');
const { createSocial } = require('./social');
const { createUploads } = require('./uploads');
const { createRealtime } = require('./realtime');
const { errorHandler } = require('./http');
const { ROOT } = require('./config');

function createApp(config) {
  const db = openDatabase(config.dbFile);
  const mailer = createMailer(config);
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use(express.json({ limit: '100kb' }));

  // 前端部署在其他域名时（如 GitHub Pages），只允许配置过的来源跨域访问
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && config.corsOrigins.includes(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Allow-Credentials', 'true');
      res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
      res.set('Vary', 'Origin');
      if (req.method === 'OPTIONS') return res.status(204).end();
    }
    next();
  });

  const httpServer = http.createServer(app);
  const { io, notify } = createRealtime(httpServer, { db, config });

  const auth = createAuth({ db, config, mailer });
  const { requireAuth } = auth;

  app.get('/api/health', (req, res) => res.json({ ok: true }));
  app.use('/api/auth', auth.router);
  app.use('/api', createSocial({ db, config, requireAuth, notify }));
  app.use(createUploads({ config, requireAuth }));

  // 第三方前端库（离线可用，不依赖外部 CDN）
  app.get('/vendor/marked.js', (req, res) => res.sendFile(path.join(ROOT, 'node_modules/marked/lib/marked.umd.js')));
  app.get('/vendor/purify.js', (req, res) => res.sendFile(path.join(ROOT, 'node_modules/dompurify/dist/purify.min.js')));
  app.get('/vendor/socket.io.js', (req, res) =>
    res.sendFile(path.join(ROOT, 'node_modules/socket.io/client-dist/socket.io.min.js'))
  );

  app.use(express.static(config.publicDir, { index: 'index.html', fallthrough: true }));

  // 其余非 API 路径回退到单页应用
  app.get(/^\/(?!api\/|uploads\/|socket\.io\/|vendor\/).*/, (req, res) => {
    res.sendFile(path.join(config.publicDir, 'index.html'));
  });

  app.use((req, res) => res.status(404).json({ error: '接口不存在' }));
  app.use(errorHandler);

  const cleanupFn = () => {
    io.close();
    httpServer.close();
    db.close();
  };

  return { app, httpServer, io, db, mailer, notify, close: cleanupFn };
}

module.exports = { createApp };
