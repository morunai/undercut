/** Child terminals of threads (AuxTerminal): tmux windows of kind `aux`, their jobs and listening ports. */

export {
  descendants,
  type ListenProbe,
  type ProcessTreeProbe,
  parseLsofListen,
  parseProcessTree,
  systemListenProbe,
  systemProcessTree,
} from "./ports";
export { AuxTerminals, type AuxTerminalsDeps, TERMINAL_ID_RE } from "./service";
