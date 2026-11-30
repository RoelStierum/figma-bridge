<div align="center">

# figma-bridge

**A free, self-hosted MCP server for Figma, plus a Storybook-to-Figma component sync.**

It needs no API key and has no rate limits. Your agent reads and writes the open file through a local Figma plugin, so the Figma REST API is never involved.

[![MCP](https://img.shields.io/badge/MCP-stdio-2d2f7f?style=for-the-badge)](https://modelcontextprotocol.io)
[![Figma](https://img.shields.io/badge/Figma-plugin_API-449dd7?style=for-the-badge&logo=figma&logoColor=white)](https://developers.figma.com/docs/plugins/)
[![Node 22](https://img.shields.io/badge/Node-22+-5bc5f2?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![MIT](https://img.shields.io/badge/License-MIT-71717a?style=for-the-badge)](./LICENSE)

</div>

---

## Why

Most Figma MCP servers wrap the REST API. Its per-plan rate limits run out within minutes once an agent iterates on a design, and the official Dev Mode MCP needs a paid seat.

figma-bridge talks to the Figma desktop app through a development plugin instead:

- there are no quotas
- it works on the free Starter plan
- it sees the file live, including unsaved changes
- it can **write** as well as read

|                              | REST-based MCP servers | figma-bridge  |
| ---------------------------- | ---------------------- | ------------- |
| Figma API key                | required               | not needed    |
| Rate limits                  | per plan               | none          |
| Write to the file            | mostly read-only       | yes           |
| Storybook → Figma components | no                     | yes (roadmap) |

## Install

```bash
git clone https://github.com/RoelStierum/figma-bridge.git
cd figma-bridge
npm install
npm run build
```

Add the server to your MCP client:

```bash
claude mcp add --scope user figma-bridge -- node /absolute/path/to/figma-bridge/dist/server.js
```

> In Claude Desktop, Cursor and other clients, add the same command to `.mcp.json` (`"command": "node"`, `"args": ["…/dist/server.js"]`). For VS Code Copilot, put it in `.vscode/mcp.json` with `"type": "stdio"`.

Import the plugin in Figma desktop. Go to **Plugins → Development → Import plugin from manifest…** and select `plugin/manifest.json`.

## Use it

1. Open a design file and run **Plugins → Development → figma-bridge**.
2. Print the pairing token with `npm run token`, paste it into the plugin and press **Connect**. The token is saved, so you only do this once.
3. The status turns green and shows the file name. Ask your agent for `bridge_status` to confirm.

```text
> Export the selected frame as PNG and tell me what's off with the spacing.
```

The agent calls `get_selection`, then `export_node_image`, and looks at the image itself.

## What's inside

| Tool                | Does                                                             |
| ------------------- | ---------------------------------------------------------------- |
| `bridge_status`     | Whether the plugin is connected, and to which file               |
| `get_selection`     | The selected nodes on the current page                           |
| `export_node_image` | A node as PNG (returned as an image the agent can see) or as SVG |

**Roadmap**

- **M2, create and edit:**
  - read tools: `get_node`, `find_nodes`
  - create tools: `create_frame`, `create_text`, `create_rectangle`, `create_ellipse`, `create_svg_node`
  - style tools: `set_auto_layout`, `set_fills`, `set_strokes`, `set_effects`, `set_corner_radius`
  - layout tools: `resize`, `move`, `rename`, `reparent`, `delete_node`
  - `import_layer_tree` and `batch`, which runs many operations in one round trip
- **M3, components and variables:** components, variants, component properties, instances, variable collections, and binding variables to fills and strokes.
- **M4, Storybook sync:** a Playwright export of any Storybook 8+, converted to Figma layers with `@builder.io/html-to-figma`.
  - Each component's `select`, `radio` and `boolean` argTypes become variants.
  - The `theme` global becomes a variable collection with one mode per theme.
  - Every component stores its story id and a content hash, so a re-sync updates it in place. Instances keep working, and removed stories are reported but never deleted.

There is no "run arbitrary JS" tool unless you set `FIGMA_BRIDGE_ALLOW_EVAL=1`.

## Configuration

| Variable                  | Default    | Purpose                                                |
| ------------------------- | ---------- | ------------------------------------------------------ |
| `FIGMA_BRIDGE_PORT`       | `3055`     | WebSocket port. The plugin manifest only allows `3055` |
| `FIGMA_BRIDGE_TOKEN`      | saved file | A fixed pairing token instead of the saved one         |
| `FIGMA_BRIDGE_ALLOW_EVAL` | off        | Registers the `eval` tool                              |
| `STORYBOOK_URL`           |            | Storybook to export (M4)                               |
| `STORYBOOK_AUTH`          |            | `user:password` for a Storybook behind Basic auth (M4) |

The token is saved in `%APPDATA%/figma-bridge/token` on Windows and in `~/.config/figma-bridge/token` elsewhere. When two clients start the server, the first one owns the port and the second one answers `NOT_CONNECTED`.

## Repository layout

| Path                     | Purpose                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| `src/shared/ops.ts`      | One zod schema per operation. Each entry is exposed as an MCP tool automatically.            |
| `src/shared/protocol.ts` | Bridge frames, error codes and chunking, shared by the server and the plugin.                |
| `src/server`             | The MCP server (stdio) and the WebSocket bridge on `127.0.0.1`: pairing, timeouts, progress. |
| `src/plugin`             | The Figma plugin. `code.ts` runs in the sandbox, and `ui.ts` relays the WebSocket.           |
| `test`                   | Vitest suites, including a mock plugin client, so the bridge is tested without Figma.        |

To add a tool, add a schema to `ops.ts` and a handler in `src/plugin/handlers/`, then map the handler in `code.ts`.

## Develop

```bash
npm run dev            # esbuild watch: server + plugin
npm run build          # dist/server.js, plugin/code.js, plugin/ui.html
npm run typecheck      # tsc over server, shared, tests and plugin
npm run lint           # ESLint (flat config)
npm run format         # Prettier write
npm test               # vitest: protocol, schemas and the bridge against a mock plugin
```

Logs go to stderr, because stdout belongs to the MCP transport.

<div align="center">
<br />
<sub>MIT licensed · Built by <a href="https://github.com/RoelStierum">Roel Stierum</a></sub>
</div>
