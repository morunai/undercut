/**
 * "Outside-session integration" (GET/PUT /v1/settings/outside-sessions): ccx's hooks in Claude Code's user settings,
 * the same thing `ccx setup --global-hooks` installs. With them, sessions started in any terminal report their
 * session id and pid to ccx, so they appear in the app and a `claude -c` in another terminal is recognised: Move into
 * ccx can then tell which conversation each claude process writes (threads/adopt.ts).
 *
 * Off by default and only changed by an explicit PUT (the app asks for consent and shows `changes` first). The edit
 * is additive (the user's own hooks stay), backed up before the first write, and reversible (PUT enabled=false).
 */
import { ensureHookScripts } from "@ccx/hooks";
import type { OutsideSessionsChange, OutsideSessionsSettings } from "@ccx/protocol";
import { hookScriptsDir, installStatus, SettingsInstaller } from "./installer";
import { globalHooksOptions } from "./setup";

export interface OutsideSessionsOptions {
  /** The user's home (Claude Code's settings live in `<home>/.claude` unless CLAUDE_CONFIG_DIR says otherwise). */
  home: string;
  ccxHome: string;
  /** Where CLAUDE_CONFIG_DIR is read (default process.env). */
  env?: Readonly<Record<string, string | undefined>>;
}

export class OutsideSessions {
  private readonly installer = new SettingsInstaller();

  constructor(private readonly o: OutsideSessionsOptions) {}

  private options() {
    return globalHooksOptions({ home: this.o.home, ccxHome: this.o.ccxHome }, this.o.env ?? process.env);
  }

  /** Current state, plus what flipping it would change (dry run). */
  async get(): Promise<OutsideSessionsSettings> {
    const opts = this.options();
    const state = this.state();
    const plan = state.enabled
      ? await this.installer.uninstall({ ...opts, dryRun: true })
      : await this.installer.status(opts);
    return { ...state, settingsPath: opts.settingsPath as string, changes: changesOf(plan.changes) };
  }

  /** Install (enabled) or remove ccx's hooks in Claude Code's user settings. */
  async set(enabled: boolean): Promise<OutsideSessionsSettings> {
    const opts = this.options();
    if (enabled) ensureHookScripts(hookScriptsDir(this.o.ccxHome));
    const res = enabled
      ? await this.installer.install({ ...opts, dryRun: false })
      : await this.installer.uninstall({ ...opts, dryRun: false });
    return {
      ...this.state(),
      settingsPath: opts.settingsPath as string,
      changes: changesOf(res.changes),
      ...(res.backupPath ? { backupPath: res.backupPath } : {}),
    };
  }

  private state(): { enabled: boolean; partial: boolean } {
    const status = installStatus(this.options());
    const installed = status.events.filter((e) => e.installed);
    const enabled = installed.length === status.events.length && status.events.every((e) => e.current);
    return { enabled, partial: !enabled && installed.length > 0 };
  }
}

function changesOf(changes: readonly OutsideSessionsChange[]): OutsideSessionsChange[] {
  return changes
    .filter((c) => c.action !== "unchanged")
    .map((c) => ({ path: c.path, action: c.action, description: c.description }));
}
