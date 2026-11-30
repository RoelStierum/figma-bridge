import { describe, expect, it } from "vitest";
import { radii, solidPaints, tuples } from "../src/export/colors.js";
import { cartesian, dimensions, otherValue, planMatrix, variantProps, type ArgType } from "../src/export/matrix.js";

const select = (options: unknown[]): ArgType => ({ control: { type: "select" }, options });
const bool: ArgType = { control: { type: "boolean" } };

describe("dimensions", () => {
  it("takes select, radio and boolean controls in argTypes order", () => {
    expect(
      dimensions({
        size: select(["small", "normal", "large"]),
        loading: bool,
        align: { control: "inline-radio", options: ["left", "right"] },
        label: { control: { type: "text" } },
      }),
    ).toEqual([
      { name: "size", values: ["small", "normal", "large"] },
      { name: "loading", values: [false, true] },
      { name: "align", values: ["left", "right"] },
    ]);
  });

  it("skips disabled, hidden and single-option argTypes", () => {
    expect(
      dimensions({
        a: { control: false, type: { name: "boolean" } },
        b: { control: { type: "boolean", disable: true } },
        c: { ...bool, table: { disable: true } },
        d: select(["only"]),
      }),
    ).toEqual([]);
  });

  it("falls back to enum type values and boolean types without a control", () => {
    expect(
      dimensions({
        tone: { control: "radio", type: { name: "enum", value: ["info", "error"] } },
        open: { type: { name: "boolean" } },
      }),
    ).toEqual([
      { name: "tone", values: ["info", "error"] },
      { name: "open", values: [false, true] },
    ]);
  });

  it("keeps only scalar options, deduplicated", () => {
    expect(dimensions({ x: select(["a", { obj: 1 }, null, "a", 2, true]) })).toEqual([
      { name: "x", values: ["a", 2, true] },
    ]);
  });
});

describe("cartesian", () => {
  it("multiplies every value of every dimension", () => {
    expect(
      cartesian([
        { name: "size", values: ["s", "l"] },
        { name: "on", values: [false, true] },
      ]),
    ).toEqual([
      { size: "s", on: false },
      { size: "s", on: true },
      { size: "l", on: false },
      { size: "l", on: true },
    ]);
  });

  it("gives one empty combination for no dimensions", () => {
    expect(cartesian([])).toEqual([{}]);
  });
});

describe("planMatrix", () => {
  it("varies everything when the product fits the cap", () => {
    const plan = planMatrix({ size: select(["s", "m", "l"]), loading: bool, disabled: bool });
    expect(plan?.dims.map((d) => d.name)).toEqual(["size", "loading", "disabled"]);
    expect(plan?.pinned).toEqual([]);
    expect(plan?.combos).toHaveLength(12);
  });

  it("pins the largest dimensions first when the product exceeds the cap", () => {
    const colors = Array.from({ length: 23 }, (_, i) => `c${i}`);
    const plan = planMatrix({ color: select(colors), size: select(["s", "m", "l"]), loading: bool, disabled: bool });
    expect(plan?.dims.map((d) => d.name)).toEqual(["size", "loading", "disabled"]);
    expect(plan?.pinned).toEqual(["color"]);
    expect(plan?.combos).toHaveLength(12);
  });

  it("respects a custom cap exactly", () => {
    const plan = planMatrix({ a: bool, b: bool, c: bool, d: bool, e: bool, f: bool }, 32);
    expect(plan?.combos).toHaveLength(32);
    expect(plan?.pinned).toEqual(["f"]);
  });

  it("returns null when nothing varies or nothing fits", () => {
    expect(planMatrix({})).toBeNull();
    expect(planMatrix({ label: { control: "text" } })).toBeNull();
    expect(planMatrix({ color: select(Array.from({ length: 40 }, (_, i) => i)) })).toBeNull();
  });
});

describe("helpers", () => {
  it("turns combinations into string variant properties", () => {
    expect(variantProps({ size: "small", loading: true, count: 2 })).toEqual({
      size: "small",
      loading: "true",
      count: "2",
    });
  });

  it("picks a value different from the current one", () => {
    expect(otherValue({ name: "on", values: [false, true] }, false)).toBe(true);
    expect(otherValue({ name: "size", values: ["s", "l"] }, "l")).toBe("s");
    expect(otherValue({ name: "size", values: ["s", "l"] }, undefined)).toBe("s");
  });
});

describe("colors", () => {
  const layers = [
    {
      fills: [{ type: "SOLID", color: { r: 1, g: 0, b: 0 }, opacity: 1 }],
      children: [
        {
          fills: [{ type: "IMAGE" }, { type: "SOLID", color: { r: 0, g: 0, b: 1 }, opacity: 0.5 }],
          strokes: [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }],
        },
      ],
    },
  ];

  it("lists solid paints depth-first, fills before strokes, with their place in the tree", () => {
    expect(solidPaints(layers)).toEqual([
      { key: "0:f0", value: "#FF0000" },
      { key: "0/0:f1", value: "#0000FF80" },
      { key: "0/0:s0", value: "#000000" },
    ]);
  });

  it("pairs each paint with the paint at the same place in the other themes", () => {
    const light = [
      { key: "0:f0", value: "#111111" },
      { key: "0/0:f0", value: "#222222" },
    ];
    const dark = [
      { key: "0:f0", value: "#EEEEEE" },
      { key: "0/0:f0", value: "#DDDDDD" },
    ];
    expect(tuples([light, dark])).toEqual([
      ["#111111", "#EEEEEE"],
      ["#222222", "#DDDDDD"],
    ]);
  });

  it("gives null for a paint a theme moved or dropped, and keeps the rest", () => {
    const light = [
      { key: "0:f0", value: "#111111" },
      { key: "0/0:s0", value: "#222222" },
    ];
    const outlined = [
      { key: "0:f0", value: "#EEEEEE" },
      { key: "0/1:s0", value: "#DDDDDD" },
    ];
    expect(tuples([light, outlined])).toEqual([["#111111", "#EEEEEE"], null]);
  });
});

describe("radii", () => {
  it("lists every radius field a layer sets, depth-first, in a fixed field order", () => {
    const layers = [
      { cornerRadius: 4, children: [{ bottomLeftRadius: 2, topLeftRadius: 2 }, { fills: [] }] },
      { topRightRadius: 0 },
    ];
    expect(radii(layers)).toEqual([
      { key: "0:cornerRadius", value: 4 },
      { key: "0/0:topLeftRadius", value: 2 },
      { key: "0/0:bottomLeftRadius", value: 2 },
      { key: "1:topRightRadius", value: 0 },
    ]);
  });

  it("pairs radii across themes like colors", () => {
    const gibas = radii([{ cornerRadius: 2 }]);
    const halter = radii([{ cornerRadius: 4 }]);
    expect(tuples([gibas, halter])).toEqual([[2, 4]]);
  });
});

describe("slot paths", () => {
  it("do not pair a paint with a different kind of layer that a theme put at the same place", () => {
    const solid = (hex: number) => ({ type: "SOLID", color: { r: hex, g: hex, b: hex } });
    const light = [{ type: "FRAME", children: [{ type: "RECTANGLE", fills: [solid(0)] }] }];
    const restructured = [{ type: "FRAME", children: [{ type: "TEXT", fills: [solid(1)] }] }];
    expect(tuples([solidPaints(light), solidPaints(restructured)])).toEqual([null]);
    expect(tuples([solidPaints(light), solidPaints(light)])).toEqual([["#000000", "#000000"]]);
  });
});
