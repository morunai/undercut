# Undercut (`ccx`)

A control surface for the real Claude Code CLI running in tmux: daemon + desktop app + iOS app.
See [SPEC.md](SPEC.md) — it is the source of truth.

| Path | What |
|---|---|
| `apps/daemon` | Bun + TypeScript daemon |
| `apps/desktop` | Tauri + React + shadcn |
| `apps/ios` | SwiftUI |
| `packages/protocol` | JSON Schema + codegen (TS, Swift) |
| `packages/design` | design tokens + codegen |
| `packages/hooks` | hook scripts + statusline wrapper |
| `packages/mcp` | MCP server |
| `docs/` | ADRs, design patterns, PoC notes |
