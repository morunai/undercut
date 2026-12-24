import AVFoundation
import CoreTransferable
import UniformTypeIdentifiers

/// A video from the photo library, as a copy of the app's own: the picker's file is gone once the import returns.
struct PickedVideo: Transferable {
    let file: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { received in
            let ext = received.file.pathExtension
            return PickedVideo(file: try StagedFile.copy(received.file, name: "Video." + (ext.isEmpty ? "mov" : ext.lowercased())))
        }
    }
}

/// Videos go to the Mac small enough for a phone connection: at most 1080p, which still shows the words of a screen recording.
enum VideoShrinker {
    /// Up to this size a video is sent as it is.
    static let smallEnough = 10 * 1024 * 1024

    /// `notMade`: no copy could be made (the app left the screen meanwhile, say), so it is not known to be too long.
    enum Failure: Error { case unreadable, tooLong, notMade }

    /// `staged` itself or a smaller copy in its place. The original is discarded when it is not what is returned.
    static func shrink(_ staged: URL, limit: Int = Attachments.maxBytes, smallEnough: Int = smallEnough,
                       export: (AVURLAsset, String, URL) async throws -> Void = VideoShrinker.export(_:preset:to:)) async throws -> URL {
        do {
            let asset = AVURLAsset(url: staged)
            guard try await asset.load(.isReadable), try await !asset.loadTracks(withMediaType: .video).isEmpty else { throw Failure.unreadable }
            if size(staged) <= smallEnough { return staged }
            var made = false
            // The second one is for minutes of video.
            for preset in [AVAssetExportPresetHEVC1920x1080, AVAssetExportPresetMediumQuality] {
                try Task.checkCancellation()
                let name = (staged.lastPathComponent as NSString).deletingPathExtension + ".mp4"
                let smaller = try StagedFile.reserve(name)
                do {
                    try await export(asset, preset, smaller)
                    made = true
                } catch {
                    StagedFile.discard(smaller)
                    if Task.isCancelled { throw CancellationError() }
                    continue
                }
                let bytes = size(smaller)
                if bytes > 0, bytes <= limit, bytes < size(staged) {
                    StagedFile.discard(staged)
                    return smaller
                }
                StagedFile.discard(smaller)
            }
            guard size(staged) <= limit else { throw made ? Failure.tooLong : Failure.notMade }
            return staged
        } catch {
            StagedFile.discard(staged)
            throw error
        }
    }

    /// One copy of `asset` at `preset`, as MP4.
    static func export(_ asset: AVURLAsset, preset: String, to file: URL) async throws {
        guard let session = AVAssetExportSession(asset: asset, presetName: preset) else { throw Failure.notMade }
        session.shouldOptimizeForNetworkUse = true
        try await session.export(to: file, as: .mp4)
    }

    /// The first picture, for the chip.
    static func thumbnail(_ video: URL) async -> Data? {
        let generator = AVAssetImageGenerator(asset: AVURLAsset(url: video))
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 168, height: 168)
        guard let image = try? await generator.image(at: .zero).image else { return nil }
        return Attachments.jpeg(image, quality: 0.7)
    }

    private static func size(_ file: URL) -> Int {
        ((try? FileManager.default.attributesOfItem(atPath: file.path))?[.size] as? Int) ?? 0
    }
}
