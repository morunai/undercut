import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { SWIFT_ENUM_FALLBACKS } from "../scripts/gen";

const swift = await Bun.file(join(import.meta.dir, "..", "swift", "Protocol.swift")).text();

describe("Swift enums", () => {
  test("every enum has an entry, and each with a fallback decodes an unknown value as it", () => {
    const enums = [...swift.matchAll(/^public enum (\w+): String, Codable \{/gm)].map(([, name]) => name);
    expect(enums.length).toBeGreaterThan(40);
    expect(enums.toSorted()).toEqual(Object.keys(SWIFT_ENUM_FALLBACKS).toSorted());
    for (const [name, fallback] of Object.entries(SWIFT_ENUM_FALLBACKS)) {
      const init = `extension ${name} {\n    public init(from decoder: Decoder) throws {\n        self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .${fallback}\n`;
      expect(swift.includes(init), name).toBe(fallback !== null);
    }
  });

  test("an unknown event type stays unknown: the apps drop the event", () => {
    expect(SWIFT_ENUM_FALLBACKS.EventType).toBeNull();
  });
});
