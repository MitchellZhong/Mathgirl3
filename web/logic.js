/*
 * 聊天数据模型（纯函数，不依赖浏览器，可在 Node 中测试）
 *
 * 数据全部存放在 GitHub Issues 中：
 *   - 每个会话（私聊 / 群聊 / 好友申请）是一个 Issue，标题以 "chat-app" 开头，便于搜索。
 *   - Issue 正文末尾有一段隐藏的 JSON 元数据：<!--chat-app:{...}-->
 *   - 消息就是 Issue 的评论。
 *   - 好友同意、群邀请、加入、退出等操作，也是评论，内容以 [accept] [invite] 等命令开头。
 *
 * 权限完全靠“评论的作者”判断。GitHub 会保证评论作者就是登录用户，所以不能伪造。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ChatLogic = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const META_RE = /<!--chat-app:(\{[\s\S]*?\})-->/;
  const CMD_RE = /^\s*\[(accept|reject|invite|join|leave)\](?:\s+@?([A-Za-z0-9-]{1,39}))?\s*$/i;
  const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
  const TITLE_PREFIX = 'chat-app';

  // 把元数据写进 Issue 正文。JSON 中的 "--" 会被转义，避免提前结束 HTML 注释。
  function encodeMeta(meta, text) {
    const json = JSON.stringify(meta).replace(/--/g, '-\\u002d');
    return `${text}\n\n<!--chat-app:${json}-->`;
  }

  function parseMeta(body) {
    const m = META_RE.exec(String(body || ''));
    if (!m) return null;
    try {
      const meta = JSON.parse(m[1]);
      if (!meta || (meta.type !== 'dm' && meta.type !== 'group')) return null;
      return meta;
    } catch {
      return null;
    }
  }

  // 解析命令评论，例如 "[invite] @bob"。普通消息返回 null。
  function parseCommand(text) {
    const m = CMD_RE.exec(String(text || ''));
    if (!m) return null;
    return { cmd: m[1].toLowerCase(), arg: m[2] ? m[2].toLowerCase() : null };
  }

  const sameUser = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

  // 私聊（好友申请）状态：收件人第一次回复 accept / reject 为准
  function dmStatus(meta, comments) {
    for (const c of comments) {
      const cmd = parseCommand(c.body);
      if (!cmd || !sameUser(c.user.login, meta.to)) continue;
      if (cmd.cmd === 'accept') return 'accepted';
      if (cmd.cmd === 'reject') return 'rejected';
    }
    return 'pending';
  }

  // 群成员与待加入的邀请。群主始终是成员。
  function groupState(meta, comments) {
    const owner = String(meta.owner || '').toLowerCase();
    const members = new Set([owner]);
    const invited = new Set();
    for (const c of comments) {
      const cmd = parseCommand(c.body);
      if (!cmd) continue;
      const actor = String(c.user.login || '').toLowerCase();
      if (cmd.cmd === 'invite' && cmd.arg && members.has(actor) && !members.has(cmd.arg)) {
        invited.add(cmd.arg);
      } else if (cmd.cmd === 'join' && invited.has(actor)) {
        invited.delete(actor);
        members.add(actor);
      } else if (cmd.cmd === 'leave' && members.has(actor) && actor !== owner) {
        members.delete(actor);
      }
    }
    return { members: [...members], invited: [...invited] };
  }

  // 去掉命令评论，只保留真正的消息，按时间排序
  function messagesOf(comments) {
    return comments
      .filter((c) => !parseCommand(c.body))
      .slice()
      .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  }

  /*
   * 把一个 Issue 转换成会话摘要；与当前用户无关的会话返回 null。
   * 返回：{ id, kind: 'dm'|'group', title, status, members, peer, owner, name, relation }
   *   relation: 'friend' | 'incoming' | 'outgoing' | 'member' | 'invited'
   */
  function summarize(issue, comments, me) {
    const meta = parseMeta(issue.body);
    const login = String(me || '').toLowerCase();
    if (!meta) return null;
    const author = issue.user && issue.user.login;

    if (meta.type === 'dm') {
      // 发起人必须与 Issue 作者一致，防止伪造
      if (!sameUser(author, meta.from) || !meta.from || !meta.to) return null;
      const a = meta.from.toLowerCase();
      const b = meta.to.toLowerCase();
      if (login !== a && login !== b) return null;
      const status = dmStatus(meta, comments);
      const peer = login === a ? b : a;
      let relation;
      if (status === 'accepted') relation = 'friend';
      else if (status === 'pending') relation = login === b ? 'incoming' : 'outgoing';
      else return null; // 已拒绝的申请不再显示
      return { id: issue.number, kind: 'dm', title: peer, status, members: [a, b], peer, relation };
    }

    // 群聊
    if (!sameUser(author, meta.owner)) return null;
    const { members, invited } = groupState(meta, comments);
    let relation = null;
    if (members.includes(login)) relation = 'member';
    else if (invited.includes(login)) relation = 'invited';
    if (!relation) return null;
    return {
      id: issue.number,
      kind: 'group',
      title: meta.name || '未命名群聊',
      status: 'active',
      members,
      invited,
      owner: String(meta.owner).toLowerCase(),
      name: meta.name,
      relation,
    };
  }

  function isValidLogin(s) {
    return LOGIN_RE.test(String(s || '')) && !/--/.test(s);
  }

  // Issue 标题：固定前缀 + 摘要，用于搜索
  function titleFor(meta) {
    if (meta.type === 'dm') return `${TITLE_PREFIX} · 好友申请 · ${meta.from} → ${meta.to}`;
    return `${TITLE_PREFIX} · 群聊 · ${meta.name}`;
  }

  return {
    encodeMeta,
    parseMeta,
    parseCommand,
    dmStatus,
    groupState,
    messagesOf,
    summarize,
    isValidLogin,
    titleFor,
    TITLE_PREFIX,
  };
});
