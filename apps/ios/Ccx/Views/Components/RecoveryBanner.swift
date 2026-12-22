import SwiftUI

/// What the daemon's last recovery stopped and which conversations continue (QA Q7, `recovery` event /
/// `StateSnapshot.recovery`). Shown once per recovery (dismissed by its `at`), as a list section.
struct RecoveryBanner: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @AppStorage("ccx.recovery.dismissedAt") private var dismissedAt = 0
    @State private var resuming: Set<String> = []

    var body: some View {
        if let info = store.state.recovery, info.at > dismissedAt, info.windowsRecreated > 0 || !info.stopped.isEmpty {
            Section {
                VStack(alignment: .leading, spacing: CCXSpace.s12) {
                    HStack(alignment: .top, spacing: CCXSpace.s10) {
                        Image(systemName: "arrow.triangle.2.circlepath")
                            .font(.system(size: 17, weight: .semibold))
                            .foregroundStyle(CCXStatus.needsInput.fg)
                        VStack(alignment: .leading, spacing: CCXSpace.s4) {
                            Text(RecoveryText.title(info))
                                .font(CCXFont.bodyStrong)
                                .foregroundStyle(Color.ccxTextPrimary)
                            Text(RecoveryText.summary(info))
                                .font(CCXFont.meta)
                                .foregroundStyle(Color.ccxTextSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer(minLength: 0)
                        Button { dismissedAt = info.at } label: {
                            Image(systemName: "xmark").font(.system(size: 12, weight: .semibold))
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(Color.ccxTextTertiary)
                        .accessibilityLabel("Dismiss")
                        .accessibilityIdentifier("recovery.dismiss")
                    }
                    if !info.stopped.isEmpty {
                        VStack(alignment: .leading, spacing: CCXSpace.s4) {
                            ForEach(info.stopped, id: \.threadID) { s in
                                Label {
                                    Text("\(s.title) · \(RecoveryText.stopped(s))")
                                } icon: {
                                    Image(systemName: "stop.circle")
                                }
                                .font(CCXFont.meta)
                                .foregroundStyle(Color.ccxTextTertiary)
                                .lineLimit(1)
                            }
                        }
                    }
                    let split = info.resumeSplit { store.state.thread($0) }
                    if !split.ready.isEmpty {
                        Text("Ready to resume")
                            .font(CCXFont.meta).foregroundStyle(Color.ccxTextTertiary)
                            .accessibilityIdentifier("recovery.readyHeader")
                    }
                    // Verified against the thread as it is now (QA P1): a resume that ended at once is ready to resume.
                    ForEach(split.ready + split.running, id: \.threadID) { r in
                        let running = split.running.contains { $0.threadID == r.threadID }
                        HStack(spacing: CCXSpace.s8) {
                            Image(systemName: running ? "checkmark.circle.fill" : "bubble.left.and.text.bubble.right")
                                .foregroundStyle(running ? CCXStatus.done.fg : Color.ccxTextSecondary)
                            Text(r.title)
                                .font(CCXFont.row)
                                .foregroundStyle(Color.ccxTextPrimary)
                                .lineLimit(1)
                            Spacer(minLength: CCXSpace.s8)
                            if running {
                                Button("Open") { open(r.threadID) }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                            } else {
                                Button {
                                    resume(r.threadID)
                                } label: {
                                    if resuming.contains(r.threadID) { ProgressView().controlSize(.small) } else { Text("Resume") }
                                }
                                .buttonStyle(.borderedProminent).tint(Color.ccxAccentSolid)
                                .controlSize(.small)
                                .disabled(resuming.contains(r.threadID) || store.isOffline)
                                .accessibilityIdentifier("recovery.resume.\(r.threadID)")
                            }
                        }
                    }
                }
                .padding(.vertical, CCXSpace.s6)
                .listRowBackground(RoundedRectangle(cornerRadius: CCXRadius.xl, style: .continuous)
                    .fill(CCXStatus.needsInput.tint)
                    .padding(.horizontal, CCXSpace.s8))
                .listRowSeparator(.hidden)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("recovery.banner")
            }
        }
    }

    private func open(_ threadId: String) {
        guard let t = store.state.thread(threadId) else { return }
        router.openThread(threadId, projectId: t.projectID)
    }

    private func resume(_ threadId: String) {
        resuming.insert(threadId)
        Task {
            if await store.resume(threadId) { open(threadId) }
            resuming.remove(threadId)
        }
    }
}

enum RecoveryText {
    static func title(_ info: RecoveryInfo) -> String {
        switch info.reason {
        case .tmuxLost: "\(Brand.name) rebuilt your terminals"
        case .startup: "\(Brand.name) restored your terminals"
        }
    }

    /// Plain: these processes did not survive; the conversations and the organisation did.
    static func summary(_ info: RecoveryInfo) -> String {
        var parts: [String] = []
        switch info.reason {
        case .tmuxLost: parts.append("The terminal server on your Mac stopped.")
        case .startup: parts.append("The terminals were gone when \(Brand.name) started (restart or crash).")
        }
        let n = info.stopped.count
        if n > 0 { parts.append("What ran in \(n) tab\(n == 1 ? "" : "s") stopped and didn't come back.") }
        if info.agentsInterrupted > 0 {
            parts.append("\(info.agentsInterrupted) background task\(info.agentsInterrupted == 1 ? " was" : "s were") interrupted.")
        }
        if !info.resumable.isEmpty { parts.append("Conversations are saved:") }
        return parts.joined(separator: " ")
    }

    static func stopped(_ s: RecoveryStopped) -> String {
        var what: [String] = []
        if s.processes.contains(.claude) { what.append(s.wasWorking == true ? "Claude, mid-reply" : "Claude") }
        if s.processes.contains(.shell) { what.append("shell and what ran in it") }
        return what.isEmpty ? "stopped" : what.joined(separator: ", ") + " stopped"
    }
}
