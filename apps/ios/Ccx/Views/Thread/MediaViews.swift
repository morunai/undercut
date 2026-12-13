import SwiftUI
import UIKit

/// Where an image in the transcript lives (GET /v1/threads/:id/media).
struct MediaRef: Hashable, Identifiable, Sendable {
    let threadId: String
    let agentId: String?
    let uuid: String
    let index: Int
    let source: MediaSource

    var id: String { "\(threadId)|\(agentId ?? "")|\(uuid)|\(index)|\(source.rawValue)" }
}

/// Thread context for media lookups, set by the transcript view.
private struct MediaThreadKey: EnvironmentKey {
    static let defaultValue: (threadId: String, agentId: String?)? = nil
}

extension EnvironmentValues {
    var mediaThread: (threadId: String, agentId: String?)? {
        get { self[MediaThreadKey.self] }
        set { self[MediaThreadKey.self] = newValue }
    }
}

/// A rounded thumbnail that loads through the daemon (token on the request), tap → full screen.
struct MediaThumbnail: View {
    @Environment(AppStore.self) private var store
    let ref: MediaRef
    var maxHeight: CGFloat = 240

    @State private var image: UIImage?
    @State private var failed = false
    @State private var showFull = false

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxHeight: maxHeight)
                    .clipShape(.rect(cornerRadius: 14, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .stroke(Color.ccxBorderSubtle, lineWidth: Metrics.hairline)
                    }
                    .onTapGesture { showFull = true }
                    .accessibilityLabel("Image")
                    .accessibilityAddTraits(.isButton)
            } else {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(Color.ccxSurfacePanel)
                    .frame(width: 160, height: 120)
                    .overlay {
                        if failed {
                            Image(systemName: "photo.badge.exclamationmark")
                                .foregroundStyle(Color.ccxTextTertiary)
                        } else {
                            ProgressView().controlSize(.small)
                        }
                    }
            }
        }
        .task(id: ref) {
            guard image == nil else { return }
            if let data = await store.media(threadId: ref.threadId, agentId: ref.agentId, uuid: ref.uuid,
                                            index: ref.index, source: ref.source),
               let ui = UIImage(data: data) {
                image = ui
            } else {
                failed = true
            }
        }
        .fullScreenCover(isPresented: $showFull) {
            if let image { ImageViewer(image: image) }
        }
    }
}

/// Full-screen image with pinch-to-zoom and double-tap; share sheet in the corner.
private struct ImageViewer: View {
    @Environment(\.dismiss) private var dismiss
    let image: UIImage
    @State private var scale: CGFloat = 1
    @State private var base: CGFloat = 1

    var body: some View {
        NavigationStack {
            ScrollView([.horizontal, .vertical], showsIndicators: false) {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .scaleEffect(scale)
                    .gesture(
                        MagnifyGesture()
                            .onChanged { scale = max(1, base * $0.magnification) }
                            .onEnded { _ in base = scale }
                    )
                    .onTapGesture(count: 2) {
                        withAnimation(.snappy) { scale = scale > 1 ? 1 : 2.5 }
                        base = scale
                    }
                    .containerRelativeFrame([.horizontal, .vertical])
            }
            .background(Color.black)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    ShareLink(item: Image(uiImage: image), preview: SharePreview("Image", image: Image(uiImage: image)))
                }
            }
        }
    }
}

/// Images attached to a message (pasted screenshots, image tool results), laid out in a wrapping row.
struct MessageImages: View {
    @Environment(\.mediaThread) private var mediaThread
    let message: TranscriptMessage
    var alignment: HorizontalAlignment = .leading

    var body: some View {
        if let refs = message.images, !refs.isEmpty, let ctx = mediaThread {
            VStack(alignment: alignment, spacing: CCXSpace.s8) {
                ForEach(refs, id: \.index) { r in
                    MediaThumbnail(ref: MediaRef(threadId: ctx.threadId, agentId: ctx.agentId, uuid: message.uuid,
                                                 index: r.index, source: .block))
                }
            }
            .frame(maxWidth: .infinity, alignment: alignment == .trailing ? .trailing : .leading)
        }
    }
}

/// `SendUserFile`: Claude shared files with you. Images render inline; other files show as a chip.
struct SentFilesView: View {
    @Environment(\.mediaThread) private var mediaThread
    let use: TranscriptMessage

    private static let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "gif", "webp", "heic"]

    var body: some View {
        let files = (use.inputValue?["files"]?.arrayValue ?? []).compactMap(\.stringValue)
        let caption = use.inputValue?["caption"]?.stringValue
        VStack(alignment: .leading, spacing: CCXSpace.s8) {
            if let caption, !caption.isEmpty {
                Text(caption)
                    .font(CCXFont.row)
                    .foregroundStyle(Color.ccxTextSecondary)
            }
            ForEach(Array(files.enumerated()), id: \.offset) { i, path in
                let ext = (path as NSString).pathExtension.lowercased()
                if Self.imageExtensions.contains(ext), let ctx = mediaThread {
                    MediaThumbnail(ref: MediaRef(threadId: ctx.threadId, agentId: ctx.agentId, uuid: use.uuid,
                                                 index: i, source: .file),
                                   maxHeight: 420)
                } else {
                    Label((path as NSString).lastPathComponent, systemImage: "doc")
                        .font(CCXFont.row)
                        .foregroundStyle(Color.ccxTextSecondary)
                        .padding(.horizontal, CCXSpace.s12)
                        .padding(.vertical, CCXSpace.s8)
                        .background(Color.ccxSurfacePanel, in: .capsule)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private extension JSONValue {
    var arrayValue: [JSONValue]? {
        if case .array(let a) = self { return a }
        return nil
    }
}
