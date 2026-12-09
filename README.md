# LAN Chat — real-time messaging over a local network

One laptop runs the server; every team member's phone is a client, using a
mobile web page (nothing to install). Everything runs on the same Wi-Fi, with
no internet access needed.

| Layer | What we built |
|---|---|
| Network / link | Server listens on every interface (`0.0.0.0`) and finds its own LAN IP. Phones join by QR code. The CLI finds the server by **UDP broadcast** discovery. |
| Transport | TCP sockets: WebSocket on port 3000 (phones) and **raw TCP on port 5050** (CLI). Heartbeats find dead peers. On top of TCP we add an application-level reliability layer (ACK + outbox + seq-based sync + cid de-duplication). |
| Application | **Protocol 1 `chat.json.v1`**: JSON text frames. **Protocol 2 `chat.cbp.v1`**: our own binary protocol (12-byte header, CRC-32, TLV fields). The protocol is chosen per connection in the WebSocket handshake. HTTP, SSE (live metrics) and a UDP discovery protocol do the supporting jobs. |
| Extra features | **(1) User registration + persistent SQLite storage** (full history on any device). **(2) Group chat.** |

The design document is [`docs/DESIGN.md`](docs/DESIGN.md) (printable PDF: [`docs/Design_Document.pdf`](docs/Design_Document.pdf)).

---

## 1. Run it

**Requirements:** Node.js **22 LTS** (recommended) or 20+. Download it from nodejs.org.

```bash
npm install
npm start
```

The terminal prints the address to open on the phones, for example
`http://192.168.1.23:3000/`, plus a QR code. **Phones must be on the same
Wi-Fi as the laptop.**

| URL | What |
|---|---|
| `http://<laptop-ip>:3000/` | chat app (open on each phone) |
| `http://localhost:3000/dashboard` | live server metrics + QR code (keep it open on the laptop during the demo) |
| `http://localhost:3000/api/metrics` | the same metrics as JSON |

Other commands:

```bash
npm run cli                    # terminal client over raw TCP + CBP (finds the server via UDP broadcast)
npm run cli -- --host 192.168.1.23
npm test                       # 33 automated tests: protocols, sync, loss, duplication, groups, persistence
npm run bench                  # performance benchmarks -> bench/RESULTS.md
npm run bench -- --host <laptop-ip>   # same, from a 2nd computer over Wi-Fi (real network)
npm run reset-db               # delete all users/messages (fresh demo)
```

Settings come from environment variables: `HTTP_PORT` (3000), `TCP_PORT` (5050), `DISCOVERY_PORT` (41234),
`DB_PATH` (`data/chat.db`), `HEARTBEAT_MS` (15000), `LOG_LEVEL` (info).
macOS/Linux: `HTTP_PORT=8080 npm start` · Windows PowerShell: `$env:HTTP_PORT=8080; npm start`.

### Troubleshooting (read before the demo)

| Symptom | Fix |
|---|---|
| Phone cannot open the page | Use the laptop's **LAN IP**, not `localhost`. Phone and laptop must be on the same network. |
| Still cannot connect on campus Wi-Fi | Many campus/enterprise networks enable **client isolation**: devices cannot reach each other. **Use a hotspot instead**: the laptop's own hotspot (Windows: Settings → Mobile hotspot; the laptop is then usually `192.168.137.1`) or one teammate's phone hotspot. |
| Windows: works on the laptop, not on phones | Allow Node.js through the firewall on **Private** networks (the prompt on first start, or Windows Defender Firewall → Allow an app), and set the Wi-Fi profile to *Private*. |
| macOS: "accept incoming connections?" | Click **Allow**. |
| `Port 3000 is already in use` | Another server is running. Close it, or start with a different `HTTP_PORT`. |
| `No SQLite driver available` | You are on Node < 22.13 and `better-sqlite3` did not install. Install Node 22 LTS, or run `npm install better-sqlite3`. |
| Need a clean slate | `npm run reset-db`, then restart the server. Phones are sent back to the login screen automatically. |

---

## 2. Using the app

1. **Register** on each phone (username, display name, password). Pick the protocol, **JSON** or **CBP binary**, on the login screen.
2. Tap a person to open your private chat log with them. Each person and each group has its own log.
3. **New group:** the people icon at the top → name + members.
4. **Settings (gear icon):**
   - switch protocol live (reconnects, then syncs);
   - per-connection byte/frame counters;
   - **Network test** (50 PINGs → RTT avg/p50/p95/jitter/loss), to measure "near vs far from the access point".
5. Message status: 🕓 *waiting for server* (in the outbox) → ✓ *stored on server* (ACK received, with its `seq`).

### Demo of offline sync (rubric item)
Put Phone B in airplane mode, send messages from Phone A, then turn Wi-Fi back on.
B reconnects by itself (back-off ≤ 5 s, or at once when the page regains focus or
network). It sends `SYNC{since: lastSeq}` and shows a "Synced N messages you
missed" toast, with no manual refresh. Messages typed on B while offline show 🕓
and are sent automatically after the reconnect.

---

## 3. Repository layout

```
server/
  index.js          entry point: start, print LAN URLs + QR, graceful shutdown (Ctrl+C)
  app.js            wires the components together (also used by tests/benchmarks)
  config.js         ports, DB path, heartbeat interval (env overridable)
  http.js           static files, /api/info, /api/metrics, SSE stream, QR code
  ws-gateway.js     WebSocket server: sub-protocol negotiation, heartbeat/RTT
  tcp-gateway.js    raw TCP server: stream de-framing, Nagle off, idle timeout
  connection.js     transport-independent connection object (per-connection queue, counters)
  chat-service.js   business logic: auth, send/ACK/deliver, sync, groups, presence
  storage.js        SQLite schema + queries (better-sqlite3 or built-in node:sqlite)
  auth.js           scrypt password hashing, session tokens
  metrics.js        counters, per-second rates, processing-time percentiles
  discovery.js      LAN address detection, UDP discovery responder
shared/             runs in BOTH browser and Node
  protocol.js       message types, limits, validation, error codes
  json-codec.js     Protocol 1 (JSON)
  binary-codec.js   Protocol 2 (CBP binary)
  framer.js         TCP stream de-framer for CBP
  crc32.js          CRC-32 checksum
client/
  web/              phone UI (index.html, app.js, transport.js, app.css) + dashboard
  cli/cli.js        terminal client (raw TCP + UDP discovery)
  node-client.js    Node client library used by CLI, tests and benchmarks
test/               node:test suites (codec + end-to-end server tests)
bench/              benchmark script and the latest results
docs/               design document (MD + PDF), demo script, oral-defense guide, team plan
```

## 4. Wire protocols (summary)

**Protocol 1, `chat.json.v1`:** one JSON object per WebSocket text frame:
`{"t":"SEND","cid":"9f1c…","to":"u:bob","body":"hi"}`.

**Protocol 2, `chat.cbp.v1` (Compact Binary Protocol):**

```
 0      1      2      3      4                8                12
+------+------+------+------+----------------+----------------+-------------------+
| 0xCB | ver  | type | flags| payload length | CRC-32(payload)| payload (TLV)...  |
+------+------+------+------+----------------+----------------+-------------------+
payload = u16 fieldCount, then per field: u8 fieldId | u8 tag | value
tags: 1 STR(u16 len+UTF-8) 2 U32 3 F64 4 BOOL 5 LIST 6 OBJ 7 NULL   (big-endian)
```

Over WebSocket, one WS binary frame carries one CBP frame. Over raw TCP, the
length field is what lets the receiver cut the byte stream back into frames.

Message types: `REGISTER LOGIN RESUME SEND SYNC PING CREATE_GROUP LOGOUT` (client → server),
`AUTH_OK AUTH_ERR MSG ACK SYNC_END PONG PRESENCE GROUP ERROR` (server → client).
The full field list is in `shared/protocol.js`.
