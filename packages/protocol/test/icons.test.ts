import { expect, test } from "bun:test";
import { THREAD_ICON_KINDS } from "../src";

test("THREAD_ICON_KINDS are the kinds the apps know (WorkKind.swift)", async () => {
  const swift = await Bun.file(new URL("../../../apps/ios/Ccx/Model/WorkKind.swift", import.meta.url)).text();
  const body = swift.slice(swift.indexOf("enum WorkKind"), swift.indexOf("\n}\n"));
  const kinds = [...body.matchAll(/^ {4}case (.+)$/gm)].flatMap((m) => (m[1] ?? "").split(",").map((k) => k.trim()));
  expect(kinds).toEqual([...THREAD_ICON_KINDS]);
});
