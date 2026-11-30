import {
  ChunkAssembler,
  CLOSE_REPLACED,
  DEFAULT_PORT,
  encodeFrame,
  RequestFrame,
  ServerFrame,
} from "../shared/protocol.js";
import type { CodeToUi, ConnectionState as State, UiToCode } from "./messages.js";

const URL = `ws://localhost:${DEFAULT_PORT}`;
const RECONNECT_MS = 2000;

const LABELS: Record<State, string> = {
  connecting: "Connecting…",
  connected: "AI connected",
  disconnected: "Waiting for server",
  pairing: "Not paired",
  replaced: "Paused",
};

const $ = (id: string) => document.getElementById(id) as HTMLElement;

let token = "";
let fileName = "";
let editorType = "figma";
let socket: WebSocket | undefined;
let reconnectTimer: number | undefined;

function toCode(message: UiToCode) {
  parent.postMessage({ pluginMessage: message }, "*");
}

function setState(state: State, detail = "") {
  toCode({ kind: "state", state });
  $("dot").dataset.state = state;
  $("status").textContent = LABELS[state];
  $("detail").textContent = detail;
  $("pairing").hidden = state !== "pairing";
  $("reconnect").hidden = state !== "replaced";
}

function connect() {
  window.clearTimeout(reconnectTimer);
  socket?.close();
  const ws = new WebSocket(URL);
  socket = ws;
  const assembler = new ChunkAssembler();
  setState("connecting");

  ws.onopen = () => ws.send(JSON.stringify({ type: "hello", token: token || undefined, fileName, editorType }));

  ws.onmessage = (event) => {
    const message = assembler.accept(String(event.data));
    if (message === undefined) return;
    const server = ServerFrame.safeParse(message);
    if (server.success) {
      const frame = server.data;
      if (frame.type === "pair") {
        $("code").textContent = frame.code;
        $("phrase").textContent = `pair Figma with code ${frame.code}`;
        setState("pairing", "");
      } else if (frame.type === "paired") {
        token = frame.token;
        toCode({ kind: "token:set", token });
      } else setState("connected");
      return;
    }
    const request = RequestFrame.safeParse(message);
    if (request.success) toCode({ kind: "request", frame: request.data });
  };

  ws.onclose = (event) => {
    if (socket !== ws) return;
    socket = undefined;
    if (event.code === CLOSE_REPLACED) {
      setState("replaced", "Another plugin window took over the connection.");
      return;
    }
    setState("disconnected", "Open your AI tool: the figma-bridge server starts with it.");
    reconnectTimer = window.setTimeout(connect, RECONNECT_MS);
  };
}

window.onmessage = (event: MessageEvent<{ pluginMessage?: CodeToUi }>) => {
  const message = event.data.pluginMessage;
  if (!message) return;
  switch (message.kind) {
    case "token":
      token = message.token;
      connect();
      break;
    case "file":
      fileName = message.fileName;
      editorType = message.editorType;
      $("file").textContent = fileName;
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "file", fileName }));
      break;
    case "last":
      $("last").textContent = message.text;
      if (message.count !== undefined) $("count").textContent = `${message.count} since start`;
      break;
    case "context":
      $("page").textContent = message.page;
      $("selection").textContent =
        message.selection === 0 ? "nothing" : `${message.selection} layer${message.selection === 1 ? "" : "s"}`;
      break;
    case "layout":
      document.body.classList.toggle("compact", message.compact);
      break;
    case "frame":
      if (socket?.readyState === WebSocket.OPEN) for (const part of encodeFrame(message.frame)) socket.send(part);
      break;
  }
};

$("reconnect").onclick = connect;
document.querySelector("header")!.onclick = () => toCode({ kind: "toggle" });
toCode({ kind: "token:get" });
