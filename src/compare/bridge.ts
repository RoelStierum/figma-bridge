import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

type Content = { type: string; text?: string; data?: string; file?: string };

/** The figma-bridge tools: an existing test driver over HTTP, or a server of our own over stdio. */
export interface Tools {
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; png?: Buffer }>;
  close(): Promise<void>;
}

async function unpack(isError: boolean | undefined, content: Content[]) {
  const text = content.find((c) => c.type === "text")?.text ?? "";
  if (isError) throw new Error(text || "tool failed");
  const image = content.find((c) => c.type === "image");
  const png = image?.data ? Buffer.from(image.data, "base64") : image?.file ? await readFile(image.file) : undefined;
  return { text, png };
}

export async function connect(bridge?: string): Promise<Tools> {
  if (bridge) {
    const base = bridge.replace(/\/$/, "");
    return {
      async call(name, args) {
        const res = await fetch(`${base}/${name}`, {
          method: "POST",
          body: JSON.stringify(args),
          signal: AbortSignal.timeout(120_000),
        });
        if (!res.ok) throw new Error(`${name}: HTTP ${res.status} ${await res.text()}`);
        const body = (await res.json()) as { isError?: boolean; content: Content[] };
        return unpack(body.isError, body.content);
      },
      async close() {},
    };
  }
  const client = new Client({ name: "figma-bridge-compare", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("./server.js", import.meta.url))],
      stderr: "ignore",
    }),
  );
  return {
    async call(name, args) {
      const result = await client.callTool({ name, arguments: args });
      return unpack(result.isError as boolean | undefined, result.content as Content[]);
    },
    close: () => client.close(),
  };
}
