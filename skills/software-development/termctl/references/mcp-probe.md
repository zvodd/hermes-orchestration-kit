# MCP probe for a terminal driver

Use a stdio MCP client to exercise the server the way the agent will call it. A CLI pass alone does not prove the MCP layer works.

## API names (mcp 2.x)

- Server class: `from mcp.server.mcpserver import MCPServer`. The old `mcp.server.fastmcp.FastMCP` import raises ModuleNotFoundError in 2.x.
- Client: `from mcp.client.stdio import stdio_client`, `ClientSession`, `StdioServerParameters(command=..., args=[...], cwd=...)`.
- Run the server with `mcp.run()` after registering tools with `@mcp.tool()`.

## Probe steps

1. Initialize the session and call `list_tools`. Expect every tool name you registered.
2. Call start with a `session_id` and a `cwd`, then send, keys, and stop, passing the same `session` and `cwd` each time.
3. Check the text of each result. A result that is missing the expected output means the input was not processed.
4. After stop, list the sessions root. It should contain no directory for this cwd.

If initialize returns `Connection closed`, run the server by hand with an `initialize` JSON-RPC line on stdin. The import error prints on stderr and identifies the cause.
