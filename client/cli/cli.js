#!/usr/bin/env node
/**
 * Terminal chat client: CBP binary protocol over a raw TCP socket.
 *
 *   npm run cli                          find the server by UDP broadcast
 *   npm run cli -- --host 192.168.1.20   connect to a known address
 *
 * It shows the transport layer with no WebSocket in between: a TCP socket,
 * our own length-prefixed framing (Deframer), discovery over UDP broadcast,
 * reconnect + SYNC after a lost connection, and an outbox with resends.
 */
import dgram from 'node:dgram';
import readline from 'node:readline';
import { parseArgs } from 'node:util';
import { NodeChatClient } from '../node-client.js';
import { newCid } from '../../shared/protocol.js';

const { values: args } = parseArgs({
  options: {
    host: { type: 'string' },
    port: { type: 'string', default: process.env.TCP_PORT || '5050' },
    'discovery-port': { type: 'string', default: process.env.DISCOVERY_PORT || '41234' },
    help: { type: 'boolean', short: 'h' },
  },
});
if (args.help) {
  console.log('usage: npm run cli -- [--host <ip>] [--port 5050] [--discovery-port 41234]');
  process.exit(0);
}

const C = { dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`, cyan: (s) => `\x1b[36m${s}\x1b[0m`, red: (s) => `\x1b[31m${s}\x1b[0m`, green: (s) => `\x1b[32m${s}\x1b[0m` };
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' });
const print = (line) => {
  readline.clearLine(process.stdout, 0);
  readline.cursorTo(process.stdout, 0);
  console.log(line);
  rl.prompt(true);
};
// Every typed line goes through one queue: answers to prompts (login) are taken
// from it in order, everything else is a chat command. No line is ever lost.
const pendingLines = [];
let waitingAsk = null;
const ask = (q) => {
  process.stdout.write(q);
  if (pendingLines.length) {
    const line = pendingLines.shift();
    process.stdout.write('\n');
    return Promise.resolve(line);
  }
  return new Promise((resolve) => { waitingAsk = resolve; });
};

/** Broadcast LANCHAT_DISCOVER and take the first answer. */
function discover(port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const timer = setTimeout(() => { sock.close(); resolve(null); }, timeoutMs);
    sock.on('message', (buf, rinfo) => {
      try {
        const info = JSON.parse(buf.toString());
        if (info.service !== 'lanchat') return;
        clearTimeout(timer);
        sock.close();
        resolve({ host: rinfo.address, ...info });
      } catch { /* not ours */ }
    });
    sock.on('error', () => { clearTimeout(timer); resolve(null); });
    sock.bind(() => {
      sock.setBroadcast(true);
      const msg = Buffer.from('LANCHAT_DISCOVER');
      sock.send(msg, port, '255.255.255.255');
      sock.send(msg, port, '127.0.0.1'); // also finds a server on this same machine
    });
  });
}

/* ───────────────────────── state ───────────────────────── */
let host = args.host;
let tcpPort = Number(args.port);
let client = null;
let token = null;
let me = null;
let lastSeq = 0;
let target = null; // 'u:bob' or 'g:3'
let attempt = 0;
let stopping = false;
const users = new Map();
const groups = new Map();
const outbox = new Map(); // cid -> {to, body}
const seen = new Set(); // "from|cid" — de-duplicate replays

const nameOf = (u) => (u === me ? 'you' : users.get(u)?.displayName || u);
const label = (to) => (to.startsWith('g:') ? `#${groups.get(Number(to.slice(2)))?.name ?? to}` : `@${to.slice(2)}`);

function showMessage(m, replay) {
  const key = `${m.from}|${m.cid}`;
  if (seen.has(key)) return;
  seen.add(key);
  if (m.seq > lastSeq) lastSeq = m.seq;
  const time = new Date(m.ts).toTimeString().slice(0, 5);
  const where = m.to.startsWith('g:') ? C.cyan(label(m.to)) + ' ' : m.from === me ? C.dim(`→ ${label(m.to)} `) : '';
  print(`${C.dim(time)} ${where}${C.bold(nameOf(m.from))}: ${m.body}${replay ? C.dim('  (synced)') : ''}`);
}

function attach(c) {
  let syncing = false;
  c.on('MSG', (m) => showMessage(m, syncing));
  c.on('ACK', (a) => outbox.delete(a.cid));
  c.on('PRESENCE', (p) => {
    const known = users.has(p.username);
    users.set(p.username, { username: p.username, displayName: p.displayName, online: p.online });
    if (p.username !== me) print(C.dim(`• ${p.displayName} is ${p.online ? 'online' : 'offline'}${known ? '' : ' (new user)'}`));
  });
  c.on('GROUP', ({ group }) => { groups.set(group.id, group); print(C.dim(`• you are in group #${group.name} (id ${group.id})`)); });
  c.on('ERROR', (e) => {
    if (e.cid) outbox.delete(e.cid);
    print(C.red(`! ${e.code}: ${e.message}`));
  });
  c.on('close', () => {
    if (stopping) return;
    const delay = Math.min(5000, 500 * 2 ** attempt++);
    print(C.red(`connection lost — reconnecting in ${(delay / 1000).toFixed(1)} s (${outbox.size} unsent)`));
    setTimeout(connectLoop, delay);
  });
  return { setSyncing: (v) => { syncing = v; } };
}

async function afterAuth(auth, hooks) {
  token = auth.token;
  me = auth.user.username;
  attempt = 0;
  users.clear();
  for (const u of auth.users) users.set(u.username, u);
  for (const g of auth.groups) groups.set(g.id, g);
  hooks.setSyncing(true);
  const before = lastSeq;
  const { messages } = await client.sync(lastSeq);
  hooks.setSyncing(false);
  if (before > 0 && messages.length) print(C.green(`synced ${messages.length} message(s) you missed`));
  for (const [cid, o] of outbox) client.send({ type: 'SEND', cid, to: o.to, body: o.body }); // resend unconfirmed
}

async function connectLoop() {
  if (!host) {
    print(C.dim('looking for a server on the LAN (UDP broadcast)…'));
    const found = await discover(Number(args['discovery-port']));
    if (!found) {
      print(C.red('no server answered. Start it with "npm start" or pass --host <laptop-ip>'));
      return setTimeout(connectLoop, 2000);
    }
    host = found.host;
    tcpPort = found.tcpPort;
    print(C.green(`found "${found.name}" at ${host}:${tcpPort}`));
  }
  client = new NodeChatClient({ host, tcpPort, transport: 'tcp-cbp' });
  client.on('socketError', () => {});
  try {
    await client.connect();
  } catch (err) {
    const delay = Math.min(5000, 500 * 2 ** attempt++);
    print(C.red(`cannot connect to ${host}:${tcpPort} (${err.code || err.message}); retry in ${(delay / 1000).toFixed(1)} s`));
    return setTimeout(connectLoop, delay);
  }
  const hooks = attach(client);
  if (token) {
    try {
      await afterAuth(await client.resume(token), hooks);
      return print(C.green(`reconnected as ${me}`));
    } catch {
      token = null;
    }
  }
  await loginFlow(hooks);
}

async function loginFlow(hooks) {
  for (;;) {
    const choice = (await ask('(l)ogin or (r)egister? ')).trim().toLowerCase();
    const username = (await ask('username: ')).trim().toLowerCase();
    const password = await ask('password: ');
    try {
      const auth = choice.startsWith('r')
        ? await client.register(username, password, (await ask('display name: ')).trim() || username)
        : await client.login(username, password);
      await afterAuth(auth, hooks);
      print(C.green(`signed in as ${auth.user.displayName} (@${me}). Type /help for commands.`));
      while (pendingLines.length) await handleCommand(pendingLines.shift());
      return;
    } catch (err) {
      print(C.red(err.message));
    }
  }
}

const HELP = `commands:
  /users              list users (● online)
  /groups             list your groups
  /to <user|#group>   choose who plain text goes to
  @user <text>        send one message to a user
  #group <text>       send one message to a group (name or id)
  /group <name> <user> [user…]   create a group
  /ping               measure round-trip time
  /quit               exit`;

function resolveTarget(word) {
  if (word.startsWith('#')) {
    const q = word.slice(1).toLowerCase();
    const g = [...groups.values()].find((x) => String(x.id) === q || x.name.toLowerCase() === q);
    return g ? `g:${g.id}` : null;
  }
  const u = word.replace(/^@/, '').toLowerCase();
  return users.has(u) ? `u:${u}` : null;
}

function sendTo(to, body) {
  const cid = newCid();
  outbox.set(cid, { to, body }); // kept until ACK, resent after reconnect
  if (client?.open && token) client.send({ type: 'SEND', cid, to, body });
  else print(C.dim('(offline — queued)'));
}

rl.on('line', (line) => {
  if (waitingAsk) { const r = waitingAsk; waitingAsk = null; return r(line); }
  if (!me) { pendingLines.push(line); return; } // typed before login finished
  handleCommand(line);
});

async function handleCommand(line) {
  const text = line.trim();
  if (!text) return rl.prompt();
  try {
    if (text === '/help') print(HELP);
    else if (text === '/quit') { stopping = true; await client?.close(); process.exit(0); }
    else if (text === '/users') print([...users.values()].filter((u) => u.username !== me).map((u) => `${u.online ? C.green('●') : C.dim('○')} ${u.displayName} (@${u.username})`).join('\n') || 'no other users');
    else if (text === '/groups') print([...groups.values()].map((g) => `#${g.name} (id ${g.id}): ${g.members.join(', ')}`).join('\n') || 'no groups');
    else if (text === '/ping') print(`RTT ${(await client.ping()).toFixed(2)} ms`);
    else if (text.startsWith('/to ')) {
      const t = resolveTarget(text.slice(4).trim());
      if (t) { target = t; print(`now talking to ${label(t)}`); } else print(C.red('unknown user/group'));
    } else if (text.startsWith('/group ')) {
      const [name, ...members] = text.slice(7).trim().split(/\s+/);
      if (!name || !members.length) print(C.red('usage: /group <name> <user> [user…]'));
      else client.send({ type: 'CREATE_GROUP', name, members });
    } else if (/^[@#]\S+\s/.test(text)) {
      const [word] = text.split(/\s/, 1);
      const t = resolveTarget(word);
      if (t) sendTo(t, text.slice(word.length).trim()); else print(C.red(`unknown ${word}`));
    } else if (text.startsWith('/')) print(C.red('unknown command, try /help'));
    else if (!target) print(C.red('choose a recipient first: /to @user  or  /to #group'));
    else sendTo(target, text);
  } catch (err) {
    print(C.red(err.message));
  }
  rl.prompt();
}
rl.on('close', () => {
  // stdin ended (Ctrl+D or end of a piped script): finish queued commands, then exit
  setTimeout(() => { stopping = true; (client ? client.close() : Promise.resolve()).finally(() => process.exit(0)); }, 1500);
});

// keep the TCP connection alive (the server closes sockets idle for 45 s)
setInterval(() => { if (client?.open && token) client.send({ type: 'PING', ts: Date.now() }); }, 15000).unref();

connectLoop();
