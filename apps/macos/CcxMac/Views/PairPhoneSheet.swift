import SwiftUI

/// "Pair a Device" (Q1): a QR code the iPhone app scans (or the 8-character code typed by hand), whether the phone can
/// reach this Mac and what to do if not, then "Allow “Alex's iPhone” to control ccx?" when a phone claims it.
struct PairPhoneSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let pairing = model.pairing
        Group {
            if let claim = model.store.pairingClaims.first {
                PairingApproval(claim: claim, more: model.store.pairingClaims.count - 1)
            } else if let device = pairing.justPaired {
                PairedConfirmation(device: device) { dismiss() }
            } else {
                PairingOfferView()
            }
        }
        .frame(width: 460)
        .task { if pairing.offer == nil && model.store.pairingClaims.isEmpty { await pairing.start() } }
        .onDisappear { pairing.cancel() }
    }
}

private struct PairingOfferView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openSettings) private var openSettings

    var body: some View {
        let pairing = model.pairing
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 10) {
                Image(systemName: "iphone.gen3")
                    .font(.system(size: 15, weight: .semibold)).foregroundStyle(Color.ccxAccentDefault)
                    .frame(width: 30, height: 30).background(Circle().fill(Color.ccxAccentDefault.opacity(0.14)))
                VStack(alignment: .leading, spacing: 1) {
                    Text("Pair a Device").font(.system(size: 15, weight: .semibold))
                    Text("Use your Claude sessions from your iPhone, or from another Mac with \(Brand.name).")
                        .font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary)
                }
            }
            if let offer = pairing.offer {
                if !offer.reachability.ok {
                    ForEach(Array(PairingModel.advice(offer.reachability).enumerated()), id: \.offset) { _, advice in
                        ReachabilityAdvice(advice: advice)
                    }
                }
                TimelineView(.periodic(from: .now, by: 1)) { ctx in
                    let expired = pairing.expired(now: ctx.date)
                    HStack(alignment: .center, spacing: 18) {
                        QRCodeView(text: offer.qr, dimmed: expired || !offer.reachability.ok)
                            .overlay {
                                if expired && !pairing.loading {
                                    VStack(spacing: 10) {
                                        Text("Code expired").font(.system(size: 13, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
                                        Button("New Code") { Task { await pairing.start() } }.buttonStyle(PrimaryButtonStyle())
                                    }
                                    .padding(14)
                                    .background(Color.ccxSurfaceBase.opacity(0.92), in: .rect(cornerRadius: 10))
                                }
                            }
                        VStack(alignment: .leading, spacing: 10) {
                            Text("On your iPhone, open \(Brand.name) and tap **Scan Code**. On another Mac, choose **Connect to Another Mac…** and paste the link. Or type this code:")
                                .font(.system(size: 12)).foregroundStyle(Chrome.textSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                            Text(PairingModel.formattedCode(offer.code))
                                .font(.system(size: 30, weight: .semibold, design: .monospaced))
                                .foregroundStyle(expired ? Chrome.textTertiary : Chrome.textPrimary)
                                .textSelection(.enabled)
                                .accessibilityIdentifier("pairing.code")
                            if expired {
                                Label(pairing.loading ? "Getting a new code…" : "Couldn't get a new code", systemImage: "clock")
                                    .font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary)
                            } else {
                                let s = pairing.secondsLeft(now: ctx.date)
                                Label("Expires in \(s / 60):\(String(format: "%02d", s % 60))", systemImage: "clock")
                                    .font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary).monospacedDigit()
                            }
                            Button {
                                copy(offer.qr)
                            } label: {
                                Label("Copy Link for Another Mac", systemImage: "link")
                            }
                            .buttonStyle(.link).font(.system(size: 11.5))
                            .disabled(expired)
                            .accessibilityIdentifier("pairing.copyLink")
                            Text("You confirm the device here before it gets access.")
                                .font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                if let host = offer.payload.hosts.first {
                    HStack(spacing: 6) {
                        Circle().fill(offer.reachability.ok ? Color.ccxStatusDoneDot : Color.ccxStatusIdleDot).frame(width: 6, height: 6)
                        Text(offer.reachability.ok ? "Reachable over Tailscale at \(host)" : "Not reachable from the phone yet")
                            .font(.system(size: 11)).foregroundStyle(Chrome.textTertiary).lineLimit(1).truncationMode(.middle)
                    }
                }
            } else if let problem = pairing.problem {
                Text(problem).font(.system(size: 12.5)).foregroundStyle(Color.ccxStatusNeedsInputFg)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                HStack { Spacer(); ProgressView().controlSize(.small); Spacer() }.frame(height: 180)
            }
            HStack(spacing: 8) {
                Button("Paired Devices…") {
                    AppModel.sharedDefaults.set("devices", forKey: "ccx.settingsTab")
                    dismiss()
                    openSettings()
                }
                .buttonStyle(.link).font(.system(size: 12))
                Spacer()
                // Expired: the button is over the QR code.
                if pairing.loading || !pairing.expired(now: .now) {
                    Button("New Code") { Task { await pairing.start() } }
                        .buttonStyle(SecondaryButtonStyle())
                        .disabled(pairing.loading)
                }
                Button("Done") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(PrimaryButtonStyle())
            }
        }
        .padding(20)
        // The sheet is still open when the code runs out: show the next one.
        .task(id: pairing.offer?.expiresAt) { await pairing.renewWhenExpired() }
    }
}

private struct ReachabilityAdvice: View {
    var advice: PairingModel.Advice

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "network.slash").font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Color.ccxStatusNeedsInputDot).padding(.top, 1)
            VStack(alignment: .leading, spacing: 4) {
                Text(advice.title).font(.system(size: 12.5, weight: .semibold))
                Text(advice.detail).font(.system(size: 11.5)).foregroundStyle(Chrome.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                switch advice.action {
                case .openTailscale:
                    Button("Open Tailscale") { PairingModel.openTailscale() }.buttonStyle(PrimaryButtonStyle()).padding(.top, 2)
                case .downloadTailscale:
                    Button("Download Tailscale") { NSWorkspace.shared.open(PairingModel.tailscaleDownload) }
                        .buttonStyle(PrimaryButtonStyle()).padding(.top, 2)
                case .none:
                    EmptyView()
                }
            }
            Spacer(minLength: 0)
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(Color.ccxStatusNeedsInputTint))
        .accessibilityIdentifier("pairing.reachability")
    }
}

private struct QRCodeView: View {
    var text: String
    var dimmed: Bool

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.white)
            if let image = PairingModel.qrImage(text, size: 150) {
                Image(nsImage: image).interpolation(.none).resizable().scaledToFit().padding(10)
            }
        }
        .frame(width: 164, height: 164)
        .opacity(dimmed ? 0.25 : 1)
        .accessibilityLabel("Pairing QR code")
    }
}

/// "Allow “Alex's iPhone” to control ccx?" — Don't Allow is the default; Allow must be clicked.
private struct PairingApproval: View {
    @Environment(AppModel.self) private var model
    var claim: PairingClaim
    var more: Int
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Image(systemName: "iphone.gen3.radiowaves.left.and.right")
                    .font(.system(size: 15, weight: .semibold)).foregroundStyle(Color.ccxStatusNeedsInputDot)
                    .frame(width: 30, height: 30).background(Circle().fill(Color.ccxStatusNeedsInputDot.opacity(0.14)))
                Text("Allow “\(claim.deviceName)” to control \(Brand.name)?").font(.system(size: 15, weight: .semibold))
                    .fixedSize(horizontal: false, vertical: true)
            }
            Text("It will see your projects and threads, read the conversations, send prompts and answer permission requests. You can remove it any time in Settings › Devices.")
                .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary).fixedSize(horizontal: false, vertical: true)
            VStack(alignment: .leading, spacing: 3) {
                if let from = Self.peerText(claim.peer) {
                    Label(from, systemImage: "point.3.connected.trianglepath.dotted")
                }
                Label("Address \(claim.peer.address)", systemImage: "network")
            }
            .font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary)
            if claim.peer.local {
                Label("This request came from this Mac itself, not from a phone. Only allow it if you are testing.",
                      systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 12)).foregroundStyle(Color.ccxStatusNeedsInputFg)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if more > 0 {
                Text("\(more) more request\(more == 1 ? "" : "s") waiting after this one.")
                    .font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
            }
            HStack(spacing: 8) {
                Spacer()
                Button("Don't Allow") { decide(false) }
                    .keyboardShortcut(.cancelAction)
                    .buttonStyle(SecondaryButtonStyle())
                    .disabled(busy)
                Button("Allow") { decide(true) }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(busy)
                    .accessibilityIdentifier("pairing.allow")
            }
        }
        .padding(20)
    }

    static func peerText(_ p: PairingPeer) -> String? {
        switch (p.node, p.login) {
        case let (n?, l?): "From “\(n)”, signed in to Tailscale as \(l)"
        case let (n?, nil): "From “\(n)” on your tailnet"
        case let (nil, l?): "From a device signed in to Tailscale as \(l)"
        default: nil
        }
    }

    private func decide(_ allow: Bool) {
        busy = true
        Task {
            let r = await model.store.decidePairing(claim.id, approve: allow)
            if allow, let r { model.pairing.noteApproved(r.device) }
            busy = false
        }
    }
}

private struct PairedConfirmation: View {
    var device: Device
    var done: () -> Void

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: "checkmark.circle.fill").font(.system(size: 36)).foregroundStyle(Color.ccxStatusDoneDot)
            Text("“\(device.name)” is paired").font(.system(size: 15, weight: .semibold))
            Text("It now shows your projects. Remove it any time in Settings › Devices.")
                .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary).multilineTextAlignment(.center)
            Button("Done", action: done).keyboardShortcut(.defaultAction).buttonStyle(PrimaryButtonStyle())
        }
        .padding(24)
        .frame(maxWidth: .infinity)
    }
}
