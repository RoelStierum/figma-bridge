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

/** When the exact family is missing in Figma, a family of the same kind beats Inter for code and serif text. */
export function kindFallback(stack: unknown) {
  if (typeof stack !== "string") return undefined;
  if (/monospace/i.test(stack)) return "Roboto Mono";
  if (/(^|,)\s*(ui-)?serif\s*(,|$)/i.test(stack)) return "Noto Serif";
  return undefined;
}
