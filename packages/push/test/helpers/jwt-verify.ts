/** Independent ES256 JWT verification via WebCrypto (not the code under test). */
import type { KeyObject } from "node:crypto";

export interface DecodedJwt {
  header: Record<string, unknown>;
  claims: Record<string, unknown>;
  signatureValid: boolean;
  signatureBytes: number;
}

export async function verifyEs256(jwt: string, publicKey: KeyObject): Promise<DecodedJwt> {
  const parts = jwt.split(".");
  if (parts.length !== 3) throw new Error(`not a JWS compact token (${parts.length} parts)`);
  const [h, c, s] = parts as [string, string, string];
  const jwk = publicKey.export({ format: "jwk" });
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const sig = Buffer.from(s, "base64url");
  const signatureValid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, new TextEncoder().encode(`${h}.${c}`));
  return {
    header: JSON.parse(Buffer.from(h, "base64url").toString("utf8")),
    claims: JSON.parse(Buffer.from(c, "base64url").toString("utf8")),
    signatureValid,
    signatureBytes: sig.length,
  };
}

export function bearer(headers: Record<string, string>): string {
  const a = headers.authorization ?? "";
  if (!a.startsWith("bearer ")) throw new Error("missing bearer authorization");
  return a.slice("bearer ".length);
}
