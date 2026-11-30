import { describe, expect, it } from "vitest";
import { closestStyle, fontStyle, kindFallback } from "../src/shared/fonts.js";

describe("fontStyle", () => {
  it("maps CSS weights to Figma style names, rounding to the nearest 100", () => {
    expect([100, 400, 500, 600, 700, 900].map((w) => fontStyle(w))).toEqual([
      "Thin",
      "Regular",
      "Medium",
      "Semi Bold",
      "Bold",
      "Black",
    ]);
    expect(fontStyle(550)).toBe("Semi Bold");
    expect(fontStyle(undefined)).toBe("Regular");
    expect(fontStyle("700")).toBe("Bold");
    expect(fontStyle(1000)).toBe("Black");
  });

  it("adds Italic, and uses plain Italic for the regular weight", () => {
    expect(fontStyle(400, true)).toBe("Italic");
    expect(fontStyle(600, true)).toBe("Semi Bold Italic");
  });
});

describe("kindFallback", () => {
  it("keeps code monospace and serif text serif when the exact family is missing", () => {
    expect(kindFallback('ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace')).toBe(
      "Roboto Mono",
    );
    expect(kindFallback("ui-serif, Georgia, Cambria, serif")).toBe("Noto Serif");
    expect(kindFallback('ui-sans-serif, system-ui, sans-serif, "Apple Color Emoji"')).toBeUndefined();
    expect(kindFallback(undefined)).toBeUndefined();
  });
});

describe("closestStyle", () => {
  it("matches a family's own spelling and the nearest weight", () => {
    const segoe = ["Regular", "Semibold", "Bold", "Light", "Semilight", "Italic", "Bold Italic"];
    expect(closestStyle("Semi Bold", segoe)).toBe("Semibold");
    expect(closestStyle("Medium", segoe)).toMatch(/Regular|Semibold/);
    expect(closestStyle("Bold Italic", segoe)).toBe("Bold Italic");
    expect(closestStyle("Black", segoe)).toBe("Bold");
    expect(closestStyle("Regular", [])).toBeUndefined();
  });
});
