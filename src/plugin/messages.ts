import type { ProgressFrame, RequestFrame, ResponseFrame } from "../shared/protocol.js";

/** Messages between the UI iframe (which owns the WebSocket) and the sandbox (which owns the document). */
export type UiToCode =
  { kind: "token:get" } | { kind: "token:set"; token: string } | { kind: "request"; frame: RequestFrame };

export type CodeToUi =
  | { kind: "token"; token: string }
  | { kind: "file"; fileName: string; editorType: string }
  | { kind: "frame"; frame: ResponseFrame | ProgressFrame };
