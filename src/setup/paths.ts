import { homedir } from "node:os";
import { join } from "node:path";

export interface Platform {
  env: Record<string, string | undefined>;
  home: string;
  platform: NodeJS.Platform;
}

export const currentPlatform = (): Platform => ({ env: process.env, home: homedir(), platform: process.platform });

/** Where figma-bridge keeps its pairing token. */
export function configDir({ env, home }: Platform = currentPlatform()): string {
  return env.APPDATA ? join(env.APPDATA, "figma-bridge") : join(home, ".config", "figma-bridge");
}

/** Where setup unpacks the Figma plugin: a visible folder, because Figma's file dialog won't show AppData. */
export function pluginDir({ home }: Platform = currentPlatform()): string {
  return join(home, "figma-bridge", "plugin");
}

/** The per-user folder an app keeps its config in: %APPDATA% on Windows, Application Support on macOS. */
function appData({ env, home, platform }: Platform, app: string): string {
  if (platform === "win32") return join(env.APPDATA ?? join(home, "AppData", "Roaming"), app);
  if (platform === "darwin") return join(home, "Library", "Application Support", app);
  return join(env.XDG_CONFIG_HOME ?? join(home, ".config"), app);
}

export type ClientId = "claude-desktop" | "cursor" | "vscode";

export interface JsonClient {
  id: ClientId;
  label: string;
  /** The client counts as installed when this folder exists. */
  dir: string;
  file: string;
  /** Top-level key that holds the servers. */
  key: "mcpServers" | "servers";
  entry: Record<string, unknown>;
}

export const SERVER_NAME = "figma";
const command = { command: "npx", args: ["-y", "figma-bridge-mcp"] };

export function jsonClients(p: Platform = currentPlatform()): JsonClient[] {
  const claude = appData(p, "Claude");
  const vscode = join(appData(p, "Code"), "User");
  const cursor = join(p.home, ".cursor");
  return [
    {
      id: "claude-desktop",
      label: "Claude Desktop",
      dir: claude,
      file: join(claude, "claude_desktop_config.json"),
      key: "mcpServers",
      entry: command,
    },
    { id: "cursor", label: "Cursor", dir: cursor, file: join(cursor, "mcp.json"), key: "mcpServers", entry: command },
    {
      id: "vscode",
      label: "VS Code",
      dir: vscode,
      file: join(vscode, "mcp.json"),
      key: "servers",
      entry: { type: "stdio", ...command },
    },
  ];
}
