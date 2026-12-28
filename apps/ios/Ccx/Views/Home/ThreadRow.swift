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
                ThreadMark(thread: t)
                    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 6 }
                VStack(alignment: .leading, spacing: CCXSpace.s4) {
                    // Beside each other while there is room; the largest text sizes stack them.
                    let line = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: CCXSpace.s4))
                        : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: CCXSpace.s8))
                    line {
                        Text(t.title)
                            .font(.callout.weight(t.unread == nil ? .medium : .semibold))
                            .foregroundStyle(t.status == .done && t.unread == nil ? Color.ccxTextSecondary : Color.ccxTextPrimary)
                            .lineLimit(2)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if let agent = t.otherAgent {
                            // Beside the time, where a long title does not push it out of sight.
                            HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s6) {
                                AgentMark(agent: agent)
                                RowTime(thread: t, activity: activity)
                            }
                        } else {
                            RowTime(thread: t, activity: activity)
                        }
                    }
                    if ThreadSections.needsYou(t), let asked = ThreadRequest(t, permission: store.state.pendingPermission(forThread: id)) {
                        RequestPreview(asked: asked)
                    }
                    let pullRequests = store.state.pullRequests(id)
                    let said = caption(t, activity: activity, subagents: running.count { $0.kind == .subagent })
                    let badged = t.ports?.isEmpty == false || !running.isEmpty || !pullRequests.isEmpty
                    if said != nil || badged {
                        line {
                            if t.status == .working, !ThreadSections.needsYou(t), !store.isOffline {
                                WorkingMark(agent: t.otherAgent, size: 13)
                                    .padding(.trailing, -CCXSpace.s2)
                                    .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1.5 }
                            }
                            Text(said ?? "")
                                .font(.footnote)
                                .foregroundStyle(Color.ccxTextTertiary)
                                .lineLimit(1)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .accessibilityIdentifier(activity == nil ? "thread.caption" : "thread.activity")
                            if badged { badges(t, running: running, pullRequests: pullRequests) }
                        }
                    }
                }
            }
            .padding(.vertical, CCXSpace.s10)
            .frame(minHeight: Metrics.minTap, alignment: .top)
            // In the margin, so that nothing moves when it is read.
            .overlay(alignment: .topLeading) {
                if t.unread != nil {
                    Circle().fill(Color.ccxTextPrimary)
                        .frame(width: Metrics.unreadDot, height: Metrics.unreadDot)
                        .offset(x: -(Metrics.unreadDot + CCXSpace.s4), y: CCXSpace.s10 + (Metrics.threadIcon - Metrics.unreadDot) / 2)
                        .accessibilityElement()
                        .accessibilityLabel("Unread")
                }
            }
        }
    }

    private func badges(_ t: CcxThread, running: [Agent], pullRequests: [PullRequest]) -> some View {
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
            let shells = running.count { $0.kind == .shell }
            if running.count > shells { count(running.count - shells, "agent", "person.2.fill", CCXStatus.working.fg) }
            if shells > 0 { count(shells, "shell", "apple.terminal", .ccxTextTertiary) }
        }
    }

    /// What runs in the background: agents, and quieter the commands (often a dev server that runs all day).
    private func count(_ n: Int, _ word: String, _ symbol: String, _ color: Color) -> some View {
        HStack(spacing: 3) {
            Image(systemName: symbol).font(.system(size: Metrics.glyphSmall, weight: .medium))
            Text("\(n)").font(CCXFont.label.monospacedDigit())
        }
        .foregroundStyle(color)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(Format.count(n, word)) running in background")
    }

    /// "storefront · wants Edit": one text, so it truncates at its end. Nil: nothing worth saying, the time is beside the title.
    private func caption(_ t: CcxThread, activity: ThreadActivity?, subagents: Int) -> AttributedString? {
        var out = AttributedString()
        func add(_ text: String, _ color: Color? = nil) {
            if !out.characters.isEmpty { out += AttributedString(" · ") }
            var part = AttributedString(text)
            part.foregroundColor = color
            out += part
        }
        if showsProject, let project = store.state.project(t.projectID) { add(project.name) }
        let parent = showsProject ? t.parentThreadID.flatMap(store.state.thread) : nil
        if let activity {
            add("\(activity.verb)…", .ccxTextSecondary)
        } else if let sentence = sentence(t, subagents: subagents) {
            add(sentence.text, sentence.color)
        } else if t.status == .working {
            add("Working…", .ccxTextSecondary)
        } else if let parent {
            add("fork of \(parent.title)")
        } else if let branch = t.branch, !branch.isEmpty {
            add(branch)
        }
        if t.isUnmanaged { add("read-only") }
        if let hint = store.state.forkedFromHint(t) { add(hint) }
        return out.characters.isEmpty ? nil : out
    }

    /// The last line of a reply nobody read yet, of a thread at rest.
    static func news(_ t: CcxThread) -> String? {
        guard [.idle, .done, .dormant].contains(t.status), let text = t.unread?.text, !text.isEmpty else { return nil }
        return t.unread?.failed == true ? ChatError.notice(text, agent: t.agentName) : text
    }

    /// What needs saying about its status (patterns §1.2); nil at rest: the branch says more.
    private func sentence(_ t: CcxThread, subagents: Int) -> (text: String, color: Color?)? {
        if ThreadSections.needsYou(t) {
            let wants = ThreadSections.wants(t, permission: store.state.pendingPermission(forThread: t.id))
            return (showsProject ? wants : "Needs input · " + wants, showsProject ? nil : CCXStatus.needsInput.fg)
        }
        // Before a note, which can be from long ago.
        if let news = Self.news(t) { return (news, .ccxTextSecondary) }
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

/// "3m" of the turn that runs, else how long ago something happened. By the
/// minute: a list at rest does no work in between.
private struct RowTime: View {
    let thread: CcxThread
    let activity: ThreadActivity?

    var body: some View {
        Group {
            if ThreadSections.needsYou(thread) {
                ago
            } else if thread.status == .working {
                if let start = activity?.startedDate {
                    TimelineView(.aligned(every: 15)) { ctx in
                        let s = ctx.date.timeIntervalSince(start)
                        Text(s < 60 ? "<1m" : Format.duration(s))
                            .accessibilityLabel(s < 60 ? "just started" : "for \(Format.duration(s))")
                    }
                }
            } else if thread.status == .failed {
                Text("Failed").foregroundStyle(CCXStatus.failed.fg)
            } else {
                ago
            }
        }
        .font(.footnote.monospacedDigit())
        .foregroundStyle(Color.ccxTextTertiary)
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

/// A thread's icon on a tile: tinted at rest, solid amber when something is wanted of you, and one whose outline fills as the turn runs while
/// Claude works (as in the Mac's sidebar). VoiceOver says the status, and the icon only when the user picked it.
struct ThreadMark: View {
    @Environment(AppStore.self) private var store
    var thread: CcxThread

    var body: some View {
        let icon = store.state.icon(thread.id) ?? .of(thread)
        Group {
            if thread.status == .working, !ThreadSections.needsYou(thread) {
                TimelineView(.aligned(every: 15)) { ctx in
                    ThreadIconTile(icon: icon, state: .working(progress: progress(at: ctx.date)), palette: .phone, size: Metrics.threadIcon)
                }
                .shadow(color: CCXStatus.working.dot.opacity(0.45), radius: 9)
            } else {
                let shape = RoundedRectangle(cornerRadius: Metrics.threadIcon * 0.3, style: .continuous)
                ThreadIconView(icon: icon, size: 17, box: Metrics.threadIcon, color: solid == nil ? icon.tint : Color.ccxSurfaceBase)
                    .background { if let solid { shape.fill(solid.gradient) } else { shape.fill(icon.tint.opacity(0.15)) } }
                    .opacity(rests ? 0.6 : 1)
            }
        }
        .opacity(store.isOffline ? 0.55 : 1)
        .accessibilityElement(children: .ignore)
        .accessibilityHidden(false)
        .accessibilityLabel([thread.status.label, thread.pickedIconLabel.map { "icon: \($0)" }].compactMap { $0 }.joined(separator: ", "))
    }

    /// Half of the outline at two minutes.
    private func progress(at date: Date) -> Double? {
        guard let activity = store.activity(threadId: thread.id), activity.state == .working, let start = activity.startedDate else { return nil }
        let elapsed = max(0, date.timeIntervalSince(start))
        return elapsed / (elapsed + 120)
    }

    /// Filled when it wants something of you; else the tile has the icon's own quiet tint.
    private var solid: Color? {
        if ThreadSections.needsYou(thread) { return CCXStatus.needsInput.dot }
        return thread.status == .failed ? CCXStatus.failed.dot : nil
    }

    private var rests: Bool { [.done, .exited, .dormant].contains(thread.status) && !ThreadSections.needsYou(thread) }
}

private extension ThreadIconPalette {
    /// Claude's terracotta, like the mark that turns beside it.
    static let phone = ThreadIconPalette(
        working: CCXStatus.working.dot, workingInk: CCXStatus.working.fg, waiting: CCXStatus.needsInput.dot, waitingInk: .ccxSurfaceBase,
        failed: CCXStatus.failed.dot, failedInk: .ccxSurfaceBase, done: .ccxTextTertiary, doneInk: .ccxSurfaceBase,
        exited: .ccxTextTertiary, quiet: .ccxTextTertiary)
}

/// What a waiting thread asks, short enough for its row.
struct ThreadRequest: Equatable {
    var text: String
    var isCode = false
    var diff: LineDiff?

    init?(_ t: CcxThread, permission: PermissionRequest?) {
        if t.awaitingTrust == true {
            guard let folder = t.workingDirectory else { return nil }
            (text, isCode) = (Format.shortPath(folder), true)
        } else if let permission {
            if let question = ClaudeQuestion.all(toolName: permission.toolName, input: permission.input).first {
                text = question.text
            } else if permission.toolName == "ExitPlanMode" {
                guard let plan = ToolSummary.approvalDetail(toolName: permission.toolName, input: permission.input),
                      let first = ToolSummary.firstSentence(plan) else { return nil }
                text = first
            } else {
                let detail = ToolSummary.approvalDetail(toolName: permission.toolName, input: permission.input)
                    ?? permission.summary ?? ToolSummary.summary(toolName: permission.toolName, input: permission.input)
                let start = String(detail.prefix(200)).split(whereSeparator: \.isNewline).joined(separator: " ")
                guard !start.isEmpty else { return nil }
                let isFile = permission.input["file_path"] != nil
                text = isFile ? (start as NSString).lastPathComponent : start
                isCode = true
                if isFile { diff = LineDiff(toolName: permission.toolName, input: permission.input) }
            }
        } else {
            return nil
        }
    }
}

private struct RequestPreview: View {
    let asked: ThreadRequest

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s8) {
            Text(asked.text)
                .font(asked.isCode ? .system(.footnote, design: .monospaced) : .subheadline)
                .foregroundStyle(Color.ccxTextSecondary)
                .lineLimit(2)
                .multilineTextAlignment(.leading)
            if let diff = asked.diff { DiffCounts(diff: diff) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("thread.request")
    }
}

/// "Nest Under…": threads of the same project that can hold this one (not itself, not one of its own forks).
struct NestPicker: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let thread: CcxThread
    /// The thread tapped, until the Mac has moved this one under it.
    @State private var moving: String?

    var body: some View {
        let candidates = ThreadNesting.candidates(for: thread, in: store.state.threads)
        NavigationStack {
            List(candidates, id: \.id) { c in
                Button {
                    moving = c.id
                    Task {
                        if await store.moveThread(thread.id, under: c.id) { dismiss() } else { moving = nil }
                    }
                } label: {
                    HStack(spacing: CCXSpace.s8) {
                        ThreadMark(thread: c)
                        Text(c.title).foregroundStyle(Color.ccxTextPrimary).lineLimit(1)
                        if moving == c.id {
                            Spacer()
                            ProgressView()
                        }
                    }
                }
                .listRowBackground(Color.ccxFillHover)
                .disabled(store.isOffline || moving != nil)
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
