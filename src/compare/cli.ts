import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { ExportFile, type Variant } from "../export/format.js";
import { installHelpers } from "../export/page.js";
import { variantKey } from "../shared/sync.js";
import { connect, type Tools } from "./bridge.js";
import { diffImages, paintedBox } from "./page.js";
import { parseArgs, renderReport, sizesDiffer, type Row } from "./report.js";

const log = (msg: string) => process.stderr.write(`[compare] ${msg}\n`);
const VIEWPORT = { width: 1280, height: 800 };

interface Job {
  index: number;
  title: string;
  variant: Variant;
}

function credentials(auth?: string) {
  if (!auth) return undefined;
  const i = auth.indexOf(":");
  return i < 0 ? { username: auth, password: "" } : { username: auth.slice(0, i), password: auth.slice(i + 1) };
}

async function launch(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch {
    return chromium.launch({ channel: "chrome" });
  }
}

/** Renders the variant the way the export did (default theme, its args) and screenshots the region it cropped to. */
async function shootBrowser(page: Page, base: string, job: Job, theme?: [string, string]) {
  const url = new URL("iframe.html", base);
  url.searchParams.set("id", job.variant.storyId);
  url.searchParams.set("viewMode", "story");
  if (theme) url.searchParams.set("globals", `${theme[0]}:${theme[1]}`);
  await page.goto(url.toString(), { waitUntil: "load" });
  await page.evaluate(() => window.__figmaBridge.ready());
  if (Object.keys(job.variant.args).length) {
    await page.evaluate((a) => window.__figmaBridge.setArgs(a.id, a.args), {
      id: job.variant.storyId,
      args: job.variant.args,
    });
  }
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  const box = await page.evaluate(paintedBox);
  if (!box) throw new Error("the story draws nothing");
  const png = await page.screenshot({
    fullPage: true,
    clip: { x: box.x, y: box.y, width: job.variant.width, height: job.variant.height },
  });
  return { png, measured: `${box.width}x${box.height}` };
}

/** Finds the synced component by story id and variant key, both stored as plugin data. */
// A document-wide search takes seconds in a file with hundreds of synced components, so there is one search per
// story; its variants are told apart by name, which the sync builds from the same props as the variant key.
function figmaFinder(tools: Tools) {
  const byStory = new Map<string, Promise<{ id: string; name: string }[]>>();
  const sortedName = (name: string) => name.split(/,\s*/).sort().join(", ");
  return async (variant: Variant) => {
    if (!byStory.has(variant.storyId)) {
      byStory.set(
        variant.storyId,
        tools
          .call("find_nodes", {
            pluginData: { key: "sb:storyId", value: variant.storyId },
            types: ["COMPONENT"],
            scope: "document",
            limit: 500,
          })
          .then(({ text }) => JSON.parse(text).nodes),
      );
    }
    const props = Object.keys(variant.props).length ? variant.props : { Story: variant.storyName };
    const key = variantKey(props);
    const nodes = await byStory.get(variant.storyId)!;
    return (nodes.length === 1 ? nodes[0] : nodes.find((n) => sortedName(n.name) === key))?.id;
  };
}

/** Runs one Figma call at a time, so the plugin (on Figma's main thread) is never flooded. */
function serial() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => {});
    return next;
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2), process.env);
  const started = Date.now();
  const file = ExportFile.parse(JSON.parse(await readFile(opts.exportFile, "utf8")));
  const theme: [string, string] | undefined =
    file.tokens.themeGlobal && file.tokens.themes[0] ? [file.tokens.themeGlobal, file.tokens.themes[0]] : undefined;

  let jobs: Job[] = file.components
    .filter((c) => !opts.include.length || opts.include.some((p) => c.title.startsWith(p)))
    .flatMap((c) => c.variants.map((variant) => ({ title: c.title, variant, index: 0 })));
  if (opts.limit) jobs = jobs.slice(0, opts.limit);
  jobs.forEach((job, i) => (job.index = i));
  log(`${jobs.length} variants, ${opts.concurrency} browser pages`);

  const tools = await connect(opts.bridge);
  // a freshly started server waits a few seconds for the plugin to reconnect
  for (let tries = 0; ; tries++) {
    const status = JSON.parse((await tools.call("bridge_status", {})).text);
    if (status.connected) break;
    if (tries === 30) throw new Error("no Figma plugin connected; run figma-bridge in Figma (Ctrl+K)");
    await new Promise((r) => setTimeout(r, 2000));
  }
  const findComponent = figmaFinder(tools);
  const inFigma = serial();

  const imagesDir = join(opts.out, "images");
  await mkdir(imagesDir, { recursive: true });
  // One browser and one context for the whole run, a fresh page per story that is closed right after: a full run
  // with long-lived pages per worker grew to ~9 GB of Chrome memory on a 751-variant Storybook.
  const browser = await launch();
  const context = await browser.newContext({
    viewport: VIEWPORT,
    httpCredentials: credentials(process.env.STORYBOOK_AUTH),
  });
  await context.addInitScript(installHelpers);
  const scratch = await context.newPage();
  const rows: Row[] = [];
  let done = 0;

  const worker = async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const { variant } = job;
      const row: Row = {
        title: job.title,
        storyId: variant.storyId,
        props: variant.props,
        size: { export: `${variant.width}x${variant.height}` },
        sizeMismatch: false,
      };
      try {
        const name = `${String(job.index).padStart(4, "0")}`;
        const save = async (kind: "browser" | "figma" | "diff", png: Buffer) => {
          await writeFile(join(imagesDir, `${name}-${kind}.png`), png);
          row.images = { ...row.images, [kind]: `images/${name}-${kind}.png` };
        };
        const page = await context.newPage();
        const browserShot = await shootBrowser(page, opts.storybook, job, theme).finally(() => page.close());
        row.size.browser = browserShot.measured;
        await save("browser", browserShot.png);
        const id = await inFigma(() => findComponent(variant));
        if (!id) throw new Error("not found in Figma (not synced yet?)");
        const figma = await inFigma(() => tools.call("export_node_image", { id, format: "png", scale: 1 }));
        if (!figma.png) throw new Error("Figma returned no image");
        await save("figma", figma.png);
        const dataUrl = (png: Buffer) => `data:image/png;base64,${png.toString("base64")}`;
        const diff = await scratch.evaluate(diffImages, [dataUrl(browserShot.png), dataUrl(figma.png)] as [
          string,
          string,
        ]);
        row.size.figma = `${diff.figmaWidth}x${diff.figmaHeight}`;
        row.score = diff.score;
        await save("diff", Buffer.from(diff.heatmap.split(",")[1], "base64"));
      } catch (err) {
        row.error = (err as Error).message.split("\n")[0];
      }
      row.sizeMismatch = sizesDiffer(row.size.export, row.size.browser) || sizesDiffer(row.size.export, row.size.figma);
      rows.push(row);
      done++;
      if (done % 25 === 0) log(`${done} compared`);
    }
  };

  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, worker));
  await context.close();
  await browser.close();
  await tools.close();

  const seconds = Math.round((Date.now() - started) / 1000);
  const report = join(opts.out, "report.html");
  await writeFile(report, renderReport(rows, { storybook: opts.storybook, exportFile: opts.exportFile, seconds }));
  log(`wrote ${report}: ${rows.length} variants in ${seconds}s`);
}

main().catch((err) => {
  log(`error: ${(err as Error).message}`);
  process.exit(1);
});
