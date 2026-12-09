/**
 * Stream de-framer for CBP over raw TCP.
 *
 * TCP is a byte stream, not a message stream: one read() can return half a
 * frame, exactly one frame, or several frames glued together. The CBP header
 * carries the payload length, so we buffer bytes until a whole frame
 * (12-byte header + length bytes) is available, then cut it out.
 *
 * (Over WebSocket this is not needed: WebSocket frames already carry their own
 * length, so each WS message is exactly one CBP frame.)
 */
import { HEADER_SIZE, parseHeader } from './binary-codec.js';

export class Deframer {
  constructor() {
    /** @type {Uint8Array} */
    this.buffer = new Uint8Array(0);
  }

  /**
   * Add received bytes and return every complete frame now available.
   * Throws a fatal ProtocolError if the stream is corrupt (bad magic, etc.).
   * @param {Uint8Array} chunk
   * @returns {Uint8Array[]} complete frames (header + payload), in order
   */
  push(chunk) {
    // Normalise Node Buffers to plain Uint8Array views so slice() below copies.
    chunk = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (this.buffer.length === 0) {
      this.buffer = chunk;
    } else {
      const merged = new Uint8Array(this.buffer.length + chunk.length);
      merged.set(this.buffer, 0);
      merged.set(chunk, this.buffer.length);
      this.buffer = merged;
    }

    const frames = [];
    let offset = 0;
    while (this.buffer.length - offset >= HEADER_SIZE) {
      const { length } = parseHeader(this.buffer.subarray(offset, offset + HEADER_SIZE));
      const total = HEADER_SIZE + length;
      if (this.buffer.length - offset < total) break; // wait for the rest of the frame
      // slice() copies, so the frame does not keep the big buffer alive
      frames.push(this.buffer.slice(offset, offset + total));
      offset += total;
    }
    this.buffer = offset === this.buffer.length ? new Uint8Array(0) : this.buffer.slice(offset);
    return frames;
  }

  /** Bytes received but not yet forming a complete frame. */
  get pending() {
    return this.buffer.length;
  }
}
