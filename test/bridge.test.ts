import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Bridge } from "../src/server/bridge.js";
import { silentLog } from "../src/server/log.js";
import { BridgeError, CLOSE_PROTOCOL, CLOSE_REPLACED, CLOSE_UNAUTHORIZED } from "../src/shared/protocol.js";
import { MockPlugin } from "./mock-plugin.js";

const TOKEN = "test-token";
let bridge: Bridge;
const plugins: MockPlugin[] = [];

function plugin(...args: ConstructorParameters<typeof MockPlugin> extends [number, ...infer R] ? R : never) {
  const p = new MockPlugin(bridge.port!, ...args);
  plugins.push(p);
  return p;
}

async function rejection(promise: Promise<unknown>): Promise<BridgeError> {
  try {
    await promise;
  } catch (err) {
    return err as BridgeError;
  }
  throw new Error("expected a rejection");
}

beforeEach(async () => {
  bridge = new Bridge({ token: TOKEN, port: 0, logger: silentLog, timeoutMs: 1000, helloTimeoutMs: 200 });
  expect(await bridge.start()).toBe("listening");
});

afterEach(async () => {
  for (const p of plugins.splice(0)) p.socket.terminate();
  await bridge.close();
});

describe("pairing", () => {
  it("accepts the right token and reports the file", async () => {
    expect(await plugin().pair(TOKEN, "Design system")).toBe("welcome");
    expect(bridge.status()).toMatchObject({ connected: true, fileName: "Design system" });
  });

  it("closes connections with a wrong token", async () => {
    expect(await plugin().pair("wrong")).toBe(CLOSE_UNAUTHORIZED);
    expect(bridge.status().connected).toBe(false);
  });

  it("closes connections that send a request before hello", async () => {
    const p = plugin();
    await p.opened();
    p.socket.send(JSON.stringify({ v: 1, id: "1", type: "get_selection", payload: {} }));
    expect(await p.waitClosed()).toBe(CLOSE_PROTOCOL);
  });

  it("closes connections that never say hello", async () => {
    const p = plugin();
    await p.opened();
    expect(await p.waitClosed()).toBe(CLOSE_PROTOCOL);
  });

  it("lets a new plugin window replace the old one and fails the old window's requests", async () => {
    const first = plugin(() => "ignore");
    await first.pair(TOKEN);
    const inFlight = rejection(bridge.request("get_selection", {}));
    const second = plugin();
    await second.pair(TOKEN, "Second");
    expect(await first.waitClosed()).toBe(CLOSE_REPLACED);
    expect((await inFlight).code).toBe("NOT_CONNECTED");
    expect(bridge.status().fileName).toBe("Second");
    expect(await bridge.request("get_selection", { a: 1 })).toEqual({ echo: { a: 1 } });
  });
});

describe("requests", () => {
  it("fails fast when no plugin is connected", async () => {
    expect((await rejection(bridge.request("get_selection", {}))).code).toBe("NOT_CONNECTED");
  });

  it("round-trips a request", async () => {
    await plugin().pair(TOKEN);
    expect(await bridge.request("get_selection", { x: 1 })).toEqual({ echo: { x: 1 } });
  });

  it("passes plugin errors through as structured errors", async () => {
    await plugin((f) => ({ id: f.id, ok: false, error: { code: "NODE_NOT_FOUND", message: "no layer 1:2" } })).pair(
      TOKEN,
    );
    const err = await rejection(bridge.request("export_node_image", { id: "1:2" }));
    expect(err).toBeInstanceOf(BridgeError);
    expect(err).toMatchObject({ code: "NODE_NOT_FOUND", message: "no layer 1:2" });
  });

  it("times out when the plugin does not answer", async () => {
    await plugin(() => "ignore").pair(TOKEN);
    expect((await rejection(bridge.request("get_selection", {}, { timeoutMs: 50 }))).code).toBe("TIMEOUT");
  });

  it("rejects pending requests when the plugin disconnects", async () => {
    const p = plugin(() => "ignore");
    await p.pair(TOKEN);
    const inFlight = rejection(bridge.request("get_selection", {}));
    p.socket.close();
    expect((await inFlight).code).toBe("NOT_CONNECTED");
  });

  it("forwards progress frames", async () => {
    await plugin((f, progress) => {
      progress(1, 2);
      progress(2, 2);
      return { id: f.id, ok: true, result: "done" };
    }).pair(TOKEN);
    const seen: number[] = [];
    expect(await bridge.request("batch", {}, { onProgress: (p) => seen.push(p.done) })).toBe("done");
    expect(seen).toEqual([1, 2]);
  });
});

describe("chunking", () => {
  it("moves payloads above the frame limit in both directions", async () => {
    await bridge.close();
    bridge = new Bridge({ token: TOKEN, port: 0, logger: silentLog, maxFrameChars: 1024 });
    await bridge.start();
    const big = "p".repeat(10_000);
    const p = plugin((f) => ({ id: f.id, ok: true, result: { size: (f.payload as string).length, back: big } }), 1024);
    await p.pair(TOKEN);
    expect(await bridge.request("import_layer_tree", big)).toEqual({ size: 10_000, back: big });
  });
});

describe("port", () => {
  it("reports port-in-use instead of throwing", async () => {
    const second = new Bridge({ token: TOKEN, port: bridge.port, logger: silentLog });
    expect(await second.start()).toBe("port-in-use");
    expect((await rejection(second.request("get_selection", {}))).message).toMatch(/another process/);
    await second.close();
  });
});
