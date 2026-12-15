<!-- One PR per coherent change; keep it small (SPEC §10). -->

## Summary

<!-- What changed and why. Link the SPEC section(s) it implements, e.g. §4.1 tmux. -->

## Milestone

- Milestone: <!-- M0 / M1 / M2 ... -->
- [ ] This PR completes a ★ milestone. **If checked: do not merge until it has been reviewed.**

## Checks (CI must be green)

- [ ] `bun run typecheck`
- [ ] `bun test`
- [ ] `bun run lint`
- [ ] `bun run gen:check` (protocol codegen up to date; design token codegen)

## Screenshots (UI PRs only)

<!--
Required for any UI change:
- macOS: screenshots of the running app
- iOS: simulator screenshots
Delete this section for non-UI PRs.
-->

## Safety

- [ ] No secrets, tokens, client code, or real session transcripts (only redacted fixtures under `fixtures/`)
- [ ] Daemon still binds only 127.0.0.1 / Tailscale IPv4, with bearer auth on every route (if the daemon is touched)
