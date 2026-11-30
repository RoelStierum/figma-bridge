import { z } from "zod";
import { ExportFile, ImageAsset } from "../export/format.js";
import { HEX_PATTERN } from "./color.js";
import { variantName } from "./components.js";

/** What the plugin receives for a sync, derived from the export file by `fromExport`. */
export const SyncVariant = z.object({
  storyId: z.string(),
  /** Stable identity next to storyId: one story can produce several variants (an argTypes matrix). */
  variantKey: z.string(),
  props: z.record(z.string(), z.string()),
  layers: z.array(z.unknown()).optional(),
  svg: z.string().optional(),
  /** Per solid paint, depth-first, fills before strokes: its hex per theme, or null. */
  colorTuples: z.array(z.array(z.string()).nullable()).optional(),
  /** Per corner radius field, in the export's order: its px per theme, or null. */
  radiusTuples: z.array(z.array(z.number()).nullable()).optional(),
  width: z.number().positive(),
  height: z.number().positive(),
  hash: z.string(),
});
export type SyncVariant = z.infer<typeof SyncVariant>;

export const SyncComponent = z.object({
  title: z.string(),
  category: z.string(),
  name: z.string(),
  variants: z.array(SyncVariant).min(1),
  /** Titles of the components its variants hold instances of (INSTANCE layers). */
  uses: z.array(z.string()).default([]),
});
export type SyncComponent = z.infer<typeof SyncComponent>;

export const SyncToken = z.object({ name: z.string(), values: z.array(z.string()) });
export const SyncRadius = z.object({ name: z.string(), values: z.array(z.number()) });

export const SyncPayload = z.object({
  themes: z.array(z.string()),
  /** Color tokens: hex per theme, in `themes` order. */
  tokens: z.array(SyncToken),
  /** Radius tokens: px per theme, in `themes` order. */
  radii: z.array(SyncRadius).default([]),
  components: z.array(SyncComponent),
  /** Images the layers reference by imageRef (see src/export/format.ts). */
  images: z.record(z.string(), ImageAsset).default({}),
});
export type SyncPayload = z.infer<typeof SyncPayload>;

export const syncOp = {
  description:
    "Upsert Storybook components from an export file into Figma: component sets with variants, theme variables, " +
    "a labelled grid per category. Changed stories are rebuilt in place (node ids stay), removed ones are reported.",
  input: z.object({
    page: z.string().min(1).default("Components"),
    dryRun: z.boolean().default(false),
    force: z.boolean().default(false),
    payload: SyncPayload,
  }),
  timeoutMs: 1_800_000,
};
export type SyncInput = z.infer<typeof syncOp.input>;

/** `#rgb`, `#RRGGBB` and `#RRGGBBFF` compare equal. */
export function normalizeHex(hex: string): string | undefined {
  if (!HEX_PATTERN.test(hex)) return undefined;
  let h = hex.slice(1).toUpperCase();
  if (h.length === 3) h = [...h].map((c) => c + c).join("");
  if (h.endsWith("FF") && h.length === 8) h = h.slice(0, 6);
  return `#${h}`;
}

const tupleKey = (values: readonly (string | number)[]) =>
  values.map((v) => (typeof v === "number" ? String(Math.round(v * 100) / 100) : (normalizeHex(v) ?? v))).join("|");

/** Variant identity: the props in a fixed order, so reordering argTypes does not create new variants. */
export function variantKey(props: Record<string, string>): string {
  const sorted = Object.fromEntries(Object.entries(props).sort(([a], [b]) => a.localeCompare(b)));
  return Object.keys(sorted).length ? variantName(sorted) : "";
}

/** The export file (`npm run export`, schema in src/export/format.ts) as a sync payload. */
export function fromExport(json: unknown): SyncPayload {
  const file = ExportFile.parse(json);
  const { themes, values } = file.tokens;

  const tokens = Object.entries(values)
    .map(([name, perTheme]) => ({
      name: name.replace(/^--/, ""),
      values: themes.map((t) => normalizeHex(perTheme[t] ?? "") ?? ""),
    }))
    .filter((t) => themes.length > 0 && t.values.every(Boolean))
    .sort((a, b) => a.name.localeCompare(b.name));

  // only radius tokens: binding any px token by value would tie spacing or sizes to radii by coincidence
  const radii = Object.entries(values)
    .filter(([name]) => /radius|rounded/i.test(name))
    .map(([name, perTheme]) => ({
      name: name.replace(/^--/, ""),
      values: themes.map((t) => (/^-?[\d.]+px$/.test(perTheme[t] ?? "") ? Number.parseFloat(perTheme[t]) : NaN)),
    }))
    .filter((t) => themes.length > 0 && t.values.every((v) => Number.isFinite(v)))
    .sort((a, b) => a.name.localeCompare(b.name));

  const components = file.components
    .filter((c) => c.variants.length)
    .map((c) => ({
      title: c.title,
      category: c.category,
      name: c.name,
      uses: [...new Set(c.variants.flatMap((v) => instanceTitles(v.layers ?? [])))].sort(),
      variants: c.variants.map((v) => {
        const props = Object.keys(v.props).length ? v.props : { Story: v.storyName };
        return {
          storyId: v.storyId,
          variantKey: variantKey(props),
          props,
          layers: v.kind === "layers" ? v.layers : undefined,
          svg: v.kind === "svg" ? v.svg : undefined,
          colorTuples: v.colorTuples,
          radiusTuples: v.radiusTuples,
          width: Math.max(v.width, 1),
          height: Math.max(v.height, 1),
          hash: v.hash,
        };
      }),
    }));

  return SyncPayload.parse({ themes, tokens, radii, components, images: file.images });
}

type LayerLike = { type?: unknown; component?: unknown; children?: unknown[] };

/** The component titles of every INSTANCE layer, nested ones included. */
export function instanceTitles(layers: readonly unknown[], out: string[] = []): string[] {
  for (const layer of layers as LayerLike[]) {
    if (layer?.type === "INSTANCE" && typeof layer.component === "string") out.push(layer.component);
    if (Array.isArray(layer?.children)) instanceTitles(layer.children, out);
  }
  return out;
}

export const instanceEdge = (from: string, to: string) => `${from}\u0000${to}`;

/**
 * The order to build components in, so each one's nested components exist before it does. An instance that would
 * close a cycle (a component inside itself, or A in B in A) is listed in `blocked` as `instanceEdge(from, to)`;
 * that layer is drawn as it was exported instead.
 */
export function buildOrder(components: readonly { title: string; uses: readonly string[] }[]) {
  const index = new Map(components.map((c, i) => [c.title, i]));
  const state = new Map<string, "visiting" | "done">();
  const order: number[] = [];
  const blocked = new Set<string>();
  const visit = (i: number) => {
    const { title, uses } = components[i];
    state.set(title, "visiting");
    for (const used of uses) {
      const j = index.get(used);
      if (used === title || state.get(used) === "visiting") blocked.add(instanceEdge(title, used));
      else if (j !== undefined && !state.has(used)) visit(j);
    }
    state.set(title, "done");
    order.push(i);
  };
  components.forEach((c, i) => {
    if (!state.has(c.title)) visit(i);
  });
  return { order, blocked };
}

/**
 * Which variant an instance should show: the one whose variant properties agree with most of the rendered props,
 * then the one with most texts equal at the same position, then the first.
 */
export function pickVariant(
  variants: readonly { props: Record<string, string>; texts: readonly string[] }[],
  props: Record<string, string>,
  texts: readonly string[],
): number {
  let best = 0;
  let bestScore = [-1, -1];
  variants.forEach((v, i) => {
    const byProps = Object.entries(v.props).filter(([k, value]) => props[k] === value).length;
    const byTexts = v.texts.filter((t, j) => texts[j] === t).length;
    if (byProps > bestScore[0] || (byProps === bestScore[0] && byTexts > bestScore[1])) {
      best = i;
      bestScore = [byProps, byTexts];
    }
  });
  return best;
}

/** A variant component already in the file, read from its plugin data. */
export interface ExistingVariant {
  nodeId: string;
  storyId: string;
  variantKey: string;
  hash: string;
  name: string;
}

export interface SyncPlan {
  create: { component: SyncComponent; variant: SyncVariant }[];
  update: { component: SyncComponent; variant: SyncVariant; nodeId: string }[];
  unchanged: { component: SyncComponent; variant: SyncVariant; nodeId: string }[];
  orphaned: ExistingVariant[];
}

const identity = (storyId: string, key: string) => `${storyId}\u0000${key}`;

/**
 * Which variants are new, changed, unchanged, or no longer in the export. Never plans a deletion.
 * `force` rebuilds unchanged variants too, for when the importer improved but the export did not change.
 */
export function planSync(payload: SyncPayload, existing: readonly ExistingVariant[], force = false): SyncPlan {
  const byIdentity = new Map(existing.map((e) => [identity(e.storyId, e.variantKey), e]));
  const seen = new Set<string>();
  const plan: SyncPlan = { create: [], update: [], unchanged: [], orphaned: [] };
  for (const component of payload.components) {
    for (const variant of component.variants) {
      const id = identity(variant.storyId, variant.variantKey);
      if (seen.has(id)) continue;
      seen.add(id);
      const found = byIdentity.get(id);
      if (!found) plan.create.push({ component, variant });
      else if (found.hash === variant.hash && !force) plan.unchanged.push({ component, variant, nodeId: found.nodeId });
      else plan.update.push({ component, variant, nodeId: found.nodeId });
    }
  }
  plan.orphaned = existing.filter((e) => !seen.has(identity(e.storyId, e.variantKey)));
  return plan;
}

/**
 * Token name whose per-theme values (colors, or px radii) equal the tuple, or undefined.
 * Tokens are sorted, so ties pick the first name.
 */
export function tokenIndex<T extends string | number>(
  tokens: readonly { name: string; values: readonly T[] }[],
): (tuple: readonly T[] | null | undefined) => string | undefined {
  const index = new Map<string, string>();
  for (const token of tokens) {
    const key = tupleKey(token.values);
    if (!index.has(key)) index.set(key, token.name);
  }
  return (tuple) => {
    if (!tuple) return undefined;
    return (
      index.get(tupleKey(tuple)) ??
      (typeof tuple[0] === "string" ? nearColor(tokens, tuple as unknown as string[]) : undefined)
    );
  };
}

const channels = (hex: string) => {
  const h = normalizeHex(hex)?.slice(1);
  if (!h) return undefined;
  const byte = (i: number) => Number.parseInt(h.slice(i, i + 2), 16);
  return { rgb: [byte(0), byte(2), byte(4)], alpha: h.length === 8 ? byte(6) : 255 };
};

/**
 * A token used at a uniform opacity (`bg-overlay/40`) or mixed by the browser (`color-mix` rounds a channel by
 * one): its paint matches when every theme's color is within one step per channel and the alpha is the same in
 * every theme. The bound paint keeps its own opacity.
 */
function nearColor(tokens: readonly { name: string; values: readonly (string | number)[] }[], tuple: string[]) {
  const paint = tuple.map(channels);
  if (paint.some((c) => !c) || new Set(paint.map((c) => c!.alpha)).size !== 1) return undefined;
  return tokens.find((token) =>
    token.values.every((value, i) => {
      const c = typeof value === "string" ? channels(value) : undefined;
      return c?.alpha === 255 && c.rgb.every((v, k) => Math.abs(v - paint[i]!.rgb[k]) <= 1);
    }),
  )?.name;
}

export interface Box {
  width: number;
  height: number;
}

/** Left-to-right rows that wrap at `maxWidth`; each row is as tall as its tallest box. */
export function gridLayout(boxes: readonly Box[], gap: number, maxWidth: number): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = [];
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  for (const box of boxes) {
    if (x > 0 && x + box.width > maxWidth) {
      x = 0;
      y += rowHeight + gap;
      rowHeight = 0;
    }
    out.push({ x, y });
    x += box.width + gap;
    rowHeight = Math.max(rowHeight, box.height);
  }
  return out;
}
