import { PNG } from "pngjs";

const hues = ["red", "orange", "yellow", "lime", "green", "teal", "cyan", "blue", "blue", "purple", "magenta", "pink"];

// Only suggest coordinates for compact, filled regions. Never infer an action or change the PNG.
export function landmarks(base64: string, width: number, height: number): string[] {
  const size = width * height;
  if (!size || size > 4_000_000 || base64.length > 24_000_000) return [];
  try {
    const png = Buffer.from(base64, "base64");
    if (png.toString("ascii", 12, 16) !== "IHDR" || png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height) return [];
    const { data } = PNG.sync.read(png);
    const colors = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      const r = data[i * 4]!,
        g = data[i * 4 + 1]!,
        b = data[i * 4 + 2]!;
      const high = Math.max(r, g, b),
        range = high - Math.min(r, g, b);
      if (range < 80 || data[i * 4 + 3]! < 200) continue;
      const hue = high === r ? (g - b) / range : high === g ? 2 + (b - r) / range : 4 + (r - g) / range;
      colors[i] = 1 + ((Math.round(2 * hue) + 12) % 12);
    }
    const found: { area: number; label: string }[] = [];
    const queue = new Uint32Array(size);
    for (let i = 0; i < size; i++) {
      const color = colors[i];
      if (!color) continue;
      const top = Math.floor(i / width);
      let left = i % width,
        right = left,
        bottom = top;
      let count = 1;
      queue[0] = i;
      colors[i] = 0;
      for (let j = 0; j < count; j++) {
        const p = queue[j]!,
          x = p % width,
          y = Math.floor(p / width);
        left = Math.min(left, x);
        right = Math.max(right, x);
        bottom = Math.max(bottom, y);
        for (const n of [x ? p - 1 : -1, x + 1 < width ? p + 1 : -1, p - width, p + width]) {
          if (colors[n] !== color) continue;
          colors[n] = 0;
          queue[count++] = n;
        }
      }
      const w = right - left + 1,
        h = bottom - top + 1;
      if (Math.min(w, h) < 8 || count < 0.6 * w * h || count > size / 10) continue;
      const x = Math.round((left + right) / 2),
        y = Math.round((top + bottom) / 2);
      const center = y * width + x;
      if (!queue.subarray(0, count).includes(center)) continue;
      found.push({ area: count, label: `${hues[color - 1]} ${w}x${h} center (x=${x}, y=${y})` });
    }
    return found
      .sort((a, b) => b.area - a.area)
      .slice(0, 12)
      .map((f) => f.label);
  } catch {
    return [];
  }
}
