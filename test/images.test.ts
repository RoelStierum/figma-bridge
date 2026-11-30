import { describe, expect, it } from "vitest";
import { ExportFile } from "../src/export/format.js";
import { imageUrls, linkImages } from "../src/export/images.js";
import { fromExport } from "../src/shared/sync.js";

const image = (url: string, scaleMode = "FILL") => ({ type: "IMAGE", url, scaleMode, imageHash: null });
const solid = { type: "SOLID", color: { r: 1, g: 0, b: 0 } };

const layers = () => [
  {
    type: "FRAME",
    fills: [solid],
    children: [
      { type: "RECTANGLE", fills: [image("a.png"), solid] },
      { type: "RECTANGLE", fills: [image("b.svg", "FIT")], strokes: [image("a.png")] },
      { type: "RECTANGLE", fills: [solid, image("gone.png")] },
    ],
  },
];

describe("imageUrls", () => {
  it("lists every image URL once, nested and in fills or strokes", () => {
    expect(imageUrls(layers())).toEqual(["a.png", "b.svg", "gone.png"]);
  });
});

describe("linkImages", () => {
  it("turns URLs into imageRefs, keeps scale mode and order, and drops images that could not be fetched", () => {
    const tree = layers();
    linkImages(
      tree,
      new Map([
        ["a.png", "ref-a"],
        ["b.svg", "ref-b"],
        ["gone.png", undefined],
      ]),
    );
    const [a, b, gone] = tree[0].children;
    expect(a.fills).toEqual([{ type: "IMAGE", imageRef: "ref-a", scaleMode: "FILL" }, solid]);
    expect(b.fills).toEqual([{ type: "IMAGE", imageRef: "ref-b", scaleMode: "FIT" }]);
    expect(b.strokes).toEqual([{ type: "IMAGE", imageRef: "ref-a", scaleMode: "FILL" }]);
    expect(gone.fills).toEqual([solid]);
    expect(tree[0].fills).toEqual([solid]);
  });
});

describe("images in the export file and the sync payload", () => {
  const file = {
    version: 1,
    storybookUrl: "http://localhost:6006/",
    exportedAt: "2026-11-30T00:00:00Z",
    tokens: { themes: ["default"], values: {} },
    components: [],
    report: { skipped: [], fallbacks: [], errors: [] },
  };

  it("defaults to no images for exports made before images existed", () => {
    expect(ExportFile.parse(file).images).toEqual({});
  });

  it("passes the image map through to the payload", () => {
    const images = { "ref-a": { mime: "image/png", data: "iVBORw0KGgo=" } };
    expect(fromExport({ ...file, images }).images).toEqual(images);
  });
});
