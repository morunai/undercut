/** Child terminals of threads (AuxTerminal): tmux windows of kind `aux`, their jobs and listening ports. */

export {
  descendants,
  isClaudeProcess,
  type ListenProbe,
  type ProcessCommand,
  type ProcessTree,
  type ProcessTreeProbe,
  parseLsofListen,
  parseProcessTree,
  systemListenProbe,
  systemProcessTree,
  userProcesses,
} from "./ports";
export { AuxTerminals, type AuxTerminalsDeps, TERMINAL_ID_RE } from "./service";
