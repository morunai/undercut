import Testing
import UIKit
@testable import Ccx

/// The kind table is shared with the Mac app, whose tests cover the derivation; here that its symbols exist on iOS.
@Suite("Thread icons")
struct WorkKindTests {
    @Test(arguments: WorkKind.allCases) func symbolExists(_ kind: WorkKind) {
        #expect(UIImage(systemName: kind.symbol) != nil)
    }

    @Test func derivesFromTheTitleThenTheBranch() {
        #expect(WorkKind.derive(title: "Fix login redirect") == .auth)
        #expect(WorkKind.derive(title: "Sửa lỗi đăng nhập") == .auth)
        #expect(WorkKind.derive(title: "Second attempt", branch: "docs/setup") == .docs)
    }
}
