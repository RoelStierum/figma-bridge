import { ops, type OpName } from "../shared/ops.js";
import { BridgeError, type RequestFrame, type ResponseFrame } from "../shared/protocol.js";
import { exportNodeImage, getSelection } from "./handlers/read.js";
import type { CodeToUi, UiToCode } from "./messages.js";

const TOKEN_KEY = "figma-bridge:token";

export interface OpContext {
  progress(done: number, total: number, label?: string): void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const handlers: Record<OpName, (input: any, ctx: OpContext) => Promise<unknown>> = {
  get_selection: getSelection,
  export_node_image: exportNodeImage,
};

function post(message: CodeToUi) {
  figma.ui.postMessage(message);
}

async function handle(frame: RequestFrame): Promise<ResponseFrame> {
  const { id, type } = frame;
  try {
    if (!(type in ops)) throw new BridgeError("UNKNOWN_OPERATION", `unknown operation ${type}`);
    const name = type as OpName;
    const parsed = ops[name].input.safeParse(frame.payload ?? {});
    if (!parsed.success) throw new BridgeError("INVALID_INPUT", parsed.error.message);
    const ctx: OpContext = {
      progress: (done, total, label) => post({ kind: "frame", frame: { id, progress: { done, total, label } } }),
    };
    return { id, ok: true, result: await handlers[name](parsed.data, ctx) };
  } catch (err) {
    return { id, ok: false, error: BridgeError.shape(err) };
  }
}

figma.showUI(__html__, { width: 300, height: 196, themeColors: true });
post({ kind: "file", fileName: figma.root.name, editorType: figma.editorType });

figma.ui.onmessage = async (message: UiToCode) => {
  switch (message.kind) {
    case "token:get":
      post({ kind: "token", token: ((await figma.clientStorage.getAsync(TOKEN_KEY)) as string | undefined) ?? "" });
      break;
    case "token:set":
      await figma.clientStorage.setAsync(TOKEN_KEY, message.token);
      break;
    case "request":
      post({ kind: "frame", frame: await handle(message.frame) });
      break;
  }
};
