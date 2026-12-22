import SwiftUI

/// A thread in the home list: its icon with its status, the title and how long ago or how long already, and under them what
/// it does now with its badges. Takes the id only, so a list update re-renders just the rows whose thread changed.
struct ThreadRow: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dynamicTypeSize) private var typeSize
    let id: String
    var isFork = false
    /// Its project's name, where threads of several are listed.
    var showsProject = false

    var body: some View {
        if let t = store.state.thread(id) {
            let activity = store.activity(threadId: id).flatMap { t.status == .working && $0.state == .working ? $0 : nil }
            let running = store.runningAgents(threadId: id)
            HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s12) {
                if isFork {
                    Text("↳")
                        .font(CCXFont.monoCode)
                        .foregroundStyle(Color.ccxTextTertiary)
                        .padding(.trailing, -CCXSpace.s4)
                        .accessibilityLabel("Fork")
                }
                ThreadMark(thread: t, activity: activity)
                    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 6 }
                VStack(alignment: .leading, spacing: CCXSpace.s4) {
                    // Beside each other while there is room; the largest text sizes stack them.
                    let line = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: CCXSpace.s4))
                        : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: CCXSpace.s8))
                    line {
                        Text(t.title)
                            .font(.callout.weight(t.unread == nil ? .medium : .bold))
                            .foregroundStyle(t.status == .done && t.unread == nil ? Color.ccxTextSecondary : Color.ccxTextPrimary)
                            .lineLimit(2)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        RowTime(thread: t, activity: activity)
                    }
                    line {
                        caption(t, activity: activity, subagents: running.count { $0.kind == .subagent })
                            .font(CCXFont.row)
                            .foregroundStyle(Color.ccxTextTertiary)
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .accessibilityIdentifier(activity == nil ? "thread.caption" : "thread.activity")
                        let pullRequests = store.state.pullRequests(id)
                        if t.ports?.isEmpty == false || !running.isEmpty || !pullRequests.isEmpty {
                            badges(t, running: running.count, pullRequests: pullRequests)
                        }
                    }
                }
            }
            .padding(.vertical, CCXSpace.s10)
            // In the margin, so that nothing moves when it is read.
            .overlay(alignment: .topLeading) {
                if t.unread != nil {
                    Circle().fill(Color.ccxAccentDefault)
                        .frame(width: Metrics.unreadDot, height: Metrics.unreadDot)
                        .offset(x: -(Metrics.unreadDot + CCXSpace.s4), y: CCXSpace.s10 + (Metrics.threadIcon - Metrics.unreadDot) / 2)
                        .accessibilityElement()
                        .accessibilityLabel("Unread")
                }
            }
        }
    }

    private func badges(_ t: CcxThread, running: Int, pullRequests: [PullRequest]) -> some View {
        HStack(spacing: CCXSpace.s8) {
            PullRequestBadge(pullRequests: pullRequests, style: .plain)
            if let ports = t.ports, let port = ports.first {
                HStack(spacing: 3) {
                    PortChip(port: port, compact: true)
                        .accessibilityIdentifier("thread.port.\(port)")
                    if ports.count > 1 {
                        Text("+\(ports.count - 1)").font(CCXFont.meta.monospacedDigit()).foregroundStyle(Color.ccxTextTertiary)
                    }
                }
            }
            if running > 0 {
                HStack(spacing: 3) {
                    Image(systemName: "diamond").font(.system(size: Metrics.glyphTiny, weight: .bold))
                    Text("\(running)").font(CCXFont.label.monospacedDigit())
                }
                .foregroundStyle(Color.ccxTextSecondary)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(running) running in background")
            }
        }
    }

    /// "storefront · wants Edit": one text, so it truncates at its end.
    private func caption(_ t: CcxThread, activity: ThreadActivity?, subagents: Int) -> Text {
        var out = AttributedString()
        func add(_ text: String, _ color: Color? = nil) {
            if !out.characters.isEmpty { out += AttributedString(" · ") }
            var part = AttributedString(text)
            part.foregroundColor = color
            out += part
        }
        if showsProject, let project = store.state.project(t.projectID) { add(project.name, .ccxTextSecondary) }
        let parent = showsProject ? t.parentThreadID.flatMap(store.state.thread) : nil
        if let activity {
            add("\((activity.glyph ?? "✻").asTextGlyph) \(activity.verb)…")
        } else if let sentence = sentence(t, subagents: subagents) {
            add(sentence.text, sentence.color)
        } else if let parent {
            add("fork of \(parent.title)")
        } else {
            add(t.branch.flatMap { $0.isEmpty ? nil : $0 } ?? t.status.label)
        }
        if t.isUnmanaged { add("read-only") }
        if let hint = store.state.forkedFromHint(t) { add(hint) }
        return Text(out)
    }

    /// What needs saying about its status (patterns §1.2); nil at rest: the branch says more.
    private func sentence(_ t: CcxThread, subagents: Int) -> (text: String, color: Color?)? {
        if ThreadSections.needsYou(t) {
            let wants = ThreadSections.wants(t, permission: store.state.pendingPermission(forThread: t.id))
            return (showsProject ? wants : "Needs input · " + wants, CCXStatus.needsInput.fg)
        }
        switch t.status {
        case .failed: return ("could not start", CCXStatus.failed.fg)
        case .exited:
            // A clean exit is quiet; a non-zero code reads as a failure.
            let code = t.exitCode ?? 0
            return code == 0 ? ("ended", nil) : ("exited with code \(code)", CCXStatus.failed.fg)
        case .dormant: return ("resumes when opened", nil)
        case .idle where t.kind == .terminal: return (t.claudeRunning == true ? "terminal, Claude running" : "terminal", nil)
        case .working where subagents > 0: return (Format.count(subagents, "subagent"), CCXStatus.working.fg)
        default: return t.statusNote.map { ($0, nil) }
        }
    }
}

/// "Working 3m" while a turn runs, "2m" (amber) while it waits for you, else how long ago something happened. By the
/// minute: a list at rest does no work in between.
private struct RowTime: View {
    let thread: CcxThread
    let activity: ThreadActivity?

    var body: some View {
        Group {
            if ThreadSections.needsYou(thread) {
                ago.foregroundStyle(CCXStatus.needsInput.fg)
            } else if thread.status == .working {
                if let start = activity?.startedDate {
                    TimelineView(.aligned(every: 15)) { ctx in
                        let s = ctx.date.timeIntervalSince(start)
                        Text(s < 60 ? "Working" : "Working \(Format.duration(s))")
                    }
                    .foregroundStyle(CCXStatus.working.fg)
                } else {
                    Text("Working").foregroundStyle(CCXStatus.working.fg)
                }
            } else if thread.status == .failed {
                Text("Failed").foregroundStyle(CCXStatus.failed.fg)
            } else {
                ago.foregroundStyle(Color.ccxTextTertiary)
            }
        }
        .font(CCXFont.row.monospacedDigit())
        .fixedSize()
    }

    private var ago: some View {
        TimelineView(.aligned(every: 60)) { ctx in
            // The tick is the last whole minute: what changed since is "now".
            let s = ctx.date.timeIntervalSince(thread.updatedDate)
            Text(s < 60 ? "now" : Format.duration(s))
                .accessibilityLabel(s < 60 ? "now" : Format.duration(s) + " ago")
        }
    }
}

/// A thread's icon with its status around it; VoiceOver says the status, and the icon only when the user picked it.
struct ThreadMark: View {
    @Environment(AppStore.self) private var store
    var thread: CcxThread
    /// The running turn, for the outline that fills with it (`RowActivityLine` shows the seconds).
    var activity: ThreadActivity?

    var body: some View {
        if thread.status == .working {
            TimelineView(.periodic(from: .now, by: 5)) { ctx in tile(.working(progress: progress(at: ctx.date))) }
        } else {
            tile(thread.status.iconState)
        }
    }

    private func tile(_ state: ThreadIconState) -> some View {
        ThreadIconTile(icon: store.state.icon(thread.id) ?? .of(thread), state: state, palette: .phone,
                       size: Metrics.threadIcon, live: !store.isOffline,
                       label: [thread.status.label, thread.pickedIconLabel.map { "icon: \($0)" }].compactMap { $0 }.joined(separator: ", "))
    }

    /// Half at two minutes, as on the Mac.
    private func progress(at date: Date) -> Double? {
        guard let start = activity?.startedDate else { return nil }
        let s = max(0, date.timeIntervalSince(start))
        return s / (s + 120)
    }
}

extension ThreadStatus {
    var iconState: ThreadIconState {
        switch self {
        case .working: .working(progress: nil)
        case .needsInput: .waiting
        case .idle: .idle
        case .exited: .exited
        case .dormant: .dormant
        case .done: .done
        case .failed: .failed
        }
    }
}

extension ThreadIconPalette {
    static let phone = ThreadIconPalette(
        working: CCXStatus.working.dot, workingInk: CCXStatus.working.fg, waiting: CCXStatus.needsInput.dot, waitingInk: Color(white: 0.09),
        failed: Color(.sRGB, red: 0.84, green: 0.247, blue: 0.235), failedInk: .white, done: CCXStatus.done.dot, doneInk: Color(white: 0.07),
        exited: CCXStatus.interrupted.dot, quiet: Color.ccxTextTertiary)
}

/// "Nest Under…": threads of the same project that can hold this one (not itself, not one of its own forks).
struct NestPicker: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let thread: CcxThread

    var body: some View {
        let candidates = ThreadNesting.candidates(for: thread, in: store.state.threads)
        NavigationStack {
            List(candidates, id: \.id) { c in
                Button {
                    Task {
                        if await store.moveThread(thread.id, under: c.id) { dismiss() }
                    }
                } label: {
                    HStack(spacing: CCXSpace.s8) {
                        ThreadMark(thread: c)
                        Text(c.title).foregroundStyle(Color.ccxTextPrimary).lineLimit(1)
                    }
                }
                .listRowBackground(Color.ccxFillHover)
                .disabled(store.isOffline)
                .accessibilityIdentifier("nest.\(c.id)")
            }
            .scrollContentBackground(.hidden)
            .background(Color.ccxSurfaceRaised)
            .overlay {
                if candidates.isEmpty {
                    ContentUnavailableView("Nowhere to nest", systemImage: "arrow.turn.down.right",
                                           description: Text("No other thread in this project can hold it."))
                }
            }
            .navigationTitle("Nest Under")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
        .presentationDetents([.medium, .large])
        .sheetSurface()
    }
}
