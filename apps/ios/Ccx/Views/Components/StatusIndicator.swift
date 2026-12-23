import SwiftUI

extension ThreadStatus {
    var label: String {
        switch self {
        case .working: "Working"
        case .needsInput: "Needs input"
        case .idle: "Idle"
        case .exited: "Exited"
        case .dormant: "Resumes when opened"
        case .done: "Done"
        case .failed: "Failed"
        }
    }
}

extension AgentStatus {
    var label: String {
        switch self {
        case .starting: "Starting"
        case .running: "Running"
        case .done: "Done"
        case .failed: "Failed"
        case .stopped: "Stopped"
        case .interrupted: "Interrupted"
        }
    }
}

/// Status glyph from the shared status map (patterns §1.1): SF Symbol + colour + label. Working breathes,
/// needs-input pulses (the only status that pulses); both go static under Reduce Motion or when stale.
struct StatusIndicator: View {
    var status: ThreadStatus
    var size: CGFloat = Metrics.statusIcon
    var live = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let s = status.ccxStatus
        let animate = live && !reduceMotion
        Image(systemName: status == .dormant ? "circle.dashed" : s.symbolName)
            .font(.system(size: size, weight: .semibold))
            .foregroundStyle(s.dot)
            .symbolEffect(.breathe, options: .repeating, isActive: animate && s == .working)
            .symbolEffect(.pulse, options: .repeating, isActive: animate && s == .needsInput)
            .frame(width: size + 2, height: size + 2)
            .accessibilityLabel(status.label)
    }
}

/// Small status dot for agent capsules and rows.
struct AgentStatusDot: View {
    var color: Color
    var label: String

    init(status: AgentStatus) {
        color = status.ccxStatus.dot
        label = status.label
    }

    /// The "main" capsule mirrors the thread's own status.
    init(threadStatus: ThreadStatus) {
        color = threadStatus.ccxStatus.dot
        label = threadStatus.label
    }

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: Metrics.statusDot, height: Metrics.statusDot)
            .accessibilityLabel(label)
    }
}

/// Which Mac we're talking to and whether it answers: a dot on its icon, in words while it doesn't. Its menu names the
/// Mac, retries, or switches to another one.
struct ConnectionPill: View {
    @Environment(AppStore.self) private var store
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @State private var changing = false

    var body: some View {
        Menu {
            Section(text) {
                if let endpoint = model.endpoint { Text(endpoint.baseURL.absoluteString) }
                Button("Reconnect", systemImage: "arrow.clockwise") { Task { await store.retry() } }
            }
            MacChoices(disconnecting: $changing)
            if model.notificationsDenied {
                Section {
                    Button("Notifications Are Off", systemImage: "bell.slash") {
                        if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
                    }
                    .accessibilityIdentifier("connection.notificationsOff")
                }
            }
        } label: {
            HStack(spacing: CCXSpace.s6) {
                Image(systemName: "laptopcomputer")
                    .foregroundStyle(Color.ccxTextPrimary)
                    .overlay(alignment: .bottomTrailing) {
                        Circle().fill(color)
                            .frame(width: Metrics.statusDot, height: Metrics.statusDot)
                            .offset(x: 2, y: 2)
                    }
                if !connected {
                    Text(text).font(CCXFont.label).foregroundStyle(Color.ccxTextSecondary)
                }
            }
        }
        .accessibilityLabel("Connection")
        .accessibilityIdentifier("connection.pill")
        .accessibilityValue(text)
        .confirmsDaemonChange($changing)
    }

    private var connected: Bool {
        if case .connected = store.connection { return true }
        return false
    }

    private var text: String {
        switch store.connection {
        case .connecting: "Connecting"
        case .connected(let label): label
        case .offline: "Offline"
        }
    }

    private var color: Color {
        switch store.connection {
        case .connecting: CCXStatus.idle.dot
        case .connected: CCXStatus.done.dot
        case .offline: CCXStatus.failed.dot
        }
    }
}

/// What to say while offline: whether the Mac doesn't answer, or this iPhone has no network to ask it over.
struct OfflineNotice: Equatable {
    var title: String
    var detail: String
    /// The same in the banner's one line, and what its Retry menu and VoiceOver add.
    var banner: String
    var bannerDetail: String
    var symbol: String
    /// Trying again by hand can help.
    var showsRetry: Bool

    static func of(reason: String, phoneOffline: Bool) -> OfflineNotice {
        phoneOffline
            ? OfflineNotice(title: "This iPhone is offline",
                            detail: "Reconnect to Wi-Fi or cellular. \(Brand.name) reconnects by itself.",
                            banner: "This iPhone is offline", bannerDetail: "Reconnects when the network is back",
                            symbol: "wifi.slash", showsRetry: false)
            : OfflineNotice(title: "Can't reach your Mac",
                            detail: "Check that \(Brand.name) is running on your Mac and Tailscale is connected. Retrying automatically.\n\(reason)",
                            banner: "Offline · retrying", bannerDetail: reason,
                            symbol: "wifi.exclamationmark", showsRetry: true)
    }
}

/// Daemon unreachable: shown instead of an empty list so "offline" never
/// looks like "no projects".
struct OfflineView: View {
    @Environment(AppStore.self) private var store
    @Environment(AppModel.self) private var model

    var body: some View {
        let reason = if case .offline(let reason) = store.connection { reason } else { "" }
        let notice = OfflineNotice.of(reason: reason, phoneOffline: model.phoneOffline)
        ContentUnavailableView {
            Label(notice.title, systemImage: notice.symbol)
        } description: {
            Text(notice.detail)
        } actions: {
            if notice.showsRetry {
                Button { Task { await store.retry() } } label: {
                    Label(store.retrying ? "Retrying…" : "Retry", systemImage: "arrow.clockwise")
                }
                .buttonStyle(.primaryAction)
                .disabled(store.retrying)
            }
        }
    }
}

/// One quiet line under the bar while the Mac can't be reached, over content that is still shown (stale): in the layout, so
/// it covers nothing, and never for a blip (`AppStore.blipGrace`). First it says that the app is reconnecting, then what
/// happened, with Retry now, or another Mac when held. This iPhone being offline itself has no Retry.
struct ConnectionBanner: View {
    @Environment(AppStore.self) private var store
    @Environment(AppModel.self) private var model
    @State private var changing = false
    /// What is on screen; it follows with an animation that the content below moves with.
    @State private var shown: Line?
    @State private var appeared = false

    private enum Line: Equatable {
        case reconnecting
        case offline(OfflineNotice)
    }

    private var current: Line? {
        if case .offline(let reason) = store.connection {
            return .offline(OfflineNotice.of(reason: reason, phoneOffline: model.phoneOffline))
        }
        return store.isReconnecting ? .reconnecting : nil
    }

    var body: some View {
        let current = current
        // The stack is there without a line too: the question outlives it when the connection comes back meanwhile.
        VStack(spacing: 0) {
            if let line = appeared ? shown : current { row(line) }
        }
        .onChange(of: current, initial: true) {
            if appeared {
                withAnimation(.smooth) { shown = current }
            } else {
                (shown, appeared) = (current, true)
            }
        }
        .confirmsDaemonChange($changing)
    }

    private func row(_ line: Line) -> some View {
        HStack(spacing: CCXSpace.s6) {
            switch line {
            case .reconnecting:
                Text("Reconnecting…")
            case .offline(let notice):
                Image(systemName: notice.symbol).accessibilityHidden(true)
                Text(notice.banner)
                    .lineLimit(1)
                    .accessibilityHint(notice.bannerDetail)
                if notice.showsRetry { retryButton(notice) }
            }
        }
        .font(CCXFont.label)
        .foregroundStyle(Color.ccxTextSecondary)
        .padding(.horizontal, CCXSpace.s16)
        .frame(maxWidth: .infinity, minHeight: CCXSize.controlLg)
        .background(Color.ccxSurfaceBase)
        .transition(.opacity)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(line == .reconnecting ? "banner.reconnecting" : "banner.offline")
    }

    private func retryButton(_ notice: OfflineNotice) -> some View {
        Menu {
            Section(notice.bannerDetail) {
                Button("Retry now", systemImage: "arrow.clockwise") { retry() }
            }
            MacChoices(disconnecting: $changing)
        } label: {
            Text(store.retrying ? "Retrying…" : "Retry")
                .font(CCXFont.label.weight(.semibold))
                .foregroundStyle(store.retrying ? Color.ccxTextTertiary : .ccxTextPrimary)
                .padding(.horizontal, CCXSpace.s8)
                .frame(minWidth: Metrics.minTap, minHeight: Metrics.minTap)
                .contentShape(.rect)
                .padding(.vertical, (CCXSize.controlLg - Metrics.minTap) / 2)
        } primaryAction: {
            retry()
        }
        .buttonStyle(.plain)
        .disabled(store.retrying)
        .accessibilityIdentifier("banner.retry")
    }

    private func retry() {
        Task { await store.retry() }
    }
}

/// In a menu: the paired Macs, one more, and leaving the one in use.
private struct MacChoices: View {
    @Environment(AppModel.self) private var model
    @Binding var disconnecting: Bool

    var body: some View {
        if model.canChangeMac {
            if model.macs.count > 1 {
                Picker("Mac", selection: Binding(get: { model.endpoint?.baseURL }, set: { url in
                    if let mac = model.macs.first(where: { $0.baseURL == url }) { model.use(mac) }
                })) {
                    ForEach(model.macs, id: \.baseURL) { Text($0.name).tag(Optional($0.baseURL)) }
                }
                .pickerStyle(.inline)
            }
            Section {
                Button("Pair Another Mac…", systemImage: "plus") { model.addMac() }
                    .accessibilityIdentifier("connection.addMac")
                Button("Disconnect from This Mac…", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) {
                    disconnecting = true
                }
                .accessibilityIdentifier("connection.disconnect")
            }
        }
    }
}

private struct DaemonChangeConfirmation: ViewModifier {
    @Environment(AppModel.self) private var model
    @Binding var isPresented: Bool

    func body(content: Content) -> some View {
        content.confirmationDialog("Disconnect from \(model.endpoint?.macName ?? "your Mac")?", isPresented: $isPresented,
                                   titleVisibility: .visible) {
            Button("Disconnect", role: .destructive) { model.disconnect() }
                .accessibilityIdentifier("connection.disconnect.confirm")
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This iPhone forgets its pairing. To connect again you need a new code from the Mac. Nothing on the Mac stops.")
        }
    }
}

extension View {
    /// "Disconnect from This Mac…" erases the saved connection, and only the Mac can give a new one: ask first.
    func confirmsDaemonChange(_ isPresented: Binding<Bool>) -> some View {
        modifier(DaemonChangeConfirmation(isPresented: isPresented))
    }
}

/// Section header used by lists.
struct SectionLabel: View {
    var text: String

    var body: some View {
        Text(text)
            .font(.subheadline.weight(.semibold))
            .textCase(nil)
            .foregroundStyle(Color.ccxTextSecondary)
    }
}
