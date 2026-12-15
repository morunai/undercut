import { systemClock } from "./clock";
import type { Clock, IdKind, IdProvider } from "./interfaces";

export const ID_PREFIX: Record<IdKind, string> = {
  project: "prj",
  thread: "thr",
  permission: "prm",
  device: "dev",
  group: "grp",
  terminal: "trm",
  job: "job",
};

/** Crockford base32, lowercase. */
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const TIME_LEN = 10;
const RANDOM_LEN = 16;
const MAX_TIME = 2 ** 48 - 1;

export const ID_PATTERN = /^(prj|thr|prm)_[0-9a-hjkmnp-tv-z]{26}$/;

function encodeTime(ms: number): string {
  if (!Number.isInteger(ms) || ms < 0 || ms > MAX_TIME) throw new RangeError(`bad ULID time ${ms}`);
  let out = "";
  let rest = ms;
  for (let i = 0; i < TIME_LEN; i++) {
    out = ALPHABET[rest % 32] + out;
    rest = Math.floor(rest / 32);
  }
  return out;
}

/** 16 base32 digits (80 bits) as numbers 0..31. */
function randomDigits(random: (n: number) => Uint8Array): number[] {
  return Array.from(random(RANDOM_LEN), (b) => b & 31);
}

/** Increment a base32 digit array in place; throws on overflow (2^80 ids in one ms). */
function increment(digits: number[]): void {
  for (let i = digits.length - 1; i >= 0; i--) {
    const d = digits[i] as number;
    if (d < 31) {
      digits[i] = d + 1;
      return;
    }
    digits[i] = 0;
  }
  throw new Error("ULID random component overflow");
}

export interface UlidOptions {
  clock?: Clock;
  /** Source of random bytes (default crypto.getRandomValues). */
  random?: (n: number) => Uint8Array;
}

/** Monotonic ULID factory: ids from one factory always sort in creation order. */
export function createUlid(opts: UlidOptions = {}): () => string {
  const clock = opts.clock ?? systemClock;
  const random = opts.random ?? ((n: number) => crypto.getRandomValues(new Uint8Array(n)));
  let lastTime = -1;
  let lastDigits: number[] = [];
  return () => {
    const now = Math.max(clock.now(), lastTime);
    if (now === lastTime) increment(lastDigits);
    else lastDigits = randomDigits(random);
    lastTime = now;
    return encodeTime(now) + lastDigits.map((d) => ALPHABET[d]).join("");
  };
}

export function createIdProvider(opts: UlidOptions = {}): IdProvider {
  const ulid = createUlid(opts);
  return { newId: (kind) => `${ID_PREFIX[kind]}_${ulid()}` };
}
