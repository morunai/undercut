import SwiftUI

/// Projects → threads (forks nested, needs-input first), lanes under their threads, status dots and the working line.
struct SidebarView: View {
    @Environment(AppModel.self) private var model
    @State private var collapsed: Set<String> = []

    static var topInset: CGFloat {
        if #available(macOS 26, *) { return 10 }
        return 38
    }

    var body: some View {
        let store = model.store
        VStack(spacing: 0) {
            // Room for the traffic lights (hidden title bar). macOS 26 floats the sidebar below them.
            WindowDragArea().frame(height: Self.topInset)
            SearchButton { model.paletteOpen = true }
                .padding(.horizontal, 10)
                .padding(.bottom, 6)

            List(selection: Binding<TabID?>(
                get: { model.selectedTab },
                set: { if let t = $0 { model.open(t) } }
            )) {
                ForEach(store.sortedProjects, id: \.id) { project in
                    Section(isExpanded: Binding(
                        get: { !collapsed.contains(project.id) },
                        set: { open in if open { collapsed.remove(project.id) } else { collapsed.insert(project.id) } }
                    )) {
                        let rows = store.treeRows(projectId: project.id)
                        if rows.isEmpty {
                            EmptyProjectRow(project: project)
                        }
                        ForEach(rows) { row in
                            ThreadRow(row: row)
                                .tag(TabID.thread(row.thread.id))
                            ForEach(store.state.lanes.filter { $0.threadID == row.thread.id }, id: \.id) { lane in
                                LaneRow(lane: lane, depth: row.depth + 1)
                                    .tag(TabID.lane(lane.id))
                            }
                        }
                        ForEach(store.state.lanes.filter { $0.projectID == project.id && $0.threadID == nil }, id: \.id) { lane in
                            LaneRow(lane: lane, depth: 0)
                                .tag(TabID.lane(lane.id))
                        }
                    } header: {
                        ProjectHeader(project: project)
                    }
                }
            }
            .listStyle(.sidebar)
            .scrollContentBackground(.hidden)
            .environment(\.defaultMinListRowHeight, 26)

            SidebarFooter()
        }
    }
}

private struct SearchButton: View {
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 7) {
                Image(systemName: "magnifyingglass").font(.system(size: 11.5, weight: .medium))
                Text("Search threads").font(.system(size: 12.5))
                Spacer()
                Text("⌘K").font(.system(size: 11, weight: .medium)).foregroundStyle(Chrome.textTertiary)
            }
            .foregroundStyle(Chrome.textTertiary)
            .padding(.horizontal, 9)
            .frame(height: 27)
            .background(RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(Color.white.opacity(hover ? 0.08 : 0.05)))
            .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(Color.white.opacity(0.06)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .accessibilityLabel("Search threads")
    }
}

private struct ProjectHeader: View {
    @Environment(AppModel.self) private var model
    var project: Project
    @State private var hover = false

    var body: some View {
        let working = model.store.workingCount(projectId: project.id)
        let needs = model.store.needsInputCount(projectId: project.id)
        HStack(spacing: 6) {
            Image(systemName: project.isWorkspace ? "square.stack.3d.up" : "folder")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(Chrome.textTertiary)
            Text(project.name)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(Chrome.textSecondary)
                .lineLimit(1)
                .help(project.repoPath)
            if needs > 0 {
                Text("\(needs)")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(Color.black.opacity(0.85))
                    .padding(.horizontal, 5)
                    .background(Capsule().fill(Color.ccxStatusNeedsInputDot))
                    .help("\(needs) need input")
            }
            if working > 0 {
                ProgressView().controlSize(.mini).scaleEffect(0.8).help("\(working) working")
            }
            Spacer(minLength: 0)
            Menu {
                NewThreadMenuItems(projectId: project.id)
            } label: {
                Image(systemName: "plus")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Chrome.textSecondary)
                    .frame(width: 20, height: 18)
                    .contentShape(Rectangle())
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .opacity(hover ? 1 : 0)
            .help("New in \(project.name)")
            .accessibilityLabel("New in \(project.name)")
        }
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .dropDestination(for: String.self) { items, _ in
            guard let id = items.first.flatMap(ThreadDrag.threadId), let t = model.store.thread(id),
                  t.projectID == project.id, ThreadNesting.isNested(t, in: model.store.state.threads) else { return false }
            Task { await model.store.moveThread(id, under: nil) }
            return true
        }
        .contextMenu {
            NewThreadMenuItems(projectId: project.id)
            Divider()
            Button("Rename Project…") { model.sheet = .renameProject(project.id) }
            Button("Reveal in Finder") { model.revealInFinder(project.repoPath) }
            Button("Copy Path") { copy(project.repoPath) }
            Divider()
            Button("Remove Project…", role: .destructive) { model.sheet = .deleteProject(project.id) }
        }
    }
}

/// The three ways to start something in a project (+ menu, project header, context menus).
struct NewThreadMenuItems: View {
    @Environment(AppModel.self) private var model
    var projectId: String?

    var body: some View {
        Button { model.newThread(.terminal, projectId: projectId) } label: {
            Label("New Terminal", systemImage: "terminal")
        }
        .keyboardShortcut(projectId == nil ? KeyboardShortcut("t", modifiers: .command) : nil)
        Button { model.newThread(.claude, projectId: projectId) } label: {
            Label("New Claude Thread", systemImage: "sparkle")
        }
        .keyboardShortcut(projectId == nil ? KeyboardShortcut("n", modifiers: .command) : nil)
        Button { model.newThread(.worktree, projectId: projectId) } label: {
            Label("New Worktree Thread", systemImage: "arrow.triangle.branch")
        }
        .keyboardShortcut(projectId == nil ? KeyboardShortcut("n", modifiers: [.command, .shift]) : nil)
    }
}

private struct EmptyProjectRow: View {
    @Environment(AppModel.self) private var model
    var project: Project

    var body: some View {
        Button { model.newThread(.terminal, projectId: project.id) } label: {
            Label("New terminal", systemImage: "plus")
                .font(.system(size: 12))
                .foregroundStyle(Chrome.textTertiary)
        }
        .buttonStyle(.plain)
        .selectionDisabled()
    }
}

struct ThreadRow: View {
    @Environment(AppModel.self) private var model
    var row: ThreadTreeRow
    @State private var dropTarget = false

    var body: some View {
        let t = row.thread
        let store = model.store
        let isTerminal = store.isTerminalThread(t)
        HStack(alignment: .top, spacing: 8) {
            Group {
                if store.isPlainShell(t) {
                    Image(systemName: "terminal")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(Chrome.textTertiary)
                        .frame(width: 12, height: 12)
                } else {
                    StatusDot(status: t.status, live: store.isConnected)
                        .frame(width: 12, height: 12)
                }
            }
            .padding(.top, 2)
            VStack(alignment: .leading, spacing: 1.5) {
                HStack(spacing: 4) {
                    if row.isFork {
                        Image(systemName: "arrow.turn.down.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(Chrome.textTertiary)
                    }
                    Text(t.title)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(t.status == .done ? Chrome.textTertiary : Chrome.textPrimary)
                        .lineLimit(1)
                    if t.pinned {
                        Image(systemName: "pin.fill").font(.system(size: 8.5)).foregroundStyle(Chrome.textTertiary)
                    }
                    if t.isUnmanaged {
                        Image(systemName: "eye").font(.system(size: 9)).foregroundStyle(Chrome.textTertiary)
                            .help("Started outside ccx")
                    }
                    if store.openElsewhere(t.id) != nil {
                        Image(systemName: "rectangle.on.rectangle").font(.system(size: 9)).foregroundStyle(Color.ccxStatusNeedsInputDot)
                            .help("Open in another terminal")
                    }
                }
                Subline(thread: t, isTerminal: isTerminal)
            }
            Spacer(minLength: 0)
            let running = store.runningAgents(threadId: t.id).count
            if running > 0 {
                Text("\(running)")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(Color.ccxStatusWorkingFg)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(Color.ccxStatusWorkingTint))
                    .help("\(running) running in background")
            }
        }
        .padding(.leading, CGFloat(row.depth) * 12)
        .padding(.vertical, 2.5)
        .contentShape(Rectangle())
        .background(RoundedRectangle(cornerRadius: 6).strokeBorder(Color.ccxAccentDefault, lineWidth: dropTarget ? 1.5 : 0))
        .contextMenu { ThreadMenuItems(thread: t) }
        // Drag a thread onto another to nest it there (onto the project header: back to the top level).
        .draggable(ThreadDrag.payload(t.id))
        .dropDestination(for: String.self) { items, _ in
            guard let id = items.first.flatMap(ThreadDrag.threadId), store.canNest(id, under: t.id) else { return false }
            Task { await store.moveThread(id, under: t.id) }
            return true
        } isTargeted: { dropTarget = $0 }
    }
}

private struct Subline: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    var isTerminal: Bool

    var body: some View {
        if model.store.indicator(for: thread, now: .now) != nil {
            LiveWorkingLine(thread: thread, font: .system(size: 11))
        } else {
            Text(detail)
                .font(.system(size: 11))
                .foregroundStyle(Chrome.textTertiary)
                .lineLimit(1)
        }
    }

    private var detail: String {
        var parts: [String] = []
        if let note = thread.statusNote, !note.isEmpty { return note }
        if let hint = model.store.forkedFromHint(thread) { parts.append(hint) }
        if thread.status == .dormant { parts.append("Resumes when opened") }
        else if thread.status == .exited { parts.append("Exited") }
        else if isTerminal && thread.claudeRunning != true { parts.append("Terminal") }
        if let branch = thread.branch, !branch.isEmpty { parts.append(branch) }
        parts.append(Format.ago(thread.updatedDate))
        return parts.joined(separator: " · ")
    }
}

/// Context menu shared by sidebar rows and tabs.
struct ThreadMenuItems: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread

    var body: some View {
        let t = thread
        Button("Open") { model.open(.thread(t.id)) }
        Button("Rename…") { model.sheet = .renameThread(t.id) }
        if !t.isUnmanaged {
            Button("Fork") { model.fork(t.id) }
        }
        Divider()
        if ThreadNesting.isNested(t, in: model.store.state.threads) {
            Button("Move to Top Level") { Task { await model.store.moveThread(t.id, under: nil) } }
        }
        Button("Nest Under…") { model.sheet = .nestThread(t.id) }
        Divider()
        Button(t.pinned ? "Unpin" : "Pin") { Task { await model.store.setPinned(t.id, !t.pinned) } }
        Button(t.status == .done ? "Reopen" : "Mark as Done") { Task { await model.store.setDone(t.id, t.status != .done) } }
        if t.status == .exited {
            Button("Resume") { Task { await model.store.resume(t.id) } }
        }
        Divider()
        Button("Reveal in Finder") { model.revealInFinder(t.workingDirectory) }
        if let sid = t.activeSessionID {
            Button("Copy Resume Command") { copy("claude --resume \(sid)") }
        }
        Divider()
        Button("Delete…", role: .destructive) { model.sheet = .deleteThread(t.id) }
    }
}

private struct LaneRow: View {
    var lane: Lane
    var depth: Int

    var body: some View {
        HStack(spacing: 7) {
            Image(systemName: "arrow.triangle.branch")
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(Chrome.textTertiary)
                .frame(width: 12)
            Text("\(lane.repoName) · \(lane.isDetached ? String(lane.head.prefix(7)) : lane.branch)")
                .font(.system(size: 12))
                .foregroundStyle(Chrome.textSecondary)
                .lineLimit(1)
            if lane.dirty == true {
                Circle().fill(Color.ccxStatusNeedsInputDot).frame(width: 5, height: 5).help("Uncommitted changes")
            }
        }
        .padding(.leading, CGFloat(depth) * 12)
        .help(lane.worktreePath)
    }
}

private struct SidebarFooter: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 8) {
            Circle().fill(dotColor).frame(width: 6, height: 6)
            Text(statusText)
                .font(.system(size: 11))
                .foregroundStyle(Chrome.textTertiary)
                .lineLimit(1)
            Spacer()
            Button { model.addProject() } label: {
                Image(systemName: "folder.badge.plus")
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(Chrome.textSecondary)
            }
            .buttonStyle(.plain)
            .help("Add Project… (⌘O)")
            .accessibilityLabel("Add Project")
        }
        .padding(.horizontal, 14)
        .frame(height: 34)
        .overlay(alignment: .top) { Rectangle().fill(Chrome.hairline).frame(height: 1) }
    }

    private var statusText: String {
        switch model.store.connection {
        case .connected: model.daemon.runningVersion.map { "Daemon \($0)" } ?? "Connected"
        case .connecting: "Connecting…"
        case .offline: "Daemon offline"
        }
    }

    private var dotColor: Color {
        switch model.store.connection {
        case .connected: .ccxStatusDoneDot
        case .connecting: .ccxStatusIdleDot
        case .offline: .ccxStatusFailedDot
        }
    }
}

func copy(_ text: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
}

/// Sidebar drag payload: a thread id, prefixed so plain text dropped from elsewhere is never taken for one.
enum ThreadDrag {
    static let prefix = "ccx-thread:"
    static func payload(_ id: String) -> String { prefix + id }
    static func threadId(_ payload: String) -> String? {
        payload.hasPrefix(prefix) ? String(payload.dropFirst(prefix.count)) : nil
    }
}
