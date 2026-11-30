import { createHash } from "node:crypto";
import htmlToFigmaScript from "@builder.io/html-to-figma/browser?raw";
import { chromium, type Browser, type Page } from "playwright";
import { colorTuples, solidPaints } from "./colors.js";
import { EXPORT_VERSION, ExportFile, type Component, type Variant } from "./format.js";
import { DEFAULT_CAP, otherValue, planMatrix, variantProps, type ArgType, type ArgValue } from "./matrix.js";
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

async function openStory(page: Page, base: string, storyId: string) {
  const url = new URL("iframe.html", base);
  url.searchParams.set("id", storyId);
  url.searchParams.set("viewMode", "story");
  await page.goto(url.toString(), { waitUntil: "load" });
  await page.addScriptTag({ content: htmlToFigmaScript });
  await page.evaluate(installHelpers);
  await page.evaluate(() => window.__figmaBridge.ready());
}

function toVariant(
  capture: Capture,
  base: { storyId: string; storyName: string; props: Record<string, string>; args: Record<string, ArgValue> },
  colorTuples?: (string[] | null)[],
): Variant | undefined {
  if (capture.kind === "empty") return undefined;
  const content = capture.kind === "svg" ? capture.svg : JSON.stringify(capture.layers);
  return {
    ...base,
    kind: capture.kind,
    ...(capture.kind === "svg" ? { svg: capture.svg } : { layers: capture.layers }),
    ...(colorTuples ? { colorTuples } : {}),
    width: capture.width,
    height: capture.height,
    hash: sha256(content + JSON.stringify(colorTuples ?? null)),
  };
}

interface Themes {
  global?: string;
  values: string[];
}

async function exportComponent(page: Page, base: string, job: Job, themes: Themes, cap: number, report: Report) {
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
  for (const target of targets) {
    try {
      if (target.storyId !== first.id || component.source === "stories") await openStory(page, base, target.storyId);
      const captures: Capture[] = [];
      for (const theme of themeValues) {
        if (theme && themes.global)
          await page.evaluate((g) => window.__figmaBridge.setGlobals(g), { [themes.global]: theme });
        if (Object.keys(target.args).length)
          await page.evaluate((a) => window.__figmaBridge.setArgs(a.id, a.args), {
            id: target.storyId,
            args: target.args,
          });
        captures.push(await page.evaluate(() => window.__figmaBridge.capture()));
      }
      const [main] = captures;
      const tuples =
        captures.length > 1 && main.kind === "layers"
          ? colorTuples(captures.map((c) => (c.kind === "layers" ? solidPaints(c.layers) : [])))
          : undefined;
      const variant = toVariant(main, target, tuples);
      if (variant) component.variants.push(variant);
      else report.skipped.push({ id: target.storyId, reason: "rendered nothing" });
    } catch (err) {
      report.errors.push({ id: target.storyId, reason: (err as Error).message.split("\n")[0] });
    }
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
        return context.newPage();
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

    const components: Component[] = new Array(jobs.length);
    let next = 0;
    let done = 0;
    await Promise.all(
      pages.map(async (page) => {
        while (next < jobs.length) {
          const i = next++;
          try {
            components[i] = await exportComponent(page, base, jobs[i], themes, opts.cap ?? DEFAULT_CAP, report);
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
      report,
    });
  } finally {
    await browser.close();
  }
}
