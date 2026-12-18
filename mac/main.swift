import AppKit
import WebKit

private let probe = ProcessInfo.processInfo.environment["AGENT_DESK_PROBE"] == "1"
private let preview = Bundle.main.bundleIdentifier == "com.jrantra.agentdesk.workflowv7"
private let dataHome = ProcessInfo.processInfo.environment["AGENT_DESK_HOME"] ??
    FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/" + (preview ? "AgentDesk-v7" : "AgentDesk")).path

// Runs Resources/desktop.mjs with the bundled node and relays JSON lines between it and the page.
final class StoreProcess {
    typealias Reply = (Any?, String?) -> Void
    private let process = Process(), input = Pipe(), output = Pipe()
    private var pending: [Int: Reply] = [:], nextID = 0, buffer = Data(), unavailable: String?

    init(resources: URL, helpers: URL) {
        var env = ProcessInfo.processInfo.environment
        env["AGENT_DESK_HOME"] = dataHome
        process.environment = env
        process.executableURL = helpers.appendingPathComponent("node")
        process.arguments = [resources.appendingPathComponent("desktop.mjs").path]
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.standardError
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil }
            DispatchQueue.main.async { self?.receive(data) }
        }
        do { try process.run() } catch {
            output.fileHandleForReading.readabilityHandler = nil
            fail("无法启动本地存储：\(error.localizedDescription)")
        }
    }

    func request(action: String, payload: Any, reply: @escaping Reply) {
        if let unavailable { return reply(nil, unavailable) }
        nextID += 1
        let id = nextID
        do {
            var data = try JSONSerialization.data(withJSONObject: ["id": id, "action": action, "payload": payload])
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
        if process.isRunning { process.terminate() }
        fail("本地存储已关闭。")
    }

    private func receive(_ data: Data) {
        if data.isEmpty { return fail("本地存储进程已退出。") }
        buffer.append(data)
        while let end = buffer.firstIndex(of: 10) {
            let line = Data(buffer[..<end])
            buffer.removeSubrange(...end)
            guard let response = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any],
                  let id = response["id"] as? Int, let reply = pending.removeValue(forKey: id) else { continue }
            if let error = response["error"] {
                reply(nil, (error as? [String: Any])?["message"] as? String ?? String(describing: error))
            } else {
                reply(response["result"] ?? NSNull(), nil)
            }
        }
    }

    private func fail(_ message: String) {
        unavailable = message
        let replies = pending.values
        pending.removeAll()
        replies.forEach { $0(nil, message) }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    private var window: NSWindow!, indexURL: URL!, store: StoreProcess?, ruleDirectory: URL?

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let resources = Bundle.main.resourceURL,
              let indexURL = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "Web") else {
            return startupFailed("本地页面不存在。")
        }
        self.indexURL = indexURL
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("AgentDesk-\(UUID())")
        ruleDirectory = directory
        store = StoreProcess(resources: resources, helpers: Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers", isDirectory: true))
        installMenu()
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let controller = configuration.userContentController
        controller.addScriptMessageHandler(self, contentWorld: .page, name: "desk")
        let location = ["contents": Bundle.main.bundleURL.appendingPathComponent("Contents").path, "dataHome": dataHome]
        guard let data = try? JSONSerialization.data(withJSONObject: location),
              let json = String(data: data, encoding: .utf8) else { return startupFailed("应用目录无效") }
        controller.addUserScript(WKUserScript(source: """
            Object.defineProperty(window, "deskLocation", { value: Object.freeze(\(json)) });
            Object.defineProperty(window, "desk", { value: (action, payload = {}) =>
              window.webkit.messageHandlers.desk.postMessage({action, payload}), writable: false, configurable: false });
            """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        // Block every network scheme; only the bundled file, data and blob URLs load.
        guard let ruleStore = WKContentRuleListStore(url: directory.appendingPathComponent("Rules", isDirectory: true)) else {
            return startupFailed("无法创建本地资源限制。")
        }
        ruleStore.compileContentRuleList(forIdentifier: "AgentDeskLocalOnly", encodedContentRuleList: """
            [{"trigger":{"url-filter":"^[a-z][a-z0-9+.-]*:"},"action":{"type":"block"}},
             {"trigger":{"url-filter":"^file:"},"action":{"type":"ignore-previous-rules"}},
             {"trigger":{"url-filter":"^data:"},"action":{"type":"ignore-previous-rules"}},
             {"trigger":{"url-filter":"^blob:"},"action":{"type":"ignore-previous-rules"}}]
            """) { [weak self, ruleStore] rules, error in
            withExtendedLifetime(ruleStore) {}
            guard let self else { return }
            guard let rules else { return self.startupFailed(error?.localizedDescription ?? "无法启用本地资源限制。") }
            controller.add(rules)
            self.openWindow(configuration: configuration)
        }
    }

    private func startupFailed(_ message: String) {
        if probe {
            FileHandle.standardError.write(Data(message.utf8))
            NSApplication.shared.terminate(nil)
            return
        }
        let alert = NSAlert()
        alert.messageText = "AgentDesk 无法启动"
        alert.informativeText = message
        alert.runModal()
        NSApplication.shared.terminate(nil)
    }

    private func installMenu() {
        let menu = NSMenu()
        for (title, items) in [("AgentDesk", [("Quit AgentDesk", #selector(NSApplication.terminate(_:)), "q")]),
                               ("Edit", [("Cut", #selector(NSText.cut(_:)), "x"), ("Copy", #selector(NSText.copy(_:)), "c"),
                                         ("Paste", #selector(NSText.paste(_:)), "v"), ("Select All", #selector(NSText.selectAll(_:)), "a")])] {
            let item = NSMenuItem(), submenu = NSMenu(title: title)
            items.forEach { submenu.addItem(withTitle: $0.0, action: $0.1, keyEquivalent: $0.2) }
            item.submenu = submenu
            menu.addItem(item)
        }
        NSApplication.shared.mainMenu = menu
    }

    private func openWindow(configuration: WKWebViewConfiguration) {
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.loadFileURL(indexURL, allowingReadAccessTo: indexURL.deletingLastPathComponent())
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1390, height: 900),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = preview ? "AgentDesk v7" : "AgentDesk"
        window.toolbar = NSToolbar(identifier: "AgentDesk")
        window.toolbarStyle = .unified
        window.contentView = webView
        window.contentMinSize = NSSize(width: 1000, height: 660)
        if let visible = NSScreen.main?.visibleFrame {
            let fitted = NSRect(x: visible.minX, y: visible.minY, width: min(window.frame.width, visible.width),
                                height: min(window.frame.height, visible.height))
            let content = window.contentRect(forFrameRect: fitted)
            window.contentMinSize = NSSize(width: min(1000, content.width), height: min(660, content.height))
            window.setFrame(fitted, display: false)
        }
        window.center()
        if probe {
            window.alphaValue = 0
            window.orderBack(nil)
            probeWindow(webView, attempts: 60)
            return
        }
        window.makeKeyAndOrderFront(nil)
        NSApplication.shared.activate(ignoringOtherApps: true)
    }

    private func probeWindow(_ webView: WKWebView, attempts: Int) {
        guard attempts > 0 else { return startupFailed("样例项目界面未就绪") }
        webView.evaluateJavaScript("""
            (() => {
                if (document.querySelector('.model-list button.model-row')) return true;
                if (document.querySelector('.project.selected')?.textContent.includes('Sample'))
                    Array.from(document.querySelectorAll('button.nav')).find(b => b.textContent.includes('模型管理'))?.click();
                return false;
            })()
            """) { [weak self] value, _ in
            if value as? Bool == true {
                print("AGENTDESK_READY")
                NSApplication.shared.terminate(nil)
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
                    self?.probeWindow(webView, attempts: attempts - 1)
                }
            }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationWillTerminate(_ notification: Notification) {
        store?.stop()
        if let ruleDirectory { try? FileManager.default.removeItem(at: ruleDirectory) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(navigationAction.targetFrame?.isMainFrame == true && isLocalPage(navigationAction.request.url) ? .allow : .cancel)
    }

    private func isLocalPage(_ url: URL?) -> Bool {
        guard let url, url.isFileURL else { return false }
        return url.standardizedFileURL.path == indexURL.standardizedFileURL.path
    }

    // Folder picking and the clipboard are native; every other action goes to the store process.
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, isLocalPage(message.frameInfo.request.url),
              let body = message.body as? [String: Any], let action = body["action"] as? String else {
            return replyHandler(nil, "无效的本地请求。")
        }
        switch action {
        case "chooseFolder":
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true
            panel.canChooseFiles = false
            panel.allowsMultipleSelection = false
            panel.beginSheetModal(for: window) { response in
                replyHandler(response == .OK ? panel.url?.path ?? NSNull() : NSNull(), nil)
            }
        case "copyText":
            guard let text = (body["payload"] as? [String: Any])?["text"] as? String else { return replyHandler(nil, "缺少要复制的文字。") }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string) ? replyHandler(true, nil) : replyHandler(nil, "无法写入剪贴板。")
        default:
            guard let store else { return replyHandler(nil, "本地存储不可用。") }
            store.request(action: action, payload: body["payload"] ?? [:], reply: replyHandler)
        }
    }
}

signal(SIGPIPE, SIG_IGN)
let app = NSApplication.shared
let delegate = AppDelegate()
app.setActivationPolicy(probe ? .accessory : .regular)
app.delegate = delegate
app.run()
