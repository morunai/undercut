import SwiftUI

/// "+12 −3".
struct DiffCounts: View {
    let diff: LineDiff

    var body: some View {
        HStack(spacing: CCXSpace.s6) {
            if diff.added > 0 { Text("+\(diff.added)").foregroundStyle(Color.ccxDiffAddedFg) }
            if diff.removed > 0 { Text("−\(diff.removed)").foregroundStyle(Color.ccxDiffRemovedFg) }
        }
        .font(ChatStyle.meta.monospacedDigit())
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(Format.count(diff.added, "line")) added, \(diff.removed) removed")
    }
}

/// The lines of a change. They wrap, so each band has the full width and nothing hides at the side of a narrow screen.
struct DiffLines: View {
    let rows: ArraySlice<LineDiff.Row>

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(rows.indices, id: \.self) { line(rows[$0]) }
        }
        .font(ChatStyle.code)
    }

    @ViewBuilder private func line(_ row: LineDiff.Row) -> some View {
        switch row {
        case .context(let text): band(" ", text, .ccxTextSecondary, .clear)
        case .removed(let text): band("−", text, .ccxDiffRemovedFg, .ccxDiffRemovedBg)
        case .added(let text): band("+", text, .ccxDiffAddedFg, .ccxDiffAddedBg)
        case .unchanged(let n):
            Text(n == 0 ? "…" : Format.count(n, "unchanged line"))
                .foregroundStyle(ChatStyle.muted)
                .padding(.leading, CCXSpace.s16 + 16)
                .padding(.vertical, CCXSpace.s6)
        }
    }

    private func band(_ sign: String, _ text: String, _ color: Color, _ fill: Color) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 0) {
            Text(sign).foregroundStyle(color).frame(width: 16, alignment: .leading)
            Text(text.isEmpty ? " " : text).frame(maxWidth: .infinity, alignment: .leading)
        }
        .foregroundStyle(fill == .clear ? color : Color.ccxTextPrimary)
        .padding(.leading, CCXSpace.s16)
        .padding(.trailing, CCXSpace.s8)
        .padding(.vertical, 1)
        .background { Rectangle().fill(fill) }
        .overlay(alignment: .leading) { if fill != .clear { Rectangle().fill(color).frame(width: 2) } }
        .accessibilityElement(children: .combine)
    }
}

/// A whole change in a sheet: a long one starts with its first lines.
struct DiffWell: View {
    let diff: LineDiff
    @State private var showsAll = false
    static let first = 120

    var body: some View {
        let left = showsAll ? 0 : diff.rows.count - Self.first
        VStack(alignment: .leading, spacing: 0) {
            DiffLines(rows: left > 0 ? diff.rows.prefix(Self.first) : diff.rows[...])
                .textSelection(.enabled)
            if left > 0 {
                Button("Show \(left) More Lines") { showsAll = true }
                    .buttonStyle(.plain)
                    .font(ChatStyle.meta.weight(.medium))
                    .foregroundStyle(Color.ccxTextLink)
                    .frame(maxWidth: .infinity, minHeight: Metrics.minTap)
                    .contentShape(.rect)
            }
        }
        .padding(.vertical, CCXSpace.s12)
        .well()
        .accessibilityIdentifier("diff")
    }
}
