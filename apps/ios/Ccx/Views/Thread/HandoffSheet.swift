import SwiftUI

/// "Continue in Codex": what happens, a note, and exactly the text that goes to the other company. Asked each time.
struct HandoffSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let target: HandoffTarget
    /// The other agent has the thread.
    var handedOver: () -> Void = {}
    @State private var draft: HandoffDraft?
    @State private var showsText = false
    @State private var sent = 0
    @FocusState private var writes: Bool
    private static let note = "note"

    var body: some View {
        let thread = store.state.thread(target.threadId), name = CodingAgent.name(target.to)
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView { content(thread, name: name) }
                    .scrollDismissesKeyboard(.interactively)
                    // With large text the keyboard leaves little room: the line being written stays in it.
                    .onChange(of: draft?.note) { if writes { proxy.scrollTo(Self.note, anchor: .bottom) } }
                    .onChange(of: writes) { _, now in
                        guard now else { return }
                        Task {
                            // Once the keyboard is up.
                            try? await Task.sleep(for: .milliseconds(350))
                            if writes { withAnimation(.snappy) { proxy.scrollTo(Self.note, anchor: .bottom) } }
                        }
                    }
            }
            .background(Color.ccxSurfaceRaised)
            .safeAreaInset(edge: .bottom, spacing: 0) { confirm(name) }
            .navigationTitle("Continue in \(name)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { dismiss() }
                        .tint(Color.ccxTextPrimary)
                        .disabled(draft?.isSending == true)
                        .accessibilityIdentifier("handoff.cancel")
                }
            }
        }
        .environment(\.wellFill, .ccxFillHover)
        .presentationDetents([.large])
        // A swipe that was meant to scroll does not take a note away.
        .interactiveDismissDisabled(draft.map { $0.isSending || !$0.note.isEmpty } ?? false)
        .sheetSurface()
        .sensoryFeedback(.success, trigger: sent)
        .task {
            guard draft == nil else { return }
            let draft = store.handoffDraft(target.threadId, to: target.to)
            self.draft = draft
            await draft.load()
        }
        // It went through without its answer reaching this iPhone, or on the Mac.
        .onChange(of: thread?.agentId) { _, now in if now == target.to, draft?.isSending != true { dismiss() } }
    }

    private func content(_ thread: CcxThread?, name: String) -> some View {
        VStack(alignment: .leading, spacing: CCXSpace.s20) {
            VStack(alignment: .leading, spacing: CCXSpace.s6) {
                Text(thread?.title ?? "")
                    .font(.headline)
                    .foregroundStyle(Color.ccxTextPrimary)
                    .lineLimit(3)
                Text(HandoffPreview.explained(from: CodingAgent.name(draft?.preview?.from ?? thread?.agent), to: name, place: "thread and folder",
                                              resumes: draft?.preview?.resumes == true))
                    .font(.subheadline)
                    .foregroundStyle(Color.ccxTextSecondary)
            }
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, CCXSpace.s4)
            if let draft { form(draft, name: name) }
        }
        .padding(.horizontal, CCXSpace.s16)
        .padding(.top, CCXSpace.s12)
        .padding(.bottom, CCXSpace.s24)
        .contentShape(.rect)
        .onTapGesture { writes = false }
    }

    private func confirm(_ name: String) -> some View {
        Button(action: send) { BusyLabel("Continue in \(name)", busy: draft?.isSending == true) }
            .buttonStyle(.primaryAction)
            .controlSize(.large)
            .disabled(draft?.canSend != true || store.isOffline)
            .accessibilityIdentifier("handoff.confirm")
            .padding(.horizontal, CCXSpace.s16)
            .padding(.vertical, CCXSpace.s8)
            // The text fades out under it, as a chat does under the composer.
            .background(alignment: .bottom) {
                LinearGradient(stops: [.init(color: Color.ccxSurfaceRaised.opacity(0), location: 0), .init(color: Color.ccxSurfaceRaised, location: 0.35)],
                               startPoint: .top, endPoint: .bottom)
                    .padding(.top, -CCXSpace.s24)
                    .ignoresSafeArea(edges: .bottom)
                    .allowsHitTesting(false)
            }
    }

    @ViewBuilder private func form(_ draft: HandoffDraft, name: String) -> some View {
        @Bindable var draft = draft
        VStack(alignment: .leading, spacing: CCXSpace.s6) {
            TextField("Note for \(name) (optional)", text: $draft.note, axis: .vertical)
                .lineLimit(2...6)
                .font(ChatStyle.body)
                .foregroundStyle(Color.ccxTextPrimary)
                .tint(Color.ccxTextPrimary)
                .focused($writes)
                .disabled(draft.isSending)
                .padding(CCXSpace.s16)
                .contentShape(.rect)
                .onTapGesture { writes = true }
                .well(radius: ChatStyle.cardRadius)
                .accessibilityIdentifier("handoff.note")
            if draft.noteIsTooLong { problem("This note is too long to send. Shorten it a little.") }
        }
        .id(Self.note)
        if let preview = draft.preview {
            // Above the text: what is wrong matters before what is in it.
            if let text = draft.problem { problem(text) }
            if !preview.warnings.isEmpty { warnings(preview.warnings) }
            HandoffTextCard(preview: preview, isOpen: $showsText)
        } else if let text = draft.problem {
            VStack(alignment: .leading, spacing: CCXSpace.s12) {
                problem(text)
                Button("Try Again") { Task { await draft.load() } }.buttonStyle(.quietAction).accessibilityIdentifier("handoff.reload")
            }
        } else {
            HStack(spacing: CCXSpace.s10) {
                ProgressView().controlSize(.small)
                Text("Reading the conversation…").font(.subheadline).foregroundStyle(Color.ccxTextTertiary)
            }
            .frame(minHeight: Metrics.minTap)
            .padding(.horizontal, CCXSpace.s4)
        }
    }

    private func problem(_ text: String) -> some View {
        Text(text)
            .font(.subheadline)
            .foregroundStyle(CCXStatus.needsInput.fg)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, CCXSpace.s4)
            .accessibilityIdentifier("handoff.problem")
    }

    private func warnings(_ all: [HandoffWarning]) -> some View {
        VStack(alignment: .leading, spacing: CCXSpace.s10) {
            ForEach(Array(all.enumerated()), id: \.offset) { _, warning in
                HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s10) {
                    Image(systemName: "exclamationmark.triangle").foregroundStyle(CCXStatus.needsInput.dot)
                    Text(warning.text).foregroundStyle(Color.ccxTextSecondary).fixedSize(horizontal: false, vertical: true)
                }
                .font(.subheadline)
                .accessibilityElement(children: .combine)
            }
        }
        .padding(.horizontal, CCXSpace.s4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("handoff.warnings")
    }

    private func send() {
        writes = false
        guard let draft else { return }
        Task {
            // The word a keyboard still composes joins the note as the field lets go.
            await Task.yield()
            guard await draft.send() else { return }
            sent += 1
            dismiss()
            handedOver()
        }
    }
}

/// Who gets the text, how much it is, and all of it.
private struct HandoffTextCard: View {
    let preview: HandoffPreview
    @Binding var isOpen: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { withAnimation(.snappy) { isOpen.toggle() } } label: {
                VStack(alignment: .leading, spacing: CCXSpace.s6) {
                    HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s8) {
                        Text("This text will be sent to \(preview.recipient)")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(Color.ccxTextPrimary)
                            .multilineTextAlignment(.leading)
                        Spacer(minLength: CCXSpace.s8)
                        Text(preview.size).font(.footnote.monospacedDigit()).foregroundStyle(Color.ccxTextTertiary).fixedSize()
                        Image(systemName: "chevron.right")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(Color.ccxTextTertiary)
                            .rotationEffect(.degrees(isOpen ? 90 : 0))
                    }
                    Text(preview.secrets)
                        .font(.footnote)
                        .foregroundStyle(Color.ccxTextTertiary)
                        .multilineTextAlignment(.leading)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(CCXSpace.s16)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityHint(isOpen ? "Hides the text" : "Shows the text")
            .accessibilityValue(isOpen ? "expanded" : "collapsed")
            .accessibilityIdentifier("handoff.text")
            if isOpen {
                Rectangle().fill(Color.ccxBorderSubtle).frame(height: Metrics.hairline)
                PlainLongText(text: preview.text)
                    .padding(CCXSpace.s16)
                    .accessibilityIdentifier("handoff.fullText")
            }
        }
        .well(radius: ChatStyle.cardRadius)
    }
}

/// Text of any length as it is, to read and select. In parts: one view of a thousand lines is higher than what can be drawn.
struct PlainLongText: View {
    let text: String
    private static let part = 60

    var body: some View {
        // The distance between two lines of one part.
        LazyVStack(alignment: .leading, spacing: CCXSpace.s2) {
            ForEach(Array(Self.parts(text).enumerated()), id: \.offset) { _, part in
                Text(part)
                    .font(.system(.footnote, design: .monospaced))
                    .foregroundStyle(Color.ccxTextSecondary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    /// Whole lines: put together again with line breaks they are the text.
    static func parts(_ text: String) -> [String] {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        return stride(from: 0, to: lines.count, by: part).map { lines[$0..<min($0 + part, lines.count)].joined(separator: "\n") }
    }
}
