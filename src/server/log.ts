// stdout carries the MCP stdio transport, so every log line goes to stderr.
export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export const log: Logger = {
  info: (msg) => process.stderr.write(`[figma-bridge] ${msg}\n`),
  warn: (msg) => process.stderr.write(`[figma-bridge] warn: ${msg}\n`),
  error: (msg) => process.stderr.write(`[figma-bridge] error: ${msg}\n`),
};

export const silentLog: Logger = { info: () => {}, warn: () => {}, error: () => {} };
