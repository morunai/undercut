import AppKit
import SwiftUI
import XCTest
@testable import Ccx

/// The working dot's ring and the spinner run in the window server: the loop is there while the view is in a window, and the
/// view stays out of the way of clicks.
@MainActor
final class LayerAnimationTests: XCTestCase {
    private func views<V: NSView>(_ type: V.Type, in view: NSView) -> [V] {
        (view as? V).map { [$0] } ?? view.subviews.flatMap { views(type, in: $0) }
    }

    private func hosted(_ root: some View) -> (NSWindow, NSView) {
        let host = NSHostingView(rootView: root)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 60), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        return (window, host)
    }

    func testAWorkingDotBreathesAndOthersDoNot() throws {
        let (window, host) = hosted(HStack { StatusDot(status: .working); StatusDot(status: .idle); StatusDot(status: .working, live: false) })
        defer { window.close() }
        let ring = try XCTUnwrap(views(BreathingRing.RingView.self, in: host).first)
        XCTAssertEqual(views(BreathingRing.RingView.self, in: host).count, 1)
        let layer = try XCTUnwrap(ring.layer?.sublayers?.first as? CAShapeLayer)
        let group = try XCTUnwrap(layer.animation(forKey: "breathe") as? CAAnimationGroup)
        XCTAssertEqual(group.repeatCount, .infinity)
        for loop in [group] + (group.animations ?? []) {
            XCTAssertEqual(loop.preferredFrameRateRange.maximum, 30, "at the display's rate it costs the window server half a core")
        }
        XCTAssertEqual(layer.path?.boundingBox.size, CGSize(width: 7, height: 7))
        XCTAssertNil(ring.hitTest(.zero))
    }

    /// Every frame of the spinner, 8 a second, again when it comes back to a window or its size changes; the line keeps the
    /// height it had as text.
    func testTheSpinnerCyclesClaudesFrames() throws {
        func line(_ size: CGFloat) -> NSSize {
            NSHostingView(rootView: Text("✻").font(.system(size: size)).frame(width: 10)).fittingSize
        }
        for size: CGFloat in [11.5, 12, 13, 20.8] {
            let (window, host) = hosted(SpinnerGlyph(size: size))
            defer { window.close() }
            XCTAssertEqual(NSHostingView(rootView: SpinnerGlyph(size: size)).fittingSize, line(size))
            let view = try XCTUnwrap(views(SpinnerGlyph.FramesView.self, in: host).first)
            func cycle() throws -> CAKeyframeAnimation { try XCTUnwrap(view.layer?.animation(forKey: "cycle") as? CAKeyframeAnimation) }
            XCTAssertEqual(try cycle().values?.count, WorkingIndicator.spinnerFrames.count)
            XCTAssertEqual(try cycle().duration, 1.25)
            view.layer?.removeAllAnimations()
            window.contentView = nil
            window.contentView = host
            XCTAssertNoThrow(try cycle())
            XCTAssertNil(view.hitTest(.zero))
        }
        XCTAssertEqual(SpinnerGlyph.images(size: 12, scale: 2).count, 10)
        XCTAssertTrue(SpinnerGlyph.images(size: 12, scale: 2)[1] === SpinnerGlyph.images(size: 12, scale: 2)[1], "rendered once")
    }

    /// It can stand there for hours.
    func testWaitingForThreadsAnimatesNothing() async throws {
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        let model = AppModel(config: config, api: FakeAPI(), defaults: scratchDefaults())
        func asked(_ states: [String]) -> DaemonEvent {
            .threadWaits(threadId: "thr_1", asked: states.enumerated().map {
                Fixtures.decode(AskedThread.self, ["threadId": "thr_a\($0)", "title": "A", "state": $1])
            })
        }
        model.store.apply(asked(["working", "working", "working"]))
        let (window, host) = hosted(ChatWaits(threadId: "thr_1").environment(model))
        defer { window.close() }
        model.store.apply(asked(["stopped", "needs_user", "working"]))
        try await Task.sleep(for: .seconds(1))
        host.layoutSubtreeIfNeeded()
        func moving(_ layer: CALayer) -> [String] { (layer.animationKeys() ?? []) + (layer.sublayers ?? []).flatMap(moving) }
        XCTAssertEqual(moving(try XCTUnwrap(host.layer)), [])
        XCTAssertGreaterThan(host.fittingSize.height, 20)
    }

    /// New text fades in from under a sheet that then goes away; what was there does not.
    func testNewTextFadesInOnce() async throws {
        let (window, host) = hosted(VStack { Text("new").modifier(FadeIn(isOn: true)); Text("old").modifier(FadeIn(isOn: false)) })
        defer { window.close() }
        let sheets = views(FadeIn.SheetView.self, in: host)
        XCTAssertEqual(sheets.count, 1)
        let sheet = try XCTUnwrap(sheets.first)
        XCTAssertNotNil(sheet.layer?.animation(forKey: "fade"))
        XCTAssertEqual(sheet.layer?.opacity, 0, "gone also if the animation never runs")
        XCTAssertGreaterThan(sheet.frame.width, 10)
        XCTAssertNil(sheet.hitTest(.zero), "the text under it can be selected")
        for _ in 0..<100 where !sheet.isHidden { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(sheet.isHidden)
    }
}
