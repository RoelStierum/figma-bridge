import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import pkg from "../../package.json" with { type: "json" };
import { DEFAULT_PORT } from "../shared/protocol.js";
import { Bridge } from "./bridge.js";
import { log } from "./log.js";
import { loadToken } from "./token.js";
import { registerTools } from "./tools.js";

const port = Number(process.env.FIGMA_BRIDGE_PORT ?? DEFAULT_PORT);
const bridge = new Bridge({ token: loadToken(), port });

if ((await bridge.start()) === "port-in-use") {
  log.warn(`port ${port} is in use by another figma-bridge; Figma tools will report NOT_CONNECTED in this session`);
} else {
  log.info(`v${pkg.version} listening on ws://127.0.0.1:${port}`);
}

const server = new McpServer({ name: "figma-bridge", version: pkg.version });
registerTools(server, bridge);
await server.connect(new StdioServerTransport());

const shutdown = async () => {
  await bridge.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("close", shutdown);
