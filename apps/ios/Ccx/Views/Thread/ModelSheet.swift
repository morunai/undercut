import SwiftUI

/// "Opus 5.6 High" in the composer: opens the choice of model and effort.
struct ModelPill: View {
    let line: Statusline
    let action: () -> Void

    var body: some View {
        if let model = line.model {
            Button(action: action) {
                HStack(spacing: CCXSpace.s6) {
                    Text(ModelChoice.short(model)).foregroundStyle(Color.ccxTextPrimary)
                    if let effort = line.effort {
                        Text(ModelChoice.effort(effort)).foregroundStyle(Color.ccxTextTertiary)
                    }
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Color.ccxTextTertiary)
                }
                .font(ChatStyle.meta.weight(.medium))
                .lineLimit(1)
                .padding(.horizontal, CCXSpace.s8)
                .frame(minHeight: ChatStyle.composerButton)
                .contentShape(.capsule)
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel("Model, \(ModelChoice.short(model))" + (line.effort.map { ", effort \(ModelChoice.effort($0))" } ?? ""))
            .accessibilityIdentifier("composer.model")
        }
    }
}

/// The models of Claude Code and how hard they think, for this session.
struct ModelSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let threadId: String
    @State private var choice: ModelChoice?

    var body: some View {
        let line = store.statusline(threadId)
        NavigationStack {
            List {
                if let choice { rows(choice, line) }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(.compact)
            .contentMargins(.top, CCXSpace.s8, for: .scrollContent)
            .scrollContentBackground(.hidden)
            .overlay { if let choice { empty(choice) } }
            .navigationTitle("Model")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { dismiss() }
                        .tint(Color.ccxTextPrimary)
                        .accessibilityIdentifier("sheet.close")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .sheetSurface()
        .task {
            guard choice == nil else { return }
            let choice = ModelChoice(list: { [client = store.client, other = store.state.thread(threadId)?.otherAgent] in
                                         other == nil ? try await client.listModels() : try await client.listModels(ofThread: threadId)
                                     },
                                     set: { [client = store.client] in try await client.setModel(threadId: threadId, $0.request(confirmed: $1)) },
                                     current: { [store] in store.statusline(threadId) })
            self.choice = choice
            await choice.load()
        }
        .alert("Switch model?", isPresented: Binding(get: { choice?.question != nil }, set: { if !$0 { choice?.question = nil } }),
               presenting: choice?.question) { question in
            Button("Switch") { Task { await choice?.choose(question.pick, confirmed: true) } }
            Button("Cancel", role: .cancel) {}
        } message: { Text($0.text) }
        .accessibilityIdentifier("model.sheet")
    }

    @ViewBuilder private func rows(_ choice: ModelChoice, _ line: Statusline?) -> some View {
        let inUse = ModelChoice.inUse(choice.models, line)
        if let problem = choice.problem, !choice.models.isEmpty {
            Text(problem)
                .font(CCXFont.row)
                .foregroundStyle(CCXStatus.needsInput.fg)
                .listRowBackground(Color.ccxFillHover)
                .accessibilityIdentifier("model.problem")
        }
        if !choice.models.isEmpty {
            Section {
                ForEach(choice.models, id: \.id) { model in
                    let words = ModelChoice.words(model)
                    Button {
                        if inUse?.id != model.id { Task { await choice.choose(.init(model: model.id)) } }
                    } label: {
                        HStack(spacing: CCXSpace.s12) {
                            VStack(alignment: .leading, spacing: CCXSpace.s2) {
                                Text(words.title).font(CCXFont.bodyStrong).foregroundStyle(Color.ccxTextPrimary)
                                if let detail = words.detail {
                                    Text(detail).font(CCXFont.meta).foregroundStyle(Color.ccxTextSecondary)
                                }
                            }
                            Spacer(minLength: 0)
                            if choice.setting?.model == model.id {
                                ProgressView().controlSize(.small)
                            } else if inUse?.id == model.id {
                                Image(systemName: "checkmark").font(.system(size: 15, weight: .semibold)).foregroundStyle(Color.ccxChatWorking)
                            }
                        }
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(inUse?.id == model.id ? .isSelected : [])
                    .accessibilityIdentifier("model.\(model.id)")
                }
            }
            .listRowBackground(Color.ccxFillHover)
            if let levels = inUse?.efforts, !levels.isEmpty {
                Section {
                    let picker = Picker("Effort", selection: Binding(get: { choice.setting?.effort ?? line?.effort ?? "" },
                                                        set: { level in Task { await choice.choose(.init(effort: level)) } })) {
                        ForEach(levels, id: \.self) { Text(ModelChoice.effort($0)).tag($0) }
                    }
                    .accessibilityIdentifier("model.effort")
                    if ModelChoice.fitsInARow(levels) {
                        picker.pickerStyle(.segmented)
                            .listRowInsets(EdgeInsets())
                            .listRowBackground(Color.clear)
                    } else {
                        picker.pickerStyle(.menu)
                            .tint(Color.ccxTextPrimary)
                            .listRowBackground(Color.ccxFillHover)
                    }
                } header: {
                    Text("Effort")
                } footer: {
                    Text("For this session only. New sessions start with your default.")
                }
            }
        }
    }

    @ViewBuilder private func empty(_ choice: ModelChoice) -> some View {
        if choice.models.isEmpty {
            if let problem = choice.problem {
                ContentUnavailableView {
                    Label("No models to show", systemImage: "cpu")
                } description: {
                    Text(problem)
                } actions: {
                    Button("Try Again") { Task { await choice.load() } }.buttonStyle(.glass)
                }
            } else {
                ProgressView()
            }
        }
    }
}
