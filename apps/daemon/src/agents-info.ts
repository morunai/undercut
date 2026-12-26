/**
 * The coding agents this Mac knows, whether each can start a thread now, and what its threads can do (GET /v1/agents,
 * StateSnapshot.availableAgents). Clients ask for a feature, never for an agent's id, so what Codex lacks is hidden by
 * leaving it out here.
 */
import type { AgentInfo, Prerequisites } from "@ccx/protocol";
import { type CodexCheck, readiness } from "./install/prereqs";
import type { AvailableAgents } from "./interfaces";

const BOTH = ["chat", "prompt", "interrupt", "approvals", "questions", "plan", "fork", "handoff", "model"];
const CLAUDE_ONLY = [
  ...["titleSync", "viewAgent", "agents", "takeover", "outsideSessions", "trustButton", "skipPermissions"],
];

/** Clients that show the list ask for a fresh one; this keeps the snapshot's near enough. */
const EVERY_MS = 5 * 60_000;

export interface AgentsInfoDeps {
  /** tmux and Claude Code (install/prereqs.ts PrerequisiteCache). */
  prerequisites: { get(): Prerequisites | undefined; refresh(): Promise<Prerequisites> };
  codex: () => Promise<CodexCheck>;
  log?: (message: string, err?: unknown) => void;
}

export class AgentsInfo implements AvailableAgents {
  private codex: CodexCheck = { ready: false, reason: "Undercut has not looked for Codex yet." };
  private running: Promise<AgentInfo[]> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: AgentsInfoDeps) {}

  current(): AgentInfo[] {
    const p = this.deps.prerequisites.get();
    // Nothing starts without tmux, whatever the agent.
    const noTmux = p && !p.tmux.ok ? { ready: false, reason: p.tmux.problem ?? "tmux does not work." } : undefined;
    return [
      {
        id: "claude",
        name: "Claude",
        // Not looked up yet: it was never refused for that.
        ready: p === undefined || readiness(p).claude,
        ...(p?.claude.version ? { version: p.claude.version } : {}),
        ...(p?.claude.problem ? { reason: p.claude.problem } : {}),
        ...noTmux,
        features: [...BOTH, ...CLAUDE_ONLY],
      },
      { id: "codex", name: "Codex", ...this.codex, ...noTmux, features: [...BOTH] },
    ];
  }

  refresh(): Promise<AgentInfo[]> {
    this.running ??= Promise.all([this.deps.codex(), this.deps.prerequisites.refresh()])
      .then(([codex]) => {
        this.codex = codex;
        return this.current();
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  start(everyMs = EVERY_MS): void {
    const look = () => void this.refresh().catch((err) => this.deps.log?.("looking for agents failed", err));
    look();
    this.timer = setInterval(look, everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }
}
