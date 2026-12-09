/**
 * Server dashboard: receives a metrics snapshot every second over
 * Server-Sent Events (/api/metrics/stream) and renders it.
 */
const $ = (s) => document.querySelector(s);
const el = (tag, text, cls) => {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
};
const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`);
const fmtDur = (s) => {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}h ${m}m` : m ? `${m}m ${sec}s` : `${sec}s`;
};
const n = (x) => Number(x).toLocaleString();

async function loadInfo() {
  try {
    const info = await (await fetch('/api/info')).json();
    $('#qr').src = `/api/qr.svg?url=${encodeURIComponent(info.joinUrl)}`;
    const ul = $('#urls');
    ul.replaceChildren();
    if (!info.urls.length) ul.append(el('li', 'No LAN address — join a Wi-Fi network'));
    for (const u of info.urls) {
      const li = el('li', u.url);
      li.append(' ', el('small', `(${u.iface})`));
      ul.append(li);
    }
  } catch {
    /* server down; SSE reconnect will retry */
  }
}

function card(k, v, s) {
  const c = el('div', undefined, 'card');
  c.append(el('div', k, 'k'), el('div', v, 'v'));
  if (s) c.append(el('div', s, 's'));
  return c;
}

function render(m) {
  $('#uptime').textContent = fmtDur(m.uptimeSec);
  const c = m.connections, r = m.rates, t = m.totals;
  $('#cards').replaceChildren(
    card('Active connections', n(c.active), `${c.authenticated} signed in · ${c.total} since start`),
    card('Online users', n(c.onlineUsers), `${m.storage.users} registered · ${m.storage.groups} groups`),
    card('Chat messages / s', r.chatMessagesPerSec, `10 s avg ${r.chatMessagesPerSec10s}`),
    card('Bytes in / s', fmtBytes(r.bytesInPerSec), `${r.framesInPerSec} frames/s`),
    card('Bytes out / s', fmtBytes(r.bytesOutPerSec), `${r.framesOutPerSec} frames/s`),
    card('Messages stored', n(m.storage.messages), `last seq ${m.storage.lastSeq}`),
    card('Avg RTT (heartbeat)', c.avgRttMs == null ? '–' : `${c.avgRttMs} ms`, 'WebSocket ping → pong'),
    card('Request handling', `${m.processing.avgMs} ms`, `p95 ${m.processing.p95Ms} ms · max ${m.processing.maxMs} ms`),
  );

  const tbody = $('#proto-table tbody');
  tbody.replaceChildren();
  for (const p of ['ws-json', 'ws-cbp', 'tcp-cbp']) {
    const tr = el('tr');
    const tag = el('span', p, `tag${p.startsWith('tcp') ? ' tcp' : ''}`);
    const td0 = el('td'); td0.append(tag);
    const pp = m.perProtocol;
    tr.append(td0,
      el('td', n(c.byProtocol[p])),
      el('td', `${n(pp.framesIn[p])} / ${n(pp.framesOut[p])}`),
      el('td', `${fmtBytes(pp.bytesIn[p])} / ${fmtBytes(pp.bytesOut[p])}`),
      el('td', pp.avgBytesPerFrameOut[p] == null ? '–' : `${pp.avgBytesPerFrameOut[p]} B`));
    tbody.append(tr);
  }

  const kv = [
    ['Delivered in real time', n(t.deliveries)],
    ['Duplicates suppressed (resends)', n(t.duplicatesSuppressed)],
    ['Sync requests / msgs replayed', `${n(t.syncRequests)} / ${n(t.syncMessages)}`],
    ['Decode errors (bad frames)', n(t.decodeErrors)],
    ['Rejected requests', n(t.requestErrors)],
    ['Disconnects (abnormal)', `${n(c.disconnects)} (${n(c.abnormalDisconnects)})`],
    ['Heartbeat timeouts', n(c.heartbeatTimeouts)],
    ['Server memory (RSS / heap)', `${m.process.rssMB} / ${m.process.heapUsedMB} MB`],
    ['Storage driver', m.storage.driver],
  ];
  $('#reliability').replaceChildren(...kv.flatMap(([k, v]) => [el('dt', k), el('dd', v)]));

  const ct = $('#conn-table tbody');
  ct.replaceChildren();
  if (!m.connectionList.length) {
    const td = el('td', 'No clients connected', 'empty');
    td.colSpan = 9;
    const tr = el('tr'); tr.append(td); ct.append(tr);
  }
  for (const x of m.connectionList) {
    const tr = el('tr');
    const td = el('td'); td.append(el('span', x.protocol, `tag${x.protocol.startsWith('tcp') ? ' tcp' : ''}`));
    tr.append(el('td', x.id), el('td', x.user ?? '(signing in)'), td, el('td', x.remoteAddress),
      el('td', x.rttMs == null ? '–' : `${x.rttMs} ms`), el('td', fmtDur(x.connectedSec)), el('td', fmtDur(x.idleSec)),
      el('td', `${n(x.framesIn)} / ${n(x.framesOut)}`), el('td', `${fmtBytes(x.bytesIn)} / ${fmtBytes(x.bytesOut)}`));
    ct.append(tr);
  }
  drawChart(m.history);
}

function drawChart(history) {
  const cv = $('#chart');
  const dpr = devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (cv.width !== w * dpr) { cv.width = w * dpr; cv.height = h * dpr; }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const css = getComputedStyle(document.documentElement);
  const pad = { l: 34, r: 34, t: 8, b: 18 };
  const data = history.slice(-60);
  const msgs = data.map((d) => d.chatMessages);
  const kb = data.map((d) => (d.bytesIn + d.bytesOut) / 1024);
  const maxM = Math.max(5, ...msgs), maxK = Math.max(1, ...kb);
  const x = (i) => pad.l + (i / 59) * (w - pad.l - pad.r);
  ctx.strokeStyle = css.getPropertyValue('--border');
  ctx.fillStyle = css.getPropertyValue('--muted');
  ctx.font = '11px system-ui';
  ctx.lineWidth = 1;
  for (let g = 0; g <= 4; g++) {
    const y = pad.t + (g / 4) * (h - pad.t - pad.b);
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
  }
  ctx.textAlign = 'right'; ctx.fillText(String(Math.round(maxM)), pad.l - 6, pad.t + 9);
  ctx.textAlign = 'left'; ctx.fillText(`${maxK.toFixed(1)}`, w - pad.r + 6, pad.t + 9);
  ctx.textAlign = 'center'; ctx.fillText('−60 s', pad.l, h - 4); ctx.fillText('now', w - pad.r, h - 4);
  const line = (vals, max, color) => {
    const off = 60 - vals.length;
    ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.beginPath();
    vals.forEach((v, i) => {
      const px = x(i + off), py = pad.t + (1 - v / max) * (h - pad.t - pad.b);
      i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
    });
    ctx.stroke();
  };
  line(msgs, maxM, css.getPropertyValue('--accent'));
  line(kb, maxK, css.getPropertyValue('--accent2'));
}

function connect() {
  const es = new EventSource('/api/metrics/stream');
  es.onopen = () => { $('#live').classList.add('on'); $('#live-text').textContent = 'live'; loadInfo(); };
  es.onerror = () => { $('#live').classList.remove('on'); $('#live-text').textContent = 'server unreachable, retrying…'; };
  es.onmessage = (e) => render(JSON.parse(e.data));
}

loadInfo();
fetch('/api/metrics').then((r) => r.json()).then(render).catch(() => {});
connect();
