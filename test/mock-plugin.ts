import WebSocket from "ws";
import { ChunkAssembler, encodeFrame, RequestFrame, type ResponseFrame } from "../src/shared/protocol.js";

export type MockHandler = (
  frame: RequestFrame,
  progress: (done: number, total: number) => void,
) => Promise<ResponseFrame | "ignore"> | ResponseFrame | "ignore";

/** Speaks the plugin side of the bridge protocol, so the server can be tested without Figma. */
export class MockPlugin {
  readonly socket: WebSocket;
  closeCode?: number;
  readonly received: RequestFrame[] = [];
  private readonly closed: Promise<number>;

  constructor(
    port: number,
    handler: MockHandler = (f) => ({ id: f.id, ok: true, result: { echo: f.payload } }),
    maxFrameChars?: number,
  ) {
    this.socket = new WebSocket(`ws://127.0.0.1:${port}`);
    const assembler = new ChunkAssembler();
    this.closed = new Promise((resolve) =>
      this.socket.on("close", (code) => {
        this.closeCode = code;
        resolve(code);
      }),
    );
    this.socket.on("message", async (data) => {
      const message = assembler.accept(data.toString());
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

  /** Opens, sends hello and waits for the welcome frame (or the close code on rejection). */
  async pair(token: string, fileName = "Test file"): Promise<"welcome" | number> {
    await this.opened();
    const welcome = new Promise<"welcome">((resolve) =>
      this.socket.on("message", (data) => {
        if (JSON.parse(data.toString()).type === "welcome") resolve("welcome");
      }),
    );
    this.socket.send(JSON.stringify({ type: "hello", token, fileName, editorType: "figma" }));
    return Promise.race([welcome, this.closed]);
  }

  waitClosed() {
    return this.closed;
  }

  close() {
    this.socket.close();
    return this.closed;
  }
}
