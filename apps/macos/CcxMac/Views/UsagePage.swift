import Charts
import SwiftUI

/// What the agents on this Mac used, and what is left of their limits (⌘U). Laid out after T3 Code's usage page (MIT,
/// THIRD_PARTY_NOTICES.md), from native parts.
struct UsagePage: View {
    enum Tab: String, CaseIterable, Identifiable {
        case cost = "Cost", tokens = "Tokens", limits = "Limits"
        var id: String { rawValue }
    }

    @Environment(AppModel.self) private var model
    @AppStorage("usage.range") private var range = UsageStats.Range.week
    @AppStorage("usage.tab") private var tab = Tab.cost
    @State private var agent: String?
    @State private var stats = UsageStats()
    @State private var refreshes = 0

    /// Most of the window it is over, as large as that is.
    static func size(in window: CGSize?) -> CGSize {
        let window = window ?? CGSize(width: 1280, height: 820)
        return CGSize(width: max(780, (window.width * 0.88).rounded()), height: max(460, (window.height * 0.9).rounded()))
    }

    private struct Asked: Equatable { var range: UsageStats.Range, agent: String?, refreshes: Int }

    var body: some View {
        let size = Self.size(in: model.window?.frame.size)
        VStack(spacing: 0) {
            header
            Divider()
            ScrollView {
                Group {
                    if tab == .limits {
                        UsageLimitsList(stats: stats, agent: agent, place: model.remote?.name ?? Host.current().localizedName ?? "This Mac")
                    } else {
                        UsageFigures(stats: stats, cost: tab == .cost) { thread in
                            model.usageOpen = false
                            model.openRow(thread)
                        }
                    }
                }
                .padding(.horizontal, 44).padding(.vertical, 30)
                .frame(maxWidth: 940)
                .frame(maxWidth: .infinity)
            }
        }
        .frame(width: size.width, height: size.height)
        .background(Color.ccxSurfaceBase)
        .preferredColorScheme(.dark)
        .task(id: Asked(range: range, agent: agent, refreshes: refreshes)) {
            await stats.load(model.api, range: range, agent: agent, refresh: refreshes > 0)
        }
        .task(id: "\(tab == .limits)-\(refreshes)") {
            if tab == .limits { await stats.loadLimits(model.api, refresh: refreshes > 0) }
        }
        .accessibilityIdentifier("usage.page")
    }

    private var header: some View {
        HStack(spacing: 10) {
            Text("Usage").font(.system(size: 14, weight: .semibold)).foregroundStyle(Chrome.textPrimary).fixedSize().accessibilityAddTraits(.isHeader)
            Picker("Agent", selection: $agent) {
                Text("All agents").tag(String?.none)
                ForEach([CodingAgent.claude, CodingAgent.codex], id: \.self) { Text(CodingAgent.product($0)).tag(String?.some($0)) }
            }
            .labelsHidden().fixedSize()
            Spacer(minLength: 8)
            if tab != .limits {
                UsageSegments(name: "Range", choices: UsageStats.Range.allCases, selection: $range) { $0.label }
            }
            UsageSegments(name: "Show", choices: Tab.allCases, selection: $tab) { $0.rawValue }
            BarButton(symbol: "arrow.clockwise", help: "Refresh") { refreshes += 1 }
                .disabled(tab == .limits ? stats.isAskingLimits : stats.isLoading)
            BarButton(symbol: "xmark", help: "Close") { model.usageOpen = false }.keyboardShortcut(.cancelAction)
        }
        .padding(.horizontal, 16).frame(height: 50)
    }
}

private enum UsageLook {
    static func color(_ agent: String) -> Color { agent == CodingAgent.claude ? .ccxChatWorking : Color(white: 0.86) }

    static func heading(_ text: String) -> some View {
        Text(text).font(.system(size: 13, weight: .semibold)).foregroundStyle(Chrome.textPrimary).accessibilityAddTraits(.isHeader)
    }
}

/// A segmented control in grey: the system's fills the chosen one with the accent colour, three times on one page.
private struct UsageSegments<Choice: Hashable>: View {
    let name: String
    let choices: [Choice]
    @Binding var selection: Choice
    let label: (Choice) -> String

    var body: some View {
        HStack(spacing: 2) {
            ForEach(choices, id: \.self) { choice in
                let isOn = choice == selection
                Button { selection = choice } label: {
                    Text(label(choice)).font(.system(size: 12, weight: isOn ? .medium : .regular))
                        .foregroundStyle(isOn ? Chrome.textPrimary : Chrome.textSecondary)
                        .padding(.horizontal, 10).frame(height: 22)
                        .background(isOn ? Color.white.opacity(0.18) : .clear, in: .rect(cornerRadius: 5))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isOn ? .isSelected : [])
            }
        }
        .padding(2)
        .background(Color.white.opacity(0.08), in: .rect(cornerRadius: 7))
        .fixedSize()
        .accessibilityElement(children: .contain).accessibilityLabel(name)
    }
}

// MARK: Cost and tokens

struct UsageFigures: View {
    let stats: UsageStats
    let cost: Bool
    var openThread: (String) -> Void = { _ in }

    var body: some View {
        if let s = stats.summary {
            VStack(alignment: .leading, spacing: 34) {
                if s.scanning {
                    HStack(spacing: 10) {
                        if let progress = s.progress { ProgressView(value: min(1, max(0, progress))).frame(width: 140) }
                        Text(s.scannedAt == nil ? "Reading your history for the first time. The figures still grow." : "Looking for what is new…")
                            .font(.system(size: 12)).foregroundStyle(Chrome.textSecondary)
                    }
                    .accessibilityIdentifier("usage.scanning")
                }
                if let problem = stats.problem { Text(problem).font(.system(size: 12)).foregroundStyle(Color.ccxMeterWarn) }
                if s.sessions == 0 {
                    Text(s.scanning ? "Nothing counted yet." : "Nothing was used in this time.").font(.system(size: 13)).foregroundStyle(Chrome.textSecondary)
                } else {
                    HStack(alignment: .top, spacing: 30) {
                        UsageHeadline(summary: s, cost: cost).frame(width: 270)
                        UsageChart(summary: s, cost: cost)
                    }
                    totals(s)
                    UsageByType(summary: s, cost: cost)
                    UsageBreakdown(summary: s, cost: cost, openThread: openThread)
                    if !s.unpriced.isEmpty {
                        Text("No price is known for \(s.unpriced.formatted()): the tokens count, the cost is missing.")
                            .font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary)
                    }
                }
            }
        } else if let problem = stats.problem {
            Text(problem).font(.system(size: 13)).foregroundStyle(Chrome.textSecondary).frame(maxWidth: .infinity, minHeight: 200)
        } else {
            ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 200)
        }
    }

    private func totals(_ s: UsageSummary) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            UsageLook.heading("Totals")
            HStack(alignment: .top, spacing: 12) {
                total("Processed tokens", UsageFormat.tokens(Double(s.total.tokens)))
                total("Cached input", UsageFormat.tokens(s.tokens.cacheRead))
                total("Cache writes", UsageFormat.tokens(s.tokens.cacheWrite))
                total("Uncached input", UsageFormat.tokens(s.tokens.input))
                total("Output", UsageFormat.tokens(s.tokens.output))
                total("Cache savings", UsageFormat.dollars(s.cacheSavings))
            }
        }
    }

    private func total(_ name: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(name).font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary)
            Text(value).font(.system(size: 16, weight: .medium)).monospacedDigit().foregroundStyle(Chrome.textPrimary)
        }
        .lineLimit(1).minimumScaleFactor(0.8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

private struct UsageHeadline: View {
    let summary: UsageSummary
    let cost: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            VStack(alignment: .leading, spacing: 3) {
                Text(cost ? UsageFormat.dollars(summary.total.cost) : UsageFormat.tokens(Double(summary.total.tokens)))
                    .font(.system(size: 36, weight: .semibold)).monospacedDigit().foregroundStyle(Chrome.textPrimary).lineLimit(1).minimumScaleFactor(0.6)
                Text("\(summary.sessions) session\(summary.sessions == 1 ? "" : "s") · \(cost ? "API estimate" : "tokens")")
                    .font(.system(size: 12)).foregroundStyle(Chrome.textSecondary)
                    .help("What the same tokens cost at the API's list prices. A plan costs what the plan costs.")
            }
            ForEach(summary.agents, id: \.agent) { a in
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 7) {
                        Circle().fill(UsageLook.color(a.agent)).frame(width: 7, height: 7)
                        Text(CodingAgent.product(a.agent)).font(.system(size: 13, weight: .medium)).foregroundStyle(Chrome.textPrimary)
                        Text("\(a.sessions) session\(a.sessions == 1 ? "" : "s")").font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary)
                        Spacer(minLength: 4)
                        Text(cost ? UsageFormat.dollars(a.cost) : UsageFormat.tokens(Double(a.tokens)))
                            .font(.system(size: 13)).monospacedDigit().foregroundStyle(Chrome.textPrimary)
                    }
                    Text(cost ? "\(UsageFormat.share(a.cost, of: summary.total.cost)) of cost · \(UsageFormat.tokens(Double(a.tokens))) tokens"
                        : "\(UsageFormat.share(Double(a.tokens), of: Double(summary.total.tokens))) of tokens · \(UsageFormat.dollars(a.cost))")
                        .font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary).padding(.leading, 14)
                }
                .lineLimit(1)
                .accessibilityElement(children: .combine)
            }
        }
    }
}

private struct UsageChart: View {
    let summary: UsageSummary
    let cost: Bool

    var body: some View {
        let hourly = summary.bucket == "hour"
        VStack(alignment: .leading, spacing: 10) {
            UsageLook.heading((hourly ? "Hourly " : "Daily ") + (cost ? "cost" : "tokens"))
            UsagePlot(spots: summary.spots(cost: cost), cost: cost, hourly: hourly).equatable()
                .frame(height: 230)
                .accessibilityLabel(hourly ? "Use by hour" : "Use by day")
        }
    }
}

/// Drawn once: what follows the pointer lies over it (`UsagePointer`). With the pointer's place in the chart itself all of it was
/// laid out again for every step, also of a scroll that only moves the page under the pointer.
private struct UsagePlot: View, Equatable {
    let spots: [UsageSpot]
    let cost: Bool
    let hourly: Bool

    var body: some View {
        Chart(spots) { s in
            AreaMark(x: .value("Time", s.date), y: .value("Used", s.value), series: .value("Agent", s.agent), stacking: .unstacked)
                .foregroundStyle(UsageLook.color(s.agent).opacity(0.12)).interpolationMethod(.monotone)
            LineMark(x: .value("Time", s.date), y: .value("Used", s.value), series: .value("Agent", s.agent))
                .foregroundStyle(UsageLook.color(s.agent)).interpolationMethod(.monotone).lineStyle(.init(lineWidth: 1.6))
        }
        .chartYAxis {
            AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { v in
                AxisGridLine().foregroundStyle(Color.white.opacity(0.1))
                AxisValueLabel {
                    if let n = v.as(Double.self) { Text(cost ? "$\(UsageFormat.tokens(n))" : UsageFormat.tokens(n)) }
                }
            }
        }
        .chartXAxis {
            AxisMarks(values: .automatic(desiredCount: 5)) { _ in
                AxisValueLabel(format: hourly ? .dateTime.hour() : .dateTime.month(.abbreviated).day())
            }
        }
        .chartOverlay { chart in
            GeometryReader { g in
                if let plot = chart.plotFrame.map({ g[$0] }), let first = spots.first?.date, let last = spots.last?.date,
                   let from = chart.position(forX: first), let to = chart.position(forX: last) {
                    UsagePointer(spots: spots, cost: cost, hourly: hourly, from: from, to: to)
                        .frame(width: plot.width, height: plot.height).offset(x: plot.minX, y: plot.minY)
                }
            }
        }
    }
}

/// A line at the bucket under the pointer, and its figures. `from`, `to`: where the first and the last one are.
struct UsagePointer: View {
    let spots: [UsageSpot]
    let cost: Bool
    let hourly: Bool
    let from: CGFloat
    let to: CGFloat
    @State var index: Int?

    /// Of each agent; they come one agent after the other.
    private var buckets: Int { spots.prefix { $0.agent == spots.first?.agent }.count }

    var body: some View {
        let last = buckets - 1
        GeometryReader { g in
            ZStack(alignment: .topLeading) {
                Color.clear.contentShape(Rectangle()).onContinuousHover { phase in
                    guard case .active(let p) = phase, last > 0, to > from else { return show(nil) }
                    show(min(last, max(0, Int(((p.x - from) / (to - from) * CGFloat(last)).rounded()))))
                }
                if let index, index <= last, last > 0 {
                    let x = from + (to - from) * CGFloat(index) / CGFloat(last)
                    Rectangle().fill(Color.white.opacity(0.25)).frame(width: 1, height: g.size.height).offset(x: x).allowsHitTesting(false)
                    tip(index).frame(width: 168).offset(x: min(max(0, x - 84), g.size.width - 168), y: 2).allowsHitTesting(false)
                }
            }
        }
    }

    private func show(_ new: Int?) { if index != new { index = new } }

    private func tip(_ i: Int) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(spots[i].date, format: hourly ? .dateTime.weekday(.abbreviated).hour() : .dateTime.weekday(.abbreviated).month(.abbreviated).day())
                .foregroundStyle(Chrome.textSecondary)
            ForEach(Array(stride(from: i, to: spots.count, by: buckets)), id: \.self) { k in
                let s = spots[k]
                HStack(spacing: 6) {
                    Circle().fill(UsageLook.color(s.agent)).frame(width: 6, height: 6)
                    Text(CodingAgent.name(s.agent))
                    Spacer(minLength: 10)
                    Text(cost ? UsageFormat.dollars(s.value) : UsageFormat.tokens(s.value)).monospacedDigit()
                }
                .foregroundStyle(Chrome.textPrimary)
            }
        }
        .font(.system(size: 11)).lineLimit(1)
        .padding(8)
        .background(Color(white: 0.13), in: .rect(cornerRadius: 7))
        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Color.white.opacity(0.12)))
    }
}

private struct UsageByType: View {
    let summary: UsageSummary
    let cost: Bool

    var body: some View {
        let k = cost ? summary.costs : summary.tokens
        let parts: [(String, Double, Double)] = [("Input", k.input, 0.55), ("Cache read", k.cacheRead, 0.28), ("Cache write", k.cacheWrite, 0.68), ("Output", k.output, 0.95)]
        let all = parts.reduce(0) { $0 + $1.1 }
        VStack(alignment: .leading, spacing: 12) {
            UsageLook.heading(cost ? "Cost by type" : "Tokens by type")
            GeometryReader { g in
                HStack(spacing: 2) {
                    ForEach(parts.filter { $0.1 > 0 }, id: \.0) { part in
                        RoundedRectangle(cornerRadius: 3).fill(Color(white: part.2)).frame(width: max(3, (g.size.width - 6) * part.1 / max(all, .leastNonzeroMagnitude)))
                    }
                }
            }
            .frame(maxWidth: 520).frame(height: 9).clipped().accessibilityHidden(true)
            HStack(spacing: 18) {
                ForEach(parts, id: \.0) { part in
                    HStack(spacing: 6) {
                        RoundedRectangle(cornerRadius: 2).fill(Color(white: part.2)).frame(width: 8, height: 8)
                        Text(part.0).foregroundStyle(Chrome.textSecondary)
                        Text(cost ? UsageFormat.dollars(part.1) : UsageFormat.tokens(part.1)).monospacedDigit().foregroundStyle(Chrome.textPrimary)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            .font(.system(size: 12))
        }
    }
}

/// The same figures by model, thread or day, the most used first (days: the newest).
private struct UsageBreakdown: View {
    enum By: String, CaseIterable, Identifiable {
        case model = "Model", thread = "Thread", day = "Day"
        var id: String { rawValue }
    }

    struct Row: Identifiable {
        var id: String
        var name: String
        var agent: String?
        var thread: String?
        var cost: Double
        var tokens: Double
    }

    let summary: UsageSummary
    let cost: Bool
    let openThread: (String) -> Void
    @AppStorage("usage.by") private var by = By.model
    @State private var showsAll = false
    private static let few = 12

    var body: some View {
        let rows = Self.rows(summary, by: by, cost: cost)
        let all = cost ? summary.total.cost : Double(summary.total.tokens)
        let most = rows.map { cost ? $0.cost : $0.tokens }.max() ?? 0
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                UsageLook.heading("Breakdown")
                Spacer()
                UsageSegments(name: "Breakdown by", choices: By.allCases, selection: $by) { $0 == .day && summary.bucket == "hour" ? "Hour" : $0.rawValue }
            }
            VStack(spacing: 0) {
                line(Text("#"), Text(by.rawValue), "Cost", "Share", "Tokens").foregroundStyle(Chrome.textSecondary).padding(.vertical, 7)
                Divider()
                ForEach(Array(rows.prefix(showsAll ? rows.count : Self.few).enumerated()), id: \.element.id) { i, r in
                    let value = cost ? r.cost : r.tokens
                    line(Text("\(i + 1)").foregroundStyle(Chrome.textTertiary), name(r, part: most > 0 ? value / most : 0), UsageFormat.dollars(r.cost),
                         UsageFormat.share(value, of: all), UsageFormat.tokens(r.tokens))
                        .foregroundStyle(Chrome.textPrimary).padding(.vertical, 9)
                        .accessibilityElement(children: .combine)
                    Divider()
                }
            }
            .font(.system(size: 12.5))
            if rows.count > Self.few {
                Button(showsAll ? "Show fewer" : "Show all \(rows.count)") { showsAll.toggle() }.buttonStyle(.plain)
                    .font(.system(size: 12)).foregroundStyle(Color.ccxTextLink)
            }
        }
        .onChange(of: by) { showsAll = false }
    }

    private func line(_ n: some View, _ name: some View, _ cost: String, _ share: String, _ tokens: String) -> some View {
        HStack(spacing: 14) {
            n.frame(width: 22, alignment: .trailing)
            name.frame(maxWidth: .infinity, alignment: .leading)
            Group {
                Text(cost).frame(width: 90, alignment: .trailing)
                Text(share).frame(width: 56, alignment: .trailing)
                Text(tokens).frame(width: 64, alignment: .trailing)
            }
            .monospacedDigit()
        }
    }

    private func name(_ r: Row, part: Double) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            if let id = r.thread {
                Button { openThread(id) } label: { Text(r.name).lineLimit(1).truncationMode(.tail) }.buttonStyle(.plain).foregroundStyle(Color.ccxTextLink)
                    .help("Go to this thread")
            } else {
                HStack(spacing: 7) {
                    if let agent = r.agent { Circle().fill(UsageLook.color(agent)).frame(width: 6, height: 6) }
                    Text(r.name).lineLimit(1)
                }
            }
            Capsule().fill(UsageLook.color(r.agent ?? CodingAgent.claude)).frame(maxWidth: 260).frame(height: 2)
                .scaleEffect(x: max(0.01, min(1, part)), anchor: .leading).accessibilityHidden(true)
        }
    }

    static func rows(_ s: UsageSummary, by: By, cost: Bool) -> [Row] {
        var rows: [Row]
        switch by {
        case .model:
            rows = s.models.map { Row(id: "\($0.agent)-\($0.model)", name: $0.model, agent: $0.agent, cost: $0.cost, tokens: Double($0.tokens)) }
        case .thread:
            rows = s.threads.map { Row(id: $0.threadID ?? "-", name: $0.title ?? "Outside \(Brand.name)", thread: $0.threadID, cost: $0.cost, tokens: Double($0.tokens)) }
        case .day:
            return days(s)
        }
        if !cost { rows.sort { $0.tokens > $1.tokens } }
        return rows
    }

    /// The newest first.
    private static func days(_ s: UsageSummary) -> [Row] {
        let day: Date.FormatStyle = .dateTime.weekday(.abbreviated)
        let format = s.bucket == "hour" ? day.hour() : day.month(.abbreviated).day()
        var rows: [Row] = []
        // Oldest first, and the agents of one bucket next to each other.
        for p in s.series {
            if rows.last?.id == "\(p.at)" {
                rows[rows.count - 1].cost += p.cost
                rows[rows.count - 1].tokens += Double(p.tokens)
            } else {
                let at = Date(timeIntervalSince1970: Double(p.at) / 1000)
                rows.append(Row(id: "\(p.at)", name: at.formatted(format), cost: p.cost, tokens: Double(p.tokens)))
            }
        }
        return rows.reversed()
    }
}

// MARK: Limits

struct UsageLimitsList: View {
    let stats: UsageStats
    var agent: String?
    /// The Mac the accounts are signed in on.
    var place: String
    var now: Date?

    var body: some View {
        if let accounts = stats.accounts?.filter({ agent == nil || $0.agent == agent }) {
            TimelineView(.aligned(every: 30)) { ctx in
                VStack(alignment: .leading, spacing: 30) {
                    if accounts.isEmpty { Text("No agent on this Mac is signed in.").foregroundStyle(Chrome.textSecondary) }
                    ForEach(accounts, id: \.key) { a in
                        VStack(alignment: .leading, spacing: 12) {
                            HStack(spacing: 8) {
                                Image(systemName: CodingAgent.symbol(a.agent)).font(.system(size: a.agent == CodingAgent.claude ? 13 : 10, weight: .semibold))
                                    .foregroundStyle(UsageLook.color(a.agent)).frame(width: 18)
                                Text(a.heading).font(.system(size: 14, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
                            }
                            .accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
                            if let problem = a.problem { Text(problem).font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary) }
                            ForEach(a.windows, id: \.id) { UsageLimitCard(account: a, window: $0, place: place, now: now ?? ctx.date) }
                        }
                    }
                }
                .font(.system(size: 13))
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        } else if let problem = stats.limitsProblem {
            Text(problem).font(.system(size: 13)).foregroundStyle(Chrome.textSecondary).frame(maxWidth: .infinity, minHeight: 200)
        } else {
            VStack(spacing: 10) {
                ProgressView().controlSize(.small)
                Text("Asking Claude Code and Codex…").font(.system(size: 12)).foregroundStyle(Chrome.textTertiary)
            }
            .frame(maxWidth: .infinity, minHeight: 200)
        }
    }
}

extension UsageAccount {
    var key: String { "\(agent)-\(name ?? "")" }
    var heading: String { CodingAgent.name(agent) + (name.map { " · \($0)" } ?? "") }
}

/// What is left, large; a bar of it with a mark where an even use would stand; the details under the pointer.
private struct UsageLimitCard: View {
    let account: UsageAccount
    let window: UsageWindow
    let place: String
    let now: Date
    @State private var shows = false
    @State private var waiting: Task<Void, Never>?

    /// Opens when the pointer rests on it, not when a scroll moves it past; stays while the pointer goes over to the
    /// details, where the email is.
    private func point(_ over: Bool) {
        waiting?.cancel()
        guard over != shows else { return }
        waiting = Task {
            try? await Task.sleep(for: .milliseconds(250))
            if !Task.isCancelled { shows = over }
        }
    }

    var body: some View {
        let even = window.evenLeftPct(now)
        HStack(spacing: 24) {
            VStack(alignment: .leading, spacing: 4) {
                Text(window.label).font(.system(size: 13, weight: .medium)).foregroundStyle(Chrome.textPrimary)
                HStack(alignment: .firstTextBaseline, spacing: 7) {
                    Text("\(Int(window.leftPct.rounded()))%").font(.system(size: 28, weight: .semibold)).monospacedDigit().foregroundStyle(Chrome.textPrimary)
                    Text("left").font(.system(size: 13)).foregroundStyle(Chrome.textSecondary)
                    if let even { pace(fast: window.leftPct < even) }
                }
            }
            .frame(width: 170, alignment: .leading)
            bar(even)
                .onHover { point($0) }
                .onTapGesture { shows = true }
                .popover(isPresented: $shows, arrowEdge: .bottom) {
                    UsageLimitDetails(account: account, window: window, place: place, now: now).onHover { point($0) }
                }
        }
        .padding(.horizontal, 18).padding(.vertical, 14)
        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(Color.white.opacity(0.13)))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("usage.limit")
    }

    private func pace(fast: Bool) -> some View {
        Image(systemName: fast ? "chart.line.uptrend.xyaxis" : "chart.line.downtrend.xyaxis").font(.system(size: 11))
            .foregroundStyle(fast ? Color.ccxMeterWarn : Chrome.textSecondary)
            .help(fast ? "Used faster than the time passes" : "Used slower than the time passes")
            .accessibilityLabel(fast ? "ahead of an even pace" : "behind an even pace")
    }

    private func bar(_ even: Double?) -> some View {
        let color = UsageLook.color(account.agent)
        return GeometryReader { g in
            let w = g.size.width, left = w * window.leftPct / 100
            ZStack(alignment: .leading) {
                Hatch().stroke(color.opacity(0.28), lineWidth: 1)
                Rectangle().fill(Color.ccxSurfaceBase).frame(width: left)
                Rectangle().fill(color.opacity(0.36)).frame(width: left)
                if let even { mark.offset(x: min(max(0, w * even / 100 - 3), w - 6)) }
                // In the half the mark is not in.
                if let reset = window.resetsIn(now) {
                    resetLabel(reset).padding(.horizontal, 7).frame(maxWidth: .infinity, alignment: (even ?? 0) > 50 ? .leading : .trailing)
                }
            }
            .clipShape(.rect(cornerRadius: 6))
        }
        .frame(height: 34)
        .contentShape(Rectangle())
    }

    private var mark: some View {
        Rectangle().fill(Color.ccxSurfaceBase).frame(width: 6)
            .overlay { Capsule().fill(Color.white).frame(width: 2).padding(.vertical, 2) }
    }

    private func resetLabel(_ seconds: TimeInterval) -> some View {
        Label(UsageFormat.duration(seconds), systemImage: "arrow.clockwise").labelStyle(.titleAndIcon)
            .font(.system(size: 11)).monospacedDigit().foregroundStyle(Chrome.textPrimary)
            .padding(.horizontal, 6).padding(.vertical, 3)
            .background(Color.ccxSurfaceBase.opacity(0.85), in: .rect(cornerRadius: 4))
    }
}

/// What is used up.
private struct Hatch: Shape {
    func path(in r: CGRect) -> Path {
        Path { p in
            for x in stride(from: -r.height, through: r.width, by: 6) {
                p.move(to: CGPoint(x: x, y: r.maxY))
                p.addLine(to: CGPoint(x: x + r.height, y: r.minY))
            }
        }
    }
}

struct UsageLimitDetails: View {
    let account: UsageAccount
    let window: UsageWindow
    let place: String
    let now: Date
    @State private var showsEmail = false

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            VStack(alignment: .leading, spacing: 4) {
                Text(account.heading).font(.system(size: 13, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
                if let email = account.email {
                    // Blurred until asked for: this is what ends up in a screenshot.
                    Text(showsEmail ? email : String(repeating: "•", count: 18)).foregroundStyle(Chrome.textSecondary).blur(radius: showsEmail ? 0 : 4)
                        .contentShape(Rectangle()).onTapGesture { showsEmail.toggle() }
                        .help(showsEmail ? "Click to hide email" : "Click to reveal email")
                        .accessibilityLabel(showsEmail ? email : "Email, hidden").accessibilityAddTraits(.isButton)
                }
            }
            Divider()
            if let plan = account.plan { row("Plan", UsageFormat.plan(plan)) }
            row("Signed in", place)
            Divider()
            row("Left", "\(Int(window.leftPct.rounded()))%")
            if let at = window.resetsAt, let left = window.resetsIn(now) {
                let date = Date(timeIntervalSince1970: Double(at) / 1000)
                row("Resets", date.formatted(left > 20 * 3600 ? .dateTime.weekday(.abbreviated).hour().minute() : .dateTime.hour().minute()) + " · in \(UsageFormat.duration(left))")
            }
            if let even = window.evenLeftPct(now) { row("Even pace", "\(Int(even.rounded()))% left by now") }
            row("Checked", Date(timeIntervalSince1970: Double(account.checkedAt) / 1000).formatted(.dateTime.hour().minute()))
        }
        .font(.system(size: 12))
        .padding(15)
        .frame(width: 300, alignment: .leading)
    }

    private func row(_ name: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(name).foregroundStyle(Chrome.textSecondary).frame(width: 82, alignment: .leading)
            Text(value).monospacedDigit().foregroundStyle(Chrome.textPrimary)
        }
        .accessibilityElement(children: .combine)
    }
}
