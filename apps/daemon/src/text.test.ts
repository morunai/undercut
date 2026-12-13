import { describe, expect, test } from "bun:test";
import { printable, singleLine, stripControl } from "./text";

describe("text hygiene", () => {
  test("stripControl keeps tab/newline/CR and printable text, drops escapes, NUL, DEL and C1", () => {
    expect(stripControl("a\tb\nc\r\nd")).toBe("a\tb\nc\r\nd");
    expect(stripControl("x\x1b[201~\ry\x00z\x7f\x9b2J")).toBe("x[201~\ryz2J");
    expect(stripControl("héllo ↳ 日本")).toBe("héllo ↳ 日本");
  });

  test("singleLine turns newlines and controls into single spaces and trims", () => {
    expect(singleLine("  a\r\n\nb\x1b[2Jc\t ")).toBe("a b [2Jc");
  });

  test("printable escapes controls so output cannot drive the terminal; JSON stays valid", () => {
    expect(printable("t\x1b]0;pwned\x07!\r")).toBe("t\\u001b]0;pwned\\u0007!\\r");
    expect(printable("a\tb\nc")).toBe("a\tb\nc");
    const json = JSON.stringify({ title: "x\u009b31m\u007f" });
    expect(JSON.parse(printable(json))).toEqual({ title: "x\u009b31m\u007f" });
    expect(printable(json)).not.toMatch(/[\u007f-\u009f]/);
  });
});
