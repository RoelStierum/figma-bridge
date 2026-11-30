import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The token the plugin receives after pairing. It is persisted, because the MCP client starts a fresh
 * server per session and the plugin should not have to pair again each time.
 */
export function loadToken(): string {
  const fromEnv = process.env.FIGMA_BRIDGE_TOKEN?.trim();
  if (fromEnv) return fromEnv;

  const dir = process.env.APPDATA
    ? join(process.env.APPDATA, "figma-bridge")
    : join(homedir(), ".config", "figma-bridge");
  const file = join(dir, "token");
  try {
    const stored = readFileSync(file, "utf8").trim();
    if (stored) return stored;
  } catch {
    // first run
  }
  const token = randomBytes(24).toString("base64url");
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, token + "\n", { mode: 0o600 });
  return token;
}
