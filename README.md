# Undercut

A control surface for the real Claude Code CLI running in tmux: daemon + native macOS app + iOS app.
The command-line tool is `ccx` (bundle ids, `~/.ccx` and `CCX_*` variables keep that name).
See [docs/USING.md](docs/USING.md) to use it and [SPEC.md](SPEC.md) — it is the source of truth.

Unofficial; not affiliated with Anthropic. Claude and Claude Code are trademarks of Anthropic, PBC.
Unrelated to sendbird/ccx.

| Path | What |
|---|---|
| `apps/daemon` | Bun + TypeScript daemon |
| `apps/macos` | SwiftUI + AppKit (SwiftTerm), bundles the daemon |
| `apps/ios` | SwiftUI |
| `packages/protocol` | JSON Schema + codegen (TS, Swift) |
| `packages/design` | design tokens + codegen (Swift) |
| `packages/hooks` | hook scripts + statusline wrapper |
| `packages/mcp` | MCP server |
| `docs/` | ADRs, design patterns, PoC notes; app icon master `docs/media/icon.svg` (`render-icon.swift`) |
