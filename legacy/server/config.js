'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');

function loadConfig(overrides = {}) {
  const dataDir = path.resolve(overrides.dataDir || process.env.DATA_DIR || path.join(ROOT, 'data'));
  fs.mkdirSync(dataDir, { recursive: true });

  // 会话/验证码签名密钥：未配置时自动生成并保存在数据目录里，重启后保持不变
  let secret = process.env.APP_SECRET;
  if (!secret) {
    const secretFile = path.join(dataDir, 'secret.key');
    if (fs.existsSync(secretFile)) {
      secret = fs.readFileSync(secretFile, 'utf8').trim();
    } else {
      secret = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(secretFile, secret, { mode: 0o600 });
    }
  }

  const smtpHost = process.env.SMTP_HOST || '';
  return {
    port: Number(overrides.port ?? process.env.PORT ?? 3000),
    host: overrides.host || process.env.HOST || '0.0.0.0',
    dataDir,
    dbFile: overrides.dbFile || path.join(dataDir, 'chat.db'),
    uploadDir: path.join(dataDir, 'uploads'),
    publicDir: path.join(ROOT, 'public'),
    secret,
    sessionDays: 30,
    codeTtlMinutes: 10,
    codeCooldownSeconds: 60,
    codeMaxAttempts: 5,
    maxUploadBytes: 10 * 1024 * 1024,
    maxMessageChars: 5000,
    smtp: smtpHost
      ? {
          host: smtpHost,
          port: Number(process.env.SMTP_PORT || 465),
          secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : Number(process.env.SMTP_PORT || 465) === 465,
          user: process.env.SMTP_USER || '',
          pass: process.env.SMTP_PASS || '',
        }
      : null,
    mailFrom: process.env.MAIL_FROM || process.env.SMTP_USER || 'chat@localhost',
    // 前端部署在别的域名（如 GitHub Pages）时，填写前端的来源，多个用英文逗号分隔
    corsOrigins: (process.env.CORS_ORIGINS || '')
      .split(',')
      .map((s) => s.trim().replace(/\/$/, ''))
      .filter(Boolean),
    ...overrides.extra,
  };
}

module.exports = { loadConfig, ROOT };
