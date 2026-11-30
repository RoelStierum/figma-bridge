import type { NodeSummary, OpInput, OpResults } from "../../shared/ops.js";
import { BridgeError } from "../../shared/protocol.js";

export function summarize(node: SceneNode): NodeSummary {
  return {
    id: node.id,
    name: node.name,
    type: node.type,
    x: "x" in node ? node.x : undefined,
    y: "y" in node ? node.y : undefined,
    width: "width" in node ? node.width : undefined,
    height: "height" in node ? node.height : undefined,
    childCount: "children" in node ? node.children.length : undefined,
  };
}

export async function requireSceneNode(id: string): Promise<SceneNode> {
  const node = await figma.getNodeByIdAsync(id);
  if (!node || node.type === "DOCUMENT" || node.type === "PAGE") {
    throw new BridgeError("NODE_NOT_FOUND", `no layer with id ${id}`);
  }
  return node as SceneNode;
}

export async function getSelection(): Promise<OpResults["get_selection"]> {
  return { page: figma.currentPage.name, nodes: figma.currentPage.selection.map(summarize) };
}

export async function exportNodeImage(input: OpInput<"export_node_image">): Promise<OpResults["export_node_image"]> {
  const node = await requireSceneNode(input.id);
  if (input.format === "svg") {
    return { format: "svg", data: await node.exportAsync({ format: "SVG_STRING" }) };
  }
  const bytes = await node.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: input.scale } });
  return { format: "png", data: figma.base64Encode(bytes) };
}
