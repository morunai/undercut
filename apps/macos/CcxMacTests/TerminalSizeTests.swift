import XCTest
@testable import Ccx

@MainActor
final class TerminalSizeTests: XCTestCase {
    /// Only terminals of a thread share their size; a lane's shell has nobody to take it from.
    func testWhatSharesASize() {
        XCTAssertEqual(PtyTarget.thread("a").sizeControlId, "a")
        XCTAssertEqual(PtyTarget.terminal("b").sizeControlId, "b")
        XCTAssertNil(PtyTarget.lane("c").sizeControlId)
    }
}
