# Team plan: ownership, commits, preparation

The grading checks that **every member contributed meaningful commits** (none or suspiciously few = 50–100% deduction)
and that **every member can explain any part** in the oral defense. So split ownership by area:
- each member commits their own area **from their own GitHub account**, in several real commits;
- everyone still studies the whole system.

| Member | Area (rubric layer) | Owns these files | Must be able to demo/explain |
|---|---|---|---|
| **M1: Network & transport** | Network/Link + Transport | `server/ws-gateway.js`, `server/tcp-gateway.js`, `server/discovery.js`, `shared/framer.js`, `client/web/transport.js`, `client/cli/cli.js` | LAN IP & QR, UDP discovery, WebSocket upgrade, heartbeat & half-open sockets, framing on TCP, Nagle, reconnect back-off |
| **M2: Application protocols** | Application layer (2 protocols) | `shared/protocol.js`, `shared/json-codec.js`, `shared/binary-codec.js`, `shared/crc32.js`, `shared/codecs.js`, `test/codec.test.js` | CBP header byte by byte, TLV, CRC, sub-protocol negotiation, JSON vs CBP sizes, malformed-frame handling |
| **M3: Reliability & server logic** | Sync / no loss / no dup + extra feature 1 | `server/chat-service.js`, `server/connection.js`, `server/storage.js`, `server/auth.js`, `test/server.test.js` | seq/cid/ACK/outbox, SYNC paging, UNIQUE(sender,cid), scrypt, schema, multi-device, closed-socket cleanup |
| **M4: UI, metrics, groups, report** | UI + metrics + extra feature 2 + PDF | `client/web/app.js`, `index.html`, `app.css`, `dashboard.*`, `server/metrics.js`, `server/http.js`, `bench/bench.js`, `docs/*` | UI flows, distinct chat logs, outbox UI, metrics & SSE, group fan-out, benchmark method & results |

## Commit plan

1. One member creates the GitHub repo and adds the other three as collaborators.
2. Each member commits **their own files** from their own machine and account, in small, descriptive commits
   (for example "binary codec: add CRC-32 check and header validation"). Don't push the whole project in one commit from one account.
3. Read your files line by line before committing them. If something is unclear, change it until you understand it:
   rename, add a comment, simplify. Those are genuine contributions, and they are exactly what the oral defense tests.
4. Everyone runs `npm test` before pushing. All tests must stay green.

## Each member must also do (to share the testing work)
- Run the **Network test** (Settings) near the access point and far from it (e.g. another room), on JSON and on CBP,
  and put the numbers in the report table (`docs/DESIGN.md` §6, *Network conditions*).
- Rehearse the 5-minute demo (`docs/DEMO_SCRIPT.md`) at least twice with a timer.
- Answer every question in `docs/ORAL_DEFENSE.md` out loud in under a minute, including the ones outside your area.
