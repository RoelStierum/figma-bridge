import { describe, expect, it } from "vitest";
import { parseHex, toHex } from "../src/shared/color.js";
import { AutoLayout, batchOp, Effect, ops, Paint, resolveRefs } from "../src/shared/ops.js";

describe("hex colors", () => {
  it("parses short, long and alpha forms", () => {
    expect(parseHex("#fff")).toEqual({ r: 1, g: 1, b: 1, a: 1 });
    expect(parseHex("#000000")).toEqual({ r: 0, g: 0, b: 0, a: 1 });
    expect(parseHex("#FF000080").a).toBeCloseTo(128 / 255);
  });

  it("round-trips through toHex", () => {
    for (const hex of ["#1E3A8A", "#FFFFFF", "#00000040"]) expect(toHex(parseHex(hex))).toBe(hex);
  });

  it("rejects anything else", () => {
    expect(() => parseHex("red")).toThrow();
    expect(() => parseHex("#12345")).toThrow();
  });
});

describe("style schemas", () => {
  it("accepts solid and gradient paints with defaults", () => {
    expect(Paint.parse({ type: "solid", color: "#1E3A8A" })).toEqual({ type: "solid", color: "#1E3A8A" });
    const gradient = Paint.parse({
      type: "linear-gradient",
      stops: [
        { position: 0, color: "#000" },
        { position: 1, color: "#fff" },
      ],
    });
    expect(gradient).toMatchObject({ angle: 180 });
  });

  it("rejects bad colors and single-stop gradients", () => {
    expect(Paint.safeParse({ type: "solid", color: "blue" }).success).toBe(false);
    expect(Paint.safeParse({ type: "linear-gradient", stops: [{ position: 0, color: "#000" }] }).success).toBe(false);
  });

  it("fills shadow defaults and requires a blur radius", () => {
    expect(Effect.parse({ type: "drop-shadow" })).toEqual({
      type: "drop-shadow",
      color: "#00000040",
      x: 0,
      y: 4,
      blur: 8,
      spread: 0,
    });
    expect(Effect.safeParse({ type: "layer-blur" }).success).toBe(false);
  });

  it("accepts partial padding and rejects unknown alignment", () => {
    expect(AutoLayout.safeParse({ direction: "vertical", padding: { top: 8 } }).success).toBe(true);
    expect(AutoLayout.safeParse({ direction: "vertical", primaryAlign: "middle" }).success).toBe(false);
  });
});

describe("op schemas", () => {
  it("fills create_text defaults", () => {
    expect(ops.create_text.input.parse({ text: "Hi" })).toEqual({
      text: "Hi",
      fontFamily: "Inter",
      fontStyle: "Regular",
      fontSize: 14,
      color: "#000000",
    });
  });

  it("requires a positive size for shapes", () => {
    expect(ops.create_rectangle.input.safeParse({ width: 0, height: 10 }).success).toBe(false);
  });

  it("only allows known ops and safe ref names in a batch", () => {
    const ok = batchOp.input.safeParse({ operations: [{ op: "create_frame", ref: "card-1", args: {} }] });
    expect(ok.success && ok.data.stopOnError).toBe(true);
    expect(batchOp.input.safeParse({ operations: [{ op: "eval" }] }).success).toBe(false);
    expect(batchOp.input.safeParse({ operations: [{ op: "move", ref: "1bad" }] }).success).toBe(false);
    expect(batchOp.input.safeParse({ operations: [] }).success).toBe(false);
  });
});

describe("resolveRefs", () => {
  const refs = new Map([
    ["card", "1:2"],
    ["title", "1:3"],
  ]);

  it("resolves @refs in id and parent", () => {
    expect(resolveRefs({ id: "@title", parent: "@card", x: 1 }, refs)).toEqual({ id: "1:3", parent: "1:2", x: 1 });
  });

  it("leaves plain ids and text that happens to start with @ alone", () => {
    expect(resolveRefs({ id: "4:5", text: "@card" }, refs)).toEqual({ id: "4:5", text: "@card" });
  });

  it("throws on an unknown ref", () => {
    expect(() => resolveRefs({ parent: "@missing" }, refs)).toThrow(/unknown ref @missing/);
  });
});
