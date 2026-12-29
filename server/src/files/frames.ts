// Several files in one stream, for the reader's process (read-file.ts): each its length (4 bytes, big-endian), then its bytes.

export function frame(parts: Uint8Array[]): Uint8Array {
  const out = Buffer.alloc(parts.reduce((n, p) => n + 4 + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.writeUInt32BE(p.length, at);
    out.set(p, at + 4);
    at += 4 + p.length;
  }
  return out;
}

export function unframe(data: Uint8Array): Uint8Array[] {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const parts: Uint8Array[] = [];
  for (let at = 0; at + 4 <= b.length;) {
    const n = b.readUInt32BE(at);
    if (at + 4 + n > b.length) throw new Error("cut short");
    parts.push(new Uint8Array(b.subarray(at + 4, at + 4 + n)));
    at += 4 + n;
  }
  return parts;
}
