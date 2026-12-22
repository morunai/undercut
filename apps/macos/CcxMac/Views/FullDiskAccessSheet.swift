import SwiftUI

/// Asked when the app opens (after setup, on first launch) while the helper has no Full Disk Access: says what it is for,
/// opens the switch in System Settings and says when it is on. macOS lets only the user turn it on.
struct FullDiskAccessSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    /// System Settings was opened: say what to do there.
    @State var opened = false

    var body: some View {
        let on = model.daemon.fullDiskAccess?.status == .granted
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Image(systemName: on ? "checkmark" : "lock.open").font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(on ? Color.ccxStatusDoneDot : Color.ccxAccentDefault)
                    .frame(width: 30, height: 30)
                    .background(Circle().fill((on ? Color.ccxStatusDoneDot : Color.ccxAccentDefault).opacity(0.14)))
                Text(on ? "Full Disk Access is on" : "Stop macOS from asking about every folder?")
                    .font(.system(size: 15, weight: .semibold))
            }
            if on {
                if model.daemon.fullDiskAccess?.sessions == false {
                    text("Terminals that were already open are covered after you restart this Mac.")
                } else {
                    text("Claude and your terminals can read your files. Updates keep this.")
                }
            } else {
                text("Turn on Full Disk Access for **Undercut Helper** once, and Claude and your terminals can open any folder without a question. Updates keep it on.")
                text("Every program you run in a terminal can then read nearly everything on this Mac, including Mail and Messages.")
                if opened { steps }
            }
            HStack {
                if !on {
                    Button("Don't Ask Again") { model.neverOfferFullDiskAccess(); dismiss() }
                        .help("It stays in Settings › Background Service")
                }
                Spacer()
                if on {
                    Button("Done") { dismiss() }.keyboardShortcut(.defaultAction).buttonStyle(.borderedProminent)
                } else {
                    Button("Not Now") { dismiss() }.keyboardShortcut(.cancelAction)
                    Button("Open System Settings") { opened = true; model.daemon.openFullDiskAccessSettings() }
                        .keyboardShortcut(.defaultAction).buttonStyle(.borderedProminent)
                }
            }
        }
        .padding(20)
        .task {
            while !Task.isCancelled, model.daemon.fullDiskAccess?.status != .granted {
                try? await Task.sleep(for: .seconds(1))
                await model.daemon.refreshHealth()
            }
        }
    }

    private var steps: some View {
        HStack(alignment: .top, spacing: 8) {
            ProgressView().controlSize(.small)
            VStack(alignment: .leading, spacing: 6) {
                Text("In System Settings, turn on **Undercut Helper**. This window notices it.")
                if let helper = model.daemon.fullDiskAccessHelper {
                    HStack(spacing: 8) {
                        Text("Not in the list? Drag it there.").foregroundStyle(Chrome.textSecondary)
                        Button("Show Helper in Finder") { NSWorkspace.shared.activateFileViewerSelecting([helper]) }.controlSize(.small)
                    }
                }
            }
            .font(.system(size: 12)).fixedSize(horizontal: false, vertical: true)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.white.opacity(0.04)))
    }

    private func text(_ s: LocalizedStringKey) -> some View {
        Text(s).font(.system(size: 12)).foregroundStyle(Chrome.textSecondary).fixedSize(horizontal: false, vertical: true)
    }
}
