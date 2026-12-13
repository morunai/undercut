/**
 * Canonical JSON for `PermissionRequest.inputDigest` (ADR 0002 D15): object keys sorted by UTF-16 code
 * unit order at every depth, no whitespace, `JSON.stringify` encoding for strings and numbers, `undefined`
 * object members dropped. inputDigest = lowercase hex SHA-256 of the UTF-8 bytes of this string.
 * Pure (no crypto import) so every client bundle can use it.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    if (s === undefined) throw new TypeError(`canonicalJson: unsupported value of type ${typeof value}`);
    return s;
  }
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}
