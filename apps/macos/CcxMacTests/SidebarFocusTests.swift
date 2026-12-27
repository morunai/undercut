import AppKit
import SwiftUI
import XCTest
@testable import Ccx

/// The real sidebar and the keyboard: who has it after a click, ⌘⇧E and the arrow keys.
@MainActor
final class SidebarFocusTests: XCTestCase {
    /// Key without taking the keyboard from anybody.
    private final class Window: NSWindow {
        override var isKeyWindow: Bool { true }
        override var canBecomeKey: Bool { true }
        override func makeKey() {}
        override func makeKeyAndOrderFront(_ sender: Any?) {}
    }

    /// Stands for the terminal.
    private final class Other: NSView { override var acceptsFirstResponder: Bool { true } }

    private var window: NSWindow!
    private var other: NSView!
    private var model: AppModel!
    /// The threads from top to bottom.
    private var rows: [String] = []

    override func tearDown() async throws {
        window?.close()
        window = nil
    }

    private func show() {
        model = AppModel(config: DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"]), api: FakeAPI(), defaults: scratchDefaults())
        model.store.load(try! WireCompat.decodeSnapshot(Fixtures.data(Fixtures.stateJSON(
            threads: ["a", "b", "c"].map { Fixtures.threadJSON(id: $0) }))))
        rows = SidebarLayout.items(model.store.sidebar).compactMap { if case .row(let r, _) = $0.kind { r.id } else { nil } }
        XCTAssertEqual(rows.count, 3)
        model.open(.thread(rows[0]))
        let size = CGSize(width: 280, height: 600)
        window = Window(contentRect: CGRect(x: -4000, y: -4000, width: size.width, height: size.height + 20), styleMask: [.titled, .fullSizeContentView],
                        backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: SidebarView().environment(model).environment(TerminalSettings.shared))
        host.frame = CGRect(x: 0, y: 20, width: size.width, height: size.height)
        other = Other(frame: CGRect(x: 0, y: 0, width: size.width, height: 20))
        window.contentView?.addSubview(host)
        window.contentView?.addSubview(other)
        settle(0.3)
        XCTAssertTrue(window.makeFirstResponder(other))
    }

    private func settle(_ seconds: Double = 0.1) {
        window.contentView?.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }

    private var hasKeyboard: Bool { window.firstResponder !== other }

    /// Through the app, as a real click: the sidebar listens for them with an event monitor.
    private func click(fromTop y: CGFloat) {
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            NSApp.sendEvent(NSEvent.mouseEvent(
                with: type, location: NSPoint(x: 90, y: 620 - y), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!)
        }
        settle()
    }

    private func press(_ code: UInt16, _ characters: String) {
        window.sendEvent(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: code == 36 ? [] : [.function, .numericPad], timestamp: 0,
                                          windowNumber: window.windowNumber, context: nil, characters: characters,
                                          charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code)!)
        settle()
    }

    func testAClickInTheListGivesItTheKeyboard() {
        show()
        click(fromTop: 20)
        XCTAssertFalse(hasKeyboard, "above the list")
        click(fromTop: 400)
        XCTAssertFalse(hasKeyboard, "beside the rows: what is typed next is for the terminal")
        click(fromTop: 215)
        XCTAssertTrue(hasKeyboard, "a row")
        XCTAssertEqual(model.sidebarCursor, rows[0], "from the selected thread on")
    }

    /// Folding a project while a terminal has the keyboard leaves it there: Delete would ask to delete a thread.
    func testOnlyThreadsAndGroupsTakeTheKeyboard() {
        show()
        var taking: [CGFloat] = []
        for y in stride(from: CGFloat(100), to: 420, by: 6) {
            XCTAssertTrue(window.makeFirstResponder(other))
            settle(0.03)
            click(fromTop: y)
            if hasKeyboard { taking.append(y) }
        }
        let first = taking.first ?? 0, last = taking.last ?? 0
        XCTAssertGreaterThan(first, 120, "the project's header is above")
        XCTAssertGreaterThan(last - first, 60, "three rows")
        XCTAssertLessThan(last, 380, "nothing below them")
    }

    func testTheArrowKeysMoveThroughTheListAndReturnOpens() {
        show()
        model.focusSidebar()
        settle()
        XCTAssertTrue(hasKeyboard)
        XCTAssertEqual(model.sidebarCursor, rows[0])
        press(125, "\u{F701}")
        XCTAssertEqual(model.sidebarCursor, rows[1])
        press(125, "\u{F701}")
        press(126, "\u{F700}")
        XCTAssertEqual(model.sidebarCursor, rows[1])
        XCTAssertEqual(model.selectedTab, .thread(rows[0]), "only the cursor moved")
        press(36, "\r")
        XCTAssertEqual(model.selectedTab, .thread(rows[1]))
    }

    /// One clock for all rows: a tick reaches the words that say a time, not the list.
    func testATimeFollowsTheSidebarsClock() {
        let clock = SidebarClock()
        clock.now = Date(timeIntervalSince1970: 1_000 + 8 * 60)
        let label = NSHostingView(rootView: AgoLabel(updatedAt: 1_000_000).environment(clock))
        let short = label.fittingSize.width
        XCTAssertGreaterThan(short, 0)
        clock.now = Date(timeIntervalSince1970: 1_000 + 48 * 60)
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        XCTAssertGreaterThan(label.fittingSize.width, short, "8m, then 48m")
    }

    func testTheClockRunsWhileItIsShown() {
        let clock = SidebarClock()
        clock.now = .distantPast
        window = Window(contentRect: CGRect(x: -4000, y: -4000, width: 100, height: 100), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: SidebarClock.Tick(clock: clock))
        settle(0.3)
        XCTAssertEqual(clock.now.timeIntervalSince1970, Date.now.timeIntervalSince1970, accuracy: 31, "set when it appears")
        XCTAssertEqual(clock.now.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 30), 0, accuracy: 0.001, "on the half minute")
    }
}
