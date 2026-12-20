import Foundation

/// Another Mac's files, through its daemon (`files` capability): uploads for drops and pastes, folders for Add Project.
extension MacDaemonClient {
    /// Send a local file to the daemon's Mac (`POST /v1/uploads`); returns its path there.
    func upload(_ file: URL, name: String? = nil, threadId: String?) async throws -> String {
        var query = [URLQueryItem(name: "name", value: name ?? file.lastPathComponent)]
        if let threadId { query.append(URLQueryItem(name: "threadId", value: threadId)) }
        var req = try makeUploadRequest(query: query)
        req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        let (data, response) = try await (uploadSessionOverride ?? Self.uploadSession).upload(for: req, fromFile: file)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let err = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["error"] as? [String: Any]
            throw DaemonClientError.http(status: status, code: err?["code"] as? String, message: err?["message"] as? String)
        }
        return try JSONDecoder().decode(UploadResponse.self, from: data).path
    }

    /// A folder of the daemon's Mac (`GET /v1/fs/list`): its folder picker.
    func listFolder(_ path: String, hidden: Bool = false) async throws -> DirListResponse {
        var query = [URLQueryItem(name: "path", value: path)]
        if hidden { query.append(URLQueryItem(name: "hidden", value: "1")) }
        return try JSONDecoder().decode(DirListResponse.self, from: try await send("GET", "v1/fs/list", query: query))
    }
}
