import { z } from "zod";

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 3055;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_FRAME_CHARS = 512 * 1024;

export const CLOSE_PROTOCOL = 4400;
export const CLOSE_PAIRING_EXPIRED = 4408;
export const CLOSE_REPLACED = 4409;

export const ErrorCode = z.enum([
  "TIMEOUT",
  "NOT_CONNECTED",
  "INVALID_INPUT",
  "NODE_NOT_FOUND",
  "FIGMA_ERROR",
  "PAIRING_FAILED",
  "PLAN_LIMIT",
  "EVAL_DISABLED",
  "UNKNOWN_OPERATION",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const BridgeErrorShape = z.object({ code: ErrorCode, message: z.string() });

export class BridgeError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
  }

  /** Any thrown value as a structured error; unknown errors become `fallback`. */
  static shape(err: unknown, fallback: ErrorCode = "FIGMA_ERROR"): z.infer<typeof BridgeErrorShape> {
    if (err instanceof BridgeError) return { code: err.code, message: err.message };
    return { code: fallback, message: err instanceof Error ? err.message : String(err) };
  }
}

/** First frame from the plugin. Without a valid token the server answers with a pairing code. */
export const HelloFrame = z.object({
  type: z.literal("hello"),
  token: z.string().optional(),
  fileName: z.string(),
  editorType: z.string(),
});
export type HelloFrame = z.infer<typeof HelloFrame>;

/** Server -> plugin. `pair`: show this code to the user; `paired`: store this token; `welcome`: ready. */
export const ServerFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pair"), code: z.string() }),
  z.object({ type: z.literal("paired"), token: z.string() }),
  z.object({ type: z.literal("welcome"), protocol: z.number() }),
]);
export type ServerFrame = z.infer<typeof ServerFrame>;

export const RequestFrame = z.object({
  v: z.literal(PROTOCOL_VERSION),
  id: z.string().min(1),
  type: z.string().min(1),
  payload: z.unknown(),
});
export type RequestFrame = z.infer<typeof RequestFrame>;

export const ResponseFrame = z.discriminatedUnion("ok", [
  z.object({ id: z.string(), ok: z.literal(true), result: z.unknown() }),
  z.object({ id: z.string(), ok: z.literal(false), error: BridgeErrorShape }),
]);
export type ResponseFrame = z.infer<typeof ResponseFrame>;

export const ProgressFrame = z.object({
  id: z.string(),
  progress: z.object({ done: z.number(), total: z.number(), label: z.string().optional() }),
});
export type ProgressFrame = z.infer<typeof ProgressFrame>;

export const ChunkFrame = z.object({
  id: z.string(),
  chunk: z.object({ i: z.number().int().nonnegative(), n: z.number().int().positive(), data: z.string() }),
});
export type ChunkFrame = z.infer<typeof ChunkFrame>;

export const FileInfoFrame = z.object({ type: z.literal("file"), fileName: z.string() });

/** Serializes a frame, splitting it into chunk frames when it is larger than `maxChars`. */
export function encodeFrame(frame: { id: string } | object, maxChars = MAX_FRAME_CHARS): string[] {
  const json = JSON.stringify(frame);
  if (json.length <= maxChars) return [json];
  const id = (frame as { id?: string }).id ?? "";
  const n = Math.ceil(json.length / maxChars);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    out.push(JSON.stringify({ id, chunk: { i, n, data: json.slice(i * maxChars, (i + 1) * maxChars) } }));
  }
  return out;
}

/** Collects chunk frames per id and returns the parsed frame once all parts arrived. */
export class ChunkAssembler {
  private parts = new Map<string, string[]>();

  /** Returns the parsed message, or undefined while chunks are still outstanding. */
  accept(raw: string): unknown {
    const message: unknown = JSON.parse(raw);
    const chunk = ChunkFrame.safeParse(message);
    if (!chunk.success) return message;
    const { id, chunk: c } = chunk.data;
    let parts = this.parts.get(id);
    if (!parts) {
      parts = new Array<string>(c.n);
      this.parts.set(id, parts);
    }
    parts[c.i] = c.data;
    for (let i = 0; i < c.n; i++) if (parts[i] === undefined) return undefined;
    this.parts.delete(id);
    return JSON.parse(parts.join(""));
  }

  drop(id: string) {
    this.parts.delete(id);
  }
}
