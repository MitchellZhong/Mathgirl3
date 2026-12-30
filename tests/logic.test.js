'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const L = require('../web/logic.js');

const c = (login, body, t = '2026-01-01T00:00:00Z', id = 1) => ({
  id,
  body,
  created_at: t,
  user: { login },
});

test('元数据：编码后可以解析，并且转义 --', () => {
  const meta = { type: 'group', name: 'a--b-->c', owner: 'alice' };
  const body = L.encodeMeta(meta, '说明文字');
  assert.ok(!body.includes('-->c'), '名称中的 --> 不能提前结束注释');
  assert.deepEqual(L.parseMeta(body), meta);
  assert.equal(L.parseMeta('没有元数据'), null);
  assert.equal(L.parseMeta('<!--chat-app:{坏json}-->'), null);
});

test('命令解析：只识别完整的命令行', () => {
  assert.deepEqual(L.parseCommand('[invite] @Bob'), { cmd: 'invite', arg: 'bob' });
  assert.deepEqual(L.parseCommand('  [join]  '), { cmd: 'join', arg: null });
  assert.equal(L.parseCommand('你好 [join]'), null, '普通消息中出现命令不算命令');
  assert.equal(L.parseCommand('[unknown]'), null);
});

test('好友申请：只有收件人的回复才算数', () => {
  const meta = { type: 'dm', from: 'alice', to: 'bob' };
  assert.equal(L.dmStatus(meta, []), 'pending');
  assert.equal(L.dmStatus(meta, [c('mallory', '[accept]')]), 'pending', '第三方不能同意');
  assert.equal(L.dmStatus(meta, [c('bob', '[accept]')]), 'accepted');
  assert.equal(L.dmStatus(meta, [c('bob', '[reject]'), c('bob', '[accept]')]), 'rejected', '第一次回复为准');
});

test('会话摘要：拒绝伪造的发起人', () => {
  const body = L.encodeMeta({ type: 'dm', from: 'alice', to: 'bob' }, '请求添加好友');
  const issue = { number: 7, body, user: { login: 'mallory' } };
  assert.equal(L.summarize(issue, [], 'bob'), null, '作者不是 alice 时应忽略');
  const real = { number: 7, body, user: { login: 'alice' } };
  assert.equal(L.summarize(real, [], 'bob').relation, 'incoming');
  assert.equal(L.summarize(real, [], 'alice').relation, 'outgoing');
  assert.equal(L.summarize(real, [], 'carol'), null, '与自己无关的会话不显示');
});

test('好友关系：同意后双方都看到好友会话', () => {
  const body = L.encodeMeta({ type: 'dm', from: 'alice', to: 'bob' }, '');
  const issue = { number: 7, body, user: { login: 'alice' } };
  const comments = [c('bob', '[accept]')];
  assert.equal(L.summarize(issue, comments, 'alice').relation, 'friend');
  assert.equal(L.summarize(issue, comments, 'bob').relation, 'friend');
  assert.equal(L.summarize(issue, [c('bob', '[reject]')], 'alice'), null, '被拒绝后不显示');
});

test('群聊：邀请 → 加入 → 退出；非成员不能邀请，未受邀者不能加入', () => {
  const body = L.encodeMeta({ type: 'group', name: '周末约饭', owner: 'alice' }, '');
  const issue = { number: 9, body, user: { login: 'alice' } };
  const comments = [
    c('bob', '[invite] @carol', '2026-01-01T00:00:01Z', 1), // bob 不是成员，无效
    c('alice', '[invite] @bob', '2026-01-01T00:00:02Z', 2),
    c('carol', '[join]', '2026-01-01T00:00:03Z', 3), // carol 没被邀请，无效
    c('bob', '[join]', '2026-01-01T00:00:04Z', 4),
    c('bob', '[leave]', '2026-01-01T00:00:05Z', 5),
  ];
  const s = L.groupState({ type: 'group', owner: 'alice' }, comments);
  assert.deepEqual(s.members, ['alice']);
  assert.deepEqual(s.invited, []);

  const beforeLeave = L.groupState({ type: 'group', owner: 'alice' }, comments.slice(0, 4));
  assert.deepEqual(beforeLeave.members.sort(), ['alice', 'bob']);

  assert.equal(L.summarize(issue, comments.slice(0, 2), 'bob').relation, 'invited');
  assert.equal(L.summarize(issue, comments.slice(0, 4), 'bob').relation, 'member');
  assert.equal(L.summarize(issue, comments.slice(0, 4), 'carol'), null);
});

test('群聊：群主不能被移出，退出只影响自己', () => {
  const comments = [c('alice', '[leave]')];
  assert.deepEqual(L.groupState({ type: 'group', owner: 'alice' }, comments).members, ['alice']);
});

test('消息列表：去掉命令评论，按时间排序', () => {
  const comments = [
    c('bob', 'hi', '2026-01-01T00:00:02Z', 2),
    c('alice', '[accept]', '2026-01-01T00:00:01Z', 1),
    c('alice', '**hello**', '2026-01-01T00:00:00Z', 3),
  ];
  assert.deepEqual(
    L.messagesOf(comments).map((m) => m.body),
    ['**hello**', 'hi']
  );
});

test('登录名格式检查', () => {
  assert.equal(L.isValidLogin('Alice-1'), true);
  assert.equal(L.isValidLogin('-bad'), false);
  assert.equal(L.isValidLogin('a--b'), false);
  assert.equal(L.isValidLogin('a b'), false);
});
