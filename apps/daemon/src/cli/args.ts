/** Minimal argv parser for `ccx` subcommands: positionals plus declared `--flags`. */
import { CliError, EXIT } from "./errors";

export type FlagKind = "string" | "boolean";
export type FlagSpec = Readonly<Record<string, FlagKind>>;

export interface ParsedArgs {
  positionals: string[];
  /** string flags hold their value, boolean flags `true`; absent flags are missing. */
  flags: Record<string, string | true>;
}

/**
 * Parses `--name value`, `--name=value` and boolean `--flag`. `--` ends flag parsing.
 * Unknown flags and missing values are usage errors (exit 64). `-h` is an alias of `--help`.
 */
export function parseArgs(argv: readonly string[], spec: FlagSpec): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (!arg.startsWith("--") || arg === "-") {
      if (arg.startsWith("-") && arg !== "-") throw new CliError(`unknown option "${arg}"`, EXIT.usage);
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const kind = name === "help" ? "boolean" : spec[name];
    if (kind === undefined) throw new CliError(`unknown option "--${name}"`, EXIT.usage);
    if (kind === "boolean") {
      if (eq !== -1) throw new CliError(`option "--${name}" takes no value`, EXIT.usage);
      flags[name] = true;
      continue;
    }
    let value: string | undefined;
    if (eq !== -1) value = arg.slice(eq + 1);
    else {
      value = argv[i + 1];
      i++;
    }
    if (value === undefined) throw new CliError(`option "--${name}" needs a value`, EXIT.usage);
    flags[name] = value;
  }
  return { positionals, flags };
}

export function stringFlag(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags[name];
  return typeof value === "string" ? value : undefined;
}

export function boolFlag(args: ParsedArgs, name: string): boolean {
  return args.flags[name] === true;
}

/** Exactly `min..max` positionals, else a usage error naming the command. */
export function expectPositionals(args: ParsedArgs, min: number, max: number, usage: string): string[] {
  const n = args.positionals.length;
  if (n < min || n > max) throw new CliError(`usage: ${usage}`, EXIT.usage);
  return args.positionals;
}
