import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { DEFAULT_PORT } from "../shared/protocol.js";
import { Bridge } from "./bridge.js";
import { log } from "./log.js";
import { configDir, loadToken } from "./token.js";
import { registerTools } from "./tools.js";

const { token, source } = loadToken();

if (process.argv.includes("--print-token")) {
  process.stdout.write(token + "\n");
  process.exit(0);
}

const port = Number(process.env.FIGMA_BRIDGE_PORT ?? DEFAULT_PORT);
const bridge = new Bridge({ token, port });
const state = await bridge.start();

if (state === "port-in-use") {
  log.warn(`port ${port} is in use by another figma-bridge; Figma tools will report NOT_CONNECTED in this session`);
} else {
  log.info(`listening on ws://127.0.0.1:${port}`);
  log.info(
    source === "env"
      ? "pairing token: from FIGMA_BRIDGE_TOKEN"
      : `pairing token (${source === "new" ? "new" : "saved in " + configDir()}): ${token}`,
  );
}

const server = new McpServer({ name: "figma-bridge", version: "0.1.0" });
registerTools(server, bridge);

await server.connect(new StdioServerTransport());

const shutdown = async () => {
  await bridge.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("close", shutdown);
