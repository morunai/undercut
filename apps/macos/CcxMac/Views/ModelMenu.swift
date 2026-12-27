import SwiftUI

/// "Opus 5.6 High" in the composer: opens the choice of model and effort for this session.
struct ModelPill: View {
    @Environment(AppModel.self) private var model
    @Environment(\.chatScale) private var k
    let threadId: String
    @State private var isOpen = false
    @State private var hover = false

    var body: some View {
        if let line = model.store.statusline(threadId), let name = line.model,
           model.store.thread(threadId).map({ model.supports(.model, $0) }) ?? true {
            Button { isOpen.toggle() } label: {
                HStack(spacing: 5) {
                    Text(ModelChoice.short(name)).foregroundStyle(Chrome.textSecondary)
                    if let effort = line.effort { Text(ModelChoice.effort(effort)).foregroundStyle(Chrome.textTertiary) }
                    Image(systemName: "chevron.down").font(.system(size: 8 * k, weight: .semibold)).foregroundStyle(Chrome.textTertiary)
                }
                .font(.system(size: 12 * k)).lineLimit(1)
                .padding(.horizontal, 9).frame(height: 26 * k)
                .background(hover || isOpen ? Chrome.tabSelected : .clear, in: Capsule())
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .onHover { hover = $0 }
            .help("Model and effort of this session")
            .accessibilityLabel("Model, \(ModelChoice.short(name))" + (line.effort.map { ", effort \(ModelChoice.effort($0))" } ?? ""))
            .accessibilityIdentifier("chat.model")
            .popover(isPresented: $isOpen, arrowEdge: .top) { ModelPanel(threadId: threadId) }
        }
    }
}

private struct ModelPanel: View {
    @Environment(AppModel.self) private var model
    let threadId: String
    @State private var choice: ModelChoice?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let choice {
                if let question = choice.question {
                    ask(choice, question)
                } else if choice.models.isEmpty, choice.problem == nil {
                    ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 90)
                } else {
                    list(choice)
                }
            }
        }
        .padding(12)
        .frame(width: 290, alignment: .leading)
        .task {
            guard choice == nil else { return }
            let old = model.remote.map { "Update \(Brand.name) on \($0.name) to choose the model from here." }
                ?? "Restart \(Brand.name)'s service in Settings to choose the model from here."
            let choice = ModelChoice(list: { [api = model.api, store = model.store] in
                                         // Another agent's are its own; Claude's are the same for every thread.
                                         try await api.listModels(threadId: store.thread(threadId)?.otherAgent == nil ? nil : threadId)
                                     },
                                     set: { [api = model.api] in try await api.setModel(threadId: threadId, $0.request(confirmed: $1)) },
                                     current: { [store = model.store] in store.statusline(threadId) }, tooOld: old)
            self.choice = choice
            await choice.load()
        }
    }

    @ViewBuilder private func list(_ choice: ModelChoice) -> some View {
        let line = model.store.statusline(threadId)
        let inUse = ModelChoice.inUse(choice.models, line)
        if let problem = choice.problem {
            Text(problem).font(.system(size: 12)).foregroundStyle(Color.ccxStatusNeedsInputFg).fixedSize(horizontal: false, vertical: true)
            if choice.models.isEmpty { Button("Try Again") { Task { await choice.load() } } }
        }
        VStack(spacing: 2) {
            ForEach(choice.models, id: \.id) { m in
                ModelRow(model: m, inUse: inUse?.id == m.id, busy: choice.setting?.model == m.id) {
                    if inUse?.id != m.id { Task { await choice.choose(.init(model: m.id)) } }
                }
            }
        }
        if let levels = inUse?.efforts, !levels.isEmpty {
            Text("Effort").font(.system(size: 11, weight: .medium)).foregroundStyle(Chrome.textTertiary)
            let picker = Picker("Effort", selection: Binding(get: { choice.setting?.effort ?? line?.effort ?? "" },
                                                set: { level in Task { await choice.choose(.init(effort: level)) } })) {
                ForEach(levels, id: \.self) { Text(ModelChoice.effort($0)).tag($0) }
            }
            .labelsHidden()
            .accessibilityIdentifier("model.effort")
            if ModelChoice.fitsInARow(levels) { picker.pickerStyle(.segmented) } else { picker.pickerStyle(.menu) }
        }
        if !choice.models.isEmpty {
            Text("For this session only. New sessions start with your default.")
                .font(.system(size: 11)).foregroundStyle(Chrome.textTertiary).fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder private func ask(_ choice: ModelChoice, _ question: ModelChoice.Question) -> some View {
        Text("Switch model?").font(.system(size: 13, weight: .semibold))
        Text(question.text).font(.system(size: 12)).foregroundStyle(Chrome.textSecondary).fixedSize(horizontal: false, vertical: true)
        HStack {
            Spacer()
            Button("Cancel") { choice.question = nil }.keyboardShortcut(.cancelAction)
            Button("Switch") { Task { await choice.choose(question.pick, confirmed: true) } }.keyboardShortcut(.defaultAction)
        }
    }
}

private struct ModelRow: View {
    let model: ClaudeModel
    let inUse: Bool
    let busy: Bool
    let choose: () -> Void
    @State private var hover = false

    var body: some View {
        let words = ModelChoice.words(model)
        Button(action: choose) {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(words.title).font(.system(size: 13, weight: .medium)).foregroundStyle(Chrome.textPrimary)
                    if let detail = words.detail { Text(detail).font(.system(size: 11)).foregroundStyle(Chrome.textSecondary).lineLimit(2) }
                }
                Spacer(minLength: 0)
                if busy {
                    ProgressView().controlSize(.small)
                } else if inUse {
                    Image(systemName: "checkmark").font(.system(size: 12, weight: .semibold)).foregroundStyle(Color.ccxChatWorking)
                }
            }
            .padding(.horizontal, 8).padding(.vertical, 6)
            .background(hover ? Chrome.tabSelected : .clear, in: .rect(cornerRadius: 7))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .accessibilityAddTraits(inUse ? .isSelected : [])
        .accessibilityIdentifier("model.\(model.id)")
    }
}
