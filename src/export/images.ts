interface PaintLike {
  type?: string;
  url?: string;
  imageRef?: string;
  imageHash?: unknown;
  scaleMode?: string;
}

interface LayerLike {
  fills?: PaintLike[];
  strokes?: PaintLike[];
  children?: LayerLike[];
}

const each = (layers: readonly unknown[], visit: (layer: LayerLike) => void) => {
  for (const layer of layers as LayerLike[]) {
    visit(layer);
    if (Array.isArray(layer.children)) each(layer.children, visit);
  }
};

/** The URLs of every image paint html-to-figma put in the layers, once each. */
export function imageUrls(layers: readonly unknown[]): string[] {
  const urls = new Set<string>();
  each(layers, (layer) => {
    for (const paint of [...(layer.fills ?? []), ...(layer.strokes ?? [])]) {
      if (paint?.type === "IMAGE" && typeof paint.url === "string" && paint.url) urls.add(paint.url);
    }
  });
  return [...urls];
}

/**
 * Points every image paint at the export's image map: `url` becomes `imageRef`, and paints whose image could not be
 * fetched (no ref) are dropped, so the importer never sees a URL it cannot load.
 */
export function linkImages(layers: readonly unknown[], refs: ReadonlyMap<string, string | undefined>) {
  each(layers, (layer) => {
    for (const field of ["fills", "strokes"] as const) {
      const list = layer[field];
      if (!Array.isArray(list)) continue;
      layer[field] = list.flatMap((paint) => {
        if (paint?.type !== "IMAGE" || typeof paint.url !== "string") return [paint];
        const ref = refs.get(paint.url);
        return ref ? [{ type: "IMAGE", imageRef: ref, scaleMode: paint.scaleMode === "FIT" ? "FIT" : "FILL" }] : [];
      });
    }
  });
}
