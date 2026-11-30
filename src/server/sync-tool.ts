import { readFile } from "node:fs/promises";
import { z } from "zod";
import { BridgeError } from "../shared/protocol.js";
import { fromExport, syncOp, type SyncInput } from "../shared/sync.js";

/** The export JSON from a local path or an http(s) URL. */
async function readSource(source: string): Promise<unknown> {
  try {
    if (/^https?:\/\//i.test(source)) {
      const res = await fetch(source);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    }
    return JSON.parse(await readFile(source, "utf8"));
  } catch (err) {
    throw new BridgeError("INVALID_INPUT", `could not read ${source}: ${err instanceof Error ? err.message : err}`);
  }
}

/**
 * The MCP tool takes a file path or URL; the server reads and validates the export, the plugin gets the payload.
 */
export const syncTool = {
  description: syncOp.description,
  input: z.object({
    source: z.string().min(1).describe("Path or http(s) URL of the export JSON (npm run export)"),
    page: syncOp.input.shape.page,
    dryRun: syncOp.input.shape.dryRun.describe("Report what would change without touching the file"),
    force: syncOp.input.shape.force.describe("Rebuild every variant, also unchanged ones (node ids stay)"),
  }),
  timeoutMs: syncOp.timeoutMs,
  async prepare(args: { source: string; page?: string; dryRun?: boolean; force?: boolean }): Promise<SyncInput> {
    let payload;
    try {
      payload = fromExport(await readSource(args.source));
    } catch (err) {
      if (err instanceof BridgeError) throw err;
      throw new BridgeError("INVALID_INPUT", `not a figma-bridge export: ${err instanceof Error ? err.message : err}`);
    }
    return { page: args.page ?? "Components", dryRun: args.dryRun ?? false, force: args.force ?? false, payload };
  },
};
