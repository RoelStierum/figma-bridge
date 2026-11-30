import {
  ChunkAssembler,
  CLOSE_REPLACED,
  CLOSE_UNAUTHORIZED,
  DEFAULT_PORT,
  encodeFrame,
  RequestFrame,
} from "../shared/protocol.js";
import type { CodeToUi, UiToCode } from "./messages.js";

const URL = `ws://localhost:${DEFAULT_PORT}`;
const RECONNECT_MS = 2000;

type State = "connecting" | "connected" | "disconnected" | "unauthorized" | "replaced";

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const tokenInput = $("token") as HTMLInputElement;

let token = "";
let fileName = "";
let editorType = "figma";
let socket: WebSocket | undefined;
let reconnectTimer: number | undefined;

function toCode(message: UiToCode) {
  parent.postMessage({ pluginMessage: message }, "*");
}

function setState(state: State, detail = "") {
  const labels: Record<State, string> = {
    connecting: "Connecting…",
    connected: "Connected",
    disconnected: "Disconnected",
    unauthorized: "Wrong token",
    replaced: "Taken over by another plugin window",
  };
  $("dot").dataset.state = state;
  $("status").textContent = labels[state];
  $("detail").textContent = detail;
}

function scheduleReconnect() {
  window.clearTimeout(reconnectTimer);
  reconnectTimer = window.setTimeout(connect, RECONNECT_MS);
}

function connect() {
  window.clearTimeout(reconnectTimer);
  if (!token) {
    setState("disconnected", "Paste the token printed by the MCP server (npm run token).");
    return;
  }
  socket?.close();
  const ws = new WebSocket(URL);
  socket = ws;
  const assembler = new ChunkAssembler();
  setState("connecting");

  ws.onopen = () => ws.send(JSON.stringify({ type: "hello", token, fileName, editorType }));

  ws.onmessage = (event) => {
    const message = assembler.accept(String(event.data)) as { type?: string } | undefined;
    if (message === undefined) return;
    if (message.type === "welcome") {
      setState("connected");
      return;
    }
    const request = RequestFrame.safeParse(message);
    if (request.success) toCode({ kind: "request", frame: request.data });
  };

  ws.onclose = (event) => {
    if (socket !== ws) return;
    socket = undefined;
    if (event.code === CLOSE_UNAUTHORIZED) setState("unauthorized", "Check the token and press Connect.");
    else if (event.code === CLOSE_REPLACED) setState("replaced", "Press Connect to take it back.");
    else {
      setState("disconnected", "Is the MCP server running? Retrying…");
      scheduleReconnect();
    }
  };
}

window.onmessage = (event: MessageEvent<{ pluginMessage?: CodeToUi }>) => {
  const message = event.data.pluginMessage;
  if (!message) return;
  switch (message.kind) {
    case "token":
      token = message.token;
      tokenInput.value = token;
      connect();
      break;
    case "file":
      fileName = message.fileName;
      editorType = message.editorType;
      $("file").textContent = fileName;
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "file", fileName }));
      break;
    case "frame":
      if (socket?.readyState === WebSocket.OPEN) for (const part of encodeFrame(message.frame)) socket.send(part);
      break;
  }
};

$("save").onclick = () => {
  token = tokenInput.value.trim();
  toCode({ kind: "token:set", token });
  connect();
};

toCode({ kind: "token:get" });
