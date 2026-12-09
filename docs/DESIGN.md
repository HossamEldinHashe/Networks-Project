# LAN Chat: Design Document

**Team:** Member 1 (ID) · Member 2 (ID) · Member 3 (ID) · Member 4 (ID)  **TA:** ____  **Repo:** github.com/____/lan-chat

**System:** one laptop runs a Node.js server. Each phone is a client using a mobile web page. All devices share one Wi-Fi.
Server modules: `ws-gateway` + `tcp-gateway` (sockets) → `Connection` (per-socket codec and queue) → `ChatService` (logic) → `Storage` (SQLite).

## 1. Network & link layer
- **Binding:** the server listens on `0.0.0.0` (all interfaces), ports **3000/TCP** (HTTP + WebSocket), **5050/TCP** (raw CBP) and **41234/UDP** (discovery).
- **Addressing:** `lanAddresses()` lists the laptop's IPv4 addresses, private ranges first (192.168/16, 10/8, 172.16/12), and skips virtual adapters. The join URL is printed and shown as a **QR code** (terminal and dashboard).
- **Discovery:** the CLI broadcasts `LANCHAT_DISCOVER` to 255.255.255.255; the server replies by unicast with its ports. Browsers cannot send UDP, so phones use the QR code.
- **Same subnet → no routing/NAT:** phones ARP for the laptop's MAC, and the access point (AP) forwards the frames. Campus APs may use *client isolation*, which blocks this, so we demo on a **hotspot**.

## 2. Transport layer
- **TCP, not UDP:** chat needs complete, ordered delivery. WebSocket (HTTP `Upgrade` → `101`) gives browsers full-duplex, **message-framed** TCP.
- **Concurrency:** Node's event loop multiplexes all sockets (non-blocking I/O). Each socket gets its own `Connection` with a promise queue: its requests are processed in arrival order, while sockets stay independent of each other.
- **Raw TCP framing:** TCP is a byte stream, so the `Deframer` buffers bytes until `12 + length` (from the CBP header) are available. A bad magic/version/length means the stream is out of sync: that one socket is closed. `setNoDelay(true)` turns off Nagle's algorithm for low latency.
- **Dead peers:** the server sends a WebSocket ping every 15 s and terminates sockets that missed a pong (RTT is measured from the same ping). Raw TCP has a 45 s idle timeout. The browser sends a PING every 10 s and reconnects after 25 s of silence. Reconnect uses back-off 0.5 → 5 s, and fires at once on `online`/`focus`.
- **Closed sockets:** `removeConnection()` runs once per socket (clean 1000/1001 or abnormal 1006). It removes only that socket. Presence goes "offline" when the user's last device leaves. Exceptions are caught per request.
- **Reliability above TCP:** when a connection dies, TCP cannot tell the sender what arrived. So we added:
  - **No loss:** the client saves each message to an **outbox (localStorage) before sending**. The server **stores it in SQLite, then ACKs**. The client deletes the outbox copy only after the ACK, and resends on reconnect or after 8 s.
  - **No duplication:** each message has a client id `cid`. `UNIQUE(sender,cid)` makes a resend a no-op, and the server re-ACKs with the original seq. The client merges messages by `(sender,cid)`. At-least-once delivery + an idempotent receiver = effectively exactly-once.
  - **Instant offline sync:** the server gives each message a global `seq`. On every (re)connect the client sends `SYNC{since:lastSeq}` and receives what it missed, in pages of 500 (`more` flag). No refresh is needed.

## 3. Application layer: protocols
- **Logical messages, shared by both protocols:**
  - client → server: `REGISTER LOGIN RESUME SEND{cid,to,body} SYNC{since} PING CREATE_GROUP LOGOUT`
  - server → client: `AUTH_OK AUTH_ERR MSG{seq,cid,from,to,body,ts} ACK{cid,seq,ts} SYNC_END PONG PRESENCE GROUP ERROR`
  - addresses: `u:<user>` for direct messages (DM), `g:<id>` for groups.
- **Negotiation:** the client offers `chat.json.v1` or `chat.cbp.v1` in `Sec-WebSocket-Protocol`, and the server picks the codec for that connection. The service works on logical messages, so **JSON and CBP clients chat with each other**.
- **Protocol 1, `chat.json.v1`:** one JSON object per WebSocket text frame: `{"t":"SEND","cid":"…","to":"u:bob","body":"hi"}`. It is human-readable and native in browsers, but repeats key names in every message.
- **Protocol 2, `chat.cbp.v1` (our Compact Binary Protocol):** used on WebSocket binary frames and on raw TCP.

| Bytes | 0 | 1 | 2 | 3 | 4–7 | 8–11 | 12… |
|---|---|---|---|---|---|---|---|
| Field | magic `0xCB` | version | type code | flags | payload length (u32) | CRC-32 of payload | TLV payload |

  - **Payload:** `u16 count`, then for each field `u8 fieldId · u8 tag · value`. Tags: STR (u16 length + UTF-8), U32, F64, BOOL, LIST, OBJ, NULL. All integers are big-endian.
  - **Size:** field names become 1-byte ids. **Integrity:** the CRC-32 detects corrupted payloads; magic + version detect an out-of-sync stream.
- **Encapsulation checks:** every decoded message is validated (types, required fields, lengths, membership). Bad input → `ERROR{code}`, and the connection survives. Tests cover every message type round trip, bit flips, truncation and split TCP chunks.
- **Other protocols:** HTTP (app files, `/api/metrics` REST), Server-Sent Events (dashboard metrics every 1 s), and a UDP text protocol for discovery.

## 4. Additional functionality
- **(1) Registration + persistent database.** SQLite tables `users` (scrypt hash + per-user salt), `sessions` (256-bit token), `chat_groups`, `group_members`, `messages` (seq, cid, sender, recipient, body, ts). The token lets a reloaded or reconnected page `RESUME` without a password. Logging in on any device and syncing from seq 0 retrieves the **full history**. All queries are prepared statements.
- **(2) Group chat.** `CREATE_GROUP` is stored in one transaction, and `GROUP` is pushed to every member's devices. A `g:<id>` message is stored once and **fanned out** to all members' connections. Non-members get `NOT_A_MEMBER`. SYNC includes group messages.
- **Also:** multi-device sessions, presence, the 🕓/✓ delivery status, live protocol switching, and an in-app RTT test. The dashboard shows connections, per-second byte/frame rates, per-protocol bytes, duplicates suppressed, sync replays, decode errors, abnormal disconnects, handling time (p95) and per-client RTT.

## 5. Testing
- `npm test` runs **33 automated tests**: codecs, CRC, de-framing, auth, all 9 sender/receiver transport pairs, 30 concurrent clients, offline sync, retransmission de-duplication, 500-message no-loss, abrupt disconnects, corrupt streams, groups, persistence across a server restart, and sync paging.
- A headless-browser test drives 3 mobile clients through DM, offline + outbox, protocol switching, groups and reload.

## 6. Performance evaluation
Method: `npm run bench` (Node 22, 2-core Xeon, **loopback**, so this is the software cost only). Sender and receiver share one clock. Latency = time from SEND until the recipient receives the MSG. ms = milliseconds.

**(a) Protocol comparison: bytes per message (application payload only)**

| Message | JSON | CBP | Saving |
|---|---|---|---|
| SEND, 5-char body | 85 B | 72 B | 15% |
| MSG, 50-char body | 175 B | 142 B | 19% |
| ACK / PING | 87 / 31 B | 70 / 24 B | 20% / 23% |
| AUTH_OK (4 users, 1 group) | 499 B | 281 B | 44% |
| SEND, 500-char body | 580 B | 567 B | 2% |

- CBP saves the most on small, structured messages, where key names dominate. Long text bodies cost the same in both.
- CPU per message: JSON encode 0.53 µs, decode 0.45 µs; CBP encode 1.27 µs, decode 0.83 µs. Both are tiny next to Wi-Fi delays of several ms.

**(b) Latency and throughput per transport (1000 messages, 5000-message burst)**

| Transport | mean | p50 | p95 | p99 | Burst throughput |
|---|---|---|---|---|---|
| WebSocket + JSON | 0.094 ms | 0.064 ms | 0.155 ms | 0.80 ms | 24.3k msg/s |
| WebSocket + CBP | 0.077 ms | 0.054 ms | 0.127 ms | 0.71 ms | 23.7k msg/s |
| Raw TCP + CBP | 0.062 ms | 0.043 ms | 0.096 ms | 0.37 ms | 20.8k msg/s |

- All three are within ~0.03 ms of each other. Raw TCP is lowest because it has no WebSocket framing or masking. At this scale the differences are close to run-to-run noise.

**(c) Scalability: N clients, each sending 1 message every 50 ms to random peers**

| Clients | 2 | 10 | 50 | 100 | 200 |
|---|---|---|---|---|---|
| Offered load (msg/s) | 40 | 200 | 1000 | 2000 | 4000 |
| Mean latency (ms) | 0.22 | 0.21 | 0.32 | 0.55 | 1.06 |
| p95 latency (ms) | 0.35 | 0.35 | 0.67 | 1.10 | 3.70 |

- Every message was delivered at every N. Latency grows gently because one event loop serialises the work, while server handling time stays about 0.05 ms per request.

**(d) Additional-feature comparison: group fan-out vs DM (time until the last member has the message)**

| Recipients | DM (1) | 2 | 5 | 10 | 25 | 50 |
|---|---|---|---|---|---|---|
| Mean latency (ms) | 0.06 | 0.11 | 0.12 | 0.14 | 0.39 | 0.67 |

- Cost grows linearly with group size: one encode + one socket write per member. Storage happens once per message.
- **Persistence:** a full history sync of 5000 messages takes 32 ms (874 KB JSON / 712 KB CBP). An incremental sync of 10 missed messages takes 0.2 ms (1.8 KB / 1.5 KB). That is why clients sync `since: lastSeq`.

**(e) Network conditions: in-app Network test (50 PINGs, phone ↔ laptop over Wi-Fi)**

| Position | Protocol | RTT avg | p95 | jitter | loss |
|---|---|---|---|---|---|
| Near AP (~1 m) | JSON | ___ ms | ___ ms | ___ ms | ___ % |
| Far from AP (other room) | JSON | ___ ms | ___ ms | ___ ms | ___ % |

- Over Wi-Fi the radio dominates: the RTT is milliseconds, compared with our software cost of ~0.1 ms. Distance lowers the signal level, so the data rate drops and retransmissions increase. That raises the RTT and jitter, and may cause loss.

## 7. Limitations and next steps
- **No TLS on the LAN:** traffic can be sniffed by anyone on the same Wi-Fi. HTTPS + WSS would also unlock WebCrypto for end-to-end encryption.
- **One server = single point of failure.** Clients survive server restarts through outbox + sync, but nothing works while it is down.
- **Sessions never expire, and there is no rate limiting.** Acceptable for a closed demo network; needed before real use.
