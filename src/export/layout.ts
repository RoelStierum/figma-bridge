// Also injected into the Storybook page as source text, so it must not reference anything outside itself.

/** A flex container as the browser laid it out: computed style values (px numbers) plus its own size. */
export interface FlexContainer {
  display: string;
  direction: string;
  wrap: string;
  rowGap: number;
  columnGap: number;
  /** top, right, bottom, left; CSS padding plus border width, since Figma's inside strokes take no room */
  padding: [number, number, number, number];
  justify: string;
  align: string;
  width: number;
  height: number;
}

/** One child layer of the container, in DOM order, with its box relative to the container. */
export interface FlexItem {
  x: number;
  y: number;
  width: number;
  height: number;
  absolute: boolean;
  grow: number;
  alignSelf: string;
  /** a text layer: never stretched across a row, since a Figma text that fills its height stops hugging its width */
  text?: boolean;
}

export interface AutoLayoutSpec {
  direction: "HORIZONTAL" | "VERTICAL";
  wrap: boolean;
  itemSpacing: number;
  counterAxisSpacing: number;
  padding: { top: number; right: number; bottom: number; left: number };
  primary: "MIN" | "CENTER" | "MAX" | "SPACE_BETWEEN";
  counter: "MIN" | "CENTER" | "MAX" | "BASELINE";
  width: "HUG" | "FIXED";
  height: "HUG" | "FIXED";
}

export interface AutoLayoutItem {
  absolute: boolean;
  /** fills the main axis (flex-grow) */
  grow: boolean;
  /** fills the counter axis (align stretch) */
  stretch: boolean;
}

/**
 * Figma auto layout for a CSS flex container, or null when Figma cannot reproduce what the browser drew (auto
 * margins, uneven gaps, reversed or reordered items, per-item alignment, space-around): those stay static, which is
 * still pixel-true. Positions are checked against the browser's boxes, so nothing moves when Figma lays it out.
 */
export function flexLayout(
  c: FlexContainer,
  items: FlexItem[],
): { layout: AutoLayoutSpec; items: AutoLayoutItem[] } | null {
  const TOL = 1.5;
  const near = (a: number, b: number) => Math.abs(a - b) <= TOL;
  if (!/flex/.test(c.display) || /reverse/.test(c.direction)) return null;
  const row = !c.direction.startsWith("column");
  const flow = items.filter((i) => !i.absolute);
  if (!flow.length) return null;

  const [pt, pr, pb, pl] = c.padding;
  const start = (i: FlexItem) => (row ? i.x : i.y);
  const size = (i: FlexItem) => (row ? i.width : i.height);
  const cross = (i: FlexItem) => (row ? i.y : i.x);
  const crossSize = (i: FlexItem) => (row ? i.height : i.width);
  const mainSize = row ? c.width : c.height;
  const counterSize = row ? c.height : c.width;
  const padStart = row ? pl : pt;
  const padEnd = row ? pr : pb;
  const crossStart = row ? pt : pl;
  const crossEnd = row ? pb : pr;
  const innerCross = counterSize - crossStart - crossEnd;
  const mainGap = row ? c.columnGap : c.rowGap;
  const crossGap = row ? c.rowGap : c.columnGap;

  const lines = new Set(flow.map((i) => Math.round(cross(i)))).size;
  const wraps = c.wrap !== "nowrap" && lines > 1;

  let primary: AutoLayoutSpec["primary"];
  // Chrome reports flex-start/flex-end as flow-start/flow-end in some cascades
  const j = c.justify.replace(/^flow-/, "flex-");
  if (/^(normal|flex-start|start|left|stretch)$/.test(j)) primary = "MIN";
  else if (j === "center") primary = "CENTER";
  else if (/^(flex-end|end|right)$/.test(j)) primary = "MAX";
  else if (j === "space-between") primary = flow.length > 1 ? "SPACE_BETWEEN" : "MIN";
  else if (flow.length === 1 && /space-(around|evenly)/.test(j)) primary = "CENTER";
  else return null;

  let itemSpacing = mainGap;
  if (!wraps) {
    // the browser's order along the main axis must be the DOM order Figma will use
    for (let k = 1; k < flow.length; k++)
      if (start(flow[k]) < start(flow[k - 1]) + size(flow[k - 1]) - TOL) return null;
    const gaps = flow.slice(1).map((it, k) => start(it) - start(flow[k]) - size(flow[k]));
    if (primary !== "SPACE_BETWEEN" && gaps.length) {
      if (gaps.some((g) => !near(g, gaps[0]))) return null;
      itemSpacing = Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length);
    }
    const first = start(flow[0]);
    const last = start(flow[flow.length - 1]) + size(flow[flow.length - 1]);
    if (primary === "MIN" && !near(first, padStart)) return null;
    if (primary === "MAX" && !near(last, mainSize - padEnd)) return null;
    if (primary === "CENTER" && !near(first - padStart, mainSize - padEnd - last)) return null;
    if (primary === "SPACE_BETWEEN" && (!near(first, padStart) || !near(last, mainSize - padEnd))) return null;
  } else if (primary !== "MIN") return null;

  let counter: AutoLayoutSpec["counter"];
  const a = c.align.replace(/^flow-/, "flex-");
  if (/^(normal|stretch|flex-start|start|self-start)$/.test(a)) counter = "MIN";
  else if (a === "center") counter = "CENTER";
  else if (/^(flex-end|end|self-end)$/.test(a)) counter = "MAX";
  else if (/baseline/.test(a) && row) counter = "BASELINE";
  else return null;

  const out: AutoLayoutItem[] = [];
  for (const it of items) {
    if (it.absolute) {
      out.push({ absolute: true, grow: false, stretch: false });
      continue;
    }
    const self = it.alignSelf === "auto" ? a : it.alignSelf;
    const stretch = /^(normal|stretch)$/.test(self) && near(crossSize(it), innerCross) && !wraps && !(row && it.text);
    if (!wraps && counter !== "BASELINE" && !stretch) {
      if (self !== a && !/^(normal|stretch|auto)$/.test(self)) return null;
      const off = cross(it) - crossStart;
      const room = innerCross - crossSize(it);
      if (counter === "MIN" && !near(off, 0)) return null;
      if (counter === "CENTER" && !near(off, room / 2)) return null;
      if (counter === "MAX" && !near(off, room)) return null;
    }
    out.push({ absolute: false, grow: it.grow > 0, stretch });
  }

  const used = flow.reduce((n, it) => n + size(it), 0) + itemSpacing * (flow.length - 1) + padStart + padEnd;
  const tallest = Math.max(...flow.map(crossSize)) + crossStart + crossEnd;
  const growing = out.some((i) => i.grow);
  const anyStretch = out.some((i) => i.stretch);
  const mainHug = !wraps && primary !== "SPACE_BETWEEN" && !growing && near(used, mainSize);
  const crossHug = !wraps && !anyStretch && near(tallest, counterSize);

  return {
    layout: {
      direction: row ? "HORIZONTAL" : "VERTICAL",
      wrap: wraps,
      itemSpacing,
      counterAxisSpacing: wraps ? crossGap : 0,
      padding: { top: pt, right: pr, bottom: pb, left: pl },
      primary,
      counter,
      width: (row ? mainHug : crossHug) ? "HUG" : "FIXED",
      height: (row ? crossHug : mainHug) ? "HUG" : "FIXED",
    },
    items: out,
  };
}
