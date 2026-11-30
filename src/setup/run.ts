import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mergeServer } from "./merge.js";
import { jsonClients, pluginDir, SERVER_NAME, type ClientId } from "./paths.js";

type Target = ClientId | "claude-code";
const TARGETS: Target[] = ["claude-code", "claude-desktop", "cursor", "vscode"];
const PLUGIN_FILES = ["manifest.json", "code.js", "ui.html"];

interface Options {
  dryRun: boolean;
  targets: Target[];
}

function parseArgs(argv: string[]): Options {
  const only = argv.find((a) => a.startsWith("--only="))?.slice("--only=".length);
  let targets = only ? (only.split(",").map((s) => s.trim()) as Target[]) : TARGETS;
  const unknown = targets.filter((t) => !TARGETS.includes(t));
  if (unknown.length) throw new Error(`unknown client ${unknown.join(", ")}; use ${TARGETS.join(", ")}`);
  if (argv.includes("--no-clients")) targets = [];
  return { dryRun: argv.includes("--dry-run"), targets };
}

const run = (cmd: string, args: string[]) =>
  spawnSync(cmd, args, { encoding: "utf8", shell: process.platform === "win32" });

/** Copies the bundled plugin to a folder that survives npx cache clean-ups; a re-run updates it. */
function installPlugin(dryRun: boolean): string | undefined {
  const source = join(dirname(fileURLToPath(import.meta.url)), "..", "plugin");
  const target = pluginDir();
  if (!PLUGIN_FILES.every((f) => existsSync(join(source, f)))) return undefined;
  if (!dryRun) {
    mkdirSync(target, { recursive: true });
    for (const f of PLUGIN_FILES) copyFileSync(join(source, f), join(target, f));
  }
  return join(target, "manifest.json");
}

function registerClaudeCode(dryRun: boolean): string {
  if (run("claude", ["--version"]).status !== 0) return "not found";
  const list = run("claude", ["mcp", "list"]).stdout ?? "";
  const existing = list.split("\n").find((l) => l.includes("figma-bridge"));
  if (existing) return `already set up (${existing.split(":")[0].trim()})`;
  if (dryRun) return `would run: claude mcp add --scope user ${SERVER_NAME} -- npx -y figma-bridge-mcp`;
  const added = run("claude", ["mcp", "add", "--scope", "user", SERVER_NAME, "--", "npx", "-y", "figma-bridge-mcp"]);
  return added.status === 0 ? "added" : `failed: ${(added.stderr || added.stdout).trim()}`;
}

function registerJsonClient(id: ClientId, dryRun: boolean): string {
  const client = jsonClients().find((c) => c.id === id)!;
  if (!existsSync(client.dir)) return "not found";
  const text = existsSync(client.file) ? readFileSync(client.file, "utf8") : undefined;
  const result = mergeServer(text, client.key, SERVER_NAME, client.entry);
  const snippet = JSON.stringify({ [client.key]: { [SERVER_NAME]: client.entry } });
  switch (result.status) {
    case "unchanged":
      return "already set up";
    case "exists":
      return `already set up (${result.as})`;
    case "invalid":
      return `skipped, ${client.file} is ${result.reason}; add this yourself: ${snippet}`;
  }
  if (dryRun) return `would ${result.status === "added" ? "add" : "update"} ${client.file}`;
  if (text !== undefined) writeFileSync(client.file + ".bak", text);
  writeFileSync(client.file, result.text);
  return `${result.status} in ${client.file}`;
}

/** Shows the manifest in Explorer/Finder, so the user can pick it in Figma's import dialog. */
function revealFile(file: string): boolean {
  const [cmd, args]: [string, string[]] =
    process.platform === "win32"
      ? ["explorer", [`/select,${file}`]]
      : process.platform === "darwin"
        ? ["open", ["-R", file]]
        : ["xdg-open", [dirname(file)]];
  // explorer exits with 1 even when it opened the folder, so only a failed spawn counts
  return !spawnSync(cmd, args).error;
}

function copyToClipboard(text: string): boolean {
  const tools: [string, string[]][] =
    process.platform === "win32"
      ? [["clip", []]]
      : process.platform === "darwin"
        ? [["pbcopy", []]]
        : [
            ["wl-copy", []],
            ["xclip", ["-selection", "clipboard"]],
          ];
  return tools.some(([cmd, args]) => spawnSync(cmd, args, { input: text }).status === 0);
}

/** `figma-bridge-mcp setup`: unpack the plugin and register the server in every MCP client found. */
export async function runSetup(argv: string[]): Promise<number> {
  let options: Options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
  const { dryRun, targets } = options;
  console.log(dryRun ? "figma-bridge setup (dry run, nothing is changed)\n" : "figma-bridge setup\n");

  const labels: Record<Target, string> = {
    "claude-code": "Claude Code",
    ...Object.fromEntries(jsonClients().map((c) => [c.id, c.label])),
  } as Record<Target, string>;
  for (const target of targets) {
    const outcome = target === "claude-code" ? registerClaudeCode(dryRun) : registerJsonClient(target, dryRun);
    console.log(`  ${labels[target].padEnd(15)} ${outcome}`);
  }

  const manifest = installPlugin(dryRun);
  if (!manifest) {
    console.log("\n  The plugin files are missing from this install; build the repo or reinstall the package.");
    return 1;
  }
  const copied = !dryRun && copyToClipboard(manifest);
  const shown = !dryRun && revealFile(manifest);
  console.log(`\n  Figma plugin   ${dryRun ? "would unpack to" : "unpacked to"} ${manifest}`);
  console.log(
    [
      "",
      "Last step in Figma desktop:",
      `  Plugins → Development → Import plugin from manifest… and pick manifest.json` +
        (shown ? " (the folder is open)" : copied ? " (path copied)" : "") +
        ".",
      "Then run it in a file (Ctrl+K / Cmd+K, type figma-bridge); when your AI asks, give it the code it shows.",
      "Restart your AI tool if it was open, so it picks up the new server.",
    ].join("\n"),
  );
  return 0;
}
