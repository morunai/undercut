import SwiftUI

/// What Claude asks with `AskUserQuestion`, one question at a time: its options, and a line for words of one's own. The
/// terminal shows the same questions; the first answer wins.
struct QuestionCard: View {
    @Environment(AppStore.self) private var store
    let request: PermissionRequest
    let questions: [ClaudeQuestion]
    /// The keyboard is up for words of one's own.
    @Binding var writes: Bool
    let showTerminal: () -> Void
    let answered: (GivenAnswer) -> Void

    @State private var sending = false
    @FocusState private var writing: Bool

    private var answers: QuestionAnswers { store.answering[request.id] ?? QuestionAnswers() }
    /// What is chosen, not each letter typed.
    private var picks: [Bool] {
        questions.indices.flatMap { q in questions[q].options.indices.map { answers.isChosen($0, of: q) } }
    }
    private var step: Int { min(max(0, answers.step), questions.count - 1) }
    private var isLast: Bool { step == questions.count - 1 }

    var body: some View {
        let question = questions[step], title = PermissionAsk.question(questions).title(agent: store.state.thread(request.threadID)?.agentName ?? CodingAgent.name(nil))
        SlotCard(status: .needsInput, symbol: "questionmark.bubble", title: title) {
            if questions.count > 1 { place }
            ScrollView {
                VStack(alignment: .leading, spacing: CCXSpace.s12) {
                    VStack(alignment: .leading, spacing: CCXSpace.s2) {
                        Text(question.text)
                            .font(CCXFont.row.weight(.medium))
                            .foregroundStyle(Color.ccxTextPrimary)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityAddTraits(.isHeader)
                        if question.multiple {
                            Text("Choose any that apply").font(CCXFont.meta).foregroundStyle(Color.ccxTextTertiary)
                        }
                    }
                    VStack(spacing: CCXSpace.s6) {
                        ForEach(Array(question.options.enumerated()), id: \.offset) { n, option in
                            OptionRow(option: option, multiple: question.multiple, chosen: answers.isChosen(n, of: step)) {
                                writing = false
                                change { $0.choose(n, of: step, in: questions) }
                            }
                            .accessibilityIdentifier("question.option.\(n)")
                        }
                        ownWords(question)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            // Above the keyboard there is room for less.
            .frame(maxHeight: writing ? 180 : 340)
            .fixedSize(horizontal: false, vertical: true)
            .scrollBounceBehavior(.basedOnSize)
            .defaultScrollAnchor(writing ? .bottom : .top)
            .id(step)
            .disabled(sending)
            Answer(request: request, showTerminal: showTerminal) { buttons }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(title)
        .sensoryFeedback(.selection, trigger: picks)
        .onChange(of: writing) { writes = writing }
        .onDisappear { writes = false }
    }

    /// Which question this is, and the way back to the one before.
    private var place: some View {
        HStack(spacing: CCXSpace.s4) {
            Text("Question \(step + 1) of \(questions.count)")
                .font(CCXFont.meta)
                .foregroundStyle(Color.ccxTextTertiary)
                .monospacedDigit()
            Spacer(minLength: 0)
            if step > 0 {
                Button { move(to: step - 1) } label: {
                    Label("Back", systemImage: "chevron.left")
                        .font(CCXFont.meta.weight(.medium))
                        .foregroundStyle(Color.ccxTextSecondary)
                        .frame(minWidth: Metrics.minTap, minHeight: Metrics.minTap, alignment: .trailing)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .padding(.vertical, -CCXSpace.s12)
                .disabled(sending)
                .accessibilityIdentifier("question.back")
            }
        }
    }

    private func ownWords(_ question: ClaudeQuestion) -> some View {
        TextField(question.options.isEmpty ? "Your answer" : "Something else",
                  text: Binding { answers.words(for: step) } set: { text in change { $0.write(text, for: step, in: questions) } }, axis: .vertical)
            .lineLimit(1...4)
            .font(CCXFont.row)
            .foregroundStyle(Color.ccxTextPrimary)
            .tint(Color.ccxTextPrimary)
            .focused($writing)
            .padding(.horizontal, CCXSpace.s12)
            .padding(.vertical, CCXSpace.s10)
            .frame(minHeight: Metrics.minTap)
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.ccxBorderStrong))
            .contentShape(.rect)
            .onTapGesture { writing = true }
            .accessibilityIdentifier("question.words")
    }

    private var buttons: some View {
        HStack(spacing: CCXSpace.s8) {
            Button(action: showTerminal) { BusyLabel("Show Terminal", busy: false) }
                .buttonStyle(.quietAction)
                .accessibilityIdentifier("permission.showTerminal")
            Button { if isLast { send() } else { move(to: step + 1) } } label: {
                BusyLabel(isLast ? "Send Answer" : "Next", busy: sending)
            }
            .buttonStyle(.primaryAction)
            .disabled(answers.answer(to: step, in: questions) == nil || isLast && (answers.all(questions) == nil || store.isOffline))
            .accessibilityIdentifier(isLast ? "question.send" : "question.next")
        }
        .controlSize(.large)
        .disabled(sending)
    }

    private func change(_ edit: (inout QuestionAnswers) -> Void) {
        var now = answers
        edit(&now)
        store.answering[request.id] = now
    }

    private func move(to step: Int) {
        writing = false
        change { $0.step = step }
    }

    private func send() {
        guard !sending, let all = answers.all(questions) else { return }
        writing = false
        sending = true
        Task {
            let arrived = await store.answer(request.id, all)
            answered(GivenAnswer(outcome: arrived ? .approved : .notSent))
            // Once it arrived the card only waits to be taken away.
            if !arrived { sending = false }
        }
    }
}

private struct OptionRow: View {
    let option: ClaudeQuestion.Option
    let multiple: Bool
    let chosen: Bool
    let choose: () -> Void

    var body: some View {
        Button(action: choose) {
            VStack(alignment: .leading, spacing: CCXSpace.s8) {
                HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s10) {
                    Image(systemName: multiple ? (chosen ? "checkmark.square.fill" : "square") : (chosen ? "largecircle.fill.circle" : "circle"))
                        .foregroundStyle(chosen ? Color.ccxTextPrimary : Color.ccxTextTertiary)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: CCXSpace.s2) {
                        Text(option.label).foregroundStyle(Color.ccxTextPrimary)
                        if let detail = option.detail, !detail.isEmpty {
                            Text(detail).font(CCXFont.meta).foregroundStyle(Color.ccxTextSecondary)
                        }
                    }
                    Spacer(minLength: 0)
                }
                if chosen, let preview = option.preview, !preview.isEmpty {
                    ScrollView(.horizontal) {
                        Text(preview).font(ChatStyle.code).foregroundStyle(Color.ccxTextSecondary)
                    }
                    .scrollIndicators(.hidden)
                }
            }
            .font(CCXFont.row)
            .multilineTextAlignment(.leading)
            .padding(.horizontal, CCXSpace.s12)
            .padding(.vertical, CCXSpace.s10)
            .frame(maxWidth: .infinity, minHeight: Metrics.minTap, alignment: .leading)
            .background(chosen ? Color.ccxFillSelected : Color.ccxFillHover, in: .rect(cornerRadius: 12, style: .continuous))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }
}
