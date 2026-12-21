/**
 * Claude Code transcript locations (ADR 0001 D2, D23; resume-fork report §3.1/§4.1).
 *
 * - Project dir encoding is ported from docs/poc/scripts/resume-fork/encode-project-dir.ts. It is lossy
 *   (`a.b`, `a_b`, `a b` → `a-b`): use it only to PREDICT where a new or forked session will land so the
 *   tailer can arm early. Never decode a dir name; read `cwd` from the jsonl instead.
 * - Layout under the projects root:
 *     <slug>/<sessionId>.jsonl                                  main session
 *     <slug>/<sessionId>/subagents/**\/agent-<agentId>.jsonl     subagent (incl. workflows/<wf>/)
 *     <slug>/<sessionId>/subagents/**\/agent-<agentId>.meta.json agent metadata (rewritten in place)
 *   Everything else (memory/, tool-results/, journal.jsonl, model-calls/) is ignored.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { folderGate } from "../access";

/** Env var that overrides the projects root (tests point it into a temp dir). */
export const CLAUDE_PROJECTS_DIR_ENV = "CCX_CLAUDE_PROJECTS_DIR";

/** `$CCX_CLAUDE_PROJECTS_DIR`, else `$HOME/.claude/projects`. */
export function resolveClaudeProjectsDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const override = env[CLAUDE_PROJECTS_DIR_ENV];
  if (override) return resolve(override);
  return join(env.HOME || homedir(), ".claude", "projects");
}

/** djb2 over UTF-16 code units, signed 32-bit, as Claude Code uses for long-path suffixes. */
export function djb2(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return h;
}

/** Longest encoded name Claude Code keeps before appending `-<base36 hash>`. */
export const PROJECT_DIR_MAX = 200;

/**
 * Claude Code 2.1.346 cwd → `~/.claude/projects/<name>`. `cwdRealpath` must already be the realpath
 * (symlinks resolved, e.g. /tmp → /private/tmp). Every non-alphanumeric UTF-16 code unit becomes `-`
 * (an emoji becomes `--`); no collapsing. Names over 200 chars are cut to 200 and get
 * `-` + base36(|djb2(path)|) (Math.abs, not >>> 0: verified on a negative hash).
 * UNVERIFIED: NFD input (only NFC was tested).
 */
export function encodeProjectDir(cwdRealpath: string): string {
  const s = cwdRealpath.replace(/[^a-zA-Z0-9]/g, "-");
  if (s.length <= PROJECT_DIR_MAX) return s;
  return `${s.slice(0, PROJECT_DIR_MAX)}-${Math.abs(djb2(cwdRealpath)).toString(36)}`;
}

/** Predicted project dir for a cwd (resolves symlinks when the path exists). */
export function predictProjectDir(projectsDir: string, cwd: string): string {
  let real = resolve(cwd);
  // A macOS privacy folder not known to be accessible: no realpath (it would block on the TCC prompt).
  if (folderGate().mayTouch(real)) {
    try {
      real = realpathSync(real);
    } catch {
      // Not created yet: keep the resolved path.
    }
  }
  return join(projectsDir, encodeProjectDir(real));
}

/** Session and agent ids are file-name components: no separators, dots-only or control chars. */
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function isSafeId(id: string): boolean {
  return ID_RE.test(id);
}

export type TranscriptFileKind = "main" | "subagent" | "meta";

export interface TranscriptFileRef {
  kind: TranscriptFileKind;
  path: string;
  /** Project dir name (never decoded). */
  slug: string;
  sessionId: string;
  /** Subagent / meta files only. */
  agentId?: string;
  /**
   * Directory nesting below `subagents/` (e.g. `["workflows", "wf_1"]`). A segment that is itself an
   * agent id (`a` + hex) names the parent agent (D19 "parentAgentId from the directory nesting").
   */
  nesting?: string[];
}

const AGENT_FILE_RE = /^agent-([A-Za-z0-9_-]{1,128})\.(jsonl|meta\.json)$/;
const AGENT_DIR_RE = /^(?:agent-)?(a[0-9a-f]{8,32})$/;

/** Classify an absolute path under the projects root; undefined for anything the tailer ignores. */
export function classifyTranscriptPath(projectsDir: string, path: string): TranscriptFileRef | undefined {
  const rel = relative(projectsDir, path);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  const parts = rel.split(sep);
  const slug = parts[0];
  if (slug === undefined || parts.length < 2) return undefined;
  if (parts.length === 2) {
    const name = parts[1] as string;
    if (!name.endsWith(".jsonl")) return undefined;
    const sessionId = name.slice(0, -".jsonl".length);
    return isSafeId(sessionId) ? { kind: "main", path, slug, sessionId } : undefined;
  }
  const sessionId = parts[1] as string;
  if (!isSafeId(sessionId) || parts[2] !== "subagents" || parts.length < 4) return undefined;
  const m = AGENT_FILE_RE.exec(parts[parts.length - 1] as string);
  if (!m) return undefined;
  const agentId = m[1] as string;
  const nesting = parts.slice(3, -1);
  return { kind: m[2] === "jsonl" ? "subagent" : "meta", path, slug, sessionId, agentId, nesting };
}

/** Parent agent id implied by the nesting below `subagents/`, if any segment is an agent id. */
export function parentAgentFromNesting(nesting: readonly string[] | undefined): string | undefined {
  if (!nesting) return undefined;
  for (let i = nesting.length - 1; i >= 0; i--) {
    const m = AGENT_DIR_RE.exec(nesting[i] as string);
    if (m) return m[1];
  }
  return undefined;
}

/**
 * Whether a subagent belongs to a workflow run (`…/subagents/workflows/<run>/agent-<id>.jsonl`). Claude Code's
 * `background_tasks[]` then names the run (`type: "workflow"`), never its agents, and no notification follows for one
 * agent: its SubagentStop is its end.
 */
export function isWorkflowAgentPath(transcriptPath: string | undefined): boolean {
  return transcriptPath !== undefined && /[\\/]subagents[\\/]workflows[\\/]/.test(transcriptPath);
}

/** `<dir of main>/<sessionId>/subagents/agent-<agentId>.jsonl` (D19; workflows nest deeper). */
export function subagentTranscriptPath(mainTranscriptPath: string, sessionId: string, agentId: string): string {
  return join(dirname(mainTranscriptPath), sessionId, "subagents", `agent-${agentId}.jsonl`);
}
