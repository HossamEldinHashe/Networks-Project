# Oral defense preparation

The TA can ask **any** member about **any** part of the system, with **1 minute per answer**.
A member can lose up to 100% of their project grade for not answering coherently.
Every member should be able to answer every question below, and to open the file it points to.
Practise out loud with a timer.

---

## A. Network & link layer

**Q: How do the phones find and reach the server?**
The server listens on `0.0.0.0` (every interface), port 3000. `lanAddresses()` in `server/discovery.js` reads the
laptop's IPv4 addresses and ranks private ranges first (192.168/16, 10/8, 172.16/12). The server prints that URL and
shows it as a QR code (terminal + dashboard). The CLI client uses **UDP broadcast** instead: it sends
`LANCHAT_DISCOVER` to 255.255.255.255:41234, and the server answers by unicast with its ports.

**Q: Why can't the phone use `localhost`?** On the phone, `localhost` (127.0.0.1) is the phone itself. The phone needs
the laptop's address on the shared subnet.

**Q: Why does it sometimes fail on campus Wi-Fi?** Enterprise access points often enable *client isolation*: the AP
refuses to forward frames between two wireless clients, so phone → laptop traffic is dropped at layer 2.
A hotspot (laptop or phone) has no isolation.

**Q: What happens at layer 2 when a phone sends to the laptop?** The phone knows the laptop's IP is on its own subnet
(same network prefix after applying the netmask). So it ARPs for the laptop's MAC address and sends the frame through
the AP, which forwards it to the laptop's MAC. No router or NAT is involved, because the traffic stays inside the LAN.

**Q: Why can't browsers use your UDP discovery?** Browsers cannot open raw UDP or TCP sockets, only HTTP/WebSocket
(and WebRTC). That's why phones use the QR code and only the Node CLI uses broadcast discovery.

**Q: What is a broadcast address?** The address with all host bits set (e.g. 192.168.1.255 for /24), or the limited
broadcast 255.255.255.255. Every host on the link receives it, and routers do not forward it.

## B. Transport layer

**Q: TCP or UDP, and why?** TCP. Chat needs every message, in order, exactly once. TCP gives a reliable, ordered byte
stream (sequence numbers, ACKs, retransmission, flow and congestion control). UDP would force us to rebuild all of that.

**Q: What is a WebSocket, at the transport level?** A TCP connection that starts as an HTTP/1.1 request with
`Upgrade: websocket`. After the `101 Switching Protocols` reply, both sides exchange framed messages in both directions
on the same TCP socket. Each frame has a small header (2–14 bytes) carrying its length, so WebSocket preserves message
boundaries.

**Q: How do you handle many clients at once?** Node's event loop multiplexes sockets with non-blocking I/O (epoll/kqueue/IOCP).
Each socket becomes a `Connection` object (`server/connection.js`). Each connection has its own promise queue, so its
requests are processed in arrival order, while different connections stay independent. Tested with 200 concurrent clients.

**Q: Why do you need framing on raw TCP but not on WebSocket?** TCP is a byte stream: one `read` can return half a
message or three glued together. CBP's header carries the payload length, so `shared/framer.js` buffers bytes until
`12 + length` are available, then cuts the frame. WebSocket already does that for us.

**Q: What does `setNoDelay(true)` do?** It disables Nagle's algorithm. Nagle holds back small segments while earlier
data is unacknowledged, which adds latency to short chat messages.

**Q: TCP is already reliable. Why do you have your own ACKs?** TCP's reliability stops when the connection dies. If Wi-Fi drops,
bytes sitting in the socket buffer are lost, and the sender doesn't know whether the server received them. Our
application ACK means "stored in the database". The client keeps the message in its outbox until that ACK, and resends it after
reconnecting.

**Q: How do you detect a phone that vanished (Wi-Fi off) without closing the socket?** No FIN is ever sent, so the
server would wait forever: a half-open connection. The server sends a WebSocket ping every 15 s and terminates clients that
missed the previous pong (`ws-gateway.js`). Raw TCP clients must send something every 45 s (`socket.setTimeout`). The
browser also sends app-level PINGs every 10 s and reconnects if it hears nothing for 25 s.

**Q: What close codes do you see?** 1000 normal, 1001 going away (tab closed / server shutdown), 1006 abnormal (no
close frame, i.e. the connection simply died). We count abnormal ones separately on the dashboard.

## C. Reliability: sync, no loss, no duplication

**Q: How does offline sync work?** The server gives every stored message a global, increasing `seq` (SQLite
`AUTOINCREMENT`). The client remembers the highest seq it has received (`lastSeq`). After every (re)connect it sends
`SYNC{since: lastSeq}`. The server returns, in order, every message after that seq which the user may see (sent by them, to
them, or to one of their groups), in pages of 500 with a `more` flag. No refresh needed: the client reconnects on its own
(exponential back-off, plus at once on the `online`/`focus`/`visibilitychange` events).

**Q: Prove there is no message loss.**
1. The client writes the message to its **outbox in localStorage before sending**.
2. The server **inserts it into SQLite, then ACKs**.
3. The client removes it from the outbox **only on ACK**. Unacked messages are resent after reconnect, and after 8 s.
4. Recipients that were offline get it by **SYNC**.
Any crash point is covered: before storage → the client resends. After storage but before the ACK → resend → de-duplicated.
Test: `no loss: 500 messages sent back-to-back all arrive, in order`.

**Q: Prove there is no duplication.** Each message has a client-generated `cid`, and the table has `UNIQUE(sender, cid)`.
A resend hits `ON CONFLICT DO NOTHING`, and the server re-ACKs with the **original** seq without delivering again. The client
also identifies messages by `(sender, cid)` and merges instead of adding (`upsertMessage` in `app.js`).
This is *at-least-once delivery + idempotent receiver = effectively exactly-once*.

**Q: Why does the server assign seq and timestamps, not the client?** Phone clocks differ, and two phones can't agree on
an order. One authority (the server) gives a single total order and consistent times.

**Q: What if the same user is on two devices?** `byUser` maps username → set of connections. A message is pushed to
all of the recipient's devices and to the sender's *other* devices. Presence goes "offline" only when the last device leaves.

## D. Application layer protocols

**Q: What are your two protocols?**
- `chat.json.v1`: one JSON object per WebSocket text frame, `{"t": type, ...fields}`. Readable, easy to debug, larger.
- `chat.cbp.v1`: our Compact Binary Protocol. 12-byte header: magic `0xCB`, version, type code, flags,
  u32 payload length, u32 CRC-32. The payload is a TLV field list where field names become 1-byte ids. Big-endian.

**Q: How does the server know which protocol a client speaks?** WebSocket sub-protocol negotiation: the client lists
`chat.cbp.v1` (or `chat.json.v1`) in `Sec-WebSocket-Protocol`, and the server echoes the one it accepts (`handleProtocols`).
That choice picks the codec for the connection. Raw TCP on port 5050 always uses CBP.

**Q: Can a JSON client talk to a CBP client?** Yes. Codecs only convert bytes ↔ a logical message object. The chat
service works on logical messages, and each connection encodes outgoing messages with its own codec.

**Q: Why a CRC if TCP has a checksum?** TCP's 16-bit ones'-complement checksum is weak: for example, it cannot see two
16-bit words swapped. It also only protects bytes while they are inside TCP, so corruption in our own buffers or a bug
in our encoder gets past it. The CRC-32 is computed over the whole payload by our sender and checked by our receiver,
so it catches all of these and much more of random corruption. (Ethernet/Wi-Fi also use a CRC-32, but per hop.) The magic byte + version
detect a desynchronised stream (e.g. someone sending HTTP to the TCP port). That is fatal on TCP because the next frame
boundary is lost, so we close that one connection.

**Q: What happens on a malformed message?** The decoder throws `ProtocolError`, and the server answers `ERROR{BAD_FRAME}` and
keeps the connection (the WebSocket boundary is intact). A decodable message is then checked against `CLIENT_SCHEMAS`
(types, required fields) and the business rules (lengths, membership). Nothing malformed can crash the server.

**Q: Which other protocols do you use?** HTTP (serving the app, `/api/metrics` REST), Server-Sent Events (one-way
metrics push to the dashboard every second), and a tiny text-over-UDP discovery protocol.

**Q: JSON vs CBP: results?** CBP is 10–23% smaller for chat messages and 44% smaller for `AUTH_OK` (the repeated key
names are gone). The gain shrinks for long bodies, because the text dominates. The CPU cost is about 1 µs per message for
either, negligible next to Wi-Fi latency (milliseconds). JSON.stringify is native C++, while our encoder is JavaScript
(we sped it up 9× with a reusable buffer and an inline UTF-8 writer).

## E. Additional features

**Registration + persistence.** SQLite tables: `users` (scrypt hash + per-user salt, never the password),
`sessions` (random 256-bit token), `chat_groups`, `group_members`, `messages`. Logging in on any device and syncing
from seq 0 retrieves the full history. All queries are prepared statements, so SQL injection is impossible.
**Why scrypt?** It is slow and memory-hard, so brute-forcing a stolen database is expensive. **Why a salt?** Equal
passwords get different hashes, which defeats precomputed tables.

**Group chat.** `CREATE_GROUP{name, members}` → stored transactionally → `GROUP` pushed to every member's devices.
A group message is addressed `g:<id>`. The server checks membership, stores the message once, and fans it out to all
members' connections. Sync includes group messages via `recipient IN (groups of user)`. Non-members get `NOT_A_MEMBER`.
**Comparison:** time until the last of N members has the message: 0.06 ms DM → 0.67 ms for 50 members (loopback),
which grows linearly because the fan-out loop does one encode and one write per connection.

## F. Metrics & performance

**Q: What metrics does the server expose?** Active connections (per protocol), online users, frames and bytes in/out per
second (1 s and 10 s windows), totals per protocol, messages stored, deliveries, duplicates suppressed, sync replays,
decode errors, abnormal disconnects, heartbeat timeouts, request handling time (avg/p95/max), per-connection RTT from
the ping/pong. It is computed in `server/metrics.js` with a once-per-second snapshot, so rates are just differences.

**Q: How did you measure latency?** `bench/bench.js` runs sender and receiver in one process (same clock). It sends,
waits until the receiver gets it, and repeats 1000 times, reporting mean/p50/p95/p99. In the app, *Network test* sends
50 PINGs and measures RTT with `performance.now()`: we ran it near and far from the access point.

**Q: Why are loopback latencies so small?** Loopback skips the radio, so it isolates our software cost (~0.05–0.1 ms).
Over Wi-Fi the RTT is dominated by the radio: channel contention, retransmissions, power-save wake-ups on phones.

## G. Security & robustness quick answers
- XSS: messages are rendered with `textContent`, never `innerHTML`.
- Size limits: 2000-character body, 256 KB frame (`maxPayload`, and the CBP length check before buffering).
- Path traversal on the static server is refused (`safeJoin`).
- Not done (and why): TLS. That is out of scope on an isolated LAN. Browsers would also require a trusted certificate.
  With HTTPS we would also get WebCrypto for end-to-end encryption.

## Code map: "show me where…"
| Topic | File · function |
|---|---|
| LAN IP / QR / UDP discovery | `server/discovery.js`, `server/index.js` |
| WebSocket accept, sub-protocol, heartbeat | `server/ws-gateway.js` |
| Raw TCP accept, framing, Nagle | `server/tcp-gateway.js`, `shared/framer.js` |
| Message validation | `shared/protocol.js · validateClientMessage` |
| JSON / CBP codecs | `shared/json-codec.js`, `shared/binary-codec.js` |
| Store → ACK → deliver | `server/chat-service.js · onSend, deliver` |
| Offline sync | `chat-service.js · onSync`, `storage.js · messagesSince`, `app.js · onAuthOk/onSyncEnd` |
| De-duplication | `storage.js · insertMessage (UNIQUE(sender,cid))`, `app.js · upsertMessage` |
| Outbox / resend | `client/web/app.js · sendText, flushOutbox, onAck` |
| Reconnect / back-off | `client/web/transport.js · scheduleReconnect, kick` |
| Closed sockets | `chat-service.js · removeConnection/detach`, `'close'` handlers in both gateways |
| Metrics | `server/metrics.js`, `/api/metrics`, `client/web/dashboard.js` |
| Groups | `chat-service.js · onCreateGroup`, `storage.js · createGroup` |
