/**
 * How ccx starts Claude Code (GET/PUT /v1/settings/claude), kept in `$CCX_HOME/claude-launch.json`. The user's own choice,
 * made on the Mac: without a file Claude asks, and bypassing that is only on offer (⇧Tab); with one that cannot be read it
 * is not even that.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ClaudeLaunchSettings } from "@ccx/protocol";

export const CLAUDE_LAUNCH_FILE = "claude-launch.json";

type Settings = Required<ClaudeLaunchSettings>;

export class ClaudeSettings {
  private readonly path: string;

  constructor(
    home: string,
    private readonly log: (message: string, err?: unknown) => void = () => {},
  ) {
    this.path = join(home, CLAUDE_LAUNCH_FILE);
  }

  get(): Settings {
    try {
      const v = JSON.parse(readFileSync(this.path, "utf8")) as Partial<ClaudeLaunchSettings> | null;
      return only({
        skipPermissions: v?.skipPermissions === true,
        skipLastChecks: v?.skipLastChecks === true,
        offerBypass: v !== null && (v.offerBypass ?? true) === true,
      });
    } catch (err) {
      const none = (err as NodeJS.ErrnoException).code === "ENOENT";
      if (!none) this.log("claude settings not read; Claude asks", err);
      return { skipPermissions: false, skipLastChecks: false, offerBypass: none };
    }
  }

  set(next: ClaudeLaunchSettings): Settings {
    const value = only({ ...next, offerBypass: next.offerBypass ?? this.get().offerBypass });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
    this.log(`claude starts ${value.skipPermissions ? "without permission prompts" : "with permission prompts"}`);
    return value;
  }
}

/**
 * `skipLastChecks` for a command Claude Code asks about although prompts are skipped: a dangerous `rm`, or shell syntax its
 * checks cannot read. Its own variable for that has no effect beside a PermissionRequest hook (2.1.357), so ccx's hook says
 * yes instead. Only commands: questions, plans and what a rule of the user's own asks about still wait for them. Also for a
 * claude typed in a terminal, when the user started that one without prompts too. A PreToolUse hook of the user's own does
 * not count: many tools install one for every command just to watch, and the request does not say that a hook asked.
 */
export function allowsUnasked(
  settings: ClaudeLaunchSettings,
  request: { toolName: string; permissionMode?: string },
  settingsFiles: readonly string[],
): boolean {
  if (!settings.skipLastChecks) return false;
  if (request.permissionMode !== "bypassPermissions") return false;
  if (request.toolName !== "Bash") return false;
  return !settingsFiles.some(asksAboutCommands);
}

/** The file has an `ask` rule for commands (which one asked is not told); true when it cannot be read. */
function asksAboutCommands(path: string): boolean {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT" && (err as NodeJS.ErrnoException).code !== "ENOTDIR";
  }
  try {
    const ask = (JSON.parse(text) as { permissions?: { ask?: unknown } } | null)?.permissions?.ask;
    if (ask === undefined) return false;
    return !Array.isArray(ask) || ask.some((rule) => typeof rule !== "string" || /^(?:Bash\b|\*)/.test(rule));
  } catch {
    return true;
  }
}

/** The last checks mean nothing where no thread may run without asking, and must not come back with that later. */
function only(v: Settings): Settings {
  return { ...v, skipLastChecks: v.skipLastChecks && (v.skipPermissions || v.offerBypass) };
}

/**
 * Whether bypassing can be offered: the user accepted Claude Code's warning once (`skipDangerousModePermissionPrompt` in
 * their own settings; before that the flag alone stops the start with it, "No, exit" chosen), and nobody turned it off.
 */
export function bypassAccepted(userSettings: string, managedSettings: string): boolean {
  const read = (path: string) => {
    try {
      const v = JSON.parse(readFileSync(path, "utf8")) as {
        skipDangerousModePermissionPrompt?: unknown;
        permissions?: { disableBypassPermissionsMode?: unknown };
      } | null;
      return {
        accepted: v?.skipDangerousModePermissionPrompt === true,
        off: !!v?.permissions?.disableBypassPermissionsMode,
      };
    } catch {
      return { accepted: false, off: false };
    }
  };
  const user = read(userSettings);
  return user.accepted && !user.off && !read(managedSettings).off;
}
