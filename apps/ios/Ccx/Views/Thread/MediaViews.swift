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

/// A rounded thumbnail that loads through the daemon (token on the request), tap → full screen. One that did not load is
/// tried again after a reconnect, or at a tap.
struct MediaThumbnail: View {
    @Environment(AppStore.self) private var store
    let ref: MediaRef
    var maxHeight: CGFloat = 240

    @State private var image: UIImage?
    @State private var failed = false
    @State private var tries = 0
    @State private var showFull = false

    /// Decoded pictures: one scrolled back into view has its size at once.
    private static let shown = NSCache<NSString, UIImage>()
    private struct Load: Hashable { var ref: MediaRef; var epoch: Int; var tries: Int }

    init(ref: MediaRef, maxHeight: CGFloat = 240) {
        self.ref = ref
        self.maxHeight = maxHeight
        _image = State(initialValue: Self.shown.object(forKey: ref.id as NSString))
    }

    var body: some View {
        Group {
            if let image {
                Button { showFull = true } label: {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .frame(maxHeight: maxHeight)
                        .clipShape(.rect(cornerRadius: 14, style: .continuous))
                        .overlay {
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .stroke(Color.ccxBorderSubtle, lineWidth: Metrics.hairline)
                        }
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Image")
                .transition(.opacity)
            } else {
                Button { tries += 1 } label: {
                    Group {
                        if failed {
                            VStack(spacing: CCXSpace.s6) {
                                Image(systemName: "photo.badge.exclamationmark").font(.title3)
                                Text("Couldn't load").font(ChatStyle.meta)
                                Text("Try Again").font(ChatStyle.meta.weight(.medium)).foregroundStyle(Color.ccxTextLink)
                            }
                            .foregroundStyle(Color.ccxTextTertiary)
                        } else {
                            ProgressView().controlSize(.small)
                        }
                    }
                    .frame(width: 160, height: 120)
                    .well(radius: 14)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .disabled(!failed)
                .accessibilityLabel(failed ? "Image, couldn't load. Try again" : "Image, loading")
                .accessibilityIdentifier("media.placeholder")
            }
        }
        .task(id: Load(ref: ref, epoch: store.connectionEpoch, tries: tries)) {
            guard image == nil else { return }
            failed = false
            let data = await store.media(threadId: ref.threadId, agentId: ref.agentId, uuid: ref.uuid, index: ref.index, source: ref.source)
            if let picture = data.flatMap(UIImage.init(data:)) {
                Self.shown.setObject(picture, forKey: ref.id as NSString, cost: data?.count ?? 0)
                withAnimation(.smooth(duration: 0.2)) { image = picture }
            } else if !Task.isCancelled {
                failed = true
            }
        }
        .fullScreenCover(isPresented: $showFull) {
            if let image { ImageViewer(image: image) }
        }
    }
}

/// Full screen: pinch or double tap to zoom, drag down to close, share in the corner.
private struct ImageViewer: View {
    @Environment(\.dismiss) private var dismiss
    let image: UIImage

    var body: some View {
        NavigationStack {
            ZoomingImage(image: image) { dismiss() }
                .ignoresSafeArea()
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

struct ZoomingImage: UIViewRepresentable {
    let image: UIImage
    let close: () -> Void

    func makeUIView(context: Context) -> ZoomingImageView { ZoomingImageView(image: image, close: close) }
    func updateUIView(_ view: ZoomingImageView, context: Context) {}
}

/// The picture fits the screen at zoom 1 and can be moved to every edge when it is larger.
final class ZoomingImageView: UIScrollView, UIScrollViewDelegate {
    let picture: UIImageView
    private let close: () -> Void
    private var fitted = CGSize.zero

    init(image: UIImage, close: @escaping () -> Void) {
        picture = UIImageView(image: image)
        self.close = close
        super.init(frame: .zero)
        delegate = self
        minimumZoomScale = 1
        maximumZoomScale = 5
        alwaysBounceVertical = true
        showsVerticalScrollIndicator = false
        showsHorizontalScrollIndicator = false
        contentInsetAdjustmentBehavior = .never
        addSubview(picture)
        let double = UITapGestureRecognizer(target: self, action: #selector(doubleTapped))
        double.numberOfTapsRequired = 2
        addGestureRecognizer(double)
        isAccessibilityElement = true
        accessibilityLabel = "Image"
        accessibilityTraits = .image
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func layoutSubviews() {
        super.layoutSubviews()
        if bounds.size != fitted, bounds.width > 0, let size = picture.image?.size, size.width > 0, size.height > 0 {
            fitted = bounds.size
            zoomScale = 1
            let fit = min(bounds.width / size.width, bounds.height / size.height)
            picture.frame = CGRect(x: 0, y: 0, width: size.width * fit, height: size.height * fit)
            contentSize = picture.frame.size
        }
        // Centred while it is smaller than the screen.
        picture.center = CGPoint(x: max(contentSize.width, bounds.width) / 2, y: max(contentSize.height, bounds.height) / 2)
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { picture }

    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if zoomScale <= 1.01, contentOffset.y < -80 { close() }
    }

    @objc private func doubleTapped(_ tap: UITapGestureRecognizer) { toggleZoom(at: tap.location(in: picture)) }

    /// `point`: in the picture, which keeps its own coordinates when zoomed.
    func toggleZoom(at point: CGPoint, animated: Bool = true) {
        if zoomScale > 1.01 { return setZoomScale(1, animated: animated) }
        let size = CGSize(width: bounds.width / 2.5, height: bounds.height / 2.5)
        zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height), animated: animated)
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
                    Menu {
                        Button("Copy Path", systemImage: "doc.on.doc") { UIPasteboard.general.string = path }
                    } label: {
                        Label((path as NSString).lastPathComponent, systemImage: "doc")
                            .font(CCXFont.row)
                            .foregroundStyle(Color.ccxTextSecondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .padding(.horizontal, CCXSpace.s12)
                            .frame(minHeight: Metrics.minTap)
                            .well(radius: 12)
                    }
                    .accessibilityHint("On your Mac")
                    .accessibilityIdentifier("chat.file")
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
