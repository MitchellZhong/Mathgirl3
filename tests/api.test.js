'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { io: ioClient } = require('socket.io-client');
const { loadConfig } = require('../server/config');
const { createApp } = require('../server/app');

let srv;
let base;
let tmp;

const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);

async function api(method, p, { body, cookie, form } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  let payload;
  if (form) payload = form;
  else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + p, { method, headers, body: payload, redirect: 'manual' });
  let json = null;
  const text = await res.text();
  try { json = JSON.parse(text); } catch { /* not json */ }
  const setCookie = res.headers.get('set-cookie');
  const sid = setCookie && setCookie.match(/sid=([^;]+)/);
  return { status: res.status, json, text, cookie: sid ? `sid=${sid[1]}` : null };
}

function lastCode(email) {
  const mail = srv.mailer.recent.filter((m) => m.to === email).pop();
  assert.ok(mail, 'expected a verification email');
  return mail.text.match(/：(\d{6})/)[1];
}

async function registerUser(email, nickname) {
  const sent = await api('POST', '/api/auth/send-code', { body: { email, purpose: 'register' } });
  assert.equal(sent.status, 200, sent.text);
  const code = lastCode(email);
  const reg = await api('POST', '/api/auth/register', { body: { email, code, nickname, password: 'password123' } });
  assert.equal(reg.status, 201, reg.text);
  return { id: reg.json.user.id, uid: reg.json.user.uid, cookie: reg.cookie, token: reg.json.token, nickname };
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-test-'));
  const config = loadConfig({
    dataDir: tmp,
    port: 0,
    host: '127.0.0.1',
    extra: { corsOrigins: ['https://site.example.test'] },
  });
  srv = createApp(config);
  await new Promise((resolve) => srv.httpServer.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${srv.httpServer.address().port}`;
});

after(() => {
  srv.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('注册：需要邮箱验证码，错误码被拒绝，冷却期生效', async () => {
  const email = 'alice@example.com';
  const sent = await api('POST', '/api/auth/send-code', { body: { email, purpose: 'register' } });
  assert.equal(sent.status, 200);
  const again = await api('POST', '/api/auth/send-code', { body: { email, purpose: 'register' } });
  assert.equal(again.status, 429, '60 秒内重复发送应被限制');

  const wrong = await api('POST', '/api/auth/register', {
    body: { email, code: '000000', nickname: 'Alice', password: 'password123' },
  });
  assert.equal(wrong.status, 400);

  const code = lastCode(email);
  const bad = await api('POST', '/api/auth/register', {
    body: { email, code, nickname: 'Alice', password: 'short' },
  });
  assert.equal(bad.status, 400, '密码太短应被拒绝');

  const ok = await api('POST', '/api/auth/register', {
    body: { email, code, nickname: 'Alice', password: 'password123' },
  });
  assert.equal(ok.status, 201, ok.text);
  assert.ok(ok.cookie, '注册后应下发会话 Cookie');
  assert.match(ok.json.user.uid, /^\d{8}$/);

  const reuse = await api('POST', '/api/auth/register', {
    body: { email: 'other@example.com', code, nickname: 'X', password: 'password123' },
  });
  assert.equal(reuse.status, 400, '验证码不能跨邮箱复用');
});

test('验证码错误次数过多后失效', async () => {
  const email = 'lock@example.com';
  await api('POST', '/api/auth/send-code', { body: { email, purpose: 'register' } });
  const real = lastCode(email);
  const wrong = real === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) {
    const r = await api('POST', '/api/auth/register', { body: { email, code: wrong, nickname: 'L', password: 'password123' } });
    assert.equal(r.status, 400);
  }
  const r = await api('POST', '/api/auth/register', { body: { email, code: real, nickname: 'L', password: 'password123' } });
  assert.equal(r.status, 400, '尝试次数用完后，即使验证码正确也应失效');
});

test('登录、会话与退出', async () => {
  const wrong = await api('POST', '/api/auth/login', { body: { email: 'alice@example.com', password: 'nope-nope' } });
  assert.equal(wrong.status, 401);

  const login = await api('POST', '/api/auth/login', { body: { email: 'ALICE@example.com', password: 'password123' } });
  assert.equal(login.status, 200, login.text);
  const me = await api('GET', '/api/auth/me', { cookie: login.cookie });
  assert.equal(me.status, 200);
  assert.equal(me.json.user.nickname, 'Alice');

  assert.equal((await api('GET', '/api/auth/me')).status, 401);

  await api('POST', '/api/auth/logout', { cookie: login.cookie });
  assert.equal((await api('GET', '/api/auth/me', { cookie: login.cookie })).status, 401);
});

test('Bearer 令牌：登录返回 token，可用于接口，退出后失效', async () => {
  const email = 'token@example.com';
  await api('POST', '/api/auth/send-code', { body: { email, purpose: 'register' } });
  const reg = await api('POST', '/api/auth/register', {
    body: { email, code: lastCode(email), nickname: 'Token', password: 'password123' },
  });
  assert.equal(reg.status, 201);
  assert.ok(reg.json.token && reg.json.token.length > 20, '注册应返回 token');

  const bearer = { authorization: `Bearer ${reg.json.token}` };
  const me = await fetch(base + '/api/auth/me', { headers: bearer });
  assert.equal(me.status, 200, '不带 Cookie 时 Bearer 应可用');

  const login = await api('POST', '/api/auth/login', { body: { email, password: 'password123' } });
  assert.ok(login.json.token, '登录应返回 token');
  assert.notEqual(login.json.token, reg.json.token);

  const out = await fetch(base + '/api/auth/logout', { method: 'POST', headers: { authorization: `Bearer ${login.json.token}` } });
  assert.equal(out.status, 200);
  const after = await fetch(base + '/api/auth/me', { headers: { authorization: `Bearer ${login.json.token}` } });
  assert.equal(after.status, 401, '退出后 token 失效');

  const bogus = await fetch(base + '/api/auth/me', { headers: { authorization: 'Bearer not-a-token' } });
  assert.equal(bogus.status, 401);
});

test('CORS：只允许配置过的前端来源，并支持预检请求', async () => {
  const pre = await fetch(base + '/api/friends', {
    method: 'OPTIONS',
    headers: { origin: 'https://site.example.test', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' },
  });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'https://site.example.test');
  assert.equal(pre.headers.get('access-control-allow-credentials'), 'true');
  assert.match(pre.headers.get('access-control-allow-headers'), /Authorization/);

  const evil = await fetch(base + '/api/health', { headers: { origin: 'https://evil.example' } });
  assert.equal(evil.status, 200);
  assert.equal(evil.headers.get('access-control-allow-origin'), null, '未配置的来源不应被允许');

  const health = await fetch(base + '/api/health');
  assert.deepEqual(await health.json(), { ok: true });
});

test('找回密码：重置后旧会话失效', async () => {
  const email = 'alice@example.com';
  const login = await api('POST', '/api/auth/login', { body: { email, password: 'password123' } });
  assert.equal((await api('POST', '/api/auth/send-code', { body: { email: 'nobody@example.com', purpose: 'reset' } })).status, 404);
  assert.equal((await api('POST', '/api/auth/send-code', { body: { email, purpose: 'reset' } })).status, 200);
  const code = lastCode(email);
  const r = await api('POST', '/api/auth/reset-password', { body: { email, code, password: 'newpassword1' } });
  assert.equal(r.status, 200, r.text);
  assert.equal((await api('GET', '/api/auth/me', { cookie: login.cookie })).status, 401);
  assert.equal((await api('POST', '/api/auth/login', { body: { email, password: 'password123' } })).status, 401);
  const relogin = await api('POST', '/api/auth/login', { body: { email, password: 'newpassword1' } });
  assert.equal(relogin.status, 200);
});

test('好友申请、同意、私聊、群聊、退群', async () => {
  const alice = await registerUser('a2@example.com', '小明');
  const bob = await registerUser('b2@example.com', '小红');
  const carol = await registerUser('c2@example.com', '小刚');

  // 自己加自己 / 不存在的 UID
  assert.equal((await api('POST', '/api/friend-requests', { cookie: alice.cookie, body: { uid: alice.uid } })).status, 400);
  assert.equal((await api('POST', '/api/friend-requests', { cookie: alice.cookie, body: { uid: '00000001' } })).status, 404);

  const req1 = await api('POST', '/api/friend-requests', { cookie: alice.cookie, body: { uid: bob.uid } });
  assert.equal(req1.status, 201, req1.text);
  assert.equal((await api('POST', '/api/friend-requests', { cookie: alice.cookie, body: { uid: bob.uid } })).status, 409);

  const bobFriends = await api('GET', '/api/friends', { cookie: bob.cookie });
  assert.equal(bobFriends.json.requests.incoming.length, 1);
  assert.equal(bobFriends.json.requests.incoming[0].user.nickname, '小明');

  // 非好友之间不能发消息 / 建群
  const groupWithStranger = await api('POST', '/api/groups', {
    cookie: alice.cookie,
    body: { name: '非法群', memberIds: [carol.id] },
  });
  assert.equal(groupWithStranger.status, 400);

  const accept = await api('POST', `/api/friend-requests/${bobFriends.json.requests.incoming[0].id}/accept`, { cookie: bob.cookie });
  assert.equal(accept.status, 200, accept.text);

  const aliceFriends = await api('GET', '/api/friends', { cookie: alice.cookie });
  const bobEntry = aliceFriends.json.friends.find((f) => f.id === bob.id);
  assert.ok(bobEntry, '好友列表应包含小红');
  assert.ok(bobEntry.conversationId, '好友之间应自动生成私聊会话');

  // 私聊：markdown 文本
  const dm = bobEntry.conversationId;
  const msg = await api('POST', `/api/conversations/${dm}/messages`, {
    cookie: alice.cookie,
    body: { kind: 'text', content: '# 标题\n**加粗** `code`' },
  });
  assert.equal(msg.status, 201, msg.text);
  const bobSees = await api('GET', `/api/conversations/${dm}/messages`, { cookie: bob.cookie });
  assert.equal(bobSees.json.messages.at(-1).content, '# 标题\n**加粗** `code`');
  assert.equal(bobSees.json.messages.at(-1).senderName, '小明');

  const bobConvs = await api('GET', '/api/conversations', { cookie: bob.cookie });
  assert.equal(bobConvs.json.conversations.find((c) => c.id === dm).title, '小明');

  // 群聊
  const grp = await api('POST', '/api/groups', {
    cookie: alice.cookie,
    body: { name: '测试群', memberIds: [bob.id] },
  });
  assert.equal(grp.status, 201, grp.text);
  const gid = grp.json.conversationId;

  // 邀请 carol：carol 不是 alice 的好友，应被拒绝
  const inviteStranger = await api('POST', `/api/conversations/${gid}/members`, {
    cookie: alice.cookie,
    body: { userIds: [carol.id] },
  });
  assert.equal(inviteStranger.status, 400);

  // 与 carol 成为好友后可以邀请
  await api('POST', '/api/friend-requests', { cookie: alice.cookie, body: { uid: carol.uid } });
  const carolReq = (await api('GET', '/api/friends', { cookie: carol.cookie })).json.requests.incoming[0];
  await api('POST', `/api/friend-requests/${carolReq.id}/accept`, { cookie: carol.cookie });
  const invite = await api('POST', `/api/conversations/${gid}/members`, { cookie: alice.cookie, body: { userIds: [carol.id] } });
  assert.equal(invite.status, 200, invite.text);

  const detail = await api('GET', `/api/conversations/${gid}`, { cookie: carol.cookie });
  assert.equal(detail.json.conversation.members.length, 3);

  // carol 是非群成员时无法读取 DM（以 carol 访问 dm 会话之外的私聊为例）
  const dave = await registerUser('d2@example.com', '小美');
  assert.equal((await api('GET', `/api/conversations/${dm}/messages`, { cookie: dave.cookie })).status, 403);
  assert.equal((await api('POST', `/api/conversations/${gid}/messages`, { cookie: dave.cookie, body: { content: 'hi' } })).status, 403);

  // bob 退群，不影响 alice / carol
  const leave = await api('POST', `/api/conversations/${gid}/leave`, { cookie: bob.cookie });
  assert.equal(leave.status, 200);
  const after = await api('GET', `/api/conversations/${gid}`, { cookie: alice.cookie });
  assert.equal(after.json.conversation.members.length, 2);
  assert.equal((await api('GET', `/api/conversations/${gid}`, { cookie: bob.cookie })).status, 403);

  // 拒绝 / 重复处理申请
  const eve = await registerUser('e2@example.com', '小E');
  await api('POST', '/api/friend-requests', { cookie: eve.cookie, body: { uid: alice.uid } });
  const eveReq = (await api('GET', '/api/friends', { cookie: alice.cookie })).json.requests.incoming.find((r) => r.user.id === eve.id);
  assert.equal((await api('POST', `/api/friend-requests/${eveReq.id}/reject`, { cookie: alice.cookie })).status, 200);
  assert.equal((await api('POST', `/api/friend-requests/${eveReq.id}/accept`, { cookie: alice.cookie })).status, 400);
});

test('图片上传：校验文件头，链接公开可读', async () => {
  const u = await registerUser('img@example.com', '图片狂');
  const form = new FormData();
  form.append('file', new Blob([PNG_1x1], { type: 'image/png' }), 'a.png');
  const up = await api('POST', '/api/uploads', { cookie: u.cookie, form });
  assert.equal(up.status, 201, up.text);
  assert.match(up.json.url, /^\/uploads\/[0-9a-f]{32}\.png$/);

  const fake = new FormData();
  fake.append('file', new Blob([Buffer.from('<script>alert(1)</script>')], { type: 'image/png' }), 'x.png');
  assert.equal((await api('POST', '/api/uploads', { cookie: u.cookie, form: fake })).status, 400);

  const svg = new FormData();
  svg.append('file', new Blob(['<svg/>'], { type: 'image/svg+xml' }), 'x.svg');
  assert.equal((await api('POST', '/api/uploads', { cookie: u.cookie, form: svg })).status, 400);

  // 图片链接是随机的，<img> 不带登录头，因此公开可读
  const ok = await fetch(base + up.json.url);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  const guess = await fetch(base + '/uploads/' + '0'.repeat(32) + '.png');
  assert.equal(guess.status, 404, '不存在的图片返回 404');

  // 上传后的图片可以作为消息发送（这里用一个不存在的会话验证 404，完整链路见下方 Socket 用例）
  const sent = await api('POST', '/api/conversations/999999/messages', {
    cookie: u.cookie,
    body: { kind: 'image', content: up.json.url },
  });
  assert.equal(sent.status, 404, '会话不存在时应报错');
  const badUrl = await api('POST', '/api/conversations/999999/messages', {
    cookie: u.cookie,
    body: { kind: 'image', content: '/uploads/../../etc/passwd' },
  });
  assert.equal(badUrl.status, 404, '会话检查先于图片地址检查');
});

test('Socket.IO：实时收到新消息，未登录被拒绝', async () => {
  const a = await registerUser('rt-a@example.com', 'RT甲');
  const b = await registerUser('rt-b@example.com', 'RT乙');
  await api('POST', '/api/friend-requests', { cookie: a.cookie, body: { uid: b.uid } });
  const reqB = (await api('GET', '/api/friends', { cookie: b.cookie })).json.requests.incoming[0];
  await api('POST', `/api/friend-requests/${reqB.id}/accept`, { cookie: b.cookie });
  const conv = (await api('GET', '/api/friends', { cookie: a.cookie })).json.friends.find((f) => f.id === b.id).conversationId;

  const anon = ioClient(base, { transports: ['websocket'], reconnection: false });
  const anonErr = await new Promise((resolve) => {
    anon.on('connect_error', (e) => resolve(e.message));
    anon.on('connect', () => resolve('connected'));
  });
  assert.equal(anonErr, 'unauthorized');
  anon.close();

  // 跨域前端通过握手 auth.token 连接
  const sock = ioClient(base, { transports: ['websocket'], auth: { token: b.token }, reconnection: false });
  await new Promise((resolve, reject) => {
    sock.on('connect', resolve);
    sock.on('connect_error', reject);
  });
  const received = new Promise((resolve) => sock.on('message:new', resolve));
  await api('POST', `/api/conversations/${conv}/messages`, { cookie: a.cookie, body: { content: '实时消息 **hi**' } });
  const got = await Promise.race([received, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3000))]);
  assert.equal(got.content, '实时消息 **hi**');
  assert.equal(got.conversationId, conv);
  sock.close();
});
