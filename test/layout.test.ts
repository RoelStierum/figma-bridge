import { describe, expect, it } from "vitest";
import { flexLayout, type FlexContainer, type FlexItem } from "../src/export/layout.js";

const row = (over: Partial<FlexContainer> = {}): FlexContainer => ({
  display: "flex",
  direction: "row",
  wrap: "nowrap",
  rowGap: 0,
  columnGap: 8,
  padding: [4, 12, 4, 12],
  justify: "normal",
  align: "center",
  width: 100,
  height: 28,
  ...over,
});
const item = (x: number, width: number, over: Partial<FlexItem> = {}): FlexItem => ({
  x,
  y: 4,
  width,
  height: 20,
  absolute: false,
  grow: 0,
  alignSelf: "auto",
  ...over,
});

describe("flexLayout", () => {
  it("maps a hugging row: gap, padding, alignment", () => {
    // 12 + 30 + 8 + 38 + 12 = 100
    expect(flexLayout(row(), [item(12, 30), item(50, 38)])).toEqual({
      layout: {
        direction: "HORIZONTAL",
        wrap: false,
        itemSpacing: 8,
        counterAxisSpacing: 0,
        padding: { top: 4, right: 12, bottom: 4, left: 12 },
        primary: "MIN",
        counter: "CENTER",
        width: "HUG",
        height: "HUG",
      },
      items: [
        { absolute: false, grow: false, stretch: false },
        { absolute: false, grow: false, stretch: false },
      ],
    });
  });

  it("is fixed along the main axis when a child grows, and keeps absolute children out of the flow", () => {
    const spec = flexLayout(row({ width: 200 }), [
      item(12, 30),
      item(50, 138, { grow: 1 }),
      item(190, 8, { absolute: true, y: 0, height: 8 }),
    ])!;
    expect(spec.layout.width).toBe("FIXED");
    expect(spec.items.map((i) => [i.grow, i.absolute])).toEqual([
      [false, false],
      [true, false],
      [false, true],
    ]);
  });

  it("marks stretched children and fixes the counter axis", () => {
    const spec = flexLayout(row({ align: "normal" }), [item(12, 30), item(50, 38)])!;
    expect(spec.items.every((i) => i.stretch)).toBe(true);
    expect(spec.layout).toMatchObject({ counter: "MIN", height: "FIXED" });
  });

  it("maps columns, centring and space-between", () => {
    const col = flexLayout(
      row({ direction: "column", justify: "center", align: "flex-start", width: 60, height: 100, rowGap: 4 }),
      [
        { ...item(12, 30), y: 30 },
        { ...item(12, 20), y: 54, height: 16 },
      ],
    )!;
    expect(col.layout).toMatchObject({ direction: "VERTICAL", primary: "CENTER", counter: "MIN", itemSpacing: 4 });
    const between = flexLayout(row({ justify: "space-between", width: 200 }), [item(12, 30), item(158, 30)])!;
    expect(between.layout).toMatchObject({ primary: "SPACE_BETWEEN", width: "FIXED" });
  });

  it("keeps what Figma cannot reproduce static", () => {
    expect(flexLayout(row({ display: "block" }), [item(12, 30)])).toBeNull();
    expect(flexLayout(row({ direction: "row-reverse" }), [item(12, 30)])).toBeNull();
    // uneven gaps (an auto margin)
    expect(flexLayout(row({ width: 200 }), [item(12, 30), item(50, 30), item(150, 30)])).toBeNull();
    // DOM order differs from the drawn order (CSS order)
    expect(flexLayout(row(), [item(50, 38), item(12, 30)])).toBeNull();
    // one child aligned on its own
    expect(flexLayout(row(), [item(12, 30), item(50, 38, { alignSelf: "flex-end", y: 4 })])).toBeNull();
    expect(flexLayout(row({ justify: "space-around" }), [item(12, 30), item(50, 38)])).toBeNull();
    // only absolute children
    expect(flexLayout(row(), [item(0, 8, { absolute: true })])).toBeNull();
  });

  it("wraps rows with the cross gap as counter-axis spacing", () => {
    const spec = flexLayout(row({ wrap: "wrap", rowGap: 6, width: 80, height: 54 }), [
      item(12, 30),
      item(12, 30, { y: 30 }),
    ])!;
    expect(spec.layout).toMatchObject({ wrap: true, counterAxisSpacing: 6, width: "FIXED", height: "FIXED" });
  });
});
