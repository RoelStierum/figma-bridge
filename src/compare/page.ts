// These run inside browser pages (passed to page.evaluate), so they must not use imports or outer variables.

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The page box of everything the story draws, measured like the export crops: painted boxes, text, images and
 * SVGs, clipped by overflow-hidden ancestors, fixed elements clipped to the viewport, Storybook's chrome ignored.
 */
export function paintedBox(): Box | null {
  const CHROME =
    ".sb-wrapper, .sb-preparing-story, .sb-preparing-docs, .sb-errordisplay, .sb-nopreview, #storybook-docs";
  const REPLACED = new Set(["SVG", "IMG", "CANVAS", "VIDEO", "INPUT", "SELECT", "TEXTAREA", "PROGRESS", "METER"]);
  type R = { l: number; t: number; r: number; b: number };
  const view: R = { l: 0, t: 0, r: innerWidth, b: innerHeight };
  const all: R = { l: -Infinity, t: -Infinity, r: Infinity, b: Infinity };
  const cut = (a: R, c: R): R | null => {
    const out = { l: Math.max(a.l, c.l), t: Math.max(a.t, c.t), r: Math.min(a.r, c.r), b: Math.min(a.b, c.b) };
    return out.r > out.l && out.b > out.t ? out : null;
  };
  const clear = (color: string) => color === "transparent" || /rgba?\([^)]*,\s*0\)$/.test(color.replace(/\s+/g, " "));
  const paints = (el: Element, cs: CSSStyleDeclaration) =>
    REPLACED.has(el.tagName.toUpperCase()) ||
    !clear(cs.backgroundColor) ||
    cs.backgroundImage !== "none" ||
    cs.boxShadow !== "none" ||
    (["Top", "Right", "Bottom", "Left"] as const).some(
      (side) =>
        parseFloat(cs.getPropertyValue(`border-${side.toLowerCase()}-width`)) > 0 &&
        cs.getPropertyValue(`border-${side.toLowerCase()}-style`) !== "none" &&
        !clear(cs.getPropertyValue(`border-${side.toLowerCase()}-color`)),
    );

  let box: R | null = null;
  const add = (r: R) => {
    box = box
      ? { l: Math.min(box.l, r.l), t: Math.min(box.t, r.t), r: Math.max(box.r, r.r), b: Math.max(box.b, r.b) }
      : r;
  };
  const rectOf = (r: DOMRect): R => ({ l: r.left, t: r.top, r: r.right, b: r.bottom });

  const visit = (el: Element, clip: R) => {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || Number(cs.opacity) === 0) return;
    if (cs.position === "fixed") clip = cut(clip, view) ?? { l: 0, t: 0, r: 0, b: 0 };
    const own = rectOf(el.getBoundingClientRect());
    const shown = cs.visibility !== "hidden";
    const seen = cut(own, clip);
    if (shown && seen && paints(el, cs)) add(seen);
    if (REPLACED.has(el.tagName.toUpperCase())) return;
    if (shown) {
      for (const node of el.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNode(node);
        const text = cut(rectOf(range.getBoundingClientRect()), clip);
        if (text) add(text);
      }
    }
    const inner = cs.overflow !== "visible" ? (cut(own, clip) ?? { l: 0, t: 0, r: 0, b: 0 }) : clip;
    const closed = el.tagName === "DETAILS" && !(el as HTMLDetailsElement).open;
    for (const child of el.children) {
      if (closed && child.tagName !== "SUMMARY") continue;
      visit(child, inner);
    }
  };

  const root = document.querySelector("#storybook-root") ?? document.querySelector("#root");
  if (!root) return null;
  visit(root, all);
  for (const el of document.body.children) {
    if (el === root || el.matches(CHROME) || ["SCRIPT", "STYLE", "LINK", "NOSCRIPT", "TEMPLATE"].includes(el.tagName))
      continue;
    visit(el, all);
  }
  const found = box as R | null;
  if (!found) return null;
  return {
    x: Math.round(found.l + scrollX),
    y: Math.round(found.t + scrollY),
    width: Math.round(found.r - found.l),
    height: Math.round(found.b - found.t),
  };
}

export interface Diff {
  score: number;
  heatmap: string;
  figmaWidth: number;
  figmaHeight: number;
}

/**
 * Mean absolute RGB difference (0-100) between two PNG data URLs over the first one's area, both anchored top-left
 * at their own size, plus a red heatmap of where they differ. Transparent pixels count as white.
 */
export async function diffImages([browserUrl, figmaUrl]: [string, string]): Promise<Diff> {
  const load = (src: string) =>
    new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("could not decode image"));
      img.src = src;
    });
  const [a, b] = await Promise.all([load(browserUrl), load(figmaUrl)]);
  const width = a.naturalWidth;
  const height = a.naturalHeight;
  // Both at their own size from the top-left: a Figma export that is larger (content sticking out of the component)
  // must not be squeezed onto the browser image, which would turn one overflow into a difference everywhere.
  const pixels = (img: HTMLImageElement) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, width, height).data;
  };
  const pa = pixels(a);
  const pb = pixels(b);
  const heat = document.createElement("canvas");
  heat.width = width;
  heat.height = height;
  const hctx = heat.getContext("2d")!;
  const out = hctx.createImageData(width, height);
  let total = 0;
  for (let i = 0; i < pa.length; i += 4) {
    const d = (Math.abs(pa[i] - pb[i]) + Math.abs(pa[i + 1] - pb[i + 1]) + Math.abs(pa[i + 2] - pb[i + 2])) / 3;
    total += d;
    const gray = (pa[i] + pa[i + 1] + pa[i + 2]) / 3;
    out.data[i] = Math.min(255, gray * 0.3 + d * 3);
    out.data[i + 1] = gray * 0.3 * (1 - d / 255);
    out.data[i + 2] = gray * 0.3 * (1 - d / 255);
    out.data[i + 3] = 255;
  }
  hctx.putImageData(out, 0, 0);
  return {
    score: Math.round((total / (pa.length / 4) / 255) * 1000) / 10,
    heatmap: heat.toDataURL("image/png"),
    figmaWidth: b.naturalWidth,
    figmaHeight: b.naturalHeight,
  };
}
