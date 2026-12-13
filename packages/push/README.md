# @ccx/push

APNs sender for ccx (SPEC §2 "APNs push sender", §6 permission push, milestone M6).
TypeScript on Bun, no runtime dependencies (only `node:crypto`, `node:http2`, `node:child_process`).

- **Provider auth:** ES256 JWT (`kid` = key id, `iss` = team id, `iat`), signed with the `.p8` key via
  `node:crypto` (`dsaEncoding: "ieee-p1363"`). Cached; re-minted after 50 min (APNs rejects > 60 min);
  a forced refresh after 403 `ExpiredProviderToken` is allowed only if the token is ≥ 20 min old
  (Apple throttles token updates), and only once per send. Concurrent sends that hit
  `ExpiredProviderToken` together share the one new token instead of each asking for a refresh.
- **Transport:** `node:http2`, one long-lived multiplexed session per origin, reconnect after
  GOAWAY/close/error. A request that times out retires its connection, so the retry opens a new
  one (a laptop's long-lived connection can go half-dead after sleep/wake). Fallback `curl --http2`
  transport (per-request process; JWT and body are passed on stdin via `--config -`, never argv;
  `--disable` so a user `~/.curlrc` is ignored) — select with `"transport": "curl"` in `apns.json`.
- **Payloads:** `permissionRequest` (category `CCX_PERMISSION`, actions `ALLOW`/`DENY`, time-sensitive,
  mutable-content, collapse id = permission id, `thread-id` = thread id, `ccx: {permissionId, threadId}`),
  `needsInput`, `done`, plus silent `permissionResolved`. Fitted to the 4 KB limit.
- **Responses:** 200 ok · 400 `BadDeviceToken`/`DeviceTokenNotForTopic` and 410 → `dropDeviceToken` ·
  429/5xx/network → backoff retry (max 3) · 403 `ExpiredProviderToken` → refresh + retry once.
- **Config:** `$CCX_HOME/apns.json` (`CCX_HOME` default `~/.ccx`). Missing → disabled no-op sender
  that logs once. The package never writes config, never logs the JWT, key material or full device tokens.

Full contract (daemon API, payload keys, iOS category/action identifiers): [API_CONTRACT.md](./API_CONTRACT.md).

## Usage

```ts
import { createPushSender, permissionRequest } from "@ccx/push";

const push = createPushSender(); // DisabledSender if $CCX_HOME/apns.json is missing
const n = permissionRequest(
  { id: "thr_1", title: "feat-auth", projectName: "Project A" },
  { id: "perm_1", toolName: "Bash", toolInput: { command: "npm test" }, expiresAt: Date.now() + 120_000 },
);
const { tokensToDrop } = await push.sendMany(registeredDeviceTokens, n);
```

Setup: create an APNs auth key (Apple Developer → Keys, enable APNs), save the `.p8` into `$CCX_HOME`
with `chmod 600`, and write `apns.json`:

```json
{ "keyPath": "AuthKey_ABC123DEFG.p8", "keyId": "ABC123DEFG", "teamId": "TEAM123456",
  "bundleId": "dev.example.ccx", "environment": "development" }
```

`development` → `api.sandbox.push.apple.com` (Xcode debug builds), `production` →
`api.push.apple.com` (TestFlight/App Store). Device tokens are environment-specific.

## Bun 1.4.4 + node:http2 probe

`bun run probe:http2` runs against a local TLS HTTP/2 server (no Apple calls). Result on this Mac
(Bun 1.4.4, darwin/arm64, 2026-12-13):

```
PASS  TLS h2 round trip (ca trust)
PASS  non-2xx status + JSON body
PASS  10 concurrent streams
PASS  single session reused  — server saw 1 sessions
PASS  rejects untrusted cert  — DEPTH_ZERO_SELF_SIGNED_CERT
PASS  ES256 ieee-p1363 signature  — len=64
PASS  curl --http2 available (fallback only)  — yes
```

Conclusion: Bun's `node:http2` client is good enough; it is the default. The curl transport exists
behind the same `ApnsTransport` interface in case a Bun upgrade regresses (system curl 8.7.1 has nghttp2).
Not verified against real Apple servers (by design — no real Apple calls from this package's checks).
Production uses Bun's bundled root store (no `ca` option); it contains "USERTrust RSA Certification
Authority" (checked via `tls.rootCertificates`), which Apple's APNs server certificates chain to
since the 2025 certificate update.

## Checks

```sh
bun install
bun test            # 96 tests: JWT (verified with the public key), config, payload snapshots,
                    # sender over BOTH transports against a local HTTP/2 TLS mock APNs
                    # (self-signed cert generated per run): retry/backoff, retry-after,
                    # ExpiredProviderToken refresh, token drop, resets/disconnects, GOAWAY reconnect,
                    # timeouts (and a fresh connection after one), untrusted cert, log redaction,
                    # concurrent ExpiredProviderToken, ~/.curlrc isolation
bun run typecheck
bun run probe:http2
```

Tests use temp dirs for `CCX_HOME` and never touch `~/.ccx`.
