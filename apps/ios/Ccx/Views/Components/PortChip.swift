import SwiftUI
import UIKit

/// "⚡ 5173": a port a thread's terminals listen on (`Thread.ports`, `AuxTerminal.ports`). Tapping it opens
/// http://<Mac>:<port> when that answers over Tailscale, otherwise explains that the server is Mac-only
/// (`View.opensPorts()` provides the action).
struct PortChip: View {
    @Environment(\.openPort) private var openPort
    let port: Int
    var compact = false

    var body: some View {
        Button { openPort(port) } label: {
            HStack(spacing: compact ? 2 : 3) {
                Image(systemName: "bolt.fill").font(.system(size: compact ? Metrics.glyphTiny : Metrics.glyphSmall, weight: .bold))
                Text(String(port))
            }
            .font(compact ? CCXFont.meta.monospacedDigit().weight(.medium) : CCXFont.label.monospacedDigit())
            .padding(.horizontal, compact ? CCXSpace.s6 : CCXSpace.s8)
            .padding(.vertical, compact ? CCXSpace.s2 : CCXSpace.s2 + 1)
            .foregroundStyle(Color.ccxTextSecondary)
            .background(Color.ccxFillHover, in: .capsule)
            .overlay(Capsule().stroke(Color.ccxBorderDefault, lineWidth: Metrics.hairline))
        }
        .buttonStyle(.borderless)
        .accessibilityLabel("Port \(port)")
    }
}

extension EnvironmentValues {
    @Entry var openPort: (Int) -> Void = { _ in }
}

/// Gives the port chips below it their action and the "Running on your Mac" note.
private struct PortOpening: ViewModifier {
    @Environment(AppStore.self) private var store
    @State private var note: PortNote?

    struct PortNote: Identifiable {
        let port: Int
        var id: Int { port }
    }

    func body(content: Content) -> some View {
        let host = store.client.macHost
        content
            .environment(\.openPort, { port in
                Task {
                    if let url = await PortProbe.reachableURL(host: host, port: port) {
                        await UIApplication.shared.open(url)
                    } else {
                        note = PortNote(port: port)
                    }
                }
            })
            .alert(item: $note) { note in
                Alert(title: Text("Running on your Mac"),
                      message: Text("It listens at localhost:\(String(note.port)) on the Mac only, so this iPhone can't open it. To reach it from here, start it listening on all addresses (for example --host 0.0.0.0)."),
                      primaryButton: .default(Text("Copy Address")) { UIPasteboard.general.string = "http://localhost:\(note.port)" },
                      secondaryButton: .cancel(Text("OK")))
            }
    }
}

extension View {
    func opensPorts() -> some View { modifier(PortOpening()) }
}
