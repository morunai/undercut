/**
 * How ccx starts Claude Code (GET/PUT /v1/settings/claude), kept in `$CCX_HOME/claude-launch.json`. The user's own choice,
 * made on the Mac: everything is off without a file, and with one that cannot be read.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ClaudeLaunchSettings } from "@ccx/protocol";

const OFF: ClaudeLaunchSettings = { skipPermissions: false, skipLastChecks: false };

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

/** The second one means nothing without the first, and must not come back with it later. */
function only(v: ClaudeLaunchSettings): ClaudeLaunchSettings {
  return { skipPermissions: v.skipPermissions, skipLastChecks: v.skipPermissions && v.skipLastChecks };
}
