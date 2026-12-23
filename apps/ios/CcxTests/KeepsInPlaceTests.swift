import SwiftUI
import XCTest
@testable import Ccx

/// What keeps its place on the thread screen: the composer over the keyboard, the terminal's glide, the chat at its end.
final class KeepsInPlaceTests: XCTestCase {
    func testSuggestionsThatComeUpLateDoNotCoverTheComposer() {
        var c = KeyboardClearance()
        c.moved(to: 838)
        // SwiftUI made room for the keys only.
        c.moved(to: 616)
        c.keyboard(at: 559)
        XCTAssertEqual(c.extra, 57)
        c.moved(to: 559)
        XCTAssertEqual(c.extra, 57, "its own effect changes nothing")
        // SwiftUI catches up.
        c.moved(to: 502)
        XCTAssertEqual(c.extra, 0)
        c.moved(to: 559)
        XCTAssertEqual(c.extra, 0)
    }

    func testNothingIsAddedWhereSwiftUIMadeRoomOrTheKeyboardIsDraggedAway() {
        var c = KeyboardClearance()
        c.moved(to: 559)
        c.keyboard(at: 559)
        XCTAssertEqual(c.extra, 0)
        c.moved(to: 700)
        XCTAssertEqual(c.extra, 0)
        c.moved(to: 616)
        c.keyboard(at: 559)
        c.moved(to: 640)
        XCTAssertEqual(c.extra, 57, "never more than at rest")
        c.hidden()
        XCTAssertEqual(c.extra, 0)
        c.moved(to: 838)
        XCTAssertEqual(c.extra, 0)
    }

    func testAThrownTerminalSlowsDownAndStops() {
        var glide = WheelGlide(velocity: 2000)
        var way: CGFloat = 0, frames = 0, last = CGFloat.infinity
        while let step = glide.advance(1.0 / 60) {
            XCTAssertLessThan(step, last)
            last = step
            way += step
            frames += 1
        }
        XCTAssertEqual(way, 980, accuracy: 60)
        XCTAssertLessThan(frames, 200)
        var held = WheelGlide(velocity: 90)
        XCTAssertNil(held.advance(1.0 / 60))
        var up = WheelGlide(velocity: -9000)
        XCTAssertEqual(up.velocity, -4000)
        XCTAssertLessThan(up.advance(1) ?? 0, 0)
    }

    @MainActor
    func testOnlyTheReaderLeavesTheEnd() {
        let f = EndFollower()
        f.distance = 1500
        f.changed(.idle)
        XCTAssertTrue(f.follows, "a long message leaves it at its end")
        f.isMoving = true
        f.changed(.animating)
        XCTAssertTrue(f.follows)
        f.changed(.idle)
        f.changed(.animating) // the status bar was tapped
        XCTAssertFalse(f.follows)
        f.changed(.idle)
        XCTAssertFalse(f.follows)
        f.distance = 10
        f.changed(.idle)
        XCTAssertTrue(f.follows)
        f.changed(.interacting)
        XCTAssertFalse(f.follows)
    }
}
