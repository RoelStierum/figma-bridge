import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { batchOp, ops, type OpResults } from "../shared/ops.js";
import { BridgeError } from "../shared/protocol.js";
import type { Bridge } from "./bridge.js";
import { syncTool } from "./sync-tool.js";

const json = (value: unknown): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
});

const failure = (err: unknown): CallToolResult => {
  const { code, message } = BridgeError.shape(err);
  return { isError: true, content: [{ type: "text", text: `${code}: ${message}` }] };
};

/** Ops whose result is not plain JSON. Everything else is returned as JSON text. */
const formatters: { [N in keyof OpResults]?: (result: OpResults[N]) => CallToolResult } = {
  export_node_image: (out) =>
    out.format === "png"
      ? { content: [{ type: "image", data: out.data, mimeType: "image/png" }] }
      : { content: [{ type: "text", text: out.data }] },
};

/** Every op in `shared/ops.ts` becomes an MCP tool that forwards to the plugin. */
export function registerTools(server: McpServer, bridge: Bridge) {
  server.registerTool(
    "bridge_status",
    { description: "Show whether the Figma plugin is connected and which file it has open.", inputSchema: {} },
    async () => json(bridge.status()),
  );

  server.registerTool(
    "pair_plugin",
    {
      description:
        "Pair the Figma plugin with the code it shows (e.g. 1234-5678). Only needed once per machine; ask the user for the code.",
      inputSchema: { code: z.string().min(4).describe("The code shown in the figma-bridge plugin window") },
    },
    async ({ code }) => {
      try {
        return json({ paired: true, ...bridge.pair(code) });
      } catch (err) {
        return failure(err);
      }
    },
  );

  // widened: a union of every op's schema defeats the SDK's callback inference
  const tools = { ...ops, batch: batchOp, sync_storybook: syncTool } as Record<
    string,
    {
      description: string;
      input: z.ZodType;
      timeoutMs?: number;
      /** Turns the tool's arguments into the plugin payload, for tools that do server-side work first. */
      prepare?: (args: never) => Promise<unknown>;
    }
  >;
  for (const [name, { description, input, timeoutMs, prepare }] of Object.entries(tools)) {
    server.registerTool(name, { description, inputSchema: input as z.ZodObject }, async (args, extra) => {
      const token = extra._meta?.progressToken;
      try {
        const payload = prepare ? await prepare(args as never) : args;
        const result = await bridge.request(name, payload, {
          timeoutMs,
          onProgress:
            token === undefined
              ? undefined
              : ({ done, total, label }) =>
                  void extra.sendNotification({
                    method: "notifications/progress",
                    params: { progressToken: token, progress: done, total, message: label },
                  }),
        });
        const format = formatters[name as keyof OpResults] as ((r: unknown) => CallToolResult) | undefined;
        return format ? format(result) : json(result);
      } catch (err) {
        return failure(err);
      }
    });
  }
}
