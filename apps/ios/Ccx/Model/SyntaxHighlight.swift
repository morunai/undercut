import SwiftUI

/// Tiny shell / generic highlighter for code wells: strings, `$vars`, comments and shell keywords.
enum SyntaxHighlight {
    private static let keywords: Set<String> = [
        "for", "in", "do", "done", "if", "then", "else", "elif", "fi", "while", "until", "case", "esac", "function",
        "echo", "export", "return", "local", "cd", "let", "const", "var", "import", "from", "def", "class",
    ]

    private final class Box: NSObject {
        let text: AttributedString
        init(_ text: AttributedString) { self.text = text }
    }

    /// A row that scrolls back into view, or is drawn again, finds its code coloured. The colours are the same for every
    /// language, so the text alone is the key.
    nonisolated(unsafe) private static let cache: NSCache<NSString, Box> = {
        let c = NSCache<NSString, Box>()
        c.countLimit = 1000
        c.totalCostLimit = 16 * 1024 * 1024
        return c
    }()

    /// `cached`: false for code still being written, as no version of it is shown twice.
    static func attributed(_ code: String, language: String?, cached: Bool = true) -> AttributedString {
        // Big outputs: highlighting is not worth the cost.
        guard code.utf8.count < 6000 else { return AttributedString(code) }
        guard cached else { return highlight(code) }
        let key = code as NSString
        if let hit = cache.object(forKey: key) { return hit.text }
        let text = highlight(code)
        cache.setObject(Box(text), forKey: key, cost: 512 + code.utf8.count * 12)
        return text
    }

    private static func highlight(_ code: String) -> AttributedString {
        var out = AttributedString()
        var i = code.startIndex
        var word = ""
        /// Text without a colour, added in one piece: an append costs far more than a character.
        var plain = ""
        func flushPlain() {
            guard !plain.isEmpty else { return }
            out.append(AttributedString(plain))
            plain = ""
        }
        func add(_ text: String, _ color: Color) {
            flushPlain()
            var a = AttributedString(text)
            a.foregroundColor = color
            out.append(a)
        }
        func flushWord() {
            guard !word.isEmpty else { return }
            if keywords.contains(word) { add(word, .ccxChatCodeKeyword) } else { plain += word }
            word = ""
        }
        while i < code.endIndex {
            let c = code[i]
            if c == "\"" || c == "'" {
                flushWord()
                var j = code.index(after: i)
                while j < code.endIndex, code[j] != c {
                    if code[j] == "\\", code.index(after: j) < code.endIndex { j = code.index(after: j) }
                    j = code.index(after: j)
                }
                let end = j < code.endIndex ? code.index(after: j) : j
                add(String(code[i..<end]), .ccxChatCodeString)
                i = end
                continue
            }
            if c == "$" {
                flushWord()
                var j = code.index(after: i)
                while j < code.endIndex, code[j].isLetter || code[j].isNumber || code[j] == "_" || code[j] == "{" || code[j] == "}" {
                    j = code.index(after: j)
                }
                add(String(code[i..<j]), .ccxChatCodeValue)
                i = j
                continue
            }
            let atWord = word.isEmpty && (i == code.startIndex || code[code.index(before: i)].isWhitespace)
            if atWord, c == "#" || (c == "/" && code[i...].hasPrefix("//")) {
                var j = i
                while j < code.endIndex, code[j] != "\n" { j = code.index(after: j) }
                add(String(code[i..<j]), .ccxTextTertiary)
                i = j
                continue
            }
            if c.isLetter || c == "_" || (c.isNumber && !word.isEmpty) {
                word.append(c)
            } else {
                flushWord()
                plain.append(c)
            }
            i = code.index(after: i)
        }
        flushWord()
        flushPlain()
        return out
    }
}
