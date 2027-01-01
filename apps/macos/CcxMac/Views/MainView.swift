import QuickLook
import SwiftUI

/// The main window: translucent sidebar, tab bar in the title-bar row, the selected tab, and the Info Panel over it.
struct MainView: View {
    @Environment(AppModel.self) private var model
    @State private var sidebarWidth: CGFloat = 284
    @State private var widthLoaded = false

    var body: some View {
        @Bindable var model = model
        WindowContent(minimum: CGSize(width: 820, height: 480)) {
            // A plain split (not NavigationSplitView): the sidebar is a full-height dark column under the traffic
            // lights, as in docs/design/sidebar/b.png, and the tab bar shares its top row.
            HStack(spacing: 0) {
                if model.columnVisibility != .detailOnly {
                    SidebarView()
                        .frame(width: sidebarWidth)
                        .overlay(alignment: .trailing) {
                            ColumnResizeHandle(width: $sidebarWidth, range: 220...480) { model.noteSidebarWidth($0) }
                                .offset(x: 3)
                        }
                        .zIndex(1)
                        .transition(.move(edge: .leading))
                }
                VStack(spacing: 0) {
                    TabBarView()
                    WindowNotices()
                    DetailBody()
                        .overlay(alignment: .topTrailing) {
                            if model.agentsPanelOpen { InfoCard().transition(.move(edge: .trailing).combined(with: .opacity)) }
                        }
                        .animation(.snappy(duration: 0.22), value: model.agentsPanelOpen)
                        .clipped()
                }
                .background(Color.ccxSurfaceBase)
                .ignoresSafeArea(.container, edges: .top)
            }
            .ignoresSafeArea(.container, edges: .top)

            if model.daemon.showsOnboarding {
                OnboardingView()
                    .transition(.opacity)
            }
            if model.paletteOpen {
                CommandPalette()
            }
        }
        .sheet(item: $model.sheet) { req in
            SheetHost(request: req)
        }
        .overlay(alignment: .bottom) {
            VStack(spacing: 0) {
                FileSendsView(sends: model.terminals.sends).padding(.bottom, model.store.toast == nil ? 22 : 8)
                ToastView()
            }
        }
        .focusedSceneValue(\.appModel, model)
        .background(WindowReader { model.window = $0 })
        .quickLookPreview(Bindable(model).shownRemoteFile)
        .onChange(of: model.shownRemoteFile) { old, new in if new != old, let old { MacFile.discard(old) } }
        .onAppear {
            if !widthLoaded { sidebarWidth = model.initialSidebarWidth; widthLoaded = true }
            model.start()
        }
        .preferredColorScheme(.dark)
    }
}

/// What the window shows, one over the other, with the least size the window may have. Like `ZStack` in
/// `.frame(minWidth:minHeight:)`, except that the least size is said without asking the content: AppKit wants to know it with
/// every layout of the window, and all of the sidebar, header and tabs were measured for it each time.
struct WindowContent: Layout {
    var minimum: CGSize

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        CGSize(width: max(minimum.width, proposal.width ?? 0), height: max(minimum.height, proposal.height ?? 0))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for view in subviews {
            view.place(at: CGPoint(x: bounds.midX, y: bounds.midY), anchor: .center, proposal: ProposedViewSize(bounds.size))
        }
    }

    // Nobody aligns to something inside the window; the default asks every view.
    func explicitAlignment(of guide: HorizontalAlignment, in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews,
                           cache: inout ()) -> CGFloat? { nil }
    func explicitAlignment(of guide: VerticalAlignment, in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews,
                           cache: inout ()) -> CGFloat? { nil }
}

/// What may be wrong when another Mac takes long.
private struct SlowRemoteHint: View {
    @State private var shows = false

    var body: some View {
        Text(RemoteMac.slowHint)
            .font(.system(size: 12)).foregroundStyle(Chrome.textTertiary)
            .multilineTextAlignment(.center)
            .frame(maxWidth: 300)
            .opacity(shows ? 1 : 0)
            .accessibilityHidden(!shows)
            .task {
                try? await Task.sleep(for: .seconds(8))
                if !Task.isCancelled { shows = true }
            }
    }
}

private struct DetailBody: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let store = model.store
        if case .unavailable(let why) = model.daemon.phase, !store.isConnected {
            EmptyState(symbol: "bolt.horizontal.circle",
                       title: model.remote.map { "Can't reach \($0.name)" } ?? "\(Brand.name)'s background service isn't running",
                       text: why) {
                Button(model.daemon.retrying ? "Trying…" : "Try Again") {
                    store.retryNow()
                    Task { await model.daemon.start() }
                }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(model.daemon.retrying)
            }
        } else if !store.hasLoaded && !model.daemon.showsOnboarding {
            VStack(spacing: 10) {
                ProgressView().controlSize(.small)
                Text(model.remote.map { "Connecting to \($0.name)…" }
                     ?? (model.daemon.phase == .upgrading ? "Updating \(Brand.name)'s background service…" : "Starting \(Brand.name)…"))
                    .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
                if model.isRemote { SlowRemoteHint() }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if store.state.projects.isEmpty && store.isConnected {
            EmptyState(symbol: "folder.badge.plus", title: "Add your first project",
                       text: "Pick any folder; in a git repository, threads can have a worktree each. Threads you start there — and claude sessions in any terminal — show up here.") {
                Button("Add Project…") { model.addProject() }.buttonStyle(PrimaryButtonStyle())
            }
        } else if model.inboxOpen {
            InboxView()
        } else if let pid = model.projectLanding, let project = store.project(pid) {
            ProjectLanding(project: project)
        } else if let path = model.worktreeLanding, let worktree = store.worktree(at: path) {
            WorktreeLanding(worktree: worktree)
        } else if let tab = model.selectedTab {
            ZStack(alignment: .trailing) {
                if let split = model.split {
                    HStack(spacing: 0) {
                        SplitPane(tab: tab, focused: !model.splitFocused, isSplit: false)
                            .frame(minWidth: 280, maxWidth: .infinity)
                        Rectangle().fill(Chrome.hairline).frame(width: 1)
                        SplitPane(tab: split, focused: model.splitFocused, isSplit: true)
                            .frame(minWidth: 280, maxWidth: .infinity)
                    }
                } else {
                    TabContent(tab: tab)
                }
                // A Markdown file over the right of the terminal, which keeps its size (no reflow) and the keyboard.
                if let path = model.visiblePeek {
                    MarkdownPeek(path: path)
                        .transition(.move(edge: .trailing).combined(with: .opacity))
                }
            }
            .animation(.snappy(duration: 0.22), value: model.visiblePeek)
        } else {
            let agent = CodingAgent.name(model.newThreadAgent(model.currentProjectId))
            EmptyState(symbol: "terminal", title: "Nothing open",
                       text: "Pick a thread in the sidebar, or start something new.") {
                HStack(spacing: 8) {
                    Button("New Terminal") { model.newThread(.terminal) }.buttonStyle(PrimaryButtonStyle())
                    Button("New \(agent) Thread") { model.newThread(.claude) }.buttonStyle(SecondaryButtonStyle())
                }
                Text("⌘T terminal · ⌘N \(agent) · ⌘K search").font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                    .padding(.top, 4)
            }
        }
    }
}

struct EmptyState<Actions: View>: View {
    var symbol: String
    var title: String
    var text: String
    @ViewBuilder var actions: Actions

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: symbol)
                .font(.system(size: 26, weight: .light))
                .foregroundStyle(Chrome.textTertiary)
                .frame(width: 56, height: 56)
                .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Color.white.opacity(0.05)))
            Text(title).font(.system(size: 16, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
            Text(text).font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
                .multilineTextAlignment(.center).frame(maxWidth: 380)
            actions.padding(.top, 4)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// What the window itself has to say above the tab, the most urgent first.
enum WindowNotice: Hashable, CaseIterable {
    case stalled, reconnecting, foreign, newer, folders, readiness, recovery, signIn

    /// `present`, in order. While the open thread waits for a permission, only the connection matters more than that.
    static func shown(_ present: Set<WindowNotice>, permissionWaits: Bool) -> [WindowNotice] {
        allCases.filter { present.contains($0) && (!permissionWaits || $0 == .stalled || $0 == .reconnecting) }
    }

    @MainActor static func present(_ model: AppModel) -> Set<WindowNotice> {
        let daemon = model.daemon, store = model.store
        guard !daemon.showsOnboarding else { return [] }
        var out: Set<WindowNotice> = []
        if daemon.phase == .ready {
            // Another Mac that stops answering is asleep or out of reach: nothing says that its service hangs.
            if store.hasLoaded, store.serviceStalled { out.insert(daemon.isRemote ? .reconnecting : .stalled) }
            else if store.isReconnecting { out.insert(.reconnecting) }
        }
        if daemon.foreign != nil { out.insert(.foreign) }
        if daemon.newerService { out.insert(.newer) }
        if !daemon.foldersNeedingAccess.isEmpty { out.insert(.folders) }
        if daemon.installComplete || daemon.phase == .ready {
            if model.showsSignInUnverified { out.insert(.signIn) }
            else if !daemon.readyForClaude, !daemon.blockingTools.isEmpty { out.insert(.readiness) }
        }
        if model.recoveryToShow != nil { out.insert(.recovery) }
        return out
    }
}

/// The most urgent notice; "+2" shows the others too.
struct WindowNotices: View {
    @Environment(AppModel.self) private var model
    @State private var all = false

    var body: some View {
        let waits = model.activeThread.map { model.store.state.pendingPermission(forThread: $0.id) != nil } ?? false
        let notices = WindowNotice.shown(WindowNotice.present(model), permissionWaits: waits)
        if let first = notices.first {
            VStack(spacing: 6) {
                HStack(spacing: 6) {
                    notice(first).frame(maxWidth: .infinity)
                    if notices.count > 1 {
                        Button(all ? "Less" : "+\(notices.count - 1)") { all.toggle() }
                            .buttonStyle(SecondaryButtonStyle()).controlSize(.small)
                            .help(all ? "Show only the first" : "Show \(notices.count - 1) more")
                            .accessibilityLabel(all ? "Show only the first notice" : "\(notices.count - 1) more notices")
                    }
                }
                if all { ForEach(notices.dropFirst(), id: \.self) { notice($0) } }
            }
            .padding(.horizontal, 10).padding(.bottom, 6)
        }
    }

    @ViewBuilder private func notice(_ kind: WindowNotice) -> some View {
        let daemon = model.daemon
        switch kind {
        case .stalled:
            Banner(symbol: "hourglass", tint: .ccxStatusNeedsInputDot, title: "\(Brand.name)'s background service isn't responding",
                   detail: "What you see may be out of date. Claude and your shells keep running.", compact: true) {
                Button("Check Again") {
                    Task { await model.store.checkHealth(); await daemon.refreshHealth() }
                    model.store.retryNow()
                }
                .buttonStyle(SecondaryButtonStyle())
            }
            .accessibilityIdentifier("banner.serviceStalled")
        case .reconnecting:
            // Out of reach only once another Mac stopped answering; a short drop is an ordinary reconnect.
            let unreachable = daemon.isRemote && model.store.serviceStalled
            Banner(symbol: "arrow.triangle.2.circlepath", tint: .ccxStatusNeedsInputDot,
                   title: unreachable ? "Can't reach \(daemon.remoteName ?? "it")" : "Reconnecting…",
                   detail: unreachable ? "Check that it's awake and that Tailscale is on." : "Claude keeps running in the background.",
                   compact: true) {
                Button("Retry Now") {
                    if daemon.isRemote { Task { await model.store.checkHealth() } }
                    model.store.retryNow()
                }
                .buttonStyle(SecondaryButtonStyle())
            }
        case .foreign:
            ForeignDaemonBanner()
        case .newer:
            Banner(symbol: "arrow.up.circle", tint: daemon.installError == nil ? .ccxStatusWorkingDot : .ccxStatusFailedDot,
                   title: "A newer \(Brand.name) service is running",
                   detail: daemon.installError ?? "This copy of \(Brand.name) is older. Update it, or replace the service with this copy's.",
                   compact: true) {
                Button("Not Now") { daemon.dismissNewerService() }.buttonStyle(SecondaryButtonStyle())
                Button("Replace") { Task { await daemon.replaceNewerService() } }.buttonStyle(SecondaryButtonStyle())
            }
            .accessibilityIdentifier("banner.newerService")
        case .folders:
            let folders = daemon.foldersNeedingAccess
            Banner(symbol: "folder.badge.questionmark", tint: .ccxStatusNeedsInputDot,
                   title: FolderAccessCopy.title(folders), detail: FolderAccessCopy.detail(folders)) {
                FolderAccessButton(folders: folders)
            }
            .accessibilityIdentifier("banner.folderAccess")
        case .readiness:
            if let tool = daemon.blockingTools.first { ReadinessBanner(tool: tool, backendInShell: daemon.backendOnlyInShell) }
        case .recovery:
            if let r = model.recoveryToShow { RecoveryBanner(recovery: r) }
        case .signIn:
            SignInUnverifiedNote()
        }
    }
}

/// A background service started outside the app: offer to replace it with the app's own, and say when that failed.
private struct ForeignDaemonBanner: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let daemon = model.daemon
        Banner(symbol: "arrow.triangle.2.circlepath", tint: daemon.installError == nil ? .ccxStatusWorkingDot : .ccxStatusFailedDot,
               title: daemon.installError == nil ? "Another copy of \(Brand.name)'s background service is running" : "Couldn't switch over",
               detail: daemon.installError ?? "It was started outside the app, which can't update or restart it. Switching over keeps your Claude sessions running.") {
            Button("Not Now") { daemon.dismissForeign() }.buttonStyle(SecondaryButtonStyle())
            Button { Task { await daemon.switchOver() } } label: {
                BusyLabel(daemon.installError == nil ? "Switch Over" : "Try Again", busy: daemon.switchingOver)
            }
            .buttonStyle(PrimaryButtonStyle())
        }
        .disabled(daemon.switchingOver)
        .help(daemon.foreign.map { "Process \($0.pid)\($0.version.map { v in ", version \(v)" } ?? "")" } ?? "")
        .accessibilityIdentifier("banner.foreign")
    }
}

/// One side of a ⌘D split: a thin bar with the tab's title (click focuses it) and the tab itself.
private struct SplitPane: View {
    @Environment(AppModel.self) private var model
    var tab: TabID
    var focused: Bool
    var isSplit: Bool

    var body: some View {
        VStack(spacing: 0) {
            TabContent(tab: tab)
        }
        .overlay(alignment: .top) {
            Rectangle().fill(focused ? Color.ccxAccentDefault : .clear).frame(height: 2)
        }
        // Close sits in the pane's header, after More, with its own hit area.
        .environment(\.isSplitPane, isSplit)
        .simultaneousGesture(TapGesture().onEnded { model.splitFocused = isSplit })
    }
}

private struct ToastView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showDetails = false
    @State private var hover = false

    /// A new toast, or the pointer came or went: the time starts again.
    private struct Timer: Equatable {
        var toast: UUID
        var paused: Bool
    }

    var body: some View {
        ZStack { card }
            .onChange(of: model.store.toast?.id) {
                showDetails = false
                hover = false
                if let toast = model.store.toast { AccessibilityNotification.Announcement(toast.message).post() }
            }
            .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: model.store.toast?.id)
    }

    @ViewBuilder private var card: some View {
        if let toast = model.store.toast {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: toast.kind == .error ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                    .foregroundStyle(toast.kind == .error ? Color.ccxStatusFailedDot : Color.ccxStatusDoneDot)
                VStack(alignment: .leading, spacing: 4) {
                    Text(toast.message).font(.system(size: 12.5)).foregroundStyle(Chrome.textPrimary).lineLimit(4)
                        .fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 12) {
                        if let path = toast.revealPath {
                            Button("Reveal in Finder") { model.revealInFinder(path) }.disabled(!model.canRevealInFinder).buttonStyle(.link).font(.system(size: 11.5))
                        }
                        if let link = toast.link {
                            Button("Open Link") {
                                NSWorkspace.shared.open(link)
                                model.store.toast = nil
                            }
                            .buttonStyle(.link).font(.system(size: 11.5))
                        }
                        if toast.kind == .error {
                            Button("Copy") { copy([toast.message, toast.details].compactMap { $0 }.joined(separator: "\n")) }
                                .buttonStyle(.link).font(.system(size: 11.5))
                        }
                        if toast.details != nil {
                            Button(showDetails ? "Hide Details" : "Details") { showDetails.toggle() }
                                .buttonStyle(.link).font(.system(size: 11.5))
                        }
                    }
                    if showDetails, let d = toast.details {
                        Text(d).font(.system(size: 11, design: .monospaced)).foregroundStyle(Chrome.textTertiary)
                            .textSelection(.enabled).lineLimit(6)
                    }
                }
                CardCloseButton { model.store.toast = nil }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(.regularMaterial, in: .rect(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.white.opacity(0.08)))
            .shadow(color: .black.opacity(0.3), radius: 14, y: 4)
            .padding(.bottom, 22)
            .frame(maxWidth: 520)
            .transition(.opacity)
            .onHover { hover = $0 }
            .task(id: Timer(toast: toast.id, paused: hover || showDetails)) {
                guard !hover, !showDetails else { return }
                try? await Task.sleep(for: .seconds(toast.seconds))
                if !Task.isCancelled, model.store.toast?.id == toast.id { model.store.toast = nil }
            }
        }
    }
}

/// A thin vertical drag handle that resizes the column to its left.
struct ColumnResizeHandle: View {
    @Binding var width: CGFloat
    var range: ClosedRange<CGFloat>
    var onEnd: (CGFloat) -> Void = { _ in }
    @State private var start: CGFloat?

    var body: some View {
        Color.clear
            .frame(width: 6)
            .contentShape(Rectangle())
            .onHover { inside in if inside { NSCursor.resizeLeftRight.push() } else { NSCursor.pop() } }
            .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .global)
                .onChanged { v in
                    let base = start ?? width
                    if start == nil { start = width }
                    width = min(max(base + v.translation.width, range.lowerBound), range.upperBound)
                }
                .onEnded { _ in
                    start = nil
                    onEnd(width)
                })
    }
}
