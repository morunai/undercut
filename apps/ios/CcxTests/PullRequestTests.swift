import SwiftUI
import Testing
@testable import Ccx

@Suite("Pull requests of a thread")
@MainActor
struct PullRequestTests {
    private func pr(_ number: Int, _ state: PullRequestState = .pullRequestStateOpen, _ checks: PullRequestChecks? = nil,
                    url: String? = nil) -> PullRequest {
        PullRequest(branch: "feature/login", checks: checks, number: number, repository: "acme/shop", state: state, title: "Add login",
                    url: url ?? "https://github.com/acme/shop/pull/\(number)")
    }

    @Test func theStoreFollowsTheEvents() {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)), autoReconnect: false)
        #expect(store.state.pullRequests("thr_1").isEmpty)
        store.apply(.threadPullRequests(threadId: "thr_1", pullRequests: [pr(12, .draft, .running)]))
        #expect(store.state.pullRequests("thr_1") == [pr(12, .draft, .running)])
        #expect(DaemonState(snapshot: store.state.current.snapshot).pullRequests["thr_1"]?.first?.number == 12)
        store.apply(.threadPullRequests(threadId: "thr_1", pullRequests: []))
        #expect(store.state.pullRequests("thr_1").isEmpty)
    }

    @Test func theEventDecodes() throws {
        let json = #"{"type":"thread.pullRequests","seq":1,"ts":1,"threadId":"t","payload":{"threadId":"t","pullRequests":[{"number":7,"title":"x","url":"https://github.com/a/b/pull/7","state":"merged","repository":"a/b","branch":"c"}]}}"#
        let event = try #require(DaemonEvent(event: try JSONDecoder().decode(Event.self, from: Data(json.utf8))))
        guard case .threadPullRequests("t", let list) = event else { return #expect(Bool(false)) }
        #expect(list.map(\.state) == [.merged])
        #expect(list.first?.checks == nil)
    }

    @Test func onlyAGitHubPageIsOpened() {
        #expect(pr(12).link != nil)
        #expect(pr(12, url: "https://example.org/pull/12").link == nil)
        #expect(pr(12, url: "tel:123").link == nil)
    }

    @Test func itTakesNoRoomWithoutAPullRequest() {
        func size(_ list: [PullRequest]) -> CGSize {
            UIHostingController(rootView: PullRequestBadge(pullRequests: list)).sizeThatFits(in: CGSize(width: 300, height: 100))
        }
        #expect(size([]) == .zero)
        #expect(size([pr(12, .pullRequestStateOpen, .passed)]).width > 30)
    }
}
