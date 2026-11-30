import { z } from "zod";
import { HEX_PATTERN } from "./color.js";

const NodeId = z.string().min(1).describe("Node id (e.g. 12:34), or @name of a node created earlier in the same batch");
const Hex = z.string().regex(HEX_PATTERN, "use #RGB, #RRGGBB or #RRGGBBAA").describe("Hex color, e.g. #1E3A8A");
const Size = z.number().positive();

export const Paint = z.discriminatedUnion("type", [
  z.object({ type: z.literal("solid"), color: Hex, opacity: z.number().min(0).max(1).optional() }),
  z.object({
    type: z.literal("linear-gradient"),
    angle: z.number().default(180).describe("CSS degrees: 0 = to top, 90 = to right, 180 = to bottom"),
    stops: z.array(z.object({ position: z.number().min(0).max(1), color: Hex })).min(2),
  }),
]);
export type Paint = z.infer<typeof Paint>;

export const Effect = z.discriminatedUnion("type", [
  z.object({
    type: z.enum(["drop-shadow", "inner-shadow"]),
    color: Hex.default("#00000040"),
    x: z.number().default(0),
    y: z.number().default(4),
    blur: z.number().min(0).default(8),
    spread: z.number().default(0),
  }),
  z.object({ type: z.enum(["layer-blur", "background-blur"]), radius: z.number().min(0) }),
]);
export type Effect = z.infer<typeof Effect>;

const Radius = z.union([
  z.number().min(0),
  z.object({
    topLeft: z.number().min(0).default(0),
    topRight: z.number().min(0).default(0),
    bottomRight: z.number().min(0).default(0),
    bottomLeft: z.number().min(0).default(0),
  }),
]);

const Sizing = z.enum(["fixed", "hug", "fill"]);

export const AutoLayout = z.object({
  direction: z.enum(["horizontal", "vertical", "none"]),
  gap: z.number().optional(),
  padding: z
    .union([
      z.number(),
      z.object({ top: z.number(), right: z.number(), bottom: z.number(), left: z.number() }).partial(),
    ])
    .optional(),
  primaryAlign: z.enum(["start", "center", "end", "space-between"]).optional(),
  counterAlign: z.enum(["start", "center", "end", "baseline"]).optional(),
  wrap: z.boolean().optional(),
  width: Sizing.optional().describe("hug only on auto-layout frames; fill only inside an auto-layout parent"),
  height: Sizing.optional(),
});
export type AutoLayout = z.infer<typeof AutoLayout>;

/** Where a new node goes. Default: top level of the current page, centred in the viewport. */
const Placement = {
  parent: NodeId.optional().describe("Frame/group/page to put the node in; default the current page"),
  x: z.number().optional(),
  y: z.number().optional(),
  name: z.string().optional(),
};

const Shape = {
  ...Placement,
  width: Size,
  height: Size,
  fills: z.array(Paint).optional(),
  strokes: z.array(Paint).optional(),
  strokeWeight: z.number().min(0).optional(),
};

/** A layer from @builder.io/html-to-figma: Figma-like node props, nested via `children`. */
export type Layer = { type: string; children?: Layer[] } & Record<string, unknown>;
const Layer: z.ZodType<Layer> = z.lazy(() => z.looseObject({ type: z.string(), children: z.array(Layer).optional() }));

/**
 * Every operation the plugin understands: its input schema and a short description.
 * Each entry is exposed as an MCP tool, and `batch` accepts any of them; the plugin validates again.
 */
export const ops = {
  get_document_info: {
    description: "File name, current page and the list of pages.",
    input: z.object({}),
  },
  get_selection: {
    description: "List the selected nodes on the current page.",
    input: z.object({}),
  },
  get_node: {
    description: "One node with its styles and children, down to `depth` levels.",
    input: z.object({ id: NodeId, depth: z.number().int().min(0).max(5).default(1) }),
  },
  find_nodes: {
    description: "Search nodes by name (substring), type and/or pluginData on the current page or the whole file.",
    input: z.object({
      name: z.string().optional(),
      types: z.array(z.string()).optional().describe("Figma node types, e.g. FRAME, TEXT, COMPONENT"),
      pluginData: z.object({ key: z.string(), value: z.string().optional() }).optional(),
      scope: z.enum(["page", "document"]).default("page"),
      limit: z.number().int().min(1).max(500).default(50),
    }),
  },
  export_node_image: {
    description: "Render a node as PNG (returned as an image) or SVG markup, to check work visually.",
    input: z.object({
      id: NodeId,
      format: z.enum(["png", "svg"]).default("png"),
      scale: z.number().min(0.1).max(4).default(1),
    }),
  },
  create_frame: {
    description: "Create a frame, optionally with auto layout.",
    input: z.object({
      ...Shape,
      cornerRadius: Radius.optional(),
      clipsContent: z.boolean().optional(),
      autoLayout: AutoLayout.optional(),
    }),
  },
  create_rectangle: {
    description: "Create a rectangle.",
    input: z.object({ ...Shape, cornerRadius: Radius.optional() }),
  },
  create_ellipse: {
    description: "Create an ellipse.",
    input: z.object(Shape),
  },
  create_text: {
    description: "Create a text layer. Loads the font; falls back to Inter when it is not available.",
    input: z.object({
      ...Placement,
      text: z.string(),
      fontFamily: z.string().default("Inter"),
      fontStyle: z.string().default("Regular").describe("Figma style name, e.g. Regular, Medium, Semi Bold, Bold"),
      fontSize: z.number().positive().default(14),
      color: Hex.default("#000000"),
      width: Size.optional().describe("Fixed width; the text wraps. Default: grows with the text"),
      align: z.enum(["left", "center", "right", "justified"]).optional(),
      lineHeight: z.number().positive().optional().describe("Pixels"),
    }),
  },
  create_svg_node: {
    description: "Create a node from SVG markup.",
    input: z.object({ ...Placement, svg: z.string().min(1) }),
  },
  set_auto_layout: {
    description: "Set auto layout on a frame: direction, gap, padding, alignment, sizing.",
    input: AutoLayout.extend({ id: NodeId }),
  },
  set_fills: {
    description: "Replace a node's fills (solid colors and linear gradients). An empty list removes them.",
    input: z.object({ id: NodeId, fills: z.array(Paint) }),
  },
  set_strokes: {
    description: "Replace a node's strokes, with weight and alignment.",
    input: z.object({
      id: NodeId,
      strokes: z.array(Paint),
      weight: z.number().min(0).optional(),
      align: z.enum(["inside", "center", "outside"]).optional(),
    }),
  },
  set_effects: {
    description: "Replace a node's effects: drop/inner shadows and blurs.",
    input: z.object({ id: NodeId, effects: z.array(Effect) }),
  },
  set_corner_radius: {
    description: "Set one radius for all corners, or one per corner.",
    input: z.object({ id: NodeId, radius: Radius }),
  },
  resize: {
    description: "Resize a node.",
    input: z.object({ id: NodeId, width: Size, height: Size }),
  },
  move: {
    description: "Move a node to x/y within its parent.",
    input: z.object({ id: NodeId, x: z.number(), y: z.number() }),
  },
  rename: {
    description: "Rename a node.",
    input: z.object({ id: NodeId, name: z.string().min(1) }),
  },
  reparent: {
    description: "Move a node into another frame, group or page, optionally at a child index.",
    input: z.object({ id: NodeId, parent: NodeId, index: z.number().int().min(0).optional() }),
  },
  delete_node: {
    description: "Delete a node.",
    input: z.object({ id: NodeId }),
  },
  import_layer_tree: {
    description: "Build nodes from @builder.io/html-to-figma output, wrapped in one frame.",
    input: z.object({ ...Placement, layers: z.array(Layer).min(1) }),
    timeoutMs: 120_000,
  },
} as const;

export type OpName = keyof typeof ops;
export type OpInput<N extends OpName> = z.infer<(typeof ops)[N]["input"]>;

const RefName = z
  .string()
  .regex(/^[A-Za-z_][\w-]*$/, "letters, digits, _ and -")
  .describe("Name this op's result; later ops use it as @name in id/parent");

export const batchOp = {
  description:
    "Run many operations in one round trip, in order. Name a created node with `ref` and use it later as @ref.",
  input: z.object({
    operations: z
      .array(
        z.object({
          op: z.enum(Object.keys(ops) as [OpName, ...OpName[]]),
          args: z.record(z.string(), z.unknown()).default({}),
          ref: RefName.optional(),
        }),
      )
      .min(1)
      .max(500),
    stopOnError: z.boolean().default(true),
  }),
  timeoutMs: 300_000,
};
export type BatchInput = z.infer<typeof batchOp.input>;

/** Replaces `@name` in the `id` and `parent` fields with the node id an earlier batch op produced. */
export function resolveRefs(args: Record<string, unknown>, refs: Map<string, string>): Record<string, unknown> {
  const out = { ...args };
  for (const key of ["id", "parent"]) {
    const value = out[key];
    if (typeof value !== "string" || !value.startsWith("@")) continue;
    const id = refs.get(value.slice(1));
    if (!id) throw new Error(`unknown ref ${value}; name it with "ref" on an earlier operation`);
    out[key] = id;
  }
  return out;
}

export const NodeSummary = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  x: z.number().optional(),
  y: z.number().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  childCount: z.number().optional(),
});
export type NodeSummary = z.infer<typeof NodeSummary>;

export interface BatchResult {
  results: (
    | { index: number; op: string; ok: true; result: unknown }
    | { index: number; op: string; ok: false; error: { code: string; message: string } }
  )[];
  refs: Record<string, string>;
}

export interface OpResults {
  get_selection: { page: string; nodes: NodeSummary[] };
  export_node_image: { format: "png" | "svg"; data: string };
}
