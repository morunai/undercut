import SwiftUI

/// Open threads as tabs, in the title bar row: click selects, ⌘W / × / middle-click closes, drag reorders,
/// "+" opens the new-thread menu.
struct TabBarView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 6) {
            if model.columnVisibility == .detailOnly {
                // Sidebar hidden: keep clear of the traffic lights.
                Color.clear.frame(width: 70, height: 1)
                BarButton(symbol: "sidebar.left", help: "Show Sidebar (⌃⌘S)") { model.toggleSidebar() }
            }
            // Tabs shrink like Safari's when there are many; the rest of the row stays a drag area.
            HStack(spacing: 3) {
                ForEach(Array(model.tabs.tabs.enumerated()), id: \.element) { index, tab in
                    TabItem(tab: tab, index: index)
                }
            }
            .padding(.vertical, 5)
            .layoutPriority(1)
            PlusMenuButton()
            WindowDragArea().frame(minWidth: 24, maxWidth: .infinity, maxHeight: .infinity)
            BarButton(symbol: "sidebar.right", help: "Agents & Transcript (⌘B)", active: model.rightPanel != nil) {
                model.toggleRightPanel()
            }
            .padding(.trailing, 8)
        }
        .padding(.leading, 8)
        .frame(height: 40)
        .background(WindowDragArea())
    }
}

/// "+": click = New Terminal (the default); the chevron opens the menu with the other kinds.
struct PlusMenuButton: View {
    @Environment(AppModel.self) private var model
    @State private var hover = false

    var body: some View {
        HStack(spacing: 0) {
            Button { model.newThread(.terminal) } label: {
                Image(systemName: "plus")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Chrome.textSecondary)
                    .frame(width: 26, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("New Terminal (⌘T)")
            .accessibilityLabel("New Terminal")
            .accessibilityIdentifier("plus-button")
            Menu {
                Section(projectTitle) {
                    NewThreadMenuItems(projectId: nil)
                }
                Divider()
                Button { model.addProject() } label: { Label("Add Project…", systemImage: "folder.badge.plus") }
            } label: {
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(Chrome.textSecondary)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .frame(width: 18, height: 24)
            .help("New…")
            .accessibilityLabel("New…")
            .accessibilityIdentifier("plus-menu")
        }
        .padding(.horizontal, 2)
        .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(hover ? Chrome.tabSelected : .clear))
        .onHover { hover = $0 }
        .fixedSize()
    }

    private var projectTitle: String {
        model.currentProjectId.flatMap { model.store.project($0)?.name }.map { "In \($0)" } ?? "New"
    }
}

private struct TabItem: View {
    @Environment(AppModel.self) private var model
    var tab: TabID
    var index: Int
    @State private var hover = false
    @State private var dropTarget = false

    var body: some View {
        let selected = model.selectedTab == tab
        HStack(spacing: 7) {
            icon
            Text(title)
                .font(.system(size: 12.5, weight: selected ? .medium : .regular))
                .foregroundStyle(selected ? Chrome.textPrimary : Chrome.textSecondary)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(minWidth: 24, maxWidth: 180, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
            Button { model.close(tab) } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 8.5, weight: .bold))
                    .foregroundStyle(Chrome.textSecondary)
                    .frame(width: 15, height: 15)
                    .background(Circle().fill(Color.white.opacity(hover ? 0.10 : 0)))
            }
            .buttonStyle(.plain)
            .opacity(hover || selected ? 1 : 0)
            .help("Close Tab (⌘W)")
            .accessibilityLabel("Close \(title)")
        }
        .padding(.leading, 10)
        .padding(.trailing, 6)
        .frame(height: 28)
        .background(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(selected ? Chrome.tabSelected : hover ? Chrome.tabHover : .clear)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .strokeBorder(selected ? Color.white.opacity(0.07) : .clear)
        )
        .overlay(alignment: .leading) {
            if dropTarget {
                Capsule().fill(Color.ccxAccentDefault).frame(width: 2).offset(x: -2.5)
            }
        }
        .overlay(MiddleClickCatcher { model.close(tab) })
        .contentShape(Rectangle())
        .onTapGesture { model.select(tab) }
        .onHover { hover = $0 }
        .draggable(TabDrag.encode(tab)) {
            Text(title).font(.system(size: 12.5)).padding(6).background(.regularMaterial, in: .rect(cornerRadius: 6))
        }
        .dropDestination(for: String.self) { items, _ in
            guard let dragged = items.first.flatMap(TabDrag.decode), dragged != tab else { return false }
            model.moveTab(dragged, to: index)
            return true
        } isTargeted: { dropTarget = $0 }
        .contextMenu {
            Button("Close Tab") { model.close(tab) }
            Button("Close Other Tabs") { model.closeOtherTabs(tab) }
            if case .thread(let id) = tab, let t = model.store.thread(id) {
                Divider()
                ThreadMenuItems(thread: t)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(selected ? [.isSelected, .isButton] : .isButton)
    }

    @ViewBuilder private var icon: some View {
        switch tab {
        case .thread(let id):
            if let t = model.store.thread(id) {
                if model.store.isPlainShell(t) {
                    Image(systemName: "terminal").font(.system(size: 10, weight: .semibold)).foregroundStyle(Chrome.textTertiary)
                } else {
                    StatusDot(status: t.status, size: 6.5, live: model.store.isConnected)
                }
            }
        case .lane:
            Image(systemName: "arrow.triangle.branch").font(.system(size: 10, weight: .semibold)).foregroundStyle(Chrome.textTertiary)
        }
    }

    private var title: String {
        switch tab {
        case .thread(let id): return model.store.thread(id)?.title ?? "Thread"
        case .lane(let id):
            guard let lane = model.store.state.lanes.first(where: { $0.id == id }) else { return "Lane" }
            return "\(lane.repoName) · \(lane.branch)"
        }
    }
}

/// Drag payload for reordering tabs (a plain string, so no custom pasteboard type needs declaring).
enum TabDrag {
    static let prefix = "ccx-tab:"

    static func encode(_ tab: TabID) -> String {
        switch tab {
        case .thread(let id): prefix + "thread:" + id
        case .lane(let id): prefix + "lane:" + id
        }
    }

    static func decode(_ s: String) -> TabID? {
        guard s.hasPrefix(prefix) else { return nil }
        let rest = s.dropFirst(prefix.count)
        if rest.hasPrefix("thread:") { return .thread(String(rest.dropFirst(7))) }
        if rest.hasPrefix("lane:") { return .lane(String(rest.dropFirst(5))) }
        return nil
    }
}
