import { describe, expect, it } from "vitest";
import { ops } from "../src/shared/ops.js";
import { ChunkAssembler, encodeFrame, HelloFrame, RequestFrame, ResponseFrame } from "../src/shared/protocol.js";

describe("encodeFrame / ChunkAssembler", () => {
  it("passes small frames through as one message", () => {
    const parts = encodeFrame({ id: "a", ok: true, result: 1 }, 100);
    expect(parts).toHaveLength(1);
    expect(new ChunkAssembler().accept(parts[0])).toEqual({ id: "a", ok: true, result: 1 });
  });

  it("splits large frames and reassembles them in any order", () => {
    const frame = { id: "big", ok: true, result: { text: "x".repeat(1000) + '"quotes" and ünïcode' } };
    const parts = encodeFrame(frame, 64);
    expect(parts.length).toBeGreaterThan(10);
    const assembler = new ChunkAssembler();
    const shuffled = [...parts].reverse();
    const results = shuffled.map((p) => assembler.accept(p));
    expect(results.slice(0, -1).every((r) => r === undefined)).toBe(true);
    expect(results.at(-1)).toEqual(frame);
  });

  it("keeps concurrent chunked frames apart", () => {
    const a = encodeFrame({ id: "a", ok: true, result: "a".repeat(300) }, 50);
    const b = encodeFrame({ id: "b", ok: true, result: "b".repeat(300) }, 50);
    const assembler = new ChunkAssembler();
    const out = [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (a[i]) out.push(assembler.accept(a[i]));
      if (b[i]) out.push(assembler.accept(b[i]));
    }
    expect(out.filter(Boolean)).toEqual([
      { id: "a", ok: true, result: "a".repeat(300) },
      { id: "b", ok: true, result: "b".repeat(300) },
    ]);
  });
});

describe("frame schemas", () => {
  it("accepts a hello without token (it starts pairing) but not without a file", () => {
    expect(HelloFrame.safeParse({ type: "hello", fileName: "f", editorType: "figma" }).success).toBe(true);
    expect(HelloFrame.safeParse({ type: "hello", editorType: "figma" }).success).toBe(false);
  });

  it("rejects requests from another protocol version", () => {
    expect(RequestFrame.safeParse({ v: 2, id: "1", type: "get_selection", payload: {} }).success).toBe(false);
  });

  it("requires a known error code on failures", () => {
    expect(ResponseFrame.safeParse({ id: "1", ok: false, error: { code: "TIMEOUT", message: "m" } }).success).toBe(
      true,
    );
    expect(ResponseFrame.safeParse({ id: "1", ok: false, error: { code: "NOPE", message: "m" } }).success).toBe(false);
  });
});

describe("op schemas", () => {
  it("fills export_node_image defaults", () => {
    expect(ops.export_node_image.input.parse({ id: "1:2" })).toEqual({ id: "1:2", format: "png", scale: 1 });
  });

  it("rejects out-of-range scale and empty ids", () => {
    expect(ops.export_node_image.input.safeParse({ id: "1:2", scale: 10 }).success).toBe(false);
    expect(ops.export_node_image.input.safeParse({ id: "" }).success).toBe(false);
  });
});
