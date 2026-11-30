import { z } from "zod";
import { HEX_PATTERN } from "./color.js";
import { variantName } from "./components.js";

/**
 * What the plugin receives for a sync. It is derived from the export file (`npm run export`) by `fromExport`,
 * which mirrors the export schema in src/export/format.ts until both sides share one schema.
 */
export const SyncVariant = z.object({
  storyId: z.string(),
  /** Stable identity next to storyId: one story can produce several variants (an argTypes matrix). */
  variantKey: z.string(),
  props: z.record(z.string(), z.string()),
  layers: z.array(z.unknown()).optional(),
  svg: z.string().optional(),
  /** Per solid paint, depth-first, fills before strokes: its hex per theme, or null. */
  colorTuples: z.array(z.array(z.string()).nullable()).optional(),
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
});
export type SyncComponent = z.infer<typeof SyncComponent>;

export const SyncToken = z.object({ name: z.string(), values: z.array(z.string()) });

export const SyncPayload = z.object({
  themes: z.array(z.string()),
  /** Color tokens only: hex per theme, in `themes` order. */
  tokens: z.array(SyncToken),
  components: z.array(SyncComponent),
});
export type SyncPayload = z.infer<typeof SyncPayload>;

export const syncOp = {
  description:
    "Upsert Storybook components from an export file into Figma: component sets with variants, theme variables, " +
    "a labelled grid per category. Changed stories are rebuilt in place (node ids stay), removed ones are reported.",
  input: z.object({
    page: z.string().min(1).default("Components"),
    dryRun: z.boolean().default(false),
    payload: SyncPayload,
  }),
  timeoutMs: 600_000,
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

const tupleKey = (values: readonly string[]) => values.map((v) => normalizeHex(v) ?? v).join("|");

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const text = (v: unknown, fallback = "") => (typeof v === "string" ? v : fallback);
const positive = (v: unknown) => (typeof v === "number" && v > 0 ? v : 1);

/** Variant identity: the props in a fixed order, so reordering argTypes does not create new variants. */
export function variantKey(props: Record<string, string>): string {
  const sorted = Object.fromEntries(Object.entries(props).sort(([a], [b]) => a.localeCompare(b)));
  return Object.keys(sorted).length ? variantName(sorted) : "";
}

/** The export file (src/export/format.ts) as a sync payload. Tolerates missing optional parts. */
export function fromExport(json: unknown): SyncPayload {
  const file = record(json);
  const tokens = record(file.tokens);
  const themes = Array.isArray(tokens.themes) ? tokens.themes.filter((t): t is string => typeof t === "string") : [];
  const values = record(tokens.values);

  const colorTokens = Object.entries(values)
    .map(([name, perTheme]) => ({
      name: name.replace(/^--/, ""),
      values: themes.map((t) => normalizeHex(text(record(perTheme)[t])) ?? ""),
    }))
    .filter((t) => themes.length > 0 && t.values.every(Boolean))
    .sort((a, b) => a.name.localeCompare(b.name));

  const components = (Array.isArray(file.components) ? file.components : []).map((raw) => {
    const c = record(raw);
    const title = text(c.title);
    const variants = (Array.isArray(c.variants) ? c.variants : []).map((rawVariant) => {
      const v = record(rawVariant);
      const storyId = text(v.storyId);
      const props = Object.fromEntries(Object.entries(record(v.props)).map(([k, p]) => [k, String(p)]));
      if (!Object.keys(props).length) props.Story = text(v.storyName, storyId);
      return {
        storyId,
        variantKey: variantKey(props),
        props,
        layers: Array.isArray(v.layers) && v.kind !== "svg" ? v.layers : undefined,
        svg: typeof v.svg === "string" && v.kind !== "layers" ? v.svg : undefined,
        colorTuples: Array.isArray(v.colorTuples) ? (v.colorTuples as (string[] | null)[]) : undefined,
        width: positive(v.width),
        height: positive(v.height),
        hash: text(v.hash),
      };
    });
    return {
      title,
      category: text(c.category, title.split("/")[0] || "Components"),
      name: text(c.name, title.split("/").pop() || title),
      variants,
    };
  });

  return SyncPayload.parse({ themes, tokens: colorTokens, components: components.filter((c) => c.variants.length) });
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

/** Which variants are new, changed, unchanged, or no longer in the export. Never plans a deletion. */
export function planSync(payload: SyncPayload, existing: readonly ExistingVariant[]): SyncPlan {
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
      else if (found.hash === variant.hash) plan.unchanged.push({ component, variant, nodeId: found.nodeId });
      else plan.update.push({ component, variant, nodeId: found.nodeId });
    }
  }
  plan.orphaned = existing.filter((e) => !seen.has(identity(e.storyId, e.variantKey)));
  return plan;
}

/** Token name whose per-theme colors equal the tuple, or undefined. Tokens are sorted, so ties pick the first name. */
export function tokenIndex(tokens: SyncPayload["tokens"]): (tuple: readonly string[] | null) => string | undefined {
  const index = new Map<string, string>();
  for (const token of tokens) {
    const key = tupleKey(token.values);
    if (!index.has(key)) index.set(key, token.name);
  }
  return (tuple) => (tuple ? index.get(tupleKey(tuple)) : undefined);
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
