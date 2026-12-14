import SwiftUI

/// First launch: explains ccx in two sentences while the app installs its background service, then hands off to
/// "Add your first project". No commands to copy, nothing to configure.
struct OnboardingView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let daemon = model.daemon
        ZStack {
            LinearGradient(colors: [Color(red: 0.07, green: 0.07, blue: 0.09), Color(red: 0.10, green: 0.09, blue: 0.11)],
                           startPoint: .top, endPoint: .bottom)
                .ignoresSafeArea()
            RadialGradient(colors: [Chrome.claude.opacity(0.16), .clear], center: .top, startRadius: 10, endRadius: 520)
                .ignoresSafeArea()
            WindowDragArea().frame(maxWidth: .infinity, maxHeight: 40).frame(maxHeight: .infinity, alignment: .top)

            VStack(spacing: 26) {
                AppMark()
                VStack(spacing: 8) {
                    Text("Welcome to ccx")
                        .font(.system(size: 28, weight: .semibold))
                        .foregroundStyle(Chrome.textPrimary)
                    Text("Your Claude Code sessions, organised by project and kept alive in the background.\nClose the window, restart the app — nothing is lost.")
                        .font(.system(size: 13.5))
                        .foregroundStyle(Chrome.textSecondary)
                        .multilineTextAlignment(.center)
                        .lineSpacing(3)
                }

                VStack(alignment: .leading, spacing: 12) {
                    ForEach(daemon.steps, id: \.0) { step, state in
                        StepRow(title: step.rawValue, state: state)
                    }
                    if let f = daemon.foreign {
                        ForeignNotice(foreign: f)
                    }
                    if let prereq = daemon.prerequisites, !prereq.missing.isEmpty {
                        MissingTools(missing: prereq.missing)
                    }
                    if daemon.installComplete, !daemon.foldersNeedingAccess.isEmpty {
                        FolderAccessNotice(folders: daemon.foldersNeedingAccess)
                    }
                    if let error = daemon.installError {
                        Text(error)
                            .font(.system(size: 12))
                            .foregroundStyle(Color.ccxStatusFailedFg)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(18)
                .frame(width: 400, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Color.white.opacity(0.04)))
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Color.white.opacity(0.07)))

                Group {
                    if daemon.installComplete, daemon.foreign != nil {
                        HStack(spacing: 10) {
                            Button("Keep Using It") { finish() }.buttonStyle(SecondaryButtonStyle())
                            Button("Switch Over") { Task { await daemon.switchOver() } }
                                .buttonStyle(PrimaryButtonStyle())
                                .keyboardShortcut(.defaultAction)
                        }
                    } else if daemon.installComplete {
                        Button {
                            finish()
                            if model.store.state.projects.isEmpty { model.addProject() }
                        } label: {
                            Text(model.store.state.projects.isEmpty ? "Add Your First Project…" : "Get Started")
                                .frame(minWidth: 200)
                        }
                        .buttonStyle(PrimaryButtonStyle())
                        .keyboardShortcut(.defaultAction)
                    } else if daemon.installError != nil {
                        Button("Try Again") { Task { await daemon.retrySetup() } }
                            .buttonStyle(PrimaryButtonStyle())
                    } else {
                        Text("Setting things up — this takes a few seconds.")
                            .font(.system(size: 12))
                            .foregroundStyle(Chrome.textTertiary)
                    }
                }
                .frame(height: 30)

                Text("ccx runs Claude Code in a private tmux server and a small background service (launchd). You can remove both in Settings.")
                    .font(.system(size: 11))
                    .foregroundStyle(Chrome.textTertiary)
                    .multilineTextAlignment(.center)
                    .frame(width: 420)
            }
            .padding(40)
        }
    }
}

private extension OnboardingView {
    func finish() {
        withAnimation(.easeOut(duration: 0.25)) { model.daemon.finishOnboarding() }
    }
}

/// Setup found a ccx daemon that launchd did not start (e.g. `ccx daemon` in a terminal) on the port.
private struct ForeignNotice: View {
    var foreign: DaemonManager.ForeignDaemon

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("ccx is already running on this Mac")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(Color.ccxStatusWorkingFg)
            Text("A ccx daemon\(foreign.version.map { " (version \($0))" } ?? "") was started outside the app (pid \(String(foreign.pid))). You can keep using it, or switch over to the one that comes with the app — it starts at login and restarts itself. Switching stops only the daemon; your Claude sessions keep running.")
                .font(.system(size: 11.5))
                .foregroundStyle(Chrome.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.ccxStatusWorkingTint))
    }
}

private struct AppMark: View {
    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .fill(LinearGradient(colors: [Color(white: 0.18), Color(white: 0.09)], startPoint: .topLeading, endPoint: .bottomTrailing))
                .frame(width: 84, height: 84)
                .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(Color.white.opacity(0.12)))
                .shadow(color: .black.opacity(0.5), radius: 18, y: 8)
            TimelineView(.periodic(from: .now, by: 0.125)) { ctx in
                Text(WorkingIndicator.glyph(at: ctx.date))
                    .font(.system(size: 38, weight: .regular))
                    .foregroundStyle(Chrome.claude)
            }
        }
    }
}

private struct StepRow: View {
    var title: String
    var state: DaemonManager.StepState

    var body: some View {
        HStack(spacing: 10) {
            ZStack {
                switch state {
                case .pending: Circle().strokeBorder(Color.white.opacity(0.2), lineWidth: 1.5)
                case .running: ProgressView().controlSize(.small)
                case .done: Image(systemName: "checkmark.circle.fill").foregroundStyle(Color.ccxStatusDoneDot)
                case .failed: Image(systemName: "xmark.circle.fill").foregroundStyle(Color.ccxStatusFailedDot)
                }
            }
            .font(.system(size: 15))
            .frame(width: 18, height: 18)
            Text(title)
                .font(.system(size: 13))
                .foregroundStyle(state == .pending ? Chrome.textTertiary : Chrome.textPrimary)
        }
    }
}

private struct MissingTools: View {
    var missing: [String]

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Also needed on this Mac: \(missing.joined(separator: ", "))")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(Color.ccxStatusNeedsInputFg)
            ForEach(missing, id: \.self) { tool in
                Text(help(tool)).font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary)
            }
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.ccxStatusNeedsInputTint))
    }

    private func help(_ tool: String) -> String {
        switch tool {
        case "claude": "Claude Code — install it from claude.com/code, then reopen ccx."
        case "tmux": "tmux — available from Homebrew (brew.sh) or MacPorts."
        case "git": "git — macOS offers to install it the first time a developer tool is needed."
        default: tool
        }
    }
}

/// What to say and offer for protected folders the daemon cannot read yet (onboarding step and in-app banner).
enum FolderAccessCopy {
    static func title(_ folders: [FolderAccess]) -> String {
        "Allow ccx to access your \(names(folders))"
    }

    static func detail(_ folders: [FolderAccess]) -> String {
        let n = folders.reduce(0) { $0 + $1.projects }
        let projects = n == 1 ? "A project is" : "\(n) projects are"
        if folders.contains(where: { $0.status == .denied }) {
            return "\(projects) there, and macOS was told not to allow it. Turn ccx on in System Settings › Privacy & Security › Files & Folders."
        }
        return "\(projects) there. macOS asks once: click Allow. Claude sessions there wait until then."
    }

    static func names(_ folders: [FolderAccess]) -> String {
        let list = folders.map(\.displayName)
        let joined = list.count <= 1 ? (list.first ?? "") : list.dropLast().joined(separator: ", ") + " and " + list.last!
        return folders.count == 1 && folders[0].kind != .volume && folders[0].kind != .icloud ? "\(joined) folder" : joined
    }

    /// Denied folders can only be changed in System Settings; pending ones are asked again.
    static func needsSettings(_ folders: [FolderAccess]) -> Bool { folders.contains { $0.status == .denied } }
}

/// The action for `FolderAccessCopy`: ask (macOS prompt) or open System Settings.
struct FolderAccessButton: View {
    @Environment(AppModel.self) private var model
    var folders: [FolderAccess]

    var body: some View {
        let daemon = model.daemon
        if FolderAccessCopy.needsSettings(folders) {
            Button("Open System Settings") { daemon.openFolderAccessSettings() }.buttonStyle(PrimaryButtonStyle())
        } else {
            Button("Allow Access…") { Task { await daemon.requestFolderAccess() } }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(daemon.requestingFolderAccess)
        }
    }
}

private struct FolderAccessNotice: View {
    var folders: [FolderAccess]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(FolderAccessCopy.title(folders))
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(Color.ccxStatusNeedsInputFg)
            Text(FolderAccessCopy.detail(folders))
                .font(.system(size: 11.5))
                .foregroundStyle(Chrome.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            FolderAccessButton(folders: folders)
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.ccxStatusNeedsInputTint))
        .accessibilityIdentifier("onboarding.folderAccess")
    }
}
