# 5-minute demo script

The demo **must finish within 5 minutes** and the system must be running **before** the TA arrives.
Each step below names the rubric item it proves. Rehearse it at least twice with a timer.

## Before the slot (T-15 min)

- [ ] Laptop on the demo network. Use a **hotspot** (laptop or phone) if campus Wi-Fi blocks device-to-device traffic. Test this on the day before.
- [ ] `npm start` running. Terminal visible, showing the LAN URL and QR code.
- [ ] `http://localhost:3000/dashboard` open on the laptop, next to the terminal.
- [ ] 4 phones charged, joined to the network, each **registered and logged in**:
      **A, B on JSON**, **C, D on CBP binary** (chosen on the login screen).
- [ ] Group "Networks Team" (A, B, C, D) **not** created yet: you will create it live.
- [ ] Physical copy of the design PDF ready to hand over.
- [ ] One extra browser tab on the laptop at `http://localhost:3000/` (logged out), for the persistence step.

## Run sheet

| Time | Who | Do | Say (rubric item) |
|---|---|---|---|
| 0:00 | M1 | Point at the terminal (LAN IP) and the dashboard: 4 active connections, each phone's IP, protocol, RTT. | "All clients connected over the LAN. The server binds 0.0.0.0, finds its LAN IP and shows a QR code. The dashboard shows each phone's address and heartbeat RTT." **(Network/Link: all clients connect)** |
| 0:30 | M1 | A → B "hi", B → A reply. C → D, D → C. | "Messages go both ways in real time, over separate TCP connections at the same time." **(Simultaneous connections, bi-directional)** |
| 1:00 | M4 | On A: new group → all members → send "group test". Everyone replies. Point at the dashboard msgs/s. | "Group chat is extra feature 2. The server fans each message out to every member's open connections." **(Additional feature: group chat)** |
| 1:40 | M3 | B: airplane mode **on**. A sends 3 messages to B. B types one message (🕓 appears). B: airplane mode **off**. Wait ~2-5 s without touching anything. | "B was offline. It reconnects on its own, sends SYNC with the last seq it saw, and the server replays what B missed: see the toast. B's queued message leaves the outbox and turns ✓." **(Instant sync on reconnect, no manual refresh)** |
| 2:30 | M3 | Point at B's log: 3 messages, each once. Point at dashboard "Duplicates suppressed" / "Sync msgs replayed". | "No loss: a message is in SQLite before the ACK and stays in the outbox until the ACK. No duplicates: each message has a client id (cid), and UNIQUE(sender, cid) turns a resend into a no-op." **(No loss, no duplication)** |
| 3:00 | M2 | Close C's browser completely (swipe the app away). A sends in the group. Point at the dashboard: C gone, others unaffected. | "Closing one socket only removes that connection. The heartbeat drops dead peers, and the others keep chatting." **(Graceful handling of closed sockets)** |
| 3:30 | M2 | D (CBP) and A (JSON) chat. On D: Settings → avg bytes per frame. Switch D to JSON live, send a message. Dashboard per-protocol table. | "Two application protocols: JSON text and our binary CBP with a 12-byte header and CRC-32. They are negotiated in the WebSocket handshake, and the server translates between them." **(≥2 application-layer protocols, encapsulation)** |
| 4:10 | M4 | Laptop tab: log in as B → B's full history appears. | "Extra feature 1: registration + SQLite. History is on the server, so any device gets all of it." **(Additional feature: persistence)** |
| 4:40 | M4 | Dashboard overview: connections, msgs/s, bytes/s, request handling time. | "Real-time server metrics for monitoring." **(Server metrics)** |
| 5:00 | — | Stop. Hand over the PDF. | |

**If something breaks:** do not debug live. Move to the next item and come back if time remains.
A phone that cannot connect usually means wrong network or client isolation: switch it to the hotspot.

Optional extra if time allows (it usually doesn't): `npm run cli` in a second terminal
shows a raw-TCP client finding the server by UDP broadcast and chatting with the phones.
