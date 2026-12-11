// Imago as a live desktop wallpaper.
//
// A borderless window at desktop level (behind the Finder's icons) hosts the built site in a WKWebView. That window
// takes no mouse events, so the pointer is read globally and handed to the page whenever nothing but the desktop is
// under it: moving over bare desktop trails a hand through the water, a click stomps, a press-drag kicks.
//
// Drawing stops when the desktop is fully covered, the display sleeps or the session is switched out, and the frame
// rate drops when idle or on battery.

import AppKit
import IOKit.ps
import ServiceManagement
import WebKit

func log(_ s: String) { FileHandle.standardError.write(Data(("[imago] " + s + "\n").utf8)) }

// MARK: - settings

enum Light: String, CaseIterable { case daylight, afterglow, system
  var title: String { switch self { case .daylight: "Daylight"; case .afterglow: "Afterglow"; case .system: "Match Light / Dark Mode" } }
}
enum Detail: String, CaseIterable { case low, balanced, high
  var title: String { switch self { case .low: "Efficient"; case .balanced: "Balanced"; case .high: "Sharp" } }
  /** quality tier and device-pixel-ratio cap handed to the page */
  var query: (q: String, dpr: String) { switch self { case .low: ("low", "1"); case .balanced: ("mid", "1.25"); case .high: ("high", "1.5") } }
}
enum Rate: String, CaseIterable { case auto, thirty, sixty
  var title: String { switch self { case .auto: "Automatic"; case .thirty: "30 fps"; case .sixty: "60 fps" } }
}

final class Settings {
  private let d = UserDefaults.standard
  private func get<T: RawRepresentable>(_ key: String, _ fallback: T) -> T where T.RawValue == String { d.string(forKey: key).flatMap(T.init(rawValue:)) ?? fallback }
  var light: Light { get { get("light", .daylight) } set { d.set(newValue.rawValue, forKey: "light") } }
  var detail: Detail { get { get("detail", .balanced) } set { d.set(newValue.rawValue, forKey: "detail") } }
  var rate: Rate { get { get("rate", .auto) } set { d.set(newValue.rawValue, forKey: "rate") } }
  var interactive: Bool { get { d.object(forKey: "interactive") as? Bool ?? true } set { d.set(newValue, forKey: "interactive") } }
}

// MARK: - the site, served from the bundle

/// Serves Resources/site over imago://app/… (module scripts do not load from file://).
final class SiteHandler: NSObject, WKURLSchemeHandler {
  private let root: URL
  init(root: URL) { self.root = root.standardizedFileURL }
  private static let types: [String: String] = [
    "html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8", "mjs": "text/javascript; charset=utf-8",
    "css": "text/css; charset=utf-8", "json": "application/json", "svg": "image/svg+xml", "png": "image/png",
    "jpg": "image/jpeg", "webp": "image/webp", "woff2": "font/woff2", "woff": "font/woff", "ttf": "font/ttf",
    "wasm": "application/wasm", "txt": "text/plain; charset=utf-8",
  ]

  func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
    guard let url = task.request.url else { task.didFailWithError(URLError(.badURL)); return }
    var rel = url.path
    if rel.isEmpty || rel == "/" { rel = "/index.html" }
    let file = root.appendingPathComponent(String(rel.dropFirst())).standardizedFileURL
    guard file.path.hasPrefix(root.path + "/"), let data = try? Data(contentsOf: file) else {
      let r = HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "text/plain"])!
      task.didReceive(r); task.didReceive(Data("not found".utf8)); task.didFinish()
      log("404 \(rel)")
      return
    }
    let mime = Self.types[file.pathExtension.lowercased()] ?? "application/octet-stream"
    let r = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
      "Content-Type": mime, "Content-Length": "\(data.count)", "Cache-Control": "no-cache", "Access-Control-Allow-Origin": "*",
    ])!
    task.didReceive(r); task.didReceive(data); task.didFinish()
  }

  func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

// MARK: - menu helper

final class ActionItem: NSMenuItem {
  private let handler: () -> Void
  init(_ title: String, checked: Bool = false, _ handler: @escaping () -> Void) {
    self.handler = handler
    super.init(title: title, action: #selector(fire), keyEquivalent: "")
    target = self
    state = checked ? .on : .off
  }
  required init(coder: NSCoder) { fatalError("not used") }
  @objc private func fire() { handler() }
}

// MARK: - app

final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate, NSMenuDelegate {
  private let settings = Settings()
  private var window: NSWindow!
  private var web: WKWebView!
  private var status: NSStatusItem!
  private var pollTimer: Timer?
  private var appearanceObs: NSKeyValueObservation?

  // run state
  private var userPaused = false
  private var displayAsleep = false
  private var sessionActive = true
  private var pushedFps = -1
  private var pushedActive: Bool?
  private var pushedPreset = ""
  private var onBattery = false

  // pointer
  private var lastLoc = CGPoint(x: -1e6, y: -1e6)
  private var lastButtons = 0
  private var over = false
  private var dragging = false
  private var lastEngaged: TimeInterval = -1e6
  private var layers: [Int: Int] = [:]
  private var layersAt: TimeInterval = -1e6
  private(set) var sent = 0

  private let args = CommandLine.arguments
  private func arg(_ name: String) -> String? { args.firstIndex(of: name).flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } }
  private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

  func applicationDidFinishLaunching(_ note: Notification) {
    if let id = Bundle.main.bundleIdentifier, !args.contains("--force"),
       NSRunningApplication.runningApplications(withBundleIdentifier: id).count > 1 {
      log("already running")
      NSApp.terminate(nil)
      return
    }
    guard let site = Bundle.main.resourceURL?.appendingPathComponent("site"), FileManager.default.fileExists(atPath: site.appendingPathComponent("index.html").path) else {
      log("Resources/site is missing — build with wallpaper/build.sh")
      NSApp.terminate(nil)
      return
    }
    onBattery = Self.readOnBattery()
    makeWindow(site: site)
    makeStatusItem()
    observe()
    load()
    updateRunState()
    let house = Timer(timeInterval: 2, repeats: true) { [weak self] _ in self?.housekeeping() }
    RunLoop.main.add(house, forMode: .common)
    debugHooks()
  }

  // MARK: window + page

  private var screen: NSScreen { NSScreen.screens.first ?? NSScreen.main! }

  private func makeWindow(site: URL) {
    let cfg = WKWebViewConfiguration()
    cfg.setURLSchemeHandler(SiteHandler(root: site), forURLScheme: "imago")
    let ucc = WKUserContentController()
    ucc.add(self, name: "imago")
    ucc.addUserScript(WKUserScript(source: Self.bridge, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    cfg.userContentController = ucc

    let frame = screen.frame
    web = WKWebView(frame: NSRect(origin: .zero, size: frame.size), configuration: cfg)
    web.navigationDelegate = self
    web.autoresizingMask = [.width, .height]

    window = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
    window.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopWindow)))
    window.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenNone]
    window.ignoresMouseEvents = true
    window.isOpaque = true
    window.backgroundColor = NSColor(red: 0.72, green: 0.69, blue: 0.89, alpha: 1)
    window.hasShadow = false
    window.isReleasedWhenClosed = false
    window.animationBehavior = .none
    window.isExcludedFromWindowsMenu = true
    window.contentView = web
    window.setFrame(frame, display: true)
    if args.contains("--front") {
      // debugging: the desktop may be covered, and a covered web view draws nothing. Put the window in front of
      // everything, all but transparent, so it counts as visible without getting in the way.
      window.level = .floating
      window.isOpaque = false
      window.alphaValue = CGFloat(Double(arg("--alpha") ?? "") ?? 0.02)
      window.orderFrontRegardless()
    } else {
      window.orderFront(nil)
    }
  }

  private func load() {
    var c = URLComponents(string: "imago://app/index.html")!
    let q = settings.detail.query
    c.queryItems = [
      URLQueryItem(name: "wallpaper", value: "1"), URLQueryItem(name: "q", value: q.q), URLQueryItem(name: "dpr", value: q.dpr),
      URLQueryItem(name: "preset", value: preset == "coral" ? "coral" : "lilac"), URLQueryItem(name: "fps", value: "\(targetFps)"),
    ]
    pushedFps = -1; pushedActive = nil; pushedPreset = ""
    web.load(URLRequest(url: c.url!))
  }

  private static let bridge = """
  (() => {
    const post = (kind, a) => { try { webkit.messageHandlers.imago.postMessage({ kind, text: a.map((x) => (x && x.stack) ? String(x.stack) : (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ') }); } catch (e) {} };
    const ce = console.error, cw = console.warn;
    console.error = (...a) => { post('error', a); ce.apply(console, a); };
    console.warn = (...a) => { post('warn', a); cw.apply(console, a); };
    addEventListener('error', (e) => post('error', [e.message + ' @ ' + e.filename + ':' + e.lineno]));
    addEventListener('unhandledrejection', (e) => post('error', ['unhandled rejection: ' + ((e.reason && e.reason.stack) || e.reason)]));
  })();
  """

  func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let body = message.body as? [String: Any] else { return }
    log("page \(body["kind"] as? String ?? "?"): \(body["text"] as? String ?? "")")
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { log("navigation failed: \(error.localizedDescription)") }
  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { log("load failed: \(error.localizedDescription)") }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { log("web content process ended; reloading"); load() }

  private func js(_ source: String) { web.evaluateJavaScript(source, completionHandler: nil) }

  // MARK: run state (drawing on/off, frame rate, light)

  private var visible: Bool { window.occlusionState.contains(.visible) && !displayAsleep && sessionActive }
  private var running: Bool { visible && !userPaused }

  private var preset: String {
    switch settings.light {
    case .daylight: return "lilac"
    case .afterglow: return "coral"
    case .system: return NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? "coral" : "lilac"
    }
  }

  private var targetFps: Int {
    switch settings.rate {
    case .thirty: return 30
    case .sixty: return 60
    case .auto:
      if onBattery || ProcessInfo.processInfo.isLowPowerModeEnabled { return 30 }
      return now - lastEngaged < 12 ? 60 : 30
    }
  }

  /// Pushes anything that changed to the page. Called on every change and from the 2 s timer (the page's API only
  /// exists once it has booted, so the first pushes after a load may be lost and are repeated here).
  private func updateRunState(force: Bool = false) {
    let fps = targetFps, active = running, p = preset
    if force || fps != pushedFps || active != pushedActive || p != pushedPreset {
      web.evaluateJavaScript("(function(){var i=window.__imago;if(!i||!i.setActive)return false;i.setFps(\(fps));i.setActive(\(active));i.setPreset('\(p)');return true})()") { [weak self] result, _ in
        guard let self, (result as? Bool) == true else { return }
        self.pushedFps = fps; self.pushedActive = active; self.pushedPreset = p
      }
    }
    let wantPoll = running && settings.interactive
    if wantPoll, pollTimer == nil {
      let t = Timer(timeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in self?.poll() }
      t.tolerance = 0.003
      RunLoop.main.add(t, forMode: .common)
      pollTimer = t
    } else if !wantPoll, let t = pollTimer {
      t.invalidate()
      pollTimer = nil
      release()
    }
  }

  private func housekeeping() {
    onBattery = Self.readOnBattery()
    updateRunState()
  }

  private static func readOnBattery() -> Bool {
    guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(), let type = IOPSGetProvidingPowerSourceType(info)?.takeUnretainedValue() else { return false }
    return (type as String) != "AC Power"
  }

  private func observe() {
    let nc = NotificationCenter.default
    nc.addObserver(forName: NSWindow.didChangeOcclusionStateNotification, object: window, queue: .main) { [weak self] _ in self?.updateRunState() }
    nc.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self else { return }
      self.window.setFrame(self.screen.frame, display: true)
    }
    let ws = NSWorkspace.shared.notificationCenter
    ws.addObserver(forName: NSWorkspace.screensDidSleepNotification, object: nil, queue: .main) { [weak self] _ in self?.displayAsleep = true; self?.updateRunState() }
    ws.addObserver(forName: NSWorkspace.screensDidWakeNotification, object: nil, queue: .main) { [weak self] _ in self?.displayAsleep = false; self?.updateRunState() }
    ws.addObserver(forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.sessionActive = false; self?.updateRunState() }
    ws.addObserver(forName: NSWorkspace.sessionDidBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.sessionActive = true; self?.updateRunState() }
    appearanceObs = NSApp.observe(\.effectiveAppearance) { [weak self] _, _ in DispatchQueue.main.async { self?.updateRunState() } }
  }

  // MARK: pointer

  /// True when nothing but the desktop (wallpaper, Finder's icon layer, widgets) is under the point.
  private func desktopUnder(_ loc: CGPoint) -> Bool {
    let n = NSWindow.windowNumber(at: loc, belowWindowWithWindowNumber: 0)
    if n == window.windowNumber { return true }
    if n <= 0 { return false }
    if layers[n] == nil || now - layersAt > 5 {
      layers.removeAll(keepingCapacity: true)
      if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] {
        for w in list { if let num = w[kCGWindowNumber as String] as? Int, let layer = w[kCGWindowLayer as String] as? Int { layers[num] = layer } }
      }
      layersAt = now
    }
    return (layers[n] ?? 0) < 0
  }

  private func send(_ type: String, _ loc: CGPoint, buttons: Int) {
    let f = window.frame
    sent += 1
    js(String(format: "window.__imago&&__imago.pointer&&__imago.pointer('%@',%.1f,%.1f,%d)", type, loc.x - f.minX, f.maxY - loc.y, buttons))
  }

  private func engage() {
    let was = targetFps
    lastEngaged = now
    if targetFps != was { updateRunState() }
  }

  /// A gesture in progress ends when polling stops (desktop covered, paused, interaction switched off).
  private func release() {
    if dragging { send("up", lastLoc, buttons: 0); dragging = false }
    if over { send("leave", lastLoc, buttons: 0); over = false }
  }

  private func poll() {
    let loc = NSEvent.mouseLocation
    let buttons = NSEvent.pressedMouseButtons & 1
    let moved = loc != lastLoc
    let pressedNow = buttons == 1 && lastButtons == 0
    let releasedNow = buttons == 0 && lastButtons == 1
    guard moved || pressedNow || releasedNow else { return }
    defer { lastLoc = loc; lastButtons = buttons }

    if dragging {
      // a press that began on the desktop owns the pointer until release, wherever it goes
      if releasedNow { send("up", loc, buttons: 0); dragging = false } else if moved { send("move", loc, buttons: 1) }
      engage()
      return
    }
    let wasOver = over
    over = window.frame.contains(loc) && desktopUnder(loc)
    if !over {
      if wasOver { send("leave", loc, buttons: 0) }
      return
    }
    if pressedNow {
      send("move", loc, buttons: 0)
      send("down", loc, buttons: 1)
      dragging = true
    } else if moved && buttons == 0 {
      send("move", loc, buttons: 0)
    } else { return } // a button held from elsewhere (dragging a window or a file): not a gesture in the water
    engage()
  }

  // MARK: menu

  private func makeStatusItem() {
    status = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    let image = NSImage(systemSymbolName: "water.waves", accessibilityDescription: "Imago wallpaper") ?? NSImage(systemSymbolName: "drop.fill", accessibilityDescription: "Imago wallpaper")
    image?.isTemplate = true
    status.button?.image = image
    let menu = NSMenu()
    menu.delegate = self
    status.menu = menu
  }

  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    let header = { (t: String) in let i = NSMenuItem(title: t, action: nil, keyEquivalent: ""); i.isEnabled = false; return i }

    menu.addItem(header("Light"))
    for l in Light.allCases { menu.addItem(ActionItem(l.title, checked: settings.light == l) { [unowned self] in settings.light = l; updateRunState() }) }
    menu.addItem(.separator())

    menu.addItem(header("Detail"))
    for d in Detail.allCases { menu.addItem(ActionItem(d.title, checked: settings.detail == d) { [unowned self] in if settings.detail != d { settings.detail = d; load() } }) }
    menu.addItem(.separator())

    menu.addItem(header("Frame rate"))
    for r in Rate.allCases { menu.addItem(ActionItem(r.title, checked: settings.rate == r) { [unowned self] in settings.rate = r; updateRunState() }) }
    menu.addItem(.separator())

    menu.addItem(ActionItem("Pointer moves the water", checked: settings.interactive) { [unowned self] in settings.interactive.toggle(); updateRunState() })
    menu.addItem(ActionItem("Kick the water") { [unowned self] in
      js("window.__imago&&__imago.kick({x:(Math.random()-0.5)*7,z:2+Math.random()*7,dx:Math.random()-0.5,dz:-0.4-Math.random(),speed:8,power:1})")
      engage()
    })
    menu.addItem(ActionItem("Paused", checked: userPaused) { [unowned self] in userPaused.toggle(); updateRunState() })
    menu.addItem(.separator())

    let login = SMAppService.mainApp
    menu.addItem(ActionItem("Open at login", checked: login.status == .enabled) { [unowned self] in toggleLogin() })
    menu.addItem(ActionItem("Quit Imago") { NSApp.terminate(nil) })
  }

  private func toggleLogin() {
    let service = SMAppService.mainApp
    do {
      if service.status == .enabled { try service.unregister() } else { try service.register() }
    } catch {
      NSApp.activate(ignoringOtherApps: true)
      let a = NSAlert()
      a.messageText = "Couldn’t change the login setting"
      a.informativeText = "\(error.localizedDescription)\n\nYou can add Imago by hand in System Settings → General → Login Items."
      a.runModal()
    }
  }

  // MARK: debugging (used when the binary is run from a shell)
  //   --snapshot <png> [--after <s>] [--gesture] [--exit]   draw for a while, optionally drag across the water
  //   through the same path the real pointer takes, save what the web view shows, print stats
  //   --front [--alpha <a>]   show the window above everything (nearly transparent) instead of behind the icons
  //   --force                 run even if another copy is running

  private func saveDataURL(_ result: Any?, _ path: String) {
    guard let s = result as? String, let comma = s.firstIndex(of: ","), let data = Data(base64Encoded: String(s[s.index(after: comma)...])) else { log("no image for \(path)"); return }
    try? data.write(to: URL(fileURLWithPath: path))
  }

  /// `--offline <prefix>`: nothing reaches the screen (display asleep, screen locked), so step the page by hand and
  /// read the canvas back: <prefix>-calm.jpg, then a drag through the real pointer path, <prefix>-kick.jpg, and timings.
  private func offline(_ prefix: String) {
    let grab = { (secs: Double) in "(()=>{const i=__imago;i.setActive(true);i.advance(\(secs));return document.getElementById('stage').toDataURL('image/jpeg',0.92)})()" }
    web.evaluateJavaScript(grab(1.5)) { [self] r, e in
      if let e { log("calm failed: \(e.localizedDescription)") }
      saveDataURL(r, prefix + "-calm.jpg")
      let f = window.frame
      let a = CGPoint(x: f.minX + f.width * 0.36, y: f.minY + f.height * 0.2), b = CGPoint(x: f.minX + f.width * 0.6, y: f.minY + f.height * 0.27)
      let steps = 18
      for i in 0...steps {
        DispatchQueue.main.asyncAfter(deadline: .now() + Double(i) * (0.3 / Double(steps))) {
          let t = CGFloat(i) / CGFloat(steps)
          let p = CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
          if i == 0 { self.send("move", p, buttons: 0); self.send("down", p, buttons: 1) } else { self.send("move", p, buttons: 1) }
          if i == steps { self.send("up", p, buttons: 0) }
        }
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
        self.web.evaluateJavaScript(grab(0.75)) { r, e in
          if let e { log("kick failed: \(e.localizedDescription)") }
          self.saveDataURL(r, prefix + "-kick.jpg")
          let stats = "JSON.stringify({msPerFrame:__imago.bench(40),failed:__imago.failed,modules:__imago.modules,w:__imago.ctx.size.width,h:__imago.ctx.size.height,css:[innerWidth,innerHeight],kicks:__imago.ctx.splash._debug.interaction.kicks,log:__imago.ctx.splash._debug.interaction.log})"
          self.web.evaluateJavaScript(stats) { r, e in
            print(r as? String ?? "stats failed: \(e?.localizedDescription ?? "")")
            fflush(stdout)
            NSApp.terminate(nil)
          }
        }
      }
    }
  }

  private func debugHooks() {
    if let prefix = arg("--offline") {
      DispatchQueue.main.asyncAfter(deadline: .now() + (Double(arg("--after") ?? "") ?? 6)) { self.offline(prefix) }
      return
    }
    guard let out = arg("--snapshot") else { return }
    let after = Double(arg("--after") ?? "") ?? 8
    DispatchQueue.main.asyncAfter(deadline: .now() + after) { [self] in
      let finish = {
        self.web.takeSnapshot(with: nil) { image, error in
          if let tiff = image?.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) {
            try? png.write(to: URL(fileURLWithPath: out))
          } else { log("snapshot failed: \(error?.localizedDescription ?? "no image")") }
          let stats = "JSON.stringify({fps:+__imago.fps.toFixed(1),failed:__imago.failed,modules:__imago.modules,w:__imago.ctx.size.width,h:__imago.ctx.size.height,css:[innerWidth,innerHeight],dpr:devicePixelRatio,kicks:(__imago.ctx.splash&&__imago.ctx.splash._debug&&__imago.ctx.splash._debug.interaction)?__imago.ctx.splash._debug.interaction.kicks:null,renderer:(()=>{const g=__imago.ctx.renderer.getContext();const e=g.getExtension('WEBGL_debug_renderer_info');return e?g.getParameter(e.UNMASKED_RENDERER_WEBGL):''})()})"
          self.web.evaluateJavaScript(stats) { result, err in
            let f = self.window.frame
            // hit-test map: 1 where only the desktop is under the point (rows top to bottom, 12 columns)
            var map = ""
            for row in 0..<6 { for col in 0..<12 { map += self.desktopUnder(CGPoint(x: f.minX + f.width * (CGFloat(col) + 0.5) / 12, y: f.maxY - f.height * (CGFloat(row) + 0.5) / 6)) ? "1" : "0" }; map += " " }
            log("desktop map: \(map)")
            print("{\"page\":\(result as? String ?? "null"),\"occlusionVisible\":\(self.window.occlusionState.contains(.visible)),\"pointerOverDesktop\":\(self.desktopUnder(NSEvent.mouseLocation)),\"frame\":[\(Int(f.width)),\(Int(f.height))],\"onBattery\":\(self.onBattery),\"fpsCap\":\(self.targetFps),\"sent\":\(self.sent)}")
            if let err { log("stats failed: \(err.localizedDescription)") }
            fflush(stdout)
            if self.args.contains("--exit") { NSApp.terminate(nil) }
          }
        }
      }
      guard args.contains("--gesture") else { finish(); return }
      // a press-drag across the lower middle of the screen, 0.3 s long
      let f = window.frame
      let a = CGPoint(x: f.minX + f.width * 0.36, y: f.minY + f.height * 0.2), b = CGPoint(x: f.minX + f.width * 0.6, y: f.minY + f.height * 0.27)
      let steps = 18
      for i in 0...steps {
        DispatchQueue.main.asyncAfter(deadline: .now() + Double(i) * (0.3 / Double(steps))) {
          let t = CGFloat(i) / CGFloat(steps)
          let p = CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
          if i == 0 { self.send("move", p, buttons: 0); self.send("down", p, buttons: 1) } else { self.send("move", p, buttons: 1) }
          if i == steps { self.send("up", p, buttons: 0) }
        }
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.15, execute: finish)
    }
  }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
