import { toHex } from "../shared/color.js";
import { RADIUS_FIELDS } from "./format.js";

interface LayerLike {
  fills?: unknown;
  strokes?: unknown;
  children?: unknown;
  [field: string]: unknown;
}

interface SolidPaintLike {
  type?: string;
  color?: { r: number; g: number; b: number };
  opacity?: number;
}

/** A value and where it sits in the layer tree: child-index path plus field, so themes can be lined up. */
export interface Slot<T> {
  key: string;
  value: T;
}

function collect<T>(layers: readonly unknown[], visit: (node: LayerLike, path: string, out: Slot<T>[]) => void) {
  const out: Slot<T>[] = [];
  // the layer type is part of the path: a theme that restructures a subtree then gives null, not another element's value
  const step = (node: LayerLike, i: number) => `${i}${typeof node.type === "string" ? node.type[0] : ""}`;
  const walk = (node: LayerLike, path: string) => {
    visit(node, path, out);
    if (Array.isArray(node.children)) {
      node.children.forEach((child, i) => walk(child as LayerLike, `${path}/${step(child as LayerLike, i)}`));
    }
  };
  layers.forEach((layer, i) => walk(layer as LayerLike, step(layer as LayerLike, i)));
  return out;
}

/** Every solid paint, depth-first, fills before strokes: the order colorTuples line up with. */
export function solidPaints(layers: readonly unknown[]): Slot<string>[] {
  return collect(layers, (node, path, out) => {
    for (const [slot, paints] of [
      ["f", node.fills],
      ["s", node.strokes],
    ] as const) {
      if (!Array.isArray(paints)) continue;
      (paints as SolidPaintLike[]).forEach((paint, i) => {
        if (paint?.type === "SOLID" && paint.color) {
          out.push({ key: `${path}:${slot}${i}`, value: toHex({ ...paint.color, a: paint.opacity ?? 1 }) });
        }
      });
    }
  });
}

/** Every corner radius field a layer sets, depth-first, in RADIUS_FIELDS order: the order radiusTuples line up with. */
export function radii(layers: readonly unknown[]): Slot<number>[] {
  return collect(layers, (node, path, out) => {
    for (const field of RADIUS_FIELDS) {
      const value = node[field];
      if (typeof value === "number" && Number.isFinite(value)) out.push({ key: `${path}:${field}`, value });
    }
  });
}

/**
 * For each slot of the first theme, its value in every theme, matched by position in the layer tree.
 * A slot that does not exist at the same place in every theme (the theme changed the structure there) is null.
 */
export function tuples<T>(perTheme: Slot<T>[][]): (T[] | null)[] {
  const [first, ...rest] = perTheme;
  const lookups = rest.map((slots) => new Map(slots.map((s) => [s.key, s.value])));
  return first.map((slot) => {
    const others = lookups.map((lookup) => lookup.get(slot.key));
    return others.every((v) => v !== undefined) ? [slot.value, ...(others as T[])] : null;
  });
}
