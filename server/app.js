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

  const httpServer = http.createServer(app);
  const { io, notify } = createRealtime(httpServer, { db });

  const auth = createAuth({ db, config, mailer });
  const { requireAuth } = auth;

  app.use('/api/auth', auth.router);
  app.use('/api', createSocial({ db, config, requireAuth, notify }));
  app.use(createUploads({ config, requireAuth }));

  // 第三方前端库（离线可用，不依赖外部 CDN）
  app.get('/vendor/marked.js', (req, res) => res.sendFile(path.join(ROOT, 'node_modules/marked/lib/marked.umd.js')));
  app.get('/vendor/purify.js', (req, res) => res.sendFile(path.join(ROOT, 'node_modules/dompurify/dist/purify.min.js')));

  app.use(express.static(config.publicDir, { index: 'index.html', fallthrough: true }));

  // 其余非 API 路径回退到单页应用
  app.get(/^\/(?!api\/|uploads\/|socket\.io\/).*/, (req, res) => {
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
