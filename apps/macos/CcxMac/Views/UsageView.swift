import SwiftUI

/// "▮ 5h 42%  7d 18%" at the foot of the sidebar; a click (or ⌘U) opens the usage page.
struct UsageButton: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        TimelineView(.aligned(every: 30)) { _ in
            let limits = model.store.state.accountLimits(now: .now)
            Button { model.toggleUsage() } label: {
                HStack(spacing: 7) {
                    Image(systemName: "chart.bar").font(.system(size: 11.5, weight: .medium)).foregroundStyle(Color(sbHex: 0x9a9aa3))
                    if let w = limits.fiveHour { figure("5h", w) }
                    if let w = limits.sevenDay { figure("7d", w) }
                }
                .padding(.horizontal, 5)
                .frame(height: 22)
                .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(model.usageOpen ? SB.selFill : .clear))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .fixedSize()
            .help("Usage (⌘U)")
            .accessibilityElement(children: .combine)
            .accessibilityLabel("Usage")
            .accessibilityHint("Shows what was used and what is left of your limits")
            .accessibilityIdentifier("usage-button")
        }
        // A background service from before the page knows only what the statuslines say.
        .popover(isPresented: Binding(get: { model.usageOpen && !model.daemon.supports("usage") }, set: { model.usageOpen = $0 }),
                 arrowEdge: .top) { UsagePanel() }
        .sheet(isPresented: Binding(get: { model.usageOpen && model.daemon.supports("usage") }, set: { model.usageOpen = $0 })) {
            UsagePage()
        }
    }

    private func figure(_ label: String, _ w: LimitWindow) -> some View {
        MeterBar(label: label, pct: w.shownPct, bar: false, help: AccountLimits.help(label == "5h" ? "5-hour limit" : "Weekly limit", w, now: .now))
    }
}

/// The account's 5-hour and weekly limits: used, pace and time to the reset, from what the statuslines report.
struct UsagePanel: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        TimelineView(.aligned(every: 30)) { _ in
            let now = Date.now
            let limits = model.store.state.accountLimits(now: now)
            UsageLimitsView(fiveHour: limits.fiveHour, sevenDay: limits.sevenDay, others: model.store.state.agentLimits(now: now), now: now)
        }
    }
}

struct UsageLimitsView: View {
    var fiveHour: LimitWindow?
    var sevenDay: LimitWindow?
    /// Accounts of other agents, each in a block of its own.
    var others: [AgentLimits] = []
    var now: Date

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Usage").font(.system(size: 13, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
                .accessibilityAddTraits(.isHeader)
            if !others.isEmpty { heading(CodingAgent.claude) }
            if fiveHour == nil, sevenDay == nil {
                Text("No limits reported yet. Claude reports them with its next reply, for sessions signed in with a Claude plan.")
                    .font(.system(size: 12)).foregroundStyle(Chrome.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                UsageLimitRow(name: "5-hour limit", window: fiveHour, length: UsagePace.fiveHours, now: now)
                UsageLimitRow(name: "Weekly limit", window: sevenDay, length: UsagePace.sevenDays, now: now)
                age([fiveHour, sevenDay].compactMap { $0 }, agent: CodingAgent.name(nil))
            }
            ForEach(others) { other in
                Divider()
                heading(other.agent)
                ForEach(other.windows) { UsageLimitRow(name: $0.name, window: $0.limit, length: $0.length, now: now) }
                age(other.windows.map(\.limit), agent: CodingAgent.name(other.agent))
            }
        }
        .padding(16)
        .frame(width: 320, alignment: .leading)
    }

    private func heading(_ agent: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: CodingAgent.symbol(agent)).font(.system(size: agent == CodingAgent.claude ? 11 : 9, weight: .semibold)).frame(width: 14)
            Text(CodingAgent.name(agent)).font(.system(size: 12, weight: .semibold))
        }
        .foregroundStyle(Chrome.textSecondary)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    /// The oldest of them: no figure is newer than this line says.
    @ViewBuilder private func age(_ windows: [LimitWindow], agent: String) -> some View {
        if let oldest = windows.min(by: { $0.updatedAt < $1.updatedAt }) {
            let stale = UsagePace.isStale(oldest, now: now)
            Text(UsagePace.age(oldest, now: now) + (stale ? ". \(agent) reports usage with each reply." : ""))
                .font(.system(size: 11)).foregroundStyle(stale ? Color.ccxMeterWarn : Chrome.textTertiary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

private struct UsageLimitRow: View {
    var name: String
    var window: LimitWindow?
    var length: TimeInterval
    var now: Date

    var body: some View {
        let pace = window.flatMap { UsagePace.of($0, length: length, now: now) }
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(name).font(.system(size: 12.5, weight: .medium)).foregroundStyle(Chrome.textPrimary)
                Spacer()
                if let window {
                    Text("\(Int(window.shownPct.rounded()))% used").font(.system(size: 12.5, weight: .semibold)).monospacedDigit()
                        .foregroundStyle(Chrome.textPrimary)
                } else {
                    Text("Not reported yet").font(.system(size: 12)).foregroundStyle(Chrome.textTertiary)
                }
            }
            if let window {
                PaceBar(pct: window.shownPct, elapsedPct: pace?.elapsedPct)
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    if let sentence = UsagePace.sentence(window, pace) {
                        Text(sentence).foregroundStyle(pace?.verdict == .ahead || window.shownPct >= 100 ? Color.ccxMeterWarn : Chrome.textSecondary)
                    }
                    Spacer(minLength: 0)
                    if let reset = UsagePace.reset(window, now: now) {
                        Text(reset).foregroundStyle(Chrome.textTertiary).help(resetTime(window) ?? "")
                    }
                }
                .font(.system(size: 11.5)).monospacedDigit().lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func resetTime(_ w: LimitWindow) -> String? {
        w.resetsAt?.formatted(.dateTime.weekday(.abbreviated).hour().minute())
    }
}

/// How much is used, with a mark where the clock stands: a bar past the mark is ahead of pace.
private struct PaceBar: View {
    var pct: Double
    var elapsedPct: Double?

    var body: some View {
        let color: Color = pct >= 90 ? .ccxMeterCritical : pct >= 70 ? .ccxMeterWarn : .ccxMeterFill
        GeometryReader { g in
            ZStack(alignment: .leading) {
                Capsule().fill(Color.ccxMeterTrack).frame(height: 6)
                Capsule().fill(color).frame(width: pct > 0 ? max(6, g.size.width * pct / 100) : 0, height: 6)
                if let elapsedPct {
                    RoundedRectangle(cornerRadius: 1).fill(Chrome.textPrimary).frame(width: 2, height: 12)
                        .offset(x: min(g.size.width * elapsedPct / 100, g.size.width - 2))
                        .help("\(Int(elapsedPct.rounded()))% of the time has passed")
                }
            }
            .frame(maxHeight: .infinity)
        }
        .frame(height: 12)
        .accessibilityHidden(true)
    }
}
