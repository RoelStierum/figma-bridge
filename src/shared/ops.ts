import { z } from "zod";
import { ImageAsset } from "../export/format.js";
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
  create_page: {
    description: "Create a page (or reuse one with that name) and make it the current page.",
    input: z.object({ name: z.string().min(1) }),
  },
  set_text: {
    description: "Change a text layer's text, also inside an instance (as an override). Keeps its font and style.",
    input: z.object({ id: NodeId, text: z.string() }),
  },
  import_layer_tree: {
    description: "Build nodes from @builder.io/html-to-figma output, wrapped in one frame.",
    input: z.object({
      ...Placement,
      layers: z.array(Layer).min(1),
      images: z
        .record(z.string(), ImageAsset)
        .optional()
        .describe("Images the layers' IMAGE paints reference by imageRef (as in a figma-bridge export)"),
    }),
    timeoutMs: 120_000,
  },
  list_local_components: {
    description: "Components and component sets in this file, with their variants and component properties.",
    input: z.object({ scope: z.enum(["page", "document"]).default("page"), name: z.string().optional() }),
  },
  create_component: {
    description:
      "Create a component from scratch (like create_frame), or turn an existing node into one with fromNode.",
    input: z
      .object({
        ...Placement,
        fromNode: NodeId.optional().describe("Convert this node into a component instead of creating a new one"),
        width: Size.optional(),
        height: Size.optional(),
        fills: z.array(Paint).optional(),
        strokes: z.array(Paint).optional(),
        strokeWeight: z.number().min(0).optional(),
        cornerRadius: Radius.optional(),
        autoLayout: AutoLayout.optional(),
      })
      .refine((v) => v.fromNode || (v.width && v.height), "give fromNode, or width and height"),
  },
  combine_as_variants: {
    description: 'Combine components into a component set. variantProps renames each one "Prop=Value, ...".',
    input: z
      .object({
        ids: z.array(NodeId).min(1).describe("Component ids"),
        variantProps: z
          .array(z.record(z.string(), z.union([z.string(), z.boolean()])))
          .optional()
          .describe("One props object per id, same order, e.g. {State: 'Open', Size: 'L'}"),
        parent: Placement.parent,
        name: z.string().optional(),
      })
      .refine((v) => !v.variantProps || v.variantProps.length === v.ids.length, "variantProps needs one entry per id"),
  },
  add_component_property: {
    description:
      "Add a BOOLEAN, TEXT, INSTANCE_SWAP or VARIANT property to a component or set; optionally bind it to a child layer.",
    input: z.object({
      id: NodeId.describe("Component or component set (VARIANT only on sets)"),
      name: z.string().min(1),
      type: z.enum(["BOOLEAN", "TEXT", "INSTANCE_SWAP", "VARIANT"]),
      defaultValue: z.union([z.string(), z.boolean()]).describe("INSTANCE_SWAP: a component id"),
      bindTo: NodeId.optional().describe(
        "Child layer: BOOLEAN drives visible, TEXT its text, INSTANCE_SWAP the instance",
      ),
    }),
  },
  create_instance: {
    description: "Place an instance of a component, or of the variant of a component set matching `variant`.",
    input: z.object({
      ...Placement,
      componentId: NodeId,
      variant: z.record(z.string(), z.string()).optional().describe("For a component set, e.g. {State: 'Open'}"),
    }),
  },
  set_instance_properties: {
    description: "Set an instance's component properties by plain name (Label) or full key (Label#12:0).",
    input: z.object({ id: NodeId, properties: z.record(z.string(), z.union([z.string(), z.boolean()])) }),
  },
  list_variables: {
    description: "Local variable collections with their modes, variables and values per mode (colors as hex).",
    input: z.object({ collection: z.string().optional().describe("Only collections whose name contains this") }),
  },
  create_variable_collection: {
    description: "Create a variable collection with named modes (the free Starter plan allows only one mode).",
    input: z.object({ name: z.string().min(1), modes: z.array(z.string().min(1)).min(1).default(["Default"]) }),
  },
  create_variable: {
    description: "Create a variable with a value per mode name. Colors as hex.",
    input: z.object({
      collectionId: NodeId,
      name: z.string().min(1).describe("Slashes group variables, e.g. color/surface"),
      type: z.enum(["COLOR", "FLOAT", "STRING", "BOOLEAN"]),
      values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).describe("Mode name -> value"),
    }),
  },
  bind_variable: {
    description:
      "Bind a variable to a node's fill/stroke color or to a number field such as cornerRadius or itemSpacing.",
    input: z.object({
      id: NodeId,
      variableId: NodeId,
      field: z.enum([
        "fills",
        "strokes",
        "width",
        "height",
        "opacity",
        "cornerRadius",
        "topLeftRadius",
        "topRightRadius",
        "bottomLeftRadius",
        "bottomRightRadius",
        "itemSpacing",
        "paddingTop",
        "paddingRight",
        "paddingBottom",
        "paddingLeft",
        "strokeWeight",
        "visible",
        "characters",
      ]),
      index: z.number().int().min(0).default(0).describe("Which fill/stroke, for fills and strokes"),
    }),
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

/** Fields that hold an id; only these are scanned for `@name`, so text like "@user" stays text. */
const REF_FIELDS = ["id", "parent", "fromNode", "bindTo", "componentId", "collectionId", "variableId"];
const REF_LIST_FIELDS = ["ids"];

/** Replaces `@name` in id fields with the id an earlier batch op produced. */
export function resolveRefs(args: Record<string, unknown>, refs: Map<string, string>): Record<string, unknown> {
  const resolve = (value: unknown) => {
    if (typeof value !== "string" || !value.startsWith("@")) return value;
    const id = refs.get(value.slice(1));
    if (!id) throw new Error(`unknown ref ${value}; name it with "ref" on an earlier operation`);
    return id;
  };
  // Property values can be a component (INSTANCE_SWAP) or text that happens to start with "@",
  // so they only change when the name is a known ref.
  const soft = (value: unknown) =>
    typeof value === "string" && value.startsWith("@") ? (refs.get(value.slice(1)) ?? value) : value;
  const out = { ...args };
  for (const key of REF_FIELDS) if (key in out) out[key] = resolve(out[key]);
  for (const key of REF_LIST_FIELDS) if (Array.isArray(out[key])) out[key] = (out[key] as unknown[]).map(resolve);
  if ("defaultValue" in out) out.defaultValue = soft(out.defaultValue);
  if (out.properties && typeof out.properties === "object") {
    out.properties = Object.fromEntries(Object.entries(out.properties).map(([k, v]) => [k, soft(v)]));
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
