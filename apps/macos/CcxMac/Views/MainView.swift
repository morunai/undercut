import SwiftUI

/// The main window: translucent sidebar, tab bar in the title-bar row, the selected tab, optional inspector.
struct MainView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        ZStack {
            NavigationSplitView(columnVisibility: $model.columnVisibility) {
                SidebarView()
                    .frame(minWidth: 200)
                    .background(GeometryReader { geo in
                        Color.clear.onChange(of: geo.size.width) { model.noteSidebarWidth(geo.size.width) }
                    })
                    .navigationSplitViewColumnWidth(min: 200, ideal: model.initialSidebarWidth, max: 480)
                    .toolbar(removing: .sidebarToggle)
            } detail: {
                VStack(spacing: 0) {
                    TabBarView()
                    if let f = model.daemon.foreign, !model.daemon.showsOnboarding {
                        Banner(symbol: "arrow.triangle.2.circlepath", tint: .ccxStatusWorkingDot,
                               title: "Another ccx daemon is running (pid \(String(f.pid))\(f.version.map { ", version \($0)" } ?? ""))",
                               detail: "It was started outside the app, so ccx can't keep it updated or restart it after a crash. Switching over stops it; your Claude sessions keep running.") {
                            Button("Not Now") { model.daemon.dismissForeign() }.buttonStyle(SecondaryButtonStyle())
                            Button("Switch Over") { Task { await model.daemon.switchOver() } }.buttonStyle(PrimaryButtonStyle())
                        }
                        .padding(.horizontal, 10).padding(.bottom, 6)
                    }
                    let folders = model.daemon.foldersNeedingAccess
                    if !folders.isEmpty, !model.daemon.showsOnboarding {
                        Banner(symbol: "folder.badge.questionmark", tint: .ccxStatusNeedsInputDot,
                               title: FolderAccessCopy.title(folders), detail: FolderAccessCopy.detail(folders)) {
                            FolderAccessButton(folders: folders)
                        }
                        .padding(.horizontal, 10).padding(.bottom, 6)
                        .accessibilityIdentifier("banner.folderAccess")
                    }
                    ConnectionBanner()
                    if model.daemon.installComplete || model.daemon.phase == .ready, !model.daemon.showsOnboarding {
                        ReadinessBanner()
                    }
                    if let r = model.recoveryToShow, !model.daemon.showsOnboarding {
                        RecoveryBanner(recovery: r).padding(.horizontal, 10).padding(.bottom, 6)
                    }
                    DetailBody()
                }
                .background(Color.ccxSurfaceBase)
                .inspector(isPresented: Binding(get: { model.rightPanel != nil },
                                                set: { if !$0 { model.rightPanel = nil } })) {
                    InspectorView()
                        .inspectorColumnWidth(min: 260, ideal: 320, max: 480)
                }
            }
            .navigationSplitViewStyle(.balanced)

            if model.daemon.showsOnboarding {
                OnboardingView()
                    .transition(.opacity)
            }
            if model.paletteOpen {
                CommandPalette()
            }
        }
        .toolbarBackground(.hidden, for: .windowToolbar)
        .sheet(item: $model.sheet) { req in
            SheetHost(request: req)
        }
        .overlay(alignment: .bottom) { ToastView() }
        .frame(minWidth: 820, minHeight: 480)
        .onAppear { model.start() }
        .preferredColorScheme(.dark)
    }
}

private struct DetailBody: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let store = model.store
        if !store.hasLoaded && !model.daemon.showsOnboarding {
            VStack(spacing: 10) {
                ProgressView().controlSize(.small)
                Text(model.daemon.phase == .upgrading ? "Updating ccx's background service…" : "Starting ccx…")
                    .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if case .unavailable(let why) = model.daemon.phase, !store.isConnected {
            EmptyState(symbol: "bolt.horizontal.circle", title: "ccx's background service isn't running", text: why) {
                Button("Try Again") { Task { await model.daemon.start() } }.buttonStyle(PrimaryButtonStyle())
            }
        } else if store.state.projects.isEmpty && store.isConnected {
            EmptyState(symbol: "folder.badge.plus", title: "Add your first project",
                       text: "Pick a git repository, or a folder of repositories. Threads you start there — and claude sessions in any terminal — show up here.") {
                Button("Add Project…") { model.addProject() }.buttonStyle(PrimaryButtonStyle())
            }
        } else if let pid = model.projectLanding, let project = store.project(pid) {
            ProjectLanding(project: project)
        } else if let tab = model.selectedTab {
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
        } else {
            EmptyState(symbol: "terminal", title: "Nothing open",
                       text: "Pick a thread in the sidebar, or start something new.") {
                HStack(spacing: 8) {
                    Button("New Terminal") { model.newThread(.terminal) }.buttonStyle(PrimaryButtonStyle())
                    Button("New Claude Thread") { model.newThread(.claude) }.buttonStyle(SecondaryButtonStyle())
                }
                Text("⌘T terminal · ⌘N Claude · ⌘K search").font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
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

private struct ConnectionBanner: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if model.store.hasLoaded, case .offline = model.store.connection, model.daemon.phase == .ready {
            HStack(spacing: 8) {
                ProgressView().controlSize(.mini)
                Text("Reconnecting to the daemon… Claude keeps running in the background.")
                    .font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary)
                Spacer()
                Button("Retry Now") { model.store.retryNow() }.buttonStyle(SecondaryButtonStyle())
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 5)
            .background(Color.ccxStatusFailedTint)
        }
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
        .overlay(alignment: .topTrailing) {
            if isSplit {
                BarButton(symbol: "xmark", help: "Close Split (⌘D)") { model.toggleSplit() }
                    .padding(.top, 5).padding(.trailing, 6)
            }
        }
        .simultaneousGesture(TapGesture().onEnded { model.splitFocused = isSplit })
    }
}

private struct ToastView: View {
    @Environment(AppModel.self) private var model
    @State private var showDetails = false

    var body: some View {
        if let toast = model.store.toast {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: toast.kind == .error ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                    .foregroundStyle(toast.kind == .error ? Color.ccxStatusFailedDot : Color.ccxStatusDoneDot)
                VStack(alignment: .leading, spacing: 4) {
                    Text(toast.message).font(.system(size: 12.5)).foregroundStyle(Chrome.textPrimary).lineLimit(4)
                        .fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 12) {
                        if let path = toast.revealPath {
                            Button("Reveal in Finder") { model.revealInFinder(path) }.buttonStyle(.link).font(.system(size: 11.5))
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
                Button { model.store.toast = nil } label: { Image(systemName: "xmark").font(.system(size: 10, weight: .bold)) }
                    .buttonStyle(.plain).foregroundStyle(Chrome.textSecondary)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(.regularMaterial, in: .rect(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.white.opacity(0.08)))
            .shadow(color: .black.opacity(0.3), radius: 14, y: 4)
            .padding(.bottom, 22)
            .frame(maxWidth: 520)
            .task(id: toast.id) {
                showDetails = false
                try? await Task.sleep(for: .seconds(toast.revealPath != nil || toast.details != nil ? 12 : 6))
                if model.store.toast?.id == toast.id, !showDetails { model.store.toast = nil }
            }
        }
    }
}
