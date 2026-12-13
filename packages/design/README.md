# @ccx/design

`tokens.json` holds the design tokens for ccx (dark theme), which are the single source of truth for colours, type, spacing, radii, shadows, motion, UI timings, z-index and layout sizes. [`docs/design/patterns.md`](../../docs/design/patterns.md) explains how each surface uses these tokens.

The codegen is not built yet. It belongs to a later milestone (CI checks that its output is up to date, SPEC §10). This file describes what the generator must produce.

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
| `color.terminal` | xterm.js / SwiftTerm theme, including the 16 ANSI colours |
| `font`, `text-style` | Font families, size and line-height ladder, weights, tracking, and composite text styles |
| `space`, `radius`, `size` | Spacing (keys are pixel values), corner radii, control, icon, dot and focus-ring sizes |
| `shadow` | Overlays only: popover, dialog, toast |
| `motion`, `timing` | Animation durations and easings, and UX timings (tooltip delay, toast duration, reconnect escalation, staleness) |
| `opacity`, `z-index`, `layout` | Stale/disabled opacity, stacking order, and desktop layout sizes and breakpoints |

## Desktop output (Tauri + React + Tailwind v4 + shadcn)

The generator writes `apps/desktop/src/styles/tokens.css`. It is intended to contain three things.

**1. Raw variables.** Every token becomes a variable named `--ccx-<path joined by ->`, declared on `:root`. Aliases stay as `var()` references, so a later override of the source also changes the alias:

```css
:root {
  --ccx-color-surface-base: #0e0e11;
  --ccx-color-text-link: var(--ccx-color-accent-default);
  --ccx-radius-sm: 6px;
  --ccx-motion-duration-base: 150ms;
  --ccx-motion-easing-standard: cubic-bezier(0.4, 0, 0.2, 1);
}
```

- Typography composites expand into `--ccx-text-style-<name>-font-size`, `-line-height`, `-font-weight` and `-letter-spacing`, plus a `.ccx-text-<name>` utility class.
- Shadows become `box-shadow` lists.

**2. A shadcn bridge.** The stock shadcn variables are aliased to ccx semantics so unmodified shadcn components look right:

| shadcn variable | ccx token |
|---|---|
| `--background` | `color.surface.base` |
| `--foreground`, `--card-foreground`, `--popover-foreground`, `--secondary-foreground`, `--accent-foreground` | `color.text.primary` |
| `--card` | `color.surface.panel` |
| `--popover` | `color.surface.raised` |
| `--primary` / `--primary-foreground` | `color.action.primary.bg` / `.fg` |
| `--secondary`, `--accent` | `color.fill.selected` (hover/selection fill; shadcn's "accent" is not our accent) |
| `--muted` / `--muted-foreground` | `color.fill.hover` / `color.text.secondary` |
| `--destructive` / `--destructive-foreground` | `color.action.destructive.bg` / `color.action.destructive.fg` |
| `--border` / `--input` | `color.border.default` |
| `--ring` | `color.border.focus` |
| `--radius` | `radius.md` |
| `--sidebar`, `--sidebar-foreground`, `--sidebar-accent`, `--sidebar-accent-foreground`, `--sidebar-border`, `--sidebar-ring` | `color.surface.sidebar`, `color.text.primary`, `color.fill.selected`, `color.text.primary`, `color.border.subtle`, `color.border.focus` |
| `--sidebar-primary` / `--sidebar-primary-foreground` | `color.action.primary.bg` / `.fg` |

**3. A Tailwind v4 `@theme` block.** It exposes the ccx tokens as utilities, for example `bg-surface-panel`, `text-status-needs-input-fg`, `rounded-sm`, `duration-base`, `ease-standard`.

Two namespace traps:
- **Spacing:** do **not** emit `space.*` into Tailwind's `--spacing-*` namespace. There `--spacing-4` would make `p-4` mean 4px instead of 16px and silently shrink every stock shadcn component. Keep Tailwind's default `--spacing: 0.25rem`. Every ccx space value is already reachable with the default scale (`space.2` = `p-0.5`, `space.6` = `p-1.5`, `space.8` = `p-2`, `space.10` = `p-2.5`, and so on), and `--ccx-space-*` variables stay available for arbitrary values.
- **Radius:** emitting `radius.*` as `--radius-xs` … `--radius-xl` replaces shadcn's `--radius`-derived ladder, so stock components' `rounded-md` becomes `radius.md` (8px). Patterns that ask for `radius.sm` (inputs, buttons, tabs) must use `rounded-sm` in our copies of those components.

**Terminal theme.** The generator also writes `apps/desktop/src/styles/terminal-theme.ts`, an xterm.js `ITheme` object built from `color.terminal.*`. xterm cannot read CSS variables.

**Reduced motion.** Everything under `motion.*` is set to 0 inside `@media (prefers-reduced-motion: reduce)`. Status indicators keep their glyph shapes, drawn static, so no information is lost (see patterns §28).

**Theme switching.** The dark values are declared on `:root`. If a light theme is added later, its values go under a `[data-theme="light"]` selector, generated from a second token file (see below).

## iOS output (SwiftUI, iOS 26)

The generator writes `apps/ios/CCXDesign/Generated/DesignTokens.swift` (plus an asset catalog for colours).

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
3. Have the generators emit a `[data-theme="light"]` block (CSS) and any-appearance values in the asset catalog (iOS).

Light-theme design is out of scope until v1 ships (SPEC §1, Later).

## Rules for editing tokens

- Never reference raw hex values in app code. If a token is missing, add a semantic one here.
- Status hues are reserved for status. Data (tokens, cost, counts) uses the neutral text tiers.
- `color.accent.*` is the only accent. Do not introduce a second brand hue.
- After changing a colour, recompute its contrast notes. `text.*` must stay at or above 4.5:1 on every `surface.*` (except `disabled`), and `status.*.dot` must stay at or above 3:1.
- Never copy values or code from third-party UI kits (SPEC §7).
