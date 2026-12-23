import SwiftUI

/// The focused thread at a glance: its folder and branch, what it changed, its servers, its agents. Each section shows
/// only when it has something to say. An agent's transcript opens in Chat.
struct InspectorView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 0) {
            Text("Info")
                .font(.system(size: 13, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16).frame(height: 40)
            Divider().opacity(0.4)
            if let t = model.activeThread {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        FolderSection(thread: t)
                        ChangesSection(thread: t).id(t.id)
                        PullRequestSection(pullRequests: model.store.state.pullRequests(t.id))
                        ServersSection(thread: t).id(t.id)
                        AgentsSection(thread: t)
                    }
                    .padding(.bottom, 8)
                }
                .modifier(ChangesReader(thread: t))
            } else {
                Text("Open a thread to see its details.")
                    .font(.system(size: 12)).foregroundStyle(Chrome.textTertiary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Color.ccxSurfacePanel.opacity(0.6))
    }
}

// MARK: Parts

/// A group of rows with a hairline above it.
private struct InfoSection<Content: View>: View {
    var title: String?
    var note: String?
    var first = false
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            if let title {
                HStack(spacing: 4) {
                    Text(title).fontWeight(.semibold)
                    if let note { Text("· \(note)") }
                }
                .font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                .padding(.horizontal, 8).padding(.bottom, 3)
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)
            }
            content
        }
        .padding(8)
        .overlay(alignment: .top) {
            if !first { Rectangle().fill(Chrome.hairline).frame(height: 1).padding(.horizontal, 16) }
        }
    }
}

/// Icon, one line, and what belongs to it at the right.
private struct InfoRow<Trailing: View>: View {
    var symbol: String
    var title: String
    var truncation: Text.TruncationMode = .tail
    @ViewBuilder var trailing: Trailing

    var body: some View {
        HStack(spacing: 9) {
            Image(systemName: symbol).font(.system(size: 11)).foregroundStyle(Chrome.textSecondary).frame(width: 16)
                .accessibilityHidden(true)
            Text(title).font(.system(size: 12.5)).foregroundStyle(Chrome.textPrimary).lineLimit(1).truncationMode(truncation)
                .layoutPriority(1)
            Spacer(minLength: 4)
            trailing
        }
        .padding(.horizontal, 8)
        .frame(minHeight: 28)
    }
}

/// The branch's pull requests (several for a workspace): title, and the number, state and checks as a badge.
private struct PullRequestSection: View {
    var pullRequests: [PullRequest]
    @Environment(\.openURL) private var openURL

    var body: some View {
        if !pullRequests.isEmpty {
            InfoSection {
                ForEach(pullRequests) { pr in
                    InfoRow(symbol: pr.symbol, title: pr.title) { PullRequestBadge(pullRequests: [pr], style: .plain) }
                        .modifier(RowHighlight())
                        .onTapGesture { if let link = pr.link { openURL(link) } }
                        .contextMenu { PullRequestMenuItems(pullRequests: [pr]) }
                        .help(PullRequestBadge.tooltip(pr))
                }
            }
        }
    }
}

/// The hover (and selected) fill of a clickable row.
private struct RowHighlight: ViewModifier {
    var selected = false
    @State private var hover = false
    @Environment(\.isEnabled) private var isEnabled

    func body(content: Content) -> some View {
        content
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(selected ? Color.ccxFillSelected : hover && isEnabled ? Color.ccxFillHover : .clear))
            .contentShape(Rectangle())
            .onHover { hover = $0 }
    }
}

private struct RowIconButton: View {
    var symbol: String
    var help: String
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 11)).foregroundStyle(hover ? Chrome.textPrimary : Chrome.textTertiary)
                .frame(width: 22, height: 22)
                .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(hover ? Color.ccxFillSelected : .clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help(help)
        .accessibilityLabel(help)
    }
}

/// "Show more", "Previous agents": a quiet row that folds and unfolds.
private struct FoldRow: View {
    var title: String
    var note = ""
    var open: Bool
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 9) {
                FoldChevron(open: open).frame(width: 16)
                Text(title).foregroundStyle(Chrome.textSecondary)
                Spacer(minLength: 4)
                Text(note).foregroundStyle(Chrome.textTertiary).monospacedDigit()
            }
            .font(.system(size: 12))
            .lineLimit(1)
            .padding(.horizontal, 8)
            .frame(height: 28)
            .modifier(RowHighlight())
        }
        .buttonStyle(.plain)
        .accessibilityValue(open ? "Expanded" : "Collapsed")
    }
}

private struct FoldChevron: View {
    var open: Bool

    var body: some View {
        Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(Chrome.textTertiary)
            .rotationEffect(.degrees(open ? 90 : 0))
            .accessibilityHidden(true)
    }
}

/// "+8,402 −71".
private struct LineCounts: View {
    var added: Int
    var removed: Int
    var size: CGFloat = 11.5

    var body: some View {
        HStack(spacing: 5) {
            if added > 0 || removed == 0 { Text("+\(added.formatted())").foregroundStyle(Color.ccxDiffAddedFg) }
            if removed > 0 { Text("−\(removed.formatted())").foregroundStyle(Color.ccxDiffRemovedFg) }
        }
        .font(.system(size: size)).monospacedDigit()
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(ThreadChanges.lines(added, removed))
    }
}

// MARK: Folder and branch

private struct FolderSection: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread

    var body: some View {
        let branch = [thread.branch, model.changes.answers[thread.id]?.branch].compactMap { $0 }.first { !$0.isEmpty }
        if thread.workingDirectory != nil || branch != nil {
            InfoSection(first: true) {
                if let path = thread.workingDirectory {
                    InfoRow(symbol: "folder", title: (path as NSString).lastPathComponent, truncation: .middle) {
                        HStack(spacing: 0) {
                            if model.canRevealInFinder {
                                RowIconButton(symbol: "arrow.up.forward.square", help: "Reveal in Finder") { model.revealInFinder(path) }
                            }
                            RowIconButton(symbol: "doc.on.doc", help: "Copy Path") { copy(path) }
                        }
                    }
                    .contentShape(Rectangle())
                    .help(Format.shortPath(path))
                }
                if let branch {
                    InfoRow(symbol: "arrow.triangle.branch", title: branch, truncation: .middle) {
                        RowIconButton(symbol: "doc.on.doc", help: "Copy Branch Name") { copy(branch) }
                    }
                    .contentShape(Rectangle())
                    .help(branch)
                }
            }
        }
    }
}

// MARK: Changes

/// Reads the changes while the panel is open: when a thread is shown, when its status changes (a turn ended), after a
/// reconnect. Never on a timer. An older daemon is not asked.
private struct ChangesReader: ViewModifier {
    @Environment(AppModel.self) private var model
    var thread: CcxThread

    private struct Reason: Equatable {
        var threadId: String
        var status: ThreadStatus
        var branch: String?
        var epoch: Int
    }

    func body(content: Content) -> some View {
        let reason = model.agentsPanelOpen && model.daemon.supports("thread.changes")
            ? Reason(threadId: thread.id, status: thread.status, branch: thread.branch, epoch: model.store.connectionEpoch) : nil
        content.task(id: reason) {
            if let reason { await model.changes.load(reason.threadId) }
        }
    }
}

private struct ChangesSection: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    @State private var open = false

    var body: some View {
        if let changes = model.changes.answers[thread.id] {
            if !changes.isEmpty {
                InfoSection {
                    Button(action: toggle) { ChangesRow(changes: changes, open: open) }
                        .buttonStyle(.plain)
                        .help(changes.details)
                        .accessibilityValue(open ? "Expanded" : "Collapsed")
                        .accessibilityHint("Lists the changed files")
                    if open { ChangedFiles(changes: changes) }
                }
            }
        } else if model.changes.failed.contains(thread.id) {
            InfoSection {
                InfoRow(symbol: "plus.forwardslash.minus", title: "Couldn't read the changes") {
                    RowIconButton(symbol: "arrow.clockwise", help: "Try Again", action: reload)
                }
            }
        }
    }

    private func toggle() {
        open.toggle()
        if open { reload() }
    }

    private func reload() {
        let model = model, id = thread.id
        Task { await model.changes.load(id) }
    }
}

private struct ChangesRow: View {
    var changes: ThreadChanges
    var open: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            InfoRow(symbol: "plus.forwardslash.minus", title: "Changes") {
                HStack(spacing: 7) {
                    LineCounts(added: changes.added, removed: changes.removed)
                    FoldChevron(open: open)
                }
            }
            Text(changes.summary).font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                .lineLimit(1).truncationMode(.middle)
                .padding(.leading, 33).padding(.trailing, 8).padding(.top, -3).padding(.bottom, 6)
        }
        .modifier(RowHighlight())
    }
}

private struct ChangedFiles: View {
    var changes: ThreadChanges

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(changes.files, id: \.path) { ChangedFileRow(file: $0, folder: changes.folder) }
        }
        if changes.fileCount > changes.files.count {
            Text("\((changes.fileCount - changes.files.count).formatted()) more")
                .font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                .padding(.leading, 33).padding(.vertical, 4)
        }
    }
}

private struct ChangedFileRow: View {
    @Environment(AppModel.self) private var model
    var file: ChangedFile
    var folder: String

    var body: some View {
        let path = file.path as NSString
        HStack(spacing: 5) {
            Circle().fill(file.uncommitted == true ? Color.ccxStatusNeedsInputDot : .clear).frame(width: 5, height: 5)
                .frame(width: 16).padding(.trailing, 4)
                .accessibilityHidden(true)
            Text(path.lastPathComponent).foregroundStyle(Chrome.textSecondary).lineLimit(1).truncationMode(.middle)
                .layoutPriority(1)
            // The end of the folder tells files of one name apart.
            Text(path.deletingLastPathComponent).font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                .lineLimit(1).truncationMode(.head)
                .frame(minWidth: path.deletingLastPathComponent.isEmpty ? 0 : 36, maxWidth: .infinity, alignment: .leading)
            if let added = file.added, let removed = file.removed {
                LineCounts(added: added, removed: removed, size: 11)
            }
        }
        .font(.system(size: 12))
        .padding(.horizontal, 8)
        .frame(height: 22)
        .modifier(RowHighlight())
        .help(file.path + (file.uncommitted == true ? "\nNot committed yet" : ""))
        .accessibilityElement(children: .combine)
        .accessibilityValue(file.uncommitted == true ? "Not committed yet" : "")
        .contextMenu {
            Button("Copy Path") { copy("\(folder)/\(file.path)") }
            if model.canRevealInFinder { Button("Reveal in Finder") { model.revealInFinder("\(folder)/\(file.path)") } }
        }
    }
}

// MARK: Servers

private struct ServersSection: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    @State private var all = false
    private static let short = 5

    var body: some View {
        let servers = ThreadServer.list(ports: thread.ports, terminals: model.store.terminals(forThread: thread.id))
        if !servers.isEmpty {
            InfoSection(title: "Servers") {
                ForEach(all ? servers[...] : servers.prefix(Self.short)) { ServerRow(server: $0) }
                if servers.count > Self.short {
                    FoldRow(title: all ? "Show less" : "Show more", note: all ? "" : "\(servers.count - Self.short)", open: all) { all.toggle() }
                }
            }
        }
    }
}

private struct ServerRow: View {
    @Environment(AppModel.self) private var model
    var server: ThreadServer

    var body: some View {
        let address = model.portAddress(server.port)
        Button { model.openPort(server.port) } label: {
            InfoRow(symbol: "globe", title: address, truncation: .middle) {
                if let command = server.command {
                    Text(command).font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary).lineLimit(1)
                }
            }
            .modifier(RowHighlight())
        }
        .buttonStyle(.plain)
        .help("Open http://\(address)" + (server.command.map { "\n\($0)" } ?? ""))
        .accessibilityHint("Opens in the browser")
        .contextMenu {
            Button("Open in Browser") { model.openPort(server.port) }
            Button("Copy URL") { copy("http://\(address)") }
        }
    }
}

// MARK: Agents

private struct AgentsSection: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    @State private var showsPrevious = false

    var body: some View {
        let selected = model.chatAgent(for: thread)
        let agents = model.store.state.agents(forThread: thread.id).sorted { $0.startedAt > $1.startedAt }
        let live = agents.filter(\.isLive), previous = agents.filter { !$0.isLive }
        InfoSection(title: "Agents", note: live.isEmpty ? nil : "\(live.count) running") {
            AgentRow(title: "Main", subtitle: thread.status.label, symbol: "sparkle",
                     status: nil, threadStatus: thread.status, selected: model.showsChat(thread) && selected == nil) {
                model.showChat(thread)
            }
            .disabled(!thread.canShowChat)
            ForEach(live, id: \.id) { a in
                // Seconds count only while someone can see them.
                if model.agentsPanelOpen {
                    TimelineView(.aligned(every: 1)) { ctx in row(a, selected: selected?.id == a.id, now: ctx.date) }
                } else {
                    row(a, selected: selected?.id == a.id, now: .now)
                }
            }
            if !previous.isEmpty {
                let failed = previous.count { $0.status == .failed }
                FoldRow(title: "Previous agents", note: "\(previous.count)" + (failed > 0 ? " · \(failed) failed" : ""),
                        open: showsPrevious) { showsPrevious.toggle() }
                LazyVStack(alignment: .leading, spacing: 1) {
                    // Folded, the one shown in Chat stays in sight.
                    ForEach(showsPrevious ? previous : previous.filter { $0.id == selected?.id }, id: \.id) { a in
                        row(a, selected: selected?.id == a.id, now: .now)
                    }
                }
            }
        }
    }

    private func row(_ a: Agent, selected: Bool, now: Date) -> some View {
        AgentRow(title: a.label, subtitle: subtitle(a, now: now), symbol: a.kind == .shell ? "apple.terminal" : "diamond",
                 status: a.status, threadStatus: nil, selected: selected) {
            model.showChat(thread, agent: a)
        }
        .disabled(!thread.canShowChat || a.kind != .subagent)
    }

    private func subtitle(_ a: Agent, now: Date) -> String {
        let start = a.startedDate
        if a.isLive { return "\(a.status.label) · \(Format.elapsed(now.timeIntervalSince(start)))" }
        let end = a.endedDate ?? start
        return "\(a.status.label) · took \(Format.duration(end.timeIntervalSince(start)))"
    }
}

private struct AgentRow: View {
    var title: String
    var subtitle: String
    var symbol: String
    var status: AgentStatus?
    var threadStatus: ThreadStatus?
    var selected: Bool
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 9) {
                Image(systemName: symbol).font(.system(size: 11)).foregroundStyle(Chrome.textSecondary).frame(width: 16)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).font(.system(size: 12.5, weight: .medium)).foregroundStyle(Chrome.textPrimary).lineLimit(1)
                    Text(subtitle).font(.system(size: 11)).foregroundStyle(Chrome.textTertiary).lineLimit(1).monospacedDigit()
                }
                Spacer(minLength: 4)
                if let status {
                    Circle().fill(status.ccxStatus.dot).frame(width: 6, height: 6)
                } else if let threadStatus {
                    StatusDot(status: threadStatus, size: 6)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .modifier(RowHighlight(selected: selected))
        }
        .buttonStyle(.plain)
        .help(title)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
