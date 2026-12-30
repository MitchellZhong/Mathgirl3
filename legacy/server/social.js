'use strict';

const { ApiError, ah, requireString, parseId } = require('./http');

const IMAGE_URL_RE = /^\/uploads\/[0-9a-f]{32}\.(png|jpg|gif|webp)$/;

function createSocial({ db, config, requireAuth, notify }) {
  const router = require('express').Router();

  // ---------- 辅助查询 ----------
  const dmKey = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);

  const isFriend = (a, b) => {
    const [x, y] = a < b ? [a, b] : [b, a];
    return Boolean(db.prepare('SELECT 1 FROM friendships WHERE user_a = ? AND user_b = ?').get(x, y));
  };

  const isMember = (conversationId, userId) =>
    Boolean(
      db.prepare('SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?').get(conversationId, userId)
    );

  const memberIds = (conversationId) =>
    db
      .prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ? ORDER BY joined_at, user_id')
      .all(conversationId)
      .map((r) => r.user_id);

  function loadConversation(id, userId) {
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
    if (!conv) throw new ApiError(404, '会话不存在');
    if (!isMember(id, userId)) throw new ApiError(403, '你不在该会话中');
    return conv;
  }

  function loadGroup(id, userId) {
    const conv = loadConversation(id, userId);
    if (conv.type !== 'group') throw new ApiError(400, '该操作仅适用于群聊');
    return conv;
  }

  const messageDto = (row) => ({
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    senderName: row.sender_name,
    kind: row.kind,
    content: row.content,
    createdAt: row.created_at,
  });

  const MESSAGE_SELECT = `
    SELECT m.id, m.conversation_id, m.sender_id, m.kind, m.content, m.created_at, u.nickname AS sender_name
    FROM messages m JOIN users u ON u.id = m.sender_id`;

  function insertMessage(conversationId, senderId, kind, content) {
    const now = Date.now();
    const info = db
      .prepare('INSERT INTO messages (conversation_id, sender_id, kind, content, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(conversationId, senderId, kind, content, now);
    db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversationId);
    const row = db.prepare(`${MESSAGE_SELECT} WHERE m.id = ?`).get(info.lastInsertRowid);
    const dto = messageDto(row);
    for (const uid of memberIds(conversationId)) {
      notify(uid, 'message:new', dto);
    }
    return dto;
  }

  const userDto = (row) => ({ id: row.id, uid: row.uid, nickname: row.nickname });

  // ---------- 好友 ----------
  router.get(
    '/friends',
    requireAuth,
    ah((req, res) => {
      const me = req.user.id;
      const rows = db
        .prepare(
          `SELECT u.id, u.uid, u.nickname FROM friendships f
           JOIN users u ON u.id = CASE WHEN f.user_a = ? THEN f.user_b ELSE f.user_a END
           WHERE ? IN (f.user_a, f.user_b)
           ORDER BY u.nickname COLLATE NOCASE`
        )
        .all(me, me);
      const findDm = db.prepare('SELECT id FROM conversations WHERE dm_key = ?');
      const friends = rows.map((r) => ({
        ...userDto(r),
        conversationId: findDm.get(dmKey(me, r.id))?.id ?? null,
      }));

      const incoming = db
        .prepare(
          `SELECT r.id, r.created_at, u.id AS uid_ref, u.uid, u.nickname FROM friend_requests r
           JOIN users u ON u.id = r.from_user WHERE r.to_user = ? AND r.status = 'pending' ORDER BY r.id DESC`
        )
        .all(me)
        .map((r) => ({ id: r.id, createdAt: r.created_at, user: userDto({ id: r.uid_ref, uid: r.uid, nickname: r.nickname }) }));

      const outgoing = db
        .prepare(
          `SELECT r.id, r.created_at, u.id AS uid_ref, u.uid, u.nickname FROM friend_requests r
           JOIN users u ON u.id = r.to_user WHERE r.from_user = ? AND r.status = 'pending' ORDER BY r.id DESC`
        )
        .all(me)
        .map((r) => ({ id: r.id, createdAt: r.created_at, user: userDto({ id: r.uid_ref, uid: r.uid, nickname: r.nickname }) }));

      res.json({ friends, requests: { incoming, outgoing } });
    })
  );

  // 通过对方的 UID 申请加好友
  router.post(
    '/friend-requests',
    requireAuth,
    ah((req, res) => {
      const uid = requireString(req.body.uid, '用户 ID', { max: 16 });
      const target = db.prepare('SELECT id, uid, nickname FROM users WHERE uid = ?').get(uid);
      if (!target) throw new ApiError(404, '未找到该用户');
      if (target.id === req.user.id) throw new ApiError(400, '不能添加自己为好友');
      if (isFriend(req.user.id, target.id)) throw new ApiError(409, '你们已经是好友了');

      const pendingIn = db
        .prepare("SELECT id FROM friend_requests WHERE from_user = ? AND to_user = ? AND status = 'pending'")
        .get(target.id, req.user.id);
      if (pendingIn) throw new ApiError(409, '对方已向你发送申请，请在通讯录中同意');
      const pendingOut = db
        .prepare("SELECT id FROM friend_requests WHERE from_user = ? AND to_user = ? AND status = 'pending'")
        .get(req.user.id, target.id);
      if (pendingOut) throw new ApiError(409, '已发送过申请，请等待对方处理');

      db.prepare("INSERT INTO friend_requests (from_user, to_user, status, created_at) VALUES (?, ?, 'pending', ?)").run(
        req.user.id,
        target.id,
        Date.now()
      );
      notify(target.id, 'refresh', { reason: 'friend-request' });
      res.status(201).json({ ok: true, user: userDto(target) });
    })
  );

  function respondRequest(decision) {
    return ah((req, res) => {
      const id = parseId(req.params.id);
      const r = db.prepare('SELECT * FROM friend_requests WHERE id = ?').get(id);
      if (!r || r.to_user !== req.user.id) throw new ApiError(404, '申请不存在');
      if (r.status !== 'pending') throw new ApiError(400, '该申请已处理');

      const now = Date.now();
      db.transaction(() => {
        db.prepare('UPDATE friend_requests SET status = ?, responded_at = ? WHERE id = ?').run(decision, now, id);
        if (decision === 'accepted' && !isFriend(r.from_user, r.to_user)) {
          const [a, b] = r.from_user < r.to_user ? [r.from_user, r.to_user] : [r.to_user, r.from_user];
          db.prepare('INSERT INTO friendships (user_a, user_b, created_at) VALUES (?, ?, ?)').run(a, b, now);
          const key = dmKey(a, b);
          const exists = db.prepare('SELECT id FROM conversations WHERE dm_key = ?').get(key);
          if (!exists) {
            const info = db
              .prepare("INSERT INTO conversations (type, dm_key, created_at, updated_at) VALUES ('dm', ?, ?, ?)")
              .run(key, now, now);
            const add = db.prepare('INSERT INTO conversation_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)');
            add.run(info.lastInsertRowid, a, now);
            add.run(info.lastInsertRowid, b, now);
          }
        }
      })();

      notify(r.from_user, 'refresh', { reason: 'friend-response' });
      notify(r.to_user, 'refresh', { reason: 'friend-response' });
      res.json({ ok: true });
    });
  }
  router.post('/friend-requests/:id/accept', requireAuth, respondRequest('accepted'));
  router.post('/friend-requests/:id/reject', requireAuth, respondRequest('rejected'));

  // ---------- 会话 ----------
  router.get(
    '/conversations',
    requireAuth,
    ah((req, res) => {
      const me = req.user.id;
      const convs = db
        .prepare(
          `SELECT c.id, c.type, c.name, c.owner_id, c.updated_at,
             (SELECT COUNT(*) FROM conversation_members WHERE conversation_id = c.id) AS member_count
           FROM conversations c
           JOIN conversation_members m ON m.conversation_id = c.id AND m.user_id = ?
           ORDER BY c.updated_at DESC`
        )
        .all(me);

      const lastMsg = db.prepare(`${MESSAGE_SELECT} WHERE m.conversation_id = ? ORDER BY m.id DESC LIMIT 1`);
      const otherMember = db.prepare(
        'SELECT u.id, u.nickname FROM conversation_members m JOIN users u ON u.id = m.user_id WHERE m.conversation_id = ? AND m.user_id != ? LIMIT 1'
      );

      res.json({
        conversations: convs.map((c) => {
          let title = c.name;
          if (c.type === 'dm') {
            const other = otherMember.get(c.id, me);
            title = other ? other.nickname : '(已失效的会话)';
          }
          const last = lastMsg.get(c.id);
          return {
            id: c.id,
            type: c.type,
            title,
            ownerId: c.owner_id,
            memberCount: c.member_count,
            updatedAt: c.updated_at,
            lastMessage: last
              ? { kind: last.kind, senderName: last.sender_name, content: last.content, createdAt: last.created_at }
              : null,
          };
        }),
      });
    })
  );

  router.post(
    '/groups',
    requireAuth,
    ah((req, res) => {
      const me = req.user.id;
      const name = requireString(req.body.name, '群名称', { max: 30 });
      const ids = Array.isArray(req.body.memberIds) ? [...new Set(req.body.memberIds.map(parseId))] : [];
      if (ids.length > 199) throw new ApiError(400, '一次最多邀请 199 位好友');
      for (const id of ids) {
        if (!isFriend(me, id)) throw new ApiError(400, '只能邀请好友进群');
      }

      const now = Date.now();
      const convId = db.transaction(() => {
        const info = db
          .prepare("INSERT INTO conversations (type, name, owner_id, created_at, updated_at) VALUES ('group', ?, ?, ?, ?)")
          .run(name, me, now, now);
        const add = db.prepare('INSERT INTO conversation_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)');
        add.run(info.lastInsertRowid, me, now);
        for (const id of ids) add.run(info.lastInsertRowid, id, now);
        return info.lastInsertRowid;
      })();

      const all = memberIds(convId);
      insertMessage(convId, me, 'system', `${req.user.nickname} 创建了群聊`);
      for (const uid of all) notify(uid, 'refresh', { reason: 'group-created' });
      res.status(201).json({ conversationId: convId });
    })
  );

  router.get(
    '/conversations/:id',
    requireAuth,
    ah((req, res) => {
      const id = parseId(req.params.id);
      const conv = loadConversation(id, req.user.id);
      const members = db
        .prepare(
          `SELECT u.id, u.uid, u.nickname FROM conversation_members m JOIN users u ON u.id = m.user_id
           WHERE m.conversation_id = ? ORDER BY m.joined_at, u.id`
        )
        .all(id)
        .map(userDto);
      res.json({
        conversation: {
          id: conv.id,
          type: conv.type,
          name: conv.name,
          ownerId: conv.owner_id,
          members,
        },
      });
    })
  );

  // 邀请好友进群（只能邀请自己的好友）
  router.post(
    '/conversations/:id/members',
    requireAuth,
    ah((req, res) => {
      const me = req.user.id;
      const id = parseId(req.params.id);
      const conv = loadGroup(id, me);
      const ids = Array.isArray(req.body.userIds) ? [...new Set(req.body.userIds.map(parseId))] : [];
      if (ids.length === 0) throw new ApiError(400, '请选择要邀请的好友');

      const existing = new Set(memberIds(id));
      const toAdd = ids.filter((uid) => !existing.has(uid));
      for (const uid of toAdd) {
        if (!isFriend(me, uid)) throw new ApiError(400, '只能邀请好友进群');
      }
      if (existing.size + toAdd.length > 200) throw new ApiError(400, '群成员已达上限（200 人）');

      const now = Date.now();
      const names = [];
      db.transaction(() => {
        const add = db.prepare('INSERT INTO conversation_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)');
        for (const uid of toAdd) {
          add.run(id, uid, now);
          const u = db.prepare('SELECT nickname FROM users WHERE id = ?').get(uid);
          names.push(u.nickname);
        }
      })();
      if (names.length) {
        insertMessage(id, me, 'system', `${req.user.nickname} 邀请 ${names.join('、')} 加入了群聊`);
        for (const uid of memberIds(id)) notify(uid, 'refresh', { reason: 'group-members' });
      }
      res.json({ ok: true, added: toAdd.length, conversationId: conv.id });
    })
  );

  // 退出群聊：群主退出时转让给最早加入的成员；无人时解散
  router.post(
    '/conversations/:id/leave',
    requireAuth,
    ah((req, res) => {
      const me = req.user.id;
      const id = parseId(req.params.id);
      const conv = loadGroup(id, me);
      const before = memberIds(id);

      db.transaction(() => {
        db.prepare('DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?').run(id, me);
        const remaining = memberIds(id);
        if (remaining.length === 0) {
          db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
        } else {
          if (conv.owner_id === me) {
            db.prepare('UPDATE conversations SET owner_id = ? WHERE id = ?').run(remaining[0], id);
          }
          db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(Date.now(), id);
        }
      })();

      if (memberIds(id).length > 0) {
        insertMessage(id, me, 'system', `${req.user.nickname} 退出了群聊`);
      }
      for (const uid of before) notify(uid, 'refresh', { reason: 'group-left' });
      res.json({ ok: true });
    })
  );

  // ---------- 消息 ----------
  router.get(
    '/conversations/:id/messages',
    requireAuth,
    ah((req, res) => {
      const id = parseId(req.params.id);
      loadConversation(id, req.user.id);
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
      const before = req.query.before ? parseId(req.query.before) : Number.MAX_SAFE_INTEGER;
      const rows = db
        .prepare(`${MESSAGE_SELECT} WHERE m.conversation_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`)
        .all(id, before, limit);
      res.json({ messages: rows.reverse().map(messageDto) });
    })
  );

  router.post(
    '/conversations/:id/messages',
    requireAuth,
    ah((req, res) => {
      const id = parseId(req.params.id);
      loadConversation(id, req.user.id);
      const kind = req.body.kind === 'image' ? 'image' : 'text';
      let content;
      if (kind === 'image') {
        content = typeof req.body.content === 'string' ? req.body.content : '';
        if (!IMAGE_URL_RE.test(content)) throw new ApiError(400, '无效的图片地址');
        const fs = require('fs');
        const path = require('path');
        if (!fs.existsSync(path.join(config.uploadDir, content.slice('/uploads/'.length)))) {
          throw new ApiError(400, '图片不存在，请重新上传');
        }
      } else {
        content = requireString(req.body.content, '消息内容', { max: config.maxMessageChars });
      }
      const message = insertMessage(id, req.user.id, kind, content);
      res.status(201).json({ message });
    })
  );

  return router;
}

module.exports = { createSocial, IMAGE_URL_RE };
