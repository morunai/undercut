import XCTest

extension XCUIApplication {
    /// Any element with this accessibility identifier (SwiftUI picks the element type).
    func element(_ identifier: String) -> XCUIElement {
        descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    /// From the chat to Claude's terminal, or back.
    func switchView() {
        let chat = element("thread.chat")
        if chat.exists { return chat.tap() }
        element("thread.terminals").tap()
        let terminal = element("thread.toggleTerminal")
        XCTAssertTrue(terminal.waitForExistence(timeout: 5))
        terminal.tap()
    }

    func elements(_ identifier: String, where format: String, _ args: any CVarArg...) -> XCUIElementQuery {
        descendants(matching: .any).matching(identifier: identifier)
            .matching(NSPredicate(format: format, argumentArray: args))
    }
}

extension XCUIElement {
    /// Select all and replace (alert text fields start with the current name).
    func clearAndType(_ text: String) {
        if let value = value as? String, !value.isEmpty {
            typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: value.count))
        }
        typeText(text)
    }
}

extension XCTestCase {
    /// Waits until `predicate` holds for `element` (e.g. `value == "idle"`). Fails with the last value seen.
    @MainActor
    func wait(for element: XCUIElement, _ format: String, _ args: any CVarArg..., timeout: TimeInterval,
              file: StaticString = #filePath, line: UInt = #line) {
        let predicate = NSPredicate(format: format, argumentArray: args)
        let expectation = XCTNSPredicateExpectation(predicate: predicate, object: element)
        let result = XCTWaiter().wait(for: [expectation], timeout: timeout)
        if result != .completed {
            let value = element.exists ? String(describing: element.value ?? "nil") : "<missing>"
            XCTFail("timed out after \(Int(timeout)) s waiting for \(element) \(format) (value: \(value.prefix(400)))",
                    file: file, line: line)
        }
    }

    /// Screenshot as a kept attachment, and as a PNG in `CCX_E2E_SHOTS` when set (the e2e driver collects them).
    @MainActor
    func screenshot(_ app: XCUIApplication, _ name: String) {
        let shot = app.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let dir = ProcessInfo.processInfo.environment["CCX_E2E_SHOTS"], !dir.isEmpty {
            let url = URL(fileURLWithPath: dir).appendingPathComponent("\(name).png")
            try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? shot.pngRepresentation.write(to: url)
        }
    }
}
