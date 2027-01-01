import AppKit
import SwiftTerm
import XCTest
@testable import Ccx

/// Claude Code inside ccx's tmux emits 24-bit colour (the daemon sets CLAUDE_CODE_TMUX_TRUECOLOR=1). The terminal
/// must paint those RGB values exactly: no palette mapping, no contrast or dimming adjustment. Claude orange is
/// rgb(215,119,87); the 256-colour fallback (#d7875f) is the "salmon" it must not become.
@MainActor
final class TerminalColorTests: XCTestCase {
    func render(_ text: String, theme: TerminalTheme = .ccxDark, boldIsBright: Bool = false) throws -> NSBitmapImageRep {
        let defaults = scratchDefaults()
        let settings = TerminalSettings(defaults: defaults)
        settings.themeId = theme.id
        settings.boldIsBright = boldIsBright
        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 400, height: 120))
        view.apply(settings)
        view.feed(text: text)
        view.layoutSubtreeIfNeeded()
        let rep = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: rep)
        return rep
    }

    /// sRGB 0…255 of the pixel at the centre of cell (col, row).
    func pixel(_ rep: NSBitmapImageRep, col: Int, row: Int, cell: CGSize) -> (Int, Int, Int) {
        let scaleX = CGFloat(rep.pixelsWide) / rep.size.width
        let scaleY = CGFloat(rep.pixelsHigh) / rep.size.height
        let x = Int((CGFloat(col) + 0.5) * cell.width * scaleX)
        let y = Int((CGFloat(row) + 0.5) * cell.height * scaleY)
        let c = rep.colorAt(x: x, y: y)!.usingColorSpace(.sRGB)!
        return (Int((c.redComponent * 255).rounded()), Int((c.greenComponent * 255).rounded()),
                Int((c.blueComponent * 255).rounded()))
    }

    func cellSize() -> CGSize {
        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 400, height: 120))
        view.apply(TerminalSettings(defaults: scratchDefaults()))
        let t = view.getTerminal()
        return CGSize(width: view.bounds.width / CGFloat(t.cols), height: view.bounds.height / CGFloat(t.rows))
    }

    func assertColor(_ got: (Int, Int, Int), _ want: (Int, Int, Int), _ what: String, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertLessThanOrEqual(abs(got.0 - want.0) + abs(got.1 - want.1) + abs(got.2 - want.2), 3,
                                 "\(what): got rgb\(got), want rgb\(want)", file: file, line: line)
    }

    func testTruecolorBackgroundIsPaintedExactly() throws {
        // Row 0: Claude orange background; row 1: Claude Code's dark-theme greys and a blue, as 48;2.
        let text = "\u{1b}[48;2;215;119;87m      \u{1b}[0m\r\n\u{1b}[48;2;55;55;55m   \u{1b}[48;2;177;185;249m   \u{1b}[0m"
        let rep = try render(text)
        let cell = cellSize()
        assertColor(pixel(rep, col: 2, row: 0, cell: cell), (215, 119, 87), "48;2 Claude orange")
        assertColor(pixel(rep, col: 1, row: 1, cell: cell), (55, 55, 55), "48;2 grey")
        assertColor(pixel(rep, col: 4, row: 1, cell: cell), (177, 185, 249), "48;2 blue")
        // Not the 256-colour approximation.
        XCTAssertNotEqual(pixel(rep, col: 2, row: 0, cell: cell).1, 135)
    }

    func testTruecolorForegroundIsPaintedExactly() throws {
        // Full blocks (custom block glyphs fill the cell) in 38;2 colours, under every theme: themes only change
        // the default and the 16 ANSI colours, never RGB.
        for theme in TerminalTheme.all {
            let rep = try render("\u{1b}[38;2;215;119;87m\u{2588}\u{2588}\u{2588}\u{1b}[38;2;255;255;255m\u{2588}\u{2588}\u{1b}[0m",
                                 theme: theme)
            let cell = cellSize()
            assertColor(pixel(rep, col: 1, row: 0, cell: cell), (215, 119, 87), "38;2 orange on \(theme.id)")
            assertColor(pixel(rep, col: 4, row: 0, cell: cell), (255, 255, 255), "38;2 white on \(theme.id)")
        }
    }

    /// 256-colour indices 16…255 are the xterm cube / grey ramp under every theme (no theme-derived remapping).
    func testExtendedPaletteIsTheXtermCube() throws {
        for theme in TerminalTheme.all {
            let rep = try render("\u{1b}[48;5;173m    \u{1b}[48;5;244m    \u{1b}[0m", theme: theme)
            let cell = cellSize()
            assertColor(pixel(rep, col: 1, row: 0, cell: cell), (0xd7, 0x87, 0x5f), "38;5;173 on \(theme.id)")
            assertColor(pixel(rep, col: 5, row: 0, cell: cell), (128, 128, 128), "38;5;244 on \(theme.id)")
        }
    }

    /// Default colours (SGR 39/49) are the theme's, as sRGB, untouched.
    func testDefaultColorsAreTheThemeColors() {
        for theme in TerminalTheme.all {
            let settings = TerminalSettings(defaults: scratchDefaults())
            settings.themeId = theme.id
            let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 400, height: 120))
            view.apply(settings)
            func rgb(_ c: NSColor) -> (Int, Int, Int) {
                let s = c.usingColorSpace(.sRGB)!
                return (Int((s.redComponent * 255).rounded()), Int((s.greenComponent * 255).rounded()), Int((s.blueComponent * 255).rounded()))
            }
            func hex(_ v: UInt32) -> (Int, Int, Int) { (Int(v >> 16 & 0xFF), Int(v >> 8 & 0xFF), Int(v & 0xFF)) }
            assertColor(rgb(view.nativeBackgroundColor), hex(theme.isDark ? 0 : theme.background), "\(theme.id) background")
            assertColor(rgb(view.nativeForegroundColor), hex(theme.foreground), "\(theme.id) foreground")
        }
    }

    // MARK: Bold and the 16 ANSI colours

    func hex(_ v: UInt32) -> (Int, Int, Int) { (Int(v >> 16 & 0xFF), Int(v >> 8 & 0xFF), Int(v & 0xFF)) }

    /// Off by default (Terminal.app's Basic profile): bold keeps its colour. Persisted with the other settings.
    func testBoldIsBrightDefaultsOffAndPersists() {
        let defaults = scratchDefaults()
        XCTAssertFalse(TerminalSettings(defaults: defaults).boldIsBright)
        TerminalSettings(defaults: defaults).boldIsBright = true
        XCTAssertTrue(TerminalSettings(defaults: defaults).boldIsBright)
        XCTAssertEqual(defaults.object(forKey: "term.boldIsBright") as? Bool, true)
    }

    /// robbyrussell's `%B%F{blue}git:(%F{red}main%F{blue})`: bold blue/red paint the normal blue/red, not the
    /// bright (pastel) variants; explicit 90–97 and 256-colour indices are untouched by the bold setting.
    func testBoldKeepsItsColourByDefault() throws {
        let theme = TerminalTheme.ccxDark
        let text = "\u{1b}[1;34m\u{2588}\u{2588}\u{1b}[31m\u{2588}\u{2588}\u{1b}[0m"
            + "\u{1b}[94m\u{2588}\u{2588}\u{1b}[1;38;5;173m\u{2588}\u{2588}\u{1b}[22;38;5;9m\u{2588}\u{2588}\u{1b}[1;37m\u{2588}\u{2588}\u{1b}[0m"
        let rep = try render(text, theme: theme)
        let cell = cellSize()
        assertColor(pixel(rep, col: 0, row: 0, cell: cell), hex(theme.ansi[4]), "bold blue = blue")
        assertColor(pixel(rep, col: 2, row: 0, cell: cell), hex(theme.ansi[1]), "bold red = red")
        assertColor(pixel(rep, col: 4, row: 0, cell: cell), hex(theme.ansi[12]), "SGR 94 = bright blue")
        assertColor(pixel(rep, col: 6, row: 0, cell: cell), (0xd7, 0x87, 0x5f), "bold 38;5;173 = xterm cube")
        assertColor(pixel(rep, col: 8, row: 0, cell: cell), hex(theme.ansi[9]), "38;5;9 = bright red")
        assertColor(pixel(rep, col: 10, row: 0, cell: cell), hex(theme.ansi[7]), "bold white = white")
    }

    func testBoldIsBrightBrightensOnlyTheBaseColours() throws {
        let theme = TerminalTheme.ccxDark
        let text = "\u{1b}[1;34m\u{2588}\u{2588}\u{1b}[37m\u{2588}\u{2588}\u{1b}[38;5;173m\u{2588}\u{2588}\u{1b}[0m"
        let rep = try render(text, theme: theme, boldIsBright: true)
        let cell = cellSize()
        assertColor(pixel(rep, col: 0, row: 0, cell: cell), hex(theme.ansi[12]), "bold blue = bright blue")
        assertColor(pixel(rep, col: 2, row: 0, cell: cell), hex(theme.ansi[15]), "bold white = bright white")
        assertColor(pixel(rep, col: 4, row: 0, cell: cell), (0xd7, 0x87, 0x5f), "bold 38;5;173 = xterm cube")
    }

    /// Toggling the setting repaints text already on screen (SwiftTerm caches attributes per cell style).
    func testTogglingBoldIsBrightRepaints() throws {
        let theme = TerminalTheme.ccxDark
        let settings = TerminalSettings(defaults: scratchDefaults())
        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 400, height: 120))
        view.apply(settings)
        view.feed(text: "\u{1b}[1;34m\u{2588}\u{2588}\u{1b}[0m")
        func snapshot() throws -> NSBitmapImageRep {
            let rep = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
            view.cacheDisplay(in: view.bounds, to: rep)
            return rep
        }
        let cell = cellSize()
        assertColor(pixel(try snapshot(), col: 0, row: 0, cell: cell), hex(theme.ansi[4]), "before")
        settings.boldIsBright = true
        view.apply(settings)
        assertColor(pixel(try snapshot(), col: 0, row: 0, cell: cell), hex(theme.ansi[12]), "after")
    }

    /// An open terminal follows the Settings toggle live.
    func testOpenTerminalFollowsTheBoldSetting() async throws {
        let settings = TerminalSettings(defaults: scratchDefaults())
        let session = TerminalSession(target: .thread("t"), api: FakeAPI(), settings: settings)
        XCTAssertFalse(session.view.useBrightColors)
        settings.boldIsBright = true
        for _ in 0..<50 where !session.view.useBrightColors { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(session.view.useBrightColors)
    }

    /// The default palette stays saturated and legible: every non-black colour has at least 3:1 contrast on the
    /// background, and blue is a real blue (not the old pastel #9CC0FF).
    func testDefaultPaletteIsSaturatedAndLegible() {
        let theme = TerminalTheme.ccxDark
        func luminance(_ v: UInt32) -> Double {
            func ch(_ c: UInt32) -> Double {
                let s = Double(c) / 255
                return s <= 0.04045 ? s / 12.92 : pow((s + 0.055) / 1.055, 2.4)
            }
            return 0.2126 * ch(v >> 16 & 0xFF) + 0.7152 * ch(v >> 8 & 0xFF) + 0.0722 * ch(v & 0xFF)
        }
        let bg = luminance(theme.background)
        for i in [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] {
            let ratio = (luminance(theme.ansi[i]) + 0.05) / (bg + 0.05)
            XCTAssertGreaterThanOrEqual(ratio, 3, "ansi \(i) contrast \(ratio)")
        }
        for i in [1, 2, 4, 9, 12] {
            let c = NSColor(hex: theme.ansi[i])
            XCTAssertGreaterThan(c.saturationComponent, 0.5, "ansi \(i) is saturated")
        }
    }

    /// Bold text uses a real bold face of the configured font (not synthetic emboldening of the regular face), and
    /// glyphs get macOS font smoothing like Terminal.app.
    func testBoldUsesARealBoldFace() {
        let settings = TerminalSettings(defaults: scratchDefaults())
        let regular = settings.font
        let bold = NSFontManager.shared.convert(regular, toHaveTrait: .boldFontMask)
        XCTAssertNotEqual(bold.fontName, regular.fontName)
        XCTAssertTrue(NSFontManager.shared.traits(of: bold).contains(.boldFontMask))
        XCTAssertTrue(CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 100, height: 40)).fontSmoothing)
    }

    /// Below 100%: the terminal's default background is clear (the host draws the tint over the blur), coloured
    /// cells stay opaque; a theme change keeps it clear; back at 100% it is opaque again. The opacity is remembered
    /// and clamped.
    @MainActor
    func testTranslucentBackgroundLeavesColouredCellsOpaque() {
        let defaults = scratchDefaults()
        let settings = TerminalSettings(defaults: defaults)
        XCTAssertEqual(settings.backgroundOpacity, 0.85, "translucent out of the box, so the blur is seen")
        XCTAssertTrue(settings.isTranslucent)
        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 400, height: 120))
        settings.backgroundOpacity = 1
        view.apply(settings)
        XCTAssertEqual(view.backgroundOpacity, 1)

        settings.backgroundOpacity = 0.6
        view.apply(settings)
        XCTAssertEqual(view.backgroundOpacity, 0)
        XCTAssertEqual(settings.wellBackground.alphaComponent, 0.6, accuracy: 0.001)
        settings.themeId = TerminalTheme.terminalApp.id
        view.apply(settings)
        XCTAssertEqual(view.backgroundOpacity, 0, "a new theme's background stays clear")
        XCTAssertEqual(TerminalSettings(defaults: defaults).backgroundOpacity, 0.6, accuracy: 0.001, "remembered")

        settings.backgroundOpacity = 0.05
        XCTAssertEqual(settings.opacity, 0.3, "never below 30%")
        settings.backgroundBlur = 0
        XCTAssertEqual(settings.blurRadius, 8, "never so light that the 1/8 samples show as blocks")
        settings.backgroundOpacity = 1
        view.apply(settings)
        XCTAssertEqual(view.backgroundOpacity, 1)
    }

    /// The blur radius reaches the material's backdrop layer, and the material's own colour is gone (the host's tint
    /// is the background). If a future macOS has no such layer, this fails: the blur then is not adjustable.
    @MainActor
    func testBlurRadiusReachesTheBackdrop() throws {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 200), styleMask: [.titled],
                              backing: .buffered, defer: false)
        let blur = TerminalBlurView(frame: NSRect(x: 0, y: 0, width: 300, height: 200))
        blur.material = .underWindowBackground
        blur.blendingMode = .behindWindow
        blur.state = .active
        window.contentView = blur
        window.orderBack(nil)
        defer { window.orderOut(nil) }
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        blur.radius = 8
        func layers(_ l: CALayer) -> [CALayer] { [l] + (l.sublayers ?? []).flatMap(layers) }
        let all = layers(try XCTUnwrap(blur.layer))
        let backdrop = try XCTUnwrap(all.first { NSStringFromClass(type(of: $0)).contains("Backdrop") })
        XCTAssertEqual(backdrop.value(forKeyPath: "filters.gaussianBlur.inputRadius") as? CGFloat, 8)
        XCTAssertEqual(backdrop.value(forKey: "scale") as? CGFloat, 0.125, "the window server's own sampling, untouched")
        XCTAssertEqual(all.filter { $0.name == "fill" }.map(\.opacity), [0])
    }

    func testALookIsTheBackgroundOfEveryDarkTheme() {
        let defaults = scratchDefaults()
        let settings = TerminalSettings(defaults: defaults)
        XCTAssertEqual(settings.look, .black, "the default")
        XCTAssertEqual(settings.opacity, 0.85, accuracy: 0.001)
        for look in AppLook.allCases {
            settings.look = look
            XCTAssertEqual(settings.theme.background, look.page ?? TerminalTheme.ccxDark.background)
            XCTAssertEqual(settings.theme.ansi, TerminalTheme.ccxDark.ansi)
            XCTAssertEqual(TerminalSettings(defaults: defaults).look, look, "kept")
        }
        settings.look = .wine
        for theme in TerminalTheme.all {
            settings.themeId = theme.id
            XCTAssertEqual(settings.theme.background, theme.isDark ? 0x1C0A10 : theme.background, theme.id)
            XCTAssertEqual(settings.theme.ansi, theme.ansi)
        }
    }

    func testAColourIsStrongerWhereTheDesktopShowsThrough() {
        XCTAssertEqual(AppLook.wine.page(opacity: 1), AppLook.wine.page)
        XCTAssertEqual(AppLook.wine.page(opacity: 0.7), 0x3A0F1D)
        XCTAssertEqual(AppLook.wine.page(opacity: 0.85), 0x2B0D17)
        XCTAssertEqual(AppLook.black.page(opacity: 0.3), 0)
        XCTAssertNil(AppLook.graphite.page(opacity: 0.5))
    }

    /// The sidebar's small grey text, on the lightest surface of each look.
    func testGreyTextIsLegibleOnEveryLook() {
        func luminance(_ hex: UInt32) -> Double {
            func part(_ shift: UInt32) -> Double {
                let v = Double(hex >> shift & 0xFF) / 255
                return v <= 0.03928 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4)
            }
            return 0.2126 * part(16) + 0.7152 * part(8) + 0.0722 * part(0)
        }
        for look in AppLook.allCases {
            for surface in [look.card, look.page(opacity: 0)].compactMap({ $0 }) {
                XCTAssertGreaterThan((luminance(0x8B8B94) + 0.05) / (luminance(surface) + 0.05), 4.5, look.name)
            }
        }
    }
}
