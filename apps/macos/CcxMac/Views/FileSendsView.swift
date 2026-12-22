import SwiftUI

/// The files being sent to another Mac, above the bottom edge of its window: name, progress, Cancel, Retry.
struct FileSendsView: View {
    var sends: FileSends

    var body: some View {
        VStack(spacing: 6) {
            ForEach(sends.items.filter(\.visible)) { FileSendRow(send: $0, sends: sends) }
        }
    }
}

private struct FileSendRow: View {
    var send: FileSend
    var sends: FileSends

    private var failed: Bool { if case .failed = send.phase { true } else { false } }

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: failed ? "exclamationmark.triangle.fill" : "arrow.up.circle.fill")
                .foregroundStyle(failed ? Color.ccxStatusFailedDot : Color.ccxAccentDefault)
            VStack(alignment: .leading, spacing: 4) {
                Text(failed ? "Couldn't send “\(send.name)”" : "Sending “\(send.name)”")
                    .font(.system(size: 12.5)).foregroundStyle(Chrome.textPrimary).lineLimit(1).truncationMode(.middle)
                if !failed {
                    if send.phase == .confirming {
                        ProgressView().progressViewStyle(.linear).controlSize(.small)
                    } else {
                        ProgressView(value: send.fraction).progressViewStyle(.linear).controlSize(.small)
                    }
                }
                Text(send.status).font(.system(size: 11)).monospacedDigit().foregroundStyle(Chrome.textSecondary).lineLimit(2)
            }
            if failed {
                Button("Retry") { sends.retry(send.id) }.controlSize(.small)
            }
            Button { sends.cancel(send.id) } label: { Image(systemName: "xmark").font(.system(size: 10, weight: .bold)) }
                .buttonStyle(.plain).foregroundStyle(Chrome.textSecondary)
                .help(failed ? "Dismiss" : "Cancel").accessibilityLabel(failed ? "Dismiss" : "Cancel sending \(send.name)")
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .frame(width: 340)
        .background(.regularMaterial, in: .rect(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.white.opacity(0.08)))
        .shadow(color: .black.opacity(0.3), radius: 14, y: 4)
    }
}
