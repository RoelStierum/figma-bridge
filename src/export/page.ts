/* eslint-disable @typescript-eslint/no-explicit-any -- Storybook's preview internals are untyped here */
// Runs inside the Storybook iframe as an init script, so it must not reference anything outside itself.

export interface StoryMeta {
  title: string;
  name: string;
  argTypes: Record<string, unknown>;
  initialArgs: Record<string, unknown>;
}

export interface ThemeInfo {
  values: string[];
  current?: string;
}

export type Capture =
  /** `during: "play"`: a dialog the play function opened and closed again, captured while it was open. */
  | { kind: "layers"; layers: unknown[]; width: number; height: number; during?: "play"; dialog?: true }
  | { kind: "svg"; svg: string; width: number; height: number }
  | { kind: "empty" };

/** An image's bytes as Figma can take them: SVG as markup, PNG/JPEG/GIF as base64. */
export type ImageBytes = { mime: string; data: string; bytes: number } | { error: string };

export interface PageHelpers {
  ready(): Promise<void>;
  images(urls: string[]): Promise<Record<string, ImageBytes>>;
  storyMeta(storyId: string): Promise<StoryMeta>;
  themes(globalName: string): ThemeInfo;
  setArgs(storyId: string, args: Record<string, unknown>): Promise<void>;
  setGlobals(globals: Record<string, unknown>): Promise<void>;
  domSnapshot(): string;
  capture(): Capture;
  tokens(prefixes: string[]): Record<string, string>;
}

declare global {
  interface Window {
    __figmaBridge: PageHelpers;
    htmlToFigma: { htmlToFigma(el: Element, useFrames?: boolean): any[] };
    __STORYBOOK_PREVIEW__: any;
    __STORYBOOK_ADDONS_CHANNEL__: any;
    /** How nested components are found (see ExportOptions.nested); unset finds none. */
    __figmaNested?: { fiber?: boolean; attr?: string };
  }
}

export function installHelpers() {
  const DONE = new Set(["finished", "completed", "played"]);
  const FAILED = new Set(["errored", "aborted"]);
  const SB_CHROME =
    ".sb-wrapper, .sb-preparing-story, .sb-preparing-docs, .sb-errordisplay, .sb-nopreview, #storybook-docs";
  const DIALOG = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';
  /** Figma has no system fonts of its own: a generic family maps to one Figma ships with. */
  const FIGMA_FOR_GENERIC: Record<string, string> = {
    "sans-serif": "Inter",
    "system-ui": "Inter",
    "ui-sans-serif": "Inter",
    "ui-rounded": "Inter",
    "-apple-system": "Inter",
    blinkmacsystemfont: "Inter",
    cursive: "Inter",
    fantasy: "Inter",
    serif: "Noto Serif",
    "ui-serif": "Noto Serif",
    fangsong: "Noto Serif",
    monospace: "Roboto Mono",
    "ui-monospace": "Roboto Mono",
  };
  const COLOR_FN = /\b(?:oklch|oklab|lab|lch|hwb|color)\([^()]*\)/g;
  const LENGTH = /^(-?[\d.]+(px|rem|em|pt|pc|in|cm|mm|q|vh|vw|vmin|vmax|ch|ex)|calc\(.*\))$/i;

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // rAF never fires in a background tab, and the export renders in several tabs at once
  const frame = () =>
    new Promise((r) => {
      requestAnimationFrame(() => r(undefined));
      setTimeout(r, 50);
    });
  const preview = () => window.__STORYBOOK_PREVIEW__;
  const store = () => preview()?.storyStoreValue ?? preview()?.storyStore;
  const channel = () => window.__STORYBOOK_ADDONS_CHANNEL__ ?? preview()?.channel;

  // Screenshot tools do the same: with transitions and animations off, every state is its final look at once,
  // so a dialog captured the moment it opens is not half faded in.
  const freeze = document.createElement("style");
  freeze.textContent =
    "*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}";
  const ensureFreeze = () => {
    if (!freeze.isConnected && document.head) document.head.appendChild(freeze);
  };
  ensureFreeze();

  let renders = 0;
  let listening = false;
  const listen = () => {
    if (listening || !channel()) return;
    listening = true;
    for (const event of ["storyRendered", "storyFinished", "storyErrored", "storyThrewException"]) {
      channel().on(event, () => renders++);
    }
  };

  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const rgba = (css: string) => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "#000";
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return { r, g, b, a: a / 255 };
  };
  const hex = (css: string) => {
    const { r, g, b, a } = rgba(css);
    const byte = (v: number) => v.toString(16).padStart(2, "0");
    return `#${byte(r)}${byte(g)}${byte(b)}${a < 1 ? byte(Math.round(a * 255)) : ""}`.toUpperCase();
  };
  const isColor = (v: string) =>
    v !== "" && !/^(inherit|initial|unset|currentcolor)$/i.test(v) && CSS.supports("color", v);

  // What html-to-figma sees of getComputedStyle, fixed for three of its gaps:
  // - it only parses rgb()/rgba(), while Chrome reports oklch/oklab/color() as written (Tailwind v4);
  // - it sizes any "inline*" element by its children, which shrinks inline-flex/inline-block boxes (buttons, chips);
  // - its unit parser misreads exponents: rounded-full computes to "3.35544e+07px", read as 7px, so every circle,
  //   pill and dot came out as a rounded square. Figma caps a radius at half the box, so a plain 9999px is a circle.
  const toRgbFunctions = (value: string) =>
    value
      .replace(COLOR_FN, (match) => {
        if (!CSS.supports("color", match)) return match;
        const { r, g, b, a } = rgba(match);
        return `rgba(${r}, ${g}, ${b}, ${a})`;
      })
      .replace(/\b\d+(?:\.\d+)?e\+\d+px\b/gi, "9999px");
  const patch = (prop: string, value: string) =>
    prop === "display" ? value.replace(/^inline-(block|flex|grid|table)$/, "$1") : toRgbFunctions(value);
  const withRgbComputedStyle = <T>(fn: () => T): T => {
    const original = window.getComputedStyle;
    window.getComputedStyle = function (el: Element, pseudo?: string | null) {
      const decl = original.call(window, el, pseudo);
      return new Proxy(decl, {
        get(target, prop) {
          if (prop === "getPropertyValue") return (name: string) => patch(name, target.getPropertyValue(name));
          const value = Reflect.get(target, prop);
          if (typeof value === "function") return value.bind(target);
          return typeof value === "string" ? patch(String(prop), value) : value;
        },
      });
    } as typeof window.getComputedStyle;
    try {
      return fn();
    } finally {
      window.getComputedStyle = original;
    }
  };

  // A family is in use when putting it in front of a generic changes the text width for some generic.
  const measure = (font: string) => {
    ctx.font = `72px ${font}`;
    return ctx.measureText("mmmmmmmmmmlli10WQ@#").width;
  };
  const installed = new Map<string, boolean>();
  const available = (family: string, generic: boolean) => {
    const name = generic ? family : `"${family.replace(/"/g, "")}"`;
    let ok = installed.get(name);
    if (ok === undefined) {
      ok = ["monospace", "serif", "sans-serif"].some((base) => measure(`${name}, ${base}`) !== measure(base));
      installed.set(name, ok);
    }
    return ok;
  };
  // Tailwind's font-sans is the system font: Segoe UI on Windows, SF Pro on macOS, Roboto on Android/ChromeOS.
  // Mapping it to Inter made text wider than the box it was laid out in. The real face is found by comparing
  // widths with known system families; Figma desktop can load it as a local font.
  const SYSTEM_FAMILIES: Record<"sans" | "mono" | "serif", string[]> = {
    sans: [
      "Segoe UI",
      "SF Pro Text",
      "SF Pro",
      "Helvetica Neue",
      "Roboto",
      "Ubuntu",
      "Cantarell",
      "Noto Sans",
      "Arial",
    ],
    mono: ["Cascadia Mono", "Consolas", "SF Mono", "Menlo", "Monaco", "Roboto Mono", "DejaVu Sans Mono", "Courier New"],
    serif: ["Times New Roman", "Georgia", "Noto Serif", "DejaVu Serif"],
  };
  const sameFace = (a: string, b: string) =>
    ["mmmmmmmmmmlli10WQ@#", "The quick brown fox 0123"].every((sample) => {
      ctx.font = `72px ${a}`;
      const wa = ctx.measureText(sample).width;
      ctx.font = `72px ${b}`;
      return Math.abs(wa - ctx.measureText(sample).width) < 0.01;
    });
  const systemFace = (generic: string) => {
    const kind = /mono/i.test(generic) ? "mono" : /serif/i.test(generic) && !/sans/i.test(generic) ? "serif" : "sans";
    return SYSTEM_FAMILIES[kind].find((family) => available(family, false) && sameFace(generic, `"${family}"`));
  };

  /** The family the browser actually renders a CSS font stack with, as a Figma family name. */
  const renderedFamily = (stack: string) => {
    for (const raw of stack.split(",")) {
      const family = raw.trim().replace(/^["']|["']$/g, "");
      if (!family || /emoji|symbol/i.test(family)) continue;
      const generic = family.toLowerCase() in FIGMA_FOR_GENERIC;
      if (!available(family, generic)) continue;
      return generic ? (systemFace(family) ?? FIGMA_FOR_GENERIC[family.toLowerCase()]) : family;
    }
    return "Inter";
  };

  const numericWeight = (w: string) => (w === "bold" ? 700 : w === "normal" ? 400 : Math.round(Number(w)) || 400);
  const textStyle = (cs: CSSStyleDeclaration) => {
    const spacing = /^(-?[\d.]+)px$/.exec(cs.letterSpacing);
    return {
      fontFamily: renderedFamily(cs.fontFamily),
      fontStack: cs.fontFamily,
      fontWeight: numericWeight(cs.fontWeight),
      // html-to-figma drops the sign and keeps "normal" as nothing; Chrome reports em tracking in px
      letterSpacing: spacing && Number(spacing[1]) !== 0 ? { unit: "PIXELS", value: Number(spacing[1]) } : undefined,
      italic: cs.fontStyle === "italic" || cs.fontStyle.startsWith("oblique") ? true : undefined,
    };
  };

  /** Text styles keyed like html-to-figma places its TEXT layers: rounded page position plus the text. */
  const textStyles = (root: Element) => {
    const styles = new Map<string, ReturnType<typeof textStyle>>();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent?.trim();
      const parent = node.parentElement;
      if (!text || !parent) continue;
      const cs = getComputedStyle(parent);
      const range = document.createRange();
      range.selectNode(node);
      const rect = range.getBoundingClientRect();
      range.detach();
      let top = rect.top;
      const lineHeight = /([\d.]+)px/.exec(cs.lineHeight);
      if (lineHeight && rect.height < Number(lineHeight[1])) top -= (Number(lineHeight[1]) - rect.height) / 2;
      styles.set(`${Math.round(rect.left)},${Math.round(top)}|${text.replace(/\s+/g, " ")}`, textStyle(cs));
    }
    return styles;
  };

  const applyTextStyles = (layers: any[], styles: Map<string, ReturnType<typeof textStyle>>, x = 0, y = 0) => {
    for (const layer of layers) {
      const ax = x + (layer.x ?? 0);
      const ay = y + (layer.y ?? 0);
      if (layer.type === "TEXT") {
        const style = styles.get(`${ax},${ay}|${layer.characters}`);
        if (style) Object.assign(layer, style);
        else if (typeof layer.fontFamily === "string") {
          layer.fontStack = layer.fontFamily;
          layer.fontFamily = renderedFamily(layer.fontFamily);
        }
      }
      if (layer.children) applyTextStyles(layer.children, styles, ax, ay);
    }
  };

  /**
   * html-to-figma bakes no CSS opacity into its layers, so a tint at opacity-75 or a backdrop at 40% came out solid.
   * Each layer still holds its element as `ref`; the outermost layer of an element (its frame, before the background
   * rectangle that shares the ref) gets the opacity, and Figma applies it to the children like CSS does.
   */
  const applyOpacities = (layers: any[], parent?: Node, done = new Set<Element>()) => {
    // html-to-figma appends <img> layers after their siblings, so a tint over a photo ended up underneath it.
    // Siblings follow the DOM, which is the browser's paint order; a frame's own background rectangle goes first.
    layers.sort((a, b) => {
      const ea = a.ref;
      const eb = b.ref;
      if (!(ea instanceof Node) || !(eb instanceof Node) || ea === eb) return 0;
      if (ea === parent) return -1;
      if (eb === parent) return 1;
      return ea.compareDocumentPosition(eb) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });
    for (const layer of layers) {
      const el = layer.ref;
      if (el instanceof Element && !done.has(el)) {
        done.add(el);
        const opacity = Number(getComputedStyle(el).opacity);
        if (opacity > 0 && opacity < 1) layer.opacity = (layer.opacity ?? 1) * opacity;
      }
      if (layer.children) applyOpacities(layer.children, el instanceof Node ? el : parent, done);
    }
  };

  const px = (v: string) => parseFloat(v) || 0;
  const NO_REF = (l: any) => !(l.ref instanceof Node);

  /**
   * A flex container becomes Figma auto layout, so the component resizes and grows with longer text the way the
   * browser reflows it. html-to-figma gives each element a frame whose first child is a ref-less rectangle with
   * the element's own background; that rectangle becomes the frame's fill so it does not count as an item.
   * Containers Figma cannot reproduce exactly (see flexLayout) stay static.
   */
  const applyAutoLayout = (layers: any[]) => {
    const flexLayout = (window as any).__flexLayout as
      ((c: unknown, items: unknown[]) => { layout: unknown; items: unknown[] } | null) | undefined;
    if (!flexLayout) return;
    for (const layer of layers) {
      if (layer.children) applyAutoLayout(layer.children);
      const el = layer.ref;
      if (layer.type !== "FRAME" || !(el instanceof Element) || !layer.children?.length) continue;
      const cs = getComputedStyle(el);
      const kids: any[] = layer.children;
      const head = kids[0];
      const bg =
        head?.type === "RECTANGLE" && NO_REF(head) && !head.x && !head.y && head.width === layer.width
          ? head
          : undefined;
      const items = bg ? kids.slice(1) : kids;
      // the flex item each layer draws: its own element, the element of text that got no frame of its own (a span
      // without a background), or none for text directly in the container. Two layers of one item: not a flex row.
      // a form-field stand-in is pinned over its field and already removed again: it overlays, it is no item
      const standIn = items.map((it) => it.ref instanceof Node && !it.ref.isConnected);
      const flexItems = items.map((it, i) => {
        if (standIn[i]) return null;
        if (!(it.ref instanceof Node)) return undefined;
        const own = it.ref instanceof Element ? it.ref : it.ref.parentElement;
        return own === el ? null : own?.parentElement === el ? own : undefined;
      });
      // a rectangle next to the frame of the same element is that element's border line (a header's border-b):
      // decoration that stays where it is drawn, not a flex item of its own
      const deco = items.map(
        (it, i) =>
          standIn[i] ||
          (it.type === "RECTANGLE" &&
            !!flexItems[i] &&
            items.some((other, k) => k !== i && other.type !== "RECTANGLE" && flexItems[k] === flexItems[i])),
      );
      const owners = flexItems.filter((own, i) => own && !deco[i]);
      if (!items.length || flexItems.includes(undefined) || new Set(owners).size !== owners.length) continue;
      // frameless text in a wider item that does not grow would sit at the item's start, not where the browser drew it
      const misplaced = items.some((it, i) => {
        const own = flexItems[i];
        if (it.type !== "TEXT" || !own) return false;
        const r = own.getBoundingClientRect();
        const grows = px(getComputedStyle(own).flexGrow) > 0;
        return !grows && (Math.abs(r.width - (it.width ?? 0)) > 1.5 || Math.abs(r.height - (it.height ?? 0)) > 1.5);
      });
      if (misplaced) continue;
      // a box around one line of text (a button label, a chip) hugs it like a one-item row, so a longer label
      // grows it; the height stays the browser's, with the text centred in it as fitText does
      const line = px(cs.lineHeight) || px(cs.fontSize) * 1.4;
      const textBox =
        !/flex|grid/.test(cs.display) && items.length === 1 && items[0].type === "TEXT" && items[0].height < line * 1.6;
      // a block box stacks its children top to bottom: a column, when the browser's positions say Figma can
      // reproduce it (even gaps from margins, children as wide as the box)
      const column = /^(block|flow-root)$/.test(cs.display) && !textBox && deco.some((d) => !d);
      if (!/flex/.test(cs.display) && !textBox && !column) continue;
      const justify = /center/.test(cs.textAlign) ? "center" : /right|end/.test(cs.textAlign) ? "flex-end" : "normal";
      const spec = flexLayout(
        {
          display: textBox || column ? "flex" : cs.display,
          direction: textBox ? "row" : column ? "column" : cs.flexDirection,
          wrap: textBox || column ? "nowrap" : cs.flexWrap,
          rowGap: textBox || column ? 0 : px(cs.rowGap),
          columnGap: textBox || column ? 0 : px(cs.columnGap),
          padding: [
            px(cs.paddingTop) + px(cs.borderTopWidth),
            px(cs.paddingRight) + px(cs.borderRightWidth),
            px(cs.paddingBottom) + px(cs.borderBottomWidth),
            px(cs.paddingLeft) + px(cs.borderLeftWidth),
          ],
          justify: textBox ? justify : column ? "normal" : cs.justifyContent,
          align: textBox ? "center" : column ? "stretch" : cs.alignItems,
          width: layer.width ?? 0,
          height: layer.height ?? 0,
        },
        items.map((it, i) => {
          const own = flexItems[i];
          const ics = own ? getComputedStyle(own) : undefined;
          // frameless text is drawn as wide as its glyphs; the flex item it stands for may be wider (it grows)
          const box =
            it.type === "TEXT" && own
              ? (() => {
                  const r = own.getBoundingClientRect();
                  const base = el.getBoundingClientRect();
                  return { x: r.left - base.left, y: r.top - base.top, width: r.width, height: r.height };
                })()
              : it;
          return {
            x: box.x ?? 0,
            y: box.y ?? 0,
            width: box.width ?? 0,
            height: box.height ?? 0,
            text: it.type === "TEXT",
            absolute: deco[i] || (!!ics && /^(absolute|fixed)$/.test(ics.position)),
            grow: ics && !textBox && !column ? px(ics.flexGrow) : 0,
            alignSelf: textBox || column ? "auto" : (ics?.alignSelf ?? "auto"),
          };
        }),
      );
      if (!spec) continue;
      if (bg) {
        for (const key of [
          "fills",
          "strokes",
          "strokeWeight",
          "effects",
          "cornerRadius",
          "topLeftRadius",
          "topRightRadius",
          "bottomRightRadius",
          "bottomLeftRadius",
        ]) {
          if (bg[key] !== undefined) layer[key] = bg[key];
        }
        kids.shift();
      }
      layer.layout = textBox ? { ...(spec.layout as object), height: "FIXED" } : spec.layout;
      items.forEach((it, i) => (it.layoutChild = spec.items[i]));
    }
  };

  /**
   * Nested components: where a story renders the component of another story (the Buttons in a Modal), that subtree
   * becomes an INSTANCE layer the sync turns into a real instance. Storybook already knows which component each CSF
   * file documents (`meta.component`); React's fiber tree knows which components rendered which elements.
   */
  type Nested = { title: string; props: Record<string, string> };
  const nestedConfig = () => window.__figmaNested;
  const MEMO = Symbol.for("react.memo");
  const FORWARD_REF = Symbol.for("react.forward_ref");
  const unwrap = (t: any): any =>
    t?.$$typeof === MEMO ? unwrap(t.type) : t?.$$typeof === FORWARD_REF ? unwrap(t.render) : t;
  let titles: Map<unknown, string> | undefined;
  let loadingTitles: Promise<void> | undefined;
  const loadTitles = () =>
    (loadingTitles ??= (async () => {
      const s = store();
      const entries = s?.storyIndex?.entries;
      if (!entries || typeof s.loadCSFFileByStoryId !== "function") return;
      const storyPerFile = new Map<string, string>();
      for (const e of Object.values<any>(entries)) {
        if (e.type === "story" && !storyPerFile.has(e.importPath)) storyPerFile.set(e.importPath, e.id);
      }
      const files = await Promise.all(
        [...storyPerFile.values()].map(async (id) => {
          try {
            return await s.loadCSFFileByStoryId(id);
          } catch {
            return undefined;
          }
        }),
      );
      const map = new Map<unknown, string>();
      for (const meta of files.map((f) => f?.meta)) {
        const c = meta?.component;
        if (!meta?.title || !c || (typeof c !== "function" && typeof c !== "object")) continue;
        if (!map.has(c)) map.set(c, meta.title);
        if (!map.has(unwrap(c))) map.set(unwrap(c), meta.title);
      }
      titles = map;
    })().catch(() => {}));

  const fiberOf = (el: Element): any => {
    for (const key in el) if (key.startsWith("__reactFiber$")) return (el as any)[key];
  };
  /** The first DOM element a component renders: its root, the element html-to-figma made a frame of. */
  const firstHost = (fiber: any): Element | undefined => {
    for (let f = fiber.child; f; f = f.sibling) {
      if (typeof f.type === "string") return f.stateNode instanceof Element ? f.stateNode : undefined;
      const inner = firstHost(f);
      if (inner) return inner;
    }
  };
  const isElement = (v: any): boolean => (Array.isArray(v) ? v.some(isElement) : typeof v?.$$typeof === "symbol");
  const storyTitle = (): string | undefined => {
    const id = new URLSearchParams(location.search).get("id");
    return (id && store()?.storyIndex?.entries?.[id]?.title) || preview()?.currentRender?.story?.title;
  };

  /** Root element -> Storybook title and props of every nested component in `scope`. */
  const nestedComponents = (scope: Element): Map<Element, Nested> => {
    const found = new Map<Element, Nested>();
    const config = nestedConfig();
    if (!config) return found;
    if (config.attr) {
      for (const el of scope.querySelectorAll(`[${CSS.escape(config.attr)}]`)) {
        const title = el.getAttribute(config.attr);
        if (title) found.set(el, { title, props: {} });
      }
    }
    if (config.fiber && titles?.size) {
      const map = titles;
      const start = [scope, ...scope.querySelectorAll("*")].find((el) => fiberOf(el));
      let root = start && fiberOf(start);
      while (root?.return) root = root.return;
      const walk = (fiber: any) => {
        for (let f = fiber; f; f = f.sibling) {
          const t = f.type;
          const title = t && typeof t !== "string" ? (map.get(t) ?? map.get(unwrap(t))) : undefined;
          const props = f.memoizedProps ?? {};
          // a component given other elements to show (a Card's body, an icon prop) differs from its own story
          // by more than its texts: it stays drawn as it is, with the components inside it as instances
          const slots = Object.values(props).some(isElement);
          const el = title && !slots ? firstHost(f) : undefined;
          if (el && !found.has(el)) {
            const scalars: Record<string, string> = {};
            for (const [k, v] of Object.entries(props)) {
              if (k !== "children" && ["string", "number", "boolean"].includes(typeof v)) scalars[k] = String(v);
            }
            found.set(el, { title: title!, props: scalars });
          }
          walk(f.child);
        }
      };
      if (root) walk(root);
    }
    // the story's own component is what is being captured, not an instance in it
    const own = storyTitle();
    const outermost = [...found].filter(([el, n]) => {
      if (n.title !== own) return false;
      for (let p = el.parentElement; p; p = p.parentElement) if (found.has(p)) return false;
      return true;
    });
    for (const [el] of outermost) found.delete(el);
    return found;
  };

  const textsOf = (layers: any[], out: string[] = []) => {
    for (const l of layers) {
      if (l.type === "TEXT" && typeof l.characters === "string") out.push(l.characters);
      if (l.children) textsOf(l.children, out);
    }
    return out;
  };

  /**
   * Wraps a nested component's frame in an INSTANCE layer. The frame stays as its only child: walkers (images,
   * theme tuples, the crop) still see it, and an importer that cannot make the instance draws it as it was.
   */
  const applyNested = (layers: any[], nested: Map<Element, Nested>) => {
    if (!nested.size) return;
    layers.forEach((layer, i) => {
      if (layer.children) applyNested(layer.children, nested);
      const n = layer.type === "FRAME" && layer.ref instanceof Element ? nested.get(layer.ref) : undefined;
      if (!n) return;
      const { x, y, opacity } = layer;
      layers[i] = {
        type: "INSTANCE",
        ref: layer.ref,
        name: n.title.split("/").at(-1),
        component: n.title,
        props: n.props,
        texts: textsOf([layer]),
        x,
        y,
        width: layer.width,
        height: layer.height,
        clipsContent: false,
        ...(opacity !== undefined && { opacity }),
        children: [{ ...layer, x: 0, y: 0, opacity: undefined }],
      };
    });
  };

  /**
   * A frame that draws nothing around one frame of its own size (a form inside a body div) only adds a level to
   * click through in Figma: the inner frame takes its place, with the outer's position and role in its parent.
   */
  const flattenWrappers = (layers: any[]) => {
    layers.forEach((layer, i) => {
      if (layer.children && layer.type !== "INSTANCE") flattenWrappers(layer.children);
      const [inner] = layer.children ?? [];
      const bare = (l: any) =>
        !(l.fills ?? []).some((p: any) => p.visible !== false && (p.opacity ?? 1) > 0) &&
        !(l.strokes ?? []).length &&
        !(l.effects ?? []).length &&
        !l.topLeftRadius &&
        !l.cornerRadius;
      if (
        layer.type !== "FRAME" ||
        layer.children.length !== 1 ||
        inner.type !== "FRAME" ||
        !bare(layer) ||
        (layer.opacity ?? 1) !== 1 ||
        Math.abs(inner.x ?? 0) > 0.5 ||
        Math.abs(inner.y ?? 0) > 0.5 ||
        Math.abs(inner.width - layer.width) > 0.5 ||
        Math.abs(inner.height - layer.height) > 0.5
      )
        return;
      layers[i] = { ...inner, x: layer.x, y: layer.y, layoutChild: layer.layoutChild };
    });
  };

  const stripRefs = (layers: any[]) => {
    for (const layer of layers) {
      delete layer.ref;
      if (layer.children) stripRefs(layer.children);
    }
  };

  const effectiveOpacity = (el: Element | null) => {
    let opacity = 1;
    for (; el; el = el.parentElement) opacity *= Number(getComputedStyle(el).opacity);
    return opacity;
  };

  const visible = (el: Element) => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
  };

  // html-to-figma skips display:none and visibility:hidden but not opacity 0 (a loading button's label behind
  // its spinner). Hiding those for the capture keeps the layout and drops them from the output.
  // The content of a closed <details> is not display:none either, so it leaked out below its summary.
  const hideTransparent = (root: Element) => {
    const changed: [HTMLElement, string][] = [];
    const hide = (el: HTMLElement) => {
      changed.push([el, el.style.visibility]);
      el.style.visibility = "hidden";
    };
    for (const el of root.querySelectorAll<HTMLElement>("*")) {
      if (!el.style) continue;
      const cs = getComputedStyle(el);
      // sr-only text (a 1px clipped box) becomes a full-width single line in Figma: the "invisible wide child"
      const srOnly =
        cs.position === "absolute" && el.offsetWidth <= 1 && el.offsetHeight <= 1 && cs.overflow !== "visible";
      if (cs.opacity === "0" || srOnly) hide(el);
    }
    for (const details of root.querySelectorAll("details:not([open])")) {
      for (const child of details.children) if (child.tagName !== "SUMMARY") hide(child as HTMLElement);
    }
    return () => changed.forEach(([el, value]) => (el.style.visibility = value));
  };

  // SVGs are exported as markup, and Figma's SVG import has no CSS context: `currentColor` (lucide icons) and fills
  // set by classes (fill-current, text-white) all render black. Each shape gets its computed fill and stroke as
  // plain attributes for the capture; the originals are put back afterwards.
  const SVG_SHAPES = "svg, g, path, circle, ellipse, rect, line, polyline, polygon, text, use";
  const resolveSvgColors = (root: Element) => {
    const changed: [Element, string, string | null][] = [];
    const set = (el: Element, attr: string, value: string) => {
      changed.push([el, attr, el.getAttribute(attr)]);
      el.setAttribute(attr, value);
    };
    for (const svg of root.querySelectorAll("svg")) {
      for (const el of [svg, ...svg.querySelectorAll(SVG_SHAPES)]) {
        const cs = getComputedStyle(el);
        for (const attr of ["fill", "stroke"] as const) {
          const own = el.getAttribute(attr);
          const computed = cs.getPropertyValue(attr);
          if (!isColor(computed)) continue;
          if (own === null ? computed !== "rgb(0, 0, 0)" : /currentcolor/i.test(own)) set(el, attr, hex(computed));
        }
      }
    }
    return () =>
      changed.reverse().forEach(([el, attr, value]) => {
        if (value === null) el.removeAttribute(attr);
        else el.setAttribute(attr, value);
      });
  };

  // html-to-figma only reads CSS boxes and text nodes. A native checkbox, radio or range draws nothing it can read,
  // and an input's value or placeholder is no text node. A stand-in element on the same spot is captured instead.
  // Round shapes get a px radius: html-to-figma drops percentages.
  const NATIVE_BORDER = "#767676";
  const mark = (w: number, h: number, path: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 16 16"><path d="${path}" ` +
    `fill="none" stroke="#ffffff" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

  const pin = (el: HTMLElement, rect: { left: number; top: number; width: number; height: number }) => {
    Object.assign(el.style, {
      position: "fixed",
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      margin: "0",
      boxSizing: "border-box",
      pointerEvents: "none",
    });
    // a transformed ancestor makes `fixed` relative to itself: correct by what actually landed
    const got = el.getBoundingClientRect();
    el.style.left = `${2 * rect.left - got.left}px`;
    el.style.top = `${2 * rect.top - got.top}px`;
  };

  const span = (style: Partial<CSSStyleDeclaration>, html = "") => {
    const el = document.createElement("span");
    Object.assign(el.style, { display: "block", ...style });
    el.innerHTML = html;
    return el;
  };

  const choiceStandIn = (input: HTMLInputElement, cs: CSSStyleDeclaration, rect: DOMRect) => {
    const accent = cs.accentColor && cs.accentColor !== "auto" ? cs.accentColor : "#0075FF";
    const on = input.checked || input.indeterminate;
    const radio = input.type === "radio";
    const box = span({
      background: on && !radio ? accent : "#ffffff",
      border: `1px solid ${on ? accent : NATIVE_BORDER}`,
      borderRadius: radio ? `${rect.width / 2}px` : "2px",
    });
    if (radio && on) {
      const d = rect.width / 2;
      box.appendChild(
        span({
          position: "absolute",
          left: `${(rect.width - d) / 2 - 1}px`,
          top: `${(rect.height - d) / 2 - 1}px`,
          width: `${d}px`,
          height: `${d}px`,
          borderRadius: `${d / 2}px`,
          background: accent,
        }),
      );
    } else if (on) {
      box.innerHTML = mark(rect.width - 2, rect.height - 2, input.indeterminate ? "M4 8h8" : "M3.5 8.5l3 3 6-7");
    }
    return box;
  };

  const rangeStandIn = (input: HTMLInputElement, cs: CSSStyleDeclaration, rect: DOMRect) => {
    const accent = cs.accentColor && cs.accentColor !== "auto" ? cs.accentColor : "#0075FF";
    const min = Number(input.min || 0);
    const max = Number(input.max || 100);
    const share = max > min ? (Number(input.value) - min) / (max - min) : 0;
    const thumb = Math.min(16, rect.height);
    const x = (rect.width - thumb) * share;
    const track = { position: "absolute", top: `${rect.height / 2 - 2}px`, height: "4px", borderRadius: "2px" };
    const box = span({});
    box.appendChild(span({ ...track, left: "0", width: `${rect.width}px`, background: "#EFEFEF" }));
    box.appendChild(span({ ...track, left: "0", width: `${x + thumb / 2}px`, background: accent }));
    box.appendChild(
      span({
        position: "absolute",
        left: `${x}px`,
        top: `${(rect.height - thumb) / 2}px`,
        width: `${thumb}px`,
        height: `${thumb}px`,
        borderRadius: `${thumb / 2}px`,
        background: accent,
      }),
    );
    return box;
  };

  /** The value (or placeholder) of a text-like field, on its content box in the field's own font. */
  const textStandIn = (field: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, cs: CSSStyleDeclaration) => {
    const value =
      field instanceof HTMLSelectElement
        ? (field.selectedOptions[0]?.text ?? "")
        : field.type === "password"
          ? "•".repeat(field.value.length)
          : field.value;
    const placeholder = "placeholder" in field ? field.placeholder : "";
    if (!value && !placeholder) return undefined;
    const px = (v: string) => parseFloat(v) || 0;
    const rect = field.getBoundingClientRect();
    const left = rect.left + px(cs.borderLeftWidth) + px(cs.paddingLeft);
    const top = rect.top + px(cs.borderTopWidth) + px(cs.paddingTop);
    const width = rect.width - (left - rect.left) - px(cs.borderRightWidth) - px(cs.paddingRight);
    const height = rect.bottom - top - px(cs.borderBottomWidth) - px(cs.paddingBottom);
    const multiline = field instanceof HTMLTextAreaElement;
    const box = span({
      font: cs.font,
      letterSpacing: cs.letterSpacing,
      textTransform: cs.textTransform,
      textAlign: cs.textAlign,
      color: value ? cs.color : getComputedStyle(field, "::placeholder").color,
      whiteSpace: multiline ? "pre-wrap" : "pre",
      overflow: "hidden",
      lineHeight: multiline ? cs.lineHeight : `${height}px`,
    });
    box.textContent = value || placeholder;
    return { box, rect: { left, top, width, height } };
  };

  const standInForms = (root: Element) => {
    const added: HTMLElement[] = [];
    for (const field of root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
      "input, select, textarea",
    )) {
      const rect = field.getBoundingClientRect();
      // sr-only and opacity-0 inputs sit under a styled control that html-to-figma already captures
      if (!visible(field) || rect.width <= 2 || rect.height <= 2 || effectiveOpacity(field) < 0.01) continue;
      const cs = getComputedStyle(field);
      const native = cs.appearance !== "none";
      const type = field instanceof HTMLInputElement ? field.type : field.tagName.toLowerCase();
      let placed: { box: HTMLElement; rect: { left: number; top: number; width: number; height: number } } | undefined;
      if (type === "checkbox" || type === "radio") {
        if (native) placed = { box: choiceStandIn(field as HTMLInputElement, cs, rect), rect };
      } else if (type === "range") {
        if (native) placed = { box: rangeStandIn(field as HTMLInputElement, cs, rect), rect };
      } else if (!["hidden", "file", "image", "color", "submit", "reset", "button"].includes(type)) {
        placed = textStandIn(field, cs);
      }
      if (!placed) continue;
      field.insertAdjacentElement("afterend", placed.box);
      pin(placed.box, placed.rect);
      added.push(placed.box);
    }
    return () => added.forEach((el) => el.remove());
  };

  // a dialog element is often a zero-height wrapper around positioned content
  const rendered = (el: Element) => visible(el) || [...el.querySelectorAll("*")].some(visible);
  const openDialog = () =>
    [...document.querySelectorAll(DIALOG)].find((el) => effectiveOpacity(el) > 0.99 && rendered(el));

  /**
   * The panel of an open dialog: its largest painted box smaller than the viewport, so not the backdrop. A dialog
   * story becomes that panel alone, without backdrop or trigger, so resizing the instance resizes the dialog.
   */
  const dialogPanel = (dialog: Element): Element | undefined => {
    let best: Element | undefined;
    let area = 0;
    for (const el of [dialog, ...dialog.querySelectorAll("*")]) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if ((r.width >= window.innerWidth - 2 && r.height >= window.innerHeight - 2) || r.width < 120 || r.height < 60) {
        continue;
      }
      const cs = getComputedStyle(el);
      const painted =
        !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(cs.backgroundColor) ||
        cs.backgroundImage !== "none" ||
        cs.boxShadow !== "none";
      if (painted && r.width * r.height > area) {
        best = el;
        area = r.width * r.height;
      }
    }
    return best;
  };

  let capturing = false;
  function snapshot(): Capture {
    capturing = true;
    const hidden = [...document.querySelectorAll<HTMLElement>(SB_CHROME)].map((el) => [el, el.style.display] as const);
    hidden.forEach(([el]) => (el.style.display = "none"));
    const restoreSvgColors = resolveSvgColors(document.body);
    try {
      const root = document.querySelector("#storybook-root") ?? document.querySelector("#root");
      if (!root) return { kind: "empty" };
      const portals = [...document.body.children].filter(
        (el) =>
          el !== root &&
          !el.matches(SB_CHROME) &&
          !["SCRIPT", "STYLE", "LINK", "NOSCRIPT", "TEMPLATE"].includes(el.tagName) &&
          rendered(el),
      );
      const only = root.children.length === 1 ? root.firstElementChild : null;
      if (!portals.length && only?.tagName.toLowerCase() === "svg") {
        const rect = only.getBoundingClientRect();
        return { kind: "svg", svg: only.outerHTML, width: Math.round(rect.width), height: Math.round(rect.height) };
      }
      const dialog = openDialog();
      const panel = dialog && dialogPanel(dialog);
      // html-to-figma draws its target as the canvas; the panel's parent is captured to keep the panel's own frame
      const target = panel?.parentElement ?? (portals.length ? document.body : root);
      const restore = hideTransparent(target);
      const removeForms = standInForms(target);
      let layers: any[];
      let styles: ReturnType<typeof textStyles>;
      let nested: Map<Element, Nested>;
      try {
        styles = textStyles(target);
        nested = nestedComponents(target);
        const [page] = withRgbComputedStyle(() => window.htmlToFigma.htmlToFigma(target, true));
        layers = page?.children ?? [];
        const own = panel ? layers.filter((l: any) => l.ref === panel) : [];
        if (own.length) layers = own;
      } finally {
        removeForms();
        restore();
      }
      if (!layers.length) return { kind: "empty" };
      applyTextStyles(layers, styles);
      applyOpacities(layers);
      // before auto layout: an instance is an item of the flex row it sits in
      applyNested(layers, nested);
      applyAutoLayout(layers);
      flattenWrappers(layers);
      stripRefs(layers);
      // The variant is cropped to what is actually drawn. Stories render inside a full-width, often fixed-height
      // container, so a 320x76 select used to come out as 368x360 of empty canvas. An open popup or a dialog's
      // backdrop is drawn too, so it stays inside the crop. Overlays are clipped to the viewport they cover.
      const overlay = portals.length > 0 || openDialog() !== undefined;
      const painted = (l: any) =>
        l.type === "TEXT" ||
        l.type === "SVG" ||
        (l.fills ?? []).some((p: any) => p.opacity !== 0 && p.visible !== false) ||
        (l.strokes ?? []).length > 0 ||
        (l.effects ?? []).length > 0;
      type Box = { x: number; y: number; r: number; b: number };
      const boxes: Box[] = [];
      const NO_CLIP: Box = { x: -Infinity, y: -Infinity, r: Infinity, b: Infinity };
      // what an overflow-hidden ancestor cuts off is not drawn, so it must not grow the crop
      const collect = (list: any[], x: number, y: number, clip: Box) => {
        for (const l of list) {
          const ax = x + (l.x ?? 0);
          const ay = y + (l.y ?? 0);
          const own = { x: ax, y: ay, r: ax + (l.width ?? 0), b: ay + (l.height ?? 0) };
          const seen = {
            x: Math.max(own.x, clip.x),
            y: Math.max(own.y, clip.y),
            r: Math.min(own.r, clip.r),
            b: Math.min(own.b, clip.b),
          };
          if (painted(l) && seen.r > seen.x && seen.b > seen.y) boxes.push(seen);
          if (l.children) collect(l.children, ax, ay, l.clipsContent ? seen : clip);
        }
      };
      collect(layers, 0, 0, NO_CLIP);
      // nothing drawn at all (an empty slot): keep the top-level boxes so the variant still has a size
      if (!boxes.length) {
        for (const l of layers) {
          boxes.push({ x: l.x ?? 0, y: l.y ?? 0, r: (l.x ?? 0) + (l.width ?? 0), b: (l.y ?? 0) + (l.height ?? 0) });
        }
      }
      const clip = (v: number, max: number) => (overlay ? Math.min(Math.max(v, 0), max) : v);
      const minX = clip(Math.min(...boxes.map((b) => b.x)), window.innerWidth);
      const minY = clip(Math.min(...boxes.map((b) => b.y)), window.innerHeight);
      const right = clip(Math.max(...boxes.map((b) => b.r)), window.innerWidth);
      const bottom = clip(Math.max(...boxes.map((b) => b.b)), window.innerHeight);
      for (const layer of layers) {
        layer.x = (layer.x ?? 0) - minX;
        layer.y = (layer.y ?? 0) - minY;
      }
      return {
        kind: "layers",
        layers,
        width: Math.round(right - minX),
        height: Math.round(bottom - minY),
        ...(panel && { dialog: true as const }),
      };
    } finally {
      restoreSvgColors();
      hidden.forEach(([el, display]) => (el.style.display = display));
      capturing = false;
    }
  }

  // Play functions often open a dialog, check it and close it again; the final state is then just the trigger.
  // Mutation callbacks run before the play function's next step, so the open dialog can be captured in between.
  // A dialog fills in over several commits (backdrop first, then the panel), so the fullest snapshot wins.
  const size = (layers: any[]): number => layers.reduce((n, l) => n + 1 + size(l.children ?? []), 0);
  // Only the first opening counts: plays often reopen the same dialog, and every theme must capture the same moment
  // for colorTuples to line up.
  let duringPlay: { capture: Capture; size: number; closed?: boolean } | undefined;
  const observer = new MutationObserver(() => {
    ensureFreeze();
    if (capturing || !document.body || duringPlay?.closed) return;
    if (!openDialog()) {
      if (duringPlay) duringPlay.closed = true;
      return;
    }
    const shot = snapshot();
    // the snapshot's own style changes would otherwise trigger the next callback, and the next snapshot
    observer.takeRecords();
    const n = shot.kind === "layers" ? size(shot.layers) : 0;
    if (n > (duringPlay?.size ?? 0)) duringPlay = { capture: shot, size: n };
  });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });

  async function ready() {
    listen();
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const phase = preview()?.currentRender?.phase;
      if (phase && FAILED.has(phase)) throw new Error(`story ${phase}`);
      if (phase && DONE.has(phase)) break;
      if (!preview() && document.querySelector("#storybook-root")?.childElementCount) break;
      await sleep(50);
    }
    await document.fonts.ready;
    if (nestedConfig()?.fiber) await Promise.race([loadTitles(), sleep(15_000)]);
    // an <img> without a set size has no box until it loads, and html-to-figma skips boxes without size
    await Promise.all(
      [...document.images]
        .filter((img) => !img.complete)
        .map((img) => Promise.race([img.decode().catch(() => {}), sleep(5000)])),
    );
    await frame();
    await frame();
  }

  const toBase64 = (bytes: Uint8Array) => {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  };
  /**
   * The format from the file's first bytes: servers often send images as application/octet-stream. Figma's
   * createImage takes PNG, JPEG and GIF, so only those three (and SVG) are recognised.
   */
  const sniff = (bytes: Uint8Array) => {
    const starts = (...sig: number[]) => sig.every((b, i) => bytes[i] === b);
    if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
    if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
    if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
    const head = new TextDecoder().decode(bytes.subarray(0, 512)).trimStart();
    if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "image/svg+xml";
    return "";
  };
  async function imageBytes(url: string): Promise<ImageBytes> {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      let bytes = new Uint8Array(await res.arrayBuffer());
      let mime = sniff(bytes);
      if (mime === "image/svg+xml") return { mime, data: new TextDecoder().decode(bytes), bytes: bytes.length };
      if (!mime) {
        // WebP, AVIF and the like: Figma cannot take them, so redraw what the browser decoded as PNG
        const bitmap = await createImageBitmap(new Blob([bytes]));
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
        const png = await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("could not redraw as PNG"))), "image/png"),
        );
        bytes = new Uint8Array(await png.arrayBuffer());
        mime = "image/png";
      }
      return { mime, data: toBase64(bytes), bytes: bytes.length };
    } catch (err) {
      return { error: (err as Error).message ?? String(err) };
    }
  }

  async function update(changed: boolean, emit: () => void) {
    if (!changed) return;
    const before = renders;
    duringPlay = undefined;
    emit();
    const deadline = Date.now() + 5000;
    while (renders === before && Date.now() < deadline) await sleep(25);
    await ready();
  }

  const differs = (current: Record<string, unknown> | undefined, next: Record<string, unknown>) =>
    Object.entries(next).some(([k, v]) => JSON.stringify(current?.[k]) !== JSON.stringify(v));

  const lengthToPx = (() => {
    let probe: HTMLElement | undefined;
    return (value: string) => {
      if (!LENGTH.test(value)) return value;
      if (!probe) {
        probe = document.createElement("div");
        probe.style.cssText = "position:absolute;visibility:hidden;left:0;top:0;height:0";
        document.body.appendChild(probe);
      }
      probe.style.width = value;
      const px = getComputedStyle(probe).width;
      return /px$/.test(px) ? px : value;
    };
  })();

  window.__figmaBridge = {
    ready,

    async images(urls) {
      const out: Record<string, ImageBytes> = {};
      for (const url of urls) out[url] = await imageBytes(url);
      return out;
    },

    async storyMeta(storyId) {
      const story = await store().loadStory({ storyId });
      return {
        title: story.title,
        name: story.name,
        argTypes: story.argTypes ?? {},
        initialArgs: story.initialArgs ?? {},
      };
    },

    themes(globalName) {
      const globalType = store()?.projectAnnotations?.globalTypes?.[globalName];
      const items: unknown[] = globalType?.toolbar?.items ?? globalType?.options ?? [];
      const values = items
        .map((item) => (typeof item === "string" ? item : (item as { value?: unknown })?.value))
        .filter((v): v is string => typeof v === "string");
      const current = store()?.userGlobals?.get?.()?.[globalName] ?? store()?.globals?.get?.()?.[globalName];
      return { values, current: typeof current === "string" ? current : undefined };
    },

    async setArgs(storyId, args) {
      const current = store()?.args?.get?.(storyId);
      await update(differs(current, args), () => channel().emit("updateStoryArgs", { storyId, updatedArgs: args }));
    },

    async setGlobals(globals) {
      const current = store()?.userGlobals?.get?.() ?? store()?.globals?.get?.();
      await update(differs(current, globals), () => channel().emit("updateGlobals", { globals }));
    },

    domSnapshot() {
      return document.body.innerHTML;
    },

    capture() {
      const shot = duringPlay?.capture;
      if (shot?.kind === "layers" && !openDialog()) return { ...shot, during: "play" };
      return snapshot();
    },

    tokens(prefixes) {
      const names = new Set<string>();
      const visit = (rules: CSSRuleList) => {
        for (const rule of rules) {
          const style = (rule as CSSStyleRule).style;
          if (style) for (const prop of style) if (prop.startsWith("--")) names.add(prop);
          const nested = (rule as CSSGroupingRule).cssRules;
          if (nested) visit(nested);
        }
      };
      for (const sheet of document.styleSheets) {
        try {
          visit(sheet.cssRules);
        } catch {
          // cross-origin stylesheet
        }
      }
      const computed = getComputedStyle(document.documentElement);
      const out: Record<string, string> = {};
      for (const name of [...names].sort()) {
        if (prefixes.length && !prefixes.some((p) => name.startsWith(p))) continue;
        const value = computed.getPropertyValue(name).trim();
        if (value) out[name] = isColor(value) ? hex(value) : lengthToPx(value);
      }
      return out;
    },
  };
}
