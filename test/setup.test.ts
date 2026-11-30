import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mergeServer } from "../src/setup/merge.js";
import { configDir, jsonClients, pluginDir, type Platform } from "../src/setup/paths.js";

const entry = { command: "npx", args: ["-y", "figma-bridge-mcp"] };

describe("mergeServer", () => {
  it("creates a config when the file does not exist or is empty", () => {
    for (const text of [undefined, "", "  \n"]) {
      const out = mergeServer(text, "mcpServers", "figma", entry);
      expect(out.status).toBe("added");
      expect(JSON.parse((out as { text: string }).text)).toEqual({ mcpServers: { figma: entry } });
    }
  });

  it("keeps other servers and settings", () => {
    const text = JSON.stringify({ theme: "dark", mcpServers: { github: { command: "gh-mcp" } } });
    const out = mergeServer(text, "mcpServers", "figma", entry) as { status: string; text: string };
    expect(out.status).toBe("added");
    expect(JSON.parse(out.text)).toEqual({
      theme: "dark",
      mcpServers: { github: { command: "gh-mcp" }, figma: entry },
    });
  });

  it("is idempotent", () => {
    const first = mergeServer(undefined, "servers", "figma", entry) as { text: string };
    expect(mergeServer(first.text, "servers", "figma", entry)).toEqual({ status: "unchanged" });
  });

  it("updates an outdated figma entry", () => {
    const text = JSON.stringify({ mcpServers: { figma: { command: "node", args: ["old.js"] } } });
    expect(mergeServer(text, "mcpServers", "figma", entry).status).toBe("updated");
  });

  it("leaves a figma-bridge registered under another name alone", () => {
    const text = JSON.stringify({
      mcpServers: { "figma-bridge": { command: "node", args: ["figma-bridge/dist/server.js"] } },
    });
    expect(mergeServer(text, "mcpServers", "figma", entry)).toEqual({ status: "exists", as: "figma-bridge" });
  });

  it("refuses malformed or unexpected configs instead of overwriting them", () => {
    expect(mergeServer("{ // comment\n }", "servers", "figma", entry).status).toBe("invalid");
    expect(mergeServer("[1, 2]", "servers", "figma", entry).status).toBe("invalid");
    expect(mergeServer('{"servers": []}', "servers", "figma", entry).status).toBe("invalid");
  });
});

describe("paths", () => {
  const win: Platform = { env: { APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, home: "C:\\Users\\u", platform: "win32" };
  const mac: Platform = { env: {}, home: "/Users/u", platform: "darwin" };
  const linux: Platform = { env: {}, home: "/home/u", platform: "linux" };
  const file = (p: Platform, id: string) => jsonClients(p).find((c) => c.id === id)!.file;

  it("puts figma-bridge's own files in APPDATA or ~/.config", () => {
    expect(configDir(win)).toBe(join(win.env.APPDATA!, "figma-bridge"));
    expect(configDir(linux)).toBe(join("/home/u", ".config", "figma-bridge"));
  });

  it("unpacks the plugin in a visible folder in the home directory, never under AppData", () => {
    expect(pluginDir(win)).toBe(join("C:\\Users\\u", "figma-bridge", "plugin"));
    expect(pluginDir(win)).not.toMatch(/AppData/);
    expect(pluginDir(mac)).toBe(join("/Users/u", "figma-bridge", "plugin"));
  });

  it("finds each client's config per platform", () => {
    expect(file(win, "claude-desktop")).toBe(join(win.env.APPDATA!, "Claude", "claude_desktop_config.json"));
    expect(file(mac, "claude-desktop")).toBe(
      join("/Users/u", "Library", "Application Support", "Claude", "claude_desktop_config.json"),
    );
    expect(file(linux, "vscode")).toBe(join("/home/u", ".config", "Code", "User", "mcp.json"));
    expect(file(mac, "cursor")).toBe(join("/Users/u", ".cursor", "mcp.json"));
  });

  it("uses the servers key and a stdio type for VS Code", () => {
    const vscode = jsonClients(linux).find((c) => c.id === "vscode")!;
    expect(vscode.key).toBe("servers");
    expect(vscode.entry).toMatchObject({ type: "stdio", command: "npx" });
  });
});
