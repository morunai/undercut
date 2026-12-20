import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import Ccx

@Suite("Composer attachments")
struct AttachmentTests {
    @Test func promptPutsQuotedPathsAfterTheText() {
        let paths = ["/u/.ccx/uploads/thr_1/1-ab/Photo.jpg", "/u/.ccx/uploads/thr_1/2-cd/My notes.md"]
        #expect(Attachments.prompt(text: "  look at these \n", paths: paths)
            == "look at these\n\n/u/.ccx/uploads/thr_1/1-ab/Photo.jpg\n/u/.ccx/uploads/thr_1/2-cd/My\\ notes.md")
        #expect(Attachments.prompt(text: "", paths: [paths[0]]) == paths[0])
        #expect(Attachments.prompt(text: "just text", paths: []) == "just text")
    }

    @Test func namesStayUniqueInOneMessage() {
        #expect(Attachments.uniqueName("Photo.jpg", taken: []) == "Photo.jpg")
        #expect(Attachments.uniqueName("Photo.jpg", taken: ["Photo.jpg"]) == "Photo 2.jpg")
        #expect(Attachments.uniqueName("Photo.jpg", taken: ["Photo.jpg", "Photo 2.jpg"]) == "Photo 3.jpg")
        #expect(Attachments.uniqueName("README", taken: ["README"]) == "README 2")
    }

    @Test func photosBecomeSmallerUprightJPEGs() throws {
        let png = try Self.png(width: 4000, height: 1000)
        let jpeg = try #require(Attachments.jpeg(from: png))
        let source = try #require(CGImageSourceCreateWithData(jpeg as CFData, nil))
        #expect(CGImageSourceGetType(source) as String? == UTType.jpeg.identifier)
        let props = try #require(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
        #expect(props[kCGImagePropertyPixelWidth] as? Int == 2048)
        #expect(props[kCGImagePropertyPixelHeight] as? Int == 512)
        #expect(Attachments.jpeg(from: Data("not an image".utf8)) == nil)
    }

    @Test func failuresSayWhatToDo() {
        let old = DaemonClientError.http(status: 404, code: "not_found", message: "no route")
        #expect(Attachments.failure("a.png", old).contains("update Undercut on the Mac"))
        let big = DaemonClientError.http(status: 413, code: "payload_too_large", message: "too big")
        #expect(Attachments.failure("a.png", big) == "Couldn't send a.png: it's over 50 MB.")
    }

    @Test func mockDaemonKeepsTheNameInAThreadFolder() async throws {
        let mock = MockDaemonClient(fixture: MockFixture.standard(), options: .init(script: .none))
        let path = try await mock.upload(Data([1, 2, 3]), name: "Photo.jpg", threadId: "thr_x")
        #expect(path.hasPrefix("~/.ccx/uploads/thr_x/"))
        #expect(path.hasSuffix("/Photo.jpg"))
    }

    @Test func liveClientPostsTheBytesWithNameAndThread() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [UploadStub.self]
        let endpoint = DaemonEndpoint(baseURL: URL(string: "http://127.0.0.1:47800")!, token: "tok123")
        let client = LiveDaemonClient(endpoint: endpoint, session: URLSession(configuration: config))
        let path = try await client.upload(Data("hello".utf8), name: "My File.txt", threadId: "thr_1")
        #expect(path == "/u/.ccx/uploads/thr_1/1-ab/My File.txt")
        let req = try #require(UploadStub.last)
        #expect(req.httpMethod == "POST")
        #expect(req.url?.path == "/v1/uploads")
        let items = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        #expect(items.contains(URLQueryItem(name: "name", value: "My File.txt")))
        #expect(items.contains(URLQueryItem(name: "threadId", value: "thr_1")))
        #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer tok123")
        #expect(req.value(forHTTPHeaderField: "Content-Type") == "application/octet-stream")
        #expect(UploadStub.lastBody == Data("hello".utf8))
    }

    static func png(width: Int, height: Int) throws -> Data {
        let ctx = try #require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                         space: CGColorSpaceCreateDeviceRGB(),
                                         bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        ctx.setFillColor(red: 0.2, green: 0.4, blue: 0.8, alpha: 1)
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let image = try #require(ctx.makeImage())
        let out = NSMutableData()
        let dest = try #require(CGImageDestinationCreateWithData(out, UTType.png.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(dest, image, nil)
        #expect(CGImageDestinationFinalize(dest))
        return out as Data
    }
}

/// Answers `POST /v1/uploads` like the daemon and keeps the request.
final class UploadStub: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var last: URLRequest?
    nonisolated(unsafe) static var lastBody: Data?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.last = request
        Self.lastBody = request.httpBody ?? request.httpBodyStream.map(Self.read)
        let body = #"{"name":"My File.txt","path":"/u/.ccx/uploads/thr_1/1-ab/My File.txt","size":5}"#
        let response = HTTPURLResponse(url: request.url!, statusCode: 201, httpVersion: nil,
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    private static func read(_ stream: InputStream) -> Data {
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let n = stream.read(&buffer, maxLength: buffer.count)
            if n <= 0 { break }
            data.append(buffer, count: n)
        }
        return data
    }
}

@Suite("Usage sheet figures")
struct UsageFigureTests {
    private func line(ctx: Double?, tokens: Int?, raw: [String: JSONValue] = [:]) -> Statusline {
        Statusline(contextPct: ctx, contextTokens: tokens, costUsd: nil, limit5HPct: nil, limit5HResetsAt: nil,
                   limit7DPct: nil, limit7DResetsAt: nil, model: nil, raw: raw.jsonAny, threadID: "t", updatedAt: 0)
    }

    @Test func contextCaptionUsesTheReportedWindowSize() {
        let reported = line(ctx: 17, tokens: 173_000,
                            raw: ["context_window": .object(["context_window_size": .number(1_000_000)])])
        #expect(ContextWindow.caption(reported) == "173K of 1M tokens")
    }

    @Test func contextCaptionInfersOnlyKnownSizes() {
        #expect(ContextWindow.caption(line(ctx: 42, tokens: 84_000)) == "84K of 200K tokens")
        #expect(ContextWindow.caption(line(ctx: 30, tokens: 84_000)) == "84K tokens")
        #expect(ContextWindow.caption(line(ctx: nil, tokens: 950)) == "950 tokens")
        #expect(ContextWindow.caption(line(ctx: 10, tokens: nil)) == nil)
    }

    @Test func tokenCounts() {
        #expect(ContextWindow.tokens(999) == "999")
        #expect(ContextWindow.tokens(17_400) == "17K")
        #expect(ContextWindow.tokens(1_000_000) == "1M")
        #expect(ContextWindow.tokens(1_200_000) == "1.2M")
    }
}
