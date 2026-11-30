# figma-bridge

A free, self-hosted Figma MCP server. It needs no API key and has no rate limits. Your Storybook can be synced in as real Figma components.

figma-bridge talks to Figma through a small development plugin that runs inside the Figma desktop app. It never calls the Figma REST API, so per-plan quotas don't apply. The only limit is how fast your own machine runs.

It works with Claude Code, Claude Desktop, Cursor, GitHub Copilot and any other MCP client that speaks stdio.

> **Status: early.** Milestone 1 is done: the bridge, pairing, `get_selection` and `export_node_image`. The roadmap below lists what comes next.

## Why

Most Figma MCP servers wrap the Figma REST API. That works until you hit the per-plan rate limits, which happens within minutes once an AI agent is iterating on a design. The official Dev Mode MCP also needs a paid seat.

figma-bridge takes a different route:

|                                 | REST-based MCP servers   | figma-bridge                     |
| ------------------------------- | ------------------------ | -------------------------------- |
| API key / token from Figma      | required                 | not needed                       |
| Rate limits                     | per plan                 | none                             |
| Works on the free Starter plan  | barely                   | yes                              |
| Can **write** to the file       | mostly read-only         | yes (creates, edits, components) |
| Sees the open file in real time | no, it reads saved state | yes, through the plugin API      |
| Storybook → Figma components    | no                       | yes (roadmap: M4)                |

## How it works

```
 MCP client (Claude, Cursor, ...)
        │  stdio (MCP)
        ▼
 figma-bridge server ──── ws://127.0.0.1:3055 ────► Figma plugin UI (iframe)
   Node, zod-validated     token-paired, one             │  postMessage
                           plugin at a time              ▼
                                                    plugin sandbox ──► Figma Plugin API
```

- **Server.** The server only listens on `127.0.0.1`. A plugin connection has to present a pairing token before it can do anything.
- **Requests.** Every request has an id, a 30 s timeout and a structured `{ code, message }` error.
- **Large payloads.** Payloads over 512 KB are chunked, and long batches report MCP progress.
- **Logging.** All logs go to stderr, because stdout belongs to the MCP transport.

## Setup

Requires Node 22+ and the Figma **desktop** app.

### 1. Build

```bash
git clone https://github.com/RoelStierum/figma-bridge.git
cd figma-bridge
npm install
npm run build
```

### 2. Add it to your MCP client

**Claude Code**

```bash
claude mcp add --scope user figma-bridge -- node /absolute/path/to/figma-bridge/dist/server.js
```

**`.mcp.json`** (Claude Desktop, Cursor)

```json
{
  "mcpServers": {
    "figma-bridge": {
      "command": "node",
      "args": ["/absolute/path/to/figma-bridge/dist/server.js"]
    }
  }
}
```

**`.vscode/mcp.json`** (GitHub Copilot)

```json
{
  "servers": {
    "figma-bridge": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/figma-bridge/dist/server.js"]
    }
  }
}
```

### 3. Import the Figma plugin

1. In Figma desktop, go to **Plugins → Development → Import plugin from manifest…**
2. Select `plugin/manifest.json` from this repo.
3. Open any design file and run **Plugins → Development → figma-bridge**.

### 4. Pair

The first run generates a pairing token and saves it, so you only pair once. To print it:

```bash
npm run token
```

Paste the token into the plugin and press **Connect**. The status dot turns green and shows the file name. Ask your agent to run `bridge_status` to confirm.

## Tools

### Available now

| Tool                | Description                                                                 |
| ------------------- | --------------------------------------------------------------------------- |
| `bridge_status`     | Whether the plugin is connected, and to which file                          |
| `get_selection`     | The selected nodes on the current page                                      |
| `export_node_image` | A node as PNG (returned as an image the agent can look at) or as SVG markup |

### Roadmap

| Milestone | Tools                                                                                                                                                                                                                                                                                  |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M2        | `get_document_info`, `get_pages`, `get_node`, `find_nodes`, `create_frame` / `text` / `rectangle` / `ellipse` / `svg_node`, `set_auto_layout` / `fills` / `strokes` / `effects` / `corner_radius`, `resize`, `move`, `rename`, `reparent`, `delete_node`, `import_layer_tree`, `batch` |
| M3        | `list_local_components`, `create_component`, `combine_as_variants`, `add_component_property`, `create_instance`, `set_instance_properties`, `list_variables`, `create_variable_collection`, `create_variable`, `bind_variable`                                                         |
| M4        | Storybook export CLI + `sync_storybook`                                                                                                                                                                                                                                                |

There is no "run arbitrary JS" tool. It only exists if you start the server with `FIGMA_BRIDGE_ALLOW_EVAL=1`, and it is off by default.

## Storybook → Figma (roadmap: M4)

This turns your Storybook into real Figma components with variants:

1. **Export.** `npm run export` opens every story of any Storybook 8+ (`STORYBOOK_URL/index.json`) in Playwright and converts the rendered DOM to Figma layers with `@builder.io/html-to-figma`. It writes the result to `exports/figma-export.json`.
2. **Variants.** Every combination of a component's `select`, `radio` and `boolean` argTypes becomes a variant. A component with more than 32 combinations, or one whose story ignores args, falls back to one variant per story (`Story=<name>`).
3. **Themes.** If your Storybook has a `theme` global, the CSS custom properties become a Figma variable collection with one mode per theme. Fills and strokes are then bound to those variables.
4. **Sync.** `sync_storybook` upserts the components into the open file. Each component stores its story id and a content hash. Changed components are rebuilt in place, so node ids and existing instances survive. Removed stories are reported but never deleted.

| Variable         | Purpose                                                    |
| ---------------- | ---------------------------------------------------------- |
| `STORYBOOK_URL`  | Base URL of the Storybook to export                        |
| `STORYBOOK_AUTH` | Optional `user:password` for a Storybook behind Basic auth |

The free Starter plan can't publish team libraries, so the sync writes into the design file itself.

## Configuration

| Variable                  | Default    | Purpose                                                          |
| ------------------------- | ---------- | ---------------------------------------------------------------- |
| `FIGMA_BRIDGE_PORT`       | `3055`     | WebSocket port. The plugin manifest allows `localhost:3055` only |
| `FIGMA_BRIDGE_TOKEN`      | saved file | Use a fixed pairing token instead of the saved one               |
| `FIGMA_BRIDGE_ALLOW_EVAL` | off        | Register the `eval` tool                                         |

The saved token lives in `%APPDATA%/figma-bridge/token` on Windows and in `~/.config/figma-bridge/token` elsewhere.

When two MCP clients start the server at the same time, the first one owns the port. The second keeps running and its Figma tools answer `NOT_CONNECTED`.

## Development

```bash
npm run dev          # esbuild watch: server + plugin
npm test             # vitest, including a mock plugin client (no Figma needed)
npm run typecheck
npm run lint
```

| Path                     | What                                                                  |
| ------------------------ | --------------------------------------------------------------------- |
| `src/shared/ops.ts`      | One zod schema per operation. Each entry is an MCP tool automatically |
| `src/shared/protocol.ts` | Bridge frames, error codes, chunking                                  |
| `src/server/`            | MCP server and WebSocket bridge                                       |
| `src/plugin/`            | Figma plugin: `code.ts` (sandbox) and `ui.ts` (WebSocket relay)       |

To add a tool, add its schema to `ops.ts`, add a handler in `src/plugin/handlers/`, and map the two together in `src/plugin/code.ts`.

## License

MIT
