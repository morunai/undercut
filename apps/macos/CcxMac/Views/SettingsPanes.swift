import SwiftUI

/// Settings › Devices: paired phones (Q1), with Revoke, and Pair iPhone.
struct DevicesPane: View {
    @Environment(AppModel.self) private var model
    @State private var confirmRevoke: Device?
    @State private var message: String?

    var body: some View {
        let pairing = model.pairing
        Form {
            Section {
                if !pairing.devicesLoaded {
                    HStack { Spacer(); ProgressView().controlSize(.small); Spacer() }
                } else if pairing.devices.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("No paired devices").font(.system(size: 13, weight: .medium))
                        Text("Pair your iPhone to follow Claude, answer permission requests and send prompts when you're away from the Mac.")
                            .font(.system(size: 11.5)).foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 4)
                } else {
                    ForEach(pairing.devices, id: \.id) { d in
                        HStack(spacing: 10) {
                            Image(systemName: "iphone.gen3").font(.system(size: 16)).foregroundStyle(.secondary).frame(width: 22)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(d.name).font(.system(size: 13, weight: .medium))
                                Text(Self.detail(d)).font(.system(size: 11)).foregroundStyle(.secondary)
                            }
                            Spacer()
                            Button("Revoke…", role: .destructive) { confirmRevoke = d }
                        }
                        .padding(.vertical, 2)
                    }
                }
            } header: {
                Text("Paired Devices")
            } footer: {
                Text("A paired device reaches this Mac over Tailscale with its own key. Revoking it disconnects it at once.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
            Section {
                HStack {
                    Button("Pair Device…") {
                        model.sheet = .pairPhone
                        NSApp.windows.first { $0.identifier?.rawValue == "main" }?.makeKeyAndOrderFront(nil)
                    }
                    Spacer()
                    if let message { Text(message).font(.system(size: 11.5)).foregroundStyle(.secondary) }
                }
            }
        }
        .formStyle(.grouped)
        .task(id: model.store.devicesEpoch) { await pairing.loadDevices() }
        .confirmationDialog("Revoke “\(confirmRevoke?.name ?? "")”?", isPresented: Binding(
            get: { confirmRevoke != nil }, set: { if !$0 { confirmRevoke = nil } }), presenting: confirmRevoke) { d in
            Button("Revoke", role: .destructive) {
                Task { message = await pairing.revoke(d.id) ?? "“\(d.name)” can no longer connect." }
            }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("It is disconnected right away and needs to be paired again to reconnect.")
        }
    }

    static func detail(_ d: Device) -> String {
        var parts = ["Paired \(Format.ago(Date(timeIntervalSince1970: Double(d.createdAt) / 1000)))"]
        if let seen = d.lastSeenAt { parts.append("last seen \(Format.ago(Date(timeIntervalSince1970: Double(seen) / 1000)))") }
        if let node = d.node { parts.append(node) }
        if let login = d.login { parts.append(login) }
        return parts.joined(separator: " · ")
    }
}

/// Settings › Claude: what Claude Code may do without asking when Undercut starts it. Each step is confirmed on the way up.
struct ClaudePane: View {
    @Environment(AppModel.self) private var model
    @State private var settings: ClaudeLaunchSettings?
    @State private var problem: String?
    @State private var confirming: Step?
    @State private var busy = false

    private enum Step { case permissions, lastChecks }

    var body: some View {
        let supported = model.daemon.supports("settings.claude")
        Form {
            Section {
                Toggle(isOn: Binding(get: { settings?.skipPermissions ?? false }, set: { on in
                    if on { confirming = .permissions } else { save(skipPermissions: false, skipLastChecks: settings?.skipLastChecks == true && settings?.offerBypass == true) }
                })) {
                    label("Skip permission prompts",
                          "Claude edits files and runs commands without asking you first.", "--dangerously-skip-permissions")
                }
                .accessibilityIdentifier("settings.skipPermissions")
                if let offer = settings?.offerBypass {
                    // Started without prompts, a thread has it anyway.
                    Toggle(isOn: Binding(get: { offer || settings?.skipPermissions == true }, set: { on in
                        save(skipLastChecks: on && settings?.skipLastChecks == true, offerBypass: on)
                    })) {
                        label("Offer bypass with ⇧Tab",
                              "Claude starts as usual, and ⇧Tab can switch one thread to run without asking. Once you have accepted Claude Code's own warning about it.",
                              "--allow-dangerously-skip-permissions")
                    }
                    .disabled(settings?.skipPermissions == true)
                    .accessibilityIdentifier("settings.offerBypass")
                }
                Toggle(isOn: Binding(get: { settings?.skipLastChecks ?? false }, set: { on in
                    if on { confirming = .lastChecks } else { save(skipLastChecks: false) }
                })) {
                    label("Also skip the last safety checks",
                          "Commands Claude Code asks about even without prompts, like rm -rf on important folders, and Claude in Chrome on any site, run without asking too. Questions and plans still wait for you.",
                          "CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1")
                }
                .disabled(settings?.skipPermissions != true && settings?.offerBypass != true)
                .accessibilityIdentifier("settings.skipLastChecks")
                if !supported { Text("Update the background service to change this.").font(.system(size: 11.5)).foregroundStyle(.orange) }
                if let problem { Text(problem).font(.system(size: 11.5)).foregroundStyle(.orange) }
            } header: {
                Text("Permissions")
            } footer: {
                Text("For threads \(Brand.name) starts on this Mac, also from your iPhone. Threads already running keep what they started with until Claude is started again; the last safety checks change for them at once. A rule of your own that asks about commands still asks. A claude you type in a terminal starts as you typed it. The last safety checks are skipped only while a thread runs without prompts.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
            .disabled(!supported || settings == nil || busy)
        }
        .formStyle(.grouped)
        // Again once the service answers or is back: opened too early, the pane would stay off.
        .task(id: "\(supported)-\(model.store.connectionEpoch)") { await load() }
        .confirmationDialog(confirming == .lastChecks ? "Skip the last safety checks too?" : "Let Claude work without asking?",
                            isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
                            presenting: confirming) { step in
            Button("Turn On", role: .destructive) { if step == .lastChecks { save(skipLastChecks: true) } else { save(skipPermissions: true) } }
            Button("Cancel", role: .cancel) {}
        } message: { step in
            Text(step == .lastChecks
                 ? "Nothing stands between a mistake and your files then. Keep a backup of what matters."
                 : "Claude can change and delete files and run any command as you. Text it reads on the web or in a repository can mislead it. The first time, Claude Code asks you to accept this in the terminal.")
        }
    }

    private func label(_ title: String, _ detail: String, _ technical: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(.system(size: 13))
            Text(detail).font(.system(size: 11.5)).foregroundStyle(.secondary)
            Text(technical).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(.tertiary).textSelection(.enabled)
        }
    }

    private func load() async {
        guard model.daemon.supports("settings.claude") else { return }
        do {
            settings = try await model.api.claudeSettings()
            problem = nil
        } catch {
            problem = ErrorText.humanize(error).sentence
        }
    }

    /// What is left out stays as it is.
    private func save(skipPermissions: Bool? = nil, skipLastChecks: Bool? = nil, offerBypass: Bool? = nil) {
        guard let now = settings else { return }
        let next = ClaudeLaunchSettings(offerBypass: offerBypass ?? now.offerBypass, skipLastChecks: skipLastChecks ?? now.skipLastChecks,
                                        skipPermissions: skipPermissions ?? now.skipPermissions)
        busy = true
        Task {
            do {
                settings = try await model.api.setClaudeSettings(next)
                problem = nil
            } catch {
                problem = ErrorText.humanize(error).sentence
            }
            busy = false
        }
    }
}

/// Settings › Outside Sessions (Q2b): ccx's hooks in Claude Code's user settings, with explicit consent showing
/// exactly what changes.
struct IntegrationPane: View {
    @Environment(AppModel.self) private var model
    @State private var settings: OutsideSessionsSettings?
    @State private var problem: String?
    @State private var consent = false
    @State private var busy = false
    @State private var result: String?

    var body: some View {
        Form {
            Section {
                Toggle(isOn: Binding(get: { settings?.enabled ?? false }, set: { _ in consent = true })) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Show Claude sessions from other terminals").font(.system(size: 13))
                        Text("Sessions you start in Warp, iTerm, Terminal or VS Code appear in \(Brand.name), and Move into \(Brand.name) knows which conversation each one writes.")
                            .font(.system(size: 11.5)).foregroundStyle(.secondary)
                    }
                }
                .disabled(settings == nil || busy)
                .accessibilityIdentifier("settings.outsideSessions")
                if settings?.partial == true {
                    Label("Only partly set up. Turn it off and on again to repair it.", systemImage: "exclamationmark.triangle")
                        .font(.system(size: 11.5)).foregroundStyle(.orange)
                }
                if let settings {
                    LabeledContent("Claude Code settings file", value: Format.shortPath(settings.settingsPath))
                }
                if let problem { Text(problem).font(.system(size: 11.5)).foregroundStyle(.orange) }
                if let result { Text(result).font(.system(size: 11.5)).foregroundStyle(.secondary) }
            } footer: {
                Text("This changes Claude Code's own user settings, so it is never done without asking. Your own hooks and settings stay; turning it off removes only what \(Brand.name) added.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
        .task(id: model.store.connectionEpoch) { await load() }
        .sheet(isPresented: $consent) {
            if let settings {
                OutsideSessionsConsent(settings: settings) { apply(!settings.enabled) }
            }
        }
    }

    private func load() async {
        do {
            settings = try await model.api.outsideSessions()
            problem = nil
        } catch {
            problem = ErrorText.humanize(error).sentence
        }
    }

    private func apply(_ enabled: Bool) {
        busy = true
        Task {
            do {
                let r = try await model.api.setOutsideSessions(enabled: enabled)
                result = enabled
                    ? "On. \(r.backupPath.map { "A copy of the settings from before is at \(Format.shortPath($0))." } ?? "")"
                    : "Off. \(Brand.name)'s entries were removed from Claude Code's settings."
                await load()
            } catch {
                problem = ErrorText.humanize(error).sentence
            }
            busy = false
        }
    }
}

private struct OutsideSessionsConsent: View {
    @Environment(\.dismiss) private var dismiss
    var settings: OutsideSessionsSettings
    var confirm: () -> Void

    var body: some View {
        let turningOn = !settings.enabled
        VStack(alignment: .leading, spacing: 12) {
            Text(turningOn ? "Let \(Brand.name) edit Claude Code's settings?" : "Remove \(Brand.name) from Claude Code's settings?")
                .font(.system(size: 15, weight: .semibold))
            Text(turningOn
                 ? "To see sessions started in other terminals, \(Brand.name) adds its hooks to Claude Code's user settings. Every claude you run anywhere will then report to \(Brand.name) on this Mac. These changes will be made:"
                 : "These entries will be removed. Your own hooks and settings stay:")
                .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary).fixedSize(horizontal: false, vertical: true)
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(settings.changes.enumerated()), id: \.offset) { _, c in
                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                        Image(systemName: c.action == .remove ? "minus.circle" : c.action == .unchanged ? "equal.circle" : "plus.circle")
                            .font(.system(size: 11)).foregroundStyle(c.action == .remove ? Color.ccxActionDestructiveText : Color.ccxAccentDefault)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(c.description).font(.system(size: 12))
                            Text(Format.shortPath(c.path)).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Chrome.textTertiary)
                        }
                    }
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 8).fill(Color.white.opacity(0.04)))
            if turningOn {
                Text("A copy of the settings file is kept before the first change. You can turn this off any time.")
                    .font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary)
            }
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(SecondaryButtonStyle())
                Button(turningOn ? "Turn On" : "Turn Off") { confirm(); dismiss() }
                    .buttonStyle(PrimaryButtonStyle())
                    .accessibilityIdentifier("outside.confirm")
            }
        }
        .padding(20)
        .frame(width: 480)
        .preferredColorScheme(.dark)
    }
}

/// Uninstall the background service: what stays and, as an explicit choice inside the confirmation, the data.
struct UninstallSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var confirm: (_ removeData: Bool) -> Void
    @State private var removeData = false
    @State private var size: String?

    var body: some View {
        let state = model.store.state
        VStack(alignment: .leading, spacing: 12) {
            Text("Uninstall \(Brand.name)'s background service?").font(.system(size: 15, weight: .semibold))
            Text("Stops the service and removes it and the `ccx` command. Claude sessions running right now are not stopped.")
                .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary).fixedSize(horizontal: false, vertical: true)
            VStack(alignment: .leading, spacing: 6) {
                Toggle(isOn: $removeData) {
                    Text("Also delete \(Brand.name)'s data").font(.system(size: 12.5, weight: .medium))
                }
                .toggleStyle(.checkbox)
                .accessibilityIdentifier("uninstall.removeData")
                Text("\(Format.shortPath(model.config.home.path))\(size.map { " · \($0)" } ?? ""): \(state.projects.count) project\(state.projects.count == 1 ? "" : "s"), \(state.threads.count) thread\(state.threads.count == 1 ? "" : "s") and their tab layout, \(model.pairing.devices.count) paired device\(model.pairing.devices.count == 1 ? "" : "s"), logs.")
                    .font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary).fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, 20)
                Text("Your project folders, git worktrees and Claude Code's own conversation history are never deleted.")
                    .font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary).fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, 20)
            }
            .padding(10)
            .background(RoundedRectangle(cornerRadius: 8).fill(removeData ? Color.ccxActionDestructiveBg.opacity(0.12) : Color.white.opacity(0.04)))
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(SecondaryButtonStyle())
                Button(removeData ? "Uninstall and Delete Data" : "Uninstall", role: .destructive) {
                    confirm(removeData)
                    dismiss()
                }
                .buttonStyle(PrimaryButtonStyle())
            }
        }
        .padding(20)
        .frame(width: 460)
        .preferredColorScheme(.dark)
        .task {
            let home = model.config.home
            size = await Task.detached { Self.folderSize(home) }.value
        }
    }

    nonisolated static func folderSize(_ url: URL) -> String? {
        guard let e = FileManager.default.enumerator(at: url, includingPropertiesForKeys: [.totalFileAllocatedSizeKey]) else { return nil }
        var total = 0
        for case let f as URL in e {
            total += (try? f.resourceValues(forKeys: [.totalFileAllocatedSizeKey]).totalFileAllocatedSize) ?? 0
        }
        return ByteCountFormatter.string(fromByteCount: Int64(total), countStyle: .file)
    }
}
