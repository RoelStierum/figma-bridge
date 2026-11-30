import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function configDir(): string {
  return process.env.APPDATA ? join(process.env.APPDATA, "figma-bridge") : join(homedir(), ".config", "figma-bridge");
}

/**
 * The pairing token survives restarts: Claude Code starts a fresh server per session,
 * and re-pasting a new token into the plugin every time would be a chore.
 */
export function loadToken(): { token: string; source: "env" | "file" | "new" } {
  const fromEnv = process.env.FIGMA_BRIDGE_TOKEN?.trim();
  if (fromEnv) return { token: fromEnv, source: "env" };

  const file = join(configDir(), "token");
  try {
    const stored = readFileSync(file, "utf8").trim();
    if (stored) return { token: stored, source: "file" };
  } catch {
    // first run
  }
  const token = randomBytes(24).toString("base64url");
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(file, token + "\n", { mode: 0o600 });
  return { token, source: "new" };
}
