# Vendored SwiftTerm

- Upstream: https://github.com/migueldeicaza/SwiftTerm, tag `v1.21.0` (MIT, see LICENSE).
- Why vendored: v1.12+ compiles a Metal shader as a package resource, which needs the separate Metal Toolchain
  download in Xcode 26; the iOS app therefore pins 1.11.2. The Mac app needs 1.21's IME marked-text support,
  `lineSpacing`, and precise trackpad scrolling with mouse reports, so it builds a trimmed copy instead.

## Changes from upstream

1. `Package.swift`: library target only, always built with `-O`; no `Shaders.metal` resource, no build-info plugin, no test/fuzz/termcast
   targets. The Metal renderer code is still compiled but never enabled (the app uses the CoreGraphics renderer).
2. `Sources/SwiftTerm/SwiftTermBuildInfo.swift`: static replacement for the plugin's generated file.
3. Removed `Sources/SwiftTerm/iOS`, `Documentation.docc`, `Apple/Metal/Shaders.metal`, `Mac/README.md`.
4. `Mac/MacTerminalView.swift`: `keyDown`, `mouseDown`, `scrollWheel` are `open` (were `public`) so the app's subclass
   can adapt wheel speed to tmux and keep focus handling in one place.

To update: copy `Sources/SwiftTerm` from the new tag, re-apply 2–4, rebuild.
