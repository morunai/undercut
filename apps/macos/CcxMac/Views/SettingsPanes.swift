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
        .task { await load() }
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
