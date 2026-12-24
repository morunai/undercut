import { expect, test } from "bun:test";
import { CcxError } from "../errors";
import { exec } from "./exec";

test("exec returns code and output; stdin is passed through", async () => {
  expect(await exec(["/bin/sh", "-c", "cat; echo err >&2; exit 3"], { stdin: "in" })).toEqual({
    code: 3,
    stdout: "in",
    stderr: "err\n",
  });
});

test("a hung process is killed at the deadline instead of wedging the caller", async () => {
  const started = Date.now();
  const err = await exec(["sleep", "30"], { timeoutMs: 100 }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(CcxError);
  expect((err as CcxError).message).toMatch(/timed out/);
  expect(Date.now() - started).toBeLessThan(5000);
});

test("a missing binary is an internal CcxError", async () => {
  const err = await exec(["/nonexistent/ccx-bin"]).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(CcxError);
});

test("a process left in the background that keeps the pipes open is not waited for", async () => {
  const started = Date.now();
  expect(await exec(["/bin/sh", "-c", "sleep 20 & echo out; echo err >&2"])).toEqual({
    code: 0,
    stdout: "out\n",
    stderr: "err\n",
  });
  const err = await exec(["/bin/sh", "-c", "sleep 20 & wait"], { timeoutMs: 100 }).catch((e: unknown) => e);
  expect((err as CcxError).message).toMatch(/timed out/);
  expect(Date.now() - started).toBeLessThan(5000);
});

test("a long output is read to its end", async () => {
  const { stdout } = await exec(["/bin/sh", "-c", "yes 0123456789 | head -n 500000"]);
  expect(stdout.length).toBe(11 * 500_000);
});
