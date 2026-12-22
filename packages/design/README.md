# @ccx/design

`tokens.json` holds the design tokens for ccx (dark theme), which are the single source of truth for colours, type, spacing, radii, shadows, motion, UI timings, z-index and layout sizes. [`docs/design/patterns.md`](../../docs/design/patterns.md) explains how each surface uses these tokens.

`bun run gen` runs the generator (`scripts/gen.ts`); `bun run gen:check` fails when a committed output is stale (CI, SPEC §10).

## Format

- The format follows the W3C Design Tokens (DTCG) draft:
  - Every token is an object with `$value` and `$type`, and may have `$description` and `$extensions`.
  - Groups nest, and any key starting with `$` is metadata, not a token.
- An alias is a string that holds a token path in curly braces, for example `{color.accent.default}`. The generator resolves aliases first.
- Value formats by type:

| Type | Format |
|---|---|
| `color` | Hex. `#rrggbb`, or `#rrggbbaa` when there is alpha. |
| `dimension` | `{ "value": 4, "unit": "px" }`. Letter spacing uses `unit: "em"`. |
| `duration` | `{ "value": 150, "unit": "ms" }` |
| `cubicBezier` | `[x1, y1, x2, y2]` |
| `number` | A plain number: opacity, z-index, thresholds, fractions |
| `fontFamily` | An array, in order of preference |
| `fontWeight` | A number |
| `typography` | A composite whose fields are aliases |
| `shadow` | An array of layers |

- Keys are lowercase kebab-case (`needs-input`, `bright-black`). Each generator converts them to its own naming convention. Some keys start with a digit (`space.4`, `font.size.2xs`), which is not a valid Swift identifier, so the Swift generator prefixes them (for example `CCXSpace.s4`, `CCXFontSize.s2xs`).
- `$extensions.ccx` carries the extra data the generators need:
  - `ios` on a colour: the value the iPhone app uses in its place. Aliases follow it, and the Mac app ignores it.
  - At the root, `status-aliases`. It maps the protocol enums (thread, agent and permission statuses in `packages/protocol/schema`) onto `color.status.*` keys, and gives the priority order for aggregate status.
  - On each `color.status.<key>`, `glyph`: the lucide icon name, the SF Symbol name and a shape description, so both platforms use the same marker for the same status.
  - On each `text-style.*` except `terminal`, `iosTextStyle`: the Dynamic Type style to use on iOS instead of a fixed size. `text-style.terminal` has none on purpose, because SwiftTerm takes a fixed-size monospaced font.
- Every contrast ratio quoted in a `$description` was computed with the WCAG 2.x formula, compositing alpha over each surface, and is floored to one decimal so it never overstates (4.46 is written 4.4, not 4.5). They must be recomputed whenever a value changes. A check script (`scripts/check-contrast`) is planned alongside the codegen.

## Groups

| Group | Contents |
|---|---|
| `color.surface` | Tiers: terminal < base < sidebar < panel < raised, plus sunken, inverse (tooltip) and two scrims |
| `color.text` | Text tiers: primary, secondary, tertiary, disabled, plus inverse and link |
| `color.border` | subtle, default, strong (decorative hairlines), control (3:1 outline for unchecked checkboxes and switch tracks), focus |
| `color.fill` | White overlays for interaction: hover, selected, pressed |
| `color.accent` | The single accent hue: default, hover, pressed, solid, tint, on-accent |
| `color.action` | Primary (near-white) and destructive buttons |
| `color.status` | working, needs-input, idle, done, failed, interrupted, each with `dot`, `fg`, `tint`, `border` |
| `color.meter`, `meter.threshold` | Statusline meters: neutral below the warn threshold, then amber, then red |
| `color.diff` | Diff line colours for the transcript |
| `color.terminal` | SwiftTerm theme, including the 16 ANSI colours |
| `font`, `text-style` | Font families, size and line-height ladder, weights, tracking, and composite text styles |
| `space`, `radius`, `size` | Spacing (keys are pixel values), corner radii, control, icon, dot and focus-ring sizes |
| `shadow` | Overlays only: popover, dialog, toast |
| `motion`, `timing` | Animation durations and easings, and UX timings (tooltip delay, toast duration, reconnect escalation, staleness) |
| `opacity`, `z-index`, `layout` | Stale/disabled opacity, stacking order, and desktop layout sizes and breakpoints |

## macOS output

There is no separate desktop target. The native macOS app (`apps/macos`) compiles the iOS output below
(`apps/ios/Ccx/Design/DesignTokens.swift`, see `apps/macos/project.yml`). The CSS, Tailwind and xterm.js outputs went
away with the Tauri app on 2026-12-15.

## iOS output (SwiftUI, iOS 26)

The generator writes `apps/ios/Ccx/Design/DesignTokens.swift` (plus `DesignTokens.xcassets` with the `AccentColor`).

- **Colours:**
  - One colour set per colour token in `DesignTokens.xcassets`. Every set has a dark-appearance value; any-appearance is set to the same value until a light theme exists.
  - The Swift accessors are `extension Color { static let ccxSurfaceBase = Color("ccx/surface/base", bundle: .module) }`, with names converted to camelCase and prefixed with `ccx`.
  - Alpha colours keep their alpha in the asset.
  - The accent becomes the app's `AccentColor` so that `.tint` and system controls follow it.
- **Status:**
  - A `CCXStatus` enum (`working`, `needsInput`, `idle`, `done`, `failed`, `interrupted`) with `dot`, `fg`, `tint`, `border` and `symbolName`, taken from `$extensions.ccx.glyph.sfSymbol`.
  - Mappings from the protocol enums, taken from `status-aliases`, so views never pick colours themselves.
- **Typography:**
  - Every `text-style.*` becomes a `Font` built from its `iosTextStyle` (for example `.footnote`), so Dynamic Type works. Mono styles add `.monospaced()`.
  - Fixed pixel sizes are **not** used on iOS. Weights map to `Font.Weight`.
- **Dimensions:** `space`, `radius`, `size` and `layout` become `CGFloat` constants in `enum CCXSpace`, `CCXRadius` and so on. Radii are meant for `RoundedRectangle(cornerRadius:style: .continuous)`. Inside glass containers, prefer the system's concentric corners over token radii.
- **Motion:**
  - Durations become `TimeInterval` constants.
  - Easings become `Animation.timingCurve(x1, y1, x2, y2, duration:)` helpers, for the custom indicators only. Everything else uses system springs.
  - Code must check `accessibilityReduceMotion`.
- **Not generated for iOS:** shadows, scrims, z-index, desktop `layout.*` sizes and the tooltip timings. iOS uses system sheets, glass and materials instead, and never fakes glass with blur or custom fills (SPEC §6).
- **Terminal:** `color.terminal.*` becomes a SwiftTerm colour table.

## Adding a light theme later (not designed in v1)

The token **paths** are the API. Every consumer references `color.surface.base` and never a hex value. A light theme would be added like this:

1. Add `tokens.light.json`, which contains only the colour paths whose values change (the same structure).
2. Set `$extensions.ccx.mode` to `"light"` in that file.
3. Have the generator emit any-appearance values in the asset catalog.

Light-theme design is out of scope until v1 ships (SPEC §1, Later).

## Rules for editing tokens

- Never reference raw hex values in app code. If a token is missing, add a semantic one here.
- Status hues are reserved for status. Data (tokens, cost, counts) uses the neutral text tiers.
- `color.accent.*` is the only accent. Do not introduce a second brand hue.
- After changing a colour, recompute its contrast notes. `text.*` must stay at or above 4.5:1 on every `surface.*` (except `disabled`), and `status.*.dot` must stay at or above 3:1.
- Never copy values or code from third-party UI kits (SPEC §7).
