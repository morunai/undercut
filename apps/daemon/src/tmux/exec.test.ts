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
