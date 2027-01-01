import AppKit
import SwiftUI
import XCTest
@testable import Ccx

/// The usage page: its numbers, when it asks again, and pictures of it (`CCX_TEST_RENDER_DIR` keeps them).
@MainActor
final class UsagePageTests: XCTestCase {
    private let day = 86_400_000
    private var today: Int { Int(Calendar.current.startOfDay(for: .now).timeIntervalSince1970 * 1000) }

    private func summary(scanning: Bool = false, days: Int = 30, unpriced: [String] = []) -> UsageSummary {
        let start = Calendar.current.date(byAdding: .day, value: 1 - days, to: Calendar.current.startOfDay(for: .now))!
        let points: [UsagePoint] = (0..<days).flatMap { i -> [UsagePoint] in
            let at = Int(Calendar.current.date(byAdding: .day, value: i, to: start)!.timeIntervalSince1970 * 1000)
            let claude = Double((i * 37) % 11) * 18, codex = i % 4 == 0 ? 12.0 : 0
            return (i % 5 == 3 ? [] : [UsagePoint(agent: "claude", at: at, cost: claude, tokens: Int(claude * 2_000_000))])
                + (codex > 0 ? [UsagePoint(agent: "codex", at: at, cost: codex, tokens: 20_000_000)] : [])
        }
        return UsageSummary(
            agents: [UsageAgent(agent: "claude", cost: 2_092.2, sessions: 82, tokens: 4_000_000_000), UsageAgent(agent: "codex", cost: 96, sessions: 21, tokens: 160_000_000)],
            bucket: "day", cacheSavings: 9_559.51, costs: UsageKinds(cacheRead: 878.16, cacheWrite: 861.34, input: 41.44, output: 407.26),
            from: Int(start.timeIntervalSince1970 * 1000),
            models: [UsageModel(agent: "claude", cost: 1_239.07, model: "claude-opus-5-5", tokens: 2_340_000_000),
                     UsageModel(agent: "claude", cost: 760.95, model: "claude-opus-5-6", tokens: 1_500_000_000),
                     UsageModel(agent: "codex", cost: 96, model: "gpt-6.3-astra", tokens: 160_000_000)],
            progress: scanning ? 0.4 : nil, range: "30d", scannedAt: scanning ? nil : 1, scanning: scanning, series: points, sessions: 103,
            threads: [UsageThread(cost: 1_500, sessions: 3, threadID: "t1", title: "Move the checkout to the new payment service", tokens: 3_000_000_000),
                      UsageThread(cost: 688.2, sessions: 100, threadID: nil, title: nil, tokens: 1_160_000_000)],
            to: Int(Date.now.timeIntervalSince1970 * 1000), tokens: UsageKinds(cacheRead: 3_990_000_000, cacheWrite: 120_000_000, input: 9_700_000, output: 40_300_000),
            total: UsageAmount(cost: 2_188.2, tokens: 4_160_000_000), unpriced: unpriced)
    }

    private func makeModel(defaults: UserDefaults? = nil, api: FakeAPI = FakeAPI()) -> AppModel {
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        return AppModel(config: config, api: api, defaults: defaults ?? scratchDefaults())
    }

    private func accounts(_ now: Date) -> [UsageAccount] {
        let at = { (hours: Double) in Int((now.timeIntervalSince1970 + hours * 3600) * 1000) }
        return [
            UsageAccount(agent: "claude", checkedAt: at(0), email: "me@example.com", name: nil, plan: "max", problem: nil, windows: [
                UsageWindow(id: "five_hour", label: "Session", lengthMS: 5 * 3_600_000, resetsAt: at(3.97), usedPct: 13),
                UsageWindow(id: "seven_day", label: "Weekly", lengthMS: 7 * day, resetsAt: at(139), usedPct: 62),
                UsageWindow(id: "model:Fable", label: "Fable", lengthMS: 7 * day, resetsAt: nil, usedPct: 1),
            ]),
            UsageAccount(agent: "codex", checkedAt: at(0), email: nil, name: nil, plan: "plus", problem: nil, windows: [
                UsageWindow(id: "primary", label: "Session", lengthMS: 5 * 3_600_000, resetsAt: at(1.2), usedPct: 54),
            ]),
            UsageAccount(agent: "codex", checkedAt: at(0), email: nil, name: "work", plan: nil, problem: "Codex did not say what is left.", windows: []),
        ]
    }

    func testNumbersReadAsOnesAtAGlance() {
        XCTAssertEqual([0, 999, 1_000, 12_340, 999_999, 30_700_000, 322_400_000, 14_800_000_000].map(UsageFormat.tokens),
                       ["0", "999", "1K", "12.3K", "1M", "30.7M", "322M", "14.8B"])
        XCTAssertEqual(UsageFormat.dollars(7493.871), "$7,493.87")
        XCTAssertEqual([UsageFormat.share(1, of: 3), UsageFormat.share(0.0001, of: 3), UsageFormat.share(0, of: 0)], ["33.3%", "<0.1%", "–"])
        XCTAssertEqual([14_280, 582_000, 720, -5].map(UsageFormat.duration), ["3h 58m", "6d 17h", "12m", "0m"])
        XCTAssertEqual(["max", "default_claude_max_20x"].map(UsageFormat.plan), ["Max", "Claude Max 20x"])
    }

    func testADayWithoutUseIsAZeroInTheChart() {
        let s = summary(days: 10), spots = s.spots(cost: true)
        XCTAssertEqual(spots.count, 20, "every day for every agent")
        XCTAssertEqual(spots.filter { $0.agent == "claude" }.map(\.value)[3], 0)
        XCTAssertEqual(spots.reduce(0) { $0 + $1.value }, s.series.reduce(0) { $0 + $1.cost }, accuracy: 0.01)
    }

    func testItTakesMostOfTheWindow() {
        XCTAssertEqual(UsagePage.size(in: CGSize(width: 1746, height: 1130)), CGSize(width: 1536, height: 1017))
        XCTAssertEqual(UsagePage.size(in: CGSize(width: 700, height: 400)), CGSize(width: 780, height: 460))
    }

    func testTheEvenPaceOfALimit() throws {
        let now = Date.now, session = accounts(now)[0].windows[0]
        XCTAssertEqual(session.leftPct, 87)
        XCTAssertEqual(try XCTUnwrap(session.evenLeftPct(now)), 79.4, accuracy: 0.1)
        XCTAssertNil(accounts(now)[0].windows[2].evenLeftPct(now), "no reset is known")
        XCTAssertNil(session.evenLeftPct(now.addingTimeInterval(6 * 3600)), "it is over")
    }

    func testItAsksAgainWhileTheHistoryIsRead() async {
        let api = FakeAPI(), stats = UsageStats()
        api.usageResults = [summary(scanning: true), summary(scanning: true), summary()]
        await stats.load(api, range: .month, agent: "claude", refresh: true, pause: .milliseconds(1))
        XCTAssertEqual(api.calls.filter { $0.hasPrefix("usage") }, ["usage 30d claude refresh", "usage 30d claude", "usage 30d claude"])
        XCTAssertEqual(stats.summary?.scanning, false)
        XCTAssertFalse(stats.isLoading)
        api.usageResults = []
        await stats.load(api, range: .week, agent: nil)
        XCTAssertNotNil(stats.problem)
        XCTAssertNotNil(stats.summary, "what it had stays")
    }

    func testPictures() async throws {
        let api = FakeAPI(), stats = UsageStats(), now = Date.now
        api.usageResults = [summary(unpriced: ["some-model"])]
        api.limitsResult = UsageLimits(accounts: accounts(now))
        await stats.load(api, range: .month, agent: nil)
        await stats.loadLimits(api)
        try await picture("usage-cost", UsageFigures(stats: stats, cost: true), height: 1000)
        try await picture("usage-tokens", UsageFigures(stats: stats, cost: false), height: 1000)
        try await picture("usage-limits", UsageLimitsList(stats: stats, place: "This Mac", now: now), height: 720)
        let spots = summary(days: 90).spots(cost: true)
        try await picture("usage-pointer", UsagePointer(spots: spots, cost: true, hourly: false, from: 0, to: 500, index: 88).frame(width: 500, height: 230),
                          width: 560, height: 290, pad: 30)
        api.healthResult = HealthInfo(version: "1", capabilities: ["usage"])
        let model = makeModel(api: api)
        try await picture("usage-page", UsagePage().environment(model), width: 1126, height: 738, pad: 0)
        try await picture("usage-details", UsageLimitDetails(account: accounts(now)[0], window: accounts(now)[0].windows[0], place: "This Mac", now: now), width: 300, height: 290, pad: 0)
    }

    private func picture(_ name: String, _ view: some View, width: CGFloat = 940, height: CGFloat, pad: CGFloat = 40) async throws {
        let host = NSHostingView(rootView: view.padding(pad).frame(width: width, height: height, alignment: .top).background(Color.ccxSurfaceBase).environment(\.colorScheme, .dark))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: height), styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        defer { window.close() }
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(120))
        host.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(host.fittingSize.height, 100)
        guard let dir = ProcessInfo.processInfo.environment["CCX_TEST_RENDER_DIR"], let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return }
        host.cacheDisplay(in: host.bounds, to: rep)
        try rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
    }
}
