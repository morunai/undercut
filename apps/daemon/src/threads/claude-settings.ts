/**
 * How ccx starts Claude Code (GET/PUT /v1/settings/claude), kept in `$CCX_HOME/claude-launch.json`. The user's own choice,
 * made on the Mac: everything is off without a file, and with one that cannot be read.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
 * plans and what a rule of the user's own asks about still wait for them. Also for a claude typed in a terminal, when
 * the user started that one without prompts too. A PreToolUse hook of the user's own does not count: many tools install
 * one for every command just to watch, and the request does not say that a hook asked.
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

/** The second one means nothing without the first, and must not come back with it later. */
function only(v: ClaudeLaunchSettings): ClaudeLaunchSettings {
  return { skipPermissions: v.skipPermissions, skipLastChecks: v.skipPermissions && v.skipLastChecks };
}
