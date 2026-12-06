# AgentMemory for DSH

Local-first, per-Agent memory for DeepSeek Harness.

Each Agent gets one Markdown repository:

- `contracts/` — P0/P1 contracts loaded at session start;
- `entries/` — durable entries with generated `index.json`;
- `workspace/` — free-form files, not indexed;
- `tombstones/` — deletion ledger.

The plugin exposes memory tools, DSH preset/session binding, repository initialization
from the bundled template, and optional verified backups.

## Settings

`Settings -> AgentMemory` has two tabs:

- `创建 / Agent` — create a new repository from the bundled template;
- `备份` — configure automatic/manual backups for all bound repositories.

## Install

Published on npm as `dsh-agent-continuous-memory`.

```powershell
dsh plugin --profile <profile> add dsh-agent-continuous-memory
```

Or install it through the DSH plugin manager. Then configure the host-owned
preset/session binding paths.

Repository: <https://github.com/TCRGDL/dsh-agent-continuous-memory>  
Issues: <https://github.com/TCRGDL/dsh-agent-continuous-memory/issues>

## Backups

Backups are disabled by default. When enabled, every unique bound repository is
archived separately, verified before the previous archive is pruned, and the archive
format excludes `workspace/` only from Export, not from Backup.
