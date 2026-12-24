import Foundation
import Testing
@testable import Ccx

@Suite("Home list")
@MainActor
struct HomeFeedTests {
    private func thread(_ id: String, _ status: ThreadStatus, project: String = "a", updated: Int = 0, title: String = "t",
                        branch: String? = nil, trust: Bool? = nil) -> CcxThread {
        Make.thread(id: id, project: project, title: title, kind: .task, status: status, createdAt: 0, updatedAt: updated,
                    branch: branch, awaitingTrust: trust)
    }

    @Test func sectionsByNeedAcrossProjectsNewestFirst() {
        let threads = [
            thread("idle", .idle, updated: 1), thread("done", .done, updated: 9), thread("busy", .working, project: "b", updated: 2),
            thread("asks", .needsInput, updated: 3), thread("exited", .exited, project: "b", updated: 4),
            thread("trust", .idle, project: "b", updated: 5, trust: true),
        ]
        let sections = HomeFeed.sections(threads)
        #expect(sections.map(\.kind) == [.waiting, .working, .recent, .done])
        #expect(sections.map { $0.threads.map(\.id) } == [["trust", "asks"], ["busy"], ["exited", "idle"], ["done"]])
        #expect(HomeFeed.sections(threads, filter: .input).map(\.kind) == [.waiting])
        #expect(HomeFeed.sections(threads, filter: .working).map(\.kind) == [.working])
        #expect(HomeFeed.sections([]).isEmpty)
    }

    @Test func whatFinishedUnreadComesBeforeWhatRuns() {
        let news: [String: JSONValue?] = ["unread": .object(["at": .number(1)])]
        let threads = [
            thread("busy", .working).patched(news), thread("asks", .needsInput).patched(news), thread("read", .idle),
            thread("new", .idle, updated: 1).patched(news), thread("newDone", .done, updated: 2).patched(news),
        ]
        let sections = HomeFeed.sections(threads)
        #expect(sections.map(\.kind) == [.waiting, .finished, .working, .recent])
        #expect(sections.map { $0.threads.map(\.id) } == [["asks"], ["newDone", "new"], ["busy"], ["read"]])
    }

    @Test func aTurnThatAnErrorEndedWaitsAndSaysWhy() {
        func failed(_ text: String) -> [String: JSONValue?] {
            ["unread": .object(["at": .number(1), "text": .string(text), "failed": .bool(true)])]
        }
        let limit = thread("limit", .idle).patched(failed("Claude usage limit reached. Your limit will reset at 3pm."))
        #expect(HomeFeed.sections([limit, thread("read", .idle)]).map(\.kind) == [.waiting, .recent])
        // The chip's number, the filter and the project's own list agree.
        #expect(HomeFeed.counts([limit])["a"]?.input == 1)
        #expect(HomeFeed.sections([limit], filter: .input).flatMap(\.threads).map(\.id) == ["limit"])
        #expect(ThreadSections.build(threads: [limit], groups: [], filter: .input).map(\.needsInput) == [1])
        #expect(ThreadRow.news(limit) == "Usage limit reached. Resets at 3pm.")
        #expect(ThreadRow.news(thread("1", .idle).patched(failed("You've hit your session limit"))) == "Usage limit reached.")
        #expect(ThreadRow.news(thread("1", .idle).patched(failed("API Error: 529 Overloaded"))) == "API Error: 529 Overloaded")
        #expect(ChatError.notice(nil) == "Claude hit an error.")
    }

    @Test func aThreadAtRestSaysItsLastUnreadLine() {
        let said: [String: JSONValue?] = ["unread": .object(["at": .number(1), "text": .string("The export is ready.")])]
        #expect(ThreadRow.news(thread("1", .idle).patched(said)) == "The export is ready.")
        #expect(ThreadRow.news(thread("1", .done).patched(said)) == "The export is ready.")
        #expect(ThreadRow.news(thread("1", .idle)) == nil)
        #expect(ThreadRow.news(thread("1", .working).patched(said)) == nil, "it writes something new")
        #expect(ThreadRow.news(thread("1", .failed).patched(said)) == nil, "that it failed matters more")
    }

    @Test func searchMatchesEveryWordInTitleProjectOrBranch() {
        let threads = [
            thread("1", .idle, project: "s", title: "Sửa giỏ hàng", branch: "fix/cart"),
            thread("2", .idle, project: "u", title: "Cart export"),
        ]
        let names = ["s": "storefront", "u": "undercut"]
        func ids(_ q: String, _ projects: [String: String]) -> [String] {
            HomeFeed.search(threads, query: q, projects: projects).map(\.id)
        }
        #expect(ids("cart", names) == ["1", "2"])
        #expect(ids("STORE cart", names) == ["1"])
        #expect(ids("gio hang", names) == ["1"], "accents don't matter")
        #expect(HomeFeed.search([thread("3", .idle, title: "Đăng nhập".decomposedStringWithCanonicalMapping)], query: "dang NHẬP").count == 1)
        #expect(ids("  ", names) == ["1", "2"])
        #expect(ids("undercut", [:]).isEmpty, "a picked project's own name matches nothing")
    }

    @Test func searchUnfoldsAProjectsGroups() {
        let group = ThreadGroup(collapsed: true, color: .blue, createdAt: 0, id: "g", name: "G", order: 0, projectID: "a")
        let t = thread("1", .done)
        let found = ThreadSections.build(threads: [t], groups: [group], searching: true)
        #expect(found.map(\.kind) == [.done], "no empty groups among results")
        #expect(found.first?.collapsed == false)
    }

    @Test func countsPerProject() {
        let counts = HomeFeed.counts([thread("1", .working), thread("2", .needsInput), thread("3", .working, project: "b"), thread("4", .done)])
        #expect(counts["a"] == .init(input: 1, working: 1, all: 3))
        #expect(counts["b"] == .init(input: 0, working: 1, all: 1))
    }

    @Test func projectsKeepTheirPlace() {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)))
        store.apply(.snapshot(StateSnapshot.make(
            activities: [], agents: [], lanes: [], permissions: [],
            projects: [("z", true), ("b", false), ("a", false)].map {
                Project.make(createdAt: 0, id: $0.0, kind: .repo, name: $0.0, pinned: $0.1, repoPath: "/src/\($0.0)")
            }, recovery: nil, seq: 1, sessions: [], statuslines: [], threads: [thread("1", .needsInput, project: "b")])))
        #expect(store.sortedProjects.map(\.id) == ["z", "a", "b"])
    }

    // MARK: Router

    private func defaults() -> UserDefaults {
        let name = "home-\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        return d
    }

    @Test func pickAndFoldsAreRemembered() {
        let d = defaults()
        let router = Router(options: LaunchOptions(), defaults: d)
        #expect(router.projectId == nil)
        #expect(router.folded == ["done"])
        router.pick(project: "a")
        router.toggleFold("recent")
        let next = Router(options: LaunchOptions(), defaults: d)
        #expect(next.projectId == "a")
        #expect(next.folded == ["done", "recent"])
        next.pick(project: "a")
        #expect(next.projectId == nil, "the picked chip again shows all")
        #expect(Router(options: LaunchOptions(), defaults: d).projectId == nil)
    }

    @Test func openingAThreadOfAnotherProjectShowsAllAgain() {
        let router = Router(options: LaunchOptions(), defaults: defaults())
        router.pick(project: "a")
        router.openThread("1", projectId: "a")
        #expect(router.projectId == "a")
        router.openThread("2", projectId: "b")
        #expect(router.projectId == nil)
        #expect(router.path == [.thread("2")])
    }

    @Test func launchOptionsPickTheProjectAndRememberNothing() {
        let d = defaults()
        var options = LaunchOptions()
        options.screen = .thread
        options.projectId = "a"
        options.threadId = "1"
        let router = Router(options: options, defaults: d)
        #expect(router.projectId == "a")
        #expect(router.path == [.thread("1")])
        router.pick(project: "b")
        #expect(Router(options: LaunchOptions(), defaults: d).projectId == nil)
    }

    // MARK: Pace

    @Test func paceComparesUseWithTheClock() throws {
        let now = Date(timeIntervalSince1970: 1_000_000)
        func pace(_ pct: Double, left: TimeInterval, rolledOver: Bool = false) -> UsagePace? {
            UsagePace.of(LimitWindow(pct: pct, resetsAt: now.addingTimeInterval(left), updatedAt: now, rolledOver: rolledOver),
                         length: UsagePace.fiveHours, now: now)
        }
        // Half of the five hours gone.
        let half = UsagePace.fiveHours / 2
        #expect(try #require(pace(50, left: half)).elapsedPct == 50)
        #expect(pace(52, left: half)?.verdict == .on)
        #expect(pace(30, left: half)?.verdict == .under)
        // 75% in 2.5 h: the rest lasts 50 minutes.
        let ahead = try #require(pace(75, left: half))
        #expect(ahead.verdict == .ahead)
        #expect(abs(try #require(ahead.runsOutIn) - 3000) < 1)
        #expect(pace(10, left: UsagePace.fiveHours - 60) == nil, "just begun")
        #expect(pace(10, left: -60, rolledOver: true) == nil)
    }
}
