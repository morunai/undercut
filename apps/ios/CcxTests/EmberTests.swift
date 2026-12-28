import SwiftUI
import Testing
@testable import Ccx

@MainActor
struct EmberTests {
    @Test func theHeadlineSaysWhatNeedsYouFirst() {
        func words(_ input: Int, _ working: Int) -> [String] {
            let w = HomeHeadline.words(.init(input: input, working: working, all: 9))
            return [w.0, w.1]
        }
        #expect(words(3, 7) == ["3 need you", "7 at work"])
        #expect(words(1, 0) == ["1 needs you", "Nothing at work"])
        #expect(words(0, 2) == ["2 at work", "Nothing needs you"])
        #expect(words(0, 0) == ["All quiet", "Nothing needs you"])
    }
}
