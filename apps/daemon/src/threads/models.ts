/**
 * The models and effort levels Claude Code offers this account, as Claude Code itself lists them: its stream-json
 * `initialize` answer has the rows of its /model picker, in order (VERIFIED 2.1.356). Asking takes half a second and
 * sends nothing to a model. The user's hooks and MCP servers stay off, no session is kept, and the rest of the answer
 * (the account) is dropped.
 */
import type { ClaudeModel } from "@ccx/protocol";
import { CcxError } from "../errors";
import { obj, type Payload, str } from "../hooks/payload";

/** A new Claude Code, account or setting shows up after this long. */
const KEEP_MS = 10 * 60_000;
const TIMEOUT_MS = 15_000;
const ARGS = [
  ...["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
  ...["--no-session-persistence", "--strict-mcp-config", "--setting-sources", "user"],
  ...["--settings", '{"disableAllHooks":true}'],
];
const ASK = `${JSON.stringify({ type: "control_request", request_id: "models", request: { subtype: "initialize" } })}\n`;

export interface ModelListDeps {
  claudeBin: string;
  /** Where it runs: a folder without project settings. */
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  now: () => number;
  /** Claude Code's output for ASK. */
  run?: () => Promise<string>;
}

export class ModelList {
  private last: { at: number; models: Promise<ClaudeModel[]> } | undefined;

  constructor(private readonly deps: ModelListDeps) {}

  list(): Promise<ClaudeModel[]> {
    const now = this.deps.now();
    if (this.last && now - this.last.at < KEEP_MS) return this.last.models;
    const models = this.ask();
    const asked = { at: now, models };
    this.last = asked;
    models.catch(() => {
      if (this.last === asked) this.last = undefined;
    });
    return models;
  }

  private async ask(): Promise<ClaudeModel[]> {
    let models: ClaudeModel[] = [];
    try {
      models = parseModels(await (this.deps.run ?? (() => this.run()))());
    } catch {
      // Not installed, too old or not signed in: all the same to the caller.
    }
    if (models.length === 0) throw new CcxError("unavailable", "Claude Code did not say which models it offers");
    return models;
  }

  private async run(): Promise<string> {
    const { claudeBin, cwd, env } = this.deps;
    const proc = Bun.spawn([claudeBin, ...ARGS], {
      cwd,
      env,
      stdin: new Blob([ASK]),
      stdout: "pipe",
      stderr: "ignore",
      timeout: TIMEOUT_MS,
    });
    return new Response(proc.stdout).text();
  }
}

export function parseModels(output: string): ClaudeModel[] {
  for (const line of output.split("\n")) {
    if (!line.includes('"control_response"')) continue;
    const answer = obj(obj(JSON.parse(line) as Payload, "response") ?? {}, "response");
    const models = answer?.models;
    if (!Array.isArray(models)) continue;
    return models.map((m: Payload) => {
      const [description, modelId] = [str(m, "description", 500), str(m, "resolvedModel", 200)];
      const id = str(m, "value", 200) ?? "";
      return {
        id,
        name: str(m, "displayName", 200) ?? id,
        ...(description !== undefined ? { description } : {}),
        ...(modelId !== undefined ? { modelId } : {}),
        efforts: Array.isArray(m.supportedEffortLevels)
          ? m.supportedEffortLevels.filter((e): e is string => typeof e === "string")
          : [],
      };
    });
  }
  return [];
}
