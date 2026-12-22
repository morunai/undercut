import SwiftUI
import UIKit

/// Pair this iPhone with ccx on the Mac without commands (QA P0 #1): scan the QR code from the Mac's "Pair Device…",
/// or type its 8-character code; the Mac approves; the device token goes into the Keychain.
struct PairingView: View {
    /// Open over the threads of a Mac paired before.
    var close: (() -> Void)?
    @Environment(AppModel.self) private var model
    @State private var path: [PairingStep] = []
    @State private var scanning = false
    @AppStorage("ccx.deviceName") private var deviceName = UIDevice.current.name

    enum PairingStep: Hashable {
        /// Type the code; `hosts` from a scanned code that couldn't be reached (host picker), else typed by hand.
        case code(hosts: [String], port: Int?)
        /// Advanced: the Mac's own URL + token.
        case token
    }

    var body: some View {
        let flow = model.pairing
        NavigationStack(path: $path) {
            Group {
                switch flow.phase {
                case .start:
                    PairingStart(notice: model.notice, deviceName: $deviceName,
                                 scan: { scanning = true },
                                 enterCode: { path = [.code(hosts: [], port: nil)] },
                                 useToken: { path = [.token] })
                case .claiming(let host):
                    PairingStatus(symbol: "antenna.radiowaves.left.and.right", title: "Contacting your Mac…",
                                  message: "Reaching \(host) over Tailscale.") {
                        ProgressView().controlSize(.large)
                    }
                    .accessibilityIdentifier("pairing.claiming")
                case .waiting(let w):
                    WaitingForMac(waiting: w) { flow.reset() }
                case .paired(let endpoint):
                    PairedView(endpoint: endpoint) { model.finishPairing(endpoint) }
                case .failed(let failure):
                    PairingFailureView(failure: failure, target: flow.target, retry: retry,
                                       scan: { flow.reset(); scanning = true },
                                       enterCode: { hosts in flow.reset(); path = [.code(hosts: hosts, port: flow.target?.port)] },
                                       startOver: { flow.reset() })
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color.ccxSurfaceBase)
            .animation(.smooth, value: flow.phase)
            .toolbar {
                if let close {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Close", systemImage: "xmark", action: close).accessibilityIdentifier("pairing.close")
                    }
                }
            }
            .navigationDestination(for: PairingStep.self) { step in
                switch step {
                case .code(let hosts, let port):
                    EnterCodeView(hosts: hosts, port: port, deviceName: $deviceName) { target in
                        path = []
                        flow.start(target, deviceName: deviceName)
                    }
                case .token:
                    ConnectView()
                }
            }
        }
        .fullScreenCover(isPresented: $scanning) {
            QRScannerScreen(onPayload: { payload in
                flow.start(PairingTarget(payload: payload), deviceName: deviceName)
            }, onEnterCode: {
                path = [.code(hosts: [], port: nil)]
            }, simulatedText: model.options.scanPayload)
        }
        .onAppear {
            if model.options.prefillURL != nil, path.isEmpty { path = [.token] }
            switch model.options.pairingStep {
            case "code": if path.isEmpty { path = [.code(hosts: [], port: nil)] }
            case "scan": scanning = true
            default: break
            }
        }
    }

    private func retry() {
        guard let target = model.pairing.target else { return model.pairing.reset() }
        model.pairing.start(target, deviceName: deviceName)
    }
}

// MARK: - Start

private struct PairingStart: View {
    let notice: AppModel.Notice?
    @Binding var deviceName: String
    let scan: () -> Void
    let enterCode: () -> Void
    let useToken: () -> Void
    @State private var editingName = false

    var body: some View {
        ScrollView {
            VStack(spacing: CCXSpace.s24) {
                if let notice {
                    HStack(alignment: .top, spacing: CCXSpace.s12) {
                        Image(systemName: "person.crop.circle.badge.xmark")
                            .font(.system(size: 20))
                            .foregroundStyle(CCXStatus.needsInput.fg)
                        VStack(alignment: .leading, spacing: CCXSpace.s4) {
                            Text(notice.title).font(CCXFont.bodyStrong).foregroundStyle(Color.ccxTextPrimary)
                            Text(notice.message).font(CCXFont.row).foregroundStyle(Color.ccxTextSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(CCXSpace.s16)
                    .background(CCXStatus.needsInput.tint, in: .rect(cornerRadius: CCXRadius.xl, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: CCXRadius.xl, style: .continuous).stroke(CCXStatus.needsInput.border))
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("pairing.notice")
                }

                VStack(spacing: CCXSpace.s16) {
                    HStack(spacing: CCXSpace.s12) {
                        Image(systemName: "iphone")
                            .font(.system(size: 40, weight: .light))
                        Image(systemName: "ellipsis")
                            .font(.system(size: 18, weight: .bold))
                            .foregroundStyle(Color.ccxTextTertiary)
                        Image(systemName: "laptopcomputer")
                            .font(.system(size: 52, weight: .light))
                    }
                    .foregroundStyle(Color.ccxTextPrimary)
                    .padding(.top, CCXSpace.s24)
                    Text("Pair with your Mac")
                        .font(.largeTitle.weight(.bold))
                        .foregroundStyle(Color.ccxTextPrimary)
                    Text("See your Claude threads here, answer permission requests and take over the terminal, over your own Tailscale network.")
                        .font(.body)
                        .foregroundStyle(Color.ccxTextSecondary)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                }

                VStack(alignment: .leading, spacing: CCXSpace.s12) {
                    StepRow(n: 1, text: "On your Mac, open \(Brand.name) and choose **Pair Device…** (Shift-Command-P).")
                    StepRow(n: 2, text: "Scan the QR code it shows, or type the 8-character code next to it.")
                    StepRow(n: 3, text: "Click **Allow** on the Mac. No commands, no passwords.")
                }
                .padding(CCXSpace.s16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.ccxSurfacePanel, in: .rect(cornerRadius: CCXRadius.xl, style: .continuous))

                VStack(spacing: CCXSpace.s12) {
                    Button(action: scan) {
                        Label("Scan Code", systemImage: "qrcode.viewfinder")
                            .font(CCXFont.bodyStrong)
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.glassProminent).tint(Color.ccxAccentSolid)
                    .accessibilityIdentifier("pairing.scan")
                    Button(action: enterCode) {
                        Label("Enter Code", systemImage: "keyboard")
                            .font(CCXFont.bodyStrong)
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.glass)
                    .accessibilityIdentifier("pairing.enterCode")
                }
                .controlSize(.extraLarge)

                VStack(alignment: .leading, spacing: CCXSpace.s12) {
                    Button { editingName = true } label: {
                        HStack {
                            Label("Shows on your Mac as", systemImage: "iphone.gen3")
                                .foregroundStyle(Color.ccxTextSecondary)
                            Spacer()
                            Text(deviceName).foregroundStyle(Color.ccxTextPrimary).lineLimit(1)
                            Image(systemName: "pencil").foregroundStyle(Color.ccxTextTertiary)
                        }
                        .font(CCXFont.row)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("pairing.deviceName")
                    Divider().overlay(Color.ccxBorderSubtle)
                    NotificationsNote()
                }
                .padding(CCXSpace.s16)
                .background(Color.ccxSurfacePanel, in: .rect(cornerRadius: CCXRadius.xl, style: .continuous))

                Button("Connect with a Token", action: useToken)
                    .font(CCXFont.meta)
                    .foregroundStyle(Color.ccxTextTertiary)
                    .accessibilityIdentifier("pairing.useToken")

                Text(Brand.disclaimer)
                    .font(.caption2)
                    .foregroundStyle(Color.ccxTextTertiary)
                    .multilineTextAlignment(.center)
                    .accessibilityIdentifier("pairing.disclaimer")
            }
            .padding(.horizontal, CCXSpace.s20)
            .padding(.bottom, CCXSpace.s32)
        }
        .scrollBounceBehavior(.basedOnSize)
        .alert("This iPhone's name", isPresented: $editingName) {
            TextField("Name", text: $deviceName)
            Button("Done") {}
        } message: {
            Text("Your Mac shows it when it asks you to allow pairing, and in its list of devices.")
        }
    }
}

private struct StepRow: View {
    let n: Int
    let text: LocalizedStringKey

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s12) {
            Text("\(n)")
                .font(.footnote.weight(.bold).monospacedDigit())
                .foregroundStyle(Color.ccxTextPrimary)
                .frame(width: 22, height: 22)
                .background(Color.ccxFillSelected, in: .circle)
            Text(text)
                .font(CCXFont.row)
                .foregroundStyle(Color.ccxTextSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// No push yet: say what to expect before the user relies on it.
struct NotificationsNote: View {
    var body: some View {
        HStack(alignment: .top, spacing: CCXSpace.s8) {
            Image(systemName: "bell.badge")
                .foregroundStyle(Color.ccxTextTertiary)
            Text("You hear when a thread needs you or finishes while \(Brand.name) is open or was just closed. There's no push yet: about half a minute after you leave the app, iOS stops it listening, so check back.")
                .font(CCXFont.meta)
                .foregroundStyle(Color.ccxTextTertiary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("pairing.notificationsNote")
    }
}

// MARK: - Enter code

private struct EnterCodeView: View {
    let hosts: [String]
    let port: Int?
    @Binding var deviceName: String
    let submit: (PairingTarget) -> Void

    @State private var code = ""
    @State private var address = ""
    @State private var pickedHost: String?
    @FocusState private var focus: Field?

    private enum Field { case code, address }
    private static let other = "__other__"

    var body: some View {
        let usesPicker = !hosts.isEmpty && pickedHost != Self.other
        Form {
            Section {
                TextField("K7Q2-M9XD", text: $code)
                    .font(.system(.title2, design: .monospaced).weight(.semibold))
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .keyboardType(.asciiCapable)
                    .focused($focus, equals: .code)
                    .submitLabel(.next)
                    .onSubmit { focus = usesPicker ? nil : .address }
                    .accessibilityIdentifier("pairing.code")
                    .onChange(of: code) { _, new in
                        let formatted = PairingCode.format(new)
                        if formatted != new { code = formatted }
                    }
            } header: {
                SectionLabel(text: "Code")
            } footer: {
                Text("The 8 characters next to the QR code. Each code works once, for 5 minutes.")
            }

            Section {
                if !hosts.isEmpty {
                    Picker("Address", selection: Binding(get: { pickedHost ?? hosts[0] }, set: { pickedHost = $0 })) {
                        ForEach(hosts, id: \.self) { Text($0).font(CCXFont.monoCode).tag($0) }
                        Text("Other…").tag(Self.other)
                    }
                    .pickerStyle(.inline)
                    .labelsHidden()
                    .accessibilityIdentifier("pairing.hostPicker")
                }
                if !usesPicker {
                    TextField("studio.tail1234.ts.net or 100.x.y.z", text: $address)
                        .font(CCXFont.monoCode)
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($focus, equals: .address)
                        .submitLabel(.go)
                        .onSubmit(pair)
                        .accessibilityIdentifier("pairing.address")
                }
            } header: {
                SectionLabel(text: "Your Mac")
            } footer: {
                Text("Its Tailscale name or 100.x address, shown on the Mac under the QR code. Port 47800 unless you add another (name:port).")
            }

            Section {
                Button(action: pair) {
                    Text("Pair").font(CCXFont.bodyStrong).frame(maxWidth: .infinity)
                }
                .disabled(!canPair)
                .accessibilityIdentifier("pairing.submit")
            } footer: {
                Text("Shows on your Mac as “\(deviceName)”.")
            }
        }
        .scrollContentBackground(.hidden)
        .background(Color.ccxSurfaceBase)
        .navigationTitle("Enter Code")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { focus = .code }
    }

    private var chosenHosts: [String] {
        if !hosts.isEmpty, pickedHost != Self.other {
            let first = pickedHost ?? hosts[0]
            return [first] + hosts.filter { $0 != first }
        }
        return address.trimmingCharacters(in: .whitespaces).isEmpty ? [] : [address]
    }

    private var canPair: Bool { PairingCode.isComplete(code) && !chosenHosts.isEmpty }

    private func pair() {
        guard canPair else { return }
        if !hosts.isEmpty, pickedHost != Self.other {
            submit(PairingTarget(code: code, hosts: chosenHosts, port: port ?? PairingTarget.defaultPort))
        } else {
            submit(PairingTarget.manual(code: code, address: address))
        }
    }
}

// MARK: - Status screens

private struct PairingStatus<Accessory: View>: View {
    let symbol: String
    var tint: Color = .ccxTextPrimary
    let title: String
    let message: String
    @ViewBuilder var accessory: Accessory

    var body: some View {
        VStack(spacing: CCXSpace.s16) {
            Spacer()
            Image(systemName: symbol)
                .font(.system(size: 56, weight: .light))
                .foregroundStyle(tint)
                .symbolEffect(.pulse, options: .repeating, isActive: symbol == "antenna.radiowaves.left.and.right")
            Text(title)
                .font(.title.weight(.bold))
                .foregroundStyle(Color.ccxTextPrimary)
                .multilineTextAlignment(.center)
            Text(message)
                .font(.body)
                .foregroundStyle(Color.ccxTextSecondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
            accessory
            Spacer()
        }
        .padding(.horizontal, CCXSpace.s24)
    }
}

private struct WaitingForMac: View {
    let waiting: PairingPhase.Waiting
    let cancel: () -> Void

    var body: some View {
        VStack(spacing: CCXSpace.s20) {
            Spacer()
            ZStack {
                Circle().fill(Color.ccxAccentDefault.opacity(0.12)).frame(width: 148, height: 148)
                Circle().stroke(Color.ccxAccentDefault.opacity(0.35), lineWidth: 1).frame(width: 148, height: 148)
                Image(systemName: "laptopcomputer.and.iphone")
                    .font(.system(size: 54, weight: .light))
                    .foregroundStyle(Color.ccxTextPrimary)
                    .symbolEffect(.pulse, options: .repeating)
            }
            Text("Approve on your Mac")
                .font(.title.weight(.bold))
                .foregroundStyle(Color.ccxTextPrimary)
                .accessibilityIdentifier("pairing.waiting")
            Text("\(waiting.macName) is asking whether to pair “\(waiting.deviceName)”. Click **Allow** there.")
                .font(.body)
                .foregroundStyle(Color.ccxTextSecondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)

            VStack(spacing: CCXSpace.s8) {
                HStack {
                    Text("Mac").foregroundStyle(Color.ccxTextTertiary)
                    Spacer()
                    Text(waiting.macName).foregroundStyle(Color.ccxTextPrimary)
                }
                HStack {
                    Text("Fingerprint").foregroundStyle(Color.ccxTextTertiary)
                    Spacer()
                    Text(waiting.fingerprint).font(CCXFont.monoId).foregroundStyle(Color.ccxTextSecondary)
                }
                TimelineView(.periodic(from: .now, by: 1)) { ctx in
                    HStack {
                        Text("Request expires in").foregroundStyle(Color.ccxTextTertiary)
                        Spacer()
                        Text(Format.countdown(max(0, waiting.expiresAt.timeIntervalSince(ctx.date))))
                            .monospacedDigit()
                            .foregroundStyle(Color.ccxTextSecondary)
                    }
                }
            }
            .font(CCXFont.row)
            .padding(CCXSpace.s16)
            .background(Color.ccxSurfacePanel, in: .rect(cornerRadius: CCXRadius.xl, style: .continuous))

            if waiting.reconnecting {
                Label("Lost the connection to the Mac. Retrying…", systemImage: "wifi.exclamationmark")
                    .font(CCXFont.meta)
                    .foregroundStyle(CCXStatus.needsInput.fg)
            }
            Spacer()
            Button("Cancel", action: cancel)
                .buttonStyle(.glass)
                .controlSize(.large)
                .accessibilityIdentifier("pairing.cancel")
        }
        .padding(.horizontal, CCXSpace.s24)
        .padding(.bottom, CCXSpace.s16)
    }
}

private struct PairedView: View {
    let endpoint: DaemonEndpoint
    let done: () -> Void

    var body: some View {
        VStack(spacing: CCXSpace.s20) {
            Spacer()
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 72))
                .foregroundStyle(CCXStatus.done.dot)
                .symbolEffect(.bounce, options: .nonRepeating)
            Text("Paired with \(endpoint.macName ?? "your Mac")")
                .font(.title.weight(.bold))
                .foregroundStyle(Color.ccxTextPrimary)
                .multilineTextAlignment(.center)
                .accessibilityIdentifier("pairing.paired")
            Text("This iPhone has its own key, kept only in its Keychain. You can unpair it any time in \(Brand.name) on the Mac.")
                .font(.body)
                .foregroundStyle(Color.ccxTextSecondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
            NotificationsNote()
                .padding(CCXSpace.s16)
                .background(Color.ccxSurfacePanel, in: .rect(cornerRadius: CCXRadius.xl, style: .continuous))
            Spacer()
            Button(action: done) {
                Text("Continue").font(CCXFont.bodyStrong).frame(maxWidth: .infinity)
            }
            .buttonStyle(.glassProminent).tint(Color.ccxAccentSolid)
            .controlSize(.extraLarge)
            .accessibilityIdentifier("pairing.continue")
        }
        .padding(.horizontal, CCXSpace.s24)
        .padding(.bottom, CCXSpace.s16)
    }
}

private struct PairingFailureView: View {
    let failure: PairingFailure
    let target: PairingTarget?
    let retry: () -> Void
    let scan: () -> Void
    let enterCode: ([String]) -> Void
    let startOver: () -> Void

    var body: some View {
        VStack(spacing: CCXSpace.s16) {
            Spacer()
            Image(systemName: symbol)
                .font(.system(size: 56, weight: .light))
                .foregroundStyle(CCXStatus.needsInput.fg)
            Text(failure.title)
                .font(.title.weight(.bold))
                .foregroundStyle(Color.ccxTextPrimary)
                .multilineTextAlignment(.center)
                .accessibilityIdentifier("pairing.failure")
            Text(failure.message)
                .font(.body)
                .foregroundStyle(Color.ccxTextSecondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("pairing.failureMessage")
            Spacer()
            VStack(spacing: CCXSpace.s12) {
                if failure.suggestsTailscale {
                    Button {
                        openTailscale()
                    } label: {
                        Label("Open Tailscale", systemImage: "network").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.glassProminent).tint(Color.ccxAccentSolid)
                    Button("Try Again", action: retry).buttonStyle(.glass)
                        .accessibilityIdentifier("pairing.retry")
                    if let hosts = target?.hosts, hosts.count > 0 {
                        Button("Use Another Address") { enterCode(hosts) }.buttonStyle(.glass)
                    }
                } else if failure.needsNewCode {
                    Button { scan() } label: {
                        Label("Scan New Code", systemImage: "qrcode.viewfinder").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.glassProminent).tint(Color.ccxAccentSolid)
                    Button("Enter Code") { enterCode([]) }.buttonStyle(.glass)
                } else if failure == .wrongCode || failure == .invalidCode || failure == .noAddress {
                    Button { enterCode(target?.hosts.count ?? 0 > 1 ? target?.hosts ?? [] : []) } label: {
                        Text("Enter Code Again").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.glassProminent).tint(Color.ccxAccentSolid)
                    .accessibilityIdentifier("pairing.enterAgain")
                } else {
                    Button(action: retry) { Text("Try Again").frame(maxWidth: .infinity) }
                        .buttonStyle(.glassProminent).tint(Color.ccxAccentSolid)
                        .accessibilityIdentifier("pairing.retry")
                }
                Button("Start Over", action: startOver)
                    .font(CCXFont.meta)
                    .foregroundStyle(Color.ccxTextTertiary)
                    .accessibilityIdentifier("pairing.startOver")
            }
            .controlSize(.large)
        }
        .padding(.horizontal, CCXSpace.s24)
        .padding(.bottom, CCXSpace.s16)
    }

    private var symbol: String {
        switch failure {
        case .tailscaleOff, .unreachable: "wifi.exclamationmark"
        case .codeExpired: "clock.badge.exclamationmark"
        case .denied: "hand.raised"
        case .wrongMac: "exclamationmark.shield"
        default: "exclamationmark.triangle"
        }
    }

    private func openTailscale() {
        guard let app = URL(string: "tailscale://") else { return }
        UIApplication.shared.open(app) { opened in
            guard !opened, let store = URL(string: "https://apps.apple.com/app/tailscale/id1470499037") else { return }
            UIApplication.shared.open(store)
        }
    }
}
