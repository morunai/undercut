import SwiftUI
import XCTest
@testable import Ccx

/// The pull requests of a thread: from the wire to its row, its badge and its menu.
@MainActor
final class PullRequestTests: XCTestCase {
    private func pr(_ number: Int = 12, state: String = "open", checks: String? = "passed") -> PullRequest {
        Fixtures.decode(PullRequest.self, Fixtures.pullRequestJSON(number, state: state, checks: checks))
    }

    func testTheRowShowsWhatTheSnapshotAndTheEventsSay() {
        let store = MacStore(api: FakeAPI())
        var json = Fixtures.stateJSON()
        json["pullRequests"] = [["threadId": "thr_1", "pullRequests": [Fixtures.pullRequestJSON()]]]
        store.load(try! WireCompat.decodeSnapshot(Fixtures.data(json)))
        func row() -> SidebarRow? { store.sidebar.projects.first?.ungrouped.first?.root }
        XCTAssertEqual(row()?.pullRequests, [pr()])
        XCTAssertTrue(SidebarA11y.rowLabel(row()!, preview: false).contains("Pull request 12, open, checks passed"))

        let merged = Fixtures.event("thread.pullRequests", payload: ["threadId": "thr_1", "pullRequests": [Fixtures.pullRequestJSON(state: "merged")]])
        store.apply(WireCompat.decodeEvent(merged)!)
        XCTAssertEqual(row()?.pullRequests.first?.state, .merged)
        XCTAssertEqual(store.state.pullRequests("thr_1").count, 1)

        store.apply(WireCompat.decodeEvent(Fixtures.event("thread.pullRequests", payload: ["threadId": "thr_1", "pullRequests": []]))!)
        XCTAssertEqual(row()?.pullRequests, [])
    }

    func testAnOlderDaemonSaysNothingAndARemovedThreadTakesItsPullRequestsAlong() {
        var state = DaemonState(snapshot: try! WireCompat.decodeSnapshot(Fixtures.data(Fixtures.stateJSON())))
        XCTAssertTrue(state.pullRequests.isEmpty)
        state.apply(.threadPullRequests(threadId: "thr_1", pullRequests: [pr()]))
        XCTAssertEqual(DaemonState(snapshot: state.snapshot).pullRequests, ["thr_1": [pr()]])
        state.apply(.threadRemoved(id: "thr_1"))
        XCTAssertTrue(state.pullRequests.isEmpty)
    }

    func testStatesAndChecksFromANewerDaemonShowAsADraftAndRunning() {
        let known = WireCompat.normalizePullRequests([Fixtures.pullRequestJSON(1, state: "queued"), Fixtures.pullRequestJSON(2, checks: "skipped"),
                                                      Fixtures.pullRequestJSON(3)])
        XCTAssertEqual(known.map { $0["number"] as? Int }, [1, 2, 3])
        XCTAssertEqual(known[0]["state"] as? String, "draft")
        XCTAssertEqual(known[1]["checks"] as? String, "running")
        XCTAssertEqual(known[2]["checks"] as? String, "passed")
        XCTAssertEqual(Fixtures.decode(PullRequest.self, Fixtures.pullRequestJSON(1, state: "queued", checks: "skipped")).state, .draft)
    }

    func testChecksAreSaidOnlyWhileItIsOpen() {
        XCTAssertEqual(pr(checks: "failed").spoken, "Pull request 12, open, checks failed")
        XCTAssertEqual(pr(state: "draft", checks: nil).spoken, "Pull request 12, draft")
        XCTAssertEqual(pr(state: "merged", checks: "failed").spoken, "Pull request 12, merged")
        XCTAssertEqual(PullRequestBadge.tooltip(pr(checks: "running")), "#12 Add login\nacme/shop · open, checks running")
    }

    func testOnlyAGitHubPageIsOpened() {
        func link(_ url: String) -> URL? {
            Fixtures.decode(PullRequest.self, Fixtures.pullRequestJSON().merging(["url": url]) { $1 }).link
        }
        XCTAssertNotNil(link("https://github.com/acme/shop/pull/12"))
        for url in ["http://github.com/acme/shop/pull/12", "file:///etc/hosts", "https://github.com.example.org/x", "", "javascript:1"] {
            XCTAssertNil(link(url), url)
        }
    }

    /// A row without a pull request keeps its room; numbers are not grouped ("1,234").
    func testTheBadgeTakesRoomOnlyWhenThereIsOne() {
        func width(_ list: [PullRequest]) -> CGFloat { NSHostingView(rootView: PullRequestBadge(pullRequests: list, style: .plain)).fittingSize.width }
        XCTAssertEqual(width([]), 0)
        XCTAssertGreaterThan(width([pr()]), 20)
        XCTAssertLessThan(width([pr()]), 60)
        XCTAssertGreaterThan(width([pr(), pr(3)]), width([pr()]))
        XCTAssertEqual(width([pr(1234)]), width([pr(9234)]))
    }
}
