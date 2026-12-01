# AgentMemory DSH adapter

Host-only DSH bundle exposing the Stage 1a memory tools.

## Required configuration

```yaml
presetBindingsPath: <absolute host-owned preset bindings file>
sessionsPath: <absolute host-owned session bindings file>
host: dsh
```

Both paths are host-owned. They are never tool parameters and must not be provided by a model.

## Build

From the repository root:

```sh
node node_modules/typescript/bin/tsc -p adapters/dsh/tsconfig.json
```

The package entry is then `lib/adapters/dsh/index.js`.

## Tools

- `memory_context`
- `memory_add`
- `memory_search`
- `memory_read`
- `memory_archive`
- `memory_supersede`

All tools resolve the Agent only from `exec.agent.id`. Missing or unbound sessions fail closed.
