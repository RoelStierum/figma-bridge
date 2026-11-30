import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ExportFile } from "../../src/export/format.js";
import { exportStorybook, planJobs } from "../../src/export/render.js";

const FIXTURE = join(import.meta.dirname, "../fixtures/storybook");
const AUTH = "reviewer:fixture-password";
const TYPES: Record<string, string> = { ".html": "text/html", ".json": "application/json" };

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
    const result = ExportFile.parse(await exportStorybook({ url, auth: AUTH, concurrency: 2 }));
    const byTitle = Object.fromEntries(result.components.map((c) => [c.title, c]));

    expect(result.tokens.themes).toEqual(["light", "dark"]);
    expect(result.tokens.values["--color-error"]).toEqual({ light: "#DC2626", dark: "#F87171" });
    expect(result.tokens.values["--color-info"].light).toMatch(/^#[0-9A-F]{6}$/);
    expect(result.tokens.values["--radius-chip"]).toEqual({ light: "4px", dark: "4px" });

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
    expect(JSON.stringify(errorBadge.layers)).toContain('"fontFamily":"Arial"');
    const [chip] = errorBadge.layers as { width: number; height: number }[];
    expect(chip.height).toBeGreaterThan(18);

    const icon = byTitle["Example/Icon"];
    expect(icon.source).toBe("stories");
    expect(icon.variants.map((v) => [v.props, v.kind, v.width])).toEqual([
      [{ Story: "Small" }, "svg", 16],
      [{ Story: "Large" }, "svg", 32],
    ]);

    const dialog = byTitle["Overlays/Dialog"];
    expect(dialog.variants[0].kind).toBe("layers");
    expect(JSON.stringify(dialog.variants[0].layers)).toContain("Delete this record?");

    const reasons = Object.fromEntries(result.report.skipped.map((s) => [s.id, s.reason]));
    expect(reasons["example-badge--behaviour"]).toBe("tagged !dev");
    expect(reasons["example-badge--plain"]).toBe("covered by the args matrix");
    expect(result.report.fallbacks.map((f) => f.id)).toContain("Example/Icon");
    expect(result.report.errors).toEqual([]);
  });
});
