const WEIGHTS: Record<number, string> = {
  100: "Thin",
  200: "Extra Light",
  300: "Light",
  400: "Regular",
  500: "Medium",
  600: "Semi Bold",
  700: "Bold",
  800: "Extra Bold",
  900: "Black",
};

/** Figma's style name for a CSS weight (rounded to the nearest 100) and italic flag. */
export function fontStyle(weight: unknown, italic?: unknown) {
  const w = Math.min(900, Math.max(100, Math.round((Number(weight) || 400) / 100) * 100));
  const name = WEIGHTS[w];
  if (italic !== true) return name;
  return name === "Regular" ? "Italic" : `${name} Italic`;
}

const STYLE_WEIGHTS: [RegExp, number][] = [
  [/hairline|thin/, 100],
  [/extra ?light|ultra ?light/, 200],
  [/semi ?light|demi ?light/, 350],
  [/light/, 300],
  [/book/, 400],
  [/medium/, 500],
  [/semi ?bold|demi ?bold/, 600],
  [/extra ?bold|ultra ?bold/, 800],
  [/black|heavy/, 900],
  [/bold/, 700],
];

function styleWeight(style: string) {
  const s = style.toLowerCase();
  return STYLE_WEIGHTS.find(([pattern]) => pattern.test(s))?.[1] ?? 400;
}

/**
 * The style a family actually has that is closest to the requested one: families spell weights differently
 * ("Semi Bold" in Inter, "Semibold" in Segoe UI), so an exact name match alone would fall back to Inter.
 */
export function closestStyle(requested: string, available: readonly string[]): string | undefined {
  if (!available.length) return undefined;
  const norm = (s: string) => s.toLowerCase().replace(/[\s_-]/g, "");
  const exact = available.find((s) => norm(s) === norm(requested));
  if (exact) return exact;
  const italic = /italic|oblique/i.test(requested);
  const sameSlant = available.filter((s) => /italic|oblique/i.test(s) === italic);
  const pool = sameSlant.length ? sameSlant : available;
  const target = styleWeight(requested);
  return [...pool].sort((a, b) => Math.abs(styleWeight(a) - target) - Math.abs(styleWeight(b) - target))[0];
}

/** When the exact family is missing in Figma, a family of the same kind beats Inter for code and serif text. */
export function kindFallback(stack: unknown) {
  if (typeof stack !== "string") return undefined;
  if (/monospace/i.test(stack)) return "Roboto Mono";
  if (/(^|,)\s*(ui-)?serif\s*(,|$)/i.test(stack)) return "Noto Serif";
  return undefined;
}
