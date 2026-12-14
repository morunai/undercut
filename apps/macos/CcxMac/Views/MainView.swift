import SwiftUI

/// The main window: translucent sidebar, tab bar in the title-bar row, the selected tab, optional inspector.
struct MainView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        ZStack {
            NavigationSplitView(columnVisibility: $model.columnVisibility) {
                SidebarView()
                    .frame(minWidth: 220)
                    .navigationSplitViewColumnWidth(min: 220, ideal: 260, max: 380)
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
        } else if let tab = model.selectedTab {
            TabContent(tab: tab)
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

private struct ToastView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let toast = model.store.toast {
            HStack(spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Color.ccxStatusFailedDot)
                Text(toast.message).font(.system(size: 12.5)).foregroundStyle(Chrome.textPrimary).lineLimit(3)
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
                try? await Task.sleep(for: .seconds(6))
                if model.store.toast?.id == toast.id { model.store.toast = nil }
            }
        }
    }
}
