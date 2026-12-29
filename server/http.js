'use strict';

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// 让 async 路由的异常交给 Express 的错误处理（Express 4 不会自动捕获）
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function errorHandler(err, req, res, _next) {
  if (err instanceof ApiError) {
    return res.status(err.status).json({ error: err.message });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: '请求格式错误' });
  }
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: '文件太大' });
  }
  console.error('[server error]', err);
  res.status(500).json({ error: '服务器内部错误' });
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function requireString(value, label, { min = 1, max = 200 } = {}) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s.length < min) throw new ApiError(400, `${label}不能为空`);
  if (s.length > max) throw new ApiError(400, `${label}不能超过 ${max} 个字符`);
  return s;
}

function parseId(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new ApiError(400, '无效的 ID');
  return n;
}

module.exports = { ApiError, ah, errorHandler, EMAIL_RE, normalizeEmail, requireString, parseId };
