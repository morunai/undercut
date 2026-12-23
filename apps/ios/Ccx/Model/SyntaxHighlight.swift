import SwiftUI

/// Tiny shell / generic highlighter for code wells: strings, `$vars`, comments and shell keywords.
enum SyntaxHighlight {
    private static let keywords: Set<String> = [
        "for", "in", "do", "done", "if", "then", "else", "elif", "fi", "while", "until", "case", "esac", "function",
        "echo", "export", "return", "local", "cd", "let", "const", "var", "import", "from", "def", "class",
    ]

    static func attributed(_ code: String, language: String?) -> AttributedString {
        // Big outputs: highlighting is not worth the cost.
        guard code.utf8.count < 6000 else { return AttributedString(code) }
        var out = AttributedString()
        var i = code.startIndex
        var word = ""
        func flushWord() {
            guard !word.isEmpty else { return }
            var a = AttributedString(word)
            if keywords.contains(word) { a.foregroundColor = Color.ccxChatCodeKeyword }
            out.append(a)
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
                var a = AttributedString(String(code[i..<end]))
                a.foregroundColor = Color.ccxChatCodeString
                out.append(a)
                i = end
                continue
            }
            if c == "$" {
                flushWord()
                var j = code.index(after: i)
                while j < code.endIndex, code[j].isLetter || code[j].isNumber || code[j] == "_" || code[j] == "{" || code[j] == "}" {
                    j = code.index(after: j)
                }
                var a = AttributedString(String(code[i..<j]))
                a.foregroundColor = Color.ccxChatCodeValue
                out.append(a)
                i = j
                continue
            }
            let atWord = word.isEmpty && (i == code.startIndex || code[code.index(before: i)].isWhitespace)
            if atWord, c == "#" || (c == "/" && code[i...].hasPrefix("//")) {
                var j = i
                while j < code.endIndex, code[j] != "\n" { j = code.index(after: j) }
                var a = AttributedString(String(code[i..<j]))
                a.foregroundColor = Color.ccxTextTertiary
                out.append(a)
                i = j
                continue
            }
            if c.isLetter || c == "_" || (c.isNumber && !word.isEmpty) {
                word.append(c)
            } else {
                flushWord()
                out.append(AttributedString(String(c)))
            }
            i = code.index(after: i)
        }
        flushWord()
        return out
    }
}
