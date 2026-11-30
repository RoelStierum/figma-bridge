// src/shared/color.ts (toHex) lands with M2 on main; switch to it once both branches are merged.
function toHex({ r, g, b, a }: { r: number; g: number; b: number; a: number }) {
  const byte = (v: number) =>
    Math.round(Math.min(1, Math.max(0, v)) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}${a < 1 ? byte(a) : ""}`.toUpperCase();
}

interface LayerLike {
  fills?: unknown;
  strokes?: unknown;
  children?: unknown;
}

interface SolidPaintLike {
  type?: string;
  color?: { r: number; g: number; b: number };
  opacity?: number;
}

/** A solid paint and where it sits: child-index path, fills or strokes, paint index. */
export interface PaintSlot {
  key: string;
  color: string;
}

/** Every solid paint, depth-first, fills before strokes: the order colorTuples line up with. */
export function solidPaints(layers: readonly unknown[]): PaintSlot[] {
  const out: PaintSlot[] = [];
  const visit = (node: LayerLike, path: string) => {
    for (const [slot, paints] of [
      ["f", node.fills],
      ["s", node.strokes],
    ] as const) {
      if (!Array.isArray(paints)) continue;
      (paints as SolidPaintLike[]).forEach((paint, i) => {
        if (paint?.type === "SOLID" && paint.color) {
          out.push({ key: `${path}:${slot}${i}`, color: toHex({ ...paint.color, a: paint.opacity ?? 1 }) });
        }
      });
    }
    if (Array.isArray(node.children)) node.children.forEach((child, i) => visit(child as LayerLike, `${path}/${i}`));
  };
  layers.forEach((layer, i) => visit(layer as LayerLike, String(i)));
  return out;
}

/**
 * For each solid paint of the first theme, its color in every theme, matched by position in the layer tree.
 * A paint that does not exist at the same place in every theme (the theme changed the structure there) is null.
 */
export function colorTuples(perTheme: PaintSlot[][]): (string[] | null)[] {
  const [first, ...rest] = perTheme;
  const lookups = rest.map((slots) => new Map(slots.map((s) => [s.key, s.color])));
  return first.map((slot) => {
    const others = lookups.map((lookup) => lookup.get(slot.key));
    return others.every((c) => c !== undefined) ? [slot.color, ...(others as string[])] : null;
  });
}
