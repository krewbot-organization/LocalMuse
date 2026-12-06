// Time-sortable IDs: 10 chars of base36 time (ms) + 12 random chars. Sorting by id sorts by creation time.
const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
let lastTime = 0;
let counter = 0;

export function newId(): string {
  let now = Date.now();
  if (now <= lastTime) {
    counter++;
    now = lastTime;
  } else {
    counter = 0;
    lastTime = now;
  }
  const time = now.toString(36).padStart(9, "0") + (counter % 36).toString(36);
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  let rand = "";
  for (const b of bytes) rand += ALPHABET[b % 36];
  return time + rand;
}

export function randomToken(bytes = 32): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const buf = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  return Buffer.from(await crypto.subtle.digest("SHA-256", buf)).toString("hex");
}
