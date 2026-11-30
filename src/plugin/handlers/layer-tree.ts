import { RADIUS_FIELDS, type ImageAsset, type RadiusField } from "../../export/format.js";
import type { AutoLayoutItem, AutoLayoutSpec } from "../../export/layout.js";
import { fontStyle, kindFallback } from "../../shared/fonts.js";
import type { Layer, OpInput } from "../../shared/ops.js";
import { BridgeError } from "../../shared/protocol.js";
import type { OpContext } from "../messages.js";
import { pickVariant } from "../../shared/sync.js";
import { loadFont, replaceText } from "./nodes.js";
import { requireContainer, summarize } from "./read.js";

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

const SVG = "image/svg+xml";

/** The export's images by ref, and the Figma image hash of each one already created in this run. */
export interface ImageStore {
  sources: Record<string, ImageAsset>;
  hashes: Map<string, string>;
}

const imageRefOf = (paint: unknown) =>
  paint && typeof paint === "object" && (paint as { type?: string }).type === "IMAGE"
    ? (paint as { imageRef?: unknown }).imageRef
    : undefined;

/** The SVG markup of the layer's first SVG image fill (an <img src="….svg">), imported as vectors instead. */
function svgImage(layer: Layer, images: ImageStore): string | undefined {
  if (!Array.isArray(layer.fills)) return undefined;
  for (const paint of layer.fills) {
    const ref = imageRefOf(paint);
    const source = typeof ref === "string" ? images.sources[ref] : undefined;
    if (source?.mime === SVG) return source.data;
  }
  return undefined;
}

/**
 * html-to-figma emits Figma-shaped paints. Image paints arrive as `imageRef`s into the export's image map and become
 * Figma images; one without a usable image (old exports carry only a URL) is left out.
 */
function paints(v: unknown, build: Build): Paint[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: Paint[] = [];
  for (const paint of v) {
    if (!paint || typeof paint !== "object") continue;
    if ((paint as Paint).type !== "IMAGE") {
      out.push(paint as Paint);
      continue;
    }
    const ref = imageRefOf(paint);
    const source = typeof ref === "string" ? build.images.sources[ref] : undefined;
    if (!source || source.mime === SVG) continue;
    try {
      let hash = build.images.hashes.get(ref as string);
      if (!hash) {
        hash = figma.createImage(figma.base64Decode(source.data)).hash;
        build.images.hashes.set(ref as string, hash);
      }
      const fit = (paint as { scaleMode?: string }).scaleMode === "FIT";
      out.push({ type: "IMAGE", imageHash: hash, scaleMode: fit ? "FIT" : "FILL" });
    } catch {
      build.skipped++;
    }
  }
  return out;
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
  /** Undefined where a paint or radius of the layers went into an instance, which keeps its component's own. */
  solids: (SolidSlot | undefined)[];
  radii: (RadiusSlot | undefined)[];
  images: ImageStore;
  /** The synced component an INSTANCE layer may become, by Storybook title; without one it is drawn as exported. */
  componentFor?: (title: string) => ComponentNode | ComponentSetNode | undefined;
  instances: number;
}

export const imageStore = (sources: Record<string, ImageAsset> = {}): ImageStore => ({ sources, hashes: new Map() });

export const newBuild = (images: ImageStore = imageStore()): Build => ({
  created: 0,
  fallbacks: new Set(),
  skipped: 0,
  solids: [],
  radii: [],
  images,
  instances: 0,
});

/** Records every radius field the layer sets, in RADIUS_FIELDS order, like the export's radiusTuples. */
function recordRadii(node: SceneNode, layer: Layer, build: Build) {
  for (const field of RADIUS_FIELDS) if (num(layer[field]) !== undefined) build.radii.push({ node, field });
}

type Painted = { fills?: Paint[]; strokes?: Paint[] };

/** Records every SOLID paint by its index in the paints the node got, depth-first, fills before strokes. */
function recordSolids(node: SceneNode, painted: Painted, build: Build) {
  for (const field of ["fills", "strokes"] as const) {
    painted[field]?.forEach((paint, index) => {
      if (paint.type === "SOLID") build.solids.push({ node, field, index });
    });
  }
}

function copyCommon(node: SceneNode, layer: Layer, build: Build): Painted {
  const painted: Painted = {};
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
    const fills = paints(layer.fills, build);
    painted.fills = fills;
    // a new frame starts white and a layer without fills is transparent; text keeps Figma's default black
    if (fills) attempt(() => (node.fills = fills));
    else if (node.type !== "TEXT") node.fills = [];
  }
  if ("strokes" in node) {
    const strokes = paints(layer.strokes, build);
    painted.strokes = strokes;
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
  if ((node.type === "FRAME" || node.type === "COMPONENT") && typeof layer.clipsContent === "boolean") {
    node.clipsContent = layer.clipsContent;
  }
  return painted;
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
  if (layer.type === "INSTANCE") {
    if (await buildInstance(layer, parent, offset, build)) return;
    // drawn as exported: its one root frame in its place, so its auto layout sits directly in the parent's
    const [root] = layer.children ?? [];
    if (layer.children?.length === 1 && root.type === "FRAME") {
      layer = {
        ...root,
        name: layer.name,
        x: (num(layer.x) ?? 0) + (num(root.x) ?? 0),
        y: (num(layer.y) ?? 0) + (num(root.y) ?? 0),
        layoutChild: layer.layoutChild,
        ...(num(layer.opacity) !== undefined && { opacity: layer.opacity }),
      };
    }
  }
  let node: SceneNode;
  // an <img src="….svg"> keeps its vectors; scaled to the box below rather than stretched by resize
  const svg = layer.type === "RECTANGLE" ? svgImage(layer, build.images) : undefined;
  let fromSvgImage = false;
  if (svg) {
    try {
      node = figma.createNodeFromSvg(svg);
      fromSvgImage = true;
    } catch {
      build.skipped++;
      node = figma.createRectangle();
    }
  } else if (layer.type === "TEXT") node = await buildText(layer, build);
  else if (layer.type === "RECTANGLE") node = figma.createRectangle();
  else if (layer.type === "SVG" && typeof layer.svg === "string") {
    try {
      node = figma.createNodeFromSvg(layer.svg);
    } catch {
      node = figma.createFrame();
    }
  } else node = figma.createFrame();

  parent.appendChild(node);
  recordSolids(node, copyCommon(node, layer, build), build);
  recordRadii(node, layer, build);
  const box = {
    x: (num(layer.x) ?? 0) - offset.x,
    y: (num(layer.y) ?? 0) - offset.y,
    width: Math.max(num(layer.width) ?? 1, 0.01),
    height: Math.max(num(layer.height) ?? 1, 0.01),
  };
  node.x = box.x;
  node.y = box.y;
  if (fromSvgImage && node.type === "FRAME" && node.width > 0 && node.height > 0) {
    node.rescale(Math.min(box.width / node.width, box.height / node.height));
    node.resizeWithoutConstraints(box.width, box.height);
  } else if ("resize" in node) node.resize(box.width, box.height);
  if (node.type === "TEXT") fitText(node, box);
  build.created++;

  if (layer.children?.length && "appendChild" in node) {
    for (const child of layer.children) await buildLayer(child, node, { x: 0, y: 0 }, build);
    if (node.type === "FRAME" && layer.layout) autoLayout(node, layer, box, build);
  }
}

const textsIn = (node: ChildrenMixin) => node.findAll((n) => n.type === "TEXT") as TextNode[];

function variantProps(component: ComponentNode): Record<string, string> {
  try {
    return component.variantProperties ?? {};
  } catch {
    return {};
  }
}

/** The theme slots of one layer that is left out (not its children): kept in line with the export's tuples. */
export function skipOwnSlots(layer: Layer, build: Build) {
  skipSlots([{ ...layer, children: [] }], build);
}

/** The theme slots of layers that went into an instance: kept in line with the export's tuples, never bound. */
function skipSlots(layers: readonly Layer[], build: Build) {
  for (const layer of layers) {
    for (const field of ["fills", "strokes"] as const) {
      const list = layer[field];
      if (Array.isArray(list)) for (const p of list) if ((p as Paint)?.type === "SOLID") build.solids.push(undefined);
    }
    for (const field of RADIUS_FIELDS) if (num(layer[field]) !== undefined) build.radii.push(undefined);
    skipSlots(layer.children ?? [], build);
  }
}

const solidOnly = (v: unknown) =>
  Array.isArray(v) ? (v as Paint[]).filter((p) => p?.type === "SOLID" || p?.type?.startsWith("GRADIENT")) : undefined;

/**
 * Overrides the instance with how the browser drew it (paints, padding, gaps, font size), walking both trees in step.
 * The picked variant only approximates props the component set has no property for, such as a colour or a size.
 */
async function applyLook(node: SceneNode, layer: Layer) {
  if (layer.type === "SVG") return;
  if (node.type === "TEXT") {
    if (layer.type !== "TEXT") return;
    const fills = solidOnly(layer.fills);
    if (fills && JSON.stringify(fills) !== JSON.stringify(node.fills)) node.fills = fills;
    const size = num(layer.fontSize);
    if (size && node.fontSize !== size && node.fontName !== figma.mixed) {
      await figma.loadFontAsync(node.fontName);
      node.fontSize = size;
    }
    return;
  }
  if (layer.type === "TEXT") return;
  if ("fills" in node) {
    const fills = solidOnly(layer.fills);
    if (fills && JSON.stringify(fills) !== JSON.stringify(node.fills)) node.fills = fills;
  }
  if ("strokes" in node) {
    const strokes = solidOnly(layer.strokes);
    if (strokes && JSON.stringify(strokes) !== JSON.stringify(node.strokes)) node.strokes = strokes;
  }
  const layout = layer.layout as { itemSpacing?: number; padding?: Record<string, number> } | undefined;
  if (layout && "layoutMode" in node && node.layoutMode !== "NONE") {
    const pad = layout.padding ?? {};
    if (num(pad.top) !== undefined) node.paddingTop = pad.top;
    if (num(pad.right) !== undefined) node.paddingRight = pad.right;
    if (num(pad.bottom) !== undefined) node.paddingBottom = pad.bottom;
    if (num(pad.left) !== undefined) node.paddingLeft = pad.left;
    if (num(layout.itemSpacing) !== undefined) node.itemSpacing = layout.itemSpacing!;
  }
  const kids = layer.children ?? [];
  if (!("children" in node) || node.children.length !== kids.length) return;
  for (const [i, child] of node.children.entries()) await applyLook(child, kids[i]);
}

/**
 * An INSTANCE layer as an instance of its synced component: the variant its props and texts pick, its texts set,
 * sized like the browser drew it. False (and nothing created) when there is no such component, or when the variant
 * has a different number of texts: then the content differs from the component's own story and is drawn as exported.
 */
async function buildInstance(layer: Layer, parent: BaseNode & ChildrenMixin, offset: Vector, build: Build) {
  const main = typeof layer.component === "string" ? build.componentFor?.(layer.component) : undefined;
  if (!main) return false;
  const variants =
    main.type === "COMPONENT_SET" ? main.children.filter((c): c is ComponentNode => c.type === "COMPONENT") : [main];
  const texts = Array.isArray(layer.texts) ? layer.texts.filter((t): t is string => typeof t === "string") : [];
  const props = (layer.props ?? {}) as Record<string, string>;
  const candidates = variants.map((v) => ({ props: variantProps(v), texts: textsIn(v).map((t) => t.characters) }));
  if (!candidates.length) return false;
  const pick = pickVariant(candidates, props, texts);
  if (candidates[pick].texts.length !== texts.length) return false;

  const instance = variants[pick].createInstance();
  parent.appendChild(instance);
  try {
    for (const [i, node] of textsIn(instance).entries()) {
      if (node.characters !== texts[i]) await replaceText(node, texts[i]);
    }
    // the component's root frame is the instance itself; the layer wraps it once
    const kids = layer.children ?? [];
    const root = kids.length === 1 && kids[0].type !== "TEXT" ? kids[0] : { ...layer, type: "FRAME" };
    await applyLook(instance, root);
  } catch {
    // a font Figma cannot load: the texts cannot change
    instance.remove();
    return false;
  }
  const opacity = num(layer.opacity);
  if (opacity !== undefined) instance.opacity = opacity;
  instance.x = (num(layer.x) ?? 0) - offset.x;
  instance.y = (num(layer.y) ?? 0) - offset.y;
  const width = Math.max(num(layer.width) ?? 1, 0.01);
  const height = Math.max(num(layer.height) ?? 1, 0.01);
  if (instance.layoutMode === "NONE") instance.resize(width, height);
  else {
    // auto layout hugs its content, which already follows the texts; only a box the browser drew otherwise is fixed
    const wider = Math.abs(width - instance.width) > 0.5;
    const taller = Math.abs(height - instance.height) > 0.5;
    if (wider || taller) {
      const { layoutSizingHorizontal: h, layoutSizingVertical: v } = instance;
      instance.resize(wider ? width : instance.width, taller ? height : instance.height);
      if (!wider && h === "HUG") instance.layoutSizingHorizontal = h;
      if (!taller && v === "HUG") instance.layoutSizingVertical = v;
    }
  }
  skipSlots(layer.children ?? [], build);
  build.created++;
  build.instances++;
  return true;
}

/**
 * Turns the frame into auto layout as the export described it (a CSS flex container whose geometry Figma reproduces).
 * The children are already placed, so this only takes over their positions; absolute ones keep theirs.
 */
function autoLayout(
  node: FrameNode | ComponentNode,
  layer: Layer,
  box: { width: number; height: number },
  build: Build,
) {
  const spec = layer.layout as AutoLayoutSpec;
  const attempt = (assign: () => void) => {
    try {
      assign();
    } catch {
      build.skipped++;
    }
  };
  // where the browser drew each child, before auto layout moves the flow ones
  const drawn = node.children.map((child) => ({ x: child.x, y: child.y }));
  attempt(() => {
    node.layoutMode = spec.direction;
    if (spec.wrap && spec.direction === "HORIZONTAL") {
      node.layoutWrap = "WRAP";
      node.counterAxisSpacing = spec.counterAxisSpacing;
    }
    node.itemSpacing = spec.itemSpacing;
    node.paddingTop = spec.padding.top;
    node.paddingRight = spec.padding.right;
    node.paddingBottom = spec.padding.bottom;
    node.paddingLeft = spec.padding.left;
    node.primaryAxisAlignItems = spec.primary;
    node.counterAxisAlignItems = spec.counter;
  });
  if (node.layoutMode === "NONE") return;
  const children = layer.children ?? [];
  node.children.forEach((child, i) => {
    const item = children[i]?.layoutChild as AutoLayoutItem | undefined;
    if (!item || !("layoutGrow" in child)) return;
    attempt(() => {
      if (item.absolute) {
        const { x, y } = drawn[i];
        child.layoutPositioning = "ABSOLUTE";
        child.x = x;
        child.y = y;
        // an overlay or border line about as wide as its frame keeps spanning it when the frame resizes
        if ("constraints" in child && child.width >= box.width * 0.6) {
          child.constraints = { horizontal: "STRETCH", vertical: child.constraints.vertical };
        }
        return;
      }
      if (item.grow) child.layoutGrow = 1;
      if (item.stretch) child.layoutAlign = "STRETCH";
    });
  });
  // resize fixes both axes, so it goes first and HUG is set after it
  attempt(() => {
    node.resize(box.width, box.height);
    node.layoutSizingHorizontal = spec.width;
    node.layoutSizingVertical = spec.height;
  });
}

/** Whether the layers are one auto-layout root covering the whole `size`, which `buildAsRoot` can build into a node. */
export function isLayoutRoot(layers: readonly Layer[], size: { width: number; height: number }) {
  const [root] = layers;
  return (
    layers.length === 1 &&
    !!root.layout &&
    Math.abs(num(root.x) ?? 0) < 1 &&
    Math.abs(num(root.y) ?? 0) < 1 &&
    Math.abs((num(root.width) ?? 0) - size.width) < 1 &&
    Math.abs((num(root.height) ?? 0) - size.height) < 1
  );
}

/**
 * Builds a layout root's paints, children and auto layout into `node` itself rather than a frame inside it, so a
 * component is the flex container: its instances hug their text and resize like the element. Keeps the node's name.
 */
export async function buildAsRoot(node: FrameNode | ComponentNode, layer: Layer, build: Build) {
  const name = node.name;
  recordSolids(node, copyCommon(node, layer, build), build);
  recordRadii(node, layer, build);
  node.name = name;
  build.created++;
  for (const child of layer.children ?? []) await buildLayer(child, node, { x: 0, y: 0 }, build);
  autoLayout(node, layer, { width: node.width, height: node.height }, build);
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

  const build = newBuild(imageStore(input.images));
  build.created = 1;
  await buildInto(wrapper, input.layers, build, (done) => ctx.progress(done, input.layers.length, `layer ${done}`));
  return {
    root: summarize(wrapper),
    created: build.created,
    fontFallbacks: [...build.fallbacks],
    skippedStyles: build.skipped,
  };
}
