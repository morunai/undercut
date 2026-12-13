import { chmodSync, closeSync, existsSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { CcxError } from "../errors";

export const TOKEN_FILE_MODE = 0o600;
const MIN_TOKEN_LENGTH = 32;

/** 32 random bytes, base64url (43 chars) — valid in headers and as a WS subprotocol token. */
export function generateToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

/**
 * Read the bearer token at `path`, creating it (mode 0600, exclusive create) on first run.
 * An existing file with looser permissions is tightened to 0600.
 */
export function ensureToken(path: string): string {
  if (!existsSync(path)) {
    try {
      const fd = openSync(path, "wx", TOKEN_FILE_MODE);
      try {
        writeSync(fd, `${generateToken()}\n`);
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      // Lost a create race with another process: fall through and read its token.
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  if ((statSync(path).mode & 0o777) !== TOKEN_FILE_MODE) chmodSync(path, TOKEN_FILE_MODE);
  const token = readFileSync(path, "utf8").trim();
  if (token.length < MIN_TOKEN_LENGTH || /\s/.test(token)) {
    throw new CcxError("internal", `token file ${path} is malformed; delete it to regenerate`);
  }
  return token;
}
