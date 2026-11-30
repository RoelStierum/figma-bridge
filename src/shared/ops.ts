import { z } from "zod";

const NodeId = z.string().min(1).describe("Figma node id, e.g. 12:34");

/**
 * Every operation the plugin understands: its input schema and a short description.
 * MCP tools and `batch` validate against these; the plugin validates again before touching the file.
 */
export const ops = {
  get_selection: {
    description: "List the selected nodes on the current page.",
    input: z.object({}),
  },
  export_node_image: {
    description: "Render a node as PNG (returned as an image) or SVG markup, to check work visually.",
    input: z.object({
      id: NodeId,
      format: z.enum(["png", "svg"]).default("png"),
      scale: z.number().min(0.1).max(4).default(1),
    }),
  },
} as const;

export type OpName = keyof typeof ops;
export type OpInput<N extends OpName> = z.infer<(typeof ops)[N]["input"]>;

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

export interface OpResults {
  get_selection: { page: string; nodes: NodeSummary[] };
  export_node_image: { format: "png" | "svg"; data: string };
}
