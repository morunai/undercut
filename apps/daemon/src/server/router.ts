/** Minimal method + path router. Paths are fixed segments plus `:param` segments; no wildcards. */

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface Match<C> {
  handler: (ctx: C, params: Record<string, string>) => Promise<Response | undefined> | Response | undefined;
  params: Record<string, string>;
}

export type RouteResult<C> =
  { kind: "match"; match: Match<C> } | { kind: "method_not_allowed"; allow: Method[] } | { kind: "not_found" };

interface Entry<C> {
  method: Method;
  segments: string[];
  handler: Match<C>["handler"];
}

/** Path parameters (thread / permission ids) must be short and boring: no `/`, `.`, `:` or spaces. */
export const PARAM_RE = /^[A-Za-z0-9_-]{1,128}$/;

export class Router<C> {
  private readonly entries: Entry<C>[] = [];

  add(method: Method, path: string, handler: Entry<C>["handler"]): this {
    this.entries.push({ method, segments: path.split("/").filter(Boolean), handler });
    return this;
  }

  /**
   * Resolve `pathname`. A `:param` segment only matches values passing PARAM_RE, so malformed ids
   * fall through to 404 instead of reaching services. Trailing slashes are not normalised.
   */
  resolve(method: string, pathname: string): RouteResult<C> {
    const parts = pathname.split("/");
    // Leading "" from the initial "/"; reject anything not starting with "/" or with empty segments.
    if (parts[0] !== "" || parts.slice(1).some((p) => p === "")) return { kind: "not_found" };
    const segs = parts.slice(1);
    const allow: Method[] = [];
    for (const entry of this.entries) {
      const params = matchSegments(entry.segments, segs);
      if (!params) continue;
      if (entry.method === method) return { kind: "match", match: { handler: entry.handler, params } };
      allow.push(entry.method);
    }
    return allow.length ? { kind: "method_not_allowed", allow } : { kind: "not_found" };
  }
}

function matchSegments(pattern: string[], segs: string[]): Record<string, string> | undefined {
  if (pattern.length !== segs.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i] as string;
    const s = segs[i] as string;
    if (p.startsWith(":")) {
      let value: string;
      try {
        value = decodeURIComponent(s);
      } catch {
        return undefined;
      }
      if (!PARAM_RE.test(value)) return undefined;
      params[p.slice(1)] = value;
    } else if (p !== s) {
      return undefined;
    }
  }
  return params;
}
