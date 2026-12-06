# agentmemory-mcp

Standalone stdio MCP server for one AgentMemory repository.

The client cannot choose the Agent or repository: `--repo` is fixed when the
server is launched. This is intended for connecting another window of the same
Agent, not for sharing memory between different Agents.

## Tools

- `memory_context`
- `memory_add`
- `memory_search`
- `memory_read`

`delete`, `archive`, `supersede` and contract editing are intentionally not
exposed in this first bridge.

## Start

```powershell
node bin/agentmemory-mcp.mjs --repo C:\Users\<you>\AgentMemory\feiyu
```

MCP configuration example (path adjusted by the client):

```json
{
  "mcpServers": {
    "agentmemory": {
      "command": "node",
      "args": [
        "H:\\workwork\\agent_individual_continuous_memory_system\\dist\\agentmemory-mcp\\bin\\agentmemory-mcp.mjs",
        "--repo",
        "C:\\Users\\13537\\AgentMemory\\feiyu"
      ]
    }
  }
}
```

The server speaks newline-delimited JSON-RPC 2.0 on stdio. It writes only MCP
messages to stdout; diagnostics go to stderr.
