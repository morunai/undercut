import ImageIO
import QuickLook
import SwiftUI
import UniformTypeIdentifiers

/// An image the transcript refers to (`GET /v1/threads/:id/media`).
struct ChatImageRef: Hashable, Sendable {
    let key: TranscriptKey
    let uuid: String
    let index: Int
    let source: MediaSource
}

/// The images shown lately, so a row that comes back has its own at once.
@MainActor
enum ChatImageCache {
    final class Picture {
        let data: Data
        let image: NSImage

        init?(_ data: Data) {
            guard let image = NSImage(data: data), image.size.width > 0, image.size.height > 0 else { return nil }
            self.data = data
            self.image = image
        }

        var type: UTType {
            CGImageSourceCreateWithData(data as CFData, nil).flatMap(CGImageSourceGetType).flatMap { UTType($0 as String) } ?? .png
        }
    }

    private final class Key: NSObject {
        let ref: ChatImageRef
        init(_ ref: ChatImageRef) { self.ref = ref }
        override var hash: Int { ref.hashValue }
        override func isEqual(_ other: Any?) -> Bool { (other as? Key)?.ref == ref }
    }

    private static let cache: NSCache<Key, Picture> = {
        let c = NSCache<Key, Picture>()
        c.totalCostLimit = 64 * 1024 * 1024
        return c
    }()

    static func held(_ ref: ChatImageRef) -> Picture? { cache.object(forKey: Key(ref)) }

    static func load(_ ref: ChatImageRef, from api: any DaemonAPI) async -> Picture? {
        if let held = held(ref) { return held }
        guard let data = try? await api.fetchMedia(ref), let picture = Picture(data) else { return nil }
        cache.setObject(picture, forKey: Key(ref), cost: data.count)
        return picture
    }
}

/// An image in the chat, at most `maxHeight` high. A click shows it large (Quick Look).
struct ChatImage: View {
    @Environment(AppModel.self) private var model
    @Environment(\.chatScale) private var k
    let ref: ChatImageRef
    var name = "Image"
    var maxHeight: CGFloat = 240
    @State private var picture: ChatImageCache.Picture?
    @State private var failed = false
    @State private var preview: URL?

    var body: some View {
        Group {
            if let picture = picture ?? ChatImageCache.held(ref) {
                let size = picture.image.size, scale = min(1, maxHeight * k / size.height)
                Button { preview = write(picture) } label: {
                    Image(nsImage: picture.image).resizable().scaledToFit()
                        .frame(maxWidth: size.width * scale)
                        .clipShape(.rect(cornerRadius: 10))
                        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Chrome.hairline))
                }
                .buttonStyle(.plain)
                .contextMenu {
                    Button("Copy Image") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.writeObjects([picture.image])
                    }
                    Button("Save As…") { save(picture) }
                }
                .quickLookPreview($preview)
                .accessibilityLabel(name)
                .accessibilityIdentifier("chat.image")
            } else {
                RoundedRectangle(cornerRadius: 10).fill(Color.ccxChatWell).frame(width: 160 * k, height: 120 * k)
                    .overlay {
                        if failed {
                            Image(systemName: "photo.badge.exclamationmark").foregroundStyle(Chrome.textTertiary)
                                .help("This image could not be loaded")
                        } else {
                            ProgressView().controlSize(.small)
                        }
                    }
            }
        }
        .task(id: ref) {
            picture = await ChatImageCache.load(ref, from: model.api)
            failed = picture == nil && !Task.isCancelled
        }
    }

    private func fileName(_ picture: ChatImageCache.Picture) -> String {
        (name as NSString).pathExtension.isEmpty ? "\(name).\(picture.type.preferredFilenameExtension ?? "png")" : name
    }

    private func write(_ picture: ChatImageCache.Picture) -> URL? {
        guard let file = try? TerminalDrop.promiseDestination().appending(path: fileName(picture)),
              (try? picture.data.write(to: file)) != nil else { return nil }
        return file
    }

    private func save(_ picture: ChatImageCache.Picture) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = fileName(picture)
        guard panel.runModal() == .OK, let file = panel.url else { return }
        do { try picture.data.write(to: file) } catch { model.store.toast = Toast(message: ErrorText.humanize(error).sentence) }
    }
}

/// Files by name, the first three and how many more. On this Mac a click opens one.
struct FileChips: View {
    @Environment(AppModel.self) private var model
    @Environment(\.chatScale) private var k
    let files: [SentAttachments.File]

    var body: some View {
        let shown = files.count > 4 ? files.prefix(3) : files[...]
        HStack(spacing: 6) {
            ForEach(Array(shown.enumerated()), id: \.offset) { _, file in
                Button { model.openChatFile(URL(fileURLWithPath: file.path)) } label: {
                    Label(file.name, systemImage: file.symbol).lineLimit(1).truncationMode(.middle)
                        .padding(.horizontal, 10).frame(height: 30 * k)
                        .background(Color.ccxChatUserBubble, in: .rect(cornerRadius: 10))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .frame(maxWidth: 200 * k, alignment: .leading).fixedSize()
                .help(file.path)
            }
            if shown.count < files.count {
                Text("+\(files.count - shown.count)").foregroundStyle(Chrome.textTertiary)
                    .help(files.dropFirst(shown.count).map(\.name).joined(separator: "\n"))
            }
        }
        .font(.system(size: 12 * k))
    }
}

extension AppModel {
    /// In another Mac's window `localhost` is that Mac, as in its terminals: the address to open in its place.
    func addressOnItsMac(_ link: URL) -> URL? {
        guard let remote, let there = TerminalSession.linkToOpen(link.absoluteString, remoteHost: remote.host),
              there.absoluteString != link.absoluteString else { return nil }
        return there
    }

    /// A link in the chat: Claude often names files by their path in the project.
    func openChatLink(_ link: URL, threadId: String) -> OpenURLAction.Result {
        if openThreadLink(link) { return .handled }
        if LinkRule.opens(link) {
            guard let there = addressOnItsMac(link) else { return .systemAction }
            NSWorkspace.shared.open(there)
            return .handled
        }
        // Another app's or a server's address: not a path, and not opened unseen.
        if link.absoluteString.contains("://") && !link.isFileURL {
            store.toast = LinkRule.asks(link)
            return .handled
        }
        let address = link.absoluteString
        if isRemote {
            openRemoteFile(TerminalPath.addressForms(address).last ?? address, threadId: threadId)
        } else if let file = TerminalPath.file(linked: address, folders: folders(of: .thread(threadId)) ?? []) {
            if !showFile(file, line: CodeEditor.line(in: address)) { openChatFile(file) }
        } else {
            openPath(address, ofThread: threadId)
        }
        return .handled
    }

    /// A file of the other Mac is fetched and only looked at (Quick Look): nothing of it runs here. The last click counts.
    func openRemoteFile(_ path: String, threadId: String?) {
        let name = (path as NSString).lastPathComponent
        let folder = threadId.flatMap { store.thread($0)?.workingDirectory }
        fetchingFile?.cancel()
        fetchingFile = Task {
            var failed: Toast?
            defer { if let failed { store.toast = failed } }
            // Most are here before it would be of use to say so.
            let note = Toast(message: "Fetching \(name)…", kind: .info)
            let says = Task {
                try await Task.sleep(for: .milliseconds(500))
                store.toast = note
            }
            defer {
                says.cancel()
                if store.toast?.id == note.id { store.toast = nil }
            }
            do {
                let info = try await MacFile.find(MacFile.candidates(path, in: folder), stat: api.statFile)
                let file = try await api.fetchFile(info.path)
                if Task.isCancelled { return MacFile.discard(file) }
                shownRemoteFile = file
            } catch {
                if Task.isCancelled { return }
                failed = Toast(message: "Couldn't show \(name)", details: "\(path)\n\(HumanError.describe(error).sentence)")
            }
        }
    }

    func openChatFile(_ file: URL) {
        if isRemote { return openRemoteFile(file.path, threadId: nil) }
        guard FileManager.default.fileExists(atPath: file.path) else {
            store.toast = Toast(message: "File not found: \(file.lastPathComponent)", kind: .info)
            return
        }
        if MarkdownLink.extensions.contains(file.pathExtension.lowercased()) { return peek(file.path) }
        // A click on Claude's words must not run a program.
        LinkRule.show(file)
    }
}
