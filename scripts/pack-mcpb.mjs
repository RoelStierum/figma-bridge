// Builds dist/figma-bridge.mcpb for Claude Desktop: the bundled server, mcpb/manifest.json with the
// version from package.json and the tool list read from the built server itself, LICENSE and the icon.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const stage = join(root, "dist", "mcpb-stage");
const output = join(root, "dist", "figma-bridge.mcpb");
const cli = join(root, "node_modules", "@anthropic-ai", "mcpb", "dist", "cli", "cli.js");
const node = (...args) => execFileSync(process.execPath, args, { cwd: root, stdio: "inherit" });

node("build.mjs");

// Ask the built server for its tools, so the manifest never drifts from the code.
// Port 0 and a throwaway token keep it clear of a running bridge and of the saved token.
const client = new Client({ name: "pack-mcpb", version: "0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [join(root, "dist", "server.js")],
    env: { ...process.env, FIGMA_BRIDGE_PORT: "0", FIGMA_BRIDGE_TOKEN: "pack-mcpb" },
    stderr: "ignore",
  }),
);
const { tools } = await client.listTools();
await client.close();

const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const manifest = JSON.parse(readFileSync(join(root, "mcpb", "manifest.json"), "utf8"));
delete manifest.$schema;
manifest.version = version;
manifest.tools = tools.map(({ name, description }) => ({ name, description }));

rmSync(stage, { recursive: true, force: true });
mkdirSync(join(stage, "server"), { recursive: true });
writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
copyFileSync(join(root, "dist", "server.js"), join(stage, "server", "index.js"));
copyFileSync(join(root, "mcpb", "icon.png"), join(stage, "icon.png"));
copyFileSync(join(root, "LICENSE"), join(stage, "LICENSE"));

node(cli, "validate", join(stage, "manifest.json"));
rmSync(output, { force: true });
node(cli, "pack", stage, output);
rmSync(stage, { recursive: true, force: true });
console.log(`${output} (${statSync(output).size} bytes, v${version}, ${tools.length} tools)`);
