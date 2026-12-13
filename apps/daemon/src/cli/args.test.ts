import { describe, expect, test } from "bun:test";
import { boolFlag, expectPositionals, parseArgs, stringFlag } from "./args";
import { CliError, EXIT } from "./errors";

const spec = { name: "string", force: "boolean" } as const;

function usageError(fn: () => unknown): CliError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(EXIT.usage);
    return err as CliError;
  }
  throw new Error("expected a usage error");
}

describe("parseArgs", () => {
  test("positionals and flags in any order, both value syntaxes", () => {
    const a = parseArgs(["fork", "--name", "x y", "thr_1", "--force"], spec);
    expect(a.positionals).toEqual(["fork", "thr_1"]);
    expect(stringFlag(a, "name")).toBe("x y");
    expect(boolFlag(a, "force")).toBe(true);
    expect(stringFlag(parseArgs(["--name=a=b"], spec), "name")).toBe("a=b");
    expect(stringFlag(parseArgs(["--name="], spec), "name")).toBe("");
  });

  test("`--` ends flags so titles may start with dashes", () => {
    expect(parseArgs(["--", "--force", "-x"], spec).positionals).toEqual(["--force", "-x"]);
  });

  test("help is always accepted", () => {
    expect(boolFlag(parseArgs(["-h"], {}), "help")).toBe(true);
    expect(boolFlag(parseArgs(["--help"], {}), "help")).toBe(true);
  });

  test("usage errors", () => {
    expect(usageError(() => parseArgs(["--nope"], spec)).message).toContain("--nope");
    expect(usageError(() => parseArgs(["-x"], spec)).message).toContain("-x");
    expect(usageError(() => parseArgs(["--name"], spec)).message).toContain("needs a value");
    expect(usageError(() => parseArgs(["--force=1"], spec)).message).toContain("takes no value");
    expect(usageError(() => expectPositionals(parseArgs(["a", "b"], spec), 1, 1, "ccx x <a>")).message).toBe(
      "usage: ccx x <a>",
    );
  });
});
