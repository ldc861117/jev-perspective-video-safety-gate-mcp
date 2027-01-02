# Perspective API Migration & Multimodal Video Safety Gate MCP — AI Agent Installation Guide (`llms-install.md`)

This guide allows Cline, Claude Desktop, Cursor, and other MCP clients to install and verify `jev-perspective-video-safety-gate-mcp` cleanly.

## Prerequisites

- **Node.js 20+** (zero third-party runtime dependencies required for local stdio mode).
- Zero API keys required for deterministic offline moderation (`moderate_text_perspective_compat`, `gate_video_safety_batch`). Optionally set `GEMINI_API_KEY` or `LLM_BASE_URL` + `LLM_API_KEY` for hybrid Stage-1/Stage-2 LLM escalation, or use the hosted Apify MCP endpoint with `APIFY_API_TOKEN`.

## Option 1: Local Stdio MCP Server (Zero Keys, Free)

1. Clone the repository to a local directory (for example `~/mcp-servers/jev-perspective-video-safety-gate-mcp`):
   ```bash
   git clone https://github.com/ldc861117/jev-perspective-video-safety-gate-mcp.git ~/mcp-servers/jev-perspective-video-safety-gate-mcp
   cd ~/mcp-servers/jev-perspective-video-safety-gate-mcp
   ```
2. Verify the server passes tests and responds to MCP `initialize` / `tools/list`:
   ```bash
   node --test tests/parser.test.js
   printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"verify","version":"1.0"}}}\n{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n' | node src/mcp_stdio.js
   ```
3. Add the server to your MCP client settings (`cline_mcp_settings.json` / `claude_desktop_config.json`):
   ```json
   {
     "mcpServers": {
       "jev-perspective-video-safety-gate-mcp": {
         "command": "node",
         "args": ["/ABSOLUTE/PATH/TO/jev-perspective-video-safety-gate-mcp/src/mcp_stdio.js"]
       }
     }
   }
   ```

## Option 2: Hosted Remote MCP via Apify

No local clone required. Point your MCP client to:
```json
{
  "mcpServers": {
    "jev-perspective-video-safety-gate-mcp": {
      "url": "https://mcp.apify.com?tools=TUBVxrYgaqw6C8bE2",
      "headers": {
        "Authorization": "Bearer <YOUR_APIFY_API_TOKEN>"
      }
    }
  }
}
```

- Apify Store: https://apify.com/andy_lyu/jev-perspective-video-safety-gate-mcp?utm_source=github&utm_medium=llms_install&utm_campaign=p04
- Documentation & GitHub Repository: https://github.com/ldc861117/jev-perspective-video-safety-gate-mcp#readme
- Glama Listing & Online Inspector: https://glama.ai/mcp/servers/ldc861117/jev-perspective-video-safety-gate-mcp
