import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ExportFile } from "../../src/export/format.js";
import { exportStorybook, planJobs } from "../../src/export/render.js";

const FIXTURE = join(import.meta.dirname, "../fixtures/storybook");

type TextLayer = { type: string; characters?: string; children?: TextLayer[]; [key: string]: unknown };
const texts = (layers: unknown[] | undefined, out: TextLayer[] = []): TextLayer[] => {
  for (const layer of (layers ?? []) as TextLayer[]) {
    if (layer.type === "TEXT") out.push(layer);
    texts(layer.children, out);
  }
  return out;
};
const AUTH = "reviewer:fixture-password";
const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".json": "application/json",
  ".svg": "image/svg+xml",
};

type PaintLayer = { fills?: { type: string; imageRef?: string; url?: string }[]; children?: PaintLayer[] };
const imagePaints = (layers: unknown[] | undefined, out: NonNullable<PaintLayer["fills"]> = []) => {
  for (const layer of (layers ?? []) as PaintLayer[]) {
    out.push(...(layer.fills ?? []).filter((p) => p.type === "IMAGE"));
    imagePaints(layer.children, out);
  }
  return out;
};

let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Basic ${Buffer.from(AUTH).toString("base64")}`) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="fixture"' }).end();
      return;
    }
    const path = new URL(req.url ?? "/", "http://fixture").pathname;
    try {
      const body = await readFile(join(FIXTURE, path));
      res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "text/plain" }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("planJobs", () => {
  const entries = [
    { id: "a--docs", title: "A/One", name: "Docs", type: "docs" as const },
    { id: "a--x", title: "A/One", name: "X", type: "story" as const },
    { id: "a--y", title: "A/One", name: "Y", type: "story" as const, tags: ["!dev"] },
    { id: "b--x", title: "B/Two", name: "X", type: "story" as const },
    { id: "c--x", title: "Utilities/Hooks", name: "X", type: "story" as const },
  ];

  it("groups stories per title and drops docs and !dev", () => {
    const report = { skipped: [], fallbacks: [], errors: [] };
    expect(planJobs(entries, undefined, ["Utilities/"], report).map((j) => [j.title, j.stories.length])).toEqual([
      ["A/One", 1],
      ["B/Two", 1],
    ]);
    expect(report.skipped.map((s: { id: string }) => s.id)).toEqual(["a--y", "c--x"]);
  });

  it("keeps only included title prefixes", () => {
    const report = { skipped: [], fallbacks: [], errors: [] };
    expect(planJobs(entries, ["B/"], undefined, report).map((j) => j.title)).toEqual(["B/Two"]);
  });
});

describe("exportStorybook (fixture Storybook in Chromium)", () => {
  it("rejects a Storybook behind Basic auth without credentials", async () => {
    await expect(exportStorybook({ url })).rejects.toThrow(/HTTP 401/);
  });

  it("exports args variants, per-story fallbacks, SVGs, portals and theme tokens", { timeout: 120_000 }, async () => {
    const result = ExportFile.parse(
      await exportStorybook({ url, auth: AUTH, concurrency: 2, nested: { attr: "data-ic" } }),
    );
    const byTitle = Object.fromEntries(result.components.map((c) => [c.title, c]));

    expect(result.tokens.themes).toEqual(["light", "dark"]);
    expect(result.tokens.values["--color-error"]).toEqual({ light: "#DC2626", dark: "#F87171" });
    expect(result.tokens.values["--color-info"].light).toMatch(/^#[0-9A-F]{6}$/);
    expect(result.tokens.values["--radius-chip"]).toEqual({ light: "4px", dark: "4px" });
    expect(result.tokens.values["--radius-control"]).toEqual({ light: "4px", dark: "4px" });

    const badge = byTitle["Example/Badge"];
    expect(badge).toMatchObject({ category: "Example", name: "Badge", source: "args", pinned: [] });
    expect(badge.variants.map((v) => v.props)).toEqual([
      { tone: "info", strong: "false" },
      { tone: "info", strong: "true" },
      { tone: "error", strong: "false" },
      { tone: "error", strong: "true" },
    ]);
    const errorBadge = badge.variants[2];
    expect(errorBadge.kind).toBe("layers");
    expect(errorBadge.colorTuples).toContainEqual(["#DC2626", "#F87171"]);
    expect(new Set(badge.variants.map((v) => v.hash)).size).toBe(4);
    expect(JSON.stringify(errorBadge.layers)).toContain('"characters":"Status"');
    expect(errorBadge.radiusTuples).toContainEqual([4, 4]);
    const [chip] = errorBadge.layers as { width: number; height: number }[];
    expect(chip.height).toBeGreaterThan(18);
    // Arial where the runner has it (or a metric-compatible alias), else the generic it falls back to
    const status = texts(errorBadge.layers).find((t) => t.characters === "Status")!;
    expect(["Arial", "Inter"]).toContain(status.fontFamily);
    expect(status).toMatchObject({ fontStack: expect.stringContaining("Arial"), fontWeight: 400 });
    expect(texts(badge.variants[3].layers).find((t) => t.characters === "Status")?.fontWeight).toBe(700);

    const [plainButton, loadingButton] = byTitle["Example/Button"].variants;
    const save = texts(plainButton.layers).find((t) => t.characters === "Save")!;
    // system-ui resolves to the machine's own face (Segoe UI on Windows, another on Linux CI), never the generic
    expect(save.fontFamily).not.toMatch(/system-ui|sans-serif/);
    expect(save).toMatchObject({
      fontStack: expect.stringContaining("system-ui"),
      fontWeight: 600,
      letterSpacing: { unit: "PIXELS", value: 0.6 },
    });
    expect(texts(loadingButton.layers)).toEqual([]);

    const icon = byTitle["Example/Icon"];
    expect(icon.source).toBe("stories");
    expect(icon.variants.map((v) => [v.props, v.kind, v.width])).toEqual([
      [{ Story: "Small" }, "svg", 16],
      [{ Story: "Large" }, "svg", 32],
    ]);

    const dialog = byTitle["Overlays/Dialog"];
    const open = dialog.variants.find((v) => v.props.Story === "Open")!;
    expect(open.kind).toBe("layers");
    expect(JSON.stringify(open.layers)).toContain("Delete this record?");
    // the play function opened and closed it again; the export keeps it open, in every theme
    const played = dialog.variants.find((v) => v.props.Story === "Played")!;
    expect(texts(played.layers).map((t) => t.characters)).toEqual(["Reset", "Confirm reset?"]);
    expect(played.width).toBeGreaterThanOrEqual(500);
    expect(played.colorTuples?.every((t) => t !== null)).toBe(true);

    // native form controls draw nothing html-to-figma can read; the export captures stand-ins for them
    type Box = TextLayer & { width?: number; fills?: { color?: { r: number } }[]; strokes?: unknown[] };
    const flat = (layers: unknown[] | undefined, out: Box[] = []): Box[] => {
      for (const layer of (layers ?? []) as Box[]) {
        out.push(layer);
        flat(layer.children, out);
      }
      return out;
    };
    const controls = flat(byTitle["Forms/Controls"].variants[0].layers);
    const boxes = controls.filter((l) => l.type === "RECTANGLE" && l.width === 16 && l.strokes?.length);
    expect(boxes).toHaveLength(3); // checked and unchecked checkbox, radio; the sr-only checkbox is skipped
    expect(boxes.filter((b) => b.topLeftRadius === 2)).toHaveLength(2); // both checkboxes; layers follow DOM order
    expect(controls.some((l) => l.type === "SVG")).toBe(true); // the check mark
    expect(controls.filter((l) => l.type === "RECTANGLE" && l.topLeftRadius === 8)).toHaveLength(2); // radio, thumb
    const fieldTexts = texts(byTitle["Forms/Controls"].variants[0].layers);
    const placeholder = fieldTexts.find((t) => t.characters === "Username")!;
    const value = fieldTexts.find((t) => t.characters === "operator")!;
    expect(placeholder).toMatchObject({ fontFamily: expect.any(String) });
    expect(JSON.stringify(placeholder.fills)).not.toEqual(JSON.stringify(value.fills));

    // images: fetched once, stored once by content, referenced by imageRef; the 404 one is reported and dropped
    // rounded-full stays a circle, and an icon drawn in currentColor keeps its colour instead of turning black
    const badgeLayers = flat(byTitle["Media/Badge"].variants[0].layers);
    const dot = badgeLayers.find((l) => l.type === "RECTANGLE" && l.width === 30) as Box & { topLeftRadius?: number };
    expect(dot.topLeftRadius).toBeGreaterThanOrEqual(15);
    const glyph = badgeLayers.find((l) => l.type === "SVG") as Box & { svg?: string };
    expect(glyph.svg).not.toMatch(/currentcolor/i);
    expect(glyph.svg).toContain("#FFFFFF");

    const [logo] = byTitle["Media/Logo"].variants;
    const refs = imagePaints(logo.layers);
    expect(refs).toHaveLength(3);
    expect(refs.every((p) => p.imageRef && !p.url)).toBe(true);
    expect(
      Object.values(result.images)
        .map((i) => i.mime)
        .sort(),
    ).toEqual(["image/png", "image/svg+xml"]);
    expect(
      result.images[refs.find((p) => result.images[p.imageRef!].mime === "image/svg+xml")!.imageRef!].data,
    ).toContain("<svg");
    expect(new Set(refs.map((p) => p.imageRef)).size).toBe(2);

    // the flex row is auto layout: its background is the frame's own fill, children in DOM order with their roles
    type LayoutLayer = Box & { layout?: Record<string, unknown>; layoutChild?: Record<string, unknown> };
    const [toolbar] = byTitle["Layout/Toolbar"].variants[0].layers as LayoutLayer[];
    expect(toolbar.layout).toMatchObject({
      direction: "HORIZONTAL",
      itemSpacing: 8,
      padding: { top: 7, right: 11, bottom: 7, left: 11 },
      primary: "MIN",
      counter: "CENTER",
      width: "FIXED",
    });
    expect(toolbar.fills?.[0]?.color?.r).toBeCloseTo(30 / 255, 2);
    expect(toolbar.children?.map((c) => (c as LayoutLayer).layoutChild)).toEqual([
      { absolute: false, grow: false, stretch: false },
      { absolute: false, grow: true, stretch: false },
      { absolute: false, grow: false, stretch: false },
      { absolute: true, grow: false, stretch: false },
    ]);
    // the button hugs its label, and the label's own box hugs its text
    const go = toolbar.children![2] as LayoutLayer;
    expect(go.layout).toMatchObject({ direction: "HORIZONTAL", width: "HUG" });
    expect((go.children?.[0] as LayoutLayer).type).toBe("TEXT");
    expect((plainButton.layers as LayoutLayer[])[0].layout).toMatchObject({ width: "HUG" });

    // components of other stories become INSTANCE layers, found through the fibers (or the data-ic attribute);
    // the story's own component and a Button given an icon element stay drawn as they are
    type Instance = LayoutLayer & { component?: string; props?: Record<string, string>; texts?: string[] };
    const confirm = flat(byTitle["Layout/Confirm"].variants[0].layers) as Instance[];
    const instances = confirm.filter((l) => l.type === "INSTANCE");
    expect(instances.map((l) => [l.component, l.props, l.texts])).toEqual([
      ["Example/Badge", { tone: "error", strong: "false", label: "Failed" }, ["Failed"]],
      ["Example/Badge", {}, ["Tagged"]],
      ["Example/Button", { variant: "primary" }, ["Cancel"]],
      ["Example/Button", {}, ["Delete"]],
    ]);
    // the drawn subtree stays as the only child, at the instance's own origin
    expect(instances[2].children).toHaveLength(1);
    expect(instances[2].children![0]).toMatchObject({ type: "FRAME", x: 0, y: 0, width: instances[2].width });
    expect(texts(byTitle["Layout/Confirm"].variants[0].layers).map((t) => t.characters)).toContain("Go");
    // an instance is an item of the flex row it sits in
    expect(instances[2].layoutChild).toMatchObject({ absolute: false });

    const reasons = Object.fromEntries(result.report.skipped.map((s) => [s.id, s.reason]));
    expect(Object.entries(reasons).find(([id]) => id.endsWith("missing.png"))?.[1]).toMatch(/could not be fetched/);
    expect(reasons["example-badge--behaviour"]).toBe("tagged !dev");
    expect(reasons["example-badge--plain"]).toBe("covered by the args matrix");
    expect(result.report.fallbacks.map((f) => f.id)).toContain("Example/Icon");
    expect(result.report.errors).toEqual([]);
  });
});
