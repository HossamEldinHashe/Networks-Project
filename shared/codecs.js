/**
 * Registry of the application-layer protocols.
 * The key is the WebSocket sub-protocol name negotiated in the handshake
 * (Sec-WebSocket-Protocol header), so the server knows which codec to use.
 */
import * as json from './json-codec.js';
import * as cbp from './binary-codec.js';

export const CODECS = Object.freeze({
  [json.NAME]: json, // "chat.json.v1"
  [cbp.NAME]: cbp, // "chat.cbp.v1"
});

/** Short names used in the UI, CLI flags and metrics. */
export const SHORT = Object.freeze({ json: json.NAME, cbp: cbp.NAME });

export { json, cbp };
