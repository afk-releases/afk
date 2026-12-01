/**
 * How a hub's server and a shell pod's agent talk (AFK-1124, ADR 0083): over
 * the stdin and stdout of a Kubernetes exec, which is one byte stream each
 * way, so each message is a frame of its own. A frame is one type byte, a
 * four-byte big-endian length and the payload: `J` carries a JSON message (a
 * request, a reply, the shells' list, `replayed`, `exit`, a resize), and `D`
 * carries a shell's bytes, or a git bundle's, unchanged.
 *
 * Shared by both ends, so it imports nothing but Node's own Buffer.
 */

export const JSON_FRAME = 0x4a;
export const DATA_FRAME = 0x44;

/**
 * The most one frame carries (AFK-8997), and so a length past it is a stream
 * out of step, not a frame: `dataFrame` cuts bytes into frames of at most
 * this, a bundle's file streams in frames of it (AFK-7572), and `jsonFrame`
 * refuses a message past it at the writer, where it is said, rather than
 * leaving the reader to find the stream out of step. A JSON message here is
 * a request, a reply or a list of a pod's shells: kilobytes.
 */
export const MAX_FRAME = 1 << 20;

export type Frame = { kind: "json"; message: Record<string, unknown> } | { kind: "data"; data: Buffer };

export function jsonFrame(message: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  if (payload.length > MAX_FRAME) throw new Error(`a message of ${payload.length} bytes is past the ${MAX_FRAME} a frame carries`);
  return frame(JSON_FRAME, payload);
}

/** Bytes as data frames, one for each {@link MAX_FRAME} of them, so any length goes. */
export function dataFrame(data: Buffer): Buffer {
  if (data.length <= MAX_FRAME) return frame(DATA_FRAME, data);
  const frames: Buffer[] = [];
  for (let at = 0; at < data.length; at += MAX_FRAME) frames.push(frame(DATA_FRAME, data.subarray(at, at + MAX_FRAME)));
  return Buffer.concat(frames);
}

function frame(type: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head[0] = type;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

/**
 * Frames out of a byte stream that arrives in whatever pieces the exec cut it
 * into. Throws on a frame it can't read, since everything after it would be
 * read wrongly too.
 */
export class FrameReader {
  private pending: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Frame[] {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const frames: Frame[] = [];
    while (this.pending.length >= 5) {
      const type = this.pending[0];
      const length = this.pending.readUInt32BE(1);
      if ((type !== JSON_FRAME && type !== DATA_FRAME) || length > MAX_FRAME) {
        throw new Error("the stream from it is out of step");
      }
      if (this.pending.length < 5 + length) break;
      const payload = this.pending.subarray(5, 5 + length);
      this.pending = this.pending.subarray(5 + length);
      if (type === DATA_FRAME) {
        frames.push({ kind: "data", data: Buffer.from(payload) });
        continue;
      }
      const message = JSON.parse(payload.toString("utf8")) as unknown;
      if (!message || typeof message !== "object") throw new Error("a message from it wasn't an object");
      frames.push({ kind: "json", message: message as Record<string, unknown> });
    }
    return frames;
  }
}
