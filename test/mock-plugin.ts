import WebSocket from "ws";
import { ChunkAssembler, encodeFrame, RequestFrame, ServerFrame, type ResponseFrame } from "../src/shared/protocol.js";

export type MockHandler = (
  frame: RequestFrame,
  progress: (done: number, total: number) => void,
) => Promise<ResponseFrame | "ignore"> | ResponseFrame | "ignore";

type Greeting = { type: "welcome" } | { type: "pair"; code: string } | { type: "closed"; code: number };

/** Speaks the plugin side of the bridge protocol, so the server can be tested without Figma. */
export class MockPlugin {
  readonly socket: WebSocket;
  readonly received: RequestFrame[] = [];
  /** Token handed over by a `paired` frame. */
  token?: string;
  private readonly closed: Promise<number>;
  private readonly server: ServerFrame[] = [];
  private waiters: (() => void)[] = [];

  constructor(
    port: number,
    handler: MockHandler = (f) => ({ id: f.id, ok: true, result: { echo: f.payload } }),
    maxFrameChars?: number,
  ) {
    this.socket = new WebSocket(`ws://127.0.0.1:${port}`);
    const assembler = new ChunkAssembler();
    this.closed = new Promise((resolve) => this.socket.on("close", resolve));
    this.socket.on("message", async (data) => {
      const message = assembler.accept(data.toString());
      const server = ServerFrame.safeParse(message);
      if (server.success) {
        if (server.data.type === "paired") this.token = server.data.token;
        this.server.push(server.data);
        for (const w of this.waiters.splice(0)) w();
        return;
      }
      const request = RequestFrame.safeParse(message);
      if (!request.success) return;
      this.received.push(request.data);
      const progress = (done: number, total: number) =>
        this.socket.send(JSON.stringify({ id: request.data.id, progress: { done, total } }));
      const response = await handler(request.data, progress);
      if (response === "ignore") return;
      for (const part of encodeFrame(response, maxFrameChars)) this.socket.send(part);
    });
  }

  opened(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.socket.readyState === WebSocket.OPEN) return resolve();
      this.socket.once("open", () => resolve());
      this.socket.once("error", reject);
    });
  }

  /** Resolves with the next server frame of `type`, or the close code if the socket closes first. */
  next(type: ServerFrame["type"]): Promise<Greeting> {
    const found = () => this.server.find((f) => f.type === type);
    return Promise.race([
      new Promise<Greeting>((resolve) => {
        const check = () => {
          const f = found();
          if (f) resolve(f as Greeting);
          else this.waiters.push(check);
        };
        check();
      }),
      this.closed.then((code) => ({ type: "closed", code }) as const),
    ]);
  }

  /** Sends hello; resolves with welcome (valid token), the pairing code, or the close code. */
  async hello(token?: string, fileName = "Test file"): Promise<Greeting> {
    await this.opened();
    this.socket.send(JSON.stringify({ type: "hello", token, fileName, editorType: "figma" }));
    return Promise.race([this.next("welcome"), this.next("pair")]);
  }

  waitClosed() {
    return this.closed;
  }
}
