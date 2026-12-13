/**
 * PtyBridge (src/interfaces.ts). OWNER: PTY work stream. ADR 0001 D31, D32.
 *
 * - bridge.ts  TmuxPtyBridge: grouped view session per terminal pane + `tmux attach` in a Bun PTY
 *              (`Bun.spawn(…, { terminal })`), destroy-unattached after attach, select = tab switch.
 * - ws.ts      PtyWsHandler for WS /v1/threads/:id/pty and /v1/lanes/:id/pty: binary frames = terminal bytes,
 *              text frames = PtyClientMessage / PtyServerMessage. The server guards and authenticates (loopback
 *              and Tailscale listeners) and upgrades with `ptyUpgradeData(target, url)`, then dispatches sockets
 *              whose data `isPtyWsData`.
 */
export type { PtyBridge, PtySession, PtySize } from "../interfaces";
export {
  clampSize,
  type PtyBridgeDeps,
  type PtyProcess,
  type PtySpawn,
  type PtyTmux,
  TmuxPtyBridge,
} from "./bridge";
export {
  isPtyWsData,
  PTY_WS_CLOSE,
  type PtyWsData,
  PtyWsHandler,
  type PtyWsOptions,
  parsePtyClientMessage,
  parsePtySize,
  ptyUpgradeData,
} from "./ws";
