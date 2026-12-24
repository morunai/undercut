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
            RadialGradient(colors: [Chrome.working.opacity(0.16), .clear], center: .top, startRadius: 10, endRadius: 520)
                .ignoresSafeArea()
            WindowDragArea().frame(maxWidth: .infinity, maxHeight: 40).frame(maxHeight: .infinity, alignment: .top)

            VStack(spacing: 26) {
                AppMark()
                VStack(spacing: 8) {
                    Text("Welcome to \(Brand.name)")
                        .font(.system(size: 28, weight: .semibold))
                        .foregroundStyle(Chrome.textPrimary)
                    Text("Your Claude Code sessions, organized by project and kept running in the background.\nClose the window or restart the app: your conversations and tabs stay.")
                        .font(.system(size: 13.5))
                        .foregroundStyle(Chrome.textSecondary)
                        .multilineTextAlignment(.center)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                }

                VStack(alignment: .leading, spacing: 12) {
                    ForEach(daemon.steps, id: \.0) { step, state in
                        StepRow(title: step.rawValue, state: state)
                    }
                    if let f = daemon.foreign {
                        ForeignNotice(foreign: f)
                    }
                    if daemon.installComplete {
                        Divider().opacity(0.5)
                        ReadinessRows()
                    } else if daemon.daemonTools == nil, let prereq = daemon.prerequisites, !prereq.missing.isEmpty {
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
                .frame(width: 440, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Color.white.opacity(0.04)))
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Color.white.opacity(0.07)))

                Group {
                    if daemon.installComplete, daemon.foreign != nil {
                        HStack(spacing: 10) {
                            Button("Keep Using It") { finish() }.buttonStyle(SecondaryButtonStyle())
                            Button { Task { await daemon.switchOver() } } label: { BusyLabel("Switch Over", busy: daemon.switchingOver) }
                                .disabled(daemon.switchingOver)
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

                Text("\(Brand.name) runs Claude Code in a private tmux server and a small background service (launchd). You can remove both in Settings.")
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
            Text("\(Brand.name) is already running on this Mac")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(Color.ccxStatusWorkingFg)
            Text("Its background service was started outside the app. You can keep using it, or switch over to the one that comes with the app, which starts at login and restarts itself. Your Claude sessions keep running.")
                .font(.system(size: 11.5))
                .foregroundStyle(Chrome.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.ccxStatusWorkingTint))
        .help("Process \(foreign.pid)\(foreign.version.map { ", version \($0)" } ?? "")")
    }
}

/// The app icon, still: a stable brand mark while setup runs (no animation to catch mid-frame).
private struct AppMark: View {
    var body: some View {
        Image(nsImage: NSApp.applicationIconImage)
            .resizable()
            .interpolation(.high)
            .frame(width: 96, height: 96)
            .shadow(color: .black.opacity(0.45), radius: 16, y: 8)
            .accessibilityLabel(Brand.name)
    }
}

/// "Service running" and "Ready to start Claude" as two checks (Q9); what is missing, with the fix.
private struct ReadinessRows: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let daemon = model.daemon
        VStack(alignment: .leading, spacing: 10) {
            StepRow(title: "Service running", state: model.store.isConnected || daemon.readiness?.service == true ? .done : .running)
            StepRow(title: "Ready to start Claude",
                    state: daemon.readiness == nil && daemon.daemonTools == nil ? .running : daemon.readyForClaude ? .done : .failed)
                .accessibilityIdentifier("onboarding.readyForClaude")
            ForEach(daemon.blockingTools, id: \.name) { tool in
                VStack(alignment: .leading, spacing: 6) {
                    Text(ToolCopy.title(tool, backendInShell: daemon.backendOnlyInShell)).font(.system(size: 12, weight: .semibold)).foregroundStyle(Color.ccxStatusNeedsInputFg)
                    Text(ToolCopy.detail(tool, backendInShell: daemon.backendOnlyInShell)).font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                    if tool.name == .tmux, DaemonManager.brewPath() == nil {
                        GuidedSteps(steps: ["Open brew.sh and copy its one install line into Terminal (this installs Homebrew).",
                                            "Come back here: an “Install tmux” button appears.",
                                            "Or install tmux any other way (MacPorts: sudo port install tmux), then click Recheck."])
                    }
                    PrerequisiteActions(tool: tool)
                    if daemon.installingTool != nil || !daemon.installOutput.isEmpty, tool.name == .tmux {
                        InstallLog(text: daemon.installOutput, running: daemon.installingTool != nil)
                    }
                    if let f = daemon.installFailure, tool.name == .tmux {
                        Text(f).font(.system(size: 11.5)).foregroundStyle(Color.ccxStatusFailedFg)
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 8).fill(Color.ccxStatusNeedsInputTint))
                .padding(.leading, 28)
            }
        }
    }
}

enum ToolCopy {
    /// `backendInShell`: the shell profile sets an API key, Bedrock or Vertex, which the service does not get.
    static func title(_ t: Prerequisite, backendInShell: Bool = false) -> String {
        if t.name == .claude, t.path != nil, backendInShell { return "\(Brand.name) can't see Claude Code's sign-in" }
        return switch t.name {
        case .tmux: t.path == nil ? "tmux isn't installed" : "tmux is too old (\(t.version ?? "?"); \(Brand.name) needs \(t.minVersion ?? "3.2") or newer)"
        case .claude: t.path == nil ? "Claude Code isn't installed" : "Claude Code isn't signed in"
        case .git: "git isn't installed"
        }
    }

    static func detail(_ t: Prerequisite, backendInShell: Bool = false) -> String {
        if t.name == .claude, t.path != nil, backendInShell { return shellBackend }
        return switch t.name {
        case .tmux: "\(Brand.name) keeps every Claude session in a private tmux server so nothing stops when the window closes."
        case .claude: t.path == nil
            ? "\(Brand.name) runs the real Claude Code. Install it, then click Recheck."
            : "Sign in once: \(Brand.name) opens a terminal running claude; follow its steps, then click Recheck. An API key, Bedrock or Vertex set in your shell profile goes in the env block of ~/.claude/settings.json instead."
        case .git: "Apple's developer tools include git. macOS installs them in a few minutes."
        }
    }

    static let shellBackend = "Your shell profile sets an API key, Bedrock or Vertex, but the background service does not read it. Put those variables in the env block of ~/.claude/settings.json, then click Recheck."
}

private struct GuidedSteps: View {
    var steps: [String]
    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            ForEach(Array(steps.enumerated()), id: \.offset) { i, step in
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text("\(i + 1).").font(.system(size: 11, weight: .semibold)).foregroundStyle(Chrome.textTertiary)
                    Text(step).font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }
}

private struct InstallLog: View {
    var text: String
    var running: Bool
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if running {
                HStack(spacing: 6) { ProgressView().controlSize(.mini); Text("Installing with Homebrew…").font(.system(size: 11)) }
            }
            ScrollView {
                Text(text.isEmpty ? " " : text).font(.system(size: 10, design: .monospaced)).foregroundStyle(Chrome.textTertiary)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .defaultScrollAnchor(.bottom)
            .frame(height: 70)
            .padding(6)
            .background(RoundedRectangle(cornerRadius: 6).fill(Color.black.opacity(0.35)))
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
        case "claude": "Claude Code — install it from claude.com/code, then reopen \(Brand.name)."
        case "tmux": "tmux — available from Homebrew (brew.sh) or MacPorts."
        case "git": "git — macOS offers to install it the first time a developer tool is needed."
        default: tool
        }
    }
}

/// What to say and offer for protected folders the daemon cannot read yet (onboarding step and in-app banner).
enum FolderAccessCopy {
    static func title(_ folders: [FolderAccess]) -> String {
        "Allow \(Brand.name) to access your \(names(folders))"
    }

    static func detail(_ folders: [FolderAccess]) -> String {
        let n = folders.reduce(0) { $0 + $1.projects }
        let projects = n == 1 ? "A project is" : "\(n) projects are"
        if folders.contains(where: { $0.status == .denied }) {
            return "\(projects) there, and macOS was told not to allow it. Turn \(Brand.name) on in System Settings › Privacy & Security › Files & Folders."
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
        if daemon.fullDiskAccess?.status == .denied {
            Button("Full Disk Access…") { daemon.openFullDiskAccessSettings() }.buttonStyle(SecondaryButtonStyle())
                .help("Turn on Undercut Helper there and macOS stops asking about each folder. Settings › Background Service says more.")
        }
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
