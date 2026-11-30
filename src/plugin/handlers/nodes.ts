import { parseHex } from "../../shared/color.js";
import { closestStyle } from "../../shared/fonts.js";
import type { AutoLayout, Effect as EffectInput, OpInput, Paint as PaintInput } from "../../shared/ops.js";
import { BridgeError } from "../../shared/protocol.js";
import { requireContainer, requireNode, summarize } from "./read.js";

// --- conversions shared with the layer-tree import ---

/** CSS angle (0 = to top, 90 = to right) as a gradient transform rotated around the centre. */
function gradientTransform(angle: number): Transform {
  const rad = ((angle - 90) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [
    [cos, sin, 0.5 - 0.5 * cos - 0.5 * sin],
    [-sin, cos, 0.5 + 0.5 * sin - 0.5 * cos],
  ];
}

export function toPaints(paints: PaintInput[]): Paint[] {
  return paints.map((p): Paint => {
    if (p.type === "solid") {
      const { r, g, b, a } = parseHex(p.color);
      return { type: "SOLID", color: { r, g, b }, opacity: a * (p.opacity ?? 1) };
    }
    return {
      type: "GRADIENT_LINEAR",
      gradientTransform: gradientTransform(p.angle),
      gradientStops: p.stops.map((s) => ({ position: s.position, color: parseHex(s.color) })),
    };
  });
}

export function toEffects(effects: EffectInput[]): Effect[] {
  return effects.map((e): Effect => {
    if (!("radius" in e)) {
      return {
        type: e.type === "drop-shadow" ? "DROP_SHADOW" : "INNER_SHADOW",
        color: parseHex(e.color),
        offset: { x: e.x, y: e.y },
        radius: e.blur,
        spread: e.spread,
        visible: true,
        blendMode: "NORMAL",
      };
    }
    return {
      type: e.type === "layer-blur" ? "LAYER_BLUR" : "BACKGROUND_BLUR",
      blurType: "NORMAL",
      radius: e.radius,
      visible: true,
    };
  });
}

type RadiusInput = OpInput<"set_corner_radius">["radius"];

export function applyRadius(node: SceneNode, radius: RadiusInput) {
  if (!("cornerRadius" in node)) throw new BridgeError("INVALID_INPUT", `${node.type} has no corner radius`);
  const target = node as SceneNode & RectangleCornerMixin & CornerMixin;
  if (typeof radius === "number") target.cornerRadius = radius;
  else {
    target.topLeftRadius = radius.topLeft;
    target.topRightRadius = radius.topRight;
    target.bottomRightRadius = radius.bottomRight;
    target.bottomLeftRadius = radius.bottomLeft;
  }
}

const ALIGN = {
  start: "MIN",
  center: "CENTER",
  end: "MAX",
  "space-between": "SPACE_BETWEEN",
  baseline: "BASELINE",
} as const;
const SIZING = { fixed: "FIXED", hug: "HUG", fill: "FILL" } as const;

export function applyAutoLayout(node: SceneNode, layout: AutoLayout) {
  if (!("layoutMode" in node)) throw new BridgeError("INVALID_INPUT", `${node.type} cannot have auto layout`);
  node.layoutMode =
    layout.direction === "horizontal" ? "HORIZONTAL" : layout.direction === "vertical" ? "VERTICAL" : "NONE";
  if (layout.direction !== "none") {
    if (layout.gap !== undefined) node.itemSpacing = layout.gap;
    if (layout.padding !== undefined) {
      const p =
        typeof layout.padding === "number"
          ? { top: layout.padding, right: layout.padding, bottom: layout.padding, left: layout.padding }
          : layout.padding;
      if (p.top !== undefined) node.paddingTop = p.top;
      if (p.right !== undefined) node.paddingRight = p.right;
      if (p.bottom !== undefined) node.paddingBottom = p.bottom;
      if (p.left !== undefined) node.paddingLeft = p.left;
    }
    if (layout.primaryAlign) node.primaryAxisAlignItems = ALIGN[layout.primaryAlign];
    if (layout.counterAlign) node.counterAxisAlignItems = ALIGN[layout.counterAlign];
    if (layout.wrap !== undefined) node.layoutWrap = layout.wrap ? "WRAP" : "NO_WRAP";
  }
  if (layout.width) node.layoutSizingHorizontal = SIZING[layout.width];
  if (layout.height) node.layoutSizingVertical = SIZING[layout.height];
}

const fontCache = new Map<string, Promise<{ font: FontName; fellBack: boolean }>>();

/**
 * Loads the requested font, else `alternate` (a family of the same kind) in that style, else Inter in that style,
 * else Inter Regular. Each font loads once.
 */
let fontList: Promise<Map<string, string[]>> | undefined;

/** Every font family Figma can use here (its own and the locally installed ones) with its style names. */
function familyStyles(): Promise<Map<string, string[]>> {
  fontList ??= figma.listAvailableFontsAsync().then((fonts) => {
    const map = new Map<string, string[]>();
    for (const { fontName } of fonts) map.set(fontName.family, [...(map.get(fontName.family) ?? []), fontName.style]);
    return map;
  });
  return fontList;
}

export function loadFont(
  family: string,
  style: string,
  alternate?: string,
): Promise<{ font: FontName; fellBack: boolean }> {
  const key = `${family}\u0000${style}\u0000${alternate ?? ""}`;
  let loading = fontCache.get(key);
  if (!loading) {
    loading = (async () => {
      const styles = await familyStyles();
      const pick = (f: string) => ({ family: f, style: closestStyle(style, styles.get(f) ?? []) ?? style });
      const candidates: FontName[] = [
        pick(family),
        ...(alternate && alternate !== family ? [pick(alternate)] : []),
        pick("Inter"),
        { family: "Inter", style: "Regular" },
      ];
      for (const [i, font] of candidates.entries()) {
        try {
          await figma.loadFontAsync(font);
          return { font, fellBack: i > 0 };
        } catch {
          // try the next candidate
        }
      }
      throw new BridgeError("FIGMA_ERROR", `could not load ${family} ${style} or the Inter fallback`);
    })();
    fontCache.set(key, loading);
  }
  return loading;
}

// --- placement ---

interface Placement {
  parent?: string;
  x?: number;
  y?: number;
  name?: string;
}

/** Appends to the parent (default: current page); on a page, missing x/y centre the node in the viewport. */
export async function place<T extends SceneNode>(node: T, input: Placement): Promise<T> {
  const parent = input.parent ? await requireContainer(input.parent) : figma.currentPage;
  parent.appendChild(node);
  if (input.name) node.name = input.name;
  if (parent.type === "PAGE") {
    const { x, y } = figma.viewport.center;
    node.x = input.x ?? Math.round(x - node.width / 2);
    node.y = input.y ?? Math.round(y - node.height / 2);
  } else {
    if (input.x !== undefined) node.x = input.x;
    if (input.y !== undefined) node.y = input.y;
  }
  return node;
}

export type ShapeInput = Placement & {
  width: number;
  height: number;
  fills?: PaintInput[];
  strokes?: PaintInput[];
  strokeWeight?: number;
};

export function applyShape(node: SceneNode & GeometryMixin & LayoutMixin, input: ShapeInput) {
  node.resize(input.width, input.height);
  if (input.fills) node.fills = toPaints(input.fills);
  if (input.strokes) node.strokes = toPaints(input.strokes);
  if (input.strokeWeight !== undefined) node.strokeWeight = input.strokeWeight;
}

// --- create ---

export async function createFrame(input: OpInput<"create_frame">) {
  const node = figma.createFrame();
  applyShape(node, input);
  if (input.cornerRadius !== undefined) applyRadius(node, input.cornerRadius);
  if (input.clipsContent !== undefined) node.clipsContent = input.clipsContent;
  await place(node, input);
  if (input.autoLayout) applyAutoLayout(node, input.autoLayout);
  return summarize(node);
}

export async function createRectangle(input: OpInput<"create_rectangle">) {
  const node = figma.createRectangle();
  applyShape(node, input);
  if (input.cornerRadius !== undefined) applyRadius(node, input.cornerRadius);
  return summarize(await place(node, input));
}

export async function createEllipse(input: OpInput<"create_ellipse">) {
  const node = figma.createEllipse();
  applyShape(node, input);
  return summarize(await place(node, input));
}

const TEXT_ALIGN = { left: "LEFT", center: "CENTER", right: "RIGHT", justified: "JUSTIFIED" } as const;

export async function createText(input: OpInput<"create_text">) {
  const { font, fellBack } = await loadFont(input.fontFamily, input.fontStyle);
  const node = figma.createText();
  node.fontName = font;
  node.characters = input.text;
  node.fontSize = input.fontSize;
  node.fills = toPaints([{ type: "solid", color: input.color }]);
  if (input.align) node.textAlignHorizontal = TEXT_ALIGN[input.align];
  if (input.lineHeight) node.lineHeight = { unit: "PIXELS", value: input.lineHeight };
  if (input.width) {
    node.textAutoResize = "HEIGHT";
    node.resize(input.width, node.height);
  } else node.textAutoResize = "WIDTH_AND_HEIGHT";
  await place(node, input);
  return { ...summarize(node), font, fellBack };
}

export async function createSvgNode(input: OpInput<"create_svg_node">) {
  let node: FrameNode;
  try {
    node = figma.createNodeFromSvg(input.svg);
  } catch (err) {
    throw new BridgeError("INVALID_INPUT", `invalid SVG: ${err instanceof Error ? err.message : err}`);
  }
  return summarize(await place(node, input));
}

// --- style ---

export async function setAutoLayout(input: OpInput<"set_auto_layout">) {
  const node = await requireNode(input.id);
  applyAutoLayout(node, input);
  return summarize(node);
}

async function requireWith<K extends string>(id: string, prop: K): Promise<SceneNode & Record<K, unknown>> {
  const node = await requireNode(id);
  if (!(prop in node)) throw new BridgeError("INVALID_INPUT", `${node.type} has no ${prop}`);
  return node as SceneNode & Record<K, unknown>;
}

export async function setFills(input: OpInput<"set_fills">) {
  const node = (await requireWith(input.id, "fills")) as SceneNode & MinimalFillsMixin;
  node.fills = toPaints(input.fills);
  return summarize(node);
}

export async function setStrokes(input: OpInput<"set_strokes">) {
  const node = (await requireWith(input.id, "strokes")) as SceneNode & MinimalStrokesMixin;
  node.strokes = toPaints(input.strokes);
  if (input.weight !== undefined) node.strokeWeight = input.weight;
  if (input.align)
    node.strokeAlign = input.align === "inside" ? "INSIDE" : input.align === "outside" ? "OUTSIDE" : "CENTER";
  return summarize(node);
}

export async function setEffects(input: OpInput<"set_effects">) {
  const node = (await requireWith(input.id, "effects")) as SceneNode & BlendMixin;
  node.effects = toEffects(input.effects);
  return summarize(node);
}

export async function setCornerRadius(input: OpInput<"set_corner_radius">) {
  const node = await requireNode(input.id);
  applyRadius(node, input.radius);
  return summarize(node);
}

// --- layout ---

export async function resize(input: OpInput<"resize">) {
  const node = (await requireWith(input.id, "resize")) as SceneNode & LayoutMixin;
  node.resize(input.width, input.height);
  return summarize(node);
}

export async function move(input: OpInput<"move">) {
  const node = await requireNode(input.id);
  node.x = input.x;
  node.y = input.y;
  return summarize(node);
}

export async function rename(input: OpInput<"rename">) {
  const node = await requireNode(input.id);
  node.name = input.name;
  return summarize(node);
}

export async function reparent(input: OpInput<"reparent">) {
  const node = await requireNode(input.id);
  const parent = await requireContainer(input.parent);
  if (input.index !== undefined) parent.insertChild(Math.min(input.index, parent.children.length), node);
  else parent.appendChild(node);
  return summarize(node);
}

export async function deleteNode(input: OpInput<"delete_node">) {
  const node = await requireNode(input.id);
  const { id, name, type } = node;
  node.remove();
  return { id, name, type, deleted: true };
}

export async function createPage(input: OpInput<"create_page">) {
  await figma.loadAllPagesAsync();
  const page = figma.root.children.find((p) => p.name === input.name) ?? figma.createPage();
  page.name = input.name;
  await figma.setCurrentPageAsync(page);
  return { id: page.id, name: page.name, type: page.type };
}

export async function setText(input: OpInput<"set_text">) {
  const node = await requireNode(input.id);
  if (node.type !== "TEXT") throw new BridgeError("INVALID_INPUT", `${node.type} is not a text layer`);
  await replaceText(node, input.text);
  return summarize(node);
}

/**
 * Sets a text layer's characters. A single line in a fixed-width box (most synced components) would be cut off: it
 * sizes to its text, and the fixed-width frames up to the instance or component it sits in widen by the same amount.
 */
export async function replaceText(node: TextNode, text: string) {
  // every font used in the layer must be loaded before its characters can change
  const fonts = node.characters.length ? node.getRangeAllFontNames(0, node.characters.length) : [];
  await Promise.all((fonts.length ? fonts : [node.fontName as FontName]).map((f) => figma.loadFontAsync(f)));
  const before = node.width;
  node.characters = text;
  // the layer is named after its text (a "Save changes" button's label, not the component's own "Start Line 2")
  try {
    node.name = text.slice(0, 60);
  } catch {
    // a layer name Figma does not accept as an override
  }
  if (node.textAutoResize !== "HEIGHT" || !text.includes("\n")) {
    if (node.textAutoResize === "NONE" || node.textAutoResize === "TRUNCATE") node.textAutoResize = "WIDTH_AND_HEIGHT";
    if (node.textAutoResize === "HEIGHT" && node.height > (node.fontSize === figma.mixed ? 14 : node.fontSize) * 2) {
      node.textAutoResize = "WIDTH_AND_HEIGHT";
    }
  }
  const grow = node.width - before;
  if (grow > 0.5) {
    for (let p = node.parent; p && "resize" in p; p = p.parent) {
      const frame = p as SceneNode & LayoutMixin & Partial<AutoLayoutMixin>;
      if (frame.layoutMode === undefined || frame.layoutMode === "NONE" || frame.primaryAxisSizingMode === "FIXED") {
        if (frame.width < node.absoluteBoundingBox!.x + node.width - frame.absoluteBoundingBox!.x) {
          frame.resize(frame.width + grow, frame.height);
        }
      }
      if (p.type === "INSTANCE" || p.type === "COMPONENT") break;
    }
  }
}
