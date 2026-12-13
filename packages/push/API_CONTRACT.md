# @ccx/push — API contract

What this package promises to the daemon (caller) and to the iOS app (receiver), and what it
assumes from them. Constants live in `src/payload.ts`; change them only together with the iOS app.

## 1. Daemon → package (TypeScript API)

```ts
import { createPushSender, permissionRequest, needsInput, done, permissionResolved } from "@ccx/push";

const push = createPushSender();            // reads $CCX_HOME/apns.json once; never throws
const { tokensToDrop } = await push.sendMany(deviceTokens, permissionRequest(thread, req));
// delete tokensToDrop from the daemon's device registry
await push.close();                          // on daemon shutdown
```

- `createPushSender({ ccxHome?, env?, logger?, ... })` → `PushSender`.
  Missing `apns.json` → `DisabledSender` (`enabled: false`, logs once at info). Invalid config or
  unreadable/invalid key → `DisabledSender` (logs once at warn). Never throws, never logs key material.
- `send(deviceToken, notification)` / `sendMany(deviceTokens, notification)` never throw; they resolve
  to `SendResult` / `SendManyResult`:

| field | meaning |
|---|---|
| `ok` | APNs answered 200 |
| `status` | APNs HTTP status, `0` if nothing sent / no response |
| `reason` | APNs `reason` (e.g. `BadDeviceToken`) or local: `Disabled`, `MalformedDeviceToken`, `PayloadTooLarge`, `NetworkError` |
| `dropDeviceToken` | **caller must delete this token**: 400 `BadDeviceToken` / `DeviceTokenNotForTopic`, 410 (any reason), or locally malformed token |
| `attempts` | HTTP requests made (0 = skipped) |
| `skipped` | `"disabled"` (no config) or `"invalid"` (bad token / oversize payload) |

- Retry policy (inside `send`): 429 / 5xx / network errors → exponential backoff with jitter
  (1 s, 2 s, 4 s, cap 30 s, honours `retry-after`), max 3 retries, same `apns-id` on every attempt.
  A network-error retry can deliver twice if the first request reached APNs before the connection
  died; every alert builder sets an `apns-collapse-id`, so the phone shows one notification.
  A request that times out (default 15 s) also retires its HTTP/2 connection, so the retry opens a
  new one (recovers from half-dead connections after sleep/wake or a network change).
  403 `ExpiredProviderToken` → mint a new JWT and retry exactly once (only if the cached token is
  ≥ 20 min old; if a concurrent send already replaced the token, retry with that one; otherwise it
  logs "check the system clock" and fails). Other 403s
  (`InvalidProviderToken`, …) fail fast and log once. Other 4xx: no retry.
- Thread input shape (`PushThread`): `{ id, title, projectName? }` — structurally compatible with the
  protocol `Thread`. Permission input (`PushPermissionRequest`): `{ id, toolName, toolInput?, summary?, expiresAt? }`
  where `id` is the ccx permission id and `expiresAt` (ms epoch) is when the daemon stops waiting and
  falls back to the TUI prompt.

### Builders → notifications

| builder | trigger (SPEC §4) | push type / priority | collapse id | `apns-expiration` |
|---|---|---|---|---|
| `permissionRequest(thread, req)` | permission hook | alert / 10 | permission id (hashed `h:…` if > 64 B) | `req.expiresAt` (s) if given |
| `needsInput(thread, {message?})` | `Notification` | alert / 10 | `input:<threadId>` | APNs default |
| `done(thread, {summary?, failed?})` | `Stop` | alert / 10 | `done:<threadId>` | APNs default |
| `permissionResolved(thread, permissionId, decision)` | decision made elsewhere (TUI/desktop/timeout) | background / 5 | — | APNs default |

Payloads are fitted to the 4096-byte APNs limit by truncating body (then subtitle/title) on
code-point boundaries; `send` also refuses anything over 4096 bytes locally.

## 2. Package → iOS app (notification payloads)

### Categories and actions (register these in the app via `UNUserNotificationCenter.setNotificationCategories`)

| category id | actions (identifier → title) | notes |
|---|---|---|
| `CCX_PERMISSION` | `ALLOW` → "Allow", `DENY` → "Deny" | `ALLOW` should use `.authenticationRequired` (approving ≈ running code); `DENY` `.destructive` |
| `CCX_NEEDS_INPUT` | none (tap opens thread) | |
| `CCX_DONE` | none (tap opens thread) | |

### Privacy of notification text

Alert text leaves the Mac and goes through Apple: the `CCX_PERMISSION` body is the tool input
summary (e.g. the full Bash command or a file path, truncated to fit 4 KB). Commands can contain
secrets. The daemon can pass a pre-redacted `summary` to `permissionRequest` to avoid this. The iOS
app should set `hiddenPreviewsBodyPlaceholder` on the categories so a locked phone set to
"Show Previews: When Unlocked" shows no command text.

### `aps` keys

All alert pushes: `alert {title, subtitle?, body}`, `category`, `thread-id` = ccx thread id (groups
notifications per thread), `sound: "default"`.
`CCX_PERMISSION` additionally: `interruption-level: "time-sensitive"` (app needs the Time Sensitive
Notifications capability), `mutable-content: 1` (a Notification Service Extension may enrich it),
`relevance-score: 1`. `needs_input` / `done`: `interruption-level: "active"`.
`permission_resolved`: `aps: {"content-available": 1}` only (silent; requires Background Modes →
Remote notifications; iOS may throttle/drop these — best effort).

### Custom `ccx` key

```jsonc
{ "ccx": { "type": "permission_request", "permissionId": "perm_…", "threadId": "thr_…", "toolName": "Bash" } }
{ "ccx": { "type": "needs_input",        "threadId": "thr_…" } }
{ "ccx": { "type": "done",               "threadId": "thr_…", "status": "done" | "failed" } }
{ "ccx": { "type": "permission_resolved","permissionId": "perm_…", "threadId": "thr_…",
           "decision": "allow" | "deny" | "timeout" | "cancelled" } }
```

The app correlates by `ccx.permissionId`, **not** by the collapse id (which may be hashed).
On `permission_resolved` the app should remove the delivered `CCX_PERMISSION` notification for that
permission id (`removeDeliveredNotifications`) and dismiss any in-app card.

### Action handling (iOS → daemon)

`ALLOW` / `DENY` → `POST /v1/permissions/:permissionId` on the daemon (SPEC §4.7), authenticated
with the bearer token from the iOS Keychain, body as defined in `packages/protocol`
(expected `{ "decision": "allow" | "deny" }`). The daemon must treat a decision as one-shot and bound
to `permissionId` + `threadId`, and ignore it after expiry.

## 3. Assumptions about the daemon (not provided by this package)

- **Device-token registry.** The daemon stores APNs device tokens (hex, lower-case) per environment
  and deletes `tokensToDrop`. SPEC does not yet define how the app registers a token; proposal:
  `POST /v1/devices {token, environment: "development"|"production", bundleId}` (authenticated).
  A token registered for the wrong environment comes back as 400 `BadDeviceToken` and is dropped.
- **Config file.** `$CCX_HOME/apns.json` (`CCX_HOME` default `~/.ccx`), read-only for this package:

```json
{ "keyPath": "AuthKey_ABC123DEFG.p8", "keyId": "ABC123DEFG", "teamId": "TEAM123456",
  "bundleId": "dev.example.ccx", "environment": "development" }
```

  `keyPath` is absolute, `~/…`, or relative to `$CCX_HOME`; the key should be mode 0600 (a warning is
  logged otherwise). Optional: `"transport": "http2" | "curl"` (default `http2`), `"endpoint":
  "https://host[:port]"` (testing only).
- **No daemon HTTP endpoints are called by this package.** It only talks to APNs.
