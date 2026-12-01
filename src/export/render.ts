import { createHash } from "node:crypto";
import htmlToFigmaScript from "@builder.io/html-to-figma/browser?raw";
import { chromium, type Browser, type Page } from "playwright";
import { radii, solidPaints, tuples } from "./colors.js";
import {
  EXPORT_VERSION,
  ExportFile,
  MAX_IMAGE_BYTES,
  type Component,
  type ImageAsset,
  type Variant,
} from "./format.js";

// html-to-figma deletes every layer's DOM `ref` before returning; the capture needs it to read each element's own
// opacity and strips it afterwards. Fails loudly if a new html-to-figma version changes that code.
const REMOVE_REFS = "e=>{delete e.ref}";
if (htmlToFigmaScript.split(REMOVE_REFS).length !== 2) {
  throw new Error("html-to-figma changed: could not find where it removes layer refs");
}
const htmlToFigmaWithRefs = htmlToFigmaScript.replace(REMOVE_REFS, "e=>{}");
import { imageUrls, linkImages } from "./images.js";
import { DEFAULT_CAP, otherValue, planMatrix, variantProps, type ArgType, type ArgValue } from "./matrix.js";
import { flexLayout } from "./layout.js";
import { installHelpers, type Capture } from "./page.js";

export interface ExportOptions {
  url: string;
  /** "user:password" for Basic auth. */
  auth?: string;
  include?: string[];
  exclude?: string[];
  concurrency?: number;
  themeGlobal?: string;
  tokenPrefixes?: string[];
  cap?: number;
  browserChannel?: string;
  /**
   * Components of other stories inside a story become INSTANCE layers. `fiber` (default on) finds them in React's
   * fiber tree; `attr` names an attribute whose value is the component's Storybook title, for any framework.
   */
  nested?: { fiber?: boolean; attr?: string };
  log?: (line: string) => void;
}

interface IndexEntry {
  id: string;
  title: string;
  name: string;
  type?: "story" | "docs";
  tags?: string[];
}

interface Job {
  title: string;
  stories: IndexEntry[];
}

type Report = ExportFile["report"];

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function credentials(auth?: string) {
  if (!auth) return undefined;
  const i = auth.indexOf(":");
  return i < 0 ? { username: auth, password: "" } : { username: auth.slice(0, i), password: auth.slice(i + 1) };
}

const matches = (title: string, prefixes?: string[]) => prefixes?.some((p) => title.startsWith(p)) ?? false;

/** Groups the index into one job per component title; drops docs, `!dev` stories and filtered titles. */
export function planJobs(
  entries: IndexEntry[],
  include: string[] | undefined,
  exclude: string[] | undefined,
  report: Report,
): Job[] {
  const jobs = new Map<string, Job>();
  for (const entry of entries) {
    if (entry.type === "docs") continue;
    const skip = (reason: string) => report.skipped.push({ id: entry.id, reason });
    if (entry.tags?.includes("!dev")) skip("tagged !dev");
    else if (include?.length && !matches(entry.title, include)) skip("not in STORYBOOK_INCLUDE");
    else if (matches(entry.title, exclude)) skip("in STORYBOOK_EXCLUDE");
    else {
      const job = jobs.get(entry.title) ?? { title: entry.title, stories: [] };
      job.stories.push(entry);
      jobs.set(entry.title, job);
    }
  }
  return [...jobs.values()];
}

async function fetchIndex(base: string, auth?: string): Promise<IndexEntry[]> {
  const headers: Record<string, string> = auth
    ? { authorization: `Basic ${Buffer.from(auth).toString("base64")}` }
    : {};
  const res = await fetch(new URL("index.json", base), { headers });
  if (!res.ok) throw new Error(`index.json: HTTP ${res.status}`);
  const body = (await res.json()) as { v?: number; entries?: Record<string, IndexEntry> };
  if (!body.entries) throw new Error("index.json has no entries; Storybook 7+ is required");
  return Object.values(body.entries);
}

// Several tabs render at once; without these Chrome throttles every tab but the front one.
const UNTHROTTLED = [
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
];

async function launch(channel?: string): Promise<Browser> {
  if (channel) return chromium.launch({ channel, args: UNTHROTTLED });
  try {
    return await chromium.launch({ args: UNTHROTTLED });
  } catch {
    // no bundled Chromium (npx playwright install chromium not run): use the installed Chrome
    return chromium.launch({ channel: "chrome", args: UNTHROTTLED });
  }
}

/** The helpers run as init scripts, so they watch the story from its first render (play functions included). */
async function preparePage(page: Page, nested: NonNullable<ExportOptions["nested"]>) {
  await page.addInitScript((config) => (window.__figmaNested = config), {
    fiber: nested.fiber ?? true,
    attr: nested.attr,
  });
  // init scripts run inside a function, so the bundle's top-level `var htmlToFigma` would stay local
  await page.addInitScript({ content: `${htmlToFigmaWithRefs};window.htmlToFigma = htmlToFigma;` });
  await page.addInitScript(installHelpers);
  // A story that prints the time (an error fallback, a "last updated") would change its hash on every export and
  // be rebuilt on every sync. Date is frozen; timers keep running, so animations and play functions still work.
  await page.clock.setFixedTime(FROZEN_TIME);
  if (fonts.sans || fonts.mono) await page.addInitScript(useFonts, fonts);
  // flex containers become Figma auto layout unless STORYBOOK_AUTO_LAYOUT=0 asks for the old static boxes
  if (process.env.STORYBOOK_AUTO_LAYOUT !== "0") {
    await page.addInitScript({ content: `window.__flexLayout = ${flexLayout.toString()};` });
  }
}

/**
 * A component library often leaves the font to the app (Tailwind's font-sans is the system font), so its Storybook
 * renders in Segoe UI or SF Pro while the apps load their own family. Measuring in a different face than Figma
 * draws with makes text overflow its box. With STORYBOOK_FONT_SANS / STORYBOOK_FONT_MONO set, the stories render in
 * those Google Fonts families, the way the apps do.
 */
const fonts = { sans: process.env.STORYBOOK_FONT_SANS?.trim(), mono: process.env.STORYBOOK_FONT_MONO?.trim() };

function useFonts({ sans, mono }: { sans?: string; mono?: string }) {
  const families = [sans, mono]
    .filter(Boolean)
    .map((f) => `family=${encodeURIComponent(f!)}:ital,wght@0,100..900;1,100..900`);
  const css = [
    sans &&
      `:root{--font-sans:"${sans}",ui-sans-serif,system-ui,sans-serif;--default-font-family:var(--font-sans)}` +
        `html,body{font-family:var(--font-sans)}`,
    mono &&
      `:root{--font-mono:"${mono}",ui-monospace,monospace;--default-mono-font-family:var(--font-mono)}` +
        `code,kbd,samp,pre{font-family:var(--font-mono)}`,
  ]
    .filter(Boolean)
    .join("");
  const add = () => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = `https://fonts.googleapis.com/css2?${families.join("&")}&display=block`;
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(link, style);
  };
  if (document.head) add();
  else document.addEventListener("DOMContentLoaded", add, { once: true });
}

const FROZEN_TIME = new Date("2026-01-01T09:00:00Z");

async function openStory(page: Page, base: string, storyId: string, globals?: Record<string, string>) {
  const url = new URL("iframe.html", base);
  url.searchParams.set("id", storyId);
  url.searchParams.set("viewMode", "story");
  if (globals) {
    const value = Object.entries(globals).map(([k, v]) => `${k}:${v}`);
    url.searchParams.set("globals", value.join(";"));
  }
  await page.goto(url.toString(), { waitUntil: "load" });
  await page.evaluate(() => window.__figmaBridge.ready());
}

function toVariant(
  capture: Capture,
  base: { storyId: string; storyName: string; props: Record<string, string>; args: Record<string, ArgValue> },
  themed?: Pick<Variant, "colorTuples" | "radiusTuples">,
): Variant | undefined {
  if (capture.kind === "empty") return undefined;
  const content = capture.kind === "svg" ? capture.svg : JSON.stringify(capture.layers);
  return {
    ...base,
    kind: capture.kind,
    ...(capture.kind === "svg" ? { svg: capture.svg } : { layers: capture.layers }),
    ...themed,
    width: capture.width,
    height: capture.height,
    hash: sha256(content + JSON.stringify(themed ?? null)),
  };
}

interface Themes {
  global?: string;
  values: string[];
}

/** Images of the whole export: each URL is fetched once and each image stored once, by content hash. */
interface Assets {
  refs: Map<string, string | undefined>;
  images: Record<string, ImageAsset>;
}

async function embedImages(page: Page, layers: unknown[], assets: Assets, report: Report) {
  const missing = imageUrls(layers).filter((url) => !assets.refs.has(url));
  if (missing.length) {
    const fetched = await page.evaluate((urls) => window.__figmaBridge.images(urls), missing);
    for (const url of missing) {
      const image = fetched[url];
      const short = url.startsWith("data:") ? `${url.slice(0, 40)}…` : url;
      if (!image || "error" in image) {
        report.skipped.push({ id: short, reason: `image could not be fetched: ${image?.error ?? "no response"}` });
        assets.refs.set(url, undefined);
      } else if (image.bytes > MAX_IMAGE_BYTES) {
        report.skipped.push({
          id: short,
          reason: `image is ${(image.bytes / 1048576).toFixed(1)} MB, over the 4 MB limit`,
        });
        assets.refs.set(url, undefined);
      } else {
        const ref = sha256(image.data).slice(0, 16);
        assets.images[ref] = { mime: image.mime, data: image.data };
        assets.refs.set(url, ref);
      }
    }
  }
  linkImages(layers, assets.refs);
}

async function exportComponent(
  page: Page,
  base: string,
  job: Job,
  themes: Themes,
  cap: number,
  report: Report,
  assets: Assets,
) {
  const [first] = job.stories;
  const segments = job.title.split("/");
  const component: Component = {
    title: job.title,
    category: segments[0],
    name: segments.at(-1)!,
    source: "stories",
    pinned: [],
    variants: [],
  };

  await openStory(page, base, first.id);
  const meta = await page.evaluate((id) => window.__figmaBridge.storyMeta(id), first.id);
  const plan = planMatrix(meta.argTypes as Record<string, ArgType>, cap);

  let usesArgs = false;
  if (plan) {
    const probe = plan.dims[0];
    const before = await page.evaluate(() => window.__figmaBridge.domSnapshot());
    await page.evaluate((a) => window.__figmaBridge.setArgs(a.id, a.args), {
      id: first.id,
      args: { [probe.name]: otherValue(probe, meta.initialArgs[probe.name]) },
    });
    usesArgs = (await page.evaluate(() => window.__figmaBridge.domSnapshot())) !== before;
    if (!usesArgs) report.fallbacks.push({ id: job.title, reason: "the first story ignores its args" });
  } else {
    report.fallbacks.push({ id: job.title, reason: `no select/boolean argTypes fit the cap of ${cap}` });
  }

  type Target = { storyId: string; storyName: string; args: Record<string, ArgValue>; props: Record<string, string> };
  const targets: Target[] =
    plan && usesArgs
      ? plan.combos.map((combo) => ({
          storyId: first.id,
          storyName: first.name,
          args: combo,
          props: variantProps(combo),
        }))
      : job.stories.map((s) => ({ storyId: s.id, storyName: s.name, args: {}, props: { Story: s.name } }));
  if (plan && usesArgs) {
    component.source = "args";
    component.pinned = plan.pinned;
    for (const s of job.stories.slice(1)) report.skipped.push({ id: s.id, reason: "covered by the args matrix" });
  }

  const themeValues = themes.values.length ? themes.values : [undefined];
  const dialogs = new Set<Component["variants"][number]>();
  for (const target of targets) {
    try {
      if (target.storyId !== first.id || component.source === "stories") await openStory(page, base, target.storyId);
      const captures: Capture[] = [];
      for (const theme of themeValues) {
        const first = captures[0];
        // a dialog captured during the play function only reappears when the story (and its play) runs again
        if (theme && themes.global && first?.kind === "layers" && first.during === "play")
          await openStory(page, base, target.storyId, { [themes.global]: theme });
        else if (theme && themes.global)
          await page.evaluate((g) => window.__figmaBridge.setGlobals(g), { [themes.global]: theme });
        if (Object.keys(target.args).length)
          await page.evaluate((a) => window.__figmaBridge.setArgs(a.id, a.args), {
            id: target.storyId,
            args: target.args,
          });
        captures.push(await page.evaluate(() => window.__figmaBridge.capture()));
      }
      const [main] = captures;
      const layersOf = (c: Capture) => (c.kind === "layers" ? c.layers : []);
      const themed =
        captures.length > 1 && main.kind === "layers"
          ? {
              colorTuples: tuples(captures.map((c) => solidPaints(layersOf(c)))),
              radiusTuples: tuples(captures.map((c) => radii(layersOf(c)))),
            }
          : undefined;
      // after the tuples: those line the themes up by paint position, before any image paint is dropped
      if (main.kind === "layers") await embedImages(page, main.layers, assets, report);
      const variant = toVariant(main, target, themed);
      if (variant) {
        component.variants.push(variant);
        if (main.kind === "layers" && main.dialog) dialogs.add(variant);
      }
      else report.skipped.push({ id: target.storyId, reason: "rendered nothing" });
    } catch (err) {
      report.errors.push({ id: target.storyId, reason: (err as Error).message.split("\n")[0] });
    }
  }
  // a closed dialog renders only its trigger button: an empty Modal instance in Figma
  if (dialogs.size) {
    for (const v of component.variants.filter((v) => !dialogs.has(v)))
      report.skipped.push({ id: v.storyId, reason: "dialog closed: only its trigger rendered" });
    component.variants = component.variants.filter((v) => dialogs.has(v));
  }
  return component;
}

async function collectTokens(page: Page, base: string, storyId: string, themeGlobal: string, prefixes: string[]) {
  await openStory(page, base, storyId);
  const info = await page.evaluate((g) => window.__figmaBridge.themes(g), themeGlobal);
  const ordered =
    info.current && info.values.includes(info.current)
      ? [info.current, ...info.values.filter((v) => v !== info.current)]
      : info.values;
  const themes: Themes = ordered.length > 1 ? { global: themeGlobal, values: ordered } : { values: [] };
  const values: Record<string, Record<string, string>> = {};
  for (const theme of themes.values.length ? themes.values : ["default"]) {
    if (themes.global) await page.evaluate((g) => window.__figmaBridge.setGlobals(g), { [themeGlobal]: theme });
    const tokens = await page.evaluate((p) => window.__figmaBridge.tokens(p), prefixes);
    for (const [name, value] of Object.entries(tokens)) (values[name] ??= {})[theme] = value;
  }
  return {
    themes,
    tokens: { themeGlobal: themes.global, themes: themes.values.length ? themes.values : ["default"], values },
  };
}

/** Renders every story of a Storybook in Chromium and returns the figma-export.json content. */
export async function exportStorybook(opts: ExportOptions): Promise<ExportFile> {
  const base = opts.url.endsWith("/") ? opts.url : `${opts.url}/`;
  const log = opts.log ?? (() => {});
  const report: Report = { skipped: [], fallbacks: [], errors: [] };
  const jobs = planJobs(await fetchIndex(base, opts.auth), opts.include, opts.exclude, report);
  if (!jobs.length) throw new Error("no stories to export");
  log(`${jobs.length} components to export`);

  const browser = await launch(opts.browserChannel);
  try {
    // one context (its own window) per worker, so no tab is a hidden background tab
    const pages = await Promise.all(
      Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 4, jobs.length)) }, async () => {
        const context = await browser.newContext({
          viewport: { width: 1280, height: 800 },
          httpCredentials: credentials(opts.auth),
        });
        const page = await context.newPage();
        await preparePage(page, opts.nested ?? {});
        return page;
      }),
    );

    const { themes, tokens } = await collectTokens(
      pages[0],
      base,
      jobs[0].stories[0].id,
      opts.themeGlobal ?? "theme",
      opts.tokenPrefixes ?? [],
    );
    if (themes.values.length) log(`themes: ${themes.values.join(", ")}`);

    const assets: Assets = { refs: new Map(), images: {} };
    const components: Component[] = new Array(jobs.length);
    let next = 0;
    let done = 0;
    await Promise.all(
      pages.map(async (page) => {
        while (next < jobs.length) {
          const i = next++;
          try {
            components[i] = await exportComponent(page, base, jobs[i], themes, opts.cap ?? DEFAULT_CAP, report, assets);
            log(`[${++done}/${jobs.length}] ${jobs[i].title}: ${components[i].variants.length} variants`);
          } catch (err) {
            report.errors.push({ id: jobs[i].title, reason: (err as Error).message.split("\n")[0] });
            log(`[${++done}/${jobs.length}] ${jobs[i].title}: failed`);
          }
        }
      }),
    );

    return ExportFile.parse({
      version: EXPORT_VERSION,
      storybookUrl: base,
      exportedAt: new Date().toISOString(),
      tokens,
      components: components.filter((c) => c?.variants.length),
      images: assets.images,
      report,
    });
  } finally {
    await browser.close();
  }
}
