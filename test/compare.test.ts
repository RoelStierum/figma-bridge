import { describe, expect, it } from "vitest";
import { parseArgs, renderReport, sizesDiffer, sortRows, type Row } from "../src/compare/report.js";

const row = (score: number | undefined, title = "Inputs/Button"): Row => ({
  title,
  storyId: "inputs-button--default",
  props: { size: "small" },
  score,
  error: score === undefined ? "not found in Figma" : undefined,
  size: { export: "80x32", browser: "80x32", figma: "80x32" },
  sizeMismatch: false,
});

describe("parseArgs", () => {
  it("reads flags in both forms and falls back to the environment", () => {
    const opts = parseArgs(["--export", "x.json", "--limit=20", "--include", "Inputs, Feedback/"], {
      STORYBOOK_URL: "https://sb.example",
    });
    expect(opts).toMatchObject({
      storybook: "https://sb.example",
      exportFile: "x.json",
      limit: 20,
      include: ["Inputs", "Feedback/"],
      out: "compare",
      concurrency: 2,
    });
  });

  it("needs a Storybook URL", () => {
    expect(() => parseArgs([], {})).toThrow(/STORYBOOK_URL/);
  });
});

describe("report", () => {
  it("flags sizes that differ beyond rounding", () => {
    expect(sizesDiffer("80x32", "81x33")).toBe(false);
    expect(sizesDiffer("80x32", "80x64")).toBe(true);
    expect(sizesDiffer("80x32", undefined)).toBe(false);
  });

  it("puts failures first, then the worst scores", () => {
    expect(sortRows([row(2), row(undefined), row(40), row(9)]).map((r) => r.score)).toEqual([undefined, 40, 9, 2]);
  });

  it("counts buckets and escapes text", () => {
    const html = renderReport([row(2), row(12), row(50, "Inputs/<Select>")], {
      storybook: "https://sb.example",
      exportFile: "x.json",
      seconds: 3,
    });
    expect(html).toContain("&lt;Select&gt;");
    expect(html).not.toContain("<Select>");
    expect(html.match(/<b>1<\/b>/g)).toHaveLength(3);
  });
});
