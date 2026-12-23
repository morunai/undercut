import SwiftUI

// The GitHub pull request of a thread's branch, as both apps show it: "⇡ 128 ✓". Shared with the Mac.

// The generated structs are immutable value types.
extension PullRequest: Identifiable, Equatable, @unchecked Sendable {
    public var id: String { url }

    public static func == (a: PullRequest, b: PullRequest) -> Bool {
        a.url == b.url && a.number == b.number && a.title == b.title && a.state == b.state && a.checks == b.checks
            && a.repository == b.repository && a.branch == b.branch
    }
}

extension PullRequest {
    /// Its page; nil for anything but one on GitHub (what comes over the wire is opened with a click).
    var link: URL? {
        guard let link = URL(string: url), link.scheme == "https", link.host() == "github.com" else { return nil }
        return link
    }

    var isOpen: Bool { state == .pullRequestStateOpen || state == .draft }

    var stateText: String {
        switch state {
        case .pullRequestStateOpen: "open"
        case .draft: "draft"
        case .merged: "merged"
        case .closed: "closed"
        }
    }

    /// Checks matter until it is merged or closed.
    var checksText: String? {
        guard isOpen else { return nil }
        return switch checks {
        case .running: "checks running"
        case .passed: "checks passed"
        case .failed: "checks failed"
        case nil: nil
        }
    }

    /// "Pull request 128, open, checks passed".
    var spoken: String { ["Pull request \(number)", stateText, checksText].compactMap { $0 }.joined(separator: ", ") }

    var symbol: String { state == .merged ? "arrow.triangle.merge" : "arrow.triangle.pull" }

    var tint: Color {
        switch state {
        case .pullRequestStateOpen: .ccxStatusDoneFg
        case .draft: .ccxTextTertiary
        case .merged: .ccxGroupVioletText
        case .closed: .ccxStatusFailedFg
        }
    }
}

/// The number, coloured by state, with its checks. Tapping it opens the pull request; a thread with several (the worktrees
/// of a workspace thread) shows the most relevant one, "+2" for the others and all of them in its context menu.
/// Nothing at all for a thread without one.
struct PullRequestBadge: View {
    enum Style {
        /// Bare, in a dense list row.
        case plain
        /// In a capsule: headers, and rows with room.
        case chip
    }

    var pullRequests: [PullRequest]
    var style: Style = .chip
    @Environment(\.openURL) private var openURL
    @State private var hover = false

    var body: some View {
        if let pr = pullRequests.first {
            Button { if let link = pr.link { openURL(link) } } label: { label(pr) }
                .buttonStyle(.plain)
                .fixedSize()
                .onHover { hover = $0 }
                .help(pullRequests.map(Self.tooltip).joined(separator: "\n"))
                .contextMenu { PullRequestMenuItems(pullRequests: pullRequests) }
                .accessibilityLabel(pr.spoken + (pullRequests.count > 1 ? ", and \(pullRequests.count - 1) more" : ""))
                .accessibilityHint("Opens it on GitHub")
                .accessibilityIdentifier("pull-request")
        }
    }

    private func label(_ pr: PullRequest) -> some View {
        HStack(spacing: 3) {
            Image(systemName: pr.symbol).font(.system(size: size - 1.5, weight: .semibold))
            Text(String(pr.number)).strikethrough(pr.state == .closed).monospacedDigit()
            if let checks = pr.checks, pr.isOpen { ChecksMark(checks: checks, size: size - 2.5) }
            if pullRequests.count > 1 { Text("+\(pullRequests.count - 1)").foregroundStyle(Color.ccxTextTertiary) }
        }
        .font(.system(size: size, weight: .medium))
        .foregroundStyle(pr.tint)
        .padding(.horizontal, style == .chip ? 7 : 3)
        .frame(height: style == .chip ? size + 9 : 16)
        .background { if style == .chip || hover { shape.fill(pr.tint.opacity(hover ? 0.22 : 0.13)) } }
        .contentShape(hitArea)
    }

    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: style == .chip ? 10 : 4, style: .continuous) }

    #if os(macOS)
    private var size: CGFloat { style == .chip ? 11 : 10.5 }
    private var hitArea: some Shape { Rectangle() }
    #else
    private var size: CGFloat { style == .chip ? 12.5 : 12 }
    /// A finger needs more than the badge shows.
    private var hitArea: some Shape { Rectangle().inset(by: -8) }
    #endif

    /// "#128 Add login\nacme/shop · open, checks passed".
    static func tooltip(_ pr: PullRequest) -> String {
        "#\(pr.number) \(pr.title)\n\(pr.repository) · \([pr.stateText, pr.checksText].compactMap { $0 }.joined(separator: ", "))"
    }
}

/// A shape per outcome, so it is not told by colour alone.
private struct ChecksMark: View {
    var checks: PullRequestChecks
    var size: CGFloat

    var body: some View {
        Image(systemName: symbol).font(.system(size: size, weight: .bold)).foregroundStyle(color)
    }

    private var symbol: String {
        switch checks {
        case .passed: "checkmark"
        case .failed: "xmark"
        case .running: "circle.dotted"
        }
    }

    private var color: Color {
        switch checks {
        case .passed: .ccxStatusDoneDot
        case .failed: .ccxStatusFailedDot
        case .running: .ccxStatusNeedsInputDot
        }
    }
}

/// Open and Copy Link, for the badge's and a thread's own menu; one submenu each when there are several.
struct PullRequestMenuItems: View {
    var pullRequests: [PullRequest]
    @Environment(\.openURL) private var openURL

    var body: some View {
        if pullRequests.count == 1, let pr = pullRequests.first {
            items(pr, open: "Open Pull Request #\(pr.number)", copy: "Copy Pull Request Link")
        } else {
            ForEach(pullRequests) { pr in
                Menu("\(pr.repository) #\(pr.number) (\(pr.stateText))") { items(pr, open: "Open", copy: "Copy Link") }
            }
        }
    }

    @ViewBuilder private func items(_ pr: PullRequest, open: String, copy: String) -> some View {
        if let link = pr.link {
            Button(open, systemImage: "arrow.up.right.square") { openURL(link) }
            Button(copy, systemImage: "link") { Self.copyLink(link) }
        }
    }

    static func copyLink(_ link: URL) {
        #if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(link.absoluteString, forType: .string)
        #else
        UIPasteboard.general.url = link
        #endif
    }
}

#Preview {
    func pr(_ number: Int, _ state: PullRequestState, _ checks: PullRequestChecks? = nil) -> PullRequest {
        PullRequest(branch: "feature/login", checks: checks, number: number, repository: "acme/shop", state: state,
                    title: "Add login", url: "https://github.com/acme/shop/pull/\(number)")
    }
    let all = [pr(128, .pullRequestStateOpen, .passed), pr(129, .pullRequestStateOpen, .running), pr(130, .draft, .failed),
               pr(131, .merged, .passed), pr(132, .closed)]
    return HStack(alignment: .top, spacing: 24) {
        ForEach([PullRequestBadge.Style.plain, .chip], id: \.self) { style in
            VStack(alignment: .leading, spacing: 10) {
                ForEach(all) { PullRequestBadge(pullRequests: [$0], style: style) }
                PullRequestBadge(pullRequests: all, style: style)
            }
        }
    }
    .padding(24)
    .background(Color.ccxSurfaceBase)
}
