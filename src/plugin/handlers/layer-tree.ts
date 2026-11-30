import { RADIUS_FIELDS, type RadiusField } from "../../export/format.js";
import { fontStyle, kindFallback } from "../../shared/fonts.js";
import type { Layer, OpInput } from "../../shared/ops.js";
import { BridgeError } from "../../shared/protocol.js";
import type { OpContext } from "../messages.js";
import { loadFont } from "./nodes.js";
import { requireContainer, summarize } from "./read.js";

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** html-to-figma emits Figma-shaped paints; image paints point at URLs the sandbox cannot load. */
function paints(v: unknown): Paint[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter((p) => p && typeof p === "object" && (p as Paint).type !== "IMAGE") as Paint[];
}

function firstFamily(css: unknown) {
  if (typeof css !== "string") return "Inter";
  return (
    css
      .split(",")[0]
      .trim()
      .replace(/^["']|["']$/g, "") || "Inter"
  );
}

/** Where a solid paint of the layer JSON ended up, in the export's colorTuples order. */
export interface SolidSlot {
  node: SceneNode;
  field: "fills" | "strokes";
  index: number;
}

/** Where a corner radius of the layer JSON ended up, in the export's radiusTuples order. */
export interface RadiusSlot {
  node: SceneNode;
  field: RadiusField;
}

export interface Build {
  created: number;
  fallbacks: Set<string>;
  skipped: number;
  solids: SolidSlot[];
  radii: RadiusSlot[];
}

export const newBuild = (): Build => ({ created: 0, fallbacks: new Set(), skipped: 0, solids: [], radii: [] });

/** Records every radius field the layer sets, in RADIUS_FIELDS order, like the export's radiusTuples. */
function recordRadii(node: SceneNode, layer: Layer, build: Build) {
  for (const field of RADIUS_FIELDS) if (num(layer[field]) !== undefined) build.radii.push({ node, field });
}

/** Records every SOLID paint by its index after IMAGE paints are dropped, depth-first, fills before strokes. */
function recordSolids(node: SceneNode, layer: Layer, build: Build) {
  for (const field of ["fills", "strokes"] as const) {
    const raw = layer[field];
    if (!Array.isArray(raw)) continue;
    let kept = 0;
    for (const paint of raw as Paint[]) {
      if (paint?.type === "IMAGE") continue;
      if (paint?.type === "SOLID") build.solids.push({ node, field, index: kept });
      kept++;
    }
  }
}

function copyCommon(node: SceneNode, layer: Layer, build: Build) {
  // html-to-figma output is not validated by Figma until assignment; one bad paint must not stop the import
  const attempt = (assign: () => void) => {
    try {
      assign();
    } catch {
      build.skipped++;
    }
  };
  if (typeof layer.name === "string") node.name = layer.name;
  const opacity = num(layer.opacity);
  if (opacity !== undefined && "opacity" in node) node.opacity = opacity;
  if ("fills" in node) {
    const fills = paints(layer.fills);
    // a new frame starts white and a layer without fills is transparent; text keeps Figma's default black
    if (fills) attempt(() => (node.fills = fills));
    else if (node.type !== "TEXT") node.fills = [];
  }
  if ("strokes" in node) {
    const strokes = paints(layer.strokes);
    // strokes come from CSS borders, which sit inside the box; Figma's default CENTER would grow it by half
    if (strokes)
      attempt(() => {
        node.strokes = strokes;
        if (strokes.length) node.strokeAlign = "INSIDE";
      });
    const weight = num(layer.strokeWeight);
    if (weight !== undefined) node.strokeWeight = weight;
  }
  if ("effects" in node && Array.isArray(layer.effects)) attempt(() => (node.effects = layer.effects as Effect[]));
  if ("cornerRadius" in node) {
    const target = node as SceneNode & RectangleCornerMixin & CornerMixin;
    const r = num(layer.cornerRadius);
    if (r !== undefined) target.cornerRadius = r;
    for (const corner of ["topLeftRadius", "topRightRadius", "bottomRightRadius", "bottomLeftRadius"] as const) {
      const v = num(layer[corner]);
      if (v !== undefined) target[corner] = v;
    }
  }
  if (node.type === "FRAME" && typeof layer.clipsContent === "boolean") node.clipsContent = layer.clipsContent;
}

async function buildText(layer: Layer, build: Build): Promise<TextNode> {
  const family = firstFamily(layer.fontFamily);
  const style = fontStyle(layer.fontWeight, layer.italic);
  const { font, fellBack } = await loadFont(family, style, kindFallback(layer.fontStack ?? layer.fontFamily));
  if (fellBack) build.fallbacks.add(`${family} ${style} -> ${font.family} ${font.style}`);
  const node = figma.createText();
  node.fontName = font;
  node.characters = typeof layer.characters === "string" ? layer.characters : "";
  const size = num(layer.fontSize);
  if (size) node.fontSize = size;
  for (const key of ["lineHeight", "letterSpacing"] as const) {
    const v = layer[key] as { unit?: string; value?: number } | undefined;
    if (v && typeof v.value === "number" && (v.unit === "PIXELS" || v.unit === "PERCENT")) {
      node[key] = { unit: v.unit, value: v.value } as LineHeight & LetterSpacing;
    }
  }
  if (typeof layer.textCase === "string") node.textCase = layer.textCase as TextCase;
  if (typeof layer.textDecoration === "string") node.textDecoration = layer.textDecoration as TextDecoration;
  if (typeof layer.textAlignHorizontal === "string") {
    node.textAlignHorizontal = layer.textAlignHorizontal as TextNode["textAlignHorizontal"];
  }
  return node;
}

/**
 * A browser line box is taller than the glyphs, and Inter is often wider than the page's font: a fixed-width box
 * would wrap one line of text into two. Single-line text sizes to its content, anchored like the source alignment.
 */
function fitText(node: TextNode, box: { x: number; y: number; width: number; height: number }) {
  const line =
    node.lineHeight !== figma.mixed && node.lineHeight.unit === "PIXELS"
      ? node.lineHeight.value
      : (node.fontSize === figma.mixed ? 14 : node.fontSize) * 1.4;
  if (node.characters.includes("\n") || box.height > line * 1.6) {
    node.textAutoResize = "HEIGHT";
    return;
  }
  node.textAutoResize = "WIDTH_AND_HEIGHT";
  const slack = box.width - node.width;
  const align = node.textAlignHorizontal;
  node.x = box.x + (align === "CENTER" ? slack / 2 : align === "RIGHT" ? slack : 0);
  node.y = box.y + (box.height - node.height) / 2;
}

/**
 * Creates one layer and its children. html-to-figma (with frames) gives child coordinates relative to their
 * parent; only the top level is shifted by `offset` so the tree starts at 0,0.
 */
async function buildLayer(layer: Layer, parent: BaseNode & ChildrenMixin, offset: Vector, build: Build) {
  let node: SceneNode;
  if (layer.type === "TEXT") node = await buildText(layer, build);
  else if (layer.type === "RECTANGLE") node = figma.createRectangle();
  else if (layer.type === "SVG" && typeof layer.svg === "string") {
    try {
      node = figma.createNodeFromSvg(layer.svg);
    } catch {
      node = figma.createFrame();
    }
  } else node = figma.createFrame();

  parent.appendChild(node);
  copyCommon(node, layer, build);
  recordSolids(node, layer, build);
  recordRadii(node, layer, build);
  const box = {
    x: (num(layer.x) ?? 0) - offset.x,
    y: (num(layer.y) ?? 0) - offset.y,
    width: Math.max(num(layer.width) ?? 1, 0.01),
    height: Math.max(num(layer.height) ?? 1, 0.01),
  };
  node.x = box.x;
  node.y = box.y;
  if ("resize" in node) node.resize(box.width, box.height);
  if (node.type === "TEXT") fitText(node, box);
  build.created++;

  if (layer.children?.length && "appendChild" in node) {
    for (const child of layer.children) await buildLayer(child, node, { x: 0, y: 0 }, build);
  }
}

/** The top-left corner and size of the top-level layers' bounding box. */
export function layerBounds(layers: readonly Layer[]) {
  const x = Math.min(...layers.map((l) => num(l.x) ?? 0));
  const y = Math.min(...layers.map((l) => num(l.y) ?? 0));
  const right = Math.max(...layers.map((l) => (num(l.x) ?? 0) + (num(l.width) ?? 0)));
  const bottom = Math.max(...layers.map((l) => (num(l.y) ?? 0) + (num(l.height) ?? 0)));
  return { x, y, width: Math.max(right - x, 1), height: Math.max(bottom - y, 1) };
}

/** Builds the layers into `parent`, positioned relative to their bounding box. */
export async function buildInto(
  parent: BaseNode & ChildrenMixin,
  layers: readonly Layer[],
  build: Build,
  onLayer?: (done: number) => void,
) {
  const origin = layerBounds(layers);
  try {
    for (const [i, layer] of layers.entries()) {
      await buildLayer(layer, parent, origin, build);
      onLayer?.(i + 1);
    }
  } catch (err) {
    throw err instanceof BridgeError
      ? err
      : new BridgeError(
          "FIGMA_ERROR",
          `import stopped after ${build.created} nodes: ${err instanceof Error ? err.message : err}`,
        );
  }
}

export async function importLayerTree(input: OpInput<"import_layer_tree">, ctx: OpContext) {
  const bounds = layerBounds(input.layers);
  const wrapper = figma.createFrame();
  wrapper.name = input.name ?? "Imported layers";
  wrapper.fills = [];
  wrapper.resize(bounds.width, bounds.height);
  const parent = input.parent ? await requireContainer(input.parent) : figma.currentPage;
  parent.appendChild(wrapper);
  if (parent.type === "PAGE") {
    const center = figma.viewport.center;
    wrapper.x = input.x ?? Math.round(center.x - wrapper.width / 2);
    wrapper.y = input.y ?? Math.round(center.y - wrapper.height / 2);
  } else {
    if (input.x !== undefined) wrapper.x = input.x;
    if (input.y !== undefined) wrapper.y = input.y;
  }

  const build = newBuild();
  build.created = 1;
  await buildInto(wrapper, input.layers, build, (done) => ctx.progress(done, input.layers.length, `layer ${done}`));
  return {
    root: summarize(wrapper),
    created: build.created,
    fontFallbacks: [...build.fallbacks],
    skippedStyles: build.skipped,
  };
}
