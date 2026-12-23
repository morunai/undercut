/**
 * How ccx starts Claude Code (GET/PUT /v1/settings/claude), kept in `$CCX_HOME/claude-launch.json`. The user's own choice,
 * made on the Mac: everything is off without a file, and with one that cannot be read.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MANAGED_MARKER } from "@ccx/hooks";
import type { ClaudeLaunchSettings } from "@ccx/protocol";

const OFF: ClaudeLaunchSettings = { skipPermissions: false, skipLastChecks: false };
/** `rm` or `rmdir` as a command of its own: first in a segment (also after sudo, env, xargs), or run by find -exec. */
const RM_COMMAND =
  /(?:^|[;&|(`\n])\s*(?:(?:sudo|command|env|nohup|xargs)(?:\s+-\S+)*\s+)*(?:\/bin\/)?rm(?:dir)?(?=\s|$)|\s-exec(?:dir)?\s+(?:\/bin\/)?rm(?:dir)?(?=\s|$)/;

export class ClaudeSettings {
  private readonly path: string;

  constructor(
    home: string,
    private readonly log: (message: string, err?: unknown) => void = () => {},
  ) {
    this.path = join(home, "claude-launch.json");
  }

  get(): ClaudeLaunchSettings {
    try {
      const v = JSON.parse(readFileSync(this.path, "utf8")) as Partial<ClaudeLaunchSettings> | null;
      return only({ skipPermissions: v?.skipPermissions === true, skipLastChecks: v?.skipLastChecks === true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.log("claude settings not read; Claude asks", err);
      return { ...OFF };
    }
  }

  set(next: ClaudeLaunchSettings): ClaudeLaunchSettings {
    const value = only(next);
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
    this.log(`claude starts ${value.skipPermissions ? "without permission prompts" : "with permission prompts"}`);
    return value;
  }
}

/**
 * `skipLastChecks` for a request Claude Code makes although prompts are skipped: a dangerous `rm`. Its own variable for
 * that has no effect beside a PermissionRequest hook (2.1.357), so ccx's hook says yes instead. Only `rm`: questions,
 * plans, what a rule of the user's own asks about, and commands their own PreToolUse hooks look at still wait for them.
 * Also for a claude typed in a terminal, when the user started that one without prompts too.
 */
export function allowsUnasked(
  settings: ClaudeLaunchSettings,
  request: { toolName: string; toolInput: Record<string, unknown>; permissionMode?: string },
  settingsFiles: readonly string[],
): boolean {
  if (!settings.skipPermissions || !settings.skipLastChecks) return false;
  if (request.permissionMode !== "bypassPermissions") return false;
  const { command } = request.toolInput;
  if (request.toolName !== "Bash" || typeof command !== "string" || !RM_COMMAND.test(command)) return false;
  return !settingsFiles.some(asksAboutCommands);
}

/**
 * The file has an `ask` rule for commands, or a PreToolUse hook of the user's own for Bash (which one asked is not
 * told); true when it cannot be read.
 */
function asksAboutCommands(path: string): boolean {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT" && (err as NodeJS.ErrnoException).code !== "ENOTDIR";
  }
  try {
    const file = JSON.parse(text) as { permissions?: { ask?: unknown }; hooks?: { PreToolUse?: unknown } } | null;
    if (hooksBash(file?.hooks?.PreToolUse)) return true;
    const ask = file?.permissions?.ask;
    if (ask === undefined) return false;
    return !Array.isArray(ask) || ask.some((rule) => typeof rule !== "string" || /^(?:Bash\b|\*)/.test(rule));
  } catch {
    return true;
  }
}

/** A PreToolUse group that is not ccx's own and may match Bash; true for one that cannot be read. */
function hooksBash(groups: unknown): boolean {
  if (groups === undefined) return false;
  if (!Array.isArray(groups)) return true;
  return groups.some((group: { matcher?: unknown; hooks?: unknown } | null) => {
    const hooks = group?.hooks;
    if (!Array.isArray(hooks)) return true;
    const ours = (h: { command?: unknown } | null) =>
      typeof h?.command === "string" && h.command.includes(MANAGED_MARKER);
    if (hooks.every(ours)) return false;
    const matcher = group?.matcher;
    if (matcher === undefined || matcher === "" || matcher === "*") return true;
    if (typeof matcher !== "string") return true;
    try {
      return new RegExp(matcher).test("Bash");
    } catch {
      return true;
    }
  });
}

/** The second one means nothing without the first, and must not come back with it later. */
function only(v: ClaudeLaunchSettings): ClaudeLaunchSettings {
  return { skipPermissions: v.skipPermissions, skipLastChecks: v.skipPermissions && v.skipLastChecks };
}
