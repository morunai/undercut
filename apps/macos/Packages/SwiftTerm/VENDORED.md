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
5. `Apple/AppleTerminalView.swift` (`mapColor`, `buildAttributedString`): with `useBrightColors` off, bold keeps its
   colour and only selects the bold face; colours 8–255 always paint their own palette entry (upstream shifted every
   index > 7 down by 8 and drew it bold). With it on, bold brightens 0–7 (upstream skipped white).

6. `Terminal.swift` (`cmdScrollUp`, `cmdScrollDown`, `cmdInsertLines`, `cmdDeleteLines`): with left/right margin
   mode on but the margins spanning the full width (what tmux sends), take the line-rotation path instead of copying
   every cell of every row per scrolled line. tmux scrolling 2 000 000 lines spent ~90% of the main thread in
   `BufferLine.copyFrom` and kept the screen seconds behind (apps/macos/PERF.md).
7. `Mac/MacTerminalView.swift`: `acceptsFirstResponder`, `becomeFirstResponder`, `keyUp`, `flagsChanged` are `open` (were `public`) so the
   app's subclass can refuse focus and drop key events while an overlay owns the keyboard (`InputCapture`).
8. `Terminal.swift` (`combiningTarget`): a character only combines with the glyph that ends right at the cursor. With
   the cursor on the trailing half of a wide glyph (tmux prints a lone regional indicator, backspaces one column and
   rewrites the cell as the flag) it combined anyway: `🇻 BS 🇻🇳` became the cluster `🇻🇻` and a stray `🇳`.
   `Buffer.swift` (`clearSplitWideGlyph`, called from `insertCharacter` and `insertAsciiRun`): writing over one half
   of a wide glyph turns its other half into an empty cell, as xterm does, instead of leaving a fragment. The app
   also sets `regionalIndicatorWidth = .narrow` (tmux's width for a lone indicator). Tests:
   `CcxMacTests/TerminalGraphemeTests.swift`.
9. `Mac/MacTerminalView.swift`: public `cellSize` (the internal `cellDimension`), so the app can draw ⌘F match
   highlights over the right cells.
10. `Apple/AppleTerminalView.swift` (underline drawing): the curly underline (SGR 4:3) is stroked antialiased; aliased,
   the one-point wave drew as stair steps.

11. Selection (`keepsSelectionDuringOutput`, `feedPrepare`, `feedFinish`, `linefeed`): with it on, output drops the
   selection only when the selected text changed (upstream: with every byte). `keyDown` keeps it for ⌘ shortcuts.
12. Mouse (`Mac/MacTerminalView.swift`): a press becomes a drag only after `dragThreshold` points, and a drag or hover
   is reported once per cell, as xterm does (upstream: every movement, also within a cell, which tmux takes for an
   empty selection and copies). `mouseProtocol` is readable in the module. Wheel, click and drag count as user input,
   so the program's answer is drawn at once.
13. Composing text (`Mac/MacTerminalView.swift`): the caret follows the input method's insertion point
   (`layoutMarkedText`, called from `updateCursorPosition`); the input method sees every key first and a key it does
   not use commits its text, then acts (`commitMarkedText`); a paste or a click commits too. `kittyIsComposing` is
   reset by a commit. `doCommand` knows the word movements and deletions; with Option as Meta, ⌥←, ⌥→ and ⌥⌦ send
   ESC b, f and d as Terminal.app does (upstream: `CSI 1;3D`, which shells do not bind). Tests: `CcxMacTests/TerminalInputTests.swift`,
   `TerminalSelectionTests.swift`.
14. Selection (`selectionText`, `readSelectionText`): the text of 11 is read again only when one of its lines changed.
15. Drawing (`Mac/RowPictures.swift`; hooks in `Apple/AppleTerminalView.swift`: `drawTerminalContents`, `updateDisplay`,
   `prepareSegments`, `resetCaches`, `colorsChanged`): a row is laid out once per content (cells, selection, hovered link,
   blink phase) into positioned glyphs and kept in a bounded cache, dropped with the font, the colours, the size or the
   window. `updateDisplay` compares every screen row with what the view shows and invalidates only the rows that look
   different, with the part of their ink that reaches into the neighbours (upstream: the whole range between the first
   and the last touched row, less such ink: marks were cut off or left behind). Bands far apart are drawn one by one,
   because AppKit joins invalid rectangles into one. A draw takes every row whose ink reaches into its rectangle, from the
   top, so partial and full redraws give the same pixels. Rows with images, double-size lines or right-to-left text
   have no picture and are drawn as upstream does, whenever the terminal reports them as touched. Tests:
   `CcxMacTests/TerminalRedrawTests.swift`, `TerminalPerfTests.swift`.
16. `Apple/BoxDrawingRenderer.swift`, `drawBoxDrawings`, `drawBlockElements`: colours go through `cachedCGColor` (a
   `CGColor` per cell cost more than the line itself), and a horizontal rule is drawn as one line.
17. `showNow()`: the terminal as it is now, for a view that just came into sight.
18. Hyperlinks (OSC 8): the address is read as UTF-8 and may contain `;`; printing a link again reuses its payload
   (`hyperlinkAtoms`); payloads out of both buffers are released from time to time (`payloadLimit`) and their codes used
   again (`TinyAtom.lookup`; upstream runs out after 65 534 links). Tests: `CcxMacTests/TerminalLinkTests.swift`.
19. The caret's view stays in the terminal and is hidden or shown once per drawing (`updateCaretVisibility`; upstream:
   removed and added with every `CSI ? 25 l` / `h`, which made AppKit lay out the whole window with each screen a
   program draws). Tests: `CcxMacTests/TerminalCaretTests.swift`.

To update: copy `Sources/SwiftTerm` from the new tag, re-apply 2–19, rebuild.
