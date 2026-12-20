import Foundation

/// Paths as a shell (and Claude reading a prompt) takes them back as one word.
enum ShellQuote {
    /// Every ASCII character outside a safe set gets a backslash (as Terminal.app does); letters beyond ASCII
    /// (Vietnamese, CJK, emoji) stay as they are. A newline cannot be backslash-escaped, so a path with one is
    /// single-quoted instead.
    static func path(_ path: String) -> String {
        if path.contains(where: \.isNewline) {
            return "'" + path.replacingOccurrences(of: "'", with: "'\\''") + "'"
        }
        var out = String.UnicodeScalarView()
        for scalar in path.unicodeScalars {
            if scalar.isASCII, !safe.contains(scalar) { out.append("\\") }
            out.append(scalar)
        }
        return String(out)
    }

    private static let safe: Set<Unicode.Scalar> = Set(
        "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/._-+,:@%=".unicodeScalars)
}
