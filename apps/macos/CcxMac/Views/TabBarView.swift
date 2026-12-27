import SwiftUI

/// Open threads as tabs, in the title bar row: click selects, ⌘W / × / middle-click closes, drag reorders,
/// "+" opens the new-thread menu.
struct TabBarView: View {
    @Environment(AppModel.self) private var model
    @State private var width: CGFloat = 0
    /// The window fills the screen: no traffic lights to keep clear of.
    @State private var fullScreen = false

    /// Whether the tabs scroll: past a handful, and before that when the bar has less than about 130 pt for each
    /// (a narrow window, the Info panel open): with less, only a letter or two of a title is left.
    /// `width` is the whole bar's, 0 before it is measured.
    static func scrolls(tabs: Int, width: CGFloat, sidebarHidden: Bool = false) -> Bool {
        if tabs > 6 { return true }
        // Beside the tabs: +, the room to drag the window, the Info button; with the sidebar hidden also its button.
        let room = width - 138 - (sidebarHidden ? 110 : 0)
        return width > 0 && CGFloat(tabs) * 130 > max(room, 0)
    }

    private var scrolls: Bool {
        Self.scrolls(tabs: model.tabs.tabs.count, width: width, sidebarHidden: model.columnVisibility == .detailOnly)
    }

    private var tabStrip: some View {
        HStack(spacing: 3) {
            // Which one is selected is told to each: read by all of them, every switch would draw them all again.
            let selected = model.inboxOpen || model.landingShown ? nil : model.selectedTab
            ForEach(model.tabs.tabs, id: \.self) { tab in
                TabItem(tab: tab, selected: tab == selected, compact: scrolls).id(tab)
            }
        }
    }

    private static let fade: CGFloat = 16

    /// Every tab by name: some are scrolled out of sight.
    private var allTabs: some View {
        Menu {
            Picker("Tabs", selection: Binding(get: { model.selectedTab }, set: { if let tab = $0 { model.select(tab) } })) {
                ForEach(model.tabs.tabs, id: \.self) { Text(model.title(of: $0)).tag(Optional($0)) }
            }
            .pickerStyle(.inline)
            .labelsHidden()
        } label: {
            Image(systemName: "chevron.down").font(.system(size: 10, weight: .bold)).foregroundStyle(Chrome.textSecondary)
                .modifier(BarHighlight())
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("All Tabs")
        .accessibilityLabel("All Tabs")
    }

    var body: some View {
        HStack(spacing: 6) {
            if model.columnVisibility == .detailOnly {
                // Sidebar hidden: keep clear of the traffic lights.
                if !fullScreen { Color.clear.frame(width: 70, height: 1) }
                BarButton(symbol: "sidebar.left", help: "Show Sidebar (⌃⌘S)") { model.toggleSidebar() }
            }
            // Tabs shrink like Safari's; where they no longer fit they scroll instead of pushing the window wider than it is.
            if !scrolls {
                tabStrip
                    .padding(.vertical, 5)
                    .layoutPriority(1)
            } else {
                ScrollViewReader { proxy in
                    ScrollView(.horizontal, showsIndicators: false) {
                        tabStrip.padding(.vertical, 5).padding(.horizontal, Self.fade)
                    }
                    // Tabs go under a soft edge, not a cut.
                    .mask(HStack(spacing: 0) {
                        LinearGradient(colors: [.clear, .black], startPoint: .leading, endPoint: .trailing).frame(width: Self.fade)
                        Color.black
                        LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing).frame(width: Self.fade)
                    })
                    .onAppear { if let t = model.selectedTab { proxy.scrollTo(t) } }
                    .onChange(of: model.selectedTab) { if let t = model.selectedTab { withAnimation { proxy.scrollTo(t) } } }
                }
                .layoutPriority(1)
                allTabs
            }
            PlusMenuButton()
            WindowDragArea().frame(minWidth: 24, maxWidth: .infinity, maxHeight: .infinity)
            BarButton(symbol: "sidebar.right", help: "Info Panel (⌘B)", active: model.agentsPanelOpen) {
                model.toggleAgentsPanel()
            }
            .padding(.trailing, 8)
        }
        .padding(.leading, 8)
        .frame(height: 40)
        .background(WindowDragArea())
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .onAppear { fullScreen = model.window?.styleMask.contains(.fullScreen) == true }
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.willEnterFullScreenNotification)) { note in
            if (note.object as? NSWindow) === model.window { fullScreen = true }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didExitFullScreenNotification)) { note in
            if (note.object as? NSWindow) === model.window { fullScreen = false }
        }
    }
}

/// "+": click = New Terminal (the default); the chevron opens the menu with the other kinds.
struct PlusMenuButton: View {
    @Environment(AppModel.self) private var model
    @State private var hover = false

    var body: some View {
        HStack(spacing: 0) {
            Button { model.newHomeTerminal() } label: {
                Image(systemName: "plus")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Chrome.textSecondary)
                    .frame(width: 26, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(model.daemon.supports("terminals.home") ? "New Terminal in your home folder" : "New Terminal (⌘T)")
            // A terminal dragged here leaves its project.
            .dropDestination(for: String.self) { items, _ in
                guard let id = items.first.flatMap(ThreadDrag.threadId),
                      model.store.canMoveTerminal(id, toProject: nil) else { return false }
                Task { await model.store.moveTerminal(id, toProject: nil) }
                return true
            }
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
    var selected: Bool
    var compact = false
    @State private var hover = false
    @State private var dropTarget = false
    @State private var editing = false
    @State private var draft = ""

    var body: some View {
        let dropAfter = dropTarget && model.draggedTab.map { model.dropsAfter(tab, dragged: $0) } == true
        HStack(spacing: 7) {
            icon
            if editing {
                CaptureField(captureId: "tab-rename", placeholder: "Name", text: $draft,
                             font: .systemFont(ofSize: 12.5, weight: .medium), textColor: NSColor(Chrome.textPrimary),
                             selectAll: true, accessibilityId: "tab.renameField",
                             onSubmit: { _ in commitRename() }, onEscape: { cancelRename() },
                             onFocusLost: { if editing { commitRename() } })
                    .frame(width: 150, height: 17)
                    .padding(.horizontal, 4)
                    .background(RoundedRectangle(cornerRadius: 4).fill(Color.black.opacity(0.35)))
                    .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(Color.ccxAccentDefault.opacity(0.8)))
            } else {
                Text(title)
                    .font(.system(size: 12.5, weight: selected ? .medium : .regular))
                    .foregroundStyle(selected ? Chrome.textPrimary : Chrome.textSecondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(minWidth: 24, maxWidth: compact ? 130 : 180, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .help(title)
                if model.split == tab {
                    Image(systemName: "rectangle.split.2x1").font(.system(size: 9.5)).foregroundStyle(Chrome.textTertiary)
                        .help("Shown side by side")
                }
            }
            TabCloseButton(help: "Close Tab (⌘W)", label: "Close tab") { model.close(tab) }
                .opacity(hover || selected ? 1 : 0)
        }
        .padding(.leading, 10)
        .padding(.trailing, 3)
        .frame(height: 28)
        .background(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(selected ? Chrome.tabSelected : hover ? Chrome.tabHover : .clear)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .strokeBorder(selected ? Color.white.opacity(0.07) : .clear)
        )
        .overlay(alignment: dropAfter ? .trailing : .leading) {
            if dropTarget {
                Capsule().fill(Color.ccxAccentDefault).frame(width: 2).offset(x: dropAfter ? 2.5 : -2.5)
            }
        }
        .overlay(MiddleClickCatcher { model.close(tab) })
        .contentShape(Rectangle())
        .gesture(TapGesture().onEnded { model.select(tab) })
        // Double-click renames in place (Enter commits, Esc cancels).
        .simultaneousGesture(TapGesture(count: 2).onEnded { beginRename() })
        .onHover { hover = $0 }
        .draggable(TabDrag.encode(tab)) {
            Text(title).font(.system(size: 12.5)).padding(6).background(.regularMaterial, in: .rect(cornerRadius: 6))
                .onAppear { model.draggedTab = tab }
        }
        .dropDestination(for: String.self) { items, _ in
            guard let dragged = items.first.flatMap(TabDrag.decode), dragged != tab else { return false }
            model.dropTab(dragged, on: tab)
            return true
        } isTargeted: { dropTarget = $0 }
        .contextMenu {
            Button("Close Tab") { model.close(tab) }
            Button("Close Other Tabs") { model.closeOtherTabs(tab) }
            if case .thread(let id) = tab, let t = model.store.thread(id) {
                Divider()
                ThreadMenuItems(thread: t, rename: beginRename)
            }
        }
        .accessibilityElement(children: editing ? .contain : .combine)
        .accessibilityLabel(title)
        .accessibilityAddTraits(selected ? [.isSelected, .isButton] : .isButton)
        .accessibilityAction { model.select(tab) }
        .accessibilityAction(named: "Close tab") { model.close(tab) }
        .accessibilityAction(named: "Rename") { beginRename() }
        .onChange(of: model.renamingTab) {
            if model.renamingTab == tab {
                model.renamingTab = nil
                beginRename()
            }
        }
    }

    private func beginRename() {
        guard case .thread(let id) = tab, let t = model.store.thread(id) else { return }
        draft = t.title
        editing = true
    }

    private func commitRename() {
        guard editing else { return }
        editing = false
        guard case .thread(let id) = tab else { return }
        let name = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty, name != model.store.thread(id)?.title {
            Task { await model.store.renameThread(id, to: name) }
        }
        model.focusMain(tab)
    }

    private func cancelRename() {
        editing = false
        model.focusMain(tab)
    }

    @ViewBuilder private var icon: some View {
        switch tab {
        case .thread(let id):
            if let color = model.groupColor(forThread: id) {
                RoundedRectangle(cornerRadius: 2, style: .continuous).fill(color.base).frame(width: 7, height: 7)
                    .help("In a group")
                    .padding(.trailing, -2)
            }
            ThreadMarkView(threadId: id)
                .iconPicker(.tab(id), threadId: id, edge: .bottom)
        case .lane:
            Image(systemName: "arrow.triangle.branch").font(.system(size: 10, weight: .semibold)).foregroundStyle(Chrome.textTertiary)
        case .file:
            Image(systemName: "doc.richtext").font(.system(size: 10, weight: .semibold)).foregroundStyle(Chrome.textTertiary)
        }
    }

    private var title: String { model.title(of: tab) }
}

extension AppModel {
    func title(of tab: TabID) -> String {
        switch tab {
        case .thread(let id): return store.thread(id)?.title ?? "Thread"
        case .lane(let id):
            guard let lane = store.state.lanes.first(where: { $0.id == id }) else { return "Lane" }
            return "\(lane.repoName) · \(lane.branch)"
        case .file(let path): return (path as NSString).lastPathComponent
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
        case .file(let path): prefix + "file:" + path
        }
    }

    static func decode(_ s: String) -> TabID? {
        guard s.hasPrefix(prefix) else { return nil }
        let rest = s.dropFirst(prefix.count)
        if rest.hasPrefix("thread:") { return .thread(String(rest.dropFirst(7))) }
        if rest.hasPrefix("lane:") { return .lane(String(rest.dropFirst(5))) }
        if rest.hasPrefix("file:") { return .file(String(rest.dropFirst(5))) }
        return nil
    }
}
