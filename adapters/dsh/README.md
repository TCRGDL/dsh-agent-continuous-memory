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

This package is a DSH bundle. Install it with the plugin manager, then configure the
host-owned preset/session binding paths.

## Backups

Backups are disabled by default. When enabled, every unique bound repository is
archived separately, verified before the previous archive is pruned, and the archive
format excludes `workspace/` only from Export, not from Backup.
