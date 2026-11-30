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

// `import x from "pkg/file?raw"` inlines the file as a string (Vite's convention, so vitest agrees).
const rawImports = {
  name: "raw-imports",
  setup(build) {
    build.onResolve({ filter: /\?raw$/ }, async (args) => {
      const resolved = await build.resolve(args.path.slice(0, -4), { kind: args.kind, resolveDir: args.resolveDir });
      return { path: resolved.path, namespace: "raw" };
    });
    build.onLoad({ filter: /.*/, namespace: "raw" }, async (args) => ({
      contents: await readFile(args.path, "utf8"),
      loader: "text",
    }));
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
    entryPoints: ["src/export/cli.ts"],
    outfile: "dist/export.js",
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["playwright"],
    plugins: [rawImports],
  },
  {
    entryPoints: ["src/compare/cli.ts"],
    outfile: "dist/compare.js",
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["playwright"],
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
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
