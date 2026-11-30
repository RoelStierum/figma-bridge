import { toHex } from "../../shared/color.js";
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

export async function requireNode(id: string): Promise<SceneNode> {
  const node = await figma.getNodeByIdAsync(id);
  if (!node || node.type === "DOCUMENT" || node.type === "PAGE") {
    throw new BridgeError("NODE_NOT_FOUND", `no layer with id ${id}`);
  }
  return node as SceneNode;
}

/** A frame, group, section, component or page that can hold children. */
export async function requireContainer(id: string): Promise<BaseNode & ChildrenMixin> {
  const node = await figma.getNodeByIdAsync(id);
  if (!node || !("appendChild" in node) || node.type === "DOCUMENT") {
    throw new BridgeError("NODE_NOT_FOUND", `no frame, group or page with id ${id}`);
  }
  return node as BaseNode & ChildrenMixin;
}

function paintsOut(paints: readonly Paint[] | PluginAPI["mixed"] | undefined) {
  if (!Array.isArray(paints)) return undefined;
  return (paints as readonly Paint[]).map((p) =>
    p.type === "SOLID" ? { type: "solid", color: toHex({ ...p.color, a: p.opacity ?? 1 }) } : { type: p.type },
  );
}

function detail(node: SceneNode, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = { ...summarize(node), visible: node.visible };
  if ("fills" in node) out.fills = paintsOut(node.fills);
  if ("strokes" in node && node.strokes.length) out.strokes = paintsOut(node.strokes);
  if ("cornerRadius" in node && node.cornerRadius !== figma.mixed && node.cornerRadius) {
    out.cornerRadius = node.cornerRadius;
  }
  if ("layoutMode" in node && node.layoutMode !== "NONE") {
    out.autoLayout = {
      direction: node.layoutMode.toLowerCase(),
      gap: node.itemSpacing,
      padding: [node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft],
    };
  }
  if (node.type === "TEXT") {
    out.text = node.characters;
    if (node.fontName !== figma.mixed) out.font = node.fontName;
    if (node.fontSize !== figma.mixed) out.fontSize = node.fontSize;
  }
  if ("children" in node && depth > 0) out.children = node.children.map((c) => detail(c, depth - 1));
  return out;
}

export async function getDocumentInfo() {
  return {
    name: figma.root.name,
    editorType: figma.editorType,
    currentPage: { id: figma.currentPage.id, name: figma.currentPage.name },
    pages: figma.root.children.map((p) => ({ id: p.id, name: p.name })),
  };
}

export async function getSelection(): Promise<OpResults["get_selection"]> {
  return { page: figma.currentPage.name, nodes: figma.currentPage.selection.map(summarize) };
}

export async function getNode(input: OpInput<"get_node">) {
  return detail(await requireNode(input.id), input.depth);
}

export async function findNodes(input: OpInput<"find_nodes">) {
  if (input.scope === "document") await figma.loadAllPagesAsync();
  const pages = input.scope === "document" ? figma.root.children : [figma.currentPage];
  const name = input.name?.toLowerCase();
  const types = input.types?.map((t) => t.toUpperCase());
  const found: (NodeSummary & { page: string })[] = [];
  for (const page of pages) {
    const matches = page.findAll((node) => {
      if (name && !node.name.toLowerCase().includes(name)) return false;
      if (types && !types.includes(node.type)) return false;
      if (input.pluginData) {
        const value = node.getPluginData(input.pluginData.key);
        if (!value || (input.pluginData.value !== undefined && value !== input.pluginData.value)) return false;
      }
      return true;
    });
    for (const node of matches) {
      if (found.length >= input.limit) return { nodes: found, truncated: true };
      found.push({ ...summarize(node), page: page.name });
    }
  }
  return { nodes: found, truncated: false };
}

export async function exportNodeImage(input: OpInput<"export_node_image">): Promise<OpResults["export_node_image"]> {
  const node = await requireNode(input.id);
  if (input.format === "svg") {
    return { format: "svg", data: await node.exportAsync({ format: "SVG_STRING" }) };
  }
  const bytes = await node.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: input.scale } });
  return { format: "png", data: figma.base64Encode(bytes) };
}
