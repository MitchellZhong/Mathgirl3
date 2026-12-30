'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const cookie = require('cookie');
const { ApiError, ah, EMAIL_RE, normalizeEmail, requireString } = require('./http');

const SESSION_COOKIE = 'sid';
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 72; // bcrypt 只使用前 72 字节

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function hashCode(config, email, purpose, code) {
  return crypto.createHmac('sha256', config.secret).update(`${email}|${purpose}|${code}`).digest('hex');
}

function generateUid(db) {
  const exists = db.prepare('SELECT 1 FROM users WHERE uid = ?');
  for (let i = 0; i < 50; i++) {
    const uid = String(crypto.randomInt(10000000, 100000000));
    if (!exists.get(uid)) return uid;
  }
  throw new ApiError(500, '无法分配用户 ID，请重试');
}

function validatePassword(password) {
  const p = typeof password === 'string' ? password : '';
  if (p.length < PASSWORD_MIN) throw new ApiError(400, `密码至少 ${PASSWORD_MIN} 位`);
  if (Buffer.byteLength(p, 'utf8') > PASSWORD_MAX) throw new ApiError(400, '密码过长');
  return p;
}

function createSession(db, config, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + config.sessionDays * 24 * 3600 * 1000;
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(token), userId, expiresAt);
  return { token, expiresAt };
}

// 按 token 查找当前用户
function userFromToken(db, token) {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT u.id, u.uid, u.email, u.nickname FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`
    )
    .get(sha256(token), Date.now());
  return row || null;
}

// 从 Authorization: Bearer <token> 或 Cookie 中取出 token（跨域部署时使用 Bearer）
function tokenFromHeaders(headers) {
  const auth = headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return cookie.parse(headers.cookie || '')[SESSION_COOKIE] || null;
}

function createAuth({ db, config, mailer }) {
  const findUserByEmail = db.prepare('SELECT id FROM users WHERE email = ?');

  function setSessionCookie(res, token, expiresAt) {
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      expires: new Date(expiresAt),
      secure: process.env.COOKIE_SECURE === 'true',
    });
  }

  function requireAuth(req, res, next) {
    const user = userFromToken(db, tokenFromHeaders(req.headers));
    if (!user) return next(new ApiError(401, '请先登录'));
    req.user = user;
    next();
  }

  // 发送验证码
  async function sendCode(req, res) {
    const email = normalizeEmail(req.body.email);
    const purpose = req.body.purpose;
    if (!EMAIL_RE.test(email)) throw new ApiError(400, '邮箱格式不正确');
    if (!['register', 'reset'].includes(purpose)) throw new ApiError(400, '未知的验证码用途');

    const registered = Boolean(findUserByEmail.get(email));
    if (purpose === 'register' && registered) throw new ApiError(409, '该邮箱已注册，请直接登录');
    if (purpose === 'reset' && !registered) throw new ApiError(404, '该邮箱尚未注册');

    const last = db
      .prepare('SELECT created_at FROM email_codes WHERE email = ? AND purpose = ? ORDER BY id DESC LIMIT 1')
      .get(email, purpose);
    if (last && Date.now() - last.created_at < config.codeCooldownSeconds * 1000) {
      const wait = Math.ceil((config.codeCooldownSeconds * 1000 - (Date.now() - last.created_at)) / 1000);
      throw new ApiError(429, `发送太频繁，请 ${wait} 秒后再试`);
    }

    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const now = Date.now();
    db.prepare(
      'INSERT INTO email_codes (email, purpose, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(email, purpose, hashCode(config, email, purpose, code), now + config.codeTtlMinutes * 60000, now);

    const action = purpose === 'register' ? '注册' : '重置密码';
    try {
      await mailer.send({
        to: email,
        subject: `【聊天室】${action}验证码`,
        text: `您的${action}验证码是：${code}\n验证码 ${config.codeTtlMinutes} 分钟内有效，请勿泄露给他人。\n如非本人操作，请忽略此邮件。`,
      });
    } catch (err) {
      console.error('[mail] 发送失败', err);
      throw new ApiError(500, '验证码邮件发送失败，请检查 SMTP 配置');
    }
    res.json({ ok: true, expiresInSeconds: config.codeTtlMinutes * 60 });
  }

  // 校验验证码（成功后标记为已使用）
  function verifyCode(email, purpose, code) {
    const row = db
      .prepare('SELECT * FROM email_codes WHERE email = ? AND purpose = ? AND used = 0 ORDER BY id DESC LIMIT 1')
      .get(email, purpose);
    if (!row || row.expires_at < Date.now()) throw new ApiError(400, '验证码无效或已过期，请重新获取');
    if (row.attempts >= config.codeMaxAttempts) throw new ApiError(400, '错误次数过多，请重新获取验证码');

    const given = String(code || '').trim();
    const ok =
      given.length === 6 &&
      crypto.timingSafeEqual(Buffer.from(row.code_hash, 'hex'), Buffer.from(hashCode(config, email, purpose, given), 'hex'));
    if (!ok) {
      db.prepare('UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?').run(row.id);
      throw new ApiError(400, '验证码错误');
    }
    db.prepare('UPDATE email_codes SET used = 1 WHERE id = ?').run(row.id);
  }

  function publicUser(row) {
    return { id: row.id, uid: row.uid, email: row.email, nickname: row.nickname };
  }

  const router = require('express').Router();

  router.post('/send-code', ah(sendCode));

  router.post(
    '/register',
    ah(async (req, res) => {
      const email = normalizeEmail(req.body.email);
      if (!EMAIL_RE.test(email)) throw new ApiError(400, '邮箱格式不正确');
      const nickname = requireString(req.body.nickname, '昵称', { max: 20 });
      const password = validatePassword(req.body.password);
      if (findUserByEmail.get(email)) throw new ApiError(409, '该邮箱已注册，请直接登录');
      verifyCode(email, 'register', req.body.code);

      const passwordHash = await bcrypt.hash(password, 10);
      const uid = generateUid(db);
      const info = db
        .prepare('INSERT INTO users (uid, email, nickname, password_hash, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(uid, email, nickname, passwordHash, Date.now());
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);

      const session = createSession(db, config, user.id);
      setSessionCookie(res, session.token, session.expiresAt);
      res.status(201).json({ user: publicUser(user), token: session.token });
    })
  );

  router.post(
    '/login',
    ah(async (req, res) => {
      const email = normalizeEmail(req.body.email);
      const password = typeof req.body.password === 'string' ? req.body.password : '';
      const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      // 即使用户不存在也执行一次 bcrypt 比较，避免通过响应时间探测邮箱是否注册
      const hash = user ? user.password_hash : '$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinv';
      const ok = await bcrypt.compare(password, hash);
      if (!user || !ok) throw new ApiError(401, '邮箱或密码错误');

      const session = createSession(db, config, user.id);
      setSessionCookie(res, session.token, session.expiresAt);
      res.json({ user: publicUser(user), token: session.token });
    })
  );

  router.post(
    '/reset-password',
    ah(async (req, res) => {
      const email = normalizeEmail(req.body.email);
      if (!EMAIL_RE.test(email)) throw new ApiError(400, '邮箱格式不正确');
      const user = findUserByEmail.get(email);
      if (!user) throw new ApiError(404, '该邮箱尚未注册');
      const password = validatePassword(req.body.password);
      verifyCode(email, 'reset', req.body.code);

      const passwordHash = await bcrypt.hash(password, 10);
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, user.id);
      // 改密后让该账号所有旧会话失效
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
      res.json({ ok: true });
    })
  );

  router.post('/logout', (req, res) => {
    const token = tokenFromHeaders(req.headers);
    if (token) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
    }
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.json({ ok: true });
  });

  router.get('/me', requireAuth, (req, res) => {
    res.json({ user: publicUser(req.user) });
  });

  router.patch(
    '/me',
    requireAuth,
    ah((req, res) => {
      const nickname = requireString(req.body.nickname, '昵称', { max: 20 });
      db.prepare('UPDATE users SET nickname = ? WHERE id = ?').run(nickname, req.user.id);
      res.json({ user: { ...req.user, nickname } });
    })
  );

  // 清理过期会话与验证码（每小时一次）
  const cleanup = setInterval(() => {
    const now = Date.now();
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
    db.prepare('DELETE FROM email_codes WHERE expires_at < ?').run(now - 3600 * 1000);
  }, 3600 * 1000);
  cleanup.unref();

  return { router, requireAuth, validatePassword };
}

module.exports = { createAuth, userFromToken, tokenFromHeaders, SESSION_COOKIE };
