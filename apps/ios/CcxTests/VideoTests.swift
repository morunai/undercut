import AVFoundation
import Foundation
import Testing
@testable import Ccx

@Suite("Videos in the composer", .serialized)
struct VideoTests {
    /// Noise, which hardly compresses.
    private static func video(width: Int, height: Int, frames: Int, bitRate: Int) async throws -> URL {
        let file = try StagedFile.reserve("Video.mov")
        let writer = try AVAssetWriter(outputURL: file, fileType: .mov)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: width, AVVideoHeightKey: height,
            AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: bitRate],
        ])
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height,
        ])
        writer.add(input)
        #expect(writer.startWriting())
        writer.startSession(atSourceTime: .zero)
        for n in 0..<frames {
            while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(5)) }
            var made: CVPixelBuffer?
            CVPixelBufferPoolCreatePixelBuffer(nil, try #require(adaptor.pixelBufferPool), &made)
            let buffer = try #require(made)
            CVPixelBufferLockBaseAddress(buffer, [])
            arc4random_buf(try #require(CVPixelBufferGetBaseAddress(buffer)), CVPixelBufferGetDataSize(buffer))
            CVPixelBufferUnlockBaseAddress(buffer, [])
            adaptor.append(buffer, withPresentationTime: CMTime(value: CMTimeValue(n), timescale: 30))
        }
        input.markAsFinished()
        await writer.finishWriting()
        try #require(writer.status == .completed)
        return file
    }

    private static func bytes(_ url: URL) throws -> Int {
        try #require(try FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int)
    }

    @Test func aSmallVideoGoesAsItIsWithAPicture() async throws {
        let file = try await Self.video(width: 320, height: 240, frames: 15, bitRate: 500_000)
        let out = try await VideoShrinker.shrink(file)
        defer { StagedFile.discard(out) }
        #expect(out == file)
        #expect(await VideoShrinker.thumbnail(out) != nil)
    }

    @Test func aBigVideoIsMadeSmallerAndTheOriginalCopyGoes() async throws {
        let file = try await Self.video(width: 2560, height: 1440, frames: 4, bitRate: 150_000_000)
        let before = try Self.bytes(file)
        try #require(before > 100_000)
        let out = try await VideoShrinker.shrink(file, smallEnough: 100_000)
        defer { StagedFile.discard(out) }
        #expect(out.lastPathComponent == "Video.mp4")
        #expect(try Self.bytes(out) < before)
        #expect(!FileManager.default.fileExists(atPath: file.path))
        let track = try #require(try await AVURLAsset(url: out).loadTracks(withMediaType: .video).first)
        let size = try await track.load(.naturalSize)
        #expect(max(size.width, size.height) <= 1920)
    }

    @Test func whatCannotBeSentIsRefusedAndLeavesNothing() async throws {
        let long = try await Self.video(width: 2560, height: 1440, frames: 4, bitRate: 150_000_000)
        await #expect(throws: VideoShrinker.Failure.tooLong) { try await VideoShrinker.shrink(long, limit: 1000, smallEnough: 1000) }
        #expect(!FileManager.default.fileExists(atPath: long.path))
        let cut = try await Self.video(width: 2560, height: 1440, frames: 4, bitRate: 150_000_000)
        await #expect(throws: VideoShrinker.Failure.notMade, "no copy was made: not known to be too long") {
            try await VideoShrinker.shrink(cut, limit: 1000, smallEnough: 1000) { _, _, _ in throw CocoaError(.fileWriteUnknown) }
        }
        #expect(!FileManager.default.fileExists(atPath: cut.path))
        let text = try StagedFile.write(Data("not a video".utf8), name: "Video.mov")
        await #expect(throws: (any Error).self) { try await VideoShrinker.shrink(text) }
        #expect(!FileManager.default.fileExists(atPath: text.path))
    }
}
