import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import {
  BridgeError,
  ChunkAssembler,
  CLOSE_PROTOCOL,
  CLOSE_REPLACED,
  CLOSE_UNAUTHORIZED,
  DEFAULT_PORT,
  DEFAULT_TIMEOUT_MS,
  encodeFrame,
  FileInfoFrame,
  HelloFrame,
  MAX_FRAME_CHARS,
  ProgressFrame,
  PROTOCOL_VERSION,
  ResponseFrame,
} from "../shared/protocol.js";
import { log as defaultLog, type Logger } from "./log.js";

export interface BridgeOptions {
  token: string;
  port?: number;
  host?: string;
  timeoutMs?: number;
  helloTimeoutMs?: number;
  maxFrameChars?: number;
  logger?: Logger;
}

export interface RequestOptions {
  timeoutMs?: number;
  onProgress?: (p: { done: number; total: number; label?: string }) => void;
}

interface Pending {
  resolve(value: unknown): void;
  reject(err: BridgeError): void;
  timer: NodeJS.Timeout;
  onProgress?: RequestOptions["onProgress"];
}

interface Client {
  socket: WebSocket;
  fileName: string;
  editorType: string;
  assembler: ChunkAssembler;
}

export type BridgeState = "listening" | "port-in-use";

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

/** WebSocket server the Figma plugin connects to. One authenticated plugin at a time. */
export class Bridge {
  private wss?: WebSocketServer;
  private client?: Client;
  private pending = new Map<string, Pending>();
  private readonly tokenDigest: Buffer;
  private readonly log: Logger;
  private readonly opts: BridgeOptions;
  state: BridgeState | "stopped" = "stopped";

  constructor(opts: BridgeOptions) {
    this.opts = opts;
    this.tokenDigest = digest(opts.token);
    this.log = opts.logger ?? defaultLog;
  }

  /** Resolves "port-in-use" instead of throwing, so the MCP server stays up when another session owns the port. */
  start(): Promise<BridgeState> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host: this.opts.host ?? "127.0.0.1",
        port: this.opts.port ?? DEFAULT_PORT,
        // a chunk's data is a JSON slice: escaping and UTF-8 can grow it well past its char count
        maxPayload: 8 * (this.opts.maxFrameChars ?? MAX_FRAME_CHARS) + 1024,
      });
      wss.once("listening", () => {
        this.wss = wss;
        this.state = "listening";
        wss.on("connection", (socket) => this.onConnection(socket));
        resolve("listening");
      });
      wss.once("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE") {
          this.state = "port-in-use";
          resolve("port-in-use");
        } else reject(err);
      });
    });
  }

  get port(): number | undefined {
    return (this.wss?.address() as AddressInfo | undefined)?.port;
  }

  status() {
    return {
      state: this.state,
      connected: Boolean(this.client),
      fileName: this.client?.fileName,
      editorType: this.client?.editorType,
    };
  }

  async request<T = unknown>(type: string, payload: unknown, opts: RequestOptions = {}): Promise<T> {
    const client = this.client;
    if (!client) {
      const why =
        this.state === "port-in-use"
          ? "bridge owned by another process (port in use); use the session that started first"
          : "no Figma plugin connected; open the figma-bridge plugin in Figma";
      throw new BridgeError("NOT_CONNECTED", why);
    }
    const id = randomUUID();
    const timeoutMs = opts.timeoutMs ?? this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        client.assembler.drop(id);
        reject(new BridgeError("TIMEOUT", `${type} did not answer within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, onProgress: opts.onProgress });
      for (const part of encodeFrame({ v: PROTOCOL_VERSION, id, type, payload }, this.opts.maxFrameChars)) {
        client.socket.send(part);
      }
    });
  }

  async close() {
    this.rejectAll("bridge closed");
    this.client?.socket.close();
    await new Promise<void>((resolve) => (this.wss ? this.wss.close(() => resolve()) : resolve()));
    this.state = "stopped";
  }

  private onConnection(socket: WebSocket) {
    let authed = false;
    const helloTimer = setTimeout(
      () => socket.close(CLOSE_PROTOCOL, "hello expected"),
      this.opts.helloTimeoutMs ?? 5000,
    );
    const assembler = new ChunkAssembler();

    socket.on("message", (data) => {
      let message: unknown;
      try {
        message = assembler.accept(data.toString());
      } catch {
        socket.close(CLOSE_PROTOCOL, "invalid json");
        return;
      }
      if (message === undefined) return;

      if (!authed) {
        const hello = HelloFrame.safeParse(message);
        if (!hello.success) {
          socket.close(CLOSE_PROTOCOL, "hello expected");
          return;
        }
        clearTimeout(helloTimer);
        if (!timingSafeEqual(digest(hello.data.token), this.tokenDigest)) {
          this.log.warn("rejected plugin connection: wrong token");
          socket.close(CLOSE_UNAUTHORIZED, "wrong token");
          return;
        }
        authed = true;
        this.attach({ socket, fileName: hello.data.fileName, editorType: hello.data.editorType, assembler });
        return;
      }
      this.onMessage(message);
    });

    socket.on("close", () => {
      clearTimeout(helloTimer);
      if (this.client?.socket === socket) {
        this.client = undefined;
        this.rejectAll("plugin disconnected");
        this.log.info("plugin disconnected");
      }
    });
    socket.on("error", (err) => this.log.warn(`socket error: ${err.message}`));
  }

  private attach(client: Client) {
    const previous = this.client;
    this.client = client;
    if (previous) {
      this.rejectAll("plugin connection replaced");
      previous.socket.close(CLOSE_REPLACED, "replaced by a newer plugin window");
    }
    client.socket.send(JSON.stringify({ type: "welcome", protocol: PROTOCOL_VERSION }));
    this.log.info(`plugin connected: ${client.fileName} (${client.editorType})`);
  }

  private onMessage(message: unknown) {
    const file = FileInfoFrame.safeParse(message);
    if (file.success) {
      if (this.client) this.client.fileName = file.data.fileName;
      return;
    }
    const progress = ProgressFrame.safeParse(message);
    if (progress.success) {
      this.pending.get(progress.data.id)?.onProgress?.(progress.data.progress);
      return;
    }
    const response = ResponseFrame.safeParse(message);
    if (!response.success) {
      this.log.warn("ignored malformed frame from plugin");
      return;
    }
    const entry = this.pending.get(response.data.id);
    if (!entry) return;
    this.pending.delete(response.data.id);
    clearTimeout(entry.timer);
    if (response.data.ok) entry.resolve(response.data.result);
    else entry.reject(new BridgeError(response.data.error.code, response.data.error.message));
  }

  private rejectAll(reason: string) {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new BridgeError("NOT_CONNECTED", reason));
      this.pending.delete(id);
    }
  }
}
