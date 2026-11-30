/* eslint-disable @typescript-eslint/no-explicit-any -- Storybook's preview internals are untyped here */
// Runs inside the Storybook iframe via page.evaluate, so it must not reference anything outside itself.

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
  | { kind: "layers"; layers: unknown[]; width: number; height: number }
  | { kind: "svg"; svg: string; width: number; height: number }
  | { kind: "empty" };

export interface PageHelpers {
  ready(): Promise<void>;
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
  }
}

export function installHelpers() {
  const DONE = new Set(["finished", "completed", "played"]);
  const FAILED = new Set(["errored", "aborted"]);
  const SB_CHROME =
    ".sb-wrapper, .sb-preparing-story, .sb-preparing-docs, .sb-errordisplay, .sb-nopreview, #storybook-docs";
  const GENERIC_FONTS = new Set([
    "serif",
    "sans-serif",
    "monospace",
    "cursive",
    "fantasy",
    "system-ui",
    "ui-serif",
    "ui-sans-serif",
    "ui-monospace",
    "ui-rounded",
    "emoji",
    "math",
    "fangsong",
    "-apple-system",
    "blinkmacsystemfont",
  ]);
  const COLOR_FN = /\b(?:oklch|oklab|lab|lch|hwb|color)\([^()]*\)/g;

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

  // What html-to-figma sees of getComputedStyle, fixed for two of its gaps:
  // - it only parses rgb()/rgba(), while Chrome reports oklch/oklab/color() as written (Tailwind v4);
  // - it sizes any "inline*" element by its children, which shrinks inline-flex/inline-block boxes (buttons, chips).
  const toRgbFunctions = (value: string) =>
    value.replace(COLOR_FN, (match) => {
      if (!CSS.supports("color", match)) return match;
      const { r, g, b, a } = rgba(match);
      return `rgba(${r}, ${g}, ${b}, ${a})`;
    });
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

  const concreteFamily = (stack: string) =>
    stack
      .split(",")
      .map((f) => f.trim().replace(/^["']|["']$/g, ""))
      .find((f) => f && !GENERIC_FONTS.has(f.toLowerCase()) && !/emoji|symbol/i.test(f));

  const fixFonts = (node: any) => {
    if (node.type === "TEXT" && typeof node.fontFamily === "string") {
      const family = concreteFamily(node.fontFamily);
      if (family) node.fontFamily = family;
      else delete node.fontFamily;
    }
    node.children?.forEach(fixFonts);
  };

  const visible = (el: Element) => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
  };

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
    await frame();
    await frame();
  }

  async function update(changed: boolean, emit: () => void) {
    if (!changed) return;
    const before = renders;
    emit();
    const deadline = Date.now() + 5000;
    while (renders === before && Date.now() < deadline) await sleep(25);
    await ready();
  }

  const differs = (current: Record<string, unknown> | undefined, next: Record<string, unknown>) =>
    Object.entries(next).some(([k, v]) => JSON.stringify(current?.[k]) !== JSON.stringify(v));

  window.__figmaBridge = {
    ready,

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
      const hidden = [...document.querySelectorAll<HTMLElement>(SB_CHROME)].map(
        (el) => [el, el.style.display] as const,
      );
      hidden.forEach(([el]) => (el.style.display = "none"));
      try {
        const root = document.querySelector("#storybook-root") ?? document.querySelector("#root");
        if (!root) return { kind: "empty" };
        const portals = [...document.body.children].filter(
          (el) =>
            el !== root &&
            !el.matches(SB_CHROME) &&
            !["SCRIPT", "STYLE", "LINK", "NOSCRIPT", "TEMPLATE"].includes(el.tagName) &&
            visible(el),
        );
        const only = root.children.length === 1 ? root.firstElementChild : null;
        if (!portals.length && only?.tagName.toLowerCase() === "svg") {
          const rect = only.getBoundingClientRect();
          return { kind: "svg", svg: only.outerHTML, width: Math.round(rect.width), height: Math.round(rect.height) };
        }
        const target = portals.length ? document.body : root;
        const [page] = withRgbComputedStyle(() => window.htmlToFigma.htmlToFigma(target, true));
        const layers: any[] = page?.children ?? [];
        if (!layers.length) return { kind: "empty" };
        const minX = Math.min(...layers.map((l) => l.x ?? 0));
        const minY = Math.min(...layers.map((l) => l.y ?? 0));
        const maxX = Math.max(...layers.map((l) => (l.x ?? 0) + (l.width ?? 0)));
        const maxY = Math.max(...layers.map((l) => (l.y ?? 0) + (l.height ?? 0)));
        for (const layer of layers) {
          layer.x = (layer.x ?? 0) - minX;
          layer.y = (layer.y ?? 0) - minY;
          fixFonts(layer);
        }
        return { kind: "layers", layers, width: Math.round(maxX - minX), height: Math.round(maxY - minY) };
      } finally {
        hidden.forEach(([el, display]) => (el.style.display = display));
      }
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
        if (value) out[name] = isColor(value) ? hex(value) : value;
      }
      return out;
    },
  };
}
