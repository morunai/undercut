import SwiftUI

/// "Change Icon…": every kind of work as a grid with search, and Automatic (the icon that follows from the title). A pick
/// is the user's: Claude leaves it alone.
struct ThreadIconSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let threadId: String
    @State private var query = ""
    @State private var saving = false

    var body: some View {
        let icon = store.state.thread(threadId)?.icon
        let kinds = WorkKind.matching(query)
        NavigationStack {
            ScrollView {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 76), spacing: CCXSpace.s4)], spacing: CCXSpace.s8) {
                    ForEach(kinds, id: \.self) { kind in cell(kind, chosen: icon?.kind == kind.rawValue) }
                }
                .padding(.horizontal, CCXSpace.s12)
                if icon?.setBy == .claude {
                    Text("\(store.state.thread(threadId)?.agentName ?? CodingAgent.name(nil)) picked the current icon.")
                        .font(CCXFont.meta).foregroundStyle(Color.ccxTextTertiary).padding(CCXSpace.s12)
                }
            }
            .background(Color.ccxSurfaceRaised)
            .overlay { if kinds.isEmpty { ContentUnavailableView.search(text: query) } }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search icons")
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .navigationTitle("Icon")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Automatic") { pick(nil) }
                        .disabled(icon == nil || saving)
                        .accessibilityHint("Follows the thread's title")
                        .accessibilityIdentifier("icon.automatic")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .sheetSurface()
    }

    private func cell(_ kind: WorkKind, chosen: Bool) -> some View {
        Button { pick(kind) } label: {
            VStack(spacing: CCXSpace.s2) {
                ThreadIconView(icon: .kind(kind), size: 20, box: 36)
                Text(kind.label)
                    .font(CCXFont.meta)
                    .foregroundStyle(Color.ccxTextSecondary)
                    .multilineTextAlignment(.center)
                    .lineLimit(2, reservesSpace: true)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, CCXSpace.s6)
            .background(chosen ? Color.ccxFillSelected : .clear, in: .rect(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.ccxTextPrimary, lineWidth: chosen ? 1.5 : 0))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(saving)
        .accessibilityLabel(kind.label)
        .accessibilityAddTraits(chosen ? .isSelected : [])
        .accessibilityIdentifier("icon.\(kind.rawValue)")
    }

    private func pick(_ kind: WorkKind?) {
        saving = true
        Task {
            // Not before the answer: a sheet on its way out takes the error with it.
            if await store.setIcon(threadId, kind) { dismiss() }
            saving = false
        }
    }
}
