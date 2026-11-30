import type { ProgressFrame, RequestFrame, ResponseFrame } from "../shared/protocol.js";

/** Messages between the UI iframe (which owns the WebSocket) and the sandbox (which owns the document). */
export type ConnectionState = "connecting" | "connected" | "disconnected" | "pairing" | "replaced";

export type UiToCode =
  | { kind: "token:get" }
  | { kind: "token:set"; token: string }
  | { kind: "request"; frame: RequestFrame }
  | { kind: "state"; state: ConnectionState }
  | { kind: "toggle" };

/** Passed to every handler; long operations report progress through it. */
export interface OpContext {
  progress(done: number, total: number, label?: string): void;
}

export type CodeToUi =
  | { kind: "token"; token: string }
  | { kind: "file"; fileName: string; editorType: string }
  | { kind: "layout"; compact: boolean }
  | { kind: "last"; text: string; count?: number }
  | { kind: "context"; page: string; selection: number }
  | { kind: "frame"; frame: ResponseFrame | ProgressFrame };
