import QuickLook
import SwiftUI

extension EnvironmentValues {
    /// Shows a file of the Mac by its path (`View.opensLinks`).
    @Entry var openMacFile: @MainActor (String) -> Void = { _ in }
}

extension View {
    /// Links in Claude's text: pages open, a file of the Mac is fetched and shown.
    func opensLinks(threadId: String) -> some View { modifier(OpensLinks(threadId: threadId)) }
}

private struct OpensLinks: ViewModifier {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router: Router?
    let threadId: String
    /// A link to something that is not made to be looked at: open it, or take its path?
    @State private var file: FileLink?
    @State private var copies = 0
    @State private var large: PathStatResponse?
    @State private var fetching: Fetch?
    @State private var shown: URL?

    private struct Fetch {
        let name: String
        var part = 0.0
        let task: Task<Void, Never>
    }

    func body(content: Content) -> some View {
        content
            .environment(\.openURL, OpenURLAction { url in
                if let id = ThreadLink.id(url) {
                    if let thread = store.state.thread(id) {
                        router?.openThread(id, projectId: thread.projectID)
                    } else {
                        store.lastError = AppError(message: "That thread isn't there any more")
                    }
                    return .handled
                }
                guard let link = FileLink(url) else { return .systemAction }
                if MacFile.isMedia(link.name) { open(link.path) } else { file = link }
                return .handled
            })
            .environment(\.openMacFile, open)
            .confirmationDialog(file?.name ?? "", isPresented: Binding(get: { file != nil }, set: { if !$0 { file = nil } }),
                                titleVisibility: .visible, presenting: file) { file in
                Button("Open") { open(file.path) }
                    .accessibilityIdentifier("link.open")
                Button("Copy Path") {
                    UIPasteboard.general.string = file.path
                    copies += 1
                }
                .accessibilityIdentifier("link.copyPath")
            } message: { file in
                Text("\(file.path)\nThis file is on your Mac.")
            }
            .confirmationDialog("Fetch \(Int64(large?.size ?? 0).formatted(.byteCount(style: .file)))?",
                                isPresented: Binding(get: { large != nil }, set: { if !$0 { large = nil } }),
                                titleVisibility: .visible, presenting: large) { file in
                Button("Fetch") { fetch(file) }
            } message: { file in
                Text("\((file.path as NSString).lastPathComponent) comes from your Mac first.")
            }
            .overlay(alignment: .top) {
                if let fetching {
                    FetchCapsule(name: fetching.name, part: fetching.part) { stop() }
                        .padding(.top, CCXSpace.s8)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            .animation(.snappy, value: fetching == nil)
            .quickLookPreview($shown)
            .onChange(of: shown) { old, new in if new == nil, let old { MacFile.discard(old) } }
            .onDisappear { stop() }
            .sensoryFeedback(.success, trigger: copies)
    }

    private func stop() {
        fetching?.task.cancel()
        fetching = nil
    }

    private func open(_ path: String) {
        run((path as NSString).lastPathComponent) {
            let folder = store.state.thread(threadId).flatMap { t in t.cwd ?? store.state.project(t.projectID)?.repoPath }
            let info = try await MacFile.find(MacFile.candidates(path, in: folder), stat: store.client.statFile)
            if info.size > MacFile.largeBytes { large = info } else { shown = try await fetched(info) }
        }
    }

    private func fetch(_ file: PathStatResponse) {
        run((file.path as NSString).lastPathComponent) { shown = try await fetched(file) }
    }

    /// One at a time: the last tap counts.
    private func run(_ name: String, _ work: @escaping @MainActor () async throws -> Void) {
        stop()
        let task = Task {
            do {
                try await work()
            } catch {
                if Task.isCancelled { return }
                store.lastError = AppError("Couldn't open \(name)", error)
            }
            if !Task.isCancelled { fetching = nil }
        }
        fetching = Fetch(name: name, task: task)
    }

    private func fetched(_ file: PathStatResponse) async throws -> URL {
        let (parts, report) = AsyncStream.makeStream(of: Double.self, bufferingPolicy: .bufferingNewest(1))
        let watching = Task { for await part in parts { fetching?.part = part } }
        defer {
            report.finish()
            watching.cancel()
        }
        let url = try await store.client.fetchFile(file.path) { report.yield($0) }
        if Task.isCancelled {
            MacFile.discard(url)
            throw CancellationError()
        }
        return url
    }
}

/// A file on its way here. Most are there before it would be of use.
private struct FetchCapsule: View {
    let name: String
    let part: Double
    let stop: () -> Void
    @State private var shows = false

    var body: some View {
        HStack(spacing: CCXSpace.s10) {
            ProgressView(value: min(1, max(0, part))).progressViewStyle(.circular).controlSize(.small)
            Text(name).font(ChatStyle.meta.weight(.medium)).foregroundStyle(Color.ccxTextPrimary).lineLimit(1).truncationMode(.middle)
            if part > 0 {
                Text(part, format: .percent.precision(.fractionLength(0))).font(ChatStyle.meta).monospacedDigit().foregroundStyle(ChatStyle.muted)
            }
            CloseButton(identifier: "file.stop", action: stop)
        }
        .padding(.leading, CCXSpace.s16)
        .frame(maxWidth: 340)
        .fixedSize(horizontal: false, vertical: true)
        .glassEffect(.regular, in: .capsule)
        .opacity(shows ? 1 : 0)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("file.fetching")
        .task {
            try? await Task.sleep(for: .milliseconds(300))
            shows = true
        }
    }
}
