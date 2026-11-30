import { describe, expect, it } from "vitest";
import {
  buildOrder,
  fromExport,
  gridLayout,
  instanceEdge,
  normalizeHex,
  pickVariant,
  planSync,
  SyncPayload,
  syncOp,
  tokenIndex,
  variantKey,
  type ExistingVariant,
} from "../src/shared/sync.js";

const exportFile = {
  version: 1,
  storybookUrl: "http://localhost:6006",
  exportedAt: "2026-11-30T00:00:00Z",
  tokens: {
    themeGlobal: "theme",
    themes: ["light", "dark"],
    values: {
      "--color-surface": { light: "#ffffff", dark: "#18181b" },
      "--color-text": { light: "#18181B", dark: "#F4F4F5" },
      "--radius-control": { light: "4px", dark: "4px" },
    },
  },
  components: [
    {
      title: "Actions/Button",
      category: "Actions",
      name: "Button",
      source: "args",
      pinned: [],
      variants: [
        {
          storyId: "actions-button--default",
          storyName: "Default",
          props: { size: "small", loading: "false" },
          args: { size: "small", loading: false },
          kind: "layers",
          layers: [{ type: "FRAME", x: 0, y: 0, width: 80, height: 32 }],
          colorTuples: [["#FFFFFF", "#18181B"], null],
          width: 80,
          height: 32,
          hash: "h1",
        },
        {
          storyId: "actions-button--default",
          storyName: "Default",
          props: { size: "large", loading: "false" },
          args: { size: "large", loading: false },
          kind: "svg",
          svg: "<svg/>",
          layers: [{ type: "FRAME" }],
          width: 120,
          height: 40,
          hash: "h2",
        },
      ],
    },
    {
      title: "Feedback/Spinner",
      category: "Feedback",
      name: "Spinner",
      source: "stories",
      pinned: [],
      variants: [
        {
          storyId: "feedback-spinner--default",
          storyName: "Default",
          props: {},
          args: {},
          kind: "svg",
          svg: "<svg/>",
          width: 16,
          height: 16,
          hash: "s1",
        },
      ],
    },
  ],
  report: { skipped: [], fallbacks: [], errors: [] },
};

describe("fromExport", () => {
  const payload = fromExport(exportFile);

  it("keeps only color tokens, hex-normalised and in theme order", () => {
    expect(payload.themes).toEqual(["light", "dark"]);
    expect(payload.tokens).toEqual([
      { name: "color-surface", values: ["#FFFFFF", "#18181B"] },
      { name: "color-text", values: ["#18181B", "#F4F4F5"] },
    ]);
  });

  it("keeps px radius tokens as numbers, and only radius tokens", () => {
    expect(payload.radii).toEqual([{ name: "radius-control", values: [4, 4] }]);
    const withSpacing = fromExport({
      ...exportFile,
      tokens: {
        ...exportFile.tokens,
        values: { "--spacing-2": { light: "8px", dark: "8px" }, "--radius-chip": { light: "2px", dark: "4px" } },
      },
    });
    expect(withSpacing.radii).toEqual([{ name: "radius-chip", values: [2, 4] }]);
  });

  it("matches a token used at a uniform opacity or rounded by color-mix, but not a different color", () => {
    const match = tokenIndex<string>([{ name: "color-overlay", values: ["#18181B", "#000000", "#1A2A3A"] }]);
    expect(match(["#19191B66", "#00000066", "#192A3966"])).toBe("color-overlay");
    expect(match(["#18181B", "#000000", "#1A2A3A"])).toBe("color-overlay");
    expect(match(["#19191B66", "#00000040", "#192A3966"])).toBeUndefined();
    expect(match(["#1C1C1F", "#000000", "#1A2A3A"])).toBeUndefined();
  });

  it("matches radius tuples like color tuples", () => {
    const match = tokenIndex<number>([
      { name: "radius-chip", values: [2, 4] },
      { name: "radius-control", values: [4, 6] },
    ]);
    expect(match([4, 6])).toBe("radius-control");
    expect(match([2.004, 4])).toBe("radius-chip");
    expect(match([4, 4])).toBeUndefined();
    expect(match(null)).toBeUndefined();
  });

  it("maps variants with a stable key and picks layers or svg by kind", () => {
    const [button, spinner] = payload.components;
    expect(button.variants[0]).toMatchObject({ variantKey: "loading=false, size=small", svg: undefined });
    expect(button.variants[0].layers).toHaveLength(1);
    expect(button.variants[1]).toMatchObject({ svg: "<svg/>", layers: undefined });
    expect(spinner.variants[0].props).toEqual({ Story: "Default" });
  });

  it("rejects a file that does not follow the export format", () => {
    expect(() => fromExport({ components: [{ title: "A/B", variants: [] }] })).toThrow();
  });

  it("drops components without variants and keeps zero-size variants at least 1px", () => {
    const empty = { ...exportFile.components[1], title: "Empty/X", variants: [] };
    const zero = { ...exportFile.components[1].variants[0], width: 0, height: 0 };
    const payload = fromExport({
      ...exportFile,
      components: [empty, { ...exportFile.components[1], variants: [zero] }],
    });
    expect(payload.components.map((c) => c.title)).toEqual(["Feedback/Spinner"]);
    expect(payload.components[0].variants[0]).toMatchObject({ width: 1, height: 1 });
  });

  it("rejects something that is not an export", () => {
    expect(() =>
      SyncPayload.parse({
        themes: [],
        tokens: [],
        components: [{ title: "x", category: "x", name: "x", variants: [] }],
      }),
    ).toThrow();
  });
});

describe("variantKey", () => {
  it("ignores prop order", () => {
    expect(variantKey({ b: "2", a: "1" })).toBe(variantKey({ a: "1", b: "2" }));
  });
});

describe("planSync", () => {
  const payload = fromExport(exportFile);
  const existing = (key: string, storyId: string, hash: string, nodeId: string): ExistingVariant => ({
    nodeId,
    storyId,
    variantKey: key,
    hash,
    name: key,
  });

  it("creates everything in an empty file", () => {
    const plan = planSync(payload, []);
    expect(plan.create).toHaveLength(3);
    expect(plan.update.length + plan.unchanged.length + plan.orphaned.length).toBe(0);
  });

  it("splits unchanged, changed, new and orphaned without planning deletions", () => {
    const plan = planSync(payload, [
      existing("loading=false, size=small", "actions-button--default", "h1", "1:1"),
      existing("loading=false, size=large", "actions-button--default", "old", "1:2"),
      existing("Story=Gone", "feedback-gone--default", "x", "1:3"),
    ]);
    expect(plan.unchanged.map((u) => u.nodeId)).toEqual(["1:1"]);
    expect(plan.update.map((u) => u.nodeId)).toEqual(["1:2"]);
    expect(plan.create.map((c) => c.variant.storyId)).toEqual(["feedback-spinner--default"]);
    expect(plan.orphaned.map((o) => o.nodeId)).toEqual(["1:3"]);
  });

  it("rebuilds unchanged variants in place when forced", () => {
    const plan = planSync(
      payload,
      [existing("loading=false, size=small", "actions-button--default", "h1", "1:1")],
      true,
    );
    expect(plan.unchanged).toHaveLength(0);
    expect(plan.update.map((u) => u.nodeId)).toEqual(["1:1"]);
  });

  it("matches on story id and variant key together", () => {
    const plan = planSync(payload, [existing("Story=Default", "actions-button--default", "h1", "1:9")]);
    expect(plan.orphaned.map((o) => o.nodeId)).toEqual(["1:9"]);
    expect(plan.create).toHaveLength(3);
  });
});

describe("tokenIndex", () => {
  const match = tokenIndex(fromExport(exportFile).tokens);

  it("finds the token whose colors match in every theme", () => {
    expect(match(["#ffffff", "#18181b"])).toBe("color-surface");
    expect(match(["#FFFFFFFF", "#18181B"])).toBe("color-surface");
  });

  it("does not match a partial tuple, a different theme color or null", () => {
    expect(match(["#FFFFFF", "#000000"])).toBeUndefined();
    expect(match(null)).toBeUndefined();
  });
});

describe("normalizeHex", () => {
  it("expands short hex and drops an opaque alpha", () => {
    expect(normalizeHex("#abc")).toBe("#AABBCC");
    expect(normalizeHex("#AABBCCFF")).toBe("#AABBCC");
    expect(normalizeHex("#AABBCC80")).toBe("#AABBCC80");
    expect(normalizeHex("red")).toBeUndefined();
  });
});

describe("gridLayout", () => {
  it("wraps rows at the max width and uses the tallest box per row", () => {
    const boxes = [
      { width: 100, height: 20 },
      { width: 100, height: 50 },
      { width: 100, height: 10 },
    ];
    expect(gridLayout(boxes, 10, 250)).toEqual([
      { x: 0, y: 0 },
      { x: 110, y: 0 },
      { x: 0, y: 60 },
    ]);
  });

  it("never wraps a box that is wider than the row on its own", () => {
    expect(gridLayout([{ width: 500, height: 5 }], 10, 100)).toEqual([{ x: 0, y: 0 }]);
  });
});

describe("nested components", () => {
  const instance = (component: string, children: unknown[] = []) => ({
    type: "INSTANCE",
    component,
    props: {},
    texts: [],
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    children,
  });

  it("lists the components a variant uses, nested ones and repeats included once", () => {
    const [button] = exportFile.components;
    const modal = {
      ...button,
      title: "Overlays/Modal",
      variants: [
        {
          ...button.variants[0],
          storyId: "overlays-modal--default",
          layers: [
            { type: "FRAME", children: [instance("Actions/Button"), instance("Actions/Button")] },
            instance("Layout/Card", [instance("Feedback/Spinner")]),
          ],
        },
      ],
    };
    const payload = fromExport({ ...exportFile, components: [...exportFile.components, modal] });
    expect(payload.components.map((c) => c.uses)).toEqual([
      [],
      [],
      ["Actions/Button", "Feedback/Spinner", "Layout/Card"],
    ]);
  });

  it("builds used components first and leaves a cycle drawn as exported", () => {
    const { order, blocked } = buildOrder([
      { title: "Modal", uses: ["Button", "Form"] },
      { title: "Form", uses: ["Button", "Modal"] },
      { title: "Button", uses: ["Icon"] },
      { title: "Tree", uses: ["Tree"] },
    ]);
    expect(order).toEqual([2, 1, 0, 3]);
    expect([...blocked]).toEqual([instanceEdge("Form", "Modal"), instanceEdge("Tree", "Tree")]);
  });

  it("picks the variant by props first, then by texts, else the first", () => {
    const variants = [
      { props: { tone: "info", strong: "false" }, texts: ["Status"] },
      { props: { tone: "error", strong: "false" }, texts: ["Status"] },
      { props: { tone: "error", strong: "true" }, texts: ["Failed"] },
    ];
    expect(pickVariant(variants, { tone: "error", strong: "false", label: "x" }, ["Failed"])).toBe(1);
    expect(pickVariant(variants, { tone: "error" }, ["Failed"])).toBe(2);
    expect(pickVariant(variants, {}, ["Other"])).toBe(0);
    const stories = [
      { props: { Story: "Loading" }, texts: [] },
      { props: { Story: "Default" }, texts: ["Save"] },
    ];
    expect(pickVariant(stories, { variant: "primary" }, ["Save"])).toBe(1);
  });
});

describe("syncOp", () => {
  it("defaults the page and dry run", () => {
    const parsed = syncOp.input.parse({ payload: { themes: [], tokens: [], components: [] } });
    expect(parsed).toMatchObject({ page: "Components", dryRun: false });
  });
});
