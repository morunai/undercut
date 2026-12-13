/**
 * TmuxServer (src/interfaces.ts). OWNER: tmux work stream.
 *
 * Dedicated server `tmux -L ccx` (CCX_TMUX_SOCKET overrides; tests `ccx-test-<pid>…`), session `ccx`, one
 * window per thread named by thread id (DECISIONS-2026-12-13 / Q11). The user's default tmux server is never
 * touched: `createTmux`/`createTmuxServer` resolve an unset socket to DEFAULT_TMUX_SOCKET.
 *
 * - adapter.ts  window-level TmuxAdapter. Window names /^[A-Za-z0-9_-]{1,64}$/ (not all digits); cwd an
 *               existing absolute dir; env keys shell identifiers. cmd is exec'd through a fixed /bin/sh prelude
 *               (tmux splits argv at any argument ending in ";", and sh -c's a single argument). `#` in cwd is
 *               escaped. Every tmux client gets a scrubbed env (env.ts, D27).
 * - server.ts   TmuxServerControl + TmuxViewSessions: configureServer (remain-on-exit, focus-events, history,
 *               pane-died / session-window-changed / client-attached hooks, env scrub), lazy windows and the
 *               guarded single release (`@ccx_lazy` window option, D29), pane ops by `%id`, bracketed paste via
 *               a named buffer (D25.3), grouped view sessions (D32; destroy-unattached only after attach).
 * - lazy.ts     the `ccx-lazy` placeholder script (D29.2).
 * - screen.ts   ScreenInspector: capture-pane → ready | dialog | trust | input_pending | unknown (D25.2, D30).
 * - inject.ts   PromptInjector: gated paste (D25), Q10 prefixes, trust answer (Q12, human-triggered only).
 * - release.ts  StaggeredReleaser: never start N claude at once (SPEC §4.6).
 * - text.ts     paste sanitizing (C22: controls + bidi) and the Q10 prompt rules.
 *
 * Claude is never detected by `pane_current_command` (D28): a window runs claude when its pane is alive and it
 * is not a lazy placeholder (`CcxTmuxWindowInfo.lazy`); the placeholder execs claude in the same pane.
 * Tests MUST use a private socket derived from testTmuxSocket() and never the default or `ccx` server.
 */

export {
  type CaptureOptions,
  DEFAULT_TMUX_SOCKET,
  type Env,
  TMUX_OPEN_CHANNEL_PREFIX,
  TMUX_PLACEHOLDER_WINDOW,
  TMUX_VIEW_SESSION_PREFIX,
  type TmuxAdapter,
  type TmuxOptions,
  type TmuxServer,
  type TmuxWindowInfo,
} from "../interfaces";
export {
  type CcxTmuxWindowInfo,
  CliTmux,
  type CreateTmuxOptions,
  isThreadWindow,
  KIND_OPTION,
  LAZY_OPTION,
  resolveSocket,
} from "./adapter";
export { isScrubbedClaudeVar, scrubbedNames, tmuxClientEnv } from "./env";
export { PromptInjector, type PromptInjectorDeps, type PromptTarget } from "./inject";
export { LAZY_PROCESS_NAME, lazyPlaceholderCommand } from "./lazy";
export { StaggeredReleaser } from "./release";
export { classifyScreen, createScreenInspector, stripAnsi } from "./screen";
export {
  CliTmuxServer,
  type CreateTmuxServerOptions,
  createTmux,
  createTmuxServer,
  PANE_ID,
  RELEASE_HOOK,
} from "./server";
export { type PromptTextOptions, promptText, sanitizePaste } from "./text";
