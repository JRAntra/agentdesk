import AppKit
import WebKit

private let bridgeScript = """
Object.defineProperty(window, "desk", {
    value: (action, payload = {}) => window.webkit.messageHandlers.desk.postMessage({action, payload}),
    writable: false,
    configurable: false
});
"""

final class StoreProcess {
    typealias Reply = (Any?, String?) -> Void

    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private var pending: [Int: Reply] = [:]
    private var nextID = 0
    private var buffer = Data()
    private var unavailable: String?

    init(resources: URL, helpers: URL, smokeDirectory: URL?) {
        process.executableURL = helpers.appendingPathComponent("node")
        process.arguments = [resources.appendingPathComponent("desktop.mjs").path]
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.standardError

        var environment = ProcessInfo.processInfo.environment
        if environment["AGENT_DESK_SAMPLE_ROOT"] == nil,
           let root = Bundle.main.object(forInfoDictionaryKey: "AgentDeskSampleRoot") as? String {
            var isDirectory: ObjCBool = false
            if FileManager.default.fileExists(atPath: root, isDirectory: &isDirectory), isDirectory.boolValue {
                environment["AGENT_DESK_SAMPLE_ROOT"] = root
            }
        }
        if let smokeDirectory {
            environment["AGENT_DESK_SAMPLE_ROOT"] = smokeDirectory.path
            environment["AGENT_DESK_HOME"] = smokeDirectory.appendingPathComponent("Data").path
        }
        process.environment = environment
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
            }
            DispatchQueue.main.async {
                self?.receive(data)
            }
        }

        do {
            try process.run()
        } catch {
            output.fileHandleForReading.readabilityHandler = nil
            fail("无法启动本地存储：\(error.localizedDescription)")
        }
    }

    func request(action: String, payload: Any, reply: @escaping Reply) {
        if let unavailable {
            reply(nil, unavailable)
            return
        }
        nextID += 1
        let id = nextID
        do {
            var data = try JSONSerialization.data(withJSONObject: [
                "id": id, "action": action, "payload": payload
            ])
            data.append(10)
            pending[id] = reply
            try input.fileHandleForWriting.write(contentsOf: data)
        } catch {
            pending.removeValue(forKey: id)
            reply(nil, error.localizedDescription)
        }
    }

    func stop() {
        output.fileHandleForReading.readabilityHandler = nil
        try? input.fileHandleForWriting.close()
        if process.isRunning {
            process.terminate()
        }
        fail("本地存储已关闭。")
    }

    private func receive(_ data: Data) {
        if data.isEmpty {
            fail("本地存储进程已退出。")
            return
        }
        buffer.append(data)
        while let end = buffer.firstIndex(of: 10) {
            let line = Data(buffer[..<end])
            buffer.removeSubrange(...end)
            guard let response = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any],
                  let id = response["id"] as? Int,
                  let reply = pending.removeValue(forKey: id) else { continue }
            if let error = response["error"] {
                if let details = error as? [String: Any], let message = details["message"] as? String {
                    reply(nil, message)
                } else {
                    reply(nil, String(describing: error))
                }
            } else {
                reply(response["result"] ?? NSNull(), nil)
            }
        }
    }

    private func fail(_ message: String) {
        unavailable = message
        let replies = pending.values
        pending.removeAll()
        for reply in replies {
            reply(nil, message)
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    private var window: NSWindow!
    private var indexURL: URL!
    private var store: StoreProcess?
    private var ruleDirectory: URL?
    private let smokeTest = CommandLine.arguments.contains("--smoke-test")
    private var smokeProjectLoaded = false
    private var smokeFinishing = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let resources = Bundle.main.resourceURL,
              let indexURL = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "Web") else {
            startupFailed("本地页面不存在。")
            return
        }
        self.indexURL = indexURL
        let helpers = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers", isDirectory: true)
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("AgentDesk-\(UUID())")
        ruleDirectory = directory
        let smokeDirectory = smokeTest ? directory.appendingPathComponent("SmokeProject", isDirectory: true) : nil
        if let smokeDirectory {
            do {
                try FileManager.default.createDirectory(at: smokeDirectory, withIntermediateDirectories: true)
            } catch {
                finishSmoke(error.localizedDescription, success: false)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
                self?.finishSmoke("等待本地项目和页面标题超时。", success: false)
            }
        }
        store = StoreProcess(resources: resources, helpers: helpers, smokeDirectory: smokeDirectory)

        installMenu()
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let controller = configuration.userContentController
        controller.addScriptMessageHandler(self, contentWorld: .page, name: "desk")
        controller.addUserScript(WKUserScript(source: bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let rulesURL = directory.appendingPathComponent("Rules", isDirectory: true)
        guard let ruleStore = WKContentRuleListStore(url: rulesURL) else {
            startupFailed("无法创建本地资源限制。")
            return
        }
        ruleStore.compileContentRuleList(
            forIdentifier: "AgentDeskLocalOnly",
            encodedContentRuleList: """
            [{"trigger":{"url-filter":"^[a-z][a-z0-9+.-]*:"},"action":{"type":"block"}},
             {"trigger":{"url-filter":"^file:"},"action":{"type":"ignore-previous-rules"}},
             {"trigger":{"url-filter":"^data:"},"action":{"type":"ignore-previous-rules"}},
             {"trigger":{"url-filter":"^blob:"},"action":{"type":"ignore-previous-rules"}}]
            """
        ) { [weak self, ruleStore] rules, error in
            withExtendedLifetime(ruleStore) {}
            guard let self else { return }
            guard let rules else {
                self.startupFailed(error?.localizedDescription ?? "无法启用本地资源限制。")
                return
            }
            controller.add(rules)
            self.openWindow(configuration: configuration)
        }
    }

    private func startupFailed(_ message: String) {
        if smokeTest {
            finishSmoke(message, success: false)
        }
        let alert = NSAlert()
        alert.messageText = "AgentDesk 无法启动"
        alert.informativeText = message
        alert.runModal()
        NSApplication.shared.terminate(nil)
    }

    private func finishSmoke(_ message: String, success: Bool) -> Never {
        smokeFinishing = true
        store?.stop()
        if let ruleDirectory {
            try? FileManager.default.removeItem(at: ruleDirectory)
        }
        let output = success ? FileHandle.standardOutput : FileHandle.standardError
        output.write(Data((message + "\n").utf8))
        exit(success ? EXIT_SUCCESS : EXIT_FAILURE)
    }

    private func installMenu() {
        let menu = NSMenu()
        let applicationItem = NSMenuItem()
        let applicationMenu = NSMenu(title: "AgentDesk")
        applicationMenu.addItem(withTitle: "Quit AgentDesk", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        applicationItem.submenu = applicationMenu
        menu.addItem(applicationItem)

        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        menu.addItem(editItem)
        NSApplication.shared.mainMenu = menu
    }

    private func openWindow(configuration: WKWebViewConfiguration) {
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.loadFileURL(indexURL, allowingReadAccessTo: indexURL.deletingLastPathComponent())

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1390, height: 900),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "AgentDesk"
        window.toolbar = NSToolbar(identifier: "AgentDesk")
        window.toolbarStyle = .unified
        window.contentView = webView
        if let visible = NSScreen.main?.visibleFrame {
            let fittedFrame = NSRect(
                x: visible.minX, y: visible.minY,
                width: min(window.frame.width, visible.width),
                height: min(window.frame.height, visible.height)
            )
            let fittedContent = window.contentRect(forFrameRect: fittedFrame)
            window.contentMinSize = NSSize(width: min(1000, fittedContent.width), height: min(660, fittedContent.height))
            window.setFrame(fittedFrame, display: false)
        } else {
            window.contentMinSize = NSSize(width: 1000, height: 660)
        }
        window.center()
        if !smokeTest {
            window.makeKeyAndOrderFront(nil)
            NSApplication.shared.activate(ignoringOtherApps: true)
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationWillTerminate(_ notification: Notification) {
        store?.stop()
        if let ruleDirectory {
            try? FileManager.default.removeItem(at: ruleDirectory)
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        let allowed = navigationAction.targetFrame?.isMainFrame == true &&
            isLocalPage(navigationAction.request.url)
        decisionHandler(allowed ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if smokeTest {
            checkSmoke(in: webView)
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if smokeTest {
            finishSmoke(error.localizedDescription, success: false)
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if smokeTest {
            finishSmoke(error.localizedDescription, success: false)
        }
    }

    private func checkSmoke(in webView: WKWebView) {
        webView.evaluateJavaScript("document.querySelector('main h1')?.textContent?.trim() ?? ''") { [weak self, weak webView] value, error in
            guard let self, let webView else { return }
            if let error {
                self.finishSmoke(error.localizedDescription, success: false)
            }
            if self.smokeProjectLoaded, let title = value as? String, !title.isEmpty {
                self.finishSmoke(title, success: true)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                self.checkSmoke(in: webView)
            }
        }
    }

    private func isLocalPage(_ url: URL?) -> Bool {
        guard let url, url.isFileURL else { return false }
        return url.standardizedFileURL.path == indexURL.standardizedFileURL.path
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard message.frameInfo.isMainFrame, isLocalPage(message.frameInfo.request.url),
              let body = message.body as? [String: Any], let action = body["action"] as? String else {
            replyHandler(nil, "无效的本地请求。")
            return
        }
        if action == "chooseFolder" {
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true
            panel.canChooseFiles = false
            panel.allowsMultipleSelection = false
            panel.beginSheetModal(for: window) { response in
                if response == .OK, let url = panel.url {
                    replyHandler(url.path, nil)
                } else {
                    replyHandler(NSNull(), nil)
                }
            }
            return
        }

        if action == "copyText" {
            guard let payload = body["payload"] as? [String: Any], let text = payload["text"] as? String else {
                replyHandler(nil, "缺少要复制的文字。")
                return
            }
            NSPasteboard.general.clearContents()
            if NSPasteboard.general.setString(text, forType: .string) {
                replyHandler(true, nil)
            } else {
                replyHandler(nil, "无法写入剪贴板。")
            }
            return
        }

        guard let store else {
            replyHandler(nil, "本地存储不可用。")
            return
        }
        store.request(action: action, payload: body["payload"] ?? [:]) { [weak self] result, error in
            if let self, self.smokeTest, !self.smokeFinishing, action == "snapshot" {
                if let error {
                    self.finishSmoke(error, success: false)
                }
                self.smokeProjectLoaded = (result as? [String: Any])?["project"] is [String: Any]
            }
            replyHandler(result, error)
        }
    }
}

signal(SIGPIPE, SIG_IGN)
let app = NSApplication.shared
let delegate = AppDelegate()
app.setActivationPolicy(CommandLine.arguments.contains("--smoke-test") ? .prohibited : .regular)
app.delegate = delegate
app.run()
