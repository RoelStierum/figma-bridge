export interface RGBAColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

export const HEX_PATTERN = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** `#RGB`, `#RRGGBB` or `#RRGGBBAA` to Figma's 0-1 channels. */
export function parseHex(hex: string): RGBAColor {
  if (!HEX_PATTERN.test(hex)) throw new Error(`not a hex color: ${hex}`);
  let h = hex.slice(1);
  if (h.length === 3) h = [...h].map((c) => c + c).join("");
  const channel = (i: number) => parseInt(h.slice(i, i + 2), 16) / 255;
  return { r: channel(0), g: channel(2), b: channel(4), a: h.length === 8 ? channel(6) : 1 };
}

/** Figma's 0-1 channels back to `#RRGGBB`, or `#RRGGBBAA` when not opaque. */
export function toHex({ r, g, b, a = 1 }: { r: number; g: number; b: number; a?: number }): string {
  const byte = (v: number) =>
    Math.round(Math.min(1, Math.max(0, v)) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}${a < 1 ? byte(a) : ""}`.toUpperCase();
}
