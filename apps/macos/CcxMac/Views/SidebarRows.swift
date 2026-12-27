import AppKit
import SwiftUI

// Rows of the sidebar (docs/design/sidebar/b.html). Each draws from its `SidebarRow` value only; anything that needs
// the daemon state (menus, drops) reads it lazily in a closure or a menu view, so a row re-renders only when its
// own value changes.

/// A thread: its icon with the status around it (`ThreadIconTile`), title, "Working 3m" / ago / port / Review. A second
/// line only for what waits ("Bash · pnpm db:migrate") and for a working thread's own branch, and one for what runs in the
/// background ("2 agents · 1 shell", unless Settings has the small count). Hover: "…" for the time.
struct ThreadRow: View {
    @Environment(AppModel.self) private var model
    @Environment(SidebarClock.self) private var clock
    var row: SidebarRow
    var preview: Bool
    var selected: Bool
    var boxed: SidebarBox?
    var lanesFolded = false
    @State private var hover = false
    @State private var dropTarget = false
    /// The background line is out: it waits a moment, so a quick command does not push the rows below down and up again.
    @State private var backgroundOut = false
    @Environment(\.openURL) private var openURL
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let live = model.store.isConnected
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Group {
                    let state = row.isWorking ? .working(progress: progress) : row.glyph.iconState()
                    ThreadIconTile(icon: row.icon, state: state, palette: .mac, size: tileSize, live: live)
                }
                .frame(width: tileSize, height: tileSize)
                .iconPicker(.row(row.id), threadId: row.id, edge: .trailing)
                HStack(spacing: 4) {
                    if row.isFork && !preview {
                        Text("↳").foregroundStyle(SB.faint)
                    }
                    // Middle truncation keeps what tells nested forks apart ("Check our … (fork)").
                    Text(row.title)
                        .foregroundStyle(titleColor)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    if let agent = row.agent { AgentMark(agent: agent) }
                    if row.pinned {
                        Image(systemName: "pin.fill").font(.system(size: 8)).foregroundStyle(SB.faint)
                    }
                    if row.unmanaged {
                        Image(systemName: "eye").font(.system(size: 9)).foregroundStyle(SB.faint).help("Started outside \(Brand.name)")
                    }
                    if row.openElsewhere {
                        Image(systemName: "rectangle.on.rectangle").font(.system(size: 9)).foregroundStyle(SB.waiting)
                            .help("Open in another terminal")
                    }
                }
                .font(.system(size: row.isFork ? 12 : 12.5, weight: row.unread ? .semibold : row.dim ? .regular : .medium))
                .layoutPriority(1)
                Spacer(minLength: 2)
                if !row.lanes.isEmpty && !preview {
                    LanesButton(threadId: row.id, count: row.lanes.count, dirty: row.lanes.count(where: \.dirty), folded: lanesFolded)
                }
                if !preview && below != .branch { PullRequestBadge(pullRequests: row.pullRequests, style: .plain) }
                trailing
            }
            .padding(.leading, 4)
            .padding(.trailing, 6)
            .frame(height: row.isFork && !preview ? 24 : SB.rowHeight)
            if let below { line(belowLine(below)) }
            if hasBackgroundLine, backgroundOut {
                if row.agents.isEmpty {
                    line(BackgroundCount(row: row, spelled: true))
                } else {
                    line(BackgroundCount(row: row, spelled: true, folded: agentsFolded))
                        .contentShape(Rectangle())
                        .onTapGesture { model.toggleAgents(row.id) }
                    if !agentsFolded { agentLines }
                }
            }
        }
        .task(id: hasBackgroundLine) { await unfoldBackground() }
        .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(rowFill))
        // A waiting row shown under its collapsed group (direction C): amber accent so it reads as "needs you".
        .overlay {
            if preview {
                RoundedRectangle(cornerRadius: 5, style: .continuous).strokeBorder(SB.waiting.opacity(0.28), lineWidth: 1)
            }
        }
        .overlay(alignment: .leading) {
            if preview {
                UnevenRoundedRectangle(topLeadingRadius: 5, bottomLeadingRadius: 5, style: .continuous)
                    .fill(SB.waiting).frame(width: 2.5)
            }
        }
        .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).strokeBorder(SB.working, lineWidth: dropTarget ? 1.5 : 0))
        .contentShape(Rectangle())
        .onTapGesture { model.openRow(row.id) }
        .onHover { hover = $0 }
        .contextMenu { ThreadRowMenu(threadId: row.id) }
        .draggable(ThreadDrag.payload(row.id)) {
            HStack(spacing: 6) {
                ThreadIconTile(icon: row.icon, state: row.glyph.iconState(), palette: .mac, size: 18)
                Text(row.title).font(.system(size: 12.5, weight: .medium)).lineLimit(1)
            }
            .padding(.horizontal, 8).padding(.vertical, 5)
            .background(.regularMaterial, in: .rect(cornerRadius: 6))
        }
        // Onto another thread: nest it there (same project, no cycles). A terminal of another project: beside it.
        .dropDestination(for: String.self) { items, _ in
            guard let id = items.first.flatMap(ThreadDrag.threadId) else { return false }
            return model.store.dropThread(id, onRow: row)
        } isTargeted: { dropTarget = $0 }
        .modifier(RowDescription(row: row, preview: preview, asked: hover))
        .accessibilityHint("Opens the thread")
        .accessibilityAddTraits(selected ? [.isSelected, .isButton] : .isButton)
        .accessibilityAction { model.openRow(row.id) }
        .accessibilityAction(named: "Delete") { model.sheet = .deleteThread(row.id) }
        .accessibilityActions {
            if let link = row.pullRequests.first?.link { Button("Open Pull Request") { openURL(link) } }
            if !row.lanes.isEmpty && !preview {
                Button(lanesFolded ? "Show Worktrees" : "Hide Worktrees") { model.toggleLanes(row.id) }
            }
            if hasBackgroundLine, !row.agents.isEmpty {
                Button(agentsFolded ? "Show Agents" : "Hide Agents") { model.toggleAgents(row.id) }
                if !agentsFolded {
                    ForEach(shownAgents) { agent in
                        Button("Open Agent \(agent.label)") { model.openAgent(agent.id, of: row.id) }
                    }
                }
            }
        }
    }

    private var tileSize: CGFloat { row.isFork && !preview ? 18 : 20 }

    private var titleColor: Color {
        if selected || row.unread { return .white }
        if row.dim { return SB.muted }
        return SB.text
    }

    private var rowFill: Color {
        if preview { return SB.waiting.opacity(hover ? 0.12 : 0.07) }
        if selected && (boxed == nil || boxed != .single) && !(boxed == .top && row.depth == 0) { return SB.selFill }
        if hover { return boxed != nil ? Color(sbHex: 0x222226) : SB.hover }
        return .clear
    }

    private enum Below { case waiting, agents, branch }

    private var below: Below? {
        if row.isWaiting { return .waiting }
        guard row.isWorking else { return nil }
        if row.awaitsAgents && model.compactBackground { return .agents }
        return row.ownBranch != nil ? .branch : nil
    }

    private var hasBackgroundLine: Bool {
        !preview && !model.compactBackground && row.runningAgents + row.runningShells > 0
    }

    private var agentsFolded: Bool { model.foldedAgents.contains(row.id) }

    private var shownAgents: ArraySlice<SidebarAgent> {
        row.agents.prefix(model.allAgents.contains(row.id) ? .max : SidebarAgentLines.shown(of: row.agents.count))
    }

    @ViewBuilder private var agentLines: some View {
        let open = selected ? model.store.thread(row.id).flatMap { model.shownAgentId($0) } : nil
        let few = SidebarAgentLines.shown(of: row.agents.count)
        VStack(spacing: 0) {
            ForEach(shownAgents) { agent in
                AgentLine(agent: agent, open: agent.id == open, inset: 4 + tileSize + 6) {
                    model.openAgent(agent.id, of: row.id)
                }
            }
            if few < row.agents.count {
                let all = model.allAgents.contains(row.id)
                Button(all ? "Show fewer" : "+\(row.agents.count - few) more") { model.toggleAllAgents(row.id) }
                    .buttonStyle(.plain)
                    .font(.system(size: 11)).foregroundStyle(SB.faint)
                    .frame(maxWidth: .infinity, minHeight: 18, alignment: .leading)
                    .padding(.leading, 4 + tileSize + 6 + 14)
                    .contentShape(Rectangle())
            }
        }
        .padding(.bottom, 3)
    }

    private func unfoldBackground() async {
        guard hasBackgroundLine else { return backgroundOut = false }
        let age = row.backgroundSince.map { Date().timeIntervalSince1970 - Double($0) / 1000 } ?? 0
        if age < 3 {
            try? await Task.sleep(for: .seconds(3 - max(0, age)))
            guard !Task.isCancelled else { return }
            withAnimation(reduceMotion ? nil : .snappy(duration: 0.2)) { backgroundOut = true }
        } else {
            backgroundOut = true
        }
    }

    private func line(_ content: some View) -> some View {
        content
            .font(.system(size: 11))
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.leading, 4 + tileSize + 6)
            .padding(.trailing, 10)
            .frame(height: 18)
            .padding(.top, -3)
            .padding(.bottom, 2)
    }

    @ViewBuilder private func belowLine(_ kind: Below) -> some View {
        switch kind {
        case .waiting:
            let live = row.live
            Text([live?.verb, live?.detail].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
                .foregroundStyle(SB.waitingLine)
        case .agents:
            Text(row.live?.verb ?? "").foregroundStyle(SB.faint)
        case .branch:
            HStack(spacing: 8) {
                HStack(spacing: 4) {
                    Image(systemName: "arrow.triangle.branch").font(.system(size: 9, weight: .medium))
                    Text(row.ownBranch ?? "").truncationMode(.middle)
                }
                .foregroundStyle(SB.faint)
                PullRequestBadge(pullRequests: row.pullRequests, style: .plain)
            }
        }
    }

    /// Seconds the turn runs, by the sidebar's shared clock.
    private var elapsed: Int? { row.workingSince.map { max(0, Int(clock.now.timeIntervalSince1970) - $0 / 1000) } }

    /// The working outline fills as the turn runs (half at two minutes).
    private var progress: Double {
        guard let elapsed else { return 0.38 }
        return max(0.08, Double(elapsed) / Double(elapsed + 120))
    }

    /// Review, tag, ports, then the time. Hovering turns only the time into ⋯, in the same place: the rest stays under
    /// the pointer and the row keeps its widths (Fork lives in ⋯ and in the right-click menu).
    private var trailing: some View {
        HStack(spacing: 5) {
            if row.isWaiting {
                ReviewButton(agent: CodingAgent.name(row.agent)) { model.showTerminal(row.id) }
            } else if let tag = row.exitTag {
                Text(tag).font(.system(size: 9.5, weight: .heavy)).tracking(0.4)
                    .foregroundStyle(SB.failedText)
                    .padding(.horizontal, 5).frame(height: 16)
                    .background(RoundedRectangle(cornerRadius: 4).fill(SB.failed.opacity(0.16)))
            }
            if !preview, !row.ports.isEmpty { PortChip(ports: row.ports) }
            if model.compactBackground || preview { BackgroundCount(row: row, spelled: false) }
            if !preview {
                ZStack(alignment: .trailing) {
                    time.opacity(hover ? 0 : 1)
                    if hover { more }
                }
                .frame(minWidth: 22, alignment: .trailing)
            }
        }
        .fixedSize()
    }

    private var more: some View {
        Menu {
            ThreadRowMenu(threadId: row.id)
        } label: {
            Image(systemName: "ellipsis").font(.system(size: 11, weight: .semibold)).foregroundStyle(Color(sbHex: 0xa6a6ae))
                .frame(width: 20, height: 20).contentShape(Rectangle())
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("More")
    }

    @ViewBuilder private var time: some View {
        if row.isWorking {
            Text(SidebarTime.working(elapsed)).font(.system(size: 11, weight: .medium)).monospacedDigit()
                .foregroundStyle(SB.workingText)
        } else if row.unread {
            Circle().fill(SB.working).frame(width: 7, height: 7).padding(.trailing, 2).help("Not read yet")
        } else {
            AgoLabel(updatedAt: row.updatedAt)
        }
    }
}

/// "8m": on its own, so a tick of the clock does not draw the row.
struct AgoLabel: View {
    @Environment(SidebarClock.self) private var clock
    var updatedAt: Int

    var body: some View {
        Text(SidebarTime.ago(updatedAt, now: clock.now)).font(SB.mono).foregroundStyle(SB.faint)
    }
}

/// The row's tooltip and VoiceOver label. They name the file or command the turn is at, which changes with every tool call:
/// followed only while someone may get to know it.
private struct RowDescription: ViewModifier {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    var row: SidebarRow
    var preview: Bool
    /// The pointer is on the row.
    var asked: Bool

    func body(content: Content) -> some View {
        let row = row.isWorking && !row.awaitsAgents && (asked || voiceOver) ? row.at(model.store.toolHint(row.id)) : row
        content
            .help([row.title, row.agent.map { "Runs \(CodingAgent.name($0))" }, row.live.map { "\($0.verb) \($0.detail)" }, row.place?.text].compactMap { $0 }.joined(separator: "\n"))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(SidebarA11y.rowLabel(row, preview: preview))
    }
}

/// Amber "Review": opens the thread on its permission / question.
private struct ReviewButton: View {
    var agent: String
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            Text("Review")
                .font(.system(size: 10.5, weight: .bold))
                .fixedSize()
                .foregroundStyle(SB.waitingInk)
                .padding(.horizontal, 7)
                .frame(height: 18)
                .background(RoundedRectangle(cornerRadius: 4, style: .continuous).fill(hover ? Color(sbHex: 0xffb94a) : SB.waiting))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help("Open the request \(agent) is waiting on")
        .accessibilityLabel("Review")
    }
}

extension View {
    /// Buttons that come with the pointer keep their place: showing them moves nothing.
    func shownOnHover(_ hover: Bool) -> some View {
        opacity(hover ? 1 : 0).allowsHitTesting(hover).animation(.easeOut(duration: 0.1), value: hover)
    }
}

private struct RowAction: View {
    var symbol: String
    var help: String
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 10.5, weight: .semibold)).foregroundStyle(Color(sbHex: 0xa6a6ae))
                .frame(width: 20, height: 20)
                .background(RoundedRectangle(cornerRadius: 4).fill(hover ? Color.white.opacity(0.08) : .clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help(help)
    }
}

/// The thread's context menu, built when it opens (reads the store then, not while the row renders).
struct ThreadRowMenu: View {
    @Environment(AppModel.self) private var model
    var threadId: String

    var body: some View {
        if let t = model.store.thread(threadId) { ThreadMenuItems(thread: t, iconPicker: .row(t.id)) }
    }
}

/// "⎇ 3 ●" in a thread's row: the worktrees it made, listed under it. A click folds them to this count and back.
/// The amber dot shows while they are folded: some have uncommitted changes.
private struct LanesButton: View {
    @Environment(AppModel.self) private var model
    var threadId: String
    var count: Int
    var dirty: Int
    var folded: Bool
    @State private var hover = false

    var body: some View {
        Button { model.toggleLanes(threadId) } label: {
            HStack(spacing: 3) {
                Image(systemName: "arrow.triangle.branch").font(.system(size: 9.5, weight: .medium))
                Text("\(count)").font(SB.mono)
                if folded && dirty > 0 { Circle().fill(SB.waiting).frame(width: 5, height: 5) }
            }
            .foregroundStyle(hover ? SB.muted : SB.faint)
            .padding(.horizontal, 4)
            .frame(height: 18)
            .background(RoundedRectangle(cornerRadius: 4).fill(hover ? SB.hover : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .fixedSize()
        .onHover { hover = $0 }
        .accessibilityLabel("Worktrees, \(count), \(folded ? "hidden" : "shown")")
        .help("\(count) worktree\(count == 1 ? "" : "s") of this thread\(dirty > 0 ? ", \(dirty) with uncommitted changes" : "")"
              + "\n\(folded ? "Click to show them" : "Click to hide them")")
    }
}

/// A lane under its thread: repo, branch, dirty dot. Click opens a shell in it.
struct LaneRow: View {
    @Environment(AppModel.self) private var model
    var lane: SidebarLane
    @State private var hover = false

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "arrow.triangle.branch").font(.system(size: 10, weight: .medium)).foregroundStyle(SB.faint)
                .frame(width: 11)
            Text(lane.repo).font(.system(size: 11, weight: .semibold)).foregroundStyle(Color(sbHex: 0xc4c4cc)).lineLimit(1)
                .fixedSize()
            Text(lane.branch).font(SB.mono).foregroundStyle(SB.faint2).lineLimit(1).truncationMode(.tail)
            Spacer(minLength: 2)
            if lane.dirty {
                Text("●").font(.system(size: 8)).foregroundStyle(SB.waiting).help("Uncommitted changes")
                    .padding(.trailing, 6)
            }
        }
        .padding(.leading, 8)
        .frame(height: 21)
        .background(RoundedRectangle(cornerRadius: 4).fill(hover ? Color.white.opacity(0.04) : .clear))
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .onTapGesture { model.openLane(lane.id) }
        .help("\(lane.path)\nClick to open a shell in this lane")
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Lane \(lane.repo), branch \(lane.branch)\(lane.dirty ? ", uncommitted changes" : "")")
        .accessibilityHint("Opens a shell in this lane")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { model.openLane(lane.id) }
        .contextMenu {
            Button("Open Shell in Lane") { model.openLane(lane.id) }
            Button("Reveal in Finder") { model.revealInFinder(lane.path) }.disabled(!model.canRevealInFinder)
            Button("Copy Branch Name") { copy(lane.branch) }
        }
    }
}

/// A lane no thread claimed (workspace projects), under the Worktrees header and indented like a worktree row.
struct FreeLaneRow: View {
    var lane: SidebarLane

    var body: some View {
        LaneRow(lane: lane).padding(.leading, 12)
    }
}

/// "Worktrees 29 ● 18 ───": a plain divider over the worktrees no thread works in while they are shown (the project
/// header's ⎇ button shows and hides them; a click here hides them too).
struct WorktreesHeader: View {
    @Environment(AppModel.self) private var model
    var projectId: String
    var count: Int
    var dirty: Int
    var expanded: Bool

    var body: some View {
        HStack(spacing: 6) {
            Text("Worktrees").font(.system(size: 11.5, weight: .semibold)).foregroundStyle(SB.muted)
            Text("\(count)").font(SB.mono).foregroundStyle(SB.faint)
            if dirty > 0 {
                HStack(spacing: 3) {
                    Text("●").font(.system(size: 7))
                    Text("\(dirty)").font(SB.mono)
                }
                .foregroundStyle(SB.waiting)
                .help("\(dirty) with uncommitted changes")
            }
            LinearGradient(colors: [Color(sbHex: 0x2a2a2e), .clear], startPoint: .leading, endPoint: .trailing)
                .frame(height: 1).frame(maxWidth: .infinity)
        }
        .padding(.leading, 8)
        .padding(.trailing, 6)
        .frame(height: 28)
        .padding(.top, 2)
        .contentShape(Rectangle())
        .onTapGesture { model.toggleWorktrees(projectId) }
        .help(expanded ? "Hide worktrees no thread works in" : "Show worktrees no thread works in")
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Worktrees, \(count)\(dirty > 0 ? ", \(dirty) with changes" : ""), \(expanded ? "expanded" : "collapsed")")
        .accessibilityAddTraits([.isHeader, .isButton])
        .accessibilityAction { model.toggleWorktrees(projectId) }
    }
}

/// A worktree of the repository no thread works in (made by hand or by a tool). A click shows it in the detail with
/// Start Claude / Open Terminal; the hover buttons open one at once. ccx never owns these, so deleting a thread
/// opened here never removes the folder.
struct WorktreeRow: View {
    @Environment(AppModel.self) private var model
    var worktree: SidebarWorktree
    @State private var hover = false

    var body: some View {
        let selected = model.worktreeLanding == worktree.path
        HStack(spacing: 8) {
            Image(systemName: "folder").font(.system(size: 11, weight: .regular)).foregroundStyle(SB.faint).frame(width: 14)
            Text(worktree.name).font(.system(size: 12)).foregroundStyle(SB.muted).lineLimit(1)
            if let b = worktree.branch, WorktreeFolder.name(for: b) != worktree.name {
                Text(b).font(SB.mono).foregroundStyle(SB.faint).lineLimit(1)
            }
            if worktree.dirty {
                Text("●").font(.system(size: 8)).foregroundStyle(SB.waiting).help("Uncommitted changes")
            }
            Spacer(minLength: 0)
            HStack(spacing: 8) {
                RowAction(symbol: "apple.terminal", help: "Open Terminal Here") { open(.terminal) }
                let agent = model.newThreadAgent(worktree.projectId)
                RowAction(symbol: CodingAgent.symbol(agent), help: "Start \(CodingAgent.name(agent)) Here") { open(.claude) }
            }
            .shownOnHover(hover)
        }
        .padding(.horizontal, 6)
        .padding(.leading, 14)
        .frame(height: SB.rowHeight)
        .background(RoundedRectangle(cornerRadius: 5).fill(selected ? SB.boxFill : hover ? SB.hover : .clear))
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .onTapGesture { model.showWorktree(worktree.path, projectId: worktree.projectId) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Worktree \(worktree.name)\(worktree.dirty ? ", uncommitted changes" : "")")
        .accessibilityAddTraits(selected ? [.isSelected, .isButton] : .isButton)
        .accessibilityAction { model.showWorktree(worktree.path, projectId: worktree.projectId) }
        .accessibilityAction(named: "Open Terminal Here") { open(.terminal) }
        .accessibilityAction(named: "Start \(CodingAgent.name(model.newThreadAgent(worktree.projectId))) Here") { open(.claude) }
        .help("\(worktree.path)\n\(worktree.owned ? "Made by \(Brand.name)" : "A worktree made outside \(Brand.name)")")
        .contextMenu {
            Button("Open Terminal Here") { open(.terminal) }
            Button("Start Claude Here") { open(.claude, agent: CodingAgent.claude) }
            ForEach(model.otherAgents, id: \.id) { agent in
                Button("Start \(agent.name) Here") { open(.claude, agent: agent.id) }.disabled(!agent.ready).help(agent.reason ?? "")
            }
            Divider()
            Button("Reveal in Finder") { model.revealInFinder(worktree.path) }.disabled(!model.canRevealInFinder)
            Button("Copy Path") { copy(worktree.path) }
        }
    }

    private func open(_ kind: NewThreadChoice, agent: String? = nil) {
        model.openInWorktree(worktree.path, projectId: worktree.projectId, kind: kind, agent: agent)
    }
}

// MARK: Groups

/// Chevron, coloured chip (drag to reorder, double-click to rename), count, rule; collapsed: ! / ◌ badges; hover: +.
struct GroupHeader: View {
    @Environment(AppModel.self) private var model
    var section: SidebarGroupSection
    var projectId: String
    @State private var hover = false
    @State private var dropTarget = false
    @State private var draft = ""

    var body: some View {
        let g = section.group
        let renaming = model.renamingGroup == g.id
        HStack(spacing: 6) {
            Image(systemName: g.collapsed ? "chevron.right" : "chevron.down")
                .font(.system(size: 8.5, weight: .bold))
                .foregroundStyle(SB.faint)
                .frame(width: 14, height: 14)
                .contentShape(Rectangle())
                .onTapGesture { model.toggleGroup(g.id) }
            if renaming {
                HStack(spacing: 6) {
                    RoundedRectangle(cornerRadius: 2).fill(g.color.base).frame(width: 7, height: 7)
                    CaptureField(captureId: "group-rename", placeholder: "Group name", text: $draft,
                                 font: .systemFont(ofSize: 11.5, weight: .semibold), textColor: NSColor(g.color.text),
                                 selectAll: true, accessibilityId: "group.renameField",
                                 onSubmit: { _ in commit() }, onEscape: { model.renamingGroup = nil },
                                 onFocusLost: { if model.renamingGroup == g.id { commit() } })
                        .frame(width: 140, height: 15)
                }
                .padding(.leading, 7).padding(.trailing, 8).frame(height: 20)
                .background(RoundedRectangle(cornerRadius: 5).fill(g.color.base.opacity(0.22)))
                .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(g.color.base.opacity(0.7)))
                .onAppear { draft = g.name }
            } else {
                GroupChipLabel(name: g.name, color: g.color)
                    .onTapGesture {
                        // The first click folds at once; a second one takes that back and renames.
                        model.toggleGroup(g.id)
                        if Click.count == 2 { model.renamingGroup = g.id }
                    }
                    .draggable(GroupDrag.payload(g.id)) { GroupChipLabel(name: g.name, color: g.color) }
                    .help("Double-click to rename · drag to reorder")
            }
            Text("\(section.count)").font(SB.mono).foregroundStyle(SB.faint).fixedSize()
            LinearGradient(colors: [Color(sbHex: 0x2a2a2e), .clear], startPoint: .leading, endPoint: .trailing)
                .frame(height: 1)
                .frame(maxWidth: .infinity)
            if g.collapsed {
                HStack(spacing: 4) {
                    if section.waiting > 0 {
                        HStack(spacing: 4) {
                            Text("!").font(.system(size: 10, weight: .heavy))
                            Text("\(section.waiting)").font(.system(size: 10.5, weight: .bold)).monospacedDigit()
                        }
                        .foregroundStyle(SB.waitingInk)
                        .padding(.horizontal, 6).frame(height: 18)
                        .background(RoundedRectangle(cornerRadius: 4).fill(SB.waiting))
                        .help("\(section.waiting) waiting for you")
                    }
                    if section.working > 0 {
                        HStack(spacing: 4) {
                            WorkingGlyph(size: 10)
                            Text("\(section.working)").font(.system(size: 10.5, weight: .bold)).monospacedDigit()
                        }
                        .foregroundStyle(SB.workingFg)
                        .padding(.horizontal, 6).frame(height: 18)
                        .background(RoundedRectangle(cornerRadius: 4).fill(SB.working.opacity(0.14)))
                        .help("\(section.working) working")
                    }
                }
            }
            Menu {
                NewThreadMenuItems(projectId: projectId, groupId: g.id)
            } label: {
                Image(systemName: "plus").font(.system(size: 10.5, weight: .semibold)).foregroundStyle(SB.muted)
                    .frame(width: 20, height: 20).contentShape(Rectangle())
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .shownOnHover(hover)
            .help("New thread in \(g.name)")
        }
        .padding(.leading, 2)
        .padding(.trailing, 6)
        .frame(height: 28)
        .background(RoundedRectangle(cornerRadius: 5).fill(dropTarget ? g.color.base.opacity(0.14) : .clear))
        .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(g.color.base.opacity(dropTarget ? 0.6 : 0)))
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .contextMenu { GroupMenuItems(groupId: g.id, projectId: projectId) }
        // A thread (its whole tree) onto the group, or another group's chip: move that group here.
        .dropDestination(for: String.self) { items, _ in
            guard let payload = items.first else { return false }
            if let tid = ThreadDrag.threadId(payload) {
                return model.store.dropThread(tid, onGroup: g.id, inProject: projectId)
            }
            if let gid = GroupDrag.groupId(payload), gid != g.id, model.store.group(gid)?.projectId == projectId {
                Task { await model.store.moveGroup(gid, to: g.order) }
                return true
            }
            return false
        } isTargeted: { dropTarget = $0 }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Group \(g.name), \(section.count) thread\(section.count == 1 ? "" : "s"), \(g.collapsed ? "collapsed" : "expanded")\(section.waiting > 0 ? ", \(section.waiting) waiting" : "")")
        .accessibilityAddTraits(.isHeader)
        .accessibilityAction { model.toggleGroup(g.id) }
        .accessibilityAction(named: "Rename") { model.renamingGroup = g.id }
        .accessibilityAction(named: "Delete") { model.askDeleteGroup(g.id) }
    }

    private func commit() {
        let id = section.group.id
        guard model.renamingGroup == id else { return }
        model.renamingGroup = nil
        let name = draft
        Task { await model.store.renameGroup(id, to: name) }
    }
}

/// Rename, color, order, new thread, delete.
struct GroupMenuItems: View {
    @Environment(AppModel.self) private var model
    var groupId: String
    var projectId: String

    var body: some View {
        if let g = model.store.group(groupId) {
            let count = model.store.groups(inProject: projectId).count
            NewThreadMenuItems(projectId: projectId, groupId: g.id)
            Divider()
            Button("Rename Group") { model.renamingGroup = g.id }
            Picker("Color", selection: Binding(get: { g.color }, set: { c in Task { await model.store.recolorGroup(g.id, c) } })) {
                ForEach(GroupColor.allCases, id: \.self) { c in
                    Label { Text(c.label) } icon: { Image(nsImage: c.menuImage) }.tag(c)
                }
            }
            .pickerStyle(.menu)
            Button(g.collapsed ? "Expand" : "Collapse") { model.toggleGroup(g.id) }
            Divider()
            Button("Move Up") { Task { await model.store.moveGroup(g.id, to: g.order - 1) } }.disabled(g.order == 0)
            Button("Move Down") { Task { await model.store.moveGroup(g.id, to: g.order + 1) } }.disabled(g.order >= count - 1)
            Divider()
            Button("New Group") { model.newGroup(projectId: projectId) }
            Button("Delete Group…", role: .destructive) { model.askDeleteGroup(g.id) }
        }
    }
}

/// An expanded group with no thread yet.
struct GroupEmptyHint: View {
    var body: some View {
        Text("Drag threads here, or use +")
            .font(.system(size: 11)).foregroundStyle(SB.faint)
            .padding(.leading, 6)
            .frame(height: 22)
    }
}

/// "No group": drop a thread here to take it out of its group.
struct NoGroupLabel: View {
    @Environment(AppModel.self) private var model
    var projectId: String
    @State private var dropTarget = false

    var body: some View {
        Text("No group")
            .font(.system(size: 10.5, weight: .semibold))
            .tracking(0.2)
            .foregroundStyle(dropTarget ? SB.text : SB.faint)
            .padding(.horizontal, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: 22)
            .background(RoundedRectangle(cornerRadius: 5).fill(dropTarget ? Color.white.opacity(0.06) : .clear))
            .padding(.top, 2)
            .contentShape(Rectangle())
            .dropDestination(for: String.self) { items, _ in
                guard let tid = items.first.flatMap(ThreadDrag.threadId) else { return false }
                return model.store.dropThread(tid, onGroup: nil, inProject: projectId)
            } isTargeted: { dropTarget = $0 }
    }
}

/// "✓ Done 6": done threads, collapsed by default. Dropping a thread here marks it done.
struct DoneHeader: View {
    @Environment(AppModel.self) private var model
    var projectId: String
    var count: Int
    var expanded: Bool
    @State private var dropTarget = false

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: expanded ? "chevron.down" : "chevron.right")
                .font(.system(size: 8.5, weight: .bold)).foregroundStyle(SB.faint).frame(width: 14, height: 14)
            HStack(spacing: 6) {
                Image(systemName: "checkmark.circle").font(.system(size: 11, weight: .medium))
                Text("Done").font(.system(size: 11.5, weight: .semibold))
            }
            .foregroundStyle(SB.doneText)
            .padding(.leading, 2)
            Text("\(count)").font(SB.mono).foregroundStyle(SB.faint)
            LinearGradient(colors: [Color(sbHex: 0x2a2a2e), .clear], startPoint: .leading, endPoint: .trailing)
                .frame(height: 1).frame(maxWidth: .infinity)
        }
        .padding(.leading, 2)
        .padding(.trailing, 6)
        .frame(height: 28)
        .padding(.top, 2)
        .background(RoundedRectangle(cornerRadius: 5).fill(dropTarget ? SB.done.opacity(0.12) : .clear))
        .contentShape(Rectangle())
        .onTapGesture { model.toggleDone(projectId) }
        .dropDestination(for: String.self) { items, _ in
            guard let tid = items.first.flatMap(ThreadDrag.threadId), let t = model.store.thread(tid),
                  t.projectID == projectId, t.status != .done else { return false }
            // With open forks (or an open root) the row would stay where it is: the drop is not taken.
            guard model.store.sidebar.movesToDone(tid) else { return false }
            Task { await model.store.setDone(tid, true) }
            return true
        } isTargeted: { dropTarget = $0 }
        .help(expanded ? "Hide done threads" : "Show done threads")
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Done, \(count) thread\(count == 1 ? "" : "s"), \(expanded ? "expanded" : "collapsed")")
        .accessibilityAddTraits([.isHeader, .isButton])
        .accessibilityAction { model.toggleDone(projectId) }
    }
}

/// A modal yes / no (destructive confirmations from menus).
@MainActor
func confirmAlert(title: String, message: String, button: String) -> Bool {
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = message
    alert.alertStyle = .warning
    alert.addButton(withTitle: button)
    alert.addButton(withTitle: "Cancel")
    alert.buttons.first?.hasDestructiveAction = true
    return alert.runModal() == .alertFirstButtonReturn
}

enum SidebarAgentLines {
    /// How many of a thread's running agents have a line at first. "+1 more" would take the line of the one it hides.
    static func shown(of count: Int) -> Int { count <= 6 ? count : 5 }
}

/// A running subagent under its thread: what it does, and for how long. A click shows that agent.
private struct AgentLine: View {
    @Environment(SidebarClock.self) private var clock
    let agent: SidebarAgent
    let open: Bool
    let inset: CGFloat
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: "diamond").font(.system(size: 7, weight: .semibold)).foregroundStyle(SB.workingFg)
                .frame(width: 9)
            Text(agent.label).foregroundStyle(open ? .white : hover ? SB.text : SB.muted)
                .lineLimit(1).truncationMode(.tail)
            Spacer(minLength: 4)
            Text(SidebarTime.running(Int(clock.now.timeIntervalSince1970) - agent.startedAt / 1000))
                .font(SB.mono).foregroundStyle(SB.faint).fixedSize()
        }
        .font(.system(size: 11))
        .padding(.leading, 4).padding(.trailing, 6)
        .frame(height: 18)
        .background(RoundedRectangle(cornerRadius: 4, style: .continuous)
            .fill(Color.white.opacity(open ? 0.09 : hover ? 0.05 : 0)))
        .padding(.leading, inset - 4)
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .onTapGesture(perform: action)
        .help("\(agent.label)\nClick to see this agent")
    }
}

/// What a thread runs besides its own turn: its subagents, and its background commands (often a dev server that runs all
/// day, so quieter). Spelled out on its own line, or as two small numbers beside the title. Beside a row that waits for its
/// agents only the shells: the line below already tells the agents.
private struct BackgroundCount: View {
    let row: SidebarRow
    let spelled: Bool
    /// Whether the agents' own lines below are folded away; nil without such lines.
    var folded: Bool?

    var body: some View {
        let agents = row.awaitsAgents && !spelled ? 0 : row.runningAgents
        if agents + row.runningShells > 0 {
            HStack(spacing: spelled ? 9 : 6) {
                if agents > 0 { count(agents, "agent", "person.2.fill", SB.workingFg) }
                if row.runningShells > 0 { count(row.runningShells, "shell", "apple.terminal", SB.muted) }
                if let folded {
                    Image(systemName: "chevron.right").font(.system(size: 7, weight: .bold)).foregroundStyle(SB.faint)
                        .rotationEffect(.degrees(folded ? 0 : 90))
                }
            }
            .contentShape(Rectangle())
            .help(help)
        }
    }

    private func count(_ n: Int, _ word: String, _ symbol: String, _ color: Color) -> some View {
        HStack(spacing: spelled ? 4 : 2.5) {
            Image(systemName: symbol).font(.system(size: 9, weight: .medium))
            if spelled { Text("\(n) \(word)\(n == 1 ? "" : "s")") } else { Text("\(n)").font(SB.mono) }
        }
        .foregroundStyle(color)
    }

    private var help: String {
        let names = row.background.prefix(8).map { "• " + ($0.count > 70 ? $0.prefix(69) + "…" : $0) }
        let more = row.background.count - names.count
        return (["\(SidebarA11y.backgroundText(row) ?? "") running in the background"] + names + (more > 0 ? ["and \(more) more"] : []))
            .joined(separator: "\n")
    }
}

/// VoiceOver text of sidebar rows.
enum SidebarA11y {
    /// "2 agents, 1 shell", or nil when nothing runs.
    static func backgroundText(_ row: SidebarRow) -> String? {
        let parts = [(row.runningAgents, "agent"), (row.runningShells, "shell")].filter { $0.0 > 0 }
            .map { "\($0.0) \($0.1)\($0.0 == 1 ? "" : "s")" }
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }

    static func rowLabel(_ row: SidebarRow, preview: Bool) -> String {
        var parts = [row.title]
        if let agent = row.agent { parts.append(CodingAgent.name(agent)) }
        if row.isFork && !preview { parts.append("fork") }
        parts.append(status(row.glyph))
        if let live = row.live {
            parts.append(live.detail.isEmpty ? live.verb : "\(live.verb) \(live.detail)")
        }
        if !row.ports.isEmpty { parts.append("port\(row.ports.count == 1 ? "" : "s") \(row.ports.map(String.init).joined(separator: ", "))") }
        if let background = backgroundText(row) { parts.append("\(background) running in the background") }
        if let pr = row.pullRequests.first { parts.append(pr.spoken) }
        if row.unread { parts.append("not read yet") }
        if row.pinned { parts.append("pinned") }
        if let place = row.place, place != .shell { parts.append(place.text) }
        if let icon = row.pickedIcon { parts.append("icon: \(icon)") }
        return parts.joined(separator: ", ")
    }

    static func status(_ glyph: SidebarGlyph) -> String {
        switch glyph {
        case .working: "working"
        case .waiting: "needs your input"
        case .idle: "idle"
        case .dormant: "resumes when opened"
        case .exited: "ended"
        case .failed: "failed"
        case .done: "done"
        case .shell: "shell"
        }
    }
}
