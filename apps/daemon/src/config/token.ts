import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { CcxError } from "../errors";

export const TOKEN_FILE_MODE = 0o600;
/** ADR 0002 C7: recognisable prefix, so the audit/log redactor (and secret scanners) can find a leaked token. */
export const TOKEN_PREFIX = "ccx_";
const MIN_TOKEN_LENGTH = 32;

/** `ccx_` + 32 random bytes as base64url (47 chars): valid in headers and as a WS subprotocol token. */
export function generateToken(): string {
  return `${TOKEN_PREFIX}${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
}

/** ADR 0002 C8: a token file owned by someone else is never trusted (or tightened). */
function assertOwned(path: string): void {
  const uid = process.getuid?.();
  if (uid !== undefined && statSync(path).uid !== uid) {
    throw new CcxError("internal", `${path} is owned by another user; refusing to use it (remove it to regenerate)`);
  }
}

/**
 * Read the bearer token at `path`, creating it on first run. Creation is atomic (C7): the token is written to a
 * private 0600 temp file and hard-linked into place, so a concurrent reader never sees an empty or partial file
 * and concurrent creators leave exactly one token. An existing file with looser permissions is tightened to 0600;
 * one owned by another user is refused (C8).
 */
export function ensureToken(path: string): string {
  if (!existsSync(path)) {
    const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const fd = openSync(tmp, "wx", TOKEN_FILE_MODE);
    try {
      writeSync(fd, `${generateToken()}\n`);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, path);
    } catch (err) {
      // Lost a create race with another process: fall through and read its token.
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    } finally {
      unlinkSync(tmp);
    }
  }
  assertOwned(path);
  if ((statSync(path).mode & 0o777) !== TOKEN_FILE_MODE) chmodSync(path, TOKEN_FILE_MODE);
  const token = readFileSync(path, "utf8").trim();
  if (token.length < MIN_TOKEN_LENGTH || /\s/.test(token)) {
    throw new CcxError("internal", `token file ${path} is malformed; delete it to regenerate`);
  }
  return token;
}

/**
 * `ccx token rotate` (ADR 0002 C24, H1 baseline: rotation revokes every client): atomically replace the token file
 * with a fresh token (0600 temp file renamed over it). A running daemon picks it up on SIGHUP.
 */
export function rotateToken(path: string): string {
  if (existsSync(path)) assertOwned(path);
  const token = generateToken();
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", TOKEN_FILE_MODE);
  try {
    writeSync(fd, `${token}\n`);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (err) {
    unlinkSync(tmp);
    throw err;
  }
  return token;
}
