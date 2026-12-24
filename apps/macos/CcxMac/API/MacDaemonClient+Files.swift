import Foundation

/// Another Mac's files, through its daemon (`files` capability): uploads for drops and pastes, folders for Add Project.
extension MacDaemonClient {
    /// Send a local file to the daemon's Mac (`POST /v1/uploads`); returns its path there. `onKeptConnection`: over one the
    /// client has open, if any; it still works when a new one can't be made (a name that doesn't resolve, a changed route).
    func upload(_ file: URL, name: String? = nil, threadId: String?, onKeptConnection: Bool = false,
                progress: (@Sendable (Int64, Int64) -> Void)? = nil) async throws -> String {
        var query = [URLQueryItem(name: "name", value: name ?? file.lastPathComponent)]
        if let threadId { query.append(URLQueryItem(name: "threadId", value: threadId)) }
        var req = try makeUploadRequest(query: query)
        req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        let size = (try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? Int64) ?? 0
        req.timeoutInterval = Self.uploadTimeout(bytes: size)
        let own = onKeptConnection || uploadSessionOverride != nil ? nil : Self.makeUploadSession(bytes: size)
        let session = uploadSessionOverride ?? own ?? self.session
        defer { own?.finishTasksAndInvalidate() }
        let (data, response) = try await session.upload(for: req, fromFile: file, delegate: progress.map(UploadProgress.init))
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let err = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["error"] as? [String: Any]
            throw DaemonClientError.http(status: status, code: err?["code"] as? String, message: err?["message"] as? String)
        }
        return try JSONDecoder().decode(UploadResponse.self, from: data).path
    }

    func statFile(_ path: String) async throws -> PathStatResponse {
        try JSONDecoder().decode(PathStatResponse.self, from: try await send("GET", "v1/fs/stat", query: [URLQueryItem(name: "path", value: path)]))
    }

    func fetchFile(_ path: String) async throws -> URL {
        let query = [URLQueryItem(name: "path", value: path), URLQueryItem(name: "download", value: "1")]
        return try await MacFile.fetch(try makeRequest("GET", "v1/fs/file", query: query, body: nil), name: (path as NSString).lastPathComponent) { _ in }
    }

    /// A folder of the daemon's Mac (`GET /v1/fs/list`): its folder picker.
    func listFolder(_ path: String, hidden: Bool = false) async throws -> DirListResponse {
        var query = [URLQueryItem(name: "path", value: path)]
        if hidden { query.append(URLQueryItem(name: "hidden", value: "1")) }
        return try JSONDecoder().decode(DirListResponse.self, from: try await send("GET", "v1/fs/list", query: query))
    }
}

/// Reports the bytes of an upload handed to the network so far.
private final class UploadProgress: NSObject, URLSessionTaskDelegate {
    private let report: @Sendable (Int64, Int64) -> Void

    init(_ report: @escaping @Sendable (Int64, Int64) -> Void) { self.report = report }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
                    totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        report(totalBytesSent, totalBytesExpectedToSend)
    }
}
