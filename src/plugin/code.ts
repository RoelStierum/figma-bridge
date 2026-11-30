import { batchOp, ops, resolveRefs, type BatchResult, type OpName } from "../shared/ops.js";
import { BridgeError, type RequestFrame, type ResponseFrame } from "../shared/protocol.js";
import { syncOp } from "../shared/sync.js";
import { syncStorybook } from "./handlers/sync.js";
import * as components from "./handlers/components.js";
import { importLayerTree } from "./handlers/layer-tree.js";
import * as nodes from "./handlers/nodes.js";
import { exportNodeImage, findNodes, getDocumentInfo, getNode, getSelection } from "./handlers/read.js";
import * as variables from "./handlers/variables.js";
import type { CodeToUi, ConnectionState, OpContext, UiToCode } from "./messages.js";

const TOKEN_KEY = "figma-bridge:token";
const LAST_KEY = "figma-bridge:last-action";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const handlers: Record<OpName, (input: any, ctx: OpContext) => Promise<unknown>> = {
  get_document_info: getDocumentInfo,
  get_selection: getSelection,
  get_node: getNode,
  find_nodes: findNodes,
  export_node_image: exportNodeImage,
  create_frame: nodes.createFrame,
  create_rectangle: nodes.createRectangle,
  create_ellipse: nodes.createEllipse,
  create_text: nodes.createText,
  create_svg_node: nodes.createSvgNode,
  set_auto_layout: nodes.setAutoLayout,
  set_fills: nodes.setFills,
  set_strokes: nodes.setStrokes,
  set_effects: nodes.setEffects,
  set_corner_radius: nodes.setCornerRadius,
  resize: nodes.resize,
  move: nodes.move,
  rename: nodes.rename,
  reparent: nodes.reparent,
  delete_node: nodes.deleteNode,
  create_page: nodes.createPage,
  set_text: nodes.setText,
  import_layer_tree: importLayerTree,
  list_local_components: components.listLocalComponents,
  create_component: components.createComponent,
  combine_as_variants: components.combineAsVariants,
  add_component_property: components.addComponentProperty,
  create_instance: components.createInstance,
  set_instance_properties: components.setInstanceProperties,
  list_variables: variables.listVariables,
  create_variable_collection: variables.createVariableCollection,
  create_variable: variables.createVariable,
  bind_variable: variables.bindVariable,
};

const noProgress: OpContext = { progress: () => {} };

/** Validates against the op's schema, then runs its handler. */
async function run(name: string, payload: unknown, ctx: OpContext): Promise<unknown> {
  if (name === "batch") return runBatch(payload, ctx);
  if (name === "sync_storybook") {
    const parsed = syncOp.input.safeParse(payload ?? {});
    if (!parsed.success) throw new BridgeError("INVALID_INPUT", `sync_storybook: ${parsed.error.message}`);
    return syncStorybook(parsed.data, ctx);
  }
  if (!(name in ops)) throw new BridgeError("UNKNOWN_OPERATION", `unknown operation ${name}`);
  const op = name as OpName;
  const parsed = ops[op].input.safeParse(payload ?? {});
  if (!parsed.success) throw new BridgeError("INVALID_INPUT", `${op}: ${parsed.error.message}`);
  return handlers[op](parsed.data, ctx);
}

async function runBatch(payload: unknown, ctx: OpContext): Promise<BatchResult> {
  const parsed = batchOp.input.safeParse(payload ?? {});
  if (!parsed.success) throw new BridgeError("INVALID_INPUT", `batch: ${parsed.error.message}`);
  const { operations, stopOnError } = parsed.data;
  const refs = new Map<string, string>();
  const results: BatchResult["results"] = [];
  for (const [index, { op, args, ref }] of operations.entries()) {
    try {
      let resolved: Record<string, unknown>;
      try {
        resolved = resolveRefs(args, refs);
      } catch (err) {
        throw new BridgeError("INVALID_INPUT", (err as Error).message);
      }
      const result = await run(op, resolved, noProgress);
      const id = (result as { id?: unknown } | undefined)?.id;
      if (ref && typeof id === "string") refs.set(ref, id);
      results.push({ index, op, ok: true, result });
    } catch (err) {
      results.push({ index, op, ok: false, error: BridgeError.shape(err) });
      if (stopOnError) break;
    } finally {
      ctx.progress(index + 1, operations.length, op);
    }
  }
  return { results, refs: Object.fromEntries(refs) };
}

function post(message: CodeToUi) {
  figma.ui.postMessage(message);
}

async function handle(frame: RequestFrame): Promise<ResponseFrame> {
  const { id } = frame;
  const ctx: OpContext = {
    progress: (done, total, label) => post({ kind: "frame", frame: { id, progress: { done, total, label } } }),
  };
  try {
    return { id, ok: true, result: await run(frame.type, frame.payload, ctx) };
  } catch (err) {
    return { id, ok: false, error: BridgeError.shape(err) };
  }
}

// The plugin must keep running for the AI to reach the file. Without a window Figma pins a "Running … Cancel" bar,
// so it keeps a one-line strip instead; clicking it unfolds the details, and pairing or a lost server unfolds it.
const FULL = { width: 300, height: 300 };
const STRIP = { width: 280, height: 40 };
let compact = true;

function setCompact(next: boolean) {
  compact = next;
  const size = compact ? STRIP : FULL;
  figma.ui.resize(size.width, size.height);
  post({ kind: "layout", compact });
}

figma.showUI(__html__, { ...(compact ? STRIP : FULL), title: "figma-bridge · keep open", themeColors: true });
figma.root.setRelaunchData({ connect: "Let your AI tool read and edit this file" });
post({ kind: "file", fileName: figma.root.name, editorType: figma.editorType });
post({ kind: "layout", compact });
let actions = 0;
const postContext = () =>
  post({ kind: "context", page: figma.currentPage.name, selection: figma.currentPage.selection.length });
postContext();
figma.on("selectionchange", postContext);
figma.on("currentpagechange", postContext);
void figma.clientStorage.getAsync(LAST_KEY).then((last) => {
  if (typeof last === "string") post({ kind: "last", text: last });
});

function onState(state: ConnectionState) {
  if (state === "replaced") figma.closePlugin("figma-bridge moved to another Figma file");
  else if (state === "connected") setCompact(true);
  else if (state === "pairing" || state === "disconnected") setCompact(false);
}

figma.ui.onmessage = async (message: UiToCode) => {
  switch (message.kind) {
    case "token:get":
      post({ kind: "token", token: ((await figma.clientStorage.getAsync(TOKEN_KEY)) as string | undefined) ?? "" });
      break;
    case "token:set":
      await figma.clientStorage.setAsync(TOKEN_KEY, message.token);
      break;
    case "request": {
      const frame = await handle(message.frame);
      post({ kind: "frame", frame });
      // kept in clientStorage so the window still shows it after Figma restarts the plugin
      const last = `${message.frame.type}${frame.ok ? "" : " (failed)"} · ${new Date().toLocaleTimeString()}`;
      post({ kind: "last", text: last, count: ++actions });
      await figma.clientStorage.setAsync(LAST_KEY, last);
      break;
    }
    case "state":
      onState(message.state);
      break;
    case "toggle":
      setCompact(!compact);
      break;
  }
};
