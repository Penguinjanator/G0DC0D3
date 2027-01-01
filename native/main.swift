import Cocoa
import WebKit
import Quartz
import Darwin
import UserNotifications

// Subclass WKWebView so dropping a macOS Finder folder onto the window attaches it as a project
// while non-directory drops (images, PDFs, text files) pass straight through to HTML5 drag-and-drop.
final class GodModeWebView: WKWebView {
    var onFolderDrag: ((Bool) -> Void)?
    var onFolderDrop: ((String) -> Void)?

    private func droppedDirectoryPath(from sender: NSDraggingInfo) -> String? {
        let pb = sender.draggingPasteboard
        let opts: [NSPasteboard.ReadingOptionKey: Any] = [.urlReadingFileURLsOnly: true]
        guard let urls = pb.readObjects(forClasses: [NSURL.self], options: opts) as? [URL], !urls.isEmpty else {
            return nil
        }
        var isDir: ObjCBool = false
        for url in urls where url.isFileURL {
            if FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), isDir.boolValue {
                return url.path
            }
        }
        return nil
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        if droppedDirectoryPath(from: sender) != nil {
            onFolderDrag?(true)
            return .copy
        }
        return super.draggingEntered(sender)
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        if droppedDirectoryPath(from: sender) != nil {
            return .copy
        }
        return super.draggingUpdated(sender)
    }

    override func draggingExited(_ sender: NSDraggingInfo?) {
        onFolderDrag?(false)
        super.draggingExited(sender)
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        onFolderDrag?(false)
        if let dirPath = droppedDirectoryPath(from: sender) {
            onFolderDrop?(dirPath)
            return true
        }
        return super.performDragOperation(sender)
    }
}

// A small native window around the portable localhost runtime.
// This developer build is ad-hoc signed (not notarized) and requires Node 22.13+.
final class GodModeApp: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    private let dictation = Dictation()
    private var previewWindow: NSPanel?
    private var window: NSWindow!
    private var webView: GodModeWebView!
    private var loadingView: NSView!
    private var loadingTitle: NSTextField!
    private var loadingDetail: NSTextField!
    private var progress: NSProgressIndicator!
    private var retryButton: NSButton!
    private var runtimeProcess: Process?
    private var runtimeStdinPipe: Pipe?
    private var runtimeLog: FileHandle?
    private var quitting = false
    private var connectionEpoch = 0
    private var smokeFinished = false
    private var sessionRequired = false
    private var webContentRestarts = 0
    private var previewHovered = false
    private var webViewReady = false { didSet { if !webViewReady { previewHovered = false } } }
    private var pendingFocusDetail: [String: String]? = nil
    private let environment = ProcessInfo.processInfo.environment
    private lazy var port: Int = {
        if let raw = environment["G0D_PORT"], let parsed = Int(raw), (1...65535).contains(parsed) { return parsed }
        return 4317
    }()
    private var rootURL: URL {
        let safePort = (1...65535).contains(port) ? port : 4317
        return URL(string: "http://127.0.0.1:\(safePort)")!
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        installMenu()
        buildWindow()
        if Bundle.main.bundleIdentifier != nil {
            UNUserNotificationCenter.current().delegate = self
        }
        NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.emit("godcode-app-focus", ["focused": true])
        }
        NotificationCenter.default.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.emit("godcode-app-focus", ["focused": false])
        }
        connect()
        NSApp.activate(ignoringOtherApps: true)
        if environment["G0D_NATIVE_SMOKE_REPORT"] != nil {
            DispatchQueue.main.asyncAfter(deadline: .now() + 25) { [weak self] in
                guard let self = self, !self.smokeFinished else { return }
                self.finishSmoke(["connected": false, "error": "Native smoke test exceeded its 25-second deadline."])
            }
        }
    }

    private func installMenu() {
        let menu = NSMenu()
        let appMenuItem = NSMenuItem()
        menu.addItem(appMenuItem)
        let appMenu = NSMenu(title: "G0DM0D3")
        appMenu.addItem(withTitle: "About G0DM0D3", action: #selector(showAbout), keyEquivalent: "")
        appMenu.addItem(withTitle: "Check for Updates…", action: #selector(checkForUpdatesMenu), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Settings…", action: #selector(openSettingsMenu), keyEquivalent: ",")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide G0DM0D3", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit G0DM0D3", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        let fileItem = NSMenuItem()
        let fileMenu = NSMenu(title: "File")
        fileMenu.addItem(withTitle: "New Chat", action: #selector(newChatMenu), keyEquivalent: "n")
        fileMenu.addItem(.separator())
        fileMenu.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        fileItem.submenu = fileMenu
        menu.addItem(fileItem)
        let editItem = NSMenuItem()
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        menu.addItem(editItem)
        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "View")
        viewMenu.addItem(withTitle: "Actual Size", action: #selector(zoomReset), keyEquivalent: "0")
        viewMenu.addItem(withTitle: "Zoom In", action: #selector(zoomIn), keyEquivalent: "=")
        let zoomInShift = viewMenu.addItem(withTitle: "Zoom In", action: #selector(zoomIn), keyEquivalent: "+")
        zoomInShift.keyEquivalentModifierMask = [.command, .shift]
        zoomInShift.isAlternate = true
        viewMenu.addItem(withTitle: "Zoom Out", action: #selector(zoomOut), keyEquivalent: "-")
        viewMenu.addItem(.separator())
        let fsItem = viewMenu.addItem(withTitle: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fsItem.keyEquivalentModifierMask = [.command, .control]
        viewItem.submenu = viewMenu
        menu.addItem(viewItem)
        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Show Workspace", action: #selector(showWindow), keyEquivalent: "1")
        windowMenu.addItem(withTitle: "Reload Workspace", action: #selector(reload), keyEquivalent: "r")
        windowMenu.addItem(withTitle: "Open in Browser", action: #selector(openBrowser), keyEquivalent: "")
        windowMenu.addItem(.separator())
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.miniaturize(_:)), keyEquivalent: "m")
        windowItem.submenu = windowMenu
        menu.addItem(windowItem)
        NSApp.mainMenu = menu
        NSApp.windowsMenu = windowMenu
    }

    private func buildWindow() {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1440, height: 940),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "G0DM0D3"
        window.minSize = NSSize(width: 760, height: 600)
        let defaultDarkBg = NSColor(srgbRed: 0.082, green: 0.082, blue: 0.098, alpha: 1)
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = defaultDarkBg
        window.isReleasedWhenClosed = false
        if !window.setFrameUsingName("G0DM0D3MainWindow") {
            window.center()
        }
        window.setFrameAutosaveName("G0DM0D3MainWindow")

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.userContentController.add(self, name: "dictation")
        configuration.userContentController.add(self, name: "chooseRepository")
        configuration.userContentController.add(self, name: "openCode")
        configuration.userContentController.add(self, name: "quickLook")
        configuration.userContentController.add(self, name: "setAppearance")
        configuration.userContentController.add(self, name: "alerts")
        configuration.userContentController.add(self, name: "appUpdater")
        configuration.userContentController.add(self, name: "previewHover")
        webView = GodModeWebView(frame: .zero, configuration: configuration)
        webView.allowsMagnification = true
        // PDF plug-ins receive gestures before the page can handle them. Keep
        // the system gesture everywhere except inside the active preview.
        var pinch: CGFloat = 0
        NSEvent.addLocalMonitorForEvents(matching: .magnify) { [weak self] event in
            guard let self = self, event.window === self.window, self.webViewReady, self.previewHovered else { return event }
            if event.phase == .began { pinch = 0 }
            pinch += event.magnification
            let steps = Int(pinch * 10)
            if steps != 0 {
                pinch -= CGFloat(steps) / 10
                self.webView.evaluateJavaScript("window.G0DPreviewTabs?.zoomPanel(\(steps))", completionHandler: nil)
            }
            return nil
        }
        webView.pageZoom = Self.loadSavedZoom()
        webView.onFolderDrag = { [weak self] active in
            self?.emit("godcode-folder-drag", ["active": active])
        }
        webView.onFolderDrop = { [weak self] dirPath in
            self?.emit("godcode-folder-drop", ["path": dirPath])
        }
        if #available(macOS 13.3, *) {
            webView.isInspectable = (environment["G0D_DEVTOOLS"] == "1")
        }
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.underPageBackgroundColor = window.backgroundColor
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.isHidden = true

        let content = NSView()
        content.wantsLayer = true
        content.layer?.backgroundColor = window.backgroundColor.cgColor
        window.contentView = content
        content.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            webView.topAnchor.constraint(equalTo: content.topAnchor),
            webView.bottomAnchor.constraint(equalTo: content.bottomAnchor)
        ])

        loadingView = NSView()
        loadingView.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(loadingView)
        NSLayoutConstraint.activate([
            loadingView.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            loadingView.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            loadingView.topAnchor.constraint(equalTo: content.topAnchor),
            loadingView.bottomAnchor.constraint(equalTo: content.bottomAnchor)
        ])
        let mark = NSImageView(image: NSApp.applicationIconImage)
        mark.imageScaling = .scaleProportionallyUpOrDown
        mark.widthAnchor.constraint(equalToConstant: 64).isActive = true
        mark.heightAnchor.constraint(equalToConstant: 64).isActive = true
        let wordmark: NSView
        if let wmURL = Bundle.main.url(forResource: "wordmark-godmode", withExtension: "png"),
           let wmImage = NSImage(contentsOf: wmURL) {
            wmImage.isTemplate = true
            let wmView = NSImageView(image: wmImage)
            wmView.imageScaling = .scaleProportionallyUpOrDown
            wmView.contentTintColor = .labelColor
            wmView.setAccessibilityLabel("GodMode")
            wmView.translatesAutoresizingMaskIntoConstraints = false
            wmView.heightAnchor.constraint(equalToConstant: 27.4).isActive = true
            wmView.widthAnchor.constraint(equalToConstant: 167.0).isActive = true
            wordmark = wmView
        } else {
            let wmLabel = NSTextField(labelWithString: "GODMODƎ")
            wmLabel.setAccessibilityLabel("GodMode")
            wmLabel.font = NSFont(name: "GodModeDisplay-Bold", size: 32) ?? .systemFont(ofSize: 32, weight: .bold)
            wmLabel.textColor = .labelColor
            wordmark = wmLabel
        }
        loadingTitle = NSTextField(labelWithString: "Connecting to the local runtime")
        loadingTitle.font = NSFont.systemFont(ofSize: 15, weight: .medium)
        loadingDetail = NSTextField(wrappingLabelWithString: "Your tasks stay in the portable Node runtime. This window is a native macOS client.")
        loadingDetail.font = NSFont.systemFont(ofSize: 12)
        loadingDetail.textColor = .secondaryLabelColor
        loadingDetail.alignment = .center
        loadingDetail.maximumNumberOfLines = 12
        progress = NSProgressIndicator()
        progress.style = .spinning
        progress.controlSize = .small
        progress.startAnimation(nil)
        retryButton = NSButton(title: "Retry connection", target: self, action: #selector(retry))
        retryButton.bezelStyle = .rounded
        retryButton.isHidden = true
        let stack = NSStackView(views: [mark, wordmark, loadingTitle, loadingDetail, progress, retryButton])
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 20
        stack.translatesAutoresizingMaskIntoConstraints = false
        loadingView.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: loadingView.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: loadingView.centerYAnchor),
            stack.widthAnchor.constraint(lessThanOrEqualToConstant: 580),
            stack.leadingAnchor.constraint(greaterThanOrEqualTo: loadingView.leadingAnchor, constant: 40),
            stack.trailingAnchor.constraint(lessThanOrEqualTo: loadingView.trailingAnchor, constant: -40),
            loadingDetail.widthAnchor.constraint(lessThanOrEqualToConstant: 560)
        ])
        window.makeKeyAndOrderFront(nil)
    }

    private func parseHexColor(_ hex: String) -> NSColor? {
        let trimmed = hex.trimmingCharacters(in: CharacterSet(charactersIn: "# "))
        guard trimmed.count == 6, let val = UInt32(trimmed, radix: 16) else { return nil }
        let r = CGFloat((val >> 16) & 0xFF) / 255.0
        let g = CGFloat((val >> 8) & 0xFF) / 255.0
        let b = CGFloat(val & 0xFF) / 255.0
        return NSColor(srgbRed: r, green: g, blue: b, alpha: 1)
    }

    private func applyWindowAppearance(base: String, bgHex: String?) {
        let isLight = base == "light"
        window.appearance = NSAppearance(named: isLight ? .aqua : .darkAqua)
        let fallback = isLight ? NSColor(srgbRed: 0.973, green: 0.969, blue: 0.957, alpha: 1) : NSColor(srgbRed: 0.098, green: 0.098, blue: 0.114, alpha: 1)
        let color = (bgHex.flatMap { parseHexColor($0) }) ?? fallback
        window.backgroundColor = color
        window.contentView?.layer?.backgroundColor = color.cgColor
        webView.underPageBackgroundColor = color
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.protocol == "http", origin.host == "127.0.0.1", origin.port == port else { return }
        if message.name == "previewHover" {
            previewHovered = message.body as? Bool == true
        } else if message.name == "setAppearance", let body = message.body as? [String: String], let base = body["base"] {
            applyWindowAppearance(base: base, bgHex: body["bg"])
        } else if message.name == "chooseRepository" {
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true; panel.canChooseFiles = false; panel.prompt = "Choose repository"
            panel.beginSheetModal(for: window) { result in
                if result == .OK, let folder = panel.url?.path { self.emit("godcode-repository", folder) }
            }
        } else if ["quickLook", "openCode"].contains(message.name), let item = message.body as? [String:String], let root = item["root"], let name = item["file"] {
            let data = environment["G0D_DATA_DIR"].map { URL(fileURLWithPath:$0) } ?? FileManager.default.urls(for:.applicationSupportDirectory, in:.userDomainMask)[0].appendingPathComponent("G0DC0D3")
            let parent = data.appendingPathComponent(message.name == "openCode" ? "workspaces" : "git-worktrees").resolvingSymlinksInPath().standardizedFileURL
            let folder = URL(fileURLWithPath: root).resolvingSymlinksInPath().standardizedFileURL
            guard UUID(uuidString:folder.lastPathComponent) != nil, folder.deletingLastPathComponent().path == parent.path else { return }
            let file = folder.appendingPathComponent(name).resolvingSymlinksInPath().standardizedFileURL
            guard file.path.hasPrefix(folder.path + "/"), file.path == folder.path + "/" + name,
                  (try? file.resourceValues(forKeys:[.isRegularFileKey]).isRegularFile) == true else { return }
            if message.name == "openCode" {
                guard let line = Int(item["line"] ?? ""), line > 0 else { return }
                // Only approved editor bundles. Never ask Launch Services to execute a workspace file.
                let editors = ["com.microsoft.VSCode", "com.todesktop.230313mzl4w4u92", "com.apple.dt.Xcode", "com.apple.TextEdit"]
                guard let editor = editors.compactMap({ NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0) }).first else {
                    NSWorkspace.shared.activateFileViewerSelecting([file])
                    return
                }
                let ask = NSAlert()
                ask.messageText = "Open copy in " + editor.deletingPathExtension().lastPathComponent + "?"
                ask.informativeText = file.path + "\nThe editor runs outside the Godmode sandbox."
                ask.addButton(withTitle: "Open")
                ask.addButton(withTitle: "Cancel")
                ask.beginSheetModal(for: window) { response in
                    guard response == .alertFirstButtonReturn else { return }
                    let config = NSWorkspace.OpenConfiguration()
                    if let id = Bundle(url: editor)?.bundleIdentifier, editors.prefix(2).contains(id) {
                        config.arguments = ["--goto", file.path + ":" + String(line)]
                    }
                    NSWorkspace.shared.open([file], withApplicationAt: editor, configuration: config) { _, error in
                        if error != nil { NSWorkspace.shared.activateFileViewerSelecting([file]) }
                    }
                }
                return
            }
            let panel = previewWindow ?? NSPanel(contentRect:NSRect(x:0,y:0,width:760,height:560), styleMask:[.titled,.closable,.resizable], backing:.buffered, defer:false)
            panel.title = file.lastPathComponent
            panel.isReleasedWhenClosed = false
            let view = QLPreviewView(frame:panel.contentView?.bounds ?? .zero, style:.normal)!
            view.autoresizingMask = [.width,.height]
            view.previewItem = file as NSURL
            panel.contentView = view
            if previewWindow == nil { panel.center() }
            previewWindow = panel
            panel.makeKeyAndOrderFront(nil)
        } else if message.name == "alerts", let body = message.body as? [String: Any], let action = body["action"] as? String {
            handleAlertMessage(action: action, body: body)
        } else if message.name == "appUpdater", let body = message.body as? [String: Any], let action = body["action"] as? String {
            if action == "quitForUpdate" {
                quitting = true
                DispatchQueue.main.async { NSApp.terminate(nil) }
            }
        } else if message.name == "dictation", let body = message.body as? [String: Any], let id = body["id"] as? String {
            let action = body["action"] as? String ?? ""
            let onDeviceOnly = (body["onDeviceOnly"] as? Bool) ?? false
            let captureWavOnly = (body["captureWavOnly"] as? Bool) ?? false
            switch action {
            case "start":
                if captureWavOnly {
                    dictation.startWavCapture(onLevel: { level in
                        self.emit("godcode-dictation-level", ["id": id, "level": level] as [String: Any])
                    }, onPartial: { partialWav in
                        self.emit("godcode-dictation", ["id": id, "text": "", "wavBase64": partialWav, "final": false, "error": ""] as [String: Any])
                    }) { wavBase64, error in
                        self.emit("godcode-dictation", ["id": id, "text": "", "wavBase64": wavBase64 ?? "", "final": true, "error": error ?? ""] as [String: Any])
                    }
                } else {
                    dictation.start(onDeviceOnly: onDeviceOnly, onLevel: { level in
                        self.emit("godcode-dictation-level", ["id": id, "level": level] as [String: Any])
                    }) { text, final, error in
                        self.emit("godcode-dictation", ["id":id, "text":text, "final":final, "error":error ?? ""] as [String:Any])
                    }
                }
            case "stop":
                if !dictation.finish() { emit("godcode-dictation", ["id":id, "text":"", "final":true] as [String:Any]) }
            case "cancel": dictation.cancel()
            default: break
            }
        }
    }
    private func emit(_ event: String, _ detail: Any) {
        guard let webView = webView, webViewReady,
              event.range(of: "^[a-z0-9-]+$", options: .regularExpression) != nil,
              let json = try? JSONSerialization.data(withJSONObject: detail, options: [.fragmentsAllowed]),
              let raw = String(data: json, encoding: .utf8) else { return }
        let value = raw
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('\(event)',{detail:\(value)}))")
    }

    private func notificationStatusString(_ status: UNAuthorizationStatus) -> String {
        switch status {
        case .authorized, .provisional: return "granted"
        case .denied: return "denied"
        default: return "default"
        }
    }

    private func handleAlertMessage(action: String, body: [String: Any]) {
        switch action {
        case "sound":
            let allowed: Set<String> = ["Glass", "Ping", "Basso", "Purr", "Hero", "Pop", "Tink", "Submarine", "Blow", "Bottle", "Frog", "Funk", "Morse", "Sosumi"]
            let requested = (body["sound"] as? String) ?? "Glass"
            let safeName = allowed.contains(requested) ? requested : "Glass"
            let rawVol = (body["volume"] as? Double) ?? 0.65
            let safeVol = rawVol.isFinite ? rawVol : 0.65
            let vol = Float(max(0.0, min(1.0, safeVol)))
            if let sound = NSSound(named: NSSound.Name(safeName)) {
                sound.stop()
                sound.volume = vol
                sound.play()
            }
        case "bounce":
            let critical = (body["critical"] as? Bool) ?? false
            if !NSApp.isActive {
                NSApp.requestUserAttention(critical ? .criticalRequest : .informationalRequest)
            }
        case "permissionStatus":
            guard Bundle.main.bundleIdentifier != nil else {
                emit("godcode-alerts-permission", ["status": "unsupported", "source": "status"])
                return
            }
            UNUserNotificationCenter.current().getNotificationSettings { [weak self] settings in
                DispatchQueue.main.async {
                    guard let self = self else { return }
                    self.emit("godcode-alerts-permission", ["status": self.notificationStatusString(settings.authorizationStatus), "source": "status"])
                }
            }
        case "requestPermission":
            guard Bundle.main.bundleIdentifier != nil else {
                emit("godcode-alerts-permission", ["status": "unsupported", "source": "request"])
                return
            }
            UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge]) { [weak self] _, _ in
                UNUserNotificationCenter.current().getNotificationSettings { settings in
                    DispatchQueue.main.async {
                        guard let self = self else { return }
                        self.emit("godcode-alerts-permission", ["status": self.notificationStatusString(settings.authorizationStatus), "source": "request"])
                    }
                }
            }
        case "notify":
            guard Bundle.main.bundleIdentifier != nil else { return }
            let rawTitle = (body["title"] as? String) ?? "G0DM0D3"
            let rawBody = (body["body"] as? String) ?? ""
            let taskId = (body["taskId"] as? String) ?? ""
            let openPane = (body["openPane"] as? String) ?? ""
            let alwaysShow = (body["alwaysShow"] as? Bool) ?? false
            let content = UNMutableNotificationContent()
            content.title = String(rawTitle.prefix(120))
            content.body = String(rawBody.prefix(260))
            content.userInfo = ["taskId": taskId, "openPane": openPane, "alwaysShow": alwaysShow]
            let request = UNNotificationRequest(identifier: "g0d-\(UUID().uuidString)", content: content, trigger: nil)
            UNUserNotificationCenter.current().add(request, withCompletionHandler: nil)
        default:
            break
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        let alwaysShow = (notification.request.content.userInfo["alwaysShow"] as? Bool) ?? false
        DispatchQueue.main.async {
            if alwaysShow || !NSApp.isActive {
                completionHandler([.banner, .list])
            } else {
                completionHandler([])
            }
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        let taskId = (info["taskId"] as? String) ?? ""
        let openPane = (info["openPane"] as? String) ?? ""
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.showWindow()
            let payload: [String: String]? = !taskId.isEmpty ? ["taskId": taskId] : (!openPane.isEmpty ? ["openPane": openPane] : nil)
            if let payload = payload {
                if self.webViewReady {
                    self.emit("godcode-focus-task", payload)
                } else {
                    self.pendingFocusDetail = payload
                }
            }
        }
        completionHandler()
    }
    private func configuredDataDir() -> URL {
        let defaultData = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("G0DC0D3")
        return environment["G0D_DATA_DIR"].map { URL(fileURLWithPath: $0) } ?? defaultData
    }

    private func activeStoreOwnerPid(in dataDir: URL, excluding excludedPid: pid_t = 0) -> pid_t? {
        let lockURL = dataDir.appendingPathComponent("owner.lock")
        guard let raw = try? Data(contentsOf: lockURL),
              let json = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any],
              let pidNum = json["pid"] as? NSNumber else { return nil }
        let pid = pid_t(pidNum.int32Value)
        guard pid > 0, pid != excludedPid else { return nil }
        guard kill(pid, 0) == 0 || errno == EPERM else { return nil }
        // After a crash or power cut another program can get the same number. If it started long after the lock was written, it is not the owner.
        // The runtime makes the exact check when it starts.
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let text = json["createdAt"] as? String, let locked = iso.date(from: text), let began = processStart(pid),
           began.timeIntervalSince(locked) > 600 { return nil }
        return pid
    }

    private func processStart(_ pid: pid_t) -> Date? {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var query: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        guard sysctl(&query, UInt32(query.count), &info, &size, nil, 0) == 0, size > 0 else { return nil }
        let start = info.kp_proc.p_starttime
        return Date(timeIntervalSince1970: TimeInterval(start.tv_sec))
    }

    private enum Probe { case healthy, absent, versionMismatch(String), legacy, incompatible }
    private func probe(_ completion: @escaping (Probe) -> Void) {
        var request = URLRequest(url: rootURL.appendingPathComponent("api/health"))
        request.timeoutInterval = 1.5
        request.cachePolicy = .reloadIgnoringLocalCacheData
        // Snapshot launcher state on the main thread. launchURL checks the session PID before use.
        let ownsChild = runtimeProcess?.isRunning == true
        URLSession.shared.dataTask(with: request) { data, response, error in
            let result: Probe
            if error != nil { result = .absent }
            else if let http = response as? HTTPURLResponse, http.statusCode == 200,
                    let data = data,
                    let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                    json["app"] as? String == "g0dc0d3" {
                let bundleVer = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.5.5"
                let serverVer = json["version"] as? String ?? ""
                let hasModernApi = json["veniceCatalog"] as? Bool == true && json["authRequired"] as? Bool == true && json["acp"] as? Bool == true
                if hasModernApi && (ownsChild || serverVer == bundleVer || serverVer.isEmpty) {
                    DispatchQueue.main.async { self.sessionRequired = true }
                    result = .healthy
                } else if !serverVer.isEmpty && serverVer != bundleVer {
                    result = .versionMismatch(serverVer)
                } else if json["desktopWorktrees"] == nil || json["acp"] == nil {
                    result = .legacy
                } else { result = .incompatible }
            }
            else { result = .incompatible }
            DispatchQueue.main.async { completion(result) }
        }.resume()
    }

    private func connect() {
        connectionEpoch += 1
        webViewReady = false
        let epoch = connectionEpoch
        loadingView.isHidden = false
        webView.isHidden = true
        retryButton.isHidden = true
        loadingTitle.stringValue = "Connecting to the local runtime"
        loadingDetail.stringValue = "Checking \(rootURL.absoluteString). Existing tasks and provider configuration remain in the runtime."
        progress.startAnimation(nil)
        probe { [weak self] result in
            guard let self = self, self.connectionEpoch == epoch, !self.quitting else { return }
            switch result {
            case .healthy: self.openWorkspace()
            case .versionMismatch(let runningVersion):
                let bundleVer = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.5.5"
                self.showError(
                    "Another G0DM0D3 version (\(runningVersion)) is running",
                    "Quit G0DM0D3 \(runningVersion) before opening G0DM0D3 \(bundleVer), then click Retry. Existing chats and settings stay intact."
                )
            case .legacy where self.environment["G0D_PORT"] == nil && self.port == 4317 && self.activeStoreOwnerPid(in: self.configuredDataDir()) == nil:
                self.port = 4327
                self.connect()
            case .legacy, .incompatible: self.showError("Port \(self.port) is occupied", "The service on this port needs a different runtime. If the previous desktop app is open, quit it and retry, or choose another G0D_PORT.")
            case .absent:
                let dataDir = self.configuredDataDir()
                if let ownerPid = self.activeStoreOwnerPid(in: dataDir) {
                    self.showError(
                        "Another G0DM0D3 instance is running",
                        "Process \(ownerPid) is currently using \(dataDir.path). Quit the other G0DM0D3 app or runtime, then click Retry."
                    )
                    return
                }
                self.loadingTitle.stringValue = "Starting local Node.js runtime"
                self.loadingDetail.stringValue = "Locating Node.js 22.13+ and initializing local SQLite store…"
                DispatchQueue.global(qos: .userInitiated).async {
                    do {
                        let nodeURL = try self.nodeExecutable()
                        DispatchQueue.main.async {
                            guard self.connectionEpoch == epoch, !self.quitting else { return }
                            do { try self.launchRuntime(resolvedNode: nodeURL); self.waitForRuntime(epoch: epoch, remaining: 450) }
                            catch { self.showError("The runtime could not start", error.localizedDescription) }
                        }
                    } catch {
                        DispatchQueue.main.async {
                            guard self.connectionEpoch == epoch, !self.quitting else { return }
                            self.showError("The runtime could not start", error.localizedDescription)
                        }
                    }
                }
            }
        }
    }

    private func nodeExecutable() throws -> URL {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let bundledNode = Bundle.main.resourceURL?.appendingPathComponent("node").path
        let hasBundledNode = bundledNode.map { FileManager.default.fileExists(atPath: $0) } ?? false
        if hasBundledNode && !nativeBundleHasValidSignature() {
            throw NSError(domain: "G0DC0D3", code: 7, userInfo: [NSLocalizedDescriptionKey: "The app's signed resources could not be verified. Reinstall a trusted release."])
        }
        let candidates = hasBundledNode ? [bundledNode!] : [environment["G0D_NODE_BINARY"],
                          "\(home)/.local/bin/node", "/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]
            .compactMap { $0 } + (environment["PATH"] ?? "").split(separator: ":").map { "\($0)/node" }
        var probeEnv = environment
        for unsafeKey in ["DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH", "DYLD_FALLBACK_LIBRARY_PATH", "DYLD_IMAGE_SUFFIX", "NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE"] {
            probeEnv.removeValue(forKey: unsafeKey)
        }
        for candidate in candidates where FileManager.default.isExecutableFile(atPath: candidate) {
            let check = Process()
            check.executableURL = URL(fileURLWithPath: candidate)
            check.arguments = ["--input-type=module", "-e", "import {DatabaseSync} from 'node:sqlite'; const [major,minor]=process.versions.node.split('.').map(Number); if(major<22 || (major===22 && minor<13)) process.exit(1);"]
            check.environment = probeEnv
            check.standardOutput = FileHandle.nullDevice
            check.standardError = FileHandle.nullDevice
            do {
                let probeDone = DispatchSemaphore(value: 0)
                check.terminationHandler = { _ in probeDone.signal() }
                try check.run()
                if probeDone.wait(timeout: .now() + 5.0) == .timedOut {
                    check.terminate()
                    continue
                }
                if check.terminationStatus == 0 { return check.executableURL! }
            } catch { continue }
        }
        throw NSError(domain: "G0DC0D3", code: 1, userInfo: [NSLocalizedDescriptionKey: "Node.js 22.13 or newer with node:sqlite is required. Install a supported Node version, or launch with G0D_NODE_BINARY pointing to its executable. No model credentials are bundled with this app."])
    }

    private func launchRuntime(resolvedNode: URL? = nil) throws {
        if let process = runtimeProcess, process.isRunning { return }
        let bundled = Bundle.main.resourceURL?.appendingPathComponent("runtime")
        let adjacent = Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent()
        var runtime: URL
        if let bundled = bundled, FileManager.default.fileExists(atPath: Bundle.main.resourceURL!.appendingPathComponent("node").path) {
            guard FileManager.default.fileExists(atPath: bundled.appendingPathComponent("src/server.mjs").path), nativeBundleHasValidSignature() else {
                throw NSError(domain: "G0DC0D3", code: 7, userInfo: [NSLocalizedDescriptionKey: "The bundled runtime could not be verified. Reinstall a trusted release."])
            }
            runtime = bundled
        } else if let explicit = environment["G0D_PROJECT_DIR"], !explicit.isEmpty {
            runtime = URL(fileURLWithPath: explicit)
        } else if let bundled = bundled, FileManager.default.fileExists(atPath: bundled.appendingPathComponent("src/server.mjs").path) {
            runtime = bundled
        } else {
            runtime = adjacent
        }
        if !FileManager.default.fileExists(atPath: runtime.appendingPathComponent("src/server.mjs").path),
           let saved = UserDefaults.standard.string(forKey: "runtimeProject") { runtime = URL(fileURLWithPath: saved) }
        if !FileManager.default.fileExists(atPath: runtime.appendingPathComponent("src/server.mjs").path) {
            let panel = NSOpenPanel()
            panel.title = "Choose your G0DM0D3 source checkout"
            panel.canChooseDirectories = true; panel.canChooseFiles = false
            guard panel.runModal() == .OK, let selected = panel.url, FileManager.default.fileExists(atPath: selected.appendingPathComponent("src/server.mjs").path) else {
                throw NSError(domain: "G0DC0D3", code: 3, userInfo: [NSLocalizedDescriptionKey: "Choose the G0DM0D3 source folder containing src/server.mjs."])
            }
            runtime = selected
            UserDefaults.standard.set(selected.path, forKey: "runtimeProject")
        }
        let entry = runtime.appendingPathComponent("src/server.mjs")
        let data = configuredDataDir()
        try FileManager.default.createDirectory(at: data, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let log = data.appendingPathComponent("native-runtime.log")
        if !FileManager.default.fileExists(atPath: log.path) { FileManager.default.createFile(atPath: log.path, contents: nil, attributes: [.posixPermissions: 0o600]) }
        if let attrs = try? FileManager.default.attributesOfItem(atPath: log.path),
           let logSize = attrs[.size] as? UInt64, logSize > 5 * 1024 * 1024 {
            let rotated = data.appendingPathComponent("native-runtime.log.prev")
            try? FileManager.default.removeItem(at: rotated)
            try? FileManager.default.moveItem(at: log, to: rotated)
            FileManager.default.createFile(atPath: log.path, contents: nil, attributes: [.posixPermissions: 0o600])
        }
        runtimeLog = try FileHandle(forWritingTo: log)
        try runtimeLog?.seekToEnd()
        var processEnvironment = environment
        for unsafeKey in ["DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH", "DYLD_FALLBACK_LIBRARY_PATH", "DYLD_IMAGE_SUFFIX", "NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE"] {
            processEnvironment.removeValue(forKey: unsafeKey)
        }
        processEnvironment["DO_NOT_TRACK"] = "1"
        processEnvironment["OTEL_SDK_DISABLED"] = "true"
        processEnvironment["DISABLE_TELEMETRY"] = "1"
        processEnvironment["G0D_DATA_DIR"] = data.path
        processEnvironment["G0D_PORT"] = String(port)
        processEnvironment["G0D_APP_BUNDLE"] = Bundle.main.bundlePath
        processEnvironment["G0D_NATIVE_PID"] = String(ProcessInfo.processInfo.processIdentifier)
        processEnvironment["TMPDIR"] = NSTemporaryDirectory()
        if processEnvironment["G0D_CODEX_BINARY"] == nil {
            let candidates = ["/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex", "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex", "/Applications/Codex.app/Contents/Resources/codex", "/Applications/ChatGPT.app/Contents/Resources/codex", "/opt/homebrew/bin/codex", "/usr/local/bin/codex"]
            processEnvironment["G0D_CODEX_BINARY"] = candidates.first { FileManager.default.isExecutableFile(atPath: $0) }
        }
        // G0D_ENABLE_CODEX is opt-in. Existing authentication belongs to the user.
        let process = Process()
        process.executableURL = try (resolvedNode ?? nodeExecutable())
        guard let nativeExecutable = Bundle.main.executableURL else { throw CocoaError(.fileNoSuchFile) }
        process.arguments = [entry.path, "--native-keychain", nativeExecutable.path, "--exit-on-stdin-eof"]
        process.currentDirectoryURL = runtime
        process.environment = processEnvironment
        let stdinPipe = Pipe()
        process.standardInput = stdinPipe
        process.standardOutput = runtimeLog
        process.standardError = runtimeLog
        process.terminationHandler = { [weak self] process in
            DispatchQueue.main.async {
                guard let self = self, self.runtimeProcess === process else { return }
                try? self.runtimeLog?.close()
                self.runtimeLog = nil
                self.runtimeStdinPipe = nil
                self.runtimeProcess = nil
                guard !self.quitting else { return }
                self.connectionEpoch += 1
                if process.terminationStatus != 0, let ownerPid = self.activeStoreOwnerPid(in: data, excluding: process.processIdentifier) {
                    self.showError(
                        "Another G0DM0D3 instance is running",
                        "Process \(ownerPid) is currently using \(data.path). Quit the other G0DM0D3 app or runtime, then click Retry."
                    )
                    return
                }
                self.showError("The local runtime stopped", "Exit status \(process.terminationStatus). Its diagnostic log is at \(log.path). Retry to restart from the saved task state.")
            }
        }
        do {
            try process.run()
        } catch {
            try? runtimeLog?.close()
            runtimeLog = nil
            throw error
        }
        runtimeStdinPipe = stdinPipe
        runtimeProcess = process
        loadingTitle.stringValue = "Starting the portable runtime"
        loadingDetail.stringValue = "Local state: \(data.path)\nProvider credentials use macOS Keychain."
    }

    private func waitForRuntime(epoch: Int, remaining: Int) {
        guard connectionEpoch == epoch, !quitting else { return }
        probe { [weak self] result in
            guard let self = self, self.connectionEpoch == epoch, !self.quitting else { return }
            if case .healthy = result {
                do {
                    let url = try self.launchURL()
                    self.openWorkspace(url)
                    return
                } catch let err as NSError where ((err.domain == NSCocoaErrorDomain && err.code == NSFileReadNoSuchFileError) || (err.domain == "G0DC0D3" && err.code == 6)) && remaining > 0 {
                    // Session token file may still be publishing right after server.listen() or replacing a stale PID file.
                } catch {
                    self.showError("The local session could not be opened", error.localizedDescription)
                    return
                }
            }
            if remaining == 442 {
                self.loadingTitle.stringValue = "Starting local workspace…"
                self.loadingDetail.stringValue = "Local state: \(self.environment["G0D_DATA_DIR"] ?? "~/Library/Application Support/G0DC0D3")\nProvider credentials use macOS Keychain."
            }
            if remaining <= 0 { self.showError("The runtime is taking longer than expected", "Inspect native-runtime.log in the configured data directory, then retry. G0DM0D3 has not created a second server."); return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.waitForRuntime(epoch: epoch, remaining: remaining - 1) }
        }
    }

    private func openWorkspace(_ resolvedURL: URL? = nil) {
        do {
            // A changed session fragment alone is same-document navigation in
            // WebKit: it does not re-run bootstrap or call didFinish. Give each
            // connection its own document URL while keeping WebKit's HTTP cache
            // warm via server ETag/304 revalidation.
            let target = try resolvedURL ?? launchURL()
            var components = URLComponents(url: target, resolvingAgainstBaseURL: false)!
            components.queryItems = [URLQueryItem(name: "desktopConnection", value: UUID().uuidString)]
            guard let finalURL = components.url else { return }
            progress.stopAnimation(nil)
            // Keep WebKit's HTTP cache warm — static assets use W/"..." ETags and 304 Not Modified revalidation.
            self.webView.load(URLRequest(url: finalURL, cachePolicy: .useProtocolCachePolicy))
        } catch { showError("The local session could not be opened", error.localizedDescription) }
    }

    // This capability never enters project workspaces. Same-user host processes
    // remain trusted; task command sandboxes cannot read this directory.
    private func launchURL() throws -> URL {
        if !sessionRequired { return rootURL }
        let directory = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("g0dc0d3-sessions-\(getuid())")
        let file = directory.appendingPathComponent("\(port).json")
        for (url, expectedType, mask) in [(directory, FileAttributeType.typeDirectory, 0o077), (file, FileAttributeType.typeRegular, 0o177)] {
            let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
            guard attributes[.type] as? FileAttributeType == expectedType,
                  (attributes[.ownerAccountID] as? NSNumber)?.uint32Value == getuid(),
                  let mode = attributes[.posixPermissions] as? NSNumber,
                  mode.intValue & mask == 0 else {
                throw NSError(domain: "G0DC0D3", code: 4, userInfo: [NSLocalizedDescriptionKey: "The owner-only session file has unexpected permissions. Restart the local runtime."])
            }
        }
        let data = try Data(contentsOf: file)
        guard let record = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              record["port"] as? Int == port, let token = record["token"] as? String,
              token.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else {
            throw NSError(domain: "G0DC0D3", code: 5, userInfo: [NSLocalizedDescriptionKey: "The local session file is invalid. Restart the local runtime."])
        }
        if let process = runtimeProcess,
           !process.isRunning || (record["pid"] as? Int) != Int(process.processIdentifier) {
            throw NSError(domain: "G0DC0D3", code: 6, userInfo: [NSLocalizedDescriptionKey: "Waiting for the new local runtime session file."])
        }
        var components = URLComponents(url: rootURL, resolvingAgainstBaseURL: false)!
        components.fragment = "session=\(token)"
        return components.url!
    }

    private func showError(_ title: String, _ detail: String) {
        webViewReady = false
        dictation.cancel()
        loadingTitle.stringValue = title
        loadingDetail.stringValue = detail
        loadingView.isHidden = false
        webView.isHidden = true
        progress.stopAnimation(nil)
        retryButton.isHidden = false
        if environment["G0D_NATIVE_SMOKE_REPORT"] != nil { finishSmoke(["connected": false, "error": "\(title): \(detail)"]) }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        let epoch = connectionEpoch
        webView.evaluateJavaScript("!!document.getElementById('composer-input')") { [weak self] value, error in
            guard let self = self, self.connectionEpoch == epoch, !self.quitting else { return }
            guard error == nil, value as? Bool == true else { self.recoverWebContent(); return }
            self.loadingView.isHidden = true
            webView.isHidden = false
            self.webViewReady = true
            self.webContentRestarts = 0
            self.emit("godcode-app-focus", ["focused": NSApp.isActive])
            self.handleAlertMessage(action: "permissionStatus", body: [:])
            if let pending = self.pendingFocusDetail {
                self.pendingFocusDetail = nil
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
                    self?.emit("godcode-focus-task", pending)
                }
            }
            if self.environment["G0D_NATIVE_SMOKE_REPORT"] != nil { self.checkSmokePage(remaining: 32) }
        }
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        dictation.cancel()
        webViewReady = false
        recoverWebContent()
    }
    private func recoverWebContent() {
        guard !quitting else { return }
        // Recover once without restarting the runtime or disturbing its tasks.
        guard webContentRestarts < 1 else {
            showError("The workspace view could not stay open", "The local runtime and saved chats remain intact. Retry to reload the window.")
            return
        }
        webContentRestarts += 1
        connect()
    }
    private func checkSmokePage(remaining: Int) {
        guard !smokeFinished else { return }
        webView.evaluateJavaScript("JSON.stringify({title:document.title,url:location.origin+location.pathname,sessionFragmentCleared:!location.hash,connected:!!document.querySelector('#connection.online'),workspaceReady:!!document.querySelector('#initial-loading.hidden') && (!!document.querySelector('#task-workspace:not(.hidden)') || !!document.querySelector('#welcome:not(.hidden)')),ready:document.readyState})") { [weak self] value, error in
            guard let self = self, !self.smokeFinished else { return }
            var report = [String: Any]()
            if let text = value as? String, let data = text.data(using: .utf8),
               let result = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] { report = result }
            if report["connected"] as? Bool == true && report["workspaceReady"] as? Bool == true {
                report["nativeHost"] = "AppKit/WKWebView"
                report["ownedRuntime"] = self.runtimeProcess?.isRunning ?? false
                if let folder = self.environment["G0D_NATIVE_SMOKE_PROJECT"] {
                    self.checkWorktreeUI(folder, report: report)
                } else { self.finishSmoke(report) }
            } else if remaining <= 0 {
                self.finishSmoke(["connected": false, "error": error?.localizedDescription ?? "The workspace did not report an online runtime.", "observed": report])
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.checkSmokePage(remaining: remaining - 1) }
            }
        }
    }
    private func checkWorktreeUI(_ folder: String, report: [String: Any]) {
        let exercise = """
        const el = id => document.getElementById(id);
        async function until(test) {
          for (let n=0;n<100;n++) { if(test())return; await new Promise(r=>setTimeout(r,60)); }
          throw Error(el('tree-status').textContent || 'Timed out waiting for the worktree UI');
        }
        el('open-worktrees').click();
        await until(()=>el('tree-dialog').open && !el('tree-new').disabled);
        el('tree-new').click(); el('tree-folder').value=folder; el('tree-open-form').requestSubmit();
        await until(()=>!el('tree-workspace').hidden && !el('tree-new').disabled);
        async function inspect(file, selector) {
          el('tree-filter').value=file;
          el('tree-filter').dispatchEvent(new Event('input'));
          const control=Array.from(el('tree-files').querySelectorAll('button')).find(b=>b.dataset.view===file);
          if(!control)throw Error('Missing '+file);
          control.click(); await until(()=>el('tree-preview').querySelector(selector));
        }
        await inspect('public/index.html','iframe');
        await inspect('bench/README.md','h3');
        await inspect('src/server.mjs','pre');
        el('tree-files').querySelector('input').click();
        const nativeInput=!!window.webkit.messageHandlers.dictation && !!el('tree-build-form').querySelector('[data-dictate]');
        return {renderedHTML:true,renderedMarkdown:true,renderedSource:true,selected:el('tree-selection').textContent,nativeInput,branch:el('tree-status').textContent};
        """
        webView.callAsyncJavaScript(exercise, arguments: ["folder":folder], in: nil, in: .page) { result in
            var details = report
            switch result {
            case .success(let value): details["worktreeUI"] = value
            case .failure(let error): details["worktreeUIError"] = error.localizedDescription
            }
            self.finishSmoke(details)
        }
    }
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if (navigationAction.navigationType == .linkActivated || navigationAction.navigationType == .other),
           let url = navigationAction.request.url,
           ["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "") {
            NSWorkspace.shared.open(url)
        }
        return nil
    }
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        guard frame.isMainFrame, frame.securityOrigin.protocol == "http", frame.securityOrigin.host == "127.0.0.1", frame.securityOrigin.port == port else { completionHandler(); return }
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }
    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        guard frame.isMainFrame, frame.securityOrigin.protocol == "http", frame.securityOrigin.host == "127.0.0.1", frame.securityOrigin.port == port else { completionHandler(nil); return }
        let alert = NSAlert()
        alert.messageText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = field
        alert.beginSheetModal(for: window) { response in completionHandler(response == .alertFirstButtonReturn ? field.stringValue : nil) }
    }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard frame.isMainFrame, frame.securityOrigin.protocol == "http", frame.securityOrigin.host == "127.0.0.1", frame.securityOrigin.port == port else { completionHandler(false); return }
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "Continue")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { response in completionHandler(response == .alertFirstButtonReturn) }
    }
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard frame.isMainFrame, frame.securityOrigin.protocol == "http", frame.securityOrigin.host == "127.0.0.1", frame.securityOrigin.port == port else { completionHandler(nil); return }
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { result in
            completionHandler(result == .OK ? panel.urls : nil)
        }
    }
    private func finishSmoke(_ report: [String: Any]) {
        guard !smokeFinished, let reportPath = environment["G0D_NATIVE_SMOKE_REPORT"], reportPath.hasPrefix("/") else { return }
        smokeFinished = true
        let saveAndQuit: ([String: Any]) -> Void = { result in
            do {
                let data = try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys])
                try data.write(to: URL(fileURLWithPath: reportPath), options: .atomic)
            } catch { NSLog("Native smoke report could not be written: %@", error.localizedDescription) }
            NSApp.terminate(nil)
        }
        guard report["connected"] as? Bool == true,
              let screenshot = environment["G0D_NATIVE_SMOKE_SCREENSHOT"], screenshot.hasPrefix("/") else { saveAndQuit(report); return }
        webView.takeSnapshot(with: nil) { image, error in
            var result = report
            do {
                if let tiff = image?.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
                   let png = bitmap.representation(using: .png, properties: [:]) {
                    try png.write(to: URL(fileURLWithPath: screenshot), options: .atomic)
                    result["screenshot"] = screenshot
                } else { result["screenshotError"] = error?.localizedDescription ?? "No image returned." }
            } catch { result["screenshotError"] = error.localizedDescription }
            saveAndQuit(result)
        }
    }
    private func isIgnoredNavigationError(_ error: Error) -> Bool {
        let ns = error as NSError
        return (ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled)
            || (ns.domain == "WebKitErrorDomain" && ns.code == 102)
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard !isIgnoredNavigationError(error) else { return }
        showError("The workspace could not load", error.localizedDescription)
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        guard !isIgnoredNavigationError(error) else { return }
        showError("The workspace could not load", error.localizedDescription)
    }
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { decisionHandler(.cancel); return }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "file" { decisionHandler(.cancel); return }
        if navigationAction.targetFrame?.isMainFrame == false {
            if ["about", "blob"].contains(scheme) { decisionHandler(.allow); return }
            let isVisualizer = url.pathComponents.count == 5 && url.pathComponents[1] == "api" && url.pathComponents[2] == "tasks" && url.pathComponents[4] == "visualizer"
            if scheme == "http" && url.host == "127.0.0.1" && url.port == port && (url.path.hasPrefix("/preview/") || isVisualizer) {
                decisionHandler(.allow); return
            }
            if ["http", "https"].contains(scheme),
               let host = url.host?.lowercased(),
               ["127.0.0.1", "localhost"].contains(host),
               let targetPort = url.port,
               targetPort != port {
                decisionHandler(.allow); return
            }
            if navigationAction.navigationType == .linkActivated && ["http", "https", "mailto"].contains(scheme) {
                NSWorkspace.shared.open(url)
            }
            decisionHandler(.cancel); return
        }
        if scheme == "blob" && navigationAction.shouldPerformDownload { decisionHandler(.download); return }
        // Only explicit main-frame clicks on a canonical local thread ID.
        if scheme == "codex", navigationAction.navigationType == .linkActivated,
           navigationAction.sourceFrame.isMainFrame, navigationAction.targetFrame?.isMainFrame == true,
           url.absoluteString.range(of: #"^codex://threads/[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$"#, options: .regularExpression) != nil {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        let local = scheme == "http" && url.host == "127.0.0.1" && url.port == port
        if local { decisionHandler(navigationAction.shouldPerformDownload ? .download : .allow) }
        else {
            if navigationAction.navigationType == .linkActivated && ["http", "https", "mailto"].contains(scheme) { NSWorkspace.shared.open(url) }
            decisionHandler(.cancel)
        }
    }
    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if let response = navigationResponse.response as? HTTPURLResponse,
           response.value(forHTTPHeaderField: "Content-Disposition")?.lowercased().contains("attachment") == true { decisionHandler(.download) }
        else { decisionHandler(.allow) }
    }
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let baseName = URL(fileURLWithPath: suggestedFilename).lastPathComponent
        let sanitized = baseName
            .replacingOccurrences(of: "[^A-Za-z0-9._ -]", with: "_", options: .regularExpression)
            .replacingOccurrences(of: "^\\.+", with: "", options: .regularExpression)
        let safeFilename = sanitized.isEmpty ? "g0dm0d3-export.txt" : String(sanitized.prefix(180))
        let panel = NSSavePanel()
        let isBackup = safeFilename.hasPrefix("g0dc0d3-backup-")
        let isPatch = safeFilename.hasSuffix(".patch")
        panel.title = isBackup ? "Save original-file backup" : isPatch ? "Save project patch" : "Export G0DM0D3 chat history"
        panel.message = isBackup ? "This backup contains original and applied source text for recovery. Choose where to save it." : isPatch ? "Review this patch before applying it to a project. Choose where to save it." : "This ledger can contain source code and tool results. Choose where to save it."
        panel.nameFieldStringValue = safeFilename
        panel.canCreateDirectories = true
        panel.beginSheetModal(for: window) { result in
            guard result == .OK, let dest = panel.url else { completionHandler(nil); return }
            if FileManager.default.fileExists(atPath: dest.path) {
                do { try FileManager.default.removeItem(at: dest) }
                catch { completionHandler(nil); return }
            }
            completionHandler(dest)
        }
    }
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let ns = error as NSError
        guard !(ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled) else { return }
        let alert = NSAlert()
        alert.messageText = "The export could not be saved"
        alert.informativeText = error.localizedDescription
        alert.beginSheetModal(for: window)
    }

    @objc private func retry() { webContentRestarts = 0; connect() }
    @objc private func showWindow() { window?.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true) }
    @objc private func openSettingsMenu() { showWindow(); guard webViewReady else { return }; webView.evaluateJavaScript("typeof openSettings==='function'&&openSettings('general')", completionHandler: nil) }
    @objc private func checkForUpdatesMenu() {
        showWindow()
        guard webViewReady else {
            let alert = NSAlert()
            alert.messageText = "Workspace is still connecting"
            alert.informativeText = "Wait a moment for the local G0DM0D3 runtime to finish connecting, then choose Check for Updates… again."
            alert.beginSheetModal(for: window)
            return
        }
        webView.evaluateJavaScript("typeof checkForUpdates==='function'&&checkForUpdates({openSettings:false,announce:true,openOnUpdate:true})", completionHandler: nil)
    }
    @objc private func newChatMenu() { showWindow(); guard webViewReady else { return }; webView.evaluateJavaScript("typeof newConversation==='function'&&newConversation()", completionHandler: nil) }
    private static let pageZoomDefaultsKey = "G0DM0D3PageZoom"
    private static func loadSavedZoom() -> CGFloat {
        let saved = UserDefaults.standard.double(forKey: pageZoomDefaultsKey)
        guard saved >= 0.6 && saved <= 2.0 else { return 1.0 }
        return CGFloat((saved * 10.0).rounded() / 10.0)
    }
    private func applyZoom(_ next: CGFloat, resetPinch: Bool = false) {
        let clamped = min(2.0, max(0.6, next))
        let snapped = (clamped * 10.0).rounded() / 10.0
        webView.pageZoom = snapped
        if resetPinch { webView.magnification = 1.0 }
        UserDefaults.standard.set(Double(snapped), forKey: Self.pageZoomDefaultsKey)
        let pct = Int((snapped * 100.0).rounded())
        let label = pct == 100 && resetPinch ? "Zoom 100% · Actual Size" : "Zoom \(pct)%"
        if webViewReady {
            webView.evaluateJavaScript("typeof toast==='function'&&toast('\(label)')", completionHandler: nil)
        }
    }
    private func zoomFocusedPanel(_ step: Int) {
        webView.evaluateJavaScript("window.G0DPreviewTabs?.zoomPanel(\(step)) === true") { [weak self] handled, _ in
            guard let self = self, handled as? Bool != true else { return }
            self.applyZoom(step == 0 ? 1.0 : self.webView.pageZoom + CGFloat(step) / 10, resetPinch: step == 0)
        }
    }
    @objc private func zoomIn() { zoomFocusedPanel(1) }
    @objc private func zoomOut() { zoomFocusedPanel(-1) }
    @objc private func zoomReset() { zoomFocusedPanel(0) }
    @objc private func reload() {
        if !webView.isHidden { webView.reload() }
        else { webContentRestarts = 0; connect() }
    }
    @objc private func openBrowser() {
        do { NSWorkspace.shared.open(try launchURL()) }
        catch {
            if webViewReady {
                let alert = NSAlert()
                alert.messageText = "The local session could not be opened"
                alert.informativeText = error.localizedDescription
                alert.beginSheetModal(for: window)
            } else {
                showError("The local session could not be opened", error.localizedDescription)
            }
        }
    }
    @objc private func showAbout() {
        showWindow()
        let alert = NSAlert()
        let ver = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.5.5"
        alert.messageText = "G0DM0D3 \(ver)"
        alert.informativeText = "Local-first AI workspace & GODCODƎ coding harness\n\nNative AppKit/WKWebView client with self-contained Node.js 22 runtime, zero telemetry, zero npm dependencies, macOS Seatbelt command sandboxing, ACP v1 multi-harness coordination, Conclave, North Star AutoResearch, Brain 2.0, Live Browser 2.0, and HyperTuner.\n\nScripted fault checks and live model results are labeled separately."
        alert.beginSheetModal(for: window)
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { showWindow(); return true }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        quitting = true
        dictation.cancel()
        connectionEpoch += 1
        guard let process = runtimeProcess, process.isRunning else { return .terminateNow }
        // Close stdin pipe first to trigger --exit-on-stdin-eof alongside SIGTERM.
        runtimeStdinPipe?.fileHandleForWriting.closeFile()
        runtimeStdinPipe = nil
        // An attached server belongs to its original launcher and is left running.
        process.terminate()
        awaitTermination(process, attempts: 40)
        return .terminateLater
    }
    private func awaitTermination(_ process: Process, attempts: Int) {
        if !process.isRunning { NSApp.reply(toApplicationShouldTerminate: true); return }
        if attempts <= 0 { kill(process.processIdentifier, SIGKILL); NSApp.reply(toApplicationShouldTerminate: true); return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self.awaitTermination(process, attempts: attempts - 1) }
    }
}

if CommandLine.arguments.dropFirst().first == "--provider-keychain" {
    guard providerKeychainCallerIsBackend() else { exit(1) }
    exit(providerKeychain(CommandLine.arguments))
}
let app = NSApplication.shared
let delegate = GodModeApp()
app.delegate = delegate
app.run()
