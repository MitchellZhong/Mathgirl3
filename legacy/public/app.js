/* 聊天室前端：原生 JS 单页应用 */
(() => {
  'use strict';

  // ---------- 基础工具 ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // 创建 DOM 节点。文本一律用 textContent 写入，避免 XSS。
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
  function fmtTime(ts) {
    const d = new Date(ts);
    const now = new Date();
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (d.toDateString() === now.toDateString()) return hm;
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) return `昨天 ${hm}`;
    if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  }

  function colorFor(text) {
    let hash = 0;
    for (const ch of String(text)) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
    return `hsl(${hash % 360} 55% 55%)`;
  }

  function avatar(name, extraClass = '') {
    const label = (name || '?').trim().slice(0, 1).toUpperCase() || '?';
    return h('span', { class: `avatar ${extraClass}`.trim(), style: `background:${colorFor(name)}`, text: label });
  }

  function debounce(fn, ms) {
    let t = null;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  }

  class ApiError extends Error {
    constructor(status, message) {
      super(message);
      this.status = status;
    }
  }

  // ---------- 服务器地址与登录令牌 ----------
  // 同源部署时 API 为空；前端部署在 GitHub Pages 等其他域名时，由 config.js 指定后端地址
  const API = String((window.CHAT_CONFIG && window.CHAT_CONFIG.apiBase) || '').replace(/\/+$/, '');
  const TOKEN_KEY = 'chat.token';
  function getToken() {
    try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
  }
  function setToken(token) {
    try {
      if (token) localStorage.setItem(TOKEN_KEY, token);
      else localStorage.removeItem(TOKEN_KEY);
    } catch { /* 隐私模式等情况下无法保存，退出后需重新登录 */ }
  }
  // 图片路径 /uploads/... 需要拼上后端地址
  const absUrl = (p) => (p && p.startsWith('/uploads/') ? API + p : p);

  async function api(path, { method = 'GET', body, form } = {}) {
    const init = { method, credentials: 'same-origin', headers: {} };
    if (form) {
      init.body = form;
    } else if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const token = getToken();
    if (token) init.headers.Authorization = `Bearer ${token}`;
    let res;
    try {
      res = await fetch(API + path, init);
    } catch {
      throw new ApiError(0, '网络连接失败，请检查服务器是否运行');
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* 非 JSON 响应 */
    }
    if (!res.ok) {
      if (res.status === 401 && state.me && path !== '/api/auth/logout') {
        // 会话过期
        handleSessionExpired();
      }
      throw new ApiError(res.status, (data && data.error) || `请求失败（${res.status}）`);
    }
    return data;
  }

  let toastTimer = null;
  function toast(message) {
    const el = $('#toast');
    el.textContent = message;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  // ---------- Markdown 渲染（经 DOMPurify 净化） ----------
  if (window.marked) {
    marked.setOptions({ gfm: true, breaks: true });
  }

  function renderMarkdown(text) {
    const raw = window.marked ? marked.parse(text) : text;
    const clean = window.DOMPurify ? DOMPurify.sanitize(raw) : '';
    // template 内容是惰性的：不会加载图片或执行脚本，可以安全地在其中处理
    const tpl = document.createElement('template');
    tpl.innerHTML = clean;
    const frag = tpl.content;
    // 只允许本站上传的图片，外部图片不加载（防止追踪与内网探测）
    for (const img of $$('img', frag)) {
      const src = img.getAttribute('src') || '';
      if (src.startsWith('/uploads/')) {
        img.setAttribute('src', absUrl(src));
        img.setAttribute('loading', 'lazy');
        const link = h('a', { href: src, target: '_blank', rel: 'noopener noreferrer' }, img.cloneNode(true));
        img.replaceWith(link);
      } else {
        img.replaceWith(h('span', { class: 'blocked-img', text: `[外部图片已屏蔽] ${src}` }));
      }
    }
    for (const a of $$('a', frag)) {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer nofollow');
    }
    return h('div', { class: 'md' }, frag.cloneNode(true));
  }

  // ---------- 全局状态 ----------
  const state = {
    me: null,
    friends: [],
    requests: { incoming: [], outgoing: [] },
    conversations: [],
    currentId: null,
    currentDetail: null,
    msgIds: new Set(),
    oldestId: null,
    hasMore: false,
    unread: new Map(),
    socket: null,
    sending: false,
  };

  // ---------- 视图切换 ----------
  function showAuth() {
    $('#main-view').classList.add('hidden');
    $('#auth-view').classList.remove('hidden');
  }

  function showMain() {
    $('#auth-view').classList.add('hidden');
    $('#main-view').classList.remove('hidden');
    renderMe();
  }

  function renderMe() {
    const me = state.me;
    if (!me) return;
    const slot = $('#me-avatar');
    const fresh = avatar(me.nickname);
    fresh.id = 'me-avatar';
    slot.replaceWith(fresh);
    $('#me-name').textContent = me.nickname;
    $('#me-uid').textContent = `ID: ${me.uid}`;
  }

  function handleSessionExpired() {
    if (state.socket) {
      state.socket.disconnect();
      state.socket = null;
    }
    setToken('');
    state.me = null;
    state.currentId = null;
    toast('登录已过期，请重新登录');
    showAuth();
  }

  // ---------- 认证 ----------
  function setAuthError(msg) {
    $('#auth-error').textContent = msg || '';
  }

  function switchAuthTab(tab) {
    $$('.auth-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    $('#login-form').classList.toggle('hidden', tab !== 'login');
    $('#register-form').classList.toggle('hidden', tab !== 'register');
    $('#reset-form').classList.toggle('hidden', tab !== 'reset');
    setAuthError('');
  }

  function startCountdown(btn, seconds) {
    let left = seconds;
    btn.disabled = true;
    btn.textContent = `${left} 秒后重发`;
    const timer = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        clearInterval(timer);
        btn.disabled = false;
        btn.textContent = '获取验证码';
      } else {
        btn.textContent = `${left} 秒后重发`;
      }
    }, 1000);
  }

  async function onSendCode(btn) {
    const form = btn.closest('form');
    const email = form.elements.email.value.trim();
    if (!email) return setAuthError('请先填写邮箱');
    try {
      const data = await api('/api/auth/send-code', { method: 'POST', body: { email, purpose: btn.dataset.purpose } });
      setAuthError('');
      toast('验证码已发送，请查收邮件（10 分钟内有效）');
      startCountdown(btn, 60);
      return data;
    } catch (err) {
      setAuthError(err.message);
    }
  }

  async function enterApp(user) {
    state.me = user;
    showMain();
    await loadLists();
    connectSocket();
    if (!state.currentId) showEmptyChat();
  }

  async function boot() {
    document.title = '聊天室';
    if (!getToken()) return showAuth();
    try {
      const { user } = await api('/api/auth/me');
      await enterApp(user);
    } catch {
      showAuth();
    }
  }

  // ---------- 列表数据 ----------
  async function loadLists() {
    const [{ friends, requests }, { conversations }] = await Promise.all([
      api('/api/friends'),
      api('/api/conversations'),
    ]);
    state.friends = friends;
    state.requests = requests;
    state.conversations = conversations;
    renderConversations();
    renderContacts();
    updateTitle();
  }

  const reloadLists = debounce(() => loadLists().catch(() => {}), 150);

  function updateTitle() {
    const total = Array.from(state.unread.values()).reduce((a, b) => a + b, 0);
    document.title = total ? `(${total}) 聊天室` : '聊天室';
    const pending = state.requests.incoming.length;
    const badge = $('#contacts-badge');
    badge.textContent = pending;
    badge.classList.toggle('hidden', pending === 0);
  }

  function previewOf(conv) {
    const last = conv.lastMessage;
    if (!last) return '暂无消息';
    const prefix = conv.type === 'group' && last.kind !== 'system' ? `${last.senderName}：` : '';
    if (last.kind === 'image') return `${prefix}[图片]`;
    if (last.kind === 'system') return last.content;
    const plain = last.content
      .replace(/```[\s\S]*?```/g, '[代码]')
      .replace(/[#*_`>~\[\]()!|-]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    return prefix + plain;
  }

  function renderConversations() {
    const list = $('#conv-list');
    list.replaceChildren();
    if (state.conversations.length === 0) {
      list.append(h('p', { class: 'empty-list', text: '暂无会话。添加好友后即可开始聊天。' }));
      return;
    }
    for (const c of state.conversations) {
      const unread = state.unread.get(c.id) || 0;
      list.append(
        h(
          'button',
          {
            type: 'button',
            class: `conv${c.id === state.currentId ? ' active' : ''}`,
            onclick: () => openConversation(c.id),
          },
          avatar(c.title, c.type === 'group' ? 'group' : ''),
          h(
            'span',
            { class: 'conv-main' },
            h(
              'span',
              { class: 'conv-top' },
              h('span', { class: 'conv-title' }, c.type === 'group' ? h('span', { class: 'tag', text: '群' }) : null, c.title),
              h('span', { class: 'conv-time', text: c.lastMessage ? fmtTime(c.lastMessage.createdAt) : '' })
            ),
            h(
              'span',
              { class: 'conv-sub' },
              h('span', { class: 'preview', text: previewOf(c) }),
              unread ? h('span', { class: 'unread', text: unread > 99 ? '99+' : String(unread) }) : null
            )
          )
        )
      );
    }
  }

  function renderContacts() {
    // 新的朋友（收到的申请）
    const incoming = $('#incoming');
    incoming.replaceChildren();
    $('#incoming-section').classList.toggle('hidden', state.requests.incoming.length === 0);
    for (const r of state.requests.incoming) {
      incoming.append(
        h(
          'div',
          { class: 'row-item' },
          avatar(r.user.nickname),
          h('div', { class: 'grow' }, h('div', { class: 'name', text: r.user.nickname }), h('small', { text: `ID: ${r.user.uid}` })),
          h(
            'div',
            { class: 'btns' },
            h('button', { type: 'button', class: 'small primary', onclick: () => respondRequest(r.id, 'accept') }, '同意'),
            h('button', { type: 'button', class: 'small', onclick: () => respondRequest(r.id, 'reject') }, '拒绝')
          )
        )
      );
    }

    // 已发出的申请
    const outgoing = $('#outgoing');
    outgoing.replaceChildren();
    $('#outgoing-section').classList.toggle('hidden', state.requests.outgoing.length === 0);
    for (const r of state.requests.outgoing) {
      outgoing.append(
        h(
          'div',
          { class: 'row-item' },
          avatar(r.user.nickname),
          h('div', { class: 'grow' }, h('div', { class: 'name', text: r.user.nickname }), h('small', { text: `ID: ${r.user.uid}` })),
          h('small', { class: 'muted', text: '等待验证' })
        )
      );
    }

    // 好友列表
    const friendList = $('#friend-list');
    friendList.replaceChildren();
    if (state.friends.length === 0) {
      friendList.append(h('p', { class: 'empty-list', text: '还没有好友' }));
    }
    for (const f of state.friends) {
      friendList.append(
        h(
          'div',
          { class: 'row-item' },
          avatar(f.nickname),
          h('div', { class: 'grow' }, h('div', { class: 'name', text: f.nickname }), h('small', { text: `ID: ${f.uid}` })),
          f.conversationId
            ? h('button', { type: 'button', class: 'small', onclick: () => openFriendChat(f.conversationId) }, '发消息')
            : null
        )
      );
    }
  }

  function switchPanel(name) {
    $$('.side-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.panel === name));
    $('#panel-chats').classList.toggle('hidden', name !== 'chats');
    $('#panel-contacts').classList.toggle('hidden', name !== 'contacts');
  }

  function openFriendChat(conversationId) {
    switchPanel('chats');
    openConversation(conversationId);
  }

  // ---------- 好友申请 ----------
  async function respondRequest(id, action) {
    try {
      await api(`/api/friend-requests/${id}/${action}`, { method: 'POST' });
      toast(action === 'accept' ? '已添加为好友' : '已拒绝申请');
      await loadLists();
    } catch (err) {
      toast(err.message);
    }
  }

  async function onAddFriend(e) {
    e.preventDefault();
    const input = e.currentTarget.elements.uid;
    const uid = input.value.trim();
    if (!uid) return;
    try {
      const data = await api('/api/friend-requests', { method: 'POST', body: { uid } });
      input.value = '';
      toast(`已向 ${data.user.nickname} 发送好友申请`);
      await loadLists();
    } catch (err) {
      toast(err.message);
    }
  }

  // ---------- 会话 ----------
  function showEmptyChat() {
    state.currentId = null;
    state.currentDetail = null;
    $('#chat-empty').classList.remove('hidden');
    $('#chat-body').classList.add('hidden');
    $('#main-view').classList.remove('show-chat');
    renderConversations();
  }

  function isNearBottom(el) {
    return el.scrollHeight - el.scrollTop - el.clientHeight < 160;
  }

  function scrollToBottom() {
    const el = $('#messages');
    el.scrollTop = el.scrollHeight;
  }

  function messageNode(m, isGroup) {
    if (m.kind === 'system') {
      return h('div', { class: 'sys', text: m.content });
    }
    const mine = state.me && m.senderId === state.me.id;
    let body;
    if (m.kind === 'image') {
      body = h('a', { href: absUrl(m.content), target: '_blank', rel: 'noopener noreferrer' }, h('img', { class: 'msg-img', src: absUrl(m.content), alt: '图片', loading: 'lazy' }));
    } else {
      body = renderMarkdown(m.content);
    }
    const node = h(
      'div',
      { class: `msg${mine ? ' mine' : ''}`, 'data-id': m.id },
      avatar(m.senderName),
      h(
        'div',
        { class: 'msg-main' },
        !mine && isGroup ? h('div', { class: 'sender', text: m.senderName }) : null,
        h('div', { class: `bubble${m.kind === 'image' ? ' bubble-img' : ''}` }, body),
        h('div', { class: 'time', text: fmtTime(m.createdAt) })
      )
    );
    return node;
  }

  // 追加到底部（已存在的消息会被去重，因为发送者本人也会收到 socket 推送）
  function appendMessages(list) {
    const box = $('#messages');
    const isGroup = state.currentDetail && state.currentDetail.type === 'group';
    const fresh = list.filter((m) => !state.msgIds.has(m.id));
    if (fresh.length === 0) return;
    for (const m of fresh) state.msgIds.add(m.id);
    box.append(...fresh.map((m) => messageNode(m, isGroup)));
  }

  function renderHeader() {
    const d = state.currentDetail;
    if (!d) return;
    const isGroup = d.type === 'group';
    const peer = d.members.find((m) => m.id !== state.me.id);
    $('#chat-title').textContent = isGroup ? d.name : peer ? peer.nickname : '私聊';
    $('#chat-sub').textContent = isGroup ? `${d.members.length} 位成员` : `ID: ${peer ? peer.uid : '-'}`;
    $('#members-btn').classList.toggle('hidden', !isGroup);
    $('#invite-btn').classList.toggle('hidden', !isGroup);
    $('#leave-btn').classList.toggle('hidden', !isGroup);
  }

  async function openConversation(id) {
    state.currentId = id;
    state.unread.delete(id);
    state.msgIds = new Set();
    state.oldestId = null;
    state.hasMore = false;
    $('#chat-empty').classList.add('hidden');
    $('#chat-body').classList.remove('hidden');
    $('#main-view').classList.add('show-chat');
    $('#messages').replaceChildren();
    renderConversations();
    updateTitle();

    try {
      const [{ conversation }, { messages }] = await Promise.all([
        api(`/api/conversations/${id}`),
        api(`/api/conversations/${id}/messages?limit=50`),
      ]);
      if (state.currentId !== id) return;
      state.currentDetail = conversation;
      renderHeader();
      state.hasMore = messages.length === 50;
      state.oldestId = messages.length ? messages[0].id : null;
      renderLoadMore();
      appendMessages(messages);
      scrollToBottom();
      $('#input').focus();
    } catch (err) {
      if (state.currentId !== id) return;
      toast(err.message);
      showEmptyChat();
    }
  }

  function renderLoadMore() {
    const box = $('#messages');
    box.querySelector('.load-more')?.remove();
    if (state.hasMore) {
      box.prepend(h('button', { type: 'button', class: 'load-more small', onclick: loadOlder }, '加载更早的消息'));
    }
  }

  async function loadOlder() {
    const id = state.currentId;
    if (!id || !state.oldestId) return;
    const box = $('#messages');
    const prevHeight = box.scrollHeight;
    try {
      const { messages } = await api(`/api/conversations/${id}/messages?limit=50&before=${state.oldestId}`);
      if (state.currentId !== id) return;
      state.hasMore = messages.length === 50;
      if (messages.length) state.oldestId = messages[0].id;
      const isGroup = state.currentDetail.type === 'group';
      const nodes = messages.filter((m) => !state.msgIds.has(m.id)).map((m) => {
        state.msgIds.add(m.id);
        return messageNode(m, isGroup);
      });
      // 插入到“加载更多”按钮之后、原有消息之前
      const ref = box.querySelector('.msg, .sys');
      for (const n of nodes) box.insertBefore(n, ref);
      renderLoadMore();
      // 保持视觉位置不变
      box.scrollTop = box.scrollHeight - prevHeight;
    } catch (err) {
      toast(err.message);
    }
  }

  // ---------- 发送消息 ----------
  async function sendPayload(payload) {
    const id = state.currentId;
    if (!id) return false;
    const { message } = await api(`/api/conversations/${id}/messages`, { method: 'POST', body: payload });
    if (state.currentId === id) {
      const near = isNearBottom($('#messages'));
      appendMessages([message]);
      if (near || message.senderId === state.me.id) scrollToBottom();
    }
    reloadLists();
    return true;
  }

  async function onSubmitComposer(e) {
    e.preventDefault();
    if (state.sending) return;
    const input = $('#input');
    const content = input.value;
    if (!content.trim()) return;
    state.sending = true;
    $('#send-btn').disabled = true;
    try {
      await sendPayload({ kind: 'text', content });
      input.value = '';
      updateCharCount();
    } catch (err) {
      toast(err.message);
    } finally {
      state.sending = false;
      $('#send-btn').disabled = false;
      input.focus();
    }
  }

  async function uploadAndSendImage(file) {
    if (!state.currentId) return;
    if (!file || !file.type.startsWith('image/')) return toast('请选择图片文件');
    if (file.size > 10 * 1024 * 1024) return toast('图片不能超过 10MB');
    toast('图片发送中…');
    try {
      const form = new FormData();
      form.append('file', file, file.name || 'image.png');
      const { url } = await api('/api/uploads', { method: 'POST', form });
      await sendPayload({ kind: 'image', content: url });
    } catch (err) {
      toast(err.message);
    }
  }

  function updateCharCount() {
    const n = $('#input').value.length;
    $('#char-count').textContent = n > 4500 ? `${n}/5000` : '';
  }

  // ---------- 实时 ----------
  function connectSocket() {
    if (state.socket) state.socket.disconnect();
    if (!window.io) return toast('实时连接库加载失败');
    // 跨域时连接后端地址；令牌放在握手的 auth 字段里
    const socket = io(API || window.location.origin, { transports: ['websocket', 'polling'], auth: { token: getToken() } });
    socket.on('connect_error', (err) => {
      if (err && err.message === 'unauthorized') handleSessionExpired();
    });
    socket.on('message:new', onRealtimeMessage);
    socket.on('refresh', () => {
      reloadLists();
      if (state.currentId) refreshCurrentDetail();
    });
    state.socket = socket;
  }

  function onRealtimeMessage(m) {
    if (m.conversationId === state.currentId) {
      if (!state.msgIds.has(m.id)) {
        const box = $('#messages');
        const near = isNearBottom(box);
        appendMessages([m]);
        if (near || (state.me && m.senderId === state.me.id)) scrollToBottom();
      }
    } else if (!state.me || m.senderId !== state.me.id) {
      state.unread.set(m.conversationId, (state.unread.get(m.conversationId) || 0) + 1);
    }
    reloadLists();
  }

  async function refreshCurrentDetail() {
    const id = state.currentId;
    try {
      const { conversation } = await api(`/api/conversations/${id}`);
      if (state.currentId !== id) return;
      state.currentDetail = conversation;
      renderHeader();
    } catch {
      // 已被移出群聊或会话不存在
      if (state.currentId === id) {
        toast('你已不在该会话中');
        showEmptyChat();
      }
    }
  }

  // ---------- 弹窗 ----------
  function openModal(title, bodyNode, footerNodes = []) {
    const close = () => $('#modal-root').replaceChildren();
    const box = h(
      'div',
      { class: 'modal', role: 'dialog', 'aria-modal': 'true' },
      h('header', { class: 'modal-head' }, h('h3', { text: title }), h('button', { type: 'button', class: 'icon-btn', onclick: close, title: '关闭' }, '×')),
      h('div', { class: 'modal-body' }, bodyNode),
      footerNodes.length ? h('footer', { class: 'modal-foot' }, footerNodes) : null
    );
    const overlay = h('div', { class: 'overlay', onclick: (e) => e.target === overlay && close() }, box);
    $('#modal-root').replaceChildren(overlay);
    return { close, box };
  }

  function checkList(items) {
    return h(
      'div',
      { class: 'check-list' },
      items.map((f) =>
        h('label', { class: 'check' }, h('input', { type: 'checkbox', value: String(f.id) }), avatar(f.nickname, 'small-avatar'), h('span', { text: f.nickname }), h('small', { text: ` ID: ${f.uid}` }))
      )
    );
  }

  const checkedIds = (root) => $$('input:checked', root).map((i) => Number(i.value));

  function openCreateGroup() {
    if (state.friends.length === 0) return toast('请先添加好友，再创建群聊');
    const nameInput = h('input', { type: 'text', maxlength: '30', placeholder: '群名称（最多 30 字）' });
    const list = checkList(state.friends);
    const body = h('div', { class: 'stack' }, h('label', { class: 'stack-label' }, '群名称', nameInput), h('p', { class: 'hint', text: '选择要邀请的好友（只能邀请好友）：' }), list);
    const { close } = openModal('创建群聊', body, [
      h('button', { type: 'button', onclick: () => close() }, '取消'),
      h(
        'button',
        {
          type: 'button',
          class: 'primary',
          onclick: async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            try {
              const { conversationId } = await api('/api/groups', {
                method: 'POST',
                body: { name: nameInput.value, memberIds: checkedIds(list) },
              });
              close();
              await loadLists();
              switchPanel('chats');
              openConversation(conversationId);
            } catch (err) {
              toast(err.message);
              btn.disabled = false;
            }
          },
        },
        '创建'
      ),
    ]);
    nameInput.focus();
  }

  function openInvite() {
    const detail = state.currentDetail;
    if (!detail || detail.type !== 'group') return;
    const memberSet = new Set(detail.members.map((m) => m.id));
    const candidates = state.friends.filter((f) => !memberSet.has(f.id));
    if (candidates.length === 0) return toast('没有可邀请的好友了');
    const list = checkList(candidates);
    const { close } = openModal('邀请好友进群', list, [
      h('button', { type: 'button', onclick: () => close() }, '取消'),
      h(
        'button',
        {
          type: 'button',
          class: 'primary',
          onclick: async (e) => {
            const btn = e.currentTarget;
            const ids = checkedIds(list);
            if (ids.length === 0) return toast('请选择好友');
            btn.disabled = true;
            try {
              await api(`/api/conversations/${detail.id}/members`, { method: 'POST', body: { userIds: ids } });
              close();
              toast('已邀请');
              await refreshCurrentDetail();
            } catch (err) {
              toast(err.message);
              btn.disabled = false;
            }
          },
        },
        '邀请'
      ),
    ]);
  }

  function openMembers() {
    const d = state.currentDetail;
    if (!d) return;
    const list = h(
      'div',
      { class: 'check-list' },
      d.members.map((m) =>
        h(
          'div',
          { class: 'row-item' },
          avatar(m.nickname, 'small-avatar'),
          h('div', { class: 'grow' }, h('div', { class: 'name', text: m.nickname + (m.id === state.me.id ? '（我）' : '') }), h('small', { text: `ID: ${m.uid}` })),
          m.id === d.ownerId ? h('span', { class: 'tag', text: '群主' }) : null
        )
      )
    );
    openModal(`群成员（${d.members.length}）`, list);
  }

  async function onLeave() {
    const d = state.currentDetail;
    if (!d || d.type !== 'group') return;
    if (!window.confirm(`确定退出群聊「${d.name}」吗？`)) return;
    // 先离开当前会话视图，避免服务端推送的刷新请求去读取已退出的会话
    showEmptyChat();
    try {
      await api(`/api/conversations/${d.id}/leave`, { method: 'POST' });
      await loadLists();
      toast('已退出群聊');
    } catch (err) {
      toast(err.message);
    }
  }

  function openSettings() {
    const me = state.me;
    const nick = h('input', { type: 'text', maxlength: '20', value: me.nickname });
    const body = h(
      'div',
      { class: 'stack' },
      h('label', { class: 'stack-label' }, '昵称（可重复，最多 20 字）', nick),
      h('p', { class: 'kv' }, h('span', { text: '用户 ID（好友用它来添加你）' }), h('strong', { class: 'mono', text: me.uid })),
      h('p', { class: 'kv' }, h('span', { text: '登录邮箱' }), h('strong', { text: me.email }))
    );
    const { close } = openModal('个人设置', body, [
      h(
        'button',
        {
          type: 'button',
          class: 'danger-text',
          onclick: async () => {
            try {
              await api('/api/auth/logout', { method: 'POST' });
            } catch {
              /* 忽略 */
            }
            close();
            setToken('');
            if (state.socket) state.socket.disconnect();
            state.socket = null;
            state.me = null;
            state.currentId = null;
            state.unread.clear();
            showAuth();
          },
        },
        '退出登录'
      ),
      h('button', { type: 'button', onclick: () => close() }, '取消'),
      h(
        'button',
        {
          type: 'button',
          class: 'primary',
          onclick: async () => {
            try {
              const { user } = await api('/api/auth/me', { method: 'PATCH', body: { nickname: nick.value } });
              state.me = { ...state.me, ...user };
              renderMe();
              close();
              toast('昵称已更新');
              reloadLists();
            } catch (err) {
              toast(err.message);
            }
          },
        },
        '保存'
      ),
    ]);
  }

  // ---------- 事件绑定 ----------
  function bindEvents() {
    $$('.auth-tabs button').forEach((b) => b.addEventListener('click', () => switchAuthTab(b.dataset.tab)));
    $$('.send-code').forEach((b) => b.addEventListener('click', () => onSendCode(b)));

    $('#login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const f = form.elements;
      try {
        const { user, token } = await api('/api/auth/login', { method: 'POST', body: { email: f.email.value.trim(), password: f.password.value } });
        setToken(token);
        setAuthError('');
        form.reset();
        await enterApp(user);
      } catch (err) {
        setAuthError(err.message);
      }
    });

    $('#register-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const f = form.elements;
      try {
        const { user, token } = await api('/api/auth/register', {
          method: 'POST',
          body: {
            email: f.email.value.trim(),
            code: f.code.value.trim(),
            nickname: f.nickname.value.trim(),
            password: f.password.value,
          },
        });
        setToken(token);
        form.reset();
        await enterApp(user);
      } catch (err) {
        setAuthError(err.message);
      }
    });

    $('#reset-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const f = form.elements;
      try {
        await api('/api/auth/reset-password', {
          method: 'POST',
          body: { email: f.email.value.trim(), code: f.code.value.trim(), password: f.password.value },
        });
        form.reset();
        switchAuthTab('login');
        setAuthError('');
        toast('密码已重置，请使用新密码登录');
      } catch (err) {
        setAuthError(err.message);
      }
    });

    $$('.side-tabs button').forEach((b) => b.addEventListener('click', () => switchPanel(b.dataset.panel)));
    $('#add-friend-form').addEventListener('submit', onAddFriend);
    $('#new-group-btn').addEventListener('click', openCreateGroup);
    $('#me-btn').addEventListener('click', openSettings);

    $('#back-btn').addEventListener('click', () => {
      state.currentId = null;
      showEmptyChat();
    });
    $('#members-btn').addEventListener('click', openMembers);
    $('#invite-btn').addEventListener('click', openInvite);
    $('#leave-btn').addEventListener('click', onLeave);

    $('#composer').addEventListener('submit', onSubmitComposer);
    const input = $('#input');
    input.addEventListener('input', updateCharCount);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        $('#composer').requestSubmit();
      }
    });
    input.addEventListener('paste', (e) => {
      const file = Array.from(e.clipboardData?.files || []).find((f) => f.type.startsWith('image/'));
      if (file) {
        e.preventDefault();
        uploadAndSendImage(file);
      }
    });

    $('#img-btn').addEventListener('click', () => $('#file-input').click());
    $('#file-input').addEventListener('change', (e) => {
      const input = e.currentTarget;
      const file = input.files[0];
      input.value = '';
      if (file) uploadAndSendImage(file);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') $('#modal-root').replaceChildren();
    });
  }

  bindEvents();
  boot();
})();
