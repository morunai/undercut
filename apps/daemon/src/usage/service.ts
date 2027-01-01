/** The usage page (GET /v1/usage, GET /v1/usage/limits): looks only while somebody asks. */
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { UsageAccount, UsageLimits, UsageSummary } from "@ccx/protocol";
import type { Clock, Store } from "../interfaces";
import { Ledger, type UsageAgentId } from "./ledger";
import { claudeLimits, codexLimits } from "./limits";
import type { ScanPaths } from "./scan";
import { RANGES, rangeStart, summarize, type UsageRange } from "./summary";

/** A figure this old is looked up again when somebody asks. */
const FRESH_MS = 60_000;

/** Where an agent keeps its things: the usual folder, and others beside it (`~/.codex-work`) that were used. */
export interface AgentHome {
  agent: UsageAgentId;
  dir: string;
  name?: string;
}

export function agentHomes(home: string, usual: Record<UsageAgentId, string>): AgentHome[] {
  const names = (() => {
    try {
      return readdirSync(home);
    } catch {
      return [];
    }
  })();
  const used = { claude: "projects", codex: "sessions" };
  return (["claude", "codex"] as const).flatMap((agent) => [
    { agent, dir: usual[agent] },
    ...names
      .filter(
        (n) => n.startsWith(`.${agent}-`) && join(home, n) !== usual[agent] && existsSync(join(home, n, used[agent])),
      )
      .sort()
      .map((n) => ({ agent, dir: join(home, n), name: n.slice(agent.length + 2) })),
  ]);
}

export interface UsageServiceDeps {
  /** $CCX_HOME */
  home: string;
  homes: () => AgentHome[];
  /** The program of an agent, when it is installed. */
  program: (agent: UsageAgentId) => string | undefined;
  /** What it runs with. */
  env: () => Record<string, string | undefined>;
  /** Runs scan() in a process of its own; resolves when that ended. */
  scan: (paths: ScanPaths) => Promise<void>;
  store: Pick<Store, "listSessions" | "getThread">;
  clock: Clock;
  log?: (message: string, err?: unknown) => void;
}

export class UsageService {
  private scanning: Promise<void> | undefined;
  private scannedAt = 0;
  private limits: { at: number; accounts: UsageAccount[] } | undefined;
  private asking: Promise<UsageAccount[]> | undefined;

  constructor(private readonly deps: UsageServiceDeps) {}

  isRange(range: string): range is UsageRange {
    return Object.hasOwn(RANGES, range);
  }

  summary(range: UsageRange, refresh = false, agent?: string): UsageSummary {
    const now = this.deps.clock.now();
    if (!this.scanning && (refresh || now - this.scannedAt > FRESH_MS)) this.look();
    const ledger = new Ledger(this.path);
    try {
      const threads = new Map(this.deps.store.listSessions().map((s) => [s.id, s.threadId]));
      const from = rangeStart(range, now);
      const rows = ledger
        .used(from, range === "24h" ? "hour" : "day")
        .filter((r) => agent === undefined || r.agent === agent);
      const { done, total, finished } = ledger.scan();
      return {
        ...summarize(rows, range, now, (session) => {
          const thread = this.deps.store.getThread(threads.get(session) ?? "");
          return thread && { id: thread.id, title: thread.title };
        }),
        scanning: this.scanning !== undefined,
        ...(this.scanning && total > 0 ? { progress: done / total } : {}),
        ...(finished ? { scannedAt: finished } : {}),
      };
    } finally {
      ledger.close();
    }
  }

  private get path(): string {
    return join(this.deps.home, "usage.db");
  }

  private look(): void {
    const dirs = (agent: UsageAgentId) => this.deps.homes().flatMap((h) => (h.agent === agent ? [h.dir] : []));
    this.scanning = this.deps
      .scan({ ledger: this.path, claude: dirs("claude").map((d) => join(d, "projects")), codex: dirs("codex") })
      .catch((err) => this.deps.log?.("usage: reading the histories failed", err))
      .finally(() => {
        this.scannedAt = this.deps.clock.now();
        this.scanning = undefined;
      });
  }

  /** `withEmail`: only for apps on the Mac itself. */
  async accounts(refresh: boolean, withEmail: boolean): Promise<UsageLimits> {
    const now = this.deps.clock.now();
    if (!this.limits || refresh || now - this.limits.at > FRESH_MS) {
      this.asking ??= this.ask().finally(() => {
        this.asking = undefined;
      });
      this.limits = { at: now, accounts: await this.asking };
    }
    return {
      accounts: withEmail ? this.limits.accounts : this.limits.accounts.map(({ email: _, ...account }) => account),
    };
  }

  private async ask(): Promise<UsageAccount[]> {
    // Claude Code would take a project's folder for one it works in.
    const cwd = join(this.deps.home, "usage");
    mkdirSync(cwd, { recursive: true });
    const now = () => this.deps.clock.now();
    const accounts = await Promise.all(
      this.deps.homes().map(async ({ agent, dir, name }): Promise<UsageAccount | undefined> => {
        const program = this.deps.program(agent);
        if (!program) return undefined;
        const env = {
          ...this.deps.env(),
          // Set even to the usual folder, Claude Code looks for its sign-in under another name.
          ...(name ? { [agent === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]: dir } : {}),
        };
        const head = name ? { name } : {};
        try {
          return { ...head, ...(await (agent === "claude" ? claudeLimits : codexLimits)(program, env, cwd, now)) };
        } catch (err) {
          this.deps.log?.(`usage: the limits of ${agent} were not read`, err);
          const problem = `${agent === "claude" ? "Claude Code" : "Codex"} did not say what is left.`;
          return { agent, ...head, checkedAt: now(), problem, windows: [] };
        }
      }),
    );
    return accounts.filter((a) => a !== undefined);
  }
}
