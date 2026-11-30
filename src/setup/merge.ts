export type MergeResult =
  | { status: "added" | "updated"; text: string }
  | { status: "unchanged" }
  /** Another entry already runs figma-bridge; adding a second would fight it for the port. */
  | { status: "exists"; as: string }
  | { status: "invalid"; reason: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Adds or updates one server entry in an MCP client config, leaving everything else as it is.
 * `text` is the current file content, or undefined when the file does not exist yet.
 */
export function mergeServer(
  text: string | undefined,
  key: string,
  name: string,
  entry: Record<string, unknown>,
): MergeResult {
  let config: unknown = {};
  if (text !== undefined && text.trim()) {
    try {
      config = JSON.parse(text);
    } catch (err) {
      return { status: "invalid", reason: `not plain JSON (${(err as Error).message})` };
    }
  }
  if (!isObject(config)) return { status: "invalid", reason: "the top level is not an object" };
  const servers = config[key] ?? {};
  if (!isObject(servers)) return { status: "invalid", reason: `"${key}" is not an object` };

  for (const [other, value] of Object.entries(servers)) {
    if (other !== name && JSON.stringify(value).includes("figma-bridge")) return { status: "exists", as: other };
  }
  const current = servers[name];
  if (JSON.stringify(current) === JSON.stringify(entry)) return { status: "unchanged" };

  const next = { ...config, [key]: { ...servers, [name]: entry } };
  return { status: current === undefined ? "added" : "updated", text: JSON.stringify(next, null, 2) + "\n" };
}
