// SPDX-License-Identifier: GPL-3.0-or-later
// A scrolling capture: `capture-scroll` outlines an area of one display and
// shows a small bar beside it, with Scroll for Me, Cancel and Done, then
// takes a picture of the area each time what is in it changes, writing
// each into the folder main made as `frame-<n>.png` and telling main of it
// in a line. Main joins them; nothing here knows how. The person scrolls
// the area themselves, or has Offlane scroll it, which needs Accessibility:
// macOS is never asked for it here, main asks.
//
// The outline lets every click and scroll through to the app under it, and
// the bar takes the keyboard without the app being scrolled leaving the
// front, as a helper can't come to the front itself. Both are left out of
// the pictures, with the windows of the apps main names.
//
// It runs until main closes its stdin, after Done or Cancel or as main
// decides; the pictures it took are then main's. Main ends one it no
// longer wants with SIGTERM, which takes the outline and bar with it.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCaptureKit

enum ScrollCaptureCommands {
  static func run(_ request: [String: Any]) async throws -> [String: Any] {
    guard #available(macOS 14.0, *) else {
      throw HelperFailure(.unsupportedOS, "Captures need macOS 14 or later.")
    }
    guard let number = request["display"] as? Int, let parts = request["rect"] as? [Double],
      parts.count == 4, let folder = request["folder"] as? String,
      let leaveOut = request["leaveOut"] as? [String]
    else {
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }
    guard CGPreflightScreenCaptureAccess() else {
      throw HelperFailure(.notEnabled, "Offlane isn't allowed to record the screen.")
    }
    let display = CGDirectDisplayID(number)
    let rect = CGRect(x: parts[0], y: parts[1], width: parts[2], height: parts[3])
    let bounds = CGDisplayBounds(display)
    guard !bounds.isEmpty, rect.minX >= 0, rect.minY >= 0, rect.maxX <= bounds.width,
      rect.maxY <= bounds.height
    else { throw HelperFailure(.unreadable, "That area isn't on screen any more.") }
    // Everything that handles events stays on the main thread, and the
    // program ends from there: leaving it would end the run loop the
    // program waits on before the last line is written.
    return await MainActor.run { () -> [String: Any] in
      let session = ScrollCapture(
        display: display, rect: rect, folder: folder, leaveOut: leaveOut)
      exit(session.run())
    }
  }
}

/** What both threads know: how the capture is ending, and whether Offlane
 *  scrolls. Read and changed under a lock. */
final class ScrollState: @unchecked Sendable {
  private let lock = NSLock()
  private var _stopping = false
  private var _closed = false
  private var _workerDone = false
  private var _scrolling = false
  private var _refused = false
  private var _changes = 0

  private func locked<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }

  /** No more pictures are to be taken. */
  var stopping: Bool { locked { _stopping } }
  /** Main closed stdin: once the pictures are done, the program ends. */
  var closed: Bool { locked { _closed } }
  var workerDone: Bool { locked { _workerDone } }
  var scrolling: Bool { locked { _scrolling } }
  var refused: Bool { locked { _refused } }
  /** Counts changes the bar shows. */
  var changes: Int { locked { _changes } }

  func stop() { locked { _stopping = true } }
  func close() {
    locked {
      _closed = true
      _stopping = true
    }
  }
  func workerEnded() { locked { _workerDone = true } }
  func setScrolling(_ on: Bool) {
    locked {
      _scrolling = on
      _changes += 1
    }
  }
  func setRefused() {
    locked {
      _refused = true
      _changes += 1
    }
  }
}

/** Every line is written whole, whichever thread writes it. */
enum ScrollOutput {
  private static let lock = NSLock()
  static func write(_ object: [String: Any]) {
    lock.lock()
    Output.write(object)
    lock.unlock()
  }
}

@available(macOS 14.0, *)
@MainActor
final class ScrollCapture {
  let display: CGDirectDisplayID
  /** The area, in points from its display's top left. */
  let rect: CGRect
  let folder: String
  let leaveOut: [String]
  let state = ScrollState()
  private var outline: NSPanel?
  private var bar: ScrollBar?

  init(display: CGDirectDisplayID, rect: CGRect, folder: String, leaveOut: [String]) {
    self.display = display
    self.rect = rect
    self.folder = folder
    self.leaveOut = leaveOut
  }

  /** The area in the screen's own coordinates, from the top left of the
   *  main display. */
  var globalArea: CGRect {
    let bounds = CGDisplayBounds(display)
    return rect.offsetBy(dx: bounds.minX, dy: bounds.minY)
  }

  /** Shows the area and takes pictures until main closes stdin. Returns
   *  the code to exit with. */
  func run() -> Int32 {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.finishLaunching()
    guard let screen = NSScreen.screens.first(where: { CaptureCommands.displayID($0) == display })
    else {
      ScrollOutput.write([
        "type": "error", "code": ErrorCode.unreadable.rawValue,
        "message": "That screen isn't connected any more.",
      ])
      return 1
    }
    // From the display's top left to Cocoa's, which starts at the bottom
    // left of the main display.
    let area = CGRect(
      x: screen.frame.minX + rect.minX, y: screen.frame.maxY - rect.maxY,
      width: rect.width, height: rect.height)
    showOutline(area)
    showBar(area, on: screen)

    let centre = CGPoint(x: globalArea.midX, y: globalArea.midY)
    ScrollOutput.write([
      "type": "shown",
      "app": CaptureCommands.appUnder(centre, leaveOut: leaveOut).map { $0 as Any } ?? NSNull(),
    ])

    // Main closing stdin ends the capture.
    let state = self.state
    Thread.detachNewThread {
      while readLine() != nil {}
      state.close()
    }
    let worker = ScrollWorker(
      display: display, rect: rect, globalArea: globalArea, folder: folder, leaveOut: leaveOut,
      state: state)
    Task.detached { await worker.run() }

    var shown = -1
    var closedAt: Date?
    while true {
      autoreleasepool {
        if let event = app.nextEvent(
          matching: .any, until: Date(timeIntervalSinceNow: 0.1), inMode: .default, dequeue: true)
        {
          app.sendEvent(event)
        }
      }
      if state.changes != shown {
        shown = state.changes
        bar?.update(scrolling: state.scrolling, refused: state.refused)
      }
      if state.stopping { hide() }
      if state.closed {
        closedAt = closedAt ?? Date()
        // The picture being written is given time to be told of.
        if state.workerDone || Date().timeIntervalSince(closedAt!) > 1.5 { break }
      }
    }
    hide()
    return 0
  }

  private func hide() {
    outline?.orderOut(nil)
    bar?.orderOut(nil)
  }

  /** A thin line just outside the area, which every click and scroll goes
   *  through. */
  private func showOutline(_ area: CGRect) {
    let panel = NSPanel(
      contentRect: area.insetBy(dx: -3, dy: -3), styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered, defer: false)
    panel.hidesOnDeactivate = false
    panel.level = .statusBar
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    // Said outright: the area is to be scrolled through this.
    panel.ignoresMouseEvents = true
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
    panel.contentView = ScrollOutline(frame: CGRect(origin: .zero, size: panel.frame.size))
    panel.orderFrontRegardless()
    outline = panel
  }

  /** The bar, below the area, or above it where there is no room below,
   *  or inside its foot where there is none either. */
  private func showBar(_ area: CGRect, on screen: NSScreen) {
    // Room for the widest of its words, "Stop Scrolling" among them.
    let size = CGSize(width: 440, height: 44)
    let room = screen.visibleFrame
    var origin = CGPoint(x: area.midX - size.width / 2, y: area.minY - 10 - size.height)
    if origin.y < room.minY + 4 { origin.y = area.maxY + 10 }
    if origin.y + size.height > room.maxY - 4 { origin.y = area.minY + 10 }
    origin.x = min(max(origin.x, room.minX + 4), room.maxX - size.width - 4)
    let bar = ScrollBar(
      contentRect: CGRect(origin: origin, size: size), styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered, defer: false)
    bar.capture = self
    bar.build()
    bar.orderFrontRegardless()
    // The keyboard, for Esc and Return, without taking the front from the
    // app being captured.
    bar.makeKeyAndOrderFront(nil)
    self.bar = bar
  }

  func done() {
    guard !state.stopping else { return }
    ScrollOutput.write(["type": "finish"])
    state.stop()
    hide()
  }

  func cancel() {
    guard !state.stopping else { return }
    ScrollOutput.write(["type": "cancel"])
    state.stop()
    hide()
  }

  func toggleScrolling() {
    if state.scrolling {
      state.setScrolling(false)
      return
    }
    // Posting scrolls needs Accessibility, which main asks for.
    guard AXIsProcessTrusted() else {
      state.setRefused()
      ScrollOutput.write(["type": "scroll-refused"])
      return
    }
    // The pointer goes to the area, as scrolls go to what is under it.
    CGWarpMouseCursorPosition(CGPoint(x: globalArea.midX, y: globalArea.midY))
    CGAssociateMouseAndMouseCursorPosition(1)
    state.setScrolling(true)
  }
}

/** Takes the pictures, off the main thread. */
@available(macOS 14.0, *)
final class ScrollWorker: @unchecked Sendable {
  let display: CGDirectDisplayID
  let rect: CGRect
  let globalArea: CGRect
  let folder: String
  let leaveOut: [String]
  let state: ScrollState

  init(
    display: CGDirectDisplayID, rect: CGRect, globalArea: CGRect, folder: String,
    leaveOut: [String], state: ScrollState
  ) {
    self.display = display
    self.rect = rect
    self.globalArea = globalArea
    self.folder = folder
    self.leaveOut = leaveOut
    self.state = state
  }

  func run() async {
    defer { state.workerEnded() }
    do {
      try await take()
    } catch let failure as HelperFailure {
      ScrollOutput.write(["type": "error", "code": failure.code.rawValue, "message": failure.message])
      exit(1)
    } catch {
      ScrollOutput.write([
        "type": "error", "code": "failed", "message": "Something went wrong in Offlane's helper.",
      ])
      exit(1)
    }
  }

  private func take() async throws {
    let content: SCShareableContent
    do {
      content = try await SCShareableContent.excludingDesktopWindows(
        false, onScreenWindowsOnly: true)
    } catch {
      FileHandle.standardError.write("capture: \(error)\n".data(using: .utf8)!)
      throw HelperFailure(.failed, "macOS couldn't list what is on screen. Try again.")
    }
    guard let screen = content.displays.first(where: { $0.displayID == display }) else {
      throw HelperFailure(.unreadable, "That screen isn't connected any more.")
    }
    // The outline and bar are this program's own windows, already shown.
    let me = getpid()
    let hidden = content.applications.filter {
      CaptureCommands.isLeftOut($0.bundleIdentifier, leaveOut) || $0.processID == me
    }
    let filter = SCContentFilter(display: screen, excludingApplications: hidden, exceptingWindows: [])
    let scale = CGFloat(filter.pointPixelScale)
    let config = SCStreamConfiguration()
    config.showsCursor = false
    config.capturesAudio = false
    config.sourceRect = rect
    // As pixelsOf in shared/capture/types.ts sizes it.
    config.width = Int((rect.width * scale).rounded())
    config.height = Int((rect.height * scale).rounded())

    var seq = 0
    var last: Data?
    /** Pixels Offlane scrolled since the last picture written. */
    var scrolled = 0
    var scrolledAny = false
    let step = max(20, Int((rect.height * 0.6).rounded()))

    while !state.stopping {
      var image = try await shot(filter, config)
      if state.scrolling && scrolledAny {
        // A page may still be moving from the last scroll: taken again
        // until two pictures in a row agree.
        for _ in 0..<8 {
          try await Task.sleep(nanoseconds: 90_000_000)
          let again = try await shot(filter, config)
          let same = pixels(again) == pixels(image)
          image = again
          if same { break }
        }
      }
      let bytes = pixels(image)
      if bytes != last {
        try CaptureCommands.writePNG(image, to: folder + "/frame-\(seq).png")
        ScrollOutput.write([
          "type": "frame", "seq": seq, "width": image.width, "height": image.height,
          "scale": Double(scale), "scrolled": scrolledAny ? (scrolled as Any) : (NSNull() as Any),
        ])
        seq += 1
        last = bytes
        scrolled = 0
        scrolledAny = false
      } else if state.scrolling && scrolledAny {
        // Scrolled, and nothing moved: there is no more.
        state.setScrolling(false)
        ScrollOutput.write(["type": "bottom"])
        scrolledAny = false
      }
      if state.scrolling && !state.stopping {
        // The person moving the pointer out of the area takes over.
        if let pointer = CGEvent(source: nil)?.location, !globalArea.contains(pointer) {
          state.setScrolling(false)
        } else {
          post(points: step)
          scrolled += Int((CGFloat(step) * scale).rounded())
          scrolledAny = true
          try await Task.sleep(nanoseconds: 150_000_000)
        }
      } else {
        try await Task.sleep(nanoseconds: 100_000_000)
      }
    }
  }

  private func shot(_ filter: SCContentFilter, _ config: SCStreamConfiguration) async throws
    -> CGImage
  {
    do {
      return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    } catch {
      FileHandle.standardError.write("capture: \(error)\n".data(using: .utf8)!)
      if !CGPreflightScreenCaptureAccess() {
        throw HelperFailure(.notEnabled, "Offlane isn't allowed to record the screen.")
      }
      throw HelperFailure(.failed, "macOS couldn't take the picture. Try again.")
    }
  }

  /** A picture's bytes, to tell whether anything changed. */
  private func pixels(_ image: CGImage) -> Data? {
    guard let data = image.dataProvider?.data else { return nil }
    return data as Data
  }

  /** Scrolls what is under the pointer down by `points`. */
  private func post(points: Int) {
    guard
      let event = CGEvent(
        scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: Int32(-points),
        wheel2: 0, wheel3: 0)
    else { return }
    event.location = CGPoint(x: globalArea.midX, y: globalArea.midY)
    event.post(tap: .cghidEventTap)
  }
}

/** A line round the area. */
final class ScrollOutline: NSView {
  override func draw(_ dirtyRect: NSRect) {
    NSColor.controlAccentColor.setStroke()
    let line = NSBezierPath(rect: bounds.insetBy(dx: 1.5, dy: 1.5))
    line.lineWidth = 2
    line.stroke()
  }
}

/** A button that answers the first click, as the bar is never in front. */
final class ScrollButton: NSButton {
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/** The bar beside the area: what to do, and the buttons to do it. */
@available(macOS 14.0, *)
@MainActor
final class ScrollBar: NSPanel {
  weak var capture: ScrollCapture?
  private let label = NSTextField(labelWithString: "Scroll the area, then Done")
  private let scroll = ScrollButton(title: "Scroll for Me", target: nil, action: nil)

  override var canBecomeKey: Bool { true }

  /** Esc and Return, whichever button has the keyboard: a button's own key
   *  isn't asked in a program that is never in front. */
  override func sendEvent(_ event: NSEvent) {
    if event.type == .keyDown {
      if event.keyCode == 53 { return cancelled() }
      if event.keyCode == 36 || event.keyCode == 76 { return finished() }
    }
    super.sendEvent(event)
  }

  func build() {
    hidesOnDeactivate = false
    level = .statusBar
    isOpaque = false
    backgroundColor = .clear
    // The system's own shadow, drawn outside the panel, so it needs no
    // room inside it.
    hasShadow = true
    ignoresMouseEvents = false
    collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]

    let back = NSVisualEffectView(frame: CGRect(origin: .zero, size: frame.size))
    back.material = .hudWindow
    back.state = .active
    back.blendingMode = .behindWindow
    back.wantsLayer = true
    back.layer?.cornerRadius = 10
    back.layer?.masksToBounds = true

    label.font = .systemFont(ofSize: 12)
    label.textColor = .secondaryLabelColor
    label.lineBreakMode = .byTruncatingTail
    scroll.target = self
    scroll.action = #selector(toggle)
    scroll.bezelStyle = .rounded
    let cancel = ScrollButton(title: "Cancel", target: self, action: #selector(cancelled))
    cancel.bezelStyle = .rounded
    cancel.keyEquivalent = "\u{1b}"
    let done = ScrollButton(title: "Done", target: self, action: #selector(finished))
    done.bezelStyle = .rounded
    done.keyEquivalent = "\r"

    // What to do at one end, the buttons at the other, whatever they say.
    let buttons = NSStackView(views: [scroll, cancel, done])
    buttons.orientation = .horizontal
    buttons.spacing = 6
    label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    for view in [label, buttons] as [NSView] {
      view.translatesAutoresizingMaskIntoConstraints = false
      back.addSubview(view)
      view.centerYAnchor.constraint(equalTo: back.centerYAnchor).isActive = true
    }
    NSLayoutConstraint.activate([
      label.leadingAnchor.constraint(equalTo: back.leadingAnchor, constant: 14),
      buttons.trailingAnchor.constraint(equalTo: back.trailingAnchor, constant: -10),
      label.trailingAnchor.constraint(lessThanOrEqualTo: buttons.leadingAnchor, constant: -10),
    ])
    contentView = back
    invalidateShadow()
  }

  func update(scrolling: Bool, refused: Bool) {
    scroll.title = scrolling ? "Stop Scrolling" : "Scroll for Me"
    if refused && !scrolling {
      label.stringValue = "Allow Accessibility first"
    } else {
      label.stringValue = scrolling ? "Scrolling…" : "Scroll the area, then Done"
    }
  }

  @objc private func toggle() { capture?.toggleScrolling() }
  @objc private func cancelled() { capture?.cancel() }
  @objc private func finished() { capture?.done() }
}
