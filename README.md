# Undercut (`ccx`)

A control surface for the real Claude Code CLI running in tmux: daemon + native macOS app + iOS app.
See [SPEC.md](SPEC.md) — it is the source of truth.

| Path | What |
|---|---|
| `apps/daemon` | Bun + TypeScript daemon |
| `apps/macos` | SwiftUI + AppKit (SwiftTerm), bundles the daemon |
| `apps/ios` | SwiftUI |
| `packages/protocol` | JSON Schema + codegen (TS, Swift) |
| `packages/design` | design tokens + codegen (Swift) |
| `packages/hooks` | hook scripts + statusline wrapper |
| `packages/mcp` | MCP server |
| `docs/` | ADRs, design patterns, PoC notes |
