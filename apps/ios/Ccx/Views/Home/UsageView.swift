import SwiftUI

/// The account's 5-hour limit as a small ring; opens `AccountUsageSheet`. Not there while no figures are known.
struct UsageButton: View {
    @Environment(AppStore.self) private var store
    let action: () -> Void

    var body: some View {
        TimelineView(.aligned(every: 60)) { ctx in
            let limits = store.state.accountLimits(now: ctx.date)
            let claude = limits.fiveHour ?? limits.sevenDay
            // Another agent's only where Claude's are not known: its button would not be there else.
            let other = claude == nil ? store.state.agentLimits(now: ctx.date).first : nil
            if let w = claude ?? other?.windows.first?.limit {
                Button(action: action) {
                    ZStack {
                        Circle().stroke(Color.ccxMeterTrack, lineWidth: 3)
                        Circle().trim(from: 0, to: w.shownPct / 100)
                            .stroke(Color.meter(w.shownPct), style: StrokeStyle(lineWidth: 3, lineCap: .round))
                            .rotationEffect(.degrees(-90))
                    }
                    .frame(width: CCXSpace.s20, height: CCXSpace.s20)
                }
                .accessibilityLabel("Usage")
                .accessibilityValue("\(other.flatMap { o in o.windows.first.map { "\(CodingAgent.name(o.agent)) \($0.name)" } } ?? (limits.fiveHour == nil ? "Weekly limit" : "5-hour limit")) \(Format.pct(w.shownPct)) used")
                .accessibilityIdentifier("home.usage")
            }
        }
    }
}

/// The 5-hour and weekly limits: how much is used, when they reset, and whether use is ahead of the clock.
struct AccountUsageSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            TimelineView(.aligned(every: 30)) { ctx in
                let limits = store.state.accountLimits(now: ctx.date)
                let others = store.state.agentLimits(now: ctx.date)
                ScrollView {
                    VStack(alignment: .leading, spacing: CCXSpace.s12) {
                        if !others.isEmpty, limits != (nil, nil) { AgentLabel(agent: CodingAgent.claude) }
                        if let w = limits.fiveHour { LimitCard(title: "5-hour limit", window: w, length: UsagePace.fiveHours, now: ctx.date) }
                        if let w = limits.sevenDay { LimitCard(title: "Weekly limit", window: w, length: UsagePace.sevenDays, now: ctx.date) }
                        ForEach(others) { other in
                            AgentLabel(agent: other.agent).padding(.top, limits == (nil, nil) ? 0 : CCXSpace.s12)
                            ForEach(other.windows) { LimitCard(title: $0.name, window: $0.limit, length: $0.length, now: ctx.date) }
                        }
                        if let updated = Self.updated(claude: [limits.fiveHour, limits.sevenDay], others) {
                            Text("The line marks where even use would be. Updated \(Format.ago(updated, now: ctx.date)).")
                                .font(.footnote)
                                .foregroundStyle(Color.ccxTextTertiary)
                                .padding(.horizontal, CCXSpace.s8)
                        } else {
                            ContentUnavailableView("No figures yet", systemImage: "gauge.with.dots.needle.33percent",
                                                   description: Text("Claude reports usage after its next reply."))
                        }
                    }
                    .padding(CCXSpace.s16)
                }
                .opacity(store.isOffline ? CCXOpacity.stale : 1)
            }
            .navigationTitle("Usage")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                        .tint(Color.ccxTextPrimary)
                        .accessibilityIdentifier("usage.close")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .sheetSurface()
    }

    /// When the figures came. Of several accounts the one heard from longest ago: none is older than that.
    private static func updated(claude: [LimitWindow?], _ others: [AgentLimits]) -> Date? {
        let accounts: [[LimitWindow]] = [claude.compactMap(\.self)] + others.map { $0.windows.map(\.limit) }
        return accounts.compactMap { $0.map(\.updatedAt).max() }.min()
    }
}

/// Whose account the cards below are about, where there is more than one.
private struct AgentLabel: View {
    let agent: String

    var body: some View {
        Label(CodingAgent.name(agent), systemImage: CodingAgent.symbol(agent))
            .labelIconToTitleSpacing(CCXSpace.s6)
            .font(.subheadline.weight(.medium))
            .foregroundStyle(Color.ccxTextSecondary)
            .padding(.horizontal, CCXSpace.s8)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("usage.agent.\(agent)")
    }
}

private struct LimitCard: View {
    let title: String
    let window: LimitWindow
    let length: TimeInterval
    let now: Date

    var body: some View {
        let pace = UsagePace.of(window, length: length, now: now)
        VStack(alignment: .leading, spacing: CCXSpace.s10) {
            HStack(alignment: .firstTextBaseline) {
                Text(title).font(.body.weight(.medium)).foregroundStyle(Color.ccxTextPrimary)
                Spacer(minLength: CCXSpace.s8)
                Text("\(Format.pct(window.shownPct)) used").font(.body.monospacedDigit()).foregroundStyle(Color.ccxTextPrimary)
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.ccxMeterTrack)
                    Capsule().fill(Color.meter(window.shownPct))
                        .frame(width: window.shownPct > 0 ? max(8, geo.size.width * window.shownPct / 100) : 0)
                    if let pace {
                        Capsule().fill(Color.ccxTextPrimary)
                            .frame(width: 3, height: 16)
                            .overlay(Capsule().stroke(Color.ccxSurfaceRaised, lineWidth: 2))
                            .offset(x: min(geo.size.width * pace.elapsedPct / 100, geo.size.width - 3))
                    }
                }
                .frame(height: geo.size.height)
            }
            .frame(height: 8)
            .padding(.vertical, CCXSpace.s4)
            HStack(alignment: .firstTextBaseline) {
                if let reset = UsagePace.reset(window, now: now) { Text(reset).foregroundStyle(Color.ccxTextSecondary) }
                Spacer(minLength: CCXSpace.s8)
                if window.shownPct >= 100 {
                    Text("Limit reached").foregroundStyle(CCXStatus.failed.fg)
                } else if let pace {
                    Text(title(pace.verdict)).foregroundStyle(pace.verdict == .ahead ? CCXStatus.needsInput.fg : .ccxTextSecondary)
                }
            }
            .font(.footnote.monospacedDigit())
            if let runsOut = pace?.runsOutIn.map(now.addingTimeInterval), let resets = window.resetsAt {
                Text("At this rate it runs out \(clock(runsOut)), \(AccountLimits.span(resets.timeIntervalSince(runsOut))) before it resets.")
                    .font(.footnote)
                    .foregroundStyle(Color.ccxTextSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(CCXSpace.s16)
        .background(Color.ccxFillHover, in: .rect(cornerRadius: CCXRadius.xl, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("usage.limit")
    }

    private func title(_ verdict: UsagePace.Verdict) -> String {
        switch verdict {
        case .ahead: "Ahead of pace"
        case .on: "On pace"
        case .under: "Under pace"
        }
    }

    /// "at 15:40", "on Thu at 15:40".
    private func clock(_ date: Date) -> String {
        let time = "at " + date.formatted(date: .omitted, time: .shortened)
        return Calendar.current.isDate(date, inSameDayAs: now) ? time : "on \(date.formatted(.dateTime.weekday(.abbreviated))) \(time)"
    }
}

private extension Color {
    static func meter(_ pct: Double) -> Color {
        pct >= CCXMeter.critical ? .ccxMeterCritical : pct >= CCXMeter.warn ? .ccxMeterWarn : .ccxMeterFill
    }
}
