/* 纯 GitHub 版聊天室：直接调用 GitHub REST API，数据存放在 Issues 与评论中 */
(() => {
  'use strict';

  const L = window.ChatLogic;
  const CFG = Object.assign({ owner: '', repo: '', apiBase: 'https://api.github.com' }, window.CHAT_CONFIG || {});
  const REPO = `${CFG.owner}/${CFG.repo}`;
  const TOKEN_KEY = 'gh-chat.token';
  const SEEN_KEY = 'gh-chat.seen';
  const CHAT_POLL_MS = 5000;
  const LIST_POLL_MS = 60000;
  const MAX_MESSAGE = 5000;

  // ---------- DOM 工具 ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // 创建节点：文本一律走 textContent，避免注入
  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  const pad = (n) => String(n).padStart(2, '0');
  function fmtTime(iso) {
    const d = new Date(iso);
    const now = new Date();
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (d.toDateString() === now.toDateString()) return hm;
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) return `昨天 ${hm}`;
    return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  }

  const avatarUrl = (login) => `https://github.com/${encodeURIComponent(login)}.png?size=64`;

  function groupAvatar(name) {
    let hash = 0;
    for (const ch of String(name)) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
    return h('span', { class: 'avatar group', style: `background:hsl(${hash % 360} 55% 55%)`, text: (name || '?').slice(0, 1) });
  }

  function userAvatar(login, extra = '') {
    return h('img', { class: `avatar-img ${extra}`.trim(), src: avatarUrl(login), alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
  }

  let toastTimer = null;
  function toast(message) {
    const el = $('#toast');
    el.textContent = message;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
  }

  // ---------- Markdown（经 DOMPurify 净化） ----------
  if (window.marked) marked.setOptions({ gfm: true, breaks: true });
  if (window.DOMPurify) {
    DOMPurify.addHook('afterSanitizeAttributes', (node) => {
      if (node.tagName === 'A') {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer nofollow');
      }
      if (node.tagName === 'IMG') {
        node.setAttribute('loading', 'lazy');
        node.setAttribute('referrerpolicy', 'no-referrer');
      }
    });
  }

  function renderMarkdown(text) {
    const raw = window.marked ? marked.parse(String(text || '')) : String(text || '');
    const clean = window.DOMPurify ? DOMPurify.sanitize(raw) : '';
    const tpl = document.createElement('template');
    tpl.innerHTML = clean;
    return h('div', { class: 'md' }, tpl.content);
  }

  // ---------- 状态 ----------
  const state = {
    token: '',
    me: null, // { login, avatar_url }
    convs: new Map(), // issue number -> { issue, comments: Map, since, summary }
    currentId: null,
    seen: loadSeen(),
    timers: [],
    backoffUntil: 0,
    loadingList: false,
    sending: false,
  };

  function loadSeen() {
    try { return JSON.parse(localStorage.getItem(SEEN_KEY) || '{}'); } catch { return {}; }
  }
  function saveSeen() {
    try { localStorage.setItem(SEEN_KEY, JSON.stringify(state.seen)); } catch { /* 忽略 */ }
  }

  const meLogin = () => (state.me ? state.me.login.toLowerCase() : '');

  // ---------- GitHub API ----------
  class ApiError extends Error {
    constructor(status, message) {
      super(message);
      this.status = status;
    }
  }

  async function gh(path, { method = 'GET', body, query } = {}) {
    const url = new URL(CFG.apiBase + path);
    for (const [k, v] of Object.entries(query || {})) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    let res;
    try {
      res = await fetch(url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    } catch {
      throw new ApiError(0, '无法连接 GitHub，请检查网络');
    }
    let data = null;
    try { data = await res.json(); } catch { /* 无内容 */ }

    if (!res.ok) {
      const remaining = res.headers.get('x-ratelimit-remaining');
      const limited = (res.status === 403 || res.status === 429) && (remaining === '0' || /rate limit/i.test((data && data.message) || ''));
      if (limited) {
        const reset = Number(res.headers.get('x-ratelimit-reset') || 0);
        const waitMs = reset ? Math.max(60000, reset * 1000 - Date.now()) : 60000;
        state.backoffUntil = Date.now() + waitMs;
        throw new ApiError(res.status, `GitHub 接口已达限流上限，约 ${Math.ceil(waitMs / 60000)} 分钟后自动恢复`);
      }
      if (res.status === 401 && state.me) {
        handleAuthLost('登录已失效，请重新登录');
      }
      throw new ApiError(res.status, (data && data.message) || `请求失败（${res.status}）`);
    }
    return { data, headers: res.headers };
  }

  // 拉取某个 Issue 的新评论（增量，用 since 参数）；返回是否有变化
  async function fetchComments(conv) {
    const number = conv.issue.number;
    let page = 1;
    let newest = conv.since;
    let changed = false;
    for (;;) {
      const { data } = await gh(`/repos/${REPO}/issues/${number}/comments`, {
        query: { per_page: 100, page, since: conv.since || undefined },
      });
      for (const c of data) {
        const old = conv.comments.get(c.id);
        if (!old || old.body !== c.body) changed = true;
        conv.comments.set(c.id, c);
        if (!newest || c.updated_at > newest) newest = c.updated_at;
      }
      if (data.length < 100) break;
      page += 1;
    }
    conv.since = newest;
    return changed;
  }

  function recompute(conv) {
    conv.summary = L.summarize(conv.issue, Array.from(conv.comments.values()), state.me.login);
    return conv.summary;
  }

  // 搜索所有会话 Issue，只保留与自己有关的（私聊先按参与人过滤，群聊需要读评论才能判断）
  async function loadConversations() {
    if (!state.me || Date.now() < state.backoffUntil) return;
    state.loadingList = true;
    try {
      const q = `repo:${REPO} is:issue in:title "${L.TITLE_PREFIX}"`;
      const { data } = await gh('/search/issues', { query: { q, per_page: 100 } });
      const me = meLogin();
      const relevant = data.items.filter((issue) => {
        const meta = L.parseMeta(issue.body);
        if (!meta) return false;
        if (meta.type === 'dm') return [meta.from, meta.to].some((x) => String(x).toLowerCase() === me);
        return true;
      });
      const seenNumbers = new Set();
      for (const issue of relevant) {
        seenNumbers.add(issue.number);
        let conv = state.convs.get(issue.number);
        if (!conv) {
          conv = { issue, comments: new Map(), since: null, summary: null };
          state.convs.set(issue.number, conv);
        }
        conv.issue = issue;
        await fetchComments(conv);
        recompute(conv);
      }
      // 搜索索引有延迟：刚在本地创建的会话不会因为搜不到而被删除
      for (const [n, conv] of Array.from(state.convs.entries())) {
        if (!seenNumbers.has(n) && !conv.local) state.convs.delete(n);
      }
      renderAll();
    } finally {
      state.loadingList = false;
    }
  }

  // 只刷新当前会话（轮询用）
  async function refreshCurrent() {
    const conv = state.convs.get(state.currentId);
    if (!conv || document.hidden || Date.now() < state.backoffUntil) return;
    const before = conv.summary ? JSON.stringify(conv.summary.members) : '';
    const changed = await fetchComments(conv);
    recompute(conv);
    const after = conv.summary ? JSON.stringify(conv.summary.members) : '';
    if (changed || before !== after) {
      renderHeader();
      renderMessages();
      renderComposerState();
      renderLists();
    }
  }

  // ---------- 账号 ----------
  function showLogin(message = '') {
    stopPolling();
    $('#main-view').classList.add('hidden');
    $('#login-view').classList.remove('hidden');
    $('#login-error').textContent = message;
    const link = $('#token-link');
    const params = new URLSearchParams({ scopes: 'public_repo', description: 'Mathgirl3 聊天室' });
    link.href = `https://github.com/settings/tokens/new?${params.toString()}`;
  }

  function showMain() {
    $('#login-view').classList.add('hidden');
    $('#main-view').classList.remove('hidden');
    $('#me-name').textContent = state.me.login;
    $('#me-avatar').src = avatarUrl(state.me.login);
  }

  function handleAuthLost(message) {
    state.token = '';
    state.me = null;
    state.convs.clear();
    state.currentId = null;
    try { localStorage.removeItem(TOKEN_KEY); } catch { /* 忽略 */ }
    showLogin(message);
  }

  async function onLogin(e) {
    e.preventDefault();
    const form = e.currentTarget; // 先保存：await 之后 currentTarget 会变成 null
    const input = form.elements.token;
    const token = input.value.trim();
    if (!token) return;
    $('#login-error').textContent = '';
    state.token = token;
    try {
      const { data: user, headers } = await gh('/user');
      const scopes = headers.get('x-oauth-scopes');
      if (scopes !== null && !/\b(public_repo|repo)\b/.test(scopes)) {
        throw new ApiError(403, '这个令牌没有 public_repo 权限，请重新生成');
      }
      state.me = { login: user.login, avatar_url: user.avatar_url };
      try { localStorage.setItem(TOKEN_KEY, token); } catch { /* 无法保存时需每次登录 */ }
      form.reset();
      await enterApp();
    } catch (err) {
      state.token = '';
      state.me = null;
      $('#login-error').textContent = err.status === 401 ? '令牌无效，请检查后重试' : err.message;
    }
  }

  async function enterApp() {
    showMain();
    try {
      await loadConversations();
    } catch (err) {
      toast(err.message);
    }
    startPolling();
    if (!state.currentId) showEmpty();
  }

  function startPolling() {
    stopPolling();
    state.timers.push(setInterval(() => refreshCurrent().catch((e) => toast(e.message)), CHAT_POLL_MS));
    state.timers.push(setInterval(() => {
      if (!document.hidden) loadConversations().catch((e) => toast(e.message));
    }, LIST_POLL_MS));
  }

  function stopPolling() {
    for (const t of state.timers) clearInterval(t);
    state.timers = [];
  }

  async function boot() {
    let token = '';
    try { token = localStorage.getItem(TOKEN_KEY) || ''; } catch { /* 忽略 */ }
    if (!token) return showLogin();
    state.token = token;
    try {
      const { data: user } = await gh('/user');
      state.me = { login: user.login, avatar_url: user.avatar_url };
      await enterApp();
    } catch (err) {
      if (err.status === 401) handleAuthLost('令牌已失效，请重新登录');
      else {
        state.token = '';
        showLogin(err.message);
      }
    }
  }

  // ---------- 会话列表 ----------
  function lastActivity(conv) {
    const msgs = L.messagesOf(Array.from(conv.comments.values()));
    return msgs.length ? msgs[msgs.length - 1].created_at : conv.issue.created_at;
  }

  function unreadCount(conv) {
    if (conv.issue.number === state.currentId) return 0;
    const seen = state.seen[conv.issue.number] || conv.issue.created_at;
    return L.messagesOf(Array.from(conv.comments.values())).filter(
      (m) => m.created_at > seen && m.user.login.toLowerCase() !== meLogin()
    ).length;
  }

  function previewOf(conv) {
    const msgs = L.messagesOf(Array.from(conv.comments.values()));
    const last = msgs[msgs.length - 1];
    if (!last) return '暂无消息';
    const text = last.body
      .replace(/```[\s\S]*?```/g, '[代码]')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '[图片]')
      .replace(/[#*_`>~\[\]()|-]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    return conv.summary.kind === 'group' ? `${last.user.login}：${text}` : text;
  }

  function summaries(relations) {
    return Array.from(state.convs.values())
      .filter((c) => c.summary && relations.includes(c.summary.relation))
      .sort((a, b) => (lastActivity(a) < lastActivity(b) ? 1 : -1));
  }

  function renderLists() {
    renderChatList();
    renderContacts();
  }

  function renderAll() {
    renderLists();
    if (state.currentId && state.convs.has(state.currentId)) {
      renderHeader();
      renderMessages();
      renderComposerState();
    } else if (state.currentId) {
      showEmpty();
    }
  }

  function renderChatList() {
    const list = $('#conv-list');
    list.replaceChildren();
    const items = summaries(['friend', 'member']);
    if (items.length === 0) {
      list.append(h('p', { class: 'empty-list', text: '暂无会话。添加好友或创建群聊后即可开始。' }));
      return;
    }
    for (const conv of items) {
      const s = conv.summary;
      const unread = unreadCount(conv);
      list.append(
        h(
          'button',
          {
            type: 'button',
            class: `conv${conv.issue.number === state.currentId ? ' active' : ''}`,
            onclick: () => openConversation(conv.issue.number),
          },
          s.kind === 'group' ? groupAvatar(s.title) : userAvatar(s.peer),
          h(
            'span',
            { class: 'conv-main' },
            h(
              'span',
              { class: 'conv-top' },
              h('span', { class: 'conv-title' }, s.kind === 'group' ? h('span', { class: 'tag', text: '群' }) : null, s.title),
              h('span', { class: 'conv-time', text: fmtTime(lastActivity(conv)) })
            ),
            h(
              'span',
              { class: 'conv-sub' },
              h('span', { class: 'preview', text: previewOf(conv) }),
              unread ? h('span', { class: 'unread', text: unread > 99 ? '99+' : String(unread) }) : null
            )
          )
        )
      );
    }
  }

  function renderContacts() {
    const incoming = summaries(['incoming']);
    const outgoing = summaries(['outgoing']);
    const invited = summaries(['invited']);
    const friends = summaries(['friend']);

    const badge = $('#contacts-badge');
    badge.textContent = String(incoming.length + invited.length);
    badge.classList.toggle('hidden', incoming.length + invited.length === 0);

    $('#incoming-section').classList.toggle('hidden', incoming.length === 0);
    $('#incoming').replaceChildren(...incoming.map((c) =>
      rowItem(userAvatar(c.summary.peer), c.summary.peer, `申请添加你为好友`,
        h('span', { class: 'btns' },
          h('button', { type: 'button', class: 'small primary', onclick: () => commandAction(c, 'accept') }, '同意'),
          h('button', { type: 'button', class: 'small', onclick: () => commandAction(c, 'reject') }, '拒绝'))
      )));

    $('#invited-section').classList.toggle('hidden', invited.length === 0);
    $('#invited').replaceChildren(...invited.map((c) =>
      rowItem(groupAvatar(c.summary.title), c.summary.title, '群邀请',
        h('span', { class: 'btns' },
          h('button', { type: 'button', class: 'small primary', onclick: () => commandAction(c, 'join') }, '加入'))
      )));

    $('#outgoing-section').classList.toggle('hidden', outgoing.length === 0);
    $('#outgoing').replaceChildren(...outgoing.map((c) =>
      rowItem(userAvatar(c.summary.peer), c.summary.peer, '等待对方同意', h('small', { class: 'muted', text: '' }))
    ));

    const list = $('#friend-list');
    list.replaceChildren();
    if (friends.length === 0) list.append(h('p', { class: 'empty-list', text: '还没有好友' }));
    for (const c of friends) {
      list.append(rowItem(userAvatar(c.summary.peer), c.summary.peer, `@${c.summary.peer}`,
        h('button', { type: 'button', class: 'small', onclick: () => openConversation(c.issue.number) }, '发消息')));
    }
  }

  function rowItem(avatarNode, title, sub, action) {
    return h(
      'div',
      { class: 'row-item' },
      avatarNode,
      h('div', { class: 'grow' }, h('div', { class: 'name', text: title }), h('small', { text: sub })),
      action
    );
  }

  function switchPanel(name) {
    $$('.side-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.panel === name));
    $('#panel-chats').classList.toggle('hidden', name !== 'chats');
    $('#panel-contacts').classList.toggle('hidden', name !== 'contacts');
  }

  // ---------- 聊天区 ----------
  function showEmpty() {
    state.currentId = null;
    $('#chat-empty').classList.remove('hidden');
    $('#chat-body').classList.add('hidden');
    $('#main-view').classList.remove('show-chat');
    renderLists();
  }

  async function openConversation(id) {
    const conv = state.convs.get(id);
    if (!conv) return;
    state.currentId = id;
    markSeen(conv);
    $('#chat-empty').classList.add('hidden');
    $('#chat-body').classList.remove('hidden');
    $('#main-view').classList.add('show-chat');
    $('#input').value = '';
    updateCharCount();
    renderHeader();
    renderMessages(true);
    renderComposerState();
    renderLists();
    try {
      await refreshCurrent();
      if (state.currentId === id) {
        markSeen(conv);
        renderLists();
      }
    } catch (err) {
      toast(err.message);
    }
    if (state.currentId === id) $('#input').focus();
  }

  function markSeen(conv) {
    const msgs = L.messagesOf(Array.from(conv.comments.values()));
    const last = msgs.length ? msgs[msgs.length - 1].created_at : conv.issue.created_at;
    state.seen[conv.issue.number] = last;
    saveSeen();
  }

  function currentConv() {
    return state.convs.get(state.currentId);
  }

  function renderHeader() {
    const conv = currentConv();
    if (!conv || !conv.summary) return;
    const s = conv.summary;
    $('#chat-title').textContent = s.title;
    $('#chat-sub').textContent = s.kind === 'group'
      ? `${s.members.length} 位成员`
      : s.relation === 'friend' ? `@${s.peer} · 好友` : s.relation === 'incoming' ? `@${s.peer} 申请添加你为好友` : `@${s.peer} · 等待对方同意`;

    const actions = $('#chat-actions');
    actions.replaceChildren();
    const btn = (label, fn, cls = '') => h('button', { type: 'button', class: `small ${cls}`.trim(), onclick: fn }, label);
    if (s.kind === 'dm') {
      if (s.relation === 'incoming') {
        actions.append(btn('同意', () => commandAction(conv, 'accept'), 'primary'), btn('拒绝', () => commandAction(conv, 'reject')));
      }
    } else if (s.relation === 'invited') {
      actions.append(btn('加入群聊', () => commandAction(conv, 'join'), 'primary'));
    } else {
      // 注意：Element.append 会把 null 变成文字 "null"，所以先过滤掉
      const items = [
        btn('成员', () => openMembers(conv)),
        btn('邀请好友', () => openInvite(conv)),
        s.owner === meLogin() ? null : btn('退出群聊', () => commandAction(conv, 'leave'), 'danger'),
      ];
      actions.append(...items.filter(Boolean));
    }
  }

  function renderComposerState() {
    const conv = currentConv();
    const s = conv && conv.summary;
    const notice = $('#notice');
    let canPost = false;
    let text = '';
    if (s) {
      if (s.kind === 'dm') {
        if (s.relation === 'friend') canPost = true;
        else if (s.relation === 'incoming') text = '对方的好友申请尚未处理，同意后即可聊天。';
        else text = '等待对方同意好友申请后即可聊天。';
      } else if (s.relation === 'member') canPost = true;
      else text = '你还没有加入这个群聊，请先点击“加入群聊”。';
    }
    notice.textContent = text;
    notice.classList.toggle('hidden', !text);
    $('#input').disabled = !canPost;
    $('#send-btn').disabled = !canPost;
    $('#img-btn').disabled = !canPost;
    $('#input').placeholder = canPost ? '输入消息，支持 **加粗**、`代码`、列表、链接等 Markdown' : '当前不能发送消息';
  }

  function renderMessages(scrollBottom = false) {
    const box = $('#messages');
    const near = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
    const conv = currentConv();
    box.replaceChildren();
    if (!conv || !conv.summary) return;
    const msgs = L.messagesOf(Array.from(conv.comments.values()));
    let lastDay = '';
    for (const m of msgs) {
      const day = new Date(m.created_at).toDateString();
      if (day !== lastDay) {
        lastDay = day;
        box.append(h('div', { class: 'sys', text: new Date(m.created_at).toLocaleDateString('zh-CN') }));
      }
      const mine = m.user.login.toLowerCase() === meLogin();
      box.append(
        h(
          'div',
          { class: `msg${mine ? ' mine' : ''}` },
          userAvatar(m.user.login),
          h(
            'div',
            { class: 'msg-main' },
            !mine && conv.summary.kind === 'group' ? h('div', { class: 'sender', text: m.user.login }) : null,
            h('div', { class: 'bubble' }, renderMarkdown(m.body)),
            h('div', { class: 'time', text: fmtTime(m.created_at) })
          )
        )
      );
    }
    if (scrollBottom || near) box.scrollTop = box.scrollHeight;
  }

  // 发送普通消息
  async function sendMessage() {
    const conv = currentConv();
    const input = $('#input');
    const body = input.value;
    if (!conv || !body.trim() || state.sending) return;
    if (body.length > MAX_MESSAGE) return toast(`消息不能超过 ${MAX_MESSAGE} 字`);
    state.sending = true;
    $('#send-btn').disabled = true;
    try {
      const { data } = await gh(`/repos/${REPO}/issues/${conv.issue.number}/comments`, { method: 'POST', body: { body } });
      conv.comments.set(data.id, data);
      conv.since = conv.since && conv.since > data.updated_at ? conv.since : data.updated_at;
      recompute(conv);
      input.value = '';
      updateCharCount();
      renderMessages(true);
      renderLists();
    } catch (err) {
      toast(err.message);
    } finally {
      state.sending = false;
      renderComposerState();
      input.focus();
    }
  }

  // 发送命令评论：同意、拒绝、加入、退出、邀请
  async function postCommand(conv, text) {
    const { data } = await gh(`/repos/${REPO}/issues/${conv.issue.number}/comments`, { method: 'POST', body: { body: text } });
    conv.comments.set(data.id, data);
    conv.since = conv.since && conv.since > data.updated_at ? conv.since : data.updated_at;
    recompute(conv);
    return data;
  }

  async function commandAction(conv, action) {
    const labels = { accept: '已同意好友申请', reject: '已拒绝好友申请', join: '已加入群聊', leave: '已退出群聊' };
    try {
      await postCommand(conv, `[${action}]`);
      toast(labels[action]);
      if (action === 'reject' || action === 'leave') {
        if (state.currentId === conv.issue.number) showEmpty();
        state.convs.delete(conv.issue.number);
        renderLists();
      } else {
        renderAll();
        if (action === 'accept' || action === 'join') {
          openConversation(conv.issue.number);
        }
      }
    } catch (err) {
      toast(err.message);
    }
  }

  // ---------- 好友与群聊 ----------
  async function sendFriendRequest(rawLogin) {
    const login = String(rawLogin || '').trim().replace(/^@/, '');
    if (!L.isValidLogin(login)) return toast('请输入正确的 GitHub 用户名');
    if (login.toLowerCase() === meLogin()) return toast('不能添加自己');
    const existing = Array.from(state.convs.values()).find((c) => c.summary && c.summary.kind === 'dm' && c.summary.peer === login.toLowerCase());
    if (existing) {
      return toast(existing.summary.relation === 'friend' ? '你们已经是好友了' : '已经发过申请，请等待对方处理');
    }
    try {
      await gh(`/users/${encodeURIComponent(login)}`);
    } catch (err) {
      return toast(err.status === 404 ? '没有找到这个 GitHub 用户' : err.message);
    }
    const meta = { type: 'dm', from: state.me.login, to: login };
    try {
      const { data: issue } = await gh(`/repos/${REPO}/issues`, {
        method: 'POST',
        body: {
          title: L.titleFor(meta),
          body: L.encodeMeta(meta, `@${login} 你好，我想添加你为好友。在评论中回复 \`[accept]\` 同意，或 \`[reject]\` 拒绝。`),
        },
      });
      const conv = { issue, comments: new Map(), since: null, summary: null, local: true };
      state.convs.set(issue.number, conv);
      await fetchComments(conv);
      recompute(conv);
      $('#add-friend-form').reset();
      toast(`已向 @${login} 发送好友申请`);
      renderLists();
    } catch (err) {
      toast(err.message);
    }
  }

  async function createGroup(name, invitees) {
    const meta = { type: 'group', name, owner: state.me.login };
    const { data: issue } = await gh(`/repos/${REPO}/issues`, {
      method: 'POST',
      body: {
        title: L.titleFor(meta),
        body: L.encodeMeta(meta, `群聊「${name}」由 @${state.me.login} 创建。`),
      },
    });
    const conv = { issue, comments: new Map(), since: null, summary: null, local: true };
    state.convs.set(issue.number, conv);
    await fetchComments(conv);
    recompute(conv);
    for (const login of invitees) {
      await postCommand(conv, `[invite] @${login}`);
    }
    renderAll();
    openConversation(issue.number);
  }

  function openModal(title, bodyNode, footer = []) {
    const close = () => $('#modal-root').replaceChildren();
    const box = h(
      'div',
      { class: 'modal', role: 'dialog', 'aria-modal': 'true' },
      h('header', { class: 'modal-head' }, h('h3', { text: title }), h('button', { type: 'button', class: 'icon-btn', onclick: close, title: '关闭' }, '×')),
      h('div', { class: 'modal-body' }, bodyNode),
      footer.length ? h('footer', { class: 'modal-foot' }, footer) : null
    );
    const overlay = h('div', { class: 'overlay', onclick: (e) => e.target === overlay && close() }, box);
    $('#modal-root').replaceChildren(overlay);
    return { close };
  }

  function checkList(logins) {
    return h(
      'div',
      { class: 'check-list' },
      logins.map((login) =>
        h('label', { class: 'check' }, h('input', { type: 'checkbox', value: login }), userAvatar(login, 'small-avatar'), h('span', { text: `@${login}` }))
      )
    );
  }

  function friendLogins() {
    return summaries(['friend']).map((c) => c.summary.peer);
  }

  function openCreateGroup() {
    const friends = friendLogins();
    if (friends.length === 0) return toast('请先添加好友，再创建群聊');
    const nameInput = h('input', { type: 'text', maxlength: '30', placeholder: '群名称（最多 30 字）' });
    const list = checkList(friends);
    const body = h('div', { class: 'stack' },
      h('label', { class: 'stack-label' }, '群名称', nameInput),
      h('p', { class: 'hint', text: '选择要邀请的好友（对方需要在“群邀请”里点击加入）：' }),
      list);
    const { close } = openModal('创建群聊', body, [
      h('button', { type: 'button', onclick: () => close() }, '取消'),
      h('button', {
        type: 'button', class: 'primary',
        onclick: async (e) => {
          const btn = e.currentTarget;
          const name = nameInput.value.replace(/\s+/g, ' ').trim();
          if (!name) return toast('请输入群名称');
          btn.disabled = true;
          try {
            await createGroup(name, checkedValues(list));
            close();
          } catch (err) {
            toast(err.message);
            btn.disabled = false;
          }
        },
      }, '创建'),
    ]);
    nameInput.focus();
  }

  function checkedValues(root) {
    return $$('input:checked', root).map((i) => i.value);
  }

  function openInvite(conv) {
    const s = conv.summary;
    const candidates = friendLogins().filter((f) => !s.members.includes(f) && !(s.invited || []).includes(f));
    if (candidates.length === 0) return toast('没有可邀请的好友了');
    const list = checkList(candidates);
    const { close } = openModal('邀请好友进群', list, [
      h('button', { type: 'button', onclick: () => close() }, '取消'),
      h('button', {
        type: 'button', class: 'primary',
        onclick: async (e) => {
          const btn = e.currentTarget; // 先保存，await 之后不能再读
          const logins = checkedValues(list);
          if (logins.length === 0) return toast('请选择好友');
          btn.disabled = true;
          try {
            for (const login of logins) await postCommand(conv, `[invite] @${login}`);
            close();
            toast('已发出群邀请');
            renderAll();
          } catch (err) {
            toast(err.message);
            btn.disabled = false;
          }
        },
      }, '邀请'),
    ]);
  }

  function openMembers(conv) {
    const s = conv.summary;
    const list = h('div', { class: 'check-list' }, s.members.map((login) =>
      h('div', { class: 'row-item' },
        userAvatar(login, 'small-avatar'),
        h('div', { class: 'grow' }, h('div', { class: 'name', text: `@${login}${login === meLogin() ? '（我）' : ''}` })),
        login === s.owner ? h('span', { class: 'tag', text: '群主' }) : null)));
    openModal(`群成员（${s.members.length}）`, list);
  }

  // ---------- 账号设置 ----------
  function openSettings() {
    const body = h('div', { class: 'stack' },
      h('p', { class: 'kv' }, h('span', { text: 'GitHub 用户名' }), h('strong', { text: `@${state.me.login}` })),
      h('p', { class: 'kv' }, h('span', { text: '个人主页' }), h('a', { href: `https://github.com/${encodeURIComponent(state.me.login)}`, target: '_blank', rel: 'noopener noreferrer', text: 'github.com' })),
      h('p', { class: 'hint', text: '好友通过你的 GitHub 用户名添加你。退出后，本浏览器不再保存令牌；如需彻底失效，请到 GitHub 设置中删除该令牌。' })
    );
    const { close } = openModal('账号', body, [
      h('button', { type: 'button', class: 'danger-text', onclick: () => { close(); handleAuthLost(''); } }, '退出登录'),
      h('a', { class: 'button-link', href: 'https://github.com/settings/tokens', target: '_blank', rel: 'noopener noreferrer' }, '管理令牌'),
      h('button', { type: 'button', class: 'primary', onclick: () => close() }, '关闭'),
    ]);
  }

  // ---------- 输入辅助 ----------
  function updateCharCount() {
    const n = $('#input').value.length;
    $('#char-count').textContent = n > 4500 ? `${n}/${MAX_MESSAGE}` : '';
  }

  function insertImageLink() {
    const url = window.prompt('图片地址（需要 https:// 开头的图片链接）：', 'https://');
    if (!url) return;
    if (!/^https:\/\/\S+$/i.test(url.trim())) return toast('请输入 https:// 开头的图片链接');
    const input = $('#input');
    const snippet = `![图片](${url.trim()})`;
    const start = input.selectionStart ?? input.value.length;
    input.value = input.value.slice(0, start) + snippet + input.value.slice(start);
    input.focus();
    updateCharCount();
  }

  // ---------- 事件绑定 ----------
  function bindEvents() {
    $('#login-form').addEventListener('submit', onLogin);
    $$('.side-tabs button').forEach((b) => b.addEventListener('click', () => switchPanel(b.dataset.panel)));
    $('#add-friend-form').addEventListener('submit', (e) => {
      e.preventDefault();
      sendFriendRequest(e.currentTarget.elements.login.value);
    });
    $('#new-group-btn').addEventListener('click', openCreateGroup);
    $('#me-btn').addEventListener('click', openSettings);
    $('#back-btn').addEventListener('click', () => showEmpty());

    $('#composer').addEventListener('submit', (e) => {
      e.preventDefault();
      sendMessage();
    });
    const input = $('#input');
    input.addEventListener('input', updateCharCount);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        $('#composer').requestSubmit();
      }
    });
    $('#img-btn').addEventListener('click', insertImageLink);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') $('#modal-root').replaceChildren();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.me) {
        loadConversations().catch(() => {});
        refreshCurrent().catch(() => {});
      }
    });
  }

  bindEvents();
  boot();
})();
