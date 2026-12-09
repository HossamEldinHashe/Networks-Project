/**
 * LAN Chat web client.
 *
 * Delivery guarantees on the client side:
 *  - Outbox: every message you send is saved in localStorage BEFORE it is sent,
 *    and removed only when the server's ACK arrives. While offline it waits;
 *    after reconnecting it is resent. Unacked messages are also resent after 8 s.
 *  - De-duplication: a message is identified by (sender, cid). Seeing the same
 *    message twice (resend, sync overlap, multi-device echo) updates the existing
 *    entry instead of adding a second bubble.
 *  - Sync: we remember the highest seq received (lastSeq). On every (re)connect
 *    we send SYNC{since: lastSeq} and the server replays what we missed.
 */
import { Transport } from './transport.js';
import { LIMITS, newCid } from '/shared/protocol.js';

/* ───────────────────────────── helpers ───────────────────────────── */

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text; // textContent: never interpret user text as HTML
  return e;
};
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode / quota */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};
const KEY = {
  session: 'lanchat.session',
  protocol: 'lanchat.protocol',
  outbox: (u) => `lanchat.outbox.${u}`,
  netResults: 'lanchat.nettest',
};
const PERMANENT_ERRORS = new Set(['BAD_REQUEST', 'NO_SUCH_RECIPIENT', 'NOT_A_MEMBER']);
const RESEND_AFTER_MS = 8000;
const isTouch = matchMedia('(pointer: coarse)').matches;

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
function dayLabel(ts) {
  const now = Date.now();
  if (sameDay(ts, now)) return 'Today';
  if (sameDay(ts, now - 86400000)) return 'Yesterday';
  return dayFmt.format(ts);
}
const shortTime = (ts) => (sameDay(ts, Date.now()) ? timeFmt.format(ts) : dayFmt.format(ts));

function colorFor(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return `hsl(${h % 360} 55% 42%)`;
}
function initials(name) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const chars = parts.length > 1 ? [parts[0], parts[parts.length - 1]].map((p) => [...p][0]) : [...(parts[0] || '?')].slice(0, 2);
  return chars.join('');
}
function paintAvatar(node, name, { group = false, online } = {}) {
  node.textContent = initials(name);
  node.style.background = colorFor(name);
  node.classList.toggle('group', group);
  if (online === undefined) node.removeAttribute('data-online');
  else node.dataset.online = String(online);
}

function toast(text, kind = '') {
  const t = el('div', `toast ${kind}`, text);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), 3500);
}

/* ───────────────────────────── state ───────────────────────────── */

const S = {
  me: null, // { username, displayName }
  token: null,
  authed: false,
  pendingAuth: null, // LOGIN/REGISTER waiting for the socket to open
  users: new Map(), // username -> { username, displayName, online }
  groups: new Map(), // id -> { id, name, createdBy, members }
  convs: new Map(), // 'u:bob' | 'g:3' -> { key, messages[], byId Map, unread }
  active: null, // key of the open conversation
  lastSeq: 0,
  outbox: [], // [{ cid, to, body, ts, lastSent }]
  outboxUser: null,
  syncing: false,
  firstSync: true, // the very first sync loads history: do not count it as unread
  syncCount: 0,
  awaitingGroup: null,
  lastRtt: null,
  pingWaiters: new Map(),
};

const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
const transport = new Transport({ url: wsUrl, protocol: store.get(KEY.protocol) === 'cbp' ? 'cbp' : 'json' });

/* ─────────────────────────── conversations ─────────────────────────── */

const msgId = (m) => `${m.from}|${m.cid}`;
const convKeyOf = (m) => (m.to.startsWith('g:') ? m.to : m.from === S.me.username ? m.to : `u:${m.from}`);
// server order (seq) first; messages without a seq yet (still pending) go last, by local time
const byOrder = (a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity) || a.ts - b.ts;

function getConv(key) {
  let c = S.convs.get(key);
  if (!c) {
    c = { key, messages: [], byId: new Map(), unread: 0 };
    S.convs.set(key, c);
  }
  return c;
}

/** Insert or merge a message. Returns { conv, msg, added }. */
function upsertMessage(m, status) {
  const conv = getConv(convKeyOf(m));
  const id = msgId(m);
  const existing = conv.byId.get(id);
  if (existing) {
    if (m.seq != null && existing.seq !== m.seq) {
      existing.seq = m.seq;
      existing.ts = m.ts ?? existing.ts;
      conv.messages.sort(byOrder);
    }
    if (status === 'sent' || status === 'failed') existing.status = status;
    return { conv, msg: existing, added: false };
  }
  const msg = { id, cid: m.cid, from: m.from, to: m.to, body: m.body, ts: m.ts ?? Date.now(), seq: m.seq ?? null, status };
  conv.byId.set(id, msg);
  conv.messages.push(msg);
  const n = conv.messages.length;
  if (n > 1 && byOrder(conv.messages[n - 2], msg) > 0) conv.messages.sort(byOrder);
  return { conv, msg, added: true };
}

function displayName(username) {
  if (username === S.me?.username) return S.me.displayName || username;
  return S.users.get(username)?.displayName || username;
}
function convTitle(key) {
  if (key.startsWith('g:')) return S.groups.get(Number(key.slice(2)))?.name || 'Group';
  return displayName(key.slice(2));
}

/* ───────────────────────────── outbox ───────────────────────────── */

function saveOutbox() {
  if (S.outboxUser) store.set(KEY.outbox(S.outboxUser), S.outbox);
}

function loadOutbox(username) {
  if (S.outboxUser === username) return;
  S.outboxUser = username;
  S.outbox = (store.get(KEY.outbox(username)) || []).filter((i) => i && i.cid && i.to && typeof i.body === 'string');
  for (const item of S.outbox) upsertMessage({ cid: item.cid, from: username, to: item.to, body: item.body, ts: item.ts }, 'pending');
}

function transmit(item) {
  if (!S.authed) return;
  if (transport.send({ type: 'SEND', cid: item.cid, to: item.to, body: item.body })) item.lastSent = Date.now();
}

function flushOutbox() {
  for (const item of S.outbox) transmit(item);
}

// safety net: resend anything that has waited too long for its ACK
setInterval(() => {
  if (!S.authed) return;
  const now = Date.now();
  for (const item of S.outbox) if (now - (item.lastSent || 0) > RESEND_AFTER_MS) transmit(item);
}, 3000);

function sendText(text) {
  const body = text.replace(/\s+$/, '');
  if (!body.trim() || !S.active) return false;
  if (body.length > LIMITS.BODY_MAX_CHARS) {
    toast(`Messages are limited to ${LIMITS.BODY_MAX_CHARS} characters`, 'error');
    return false;
  }
  const item = { cid: newCid(), to: S.active, body, ts: Date.now(), lastSent: 0 };
  S.outbox.push(item);
  saveOutbox(); // persisted before sending: survives reloads and lost connections
  upsertMessage({ cid: item.cid, from: S.me.username, to: item.to, body, ts: item.ts }, 'pending');
  transmit(item);
  render({ scroll: true });
  return true;
}

/* ─────────────────────────── server messages ─────────────────────────── */

function handle(msg) {
  switch (msg.type) {
    case 'AUTH_OK': return onAuthOk(msg);
    case 'AUTH_ERR': return onAuthErr(msg);
    case 'MSG': return onMsg(msg);
    case 'ACK': return onAck(msg);
    case 'SYNC_END': return onSyncEnd(msg);
    case 'PONG': return onPong(msg);
    case 'PRESENCE': return onPresence(msg);
    case 'GROUP': return onGroup(msg.group);
    case 'ERROR': return onError(msg);
    default: console.warn('unhandled message', msg);
  }
}

function onAuthOk(msg) {
  if (S.me && S.me.username !== msg.user.username) resetState(); // another account on this phone
  S.authed = true;
  S.token = msg.token;
  S.me = msg.user;
  S.pendingAuth = null;
  store.set(KEY.session, { token: msg.token, username: msg.user.username, displayName: msg.user.displayName });

  S.users.clear();
  for (const u of msg.users) if (u.username !== S.me.username) S.users.set(u.username, u);
  for (const g of msg.groups) S.groups.set(g.id, g);
  loadOutbox(S.me.username);
  showMain();

  // 1) get what we missed  2) resend what the server never confirmed
  S.syncing = true;
  S.syncCount = 0;
  transport.send({ type: 'SYNC', since: S.lastSeq });
  flushOutbox();
  updateConnPill();
  render();
}

function onAuthErr(msg) {
  S.authed = false;
  if (S.token) {
    // stored session no longer valid (e.g. database was reset)
    S.token = null;
    store.del(KEY.session);
    resetState();
    showLogin();
  }
  showAuthError(msg.message || 'Authentication failed');
}

function onMsg(m) {
  const { conv, added } = upsertMessage(m, 'sent');
  if (m.seq > S.lastSeq) S.lastSeq = m.seq;
  if (m.from === S.me.username) {
    // our own message (other device, or echo during sync): no longer pending
    const i = S.outbox.findIndex((o) => o.cid === m.cid);
    if (i >= 0) { S.outbox.splice(i, 1); saveOutbox(); }
  } else if (added && !(S.syncing && S.firstSync)) {
    const visible = S.active === conv.key && !document.hidden && isChatVisible();
    if (!visible) conv.unread++;
  }
  if (S.syncing) S.syncCount += added ? 1 : 0;
  scheduleRender();
}

function onAck({ cid, seq, ts }) {
  const i = S.outbox.findIndex((o) => o.cid === cid);
  if (i < 0) return; // already confirmed (duplicate ACK of a resend)
  const [item] = S.outbox.splice(i, 1);
  saveOutbox();
  upsertMessage({ cid, from: S.me.username, to: item.to, body: item.body, seq, ts }, 'sent');
  scheduleRender();
}

function onSyncEnd({ lastSeq, more }) {
  if (lastSeq > S.lastSeq) S.lastSeq = lastSeq;
  if (more) {
    transport.send({ type: 'SYNC', since: S.lastSeq });
    return;
  }
  if (!S.firstSync && S.syncCount > 0) toast(`Synced ${S.syncCount} message${S.syncCount > 1 ? 's' : ''} you missed`);
  S.syncing = false;
  S.firstSync = false;
  render({ scroll: true });
}

function onPong({ ts }) {
  const waiter = S.pingWaiters.get(ts);
  if (waiter) {
    S.pingWaiters.delete(ts);
    waiter();
  }
}

function onPresence({ username, displayName: name, online }) {
  if (username === S.me?.username) return;
  const known = S.users.get(username);
  S.users.set(username, { username, displayName: name || known?.displayName || username, online });
  scheduleRender();
}

function onGroup(group) {
  const isNew = !S.groups.has(group.id);
  S.groups.set(group.id, group);
  if (S.awaitingGroup && group.createdBy === S.me.username && group.name === S.awaitingGroup) {
    S.awaitingGroup = null;
    openConv(`g:${group.id}`);
  } else if (isNew && group.createdBy !== S.me.username) {
    toast(`${displayName(group.createdBy)} added you to "${group.name}"`);
  }
  scheduleRender();
}

function onError({ code, message, cid }) {
  if (cid) {
    const i = S.outbox.findIndex((o) => o.cid === cid);
    if (i >= 0 && PERMANENT_ERRORS.has(code)) {
      const [item] = S.outbox.splice(i, 1); // retrying would fail again: give up on it
      saveOutbox();
      upsertMessage({ cid, from: S.me.username, to: item.to, body: item.body, ts: item.ts }, 'failed');
      scheduleRender();
    }
  }
  if (code === 'NOT_AUTHENTICATED' && S.token) {
    transport.send({ type: 'RESUME', token: S.token });
    return;
  }
  toast(message || code, 'error');
}

/* ───────────────────────────── transport ───────────────────────────── */

transport.addEventListener('message', (e) => handle(e.detail));
transport.addEventListener('state', (e) => {
  if (e.detail === 'open') {
    if (S.token) transport.send({ type: 'RESUME', token: S.token });
    else if (S.pendingAuth) transport.send(S.pendingAuth);
  } else {
    S.authed = false;
    S.syncing = false;
  }
  updateConnPill();
  renderSettingsStats();
});

// Phones: come back immediately when Wi-Fi returns or the tab is foregrounded.
addEventListener('online', () => transport.kick());
addEventListener('offline', () => { transport.drop(); updateConnPill(); });
addEventListener('focus', () => transport.kick());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  transport.kick();
  const conv = S.active && S.convs.get(S.active);
  if (conv && conv.unread && isChatVisible()) { conv.unread = 0; scheduleRender(); }
});

function updateConnPill() {
  const pill = $('#conn-pill');
  const proto = transport.protocol === 'cbp' ? 'CBP' : 'JSON';
  const pending = S.outbox.length ? ` · ${S.outbox.length} unsent` : '';
  let state = transport.state;
  let text;
  if (state === 'open' && S.authed) text = `Online · ${proto}`;
  else if (state === 'open') text = 'Signing in…';
  else if (state === 'connecting') text = `Connecting…${pending}`;
  else text = `${navigator.onLine ? 'Offline · retrying' : 'No network'}${pending}`;
  if (state === 'open' && !S.authed) state = 'connecting';
  pill.dataset.state = state;
  $('#conn-text').textContent = text;
  $('#chat-offline').hidden = transport.state === 'open';
}

/* ───────────────────────────── rendering ───────────────────────────── */

let renderQueued = false;
let scrollQueued = false;
function scheduleRender(opts = {}) {
  if (opts.scroll) scrollQueued = true;
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    const scroll = scrollQueued;
    scrollQueued = false;
    render({ scroll });
  });
}

function render({ scroll = false } = {}) {
  if (!S.me) return;
  $('#me-name').textContent = S.me.displayName || S.me.username;
  paintAvatar($('#me-avatar'), S.me.displayName || S.me.username);
  renderList();
  renderChat(scroll);
  updateConnPill();
  const unread = [...S.convs.values()].reduce((a, c) => a + c.unread, 0);
  document.title = unread ? `(${unread}) LAN Chat` : 'LAN Chat';
}

function lastOf(key) {
  const c = S.convs.get(key);
  return c && c.messages.length ? c.messages[c.messages.length - 1] : null;
}

function convButton(key, { group, online, members }) {
  const conv = S.convs.get(key);
  const last = lastOf(key);
  const name = convTitle(key);
  const b = el('button', `conv${S.active === key ? ' active' : ''}`);
  b.type = 'button';
  b.dataset.key = key;
  const av = el('span', 'avatar');
  paintAvatar(av, name, { group, online });
  const main = el('div', 'conv-main');
  const top = el('div', 'conv-top');
  top.append(el('span', 'conv-name', name), el('span', 'conv-time', last ? shortTime(last.ts) : ''));
  const bottom = el('div', 'conv-bottom');
  let preview = group ? `${members} members` : online ? 'online' : 'offline';
  if (last) {
    const who = last.from === S.me.username ? 'You' : group ? displayName(last.from).split(' ')[0] : '';
    preview = `${who ? `${who}: ` : ''}${last.body.replace(/\s+/g, ' ')}`;
  }
  bottom.append(el('span', 'conv-preview', preview));
  if (conv?.unread) bottom.append(el('span', 'badge', conv.unread > 99 ? '99+' : String(conv.unread)));
  main.append(top, bottom);
  b.append(av, main);
  return b;
}

function renderList() {
  const list = $('#conv-list');
  const frag = document.createDocumentFragment();
  const recent = (key) => lastOf(key)?.ts ?? 0;

  const groups = [...S.groups.values()].map((g) => ({ key: `g:${g.id}`, g })).sort((a, b) => recent(b.key) - recent(a.key) || a.g.name.localeCompare(b.g.name));
  if (groups.length) {
    frag.append(el('div', 'section-title', 'Groups'));
    for (const { key, g } of groups) frag.append(convButton(key, { group: true, members: g.members.length }));
  }

  const people = [...S.users.values()].map((u) => ({ key: `u:${u.username}`, u }))
    .sort((a, b) => recent(b.key) - recent(a.key) || Number(b.u.online) - Number(a.u.online) || a.u.displayName.localeCompare(b.u.displayName));
  frag.append(el('div', 'section-title', 'People'));
  if (!people.length) frag.append(el('div', 'list-empty', 'Nobody else has registered yet. Ask your teammates to open this page on their phones.'));
  for (const { key, u } of people) frag.append(convButton(key, { online: u.online }));

  const scrollTop = list.scrollTop;
  list.replaceChildren(frag);
  list.scrollTop = scrollTop;
}

const ICON = {
  pending: '<svg viewBox="0 0 24 24" width="13" height="13"><path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Zm0 18a8 8 0 1 1 8-8 8 8 0 0 1-8 8Zm.5-13H11v6l5.2 3.2.8-1.3-4.5-2.7Z"/></svg>',
  sent: '<svg viewBox="0 0 24 24" width="14" height="14"><path d="m9 16.2-3.5-3.5L4 14.1l5 5 11-11-1.4-1.4Z"/></svg>',
};

function renderChat(forceScroll) {
  const key = S.active;
  $('#chat-empty').hidden = !!key;
  $('#chat-view').hidden = !key;
  if (!key) return;

  const isGroup = key.startsWith('g:');
  const name = convTitle(key);
  $('#chat-name').textContent = name;
  if (isGroup) {
    const g = S.groups.get(Number(key.slice(2)));
    $('#chat-sub').textContent = g ? g.members.map(displayName).join(', ') : '';
    paintAvatar($('#chat-avatar'), name, { group: true });
  } else {
    const u = S.users.get(key.slice(2));
    $('#chat-sub').textContent = u?.online ? 'online' : 'offline';
    paintAvatar($('#chat-avatar'), name, { online: !!u?.online });
  }

  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  const conv = getConv(key);
  if (isChatVisible() && !document.hidden) conv.unread = 0;

  const frag = document.createDocumentFragment();
  let prev = null;
  for (const m of conv.messages) {
    if (!prev || !sameDay(prev.ts, m.ts)) {
      frag.append(el('div', 'day', dayLabel(m.ts)));
      prev = null;
    }
    const mine = m.from === S.me.username;
    const cont = prev && prev.from === m.from && m.ts - prev.ts < 5 * 60000;
    const row = el('div', `msg ${mine ? 'mine' : 'theirs'}${cont ? ' cont' : ''}${m.status === 'failed' ? ' failed' : ''}`);
    if (isGroup && !mine && !cont) {
      const s = el('div', 'sender', displayName(m.from));
      s.style.color = colorFor(displayName(m.from));
      row.append(s);
    }
    const bubble = el('div', 'bubble', m.body);
    const meta = el('div', 'meta');
    meta.append(el('span', '', timeFmt.format(m.ts)));
    if (mine) {
      const st = el('span', `status ${m.status}`);
      if (m.status === 'failed') { st.textContent = '!'; st.title = 'Not delivered'; }
      else { st.innerHTML = ICON[m.status] || ''; st.title = m.status === 'pending' ? 'Waiting for server' : `Stored on server (seq ${m.seq})`; }
      meta.append(st);
    }
    bubble.append(meta);
    row.append(bubble);
    frag.append(row);
    prev = m;
  }
  if (!conv.messages.length) {
    const hint = el('div', 'empty-state');
    hint.append(el('p', 'muted', isGroup ? 'Say hello to the group 👋' : `This is the start of your chat with ${name}.`));
    frag.append(hint);
  }
  box.replaceChildren(frag);
  if (forceScroll || nearBottom) box.scrollTop = box.scrollHeight;
}

const isChatVisible = () => matchMedia('(min-width: 760px)').matches || $('#main-screen').classList.contains('chat-open');

function openConv(key) {
  S.active = key;
  getConv(key).unread = 0;
  const main = $('#main-screen');
  if (!main.classList.contains('chat-open') && !matchMedia('(min-width: 760px)').matches) {
    history.pushState({ chat: key }, ''); // Android back button / swipe returns to the list
  }
  main.classList.add('chat-open');
  render({ scroll: true });
  if (!isTouch) $('#composer-input').focus();
}

function closeConv() {
  $('#main-screen').classList.remove('chat-open');
  if (!matchMedia('(min-width: 760px)').matches) S.active = null;
  render();
}

/* ───────────────────────────── screens ───────────────────────────── */

function showLogin() {
  $('#main-screen').hidden = true;
  $('#login-screen').hidden = false;
  setAuthBusy(false);
}
function showMain() {
  $('#login-screen').hidden = true;
  $('#main-screen').hidden = false;
}

function resetState() {
  S.users.clear();
  S.groups.clear();
  S.convs.clear();
  S.active = null;
  S.lastSeq = 0;
  S.outbox = [];
  S.outboxUser = null;
  S.firstSync = true;
  S.me = null;
  $('#main-screen').classList.remove('chat-open');
}

/* ── login form ── */
let authMode = 'login';
function setAuthMode(mode) {
  authMode = mode;
  for (const b of document.querySelectorAll('#auth-form .segmented button')) b.setAttribute('aria-selected', String(b.dataset.mode === mode));
  document.querySelector('.register-only').hidden = mode !== 'register';
  $('#auth-submit').textContent = mode === 'login' ? 'Log in' : 'Create account';
  $('#auth-form').password.autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  $('#auth-error').hidden = true;
}
function showAuthError(text) {
  const e = $('#auth-error');
  e.textContent = text;
  e.hidden = false;
  setAuthBusy(false);
}
function setAuthBusy(busy) {
  const b = $('#auth-submit');
  b.disabled = busy;
  b.textContent = busy ? 'Connecting…' : authMode === 'login' ? 'Log in' : 'Create account';
}

document.querySelectorAll('#auth-form .segmented button').forEach((b) => b.addEventListener('click', () => setAuthMode(b.dataset.mode)));

$('#auth-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const f = ev.currentTarget;
  const username = f.username.value.trim().toLowerCase();
  const password = f.password.value;
  if (!LIMITS.USERNAME_RE.test(username)) return showAuthError('Username: 3-20 characters, letters, digits or _');
  if (password.length < LIMITS.PASSWORD_MIN) return showAuthError(`Password: at least ${LIMITS.PASSWORD_MIN} characters`);
  $('#auth-error').hidden = true;
  setAuthBusy(true);

  S.pendingAuth = authMode === 'register'
    ? { type: 'REGISTER', username, password, displayName: f.displayName.value.trim() || username }
    : { type: 'LOGIN', username, password };

  const protocol = f.protocol.value === 'cbp' ? 'cbp' : 'json';
  store.set(KEY.protocol, protocol);
  if (transport.protocol !== protocol) transport.setProtocol(protocol); // reconnects, then sends pendingAuth
  else if (transport.stopped) transport.start();
  else if (transport.state === 'open') transport.send(S.pendingAuth);
  else transport.kick();

  setTimeout(() => {
    if (!S.authed && S.pendingAuth && transport.state !== 'open') showAuthError(`Cannot reach the server at ${location.host}. Same Wi-Fi as the laptop?`);
  }, 6000);
});

/* ── chat view ── */
$('#conv-list').addEventListener('click', (ev) => {
  const b = ev.target.closest('.conv');
  if (b) openConv(b.dataset.key);
});
$('#back-btn').addEventListener('click', () => (history.state?.chat ? history.back() : closeConv()));
addEventListener('popstate', () => {
  if ($('#main-screen').classList.contains('chat-open')) closeConv();
});

const input = $('#composer-input');
function autosize() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  $('#send-btn').disabled = !input.value.trim();
}
input.addEventListener('input', autosize);
input.addEventListener('keydown', (ev) => {
  // desktop: Enter sends, Shift+Enter = new line. Phones: Enter = new line, tap the send button.
  if (ev.key === 'Enter' && !ev.shiftKey && !isTouch && !ev.isComposing) {
    ev.preventDefault();
    const form = $('#composer');
    if (form.requestSubmit) form.requestSubmit();
    else form.dispatchEvent(new Event('submit', { cancelable: true })); // Safari < 16
  }
});
$('#composer').addEventListener('submit', (ev) => {
  ev.preventDefault();
  if (sendText(input.value)) {
    input.value = '';
    autosize();
  }
  input.focus();
});

/* ── new group ── */
$('#new-group-btn').addEventListener('click', () => {
  const box = $('#group-members');
  box.replaceChildren();
  const users = [...S.users.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
  if (!users.length) box.append(el('div', 'list-empty', 'No other users yet.'));
  for (const u of users) {
    const l = el('label');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.value = u.username;
    l.append(cb, el('span', '', `${u.displayName} (@${u.username})`));
    box.append(l);
  }
  $('#group-error').hidden = true;
  $('#group-form').reset();
  $('#group-dialog').showModal();
});
$('#group-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const name = ev.currentTarget.name.value.trim();
  const members = [...document.querySelectorAll('#group-members input:checked')].map((c) => c.value);
  const err = $('#group-error');
  if (!name) { err.textContent = 'Give the group a name'; err.hidden = false; return; }
  if (!members.length) { err.textContent = 'Pick at least one member'; err.hidden = false; return; }
  if (!S.authed) { err.textContent = 'You are offline — try again when connected'; err.hidden = false; return; }
  S.awaitingGroup = name;
  transport.send({ type: 'CREATE_GROUP', name, members });
  $('#group-dialog').close();
});

/* ── settings, protocol switch, network test ── */
let statsTimer = null;
$('#settings-btn').addEventListener('click', () => {
  markProtocol();
  renderSettingsStats();
  renderNetResults();
  $('#settings-dialog').showModal();
  clearInterval(statsTimer);
  statsTimer = setInterval(renderSettingsStats, 1000);
});
$('#settings-dialog').addEventListener('close', () => clearInterval(statsTimer));
document.querySelectorAll('dialog [data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

function markProtocol() {
  for (const b of document.querySelectorAll('#protocol-switch button')) b.classList.toggle('active', b.dataset.protocol === transport.protocol);
}
document.querySelectorAll('#protocol-switch button').forEach((b) =>
  b.addEventListener('click', () => {
    if (b.dataset.protocol === transport.protocol) return;
    store.set(KEY.protocol, b.dataset.protocol);
    S.authed = false;
    transport.setProtocol(b.dataset.protocol); // reconnect -> RESUME -> SYNC since lastSeq
    markProtocol();
    toast(`Reconnecting with ${b.dataset.protocol === 'cbp' ? 'CBP binary' : 'JSON'}…`);
  }));

function renderSettingsStats() {
  const dl = $('#conn-stats');
  if (!dl || !$('#settings-dialog').open) return;
  const s = transport.stats;
  const rows = [
    ['Protocol', transport.codec.NAME],
    ['Socket', `${transport.state}${S.authed ? ' (signed in)' : ''}`],
    ['Server', wsUrl],
    ['Frames sent / received', `${s.framesOut} / ${s.framesIn}`],
    ['Bytes sent / received', `${s.bytesOut.toLocaleString()} / ${s.bytesIn.toLocaleString()}`],
    ['Avg bytes per frame (out / in)', `${s.framesOut ? Math.round(s.bytesOut / s.framesOut) : '–'} / ${s.framesIn ? Math.round(s.bytesIn / s.framesIn) : '–'}`],
    ['Reconnect attempts', String(s.reconnects)],
    ['Last measured RTT', S.lastRtt == null ? '–' : `${S.lastRtt.toFixed(1)} ms`],
    ['Last seq received', String(S.lastSeq)],
    ['Unsent (outbox)', String(S.outbox.length)],
  ];
  dl.replaceChildren(...rows.flatMap(([k, v]) => [el('dt', '', k), el('dd', '', v)]));
}

function pingOnce(timeoutMs = 2000) {
  return new Promise((resolve) => {
    const ts = Math.round((performance.timeOrigin + performance.now()) * 1000) / 1000; // unique id
    const t0 = performance.now();
    const timer = setTimeout(() => { S.pingWaiters.delete(ts); resolve(null); }, timeoutMs);
    S.pingWaiters.set(ts, () => { clearTimeout(timer); resolve(performance.now() - t0); });
    if (!transport.send({ type: 'PING', ts })) { clearTimeout(timer); S.pingWaiters.delete(ts); resolve(null); }
  });
}

function summarise(samples) {
  const ok = samples.filter((x) => x != null);
  const sorted = [...ok].sort((a, b) => a - b);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  let jitter = 0;
  for (let i = 1; i < ok.length; i++) jitter += Math.abs(ok[i] - ok[i - 1]);
  return {
    sent: samples.length,
    received: ok.length,
    lossPct: +((1 - ok.length / samples.length) * 100).toFixed(1),
    min: +sorted[0]?.toFixed(1),
    avg: ok.length ? +(ok.reduce((a, b) => a + b, 0) / ok.length).toFixed(1) : null,
    p50: +pct(0.5)?.toFixed(1),
    p95: +pct(0.95)?.toFixed(1),
    max: +sorted[sorted.length - 1]?.toFixed(1),
    jitter: ok.length > 1 ? +(jitter / (ok.length - 1)).toFixed(1) : 0,
  };
}

$('#nettest-run').addEventListener('click', async () => {
  const btn = $('#nettest-run');
  if (!S.authed) return toast('Connect first', 'error');
  btn.disabled = true;
  const out = $('#nettest-out');
  const bar = el('progress');
  bar.max = 50;
  bar.value = 0;
  out.prepend(bar);
  const samples = [];
  for (let i = 0; i < 50; i++) {
    samples.push(await pingOnce());
    bar.value = i + 1;
    await new Promise((r) => setTimeout(r, 60));
  }
  bar.remove();
  const label = $('#nettest-label').value.trim() || `Test ${new Date().toLocaleTimeString()}`;
  const result = { label, protocol: transport.codec.NAME, at: new Date().toISOString(), ...summarise(samples) };
  if (result.avg != null) S.lastRtt = result.avg;
  const all = store.get(KEY.netResults) || [];
  all.unshift(result);
  store.set(KEY.netResults, all.slice(0, 20));
  renderNetResults();
  btn.disabled = false;
});

function renderNetResults() {
  const out = $('#nettest-out');
  const all = store.get(KEY.netResults) || [];
  out.querySelectorAll('.result').forEach((n) => n.remove());
  for (const r of all.slice(0, 6)) {
    const box = el('div', 'result');
    box.append(el('strong', '', `${r.label} · ${r.protocol}`));
    box.append(el('div', '', `RTT avg ${r.avg ?? '–'} ms · p50 ${r.p50 ?? '–'} · p95 ${r.p95 ?? '–'} · min ${r.min ?? '–'} · max ${r.max ?? '–'}`));
    box.append(el('div', 'muted', `jitter ${r.jitter} ms · loss ${r.lossPct}% (${r.received}/${r.sent}) · ${new Date(r.at).toLocaleTimeString()}`));
    out.append(box);
  }
}

$('#logout-btn').addEventListener('click', () => {
  if (S.outbox.length && !confirm(`${S.outbox.length} message(s) are not sent yet. They will be sent the next time you log in. Log out?`)) return;
  transport.send({ type: 'LOGOUT' });
  store.del(KEY.session);
  S.token = null;
  S.authed = false;
  $('#settings-dialog').close();
  setTimeout(() => transport.stop(), 150);
  resetState();
  showLogin();
});

/* ───────────────────────────── boot ───────────────────────────── */

$('#server-host').textContent = location.host;
const protoRadio = document.querySelector(`#auth-form input[name=protocol][value=${transport.protocol}]`);
if (protoRadio) protoRadio.checked = true;
setAuthMode('login');

const saved = store.get(KEY.session);
if (saved?.token && saved.username) {
  // Show the app straight away (works offline); the socket resumes the session in the background.
  S.token = saved.token;
  S.me = { username: saved.username, displayName: saved.displayName || saved.username };
  loadOutbox(saved.username);
  showMain();
  render();
} else {
  showLogin();
}
transport.start();
