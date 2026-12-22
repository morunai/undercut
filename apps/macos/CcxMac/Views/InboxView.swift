import SwiftUI

/// "Inbox 3" above the sidebar's filter row: opens the Inbox in the detail.
struct InboxButton: View {
    @Environment(AppModel.self) private var model
    @State private var hover = false

    var body: some View {
        let items = model.store.inbox.items
        let on = model.inboxOpen
        Button { model.toggleInbox() } label: {
            HStack(spacing: 8) {
                Image(systemName: items.isEmpty ? "tray" : "tray.full").font(.system(size: 12, weight: .medium)).frame(width: 16)
                Text("Inbox").font(.system(size: 12.5, weight: .medium))
                Spacer(minLength: 4)
                if !items.isEmpty {
                    // Amber while something waits for an answer, blue when there is only something to read.
                    let waits = items.contains { $0.kind == .waiting }
                    Text("\(items.count)").font(.system(size: 10.5, weight: .bold)).monospacedDigit()
                        .foregroundStyle(waits ? SB.waitingInk : Color(sbHex: 0x0b1a33))
                        .padding(.horizontal, 6)
                        .frame(minWidth: 18, minHeight: 16)
                        .background(Capsule().fill(waits ? SB.waiting : SB.working))
                }
            }
            .foregroundStyle(on ? SB.textStrong : SB.text)
            .padding(.horizontal, 8)
            .frame(height: 28)
            .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(on ? SB.selFill : hover ? SB.hover : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help("What waits for you, what finished and what runs, in every project (⌘I)")
        .accessibilityLabel(items.isEmpty ? "Inbox" : "Inbox, \(items.count)")
        .accessibilityAddTraits(on ? .isSelected : [])
        .accessibilityIdentifier("inbox-button")
    }
}

/// Every project's questions, failures and finished turns, newest first, then what runs now.
struct InboxView: View {
    @Environment(AppModel.self) private var model
    @State private var project: String?
    @State private var cursor: String?
    @FocusState private var focused: Bool

    var body: some View {
        let all = model.store.inbox
        let projects = all.projects
        // The chosen project may have nothing left here.
        let chosen = projects.contains { $0.id == project } ? project : nil
        let shown = all.filtered(project: chosen)
        TimelineView(.aligned(every: 30)) { _ in
            VStack(spacing: 0) {
                VStack(alignment: .leading, spacing: 10) {
                    header(all, shown)
                    if projects.count > 1 { chips(all, projects, chosen) }
                }
                .padding(.horizontal, 10)
                .modifier(InboxColumn())
                .padding(.top, 18)
                .padding(.bottom, 10)
                if shown.isEmpty {
                    EmptyState(symbol: "tray", title: "Nothing waits for you",
                               text: "Questions, finished replies and failures from every project show up here.") { EmptyView() }
                } else {
                    list(shown, now: .now)
                }
            }
        }
        .focusable()
        .focusEffectDisabled()
        .focused($focused)
        .onAppear { focused = true }
        .onKeyPress(keys: [.upArrow, .downArrow, .return, .escape]) { key($0.key, shown) }
        .accessibilityIdentifier("inbox")
    }

    private func header(_ all: Inbox, _ shown: Inbox) -> some View {
        let readable = shown.items.filter(\.canMarkRead).map(\.id)
        return HStack(alignment: .firstTextBaseline) {
            Text("Inbox").font(.system(size: 20, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
                .accessibilityAddTraits(.isHeader)
            Spacer()
            if !readable.isEmpty {
                Button("Mark All as Read") { Task { await model.store.markRead(readable) } }
                    .buttonStyle(SecondaryButtonStyle())
            }
        }
        .frame(height: 28)
    }

    private func chips(_ all: Inbox, _ projects: [(id: String, name: String, count: Int)], _ chosen: String?) -> some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                FilterChip(label: "All", count: all.items.count + all.running.count, on: chosen == nil) { project = nil }
                ForEach(projects, id: \.id) { p in
                    FilterChip(label: p.name, count: p.count, on: chosen == p.id) { project = chosen == p.id ? nil : p.id }
                }
            }
        }
        .scrollIndicators(.never)
    }

    private func list(_ inbox: Inbox, now: Date) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    section("Needs you", inbox.needsYou, now: now)
                    section("Finished", inbox.finished, now: now)
                    if !inbox.running.isEmpty {
                        SectionTitle(text: "Running", detail: inbox.summary(now: now))
                        ForEach(inbox.running) { t in
                            RunningRow(thread: t, showsProject: project == nil, marked: focused && cursor == t.id).id(t.id)
                        }
                    }
                }
                .modifier(InboxColumn())
                .padding(.bottom, 24)
            }
            .onChange(of: cursor) { if let cursor { proxy.scrollTo(cursor) } }
        }
    }

    @ViewBuilder private func section(_ title: String, _ items: [InboxItem], now: Date) -> some View {
        if !items.isEmpty {
            SectionTitle(text: title, detail: "\(items.count)")
            ForEach(items) { item in
                InboxRow(item: item, now: now, marked: focused && cursor == item.id).id(item.id)
            }
        }
    }

    /// ↑/↓ move, Return opens, Escape goes back. Never answers a request.
    private func key(_ key: KeyEquivalent, _ inbox: Inbox) -> KeyPress.Result {
        let ids = (inbox.needsYou + inbox.finished).map(\.id) + inbox.running.map(\.id)
        let at = ids.firstIndex { $0 == cursor }
        switch key {
        case .downArrow: cursor = at.map { ids[min($0 + 1, ids.count - 1)] } ?? ids.first
        case .upArrow: cursor = at.map { ids[max($0 - 1, 0)] } ?? ids.last
        case .return:
            guard let at else { return .ignored }
            model.openFromInbox(ids[at])
        default: model.toggleInbox()
        }
        return .handled
    }
}

/// One readable column in the middle of a wide window.
private struct InboxColumn: ViewModifier {
    func body(content: Content) -> some View {
        content.frame(maxWidth: 760, alignment: .leading).padding(.horizontal, 20).frame(maxWidth: .infinity)
    }
}

private struct SectionTitle: View {
    var text: String
    var detail: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(text).font(.system(size: 12, weight: .semibold)).foregroundStyle(Chrome.textSecondary)
            Text(detail).font(.system(size: 11.5)).monospacedDigit().foregroundStyle(Chrome.textTertiary)
        }
        .padding(.horizontal, 10)
        .padding(.top, 14)
        .padding(.bottom, 4)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// "app 3": one project of the list, or all.
struct FilterChip: View {
    var label: String
    var count: Int
    var on: Bool
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Text(label).lineLimit(1).frame(maxWidth: 160).fixedSize()
                Text("\(count)").monospacedDigit().foregroundStyle(on ? Chrome.textSecondary : Chrome.textTertiary)
            }
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(on ? Chrome.textPrimary : Chrome.textSecondary)
            .padding(.horizontal, 10)
            .frame(height: 24)
            .background(Capsule().fill(Color.white.opacity(on ? 0.14 : hover ? 0.08 : 0.04)))
            .overlay(Capsule().strokeBorder(Color.white.opacity(on ? 0.16 : 0.07)))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// Title, project and time; under it what is asked or how the reply ends. A permission request is answered right here,
/// with the banner the thread itself shows.
private struct InboxRow: View {
    @Environment(AppModel.self) private var model
    var item: InboxItem
    var now: Date
    var marked: Bool
    @State private var hover = false

    var body: some View {
        let request = item.permissionId.flatMap { _ in model.store.state.pendingPermission(forThread: item.id) }
        VStack(alignment: .leading, spacing: 8) {
            Button { model.openFromInbox(item.id) } label: { label(request) }
                .buttonStyle(.plain)
                .accessibilityLabel([item.title, item.project, status, item.text, SidebarTime.ago(item.at, now: now)]
                    .filter { !$0.isEmpty }.joined(separator: ", "))
                .accessibilityHint("Opens the thread")
            if let request {
                PermissionBanner(request: request).id(request.id).padding(.leading, 32)
            }
        }
        .modifier(RowBackground(hover: hover, marked: marked))
        .overlay(alignment: .topTrailing) {
            if hover, item.canMarkRead {
                RowButton(symbol: "checkmark", help: "Mark as Read") { Task { await model.store.markRead([item.id]) } }
                    .padding(7)
            }
        }
        .onHover { hover = $0 }
        .contextMenu {
            if item.canMarkRead { Button("Mark as Read") { Task { await model.store.markRead([item.id]) } } }
            ThreadRowMenu(threadId: item.id)
        }
    }

    private func label(_ request: PermissionRequest?) -> some View {
        HStack(alignment: .top, spacing: 10) {
            ThreadMarkView(threadId: item.id, size: 22)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(item.title).font(.system(size: 13, weight: .semibold)).foregroundStyle(Chrome.textPrimary).lineLimit(1)
                        .layoutPriority(1)
                    Origin(project: item.project, from: item.from)
                    Spacer(minLength: 8)
                    Text(SidebarTime.ago(item.at, now: now)).font(.system(size: 11.5)).monospacedDigit()
                        .foregroundStyle(Chrome.textTertiary).fixedSize()
                        .opacity(hover && item.canMarkRead ? 0 : 1)
                }
                // The banner under it says what is asked.
                if request == nil, !item.text.isEmpty {
                    Text(item.text).font(.system(size: 12.5)).foregroundStyle(tint).lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
            }
        }
        .contentShape(Rectangle())
    }

    private var tint: Color {
        switch item.kind {
        case .waiting: SB.waitingText
        case .failed: SB.failedText
        case .finished: Chrome.textSecondary
        }
    }

    private var status: String {
        switch item.kind {
        case .waiting: "waits for you"
        case .failed: "failed"
        case .finished: "finished"
        }
    }
}

/// A thread Claude works in: what it does and for how long; threads it started are indented under it.
private struct RunningRow: View {
    @Environment(AppModel.self) private var model
    var thread: RunningThread
    var showsProject: Bool
    var marked: Bool
    @State private var hover = false

    var body: some View {
        Button { model.openFromInbox(thread.id) } label: {
            HStack(spacing: 10) {
                if thread.depth > 0 {
                    Image(systemName: "arrow.turn.down.right").font(.system(size: 10, weight: .medium)).foregroundStyle(Chrome.textTertiary)
                        .accessibilityHidden(true)
                }
                ThreadMarkView(threadId: thread.id, size: 22)
                Text(thread.title).font(.system(size: 13, weight: .medium)).foregroundStyle(Chrome.textPrimary).lineLimit(1)
                    .layoutPriority(1)
                Origin(project: showsProject ? thread.project : "", from: thread.from)
                Text(thread.doing).font(.system(size: 12)).foregroundStyle(Chrome.textTertiary).lineLimit(1)
                Spacer(minLength: 8)
                if let since = thread.since {
                    TimelineView(.periodic(from: .now, by: 1)) { ctx in
                        Text(SidebarTime.elapsed(Int(ctx.date.timeIntervalSince1970) - since / 1000))
                            .font(.system(size: 11.5)).monospacedDigit().foregroundStyle(SB.workingText).fixedSize()
                    }
                }
            }
            .padding(.leading, CGFloat(min(thread.depth, 4)) * 22)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .modifier(RowBackground(hover: hover, marked: marked))
        .onHover { hover = $0 }
        .contextMenu { ThreadRowMenu(threadId: thread.id) }
        .accessibilityHint("Opens the thread")
    }
}

/// "app · from Release plan"
private struct Origin: View {
    var project: String
    var from: String?

    var body: some View {
        Text([project, from.map { "from \($0)" } ?? ""].filter { !$0.isEmpty }.joined(separator: " · "))
            .font(.system(size: 12)).foregroundStyle(Chrome.textTertiary).lineLimit(1)
    }
}

private struct RowBackground: ViewModifier {
    var hover: Bool
    var marked: Bool

    func body(content: Content) -> some View {
        content
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.white.opacity(hover ? 0.05 : 0)))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(SB.working.opacity(marked ? 0.85 : 0), lineWidth: 1.5))
    }
}

private struct RowButton: View {
    var symbol: String
    var help: String
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 11, weight: .semibold)).foregroundStyle(Chrome.textSecondary)
                .modifier(BarHighlight())
        }
        .buttonStyle(.plain)
        .help(help)
        .accessibilityLabel(help)
    }
}
