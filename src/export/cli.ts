import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { exportStorybook } from "./render.js";

const list = (value?: string) =>
  value
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);

function arg(name: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const log = (line: string) => process.stderr.write(`[export] ${line}\n`);

const url = arg("url") ?? process.env.STORYBOOK_URL;
if (!url) {
  log("set STORYBOOK_URL (or pass --url) to the Storybook to export");
  process.exit(2);
}
const out = resolve(arg("out") ?? process.env.STORYBOOK_EXPORT_OUT ?? "exports/figma-export.json");

try {
  const result = await exportStorybook({
    url,
    auth: process.env.STORYBOOK_AUTH,
    include: list(process.env.STORYBOOK_INCLUDE),
    exclude: list(process.env.STORYBOOK_EXCLUDE),
    concurrency: Number(arg("concurrency") ?? process.env.STORYBOOK_CONCURRENCY ?? 4),
    themeGlobal: process.env.STORYBOOK_THEME_GLOBAL,
    tokenPrefixes: list(process.env.STORYBOOK_TOKEN_PREFIX),
    browserChannel: process.env.STORYBOOK_BROWSER_CHANNEL,
    nested: { fiber: process.env.STORYBOOK_NESTED !== "0", attr: process.env.STORYBOOK_COMPONENT_ATTR || undefined },
    log,
  });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2));
  const variants = result.components.reduce((n, c) => n + c.variants.length, 0);
  const { skipped, fallbacks, errors } = result.report;
  log(
    `wrote ${out}: ${result.components.length} components, ${variants} variants ` +
      `(${skipped.length} skipped, ${fallbacks.length} fallbacks, ${errors.length} errors)`,
  );
  process.exit(errors.length ? 1 : 0);
} catch (err) {
  log(`failed: ${(err as Error).message}`);
  process.exit(1);
}
