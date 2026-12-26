import SwiftUI

extension View {
    /// Shows the icon picker here while "Change Icon…" was chosen for this target.
    func iconPicker(_ target: IconPickerTarget, threadId: String, edge: Edge) -> some View {
        modifier(IconPickerPopover(target: target, threadId: threadId, edge: edge))
    }
}

private struct IconPickerPopover: ViewModifier {
    @Environment(AppModel.self) private var model
    var target: IconPickerTarget
    var threadId: String
    var edge: Edge

    func body(content: Content) -> some View {
        // Read here: a read inside the binding alone is not observed, and the popover would never open.
        let shown = model.iconPicker == target
        content.popover(isPresented: Binding { shown } set: { if !$0, model.iconPicker == target { model.iconPicker = nil } }, arrowEdge: edge) {
            ThreadIconPicker(threadId: threadId)
        }
    }
}

/// "Change Icon…": every kind of work as a small grid with a search field, and Automatic (the icon that follows from the
/// title). Typing filters, the arrow keys move, Return picks, Esc closes. A pick is the user's: Claude leaves it alone.
struct ThreadIconPicker: View {
    @Environment(AppModel.self) private var model
    var threadId: String
    @State private var query = ""
    @State private var index: Int?
    @State private var hovered: WorkKind?

    static let columns = 8
    private static let cell: CGFloat = 30

    var body: some View {
        if let thread = model.store.thread(threadId) {
            let kinds = WorkKind.matching(query)
            let chosen = thread.icon.flatMap { WorkKind(rawValue: $0.kind) }
            // While something is typed, Return takes the first match.
            let marked = index ?? (query.isEmpty ? nil : 0)
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass").font(.system(size: 11)).foregroundStyle(.tertiary)
                    CaptureField(captureId: "thread-icon", placeholder: "Search icons", text: $query,
                                 font: .systemFont(ofSize: 12.5), accessibilityId: "icon-picker.search",
                                 onSubmit: { _ in if let marked, marked < kinds.count { pick(kinds[marked]) } },
                                 onEscape: { model.iconPicker = nil },
                                 onMove: { rows in
                                     index = Self.step(from: marked, by: rows * Self.columns, of: kinds.count)
                                     return true
                                 },
                                 onMoveSideways: { cells in
                                     // In typed text ← → stay with the text cursor until ↑ or ↓ entered the grid.
                                     guard query.isEmpty || index != nil else { return false }
                                     index = Self.step(from: marked, by: cells, of: kinds.count)
                                     return true
                                 })
                        .frame(height: 18)
                }
                .padding(.horizontal, 8).frame(height: 28)
                .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(Color.white.opacity(0.06)))
                ZStack(alignment: .topLeading) {
                    LazyVGrid(columns: Array(repeating: GridItem(.fixed(Self.cell), spacing: 2), count: Self.columns), spacing: 2) {
                        ForEach(Array(kinds.enumerated()), id: \.element) { i, kind in
                            cell(kind, chosen: kind == chosen, marked: i == marked)
                        }
                    }
                    if kinds.isEmpty {
                        Text("No icon for “\(query)”").font(.system(size: 12)).foregroundStyle(.secondary).padding(8)
                    }
                }
                // As high as the whole grid: the popover does not jump while typing.
                .frame(height: CGFloat((WorkKind.allCases.count + Self.columns - 1) / Self.columns) * (Self.cell + 2) - 2, alignment: .top)
                Divider()
                HStack(spacing: 8) {
                    Button { pick(nil) } label: { Text("Automatic") }
                        .controlSize(.small)
                        .disabled(thread.icon == nil)
                        .help("Follow the thread's title")
                        .accessibilityIdentifier("icon-picker.automatic")
                    Spacer(minLength: 0)
                    Text(caption(thread, chosen: chosen, shown: hovered ?? marked.flatMap { $0 < kinds.count ? kinds[$0] : nil }))
                        .font(.system(size: 11.5)).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            .padding(10)
            .frame(width: CGFloat(Self.columns) * (Self.cell + 2) - 2 + 20)
            .onChange(of: query) { index = nil }
        }
    }

    /// The cell an arrow key leads to: `delta` is ±1 or ± a row. The first key marks the first cell; at an edge the mark
    /// stays, and ↓ above the empty end of the last row takes the last cell.
    static func step(from marked: Int?, by delta: Int, of count: Int) -> Int? {
        guard count > 0 else { return nil }
        guard let marked, marked < count else { return 0 }
        let next = marked + delta
        if next < 0 { return marked }
        if next < count { return next }
        return marked / columns < (count - 1) / columns ? count - 1 : marked
    }

    private func cell(_ kind: WorkKind, chosen: Bool, marked: Bool) -> some View {
        Button { pick(kind) } label: {
            ThreadIconView(icon: .kind(kind), size: 14, box: Self.cell)
                .background(RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.white.opacity(marked || hovered == kind ? 0.12 : 0)))
                .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Color.ccxAccentDefault, lineWidth: chosen ? 1.5 : 0))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { over in if over { hovered = kind } else if hovered == kind { hovered = nil } }
        .accessibilityLabel(kind.label)
        .accessibilityAddTraits(chosen ? [.isSelected, .isButton] : .isButton)
        .accessibilityIdentifier("icon-picker.\(kind.rawValue)")
    }

    /// The name under the pointer, else where the thread's icon comes from.
    private func caption(_ thread: CcxThread, chosen: WorkKind?, shown: WorkKind?) -> String {
        if let shown { return shown.label }
        guard let chosen, let icon = thread.icon else { return "Follows the title" }
        return icon.setBy == .user ? chosen.label : "\(chosen.label), picked by \(thread.agentName)"
    }

    private func pick(_ kind: WorkKind?) {
        model.iconPicker = nil
        Task { await model.store.setIcon(threadId, kind) }
    }
}
