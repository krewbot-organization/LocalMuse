// Big messages on a relay session's data channel (design §3). One WebRTC message is at most 256 KiB (iOS's
// SCTP limit), but a reply can be bigger (a long chat, a catch-up after being away). Both ends cut a text
// message over PIECE_BYTES into pieces and put them back together; each piece is a text message
//   ~<id>:<index>:<count>\n<part of the UTF-8 text, cut on a character boundary>
// sent one after another (the channel is ordered and reliable). A whole message is JSON, so it never starts
// with "~". The Swift side is apps/LocalMuseCore/Sources/LocalMuseCore/Relay/Framing.swift.

/** The most one piece carries (well under the 256 KiB limit). */
export const PIECE_BYTES = 64 * 1024;
/** The biggest message put back together; anything bigger ends the session. */
export const MAX_JOINED_BYTES = 16 * 1024 * 1024;
/** Before the device has its pass (its hello, while unpaired), much less: a hello is tiny (S7). */
export const MAX_JOINED_BYTES_BEFORE_PASS = 64 * 1024;

const MARK = "~";

/** `text` as the messages to send: itself if it fits, else its pieces. `id` tells one message's pieces apart. */
export function splitMessage(text: string, id: number, pieceBytes = PIECE_BYTES): string[] {
  if (text.length * 3 <= pieceBytes) return [text]; // fits whatever the characters (at most 3 bytes per UTF-16 unit)
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= pieceBytes) return [text];
  const parts: Buffer[] = [];
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + pieceBytes, bytes.length);
    // Back off to a character boundary: never end just before a UTF-8 continuation byte (10xxxxxx).
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    parts.push(bytes.subarray(start, end));
    start = end;
  }
  return parts.map((p, i) => `${MARK}${id}:${i}:${parts.length}\n${p.toString("utf8")}`);
}

/** Puts pieces back together, in order; whole messages pass straight through. Throws on anything else. */
export class Joiner {
  private id?: string;
  private count = 0;
  private parts: string[] = [];
  private bytes = 0;

  /** The biggest message it puts back together; raised once the device is paired (sessions.ts). */
  constructor(public maxBytes = MAX_JOINED_BYTES) {}

  /** The whole message once complete (or `msg` itself if it wasn't a piece); undefined while pieces are due. */
  push(msg: string): string | undefined {
    if (!msg.startsWith(MARK)) {
      if (this.id !== undefined) throw new Error("a message arrived in the middle of another one's pieces");
      return msg;
    }
    const nl = msg.indexOf("\n");
    const m = /^~(\d{1,15}):(\d{1,6}):(\d{1,6})$/.exec(nl < 0 ? "" : msg.slice(0, nl));
    if (!m) throw new Error("bad piece header");
    const [id, index, count] = [m[1]!, Number(m[2]), Number(m[3])];
    if (this.id === undefined) {
      if (index !== 0 || count < 2 || count > Math.ceil(this.maxBytes / 1024)) throw new Error("bad first piece");
      this.id = id;
      this.count = count;
    } else if (id !== this.id || index !== this.parts.length || count !== this.count) throw new Error("piece out of order");
    const part = msg.slice(nl + 1);
    this.bytes += Buffer.byteLength(part, "utf8");
    if (this.bytes > this.maxBytes) throw new Error("message too big");
    this.parts.push(part);
    if (this.parts.length < this.count) return undefined;
    const whole = this.parts.join("");
    this.id = undefined;
    this.parts = [];
    this.bytes = 0;
    return whole;
  }
}
