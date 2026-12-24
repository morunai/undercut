import SwiftUI

/// Above the sidebar's footer: a newer version, its progress, or why it did not work.
struct UpdateNotice: View {
    var updates = AppUpdates.shared
    @Environment(\.openURL) private var openURL

    var body: some View {
        if let release = updates.notice {
            HStack(spacing: 8) {
                Image(systemName: isFailed ? "exclamationmark.triangle.fill" : "arrow.down.circle.fill")
                    .font(.system(size: 13))
                    .foregroundStyle(isFailed ? Color.ccxStatusFailedDot : Color.ccxAccentDefault)
                VStack(alignment: .leading, spacing: 3) {
                    Button { openURL(release.page) } label: {
                        Text("\(Brand.name) \(release.version)").font(.system(size: 12, weight: .medium)).foregroundStyle(Chrome.textPrimary)
                    }
                    .buttonStyle(.plain)
                    .help("What's New")
                    status
                }
                Spacer(minLength: 4)
                if !updates.isBusy {
                    Button(isFailed ? "Retry" : updates.isInstalled ? "Update" : "Download") { Task { await updates.install() } }
                        .controlSize(.small)
                        .help("\(Brand.name) quits and opens again. Your sessions keep running.")
                    CardCloseButton(help: "Not Now", label: "Hide this version") { updates.dismiss() }
                }
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(Color.white.opacity(0.05)))
            .padding(.horizontal, 10).padding(.bottom, 8)
            .accessibilityElement(children: .contain)
        }
    }

    private var isFailed: Bool { if case .failed = updates.phase { true } else { false } }

    @ViewBuilder private var status: some View {
        switch updates.phase {
        case .downloading(let done):
            ProgressView(value: min(1, done)).progressViewStyle(.linear).controlSize(.small)
        case .installing:
            Text("Installing…").modifier(Small())
        case .failed(let why):
            Text(why).modifier(Small()).lineLimit(4).help(why)
        case .idle, .checking:
            Text("New version").modifier(Small())
        }
    }

    private struct Small: ViewModifier {
        func body(content: Content) -> some View { content.font(.system(size: 11)).foregroundStyle(Chrome.textSecondary) }
    }
}

/// Settings › Background Service: the app's version and when it looks for a new one.
struct UpdateSettings: View {
    @Bindable var updates = AppUpdates.shared

    var body: some View {
        Section {
            LabeledContent("Version", value: updates.running)
            Toggle("Look for new versions", isOn: $updates.automatic)
            HStack {
                Button(updates.available == nil ? "Check Now" : updates.isInstalled ? "Update to \(updates.available!.version)" : "Download \(updates.available!.version)") {
                    Task { if updates.available == nil { await updates.check(asked: true) } else { await updates.install() } }
                }
                .disabled(updates.isBusy)
                Spacer()
                if updates.isBusy { ProgressView().controlSize(.small) }
                Text(result).font(.system(size: 11.5)).foregroundStyle(.secondary).multilineTextAlignment(.trailing)
            }
        } header: {
            Text(Brand.name)
        } footer: {
            Text("Asks GitHub every few hours; nothing about you or your work is sent. A new version is installed only when you choose Update, and your sessions keep running.")
                .font(.system(size: 11)).foregroundStyle(.secondary)
        }
    }

    private var result: String {
        switch updates.phase {
        case .checking: "Checking…"
        case .downloading(let done): "Downloading… \(Int(min(1, done) * 100))%"
        case .installing: "Installing…"
        case .failed(let why): why
        case .idle:
            if updates.available == nil, let last = updates.lastCheck {
                "Up to date · checked \(last.formatted(.relative(presentation: .named)))"
            } else { "" }
        }
    }
}

enum UpdateCommand {
    /// Undercut › Check for Updates…: answers in a dialog, as elsewhere on the Mac.
    @MainActor static func run(_ updates: AppUpdates = .shared) async {
        if !updates.isBusy { await updates.check(asked: true) }
        let alert = NSAlert()
        if let release = updates.available {
            guard !updates.isBusy else { return }
            alert.messageText = "\(Brand.name) \(release.version) is available"
            alert.informativeText = "You have \(updates.running). \(Brand.name) quits and opens again; your sessions keep running."
            alert.addButton(withTitle: updates.isInstalled ? "Update" : "Download")
            alert.addButton(withTitle: "Not Now")
            if alert.runModal() == .alertFirstButtonReturn { await updates.install() }
        } else if case .failed(let why) = updates.phase {
            alert.messageText = "Couldn't check for updates"
            alert.informativeText = why
            alert.runModal()
        } else {
            alert.messageText = "You're up to date"
            alert.informativeText = "\(Brand.name) \(updates.running) is the newest version."
            alert.runModal()
        }
    }
}
