import * as esbuild from "esbuild";
import { readFile, writeFile } from "node:fs/promises";

const watch = process.argv.includes("--watch");

const injectUi = {
  name: "inject-ui",
  setup(build) {
    build.onEnd(async (result) => {
      if (result.errors.length) return;
      const js = result.outputFiles.find((f) => f.path.endsWith(".js")).text.replaceAll("</script", "<\\/script");
      const html = await readFile("src/plugin/ui.html", "utf8");
      // a function replacer: `$&`-style patterns in the bundle must not be expanded
      await writeFile(
        "plugin/ui.html",
        html.replace("</body>", () => `<script>${js}</script>\n  </body>`),
      );
    });
  },
};

const configs = [
  {
    entryPoints: ["src/server/index.ts"],
    outfile: "dist/server.js",
    platform: "node",
    format: "esm",
    target: "node22",
    // one self-contained file, so `npx` installs nothing else; ws is CommonJS and needs a real `require`
    external: ["bufferutil", "utf-8-validate"],
    banner: {
      js: "#!/usr/bin/env node\nimport { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
  },
  {
    entryPoints: ["src/plugin/code.ts"],
    outfile: "plugin/code.js",
    platform: "neutral",
    format: "iife",
    target: "es2020",
    mainFields: ["module", "main"],
  },
  {
    entryPoints: ["src/plugin/ui.ts"],
    outfile: "plugin/ui.js",
    platform: "browser",
    format: "iife",
    target: "es2020",
    write: false,
    plugins: [injectUi],
  },
].map((c) => ({ bundle: true, logLevel: "info", minify: c.platform !== "node" && !watch, ...c }));

if (watch) {
  for (const c of configs) await (await esbuild.context(c)).watch();
} else {
  await Promise.all(configs.map((c) => esbuild.build(c)));
}
