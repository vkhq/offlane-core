// SPDX-License-Identifier: GPL-3.0-or-later
// Captures of the screen: `capture-pick` dims every display and has the
// person drag out an area of one, or click a window, Esc picking nothing;
// `capture-take` takes a picture of an area, a window or the display the
// pointer is on through ScreenCaptureKit, at the display's own sharpness,
// without the pointer, and writes it as PNG where main asked. The windows
// of the apps main names (Offlane's own) are never offered and never in a
// picture. Main decides everything else: the delay between the two, where
// the file goes, how long it is kept.
//
// Both need macOS 14 and Screen Recording, and never ask for it: main asks
// as the launcher does. Main ends a pick it no longer wants with SIGTERM,
// which takes the dimming away with the process.

import AppKit
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit

enum CaptureCommands {
  static func pick(_ request: [String: Any]) async throws -> [String: Any] {
    guard #available(macOS 14.0, *) else {
      throw HelperFailure(.unsupportedOS, "Captures need macOS 14 or later.")
    }
    guard let mode = request["mode"] as? String, mode == "area" || mode == "window",
      let leaveOut = request["leaveOut"] as? [String]
    else {
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }
    guard CGPreflightScreenCaptureAccess() else {
      throw HelperFailure(.notEnabled, "Offlane isn't allowed to record the screen.")
    }
    let windows = mode == "window" ? pickableWindows(leaveOut: leaveOut) : []
    // The answer is written before the main thread is left. Handling events
    // ends the run loop the program itself waits on, and with it the
    // program, which may be before anything after this is reached.
    return await MainActor.run {
      Output.result(answer(CapturePicker.run(window: mode == "window", windows: windows)))
      exit(0)
    }
  }

  /** What was picked, as main is told it. */
  static func answer(_ pick: CapturePick?) -> [String: Any] {
    guard let picked = pick else { return ["picked": NSNull()] }
    switch picked {
    case .area(let display, let rect, let bounds):
      let area: [String: Any] = [
        "kind": "area",
        "display": Int(display),
        "rect": [rect.minX, rect.minY, rect.width, rect.height].map { Double($0.rounded()) },
        "bounds": ["width": Int(bounds.width.rounded()), "height": Int(bounds.height.rounded())],
      ]
      return ["picked": area]
    case .window(let number):
      let window: [String: Any] = ["kind": "window", "window": Int(number)]
      return ["picked": window]
    }
  }

  static func take(_ request: [String: Any]) async throws -> [String: Any] {
    guard #available(macOS 14.0, *) else {
      throw HelperFailure(.unsupportedOS, "Captures need macOS 14 or later.")
    }
    guard let target = request["target"] as? [String: Any], let kind = target["kind"] as? String,
      let out = request["out"] as? String, let leaveOut = request["leaveOut"] as? [String]
    else {
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }
    guard CGPreflightScreenCaptureAccess() else {
      throw HelperFailure(.notEnabled, "Offlane isn't allowed to record the screen.")
    }
    // A picture of one window ends the process unless it is already
    // connected to the screen's server, which this does.
    _ = await MainActor.run { NSApplication.shared }
    let content: SCShareableContent
    do {
      content = try await SCShareableContent.excludingDesktopWindows(
        false, onScreenWindowsOnly: true)
    } catch {
      FileHandle.standardError.write("capture: \(error)\n".data(using: .utf8)!)
      throw HelperFailure(.failed, "macOS couldn't list what is on screen. Try again.")
    }
    let hidden = content.applications.filter { isLeftOut($0.bundleIdentifier, leaveOut) }
    let config = SCStreamConfiguration()
    config.showsCursor = false
    config.capturesAudio = false
    let filter: SCContentFilter
    var app: String?

    switch kind {
    case "screen":
      let pointer = await MainActor.run { pointerDisplay() }
      let wanted = pointer ?? CGMainDisplayID()
      guard let display = content.displays.first(where: { $0.displayID == wanted })
        ?? content.displays.first
      else { throw HelperFailure(.unreadable, "No screen could be found.") }
      filter = SCContentFilter(display: display, excludingApplications: hidden, exceptingWindows: [])
      let scale = CGFloat(filter.pointPixelScale)
      config.width = Int((filter.contentRect.width * scale).rounded())
      config.height = Int((filter.contentRect.height * scale).rounded())
      app = frontApp(leaveOut: leaveOut)

    case "area":
      guard let number = target["display"] as? Int, let parts = target["rect"] as? [Double],
        parts.count == 4
      else {
        throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
      }
      guard let display = content.displays.first(where: { $0.displayID == CGDirectDisplayID(number) })
      else { throw HelperFailure(.unreadable, "That screen isn't connected any more.") }
      let rect = CGRect(x: parts[0], y: parts[1], width: parts[2], height: parts[3])
      guard rect.minX >= 0, rect.minY >= 0, rect.maxX <= CGFloat(display.width),
        rect.maxY <= CGFloat(display.height)
      else { throw HelperFailure(.unreadable, "That area isn't on screen any more.") }
      filter = SCContentFilter(display: display, excludingApplications: hidden, exceptingWindows: [])
      let scale = CGFloat(filter.pointPixelScale)
      config.sourceRect = rect
      // As pixelsOf in shared/capture/types.ts sizes it.
      config.width = Int((rect.width * scale).rounded())
      config.height = Int((rect.height * scale).rounded())
      let centre = CGPoint(x: display.frame.minX + rect.midX, y: display.frame.minY + rect.midY)
      app = appUnder(centre, leaveOut: leaveOut) ?? frontApp(leaveOut: leaveOut)

    case "window":
      guard let number = target["window"] as? Int, let shadow = target["shadow"] as? Bool else {
        throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
      }
      guard let window = content.windows.first(where: { $0.windowID == CGWindowID(number) }),
        !isLeftOut(window.owningApplication?.bundleIdentifier, leaveOut)
      else { throw HelperFailure(.unreadable, "That window has closed.") }
      filter = SCContentFilter(desktopIndependentWindow: window)
      config.ignoreShadowsSingleWindow = !shadow
      config.shouldBeOpaque = false
      let scale = CGFloat(filter.pointPixelScale)
      // A shadow reaches past the window, whose size is all macOS says.
      // Asked for at that size, both are shrunk to fit; so there is room
      // for it all round, and what stays empty is cut off after.
      let room = shadow ? shadowRoom * 2 : 0
      config.scalesToFit = false
      config.width = Int(((filter.contentRect.width + room) * scale).rounded())
      config.height = Int(((filter.contentRect.height + room) * scale).rounded())
      app = window.owningApplication?.applicationName

    default:
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }

    guard config.width > 0, config.height > 0 else {
      throw HelperFailure(.unreadable, "There is nothing there to take.")
    }
    var image: CGImage
    do {
      image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    } catch {
      FileHandle.standardError.write("capture: \(error)\n".data(using: .utf8)!)
      throw HelperFailure(.failed, "macOS couldn't take the picture. Try again.")
    }
    if kind == "window", target["shadow"] as? Bool == true { image = trimmed(image) }
    try writePNG(image, to: out)
    return [
      "width": image.width,
      "height": image.height,
      "scale": Double(filter.pointPixelScale),
      "app": app.map { $0 as Any } ?? NSNull(),
    ]
  }

  /** Whether an app is one main left out: its bundle id, or one that
   *  starts with it and a dot (its helpers). */
  static func isLeftOut(_ bundleId: String?, _ leaveOut: [String]) -> Bool {
    guard let bundleId, !bundleId.isEmpty else { return false }
    return leaveOut.contains { bundleId == $0 || bundleId.hasPrefix($0 + ".") }
  }

  /** The windows that can be clicked, front to back, in the screen's own
   *  coordinates (from the top left of the main display): ordinary
   *  windows that can be seen, of any app but those left out. */
  static func pickableWindows(leaveOut: [String]) -> [PickableWindow] {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]]
    else { return [] }
    var windows: [PickableWindow] = []
    for info in list {
      guard let number = info[kCGWindowNumber as String] as? Int,
        let layer = info[kCGWindowLayer as String] as? Int, layer == 0,
        let pid = info[kCGWindowOwnerPID as String] as? Int32,
        let bounds = info[kCGWindowBounds as String] as? NSDictionary,
        let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary),
        frame.width >= 4, frame.height >= 4
      else { continue }
      if let alpha = info[kCGWindowAlpha as String] as? Double, alpha <= 0 { continue }
      let bundleId = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
      if isLeftOut(bundleId, leaveOut) || pid == getpid() { continue }
      windows.append(PickableWindow(number: CGWindowID(number), frame: frame))
    }
    return windows
  }

  /** The name of the app whose window is frontmost at `point`, in the
   *  screen's own coordinates, but for those left out. */
  static func appUnder(_ point: CGPoint, leaveOut: [String]) -> String? {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]]
    else { return nil }
    for info in list {
      guard let layer = info[kCGWindowLayer as String] as? Int, layer == 0,
        let pid = info[kCGWindowOwnerPID as String] as? Int32,
        let bounds = info[kCGWindowBounds as String] as? NSDictionary,
        let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary), frame.contains(point)
      else { continue }
      let app = NSRunningApplication(processIdentifier: pid)
      if isLeftOut(app?.bundleIdentifier, leaveOut) { continue }
      return app?.localizedName
    }
    return nil
  }

  /** The name of the app in front, but for those left out. */
  static func frontApp(leaveOut: [String]) -> String? {
    guard let app = NSWorkspace.shared.frontmostApplication,
      !isLeftOut(app.bundleIdentifier, leaveOut)
    else { return nil }
    return app.localizedName
  }

  /** The display the pointer is on. */
  @MainActor
  static func pointerDisplay() -> CGDirectDisplayID? {
    let point = NSEvent.mouseLocation
    let screen = NSScreen.screens.first { NSMouseInRect(point, $0.frame, false) }
    return screen.flatMap(displayID)
  }

  @MainActor
  static func displayID(_ screen: NSScreen) -> CGDirectDisplayID? {
    let key = NSDeviceDescriptionKey("NSScreenNumber")
    return (screen.deviceDescription[key] as? NSNumber)?.uint32Value
  }

  /** Room left round a window for its shadow, in points: more than the
   *  widest macOS draws. */
  static let shadowRoom: CGFloat = 160

  /** `image` without the rows and columns at its edges that are wholly
   *  see-through; as it is where there are none, or nothing else. */
  static func trimmed(_ image: CGImage) -> CGImage {
    let width = image.width
    let height = image.height
    var alpha = [UInt8](repeating: 0, count: width * height)
    let drawn = alpha.withUnsafeMutableBytes { bytes -> Bool in
      guard
        let context = CGContext(
          data: bytes.baseAddress, width: width, height: height, bitsPerComponent: 8,
          bytesPerRow: width, space: CGColorSpaceCreateDeviceGray(),
          bitmapInfo: CGImageAlphaInfo.alphaOnly.rawValue)
      else { return false }
      context.setBlendMode(.copy)
      context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
      return true
    }
    guard drawn else { return image }
    var left = width
    var right = -1
    var top = height
    var bottom = -1
    for y in 0..<height {
      let row = alpha[(y * width)..<((y + 1) * width)]
      guard let first = row.firstIndex(where: { $0 > 0 }),
        let last = row.lastIndex(where: { $0 > 0 })
      else { continue }
      left = min(left, first - y * width)
      right = max(right, last - y * width)
      top = min(top, y)
      bottom = y
    }
    guard right >= left, bottom >= top else { return image }
    let kept = CGRect(x: left, y: top, width: right - left + 1, height: bottom - top + 1)
    return image.cropping(to: kept) ?? image
  }

  static func writePNG(_ image: CGImage, to path: String) throws {
    let url = URL(fileURLWithPath: path)
    guard
      let destination = CGImageDestinationCreateWithURL(
        url as CFURL, "public.png" as CFString, 1, nil)
    else { throw HelperFailure(.failed, "The picture couldn't be saved.") }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else {
      throw HelperFailure(.failed, "The picture couldn't be saved.")
    }
  }
}

/** A window that can be clicked: its number, and where it is in the
 *  screen's own coordinates. */
struct PickableWindow: Sendable {
  let number: CGWindowID
  let frame: CGRect
}

/** What the person picked. */
enum CapturePick: Sendable {
  /** An area of one display, in points from its top left, and the size of
   *  that display in points. */
  case area(CGDirectDisplayID, CGRect, CGSize)
  case window(CGWindowID)
}

/** The dimmed screens the person picks on: one borderless window over each
 *  display, above everything else, until they finish or press Esc. */
@MainActor
final class CapturePicker {
  let pickingWindow: Bool
  let windows: [PickableWindow]
  /** Set once the person is done: an area, a window, or nothing. */
  var finished = false
  var picked: CapturePick?
  /** The window under the pointer, while picking one. */
  var hovered: PickableWindow?
  private var panels: [CapturePanel] = []

  init(window: Bool, windows: [PickableWindow]) {
    pickingWindow = window
    self.windows = windows
  }

  /** Shows the screens and handles events until the person is done. */
  static func run(window: Bool, windows: [PickableWindow]) -> CapturePick? {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.finishLaunching()
    let picker = CapturePicker(window: window, windows: windows)
    picker.show()
    // The panels take the keyboard without the app they cover losing its
    // place in front: macOS wouldn't let a helper take that anyway.
    (picker.panels.first { $0.frame.contains(NSEvent.mouseLocation) } ?? picker.panels.first)?
      .makeKeyAndOrderFront(nil)
    while !picker.finished {
      autoreleasepool {
        if let event = app.nextEvent(
          matching: .any, until: Date(timeIntervalSinceNow: 0.25), inMode: .default, dequeue: true)
        {
          app.sendEvent(event)
        }
      }
    }
    for panel in picker.panels { panel.orderOut(nil) }
    NSCursor.arrow.set()
    return picker.picked
  }

  private func show() {
    for screen in NSScreen.screens {
      guard let display = CaptureCommands.displayID(screen) else { continue }
      let panel = CapturePanel(
        contentRect: screen.frame, styleMask: [.borderless, .nonactivatingPanel],
        backing: .buffered, defer: false)
      panel.hidesOnDeactivate = false
      panel.level = .screenSaver
      panel.isOpaque = false
      panel.backgroundColor = .clear
      panel.hasShadow = false
      panel.acceptsMouseMovedEvents = true
      // Said outright, or a click on a part shown clear would go to the
      // window under it.
      panel.ignoresMouseEvents = false
      panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
      let view = CaptureView(frame: CGRect(origin: .zero, size: screen.frame.size))
      view.picker = self
      view.display = display
      view.screenFrame = screen.frame
      panel.contentView = view
      panel.makeFirstResponder(view)
      panel.orderFrontRegardless()
      panels.append(panel)
    }
    NSCursor.crosshair.set()
    if panels.isEmpty { finish(nil) }
  }

  func finish(_ pick: CapturePick?) {
    picked = pick
    finished = true
  }

  /** Where the pointer is, in the screen's own coordinates. */
  static func screenPoint(_ cocoa: CGPoint) -> CGPoint {
    let top = NSScreen.screens.first?.frame.maxY ?? 0
    return CGPoint(x: cocoa.x, y: top - cocoa.y)
  }

  func hover(at cocoa: CGPoint) {
    let point = CapturePicker.screenPoint(cocoa)
    let under = windows.first { $0.frame.contains(point) }
    if under?.number != hovered?.number {
      hovered = under
      for panel in panels { panel.contentView?.needsDisplay = true }
    }
  }

  func redraw() {
    for panel in panels { panel.contentView?.needsDisplay = true }
  }
}

/** A borderless panel that can take the keyboard, for Esc. */
final class CapturePanel: NSPanel {
  override var canBecomeKey: Bool { true }
}

/** One display's dimming, with the area being dragged or the window under
 *  the pointer shown clear. */
final class CaptureView: NSView {
  weak var picker: CapturePicker?
  var display: CGDirectDisplayID = 0
  var screenFrame: CGRect = .zero
  private var start: CGPoint?
  private var current: CGPoint?

  override var acceptsFirstResponder: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  override func resetCursorRects() {
    addCursorRect(bounds, cursor: .crosshair)
  }

  /** The area being dragged, in this view's points. */
  private var dragged: CGRect? {
    guard let start, let current else { return nil }
    return CGRect(
      x: min(start.x, current.x), y: min(start.y, current.y),
      width: abs(start.x - current.x), height: abs(start.y - current.y))
  }

  override func draw(_ dirtyRect: NSRect) {
    NSColor.black.withAlphaComponent(0.3).setFill()
    bounds.fill()
    var clear: CGRect?
    if picker?.pickingWindow == true, let window = picker?.hovered {
      // The window's frame, from the screen's own coordinates to this
      // view's, which start at the bottom left of its display.
      let top = NSScreen.screens.first?.frame.maxY ?? 0
      let cocoa = CGRect(
        x: window.frame.minX, y: top - window.frame.maxY,
        width: window.frame.width, height: window.frame.height)
      clear = cocoa.offsetBy(dx: -screenFrame.minX, dy: -screenFrame.minY).intersection(bounds)
    } else {
      clear = dragged
    }
    guard let clear, !clear.isEmpty else { return }
    NSColor.clear.setFill()
    clear.fill(using: .copy)
    NSColor.white.setStroke()
    let outline = NSBezierPath(rect: clear.insetBy(dx: 0.5, dy: 0.5))
    outline.lineWidth = 1
    outline.stroke()
  }

  override func keyDown(with event: NSEvent) {
    // Esc picks nothing.
    if event.keyCode == 53 { picker?.finish(nil) }
  }

  override func cancelOperation(_ sender: Any?) {
    picker?.finish(nil)
  }

  override func mouseMoved(with event: NSEvent) {
    NSCursor.crosshair.set()
    if picker?.pickingWindow == true { picker?.hover(at: NSEvent.mouseLocation) }
  }

  override func mouseDown(with event: NSEvent) {
    guard let picker else { return }
    if picker.pickingWindow {
      picker.hover(at: NSEvent.mouseLocation)
      return
    }
    start = convert(event.locationInWindow, from: nil)
    current = start
  }

  override func mouseDragged(with event: NSEvent) {
    if picker?.pickingWindow == true { picker?.hover(at: NSEvent.mouseLocation) }
    guard start != nil else { return }
    let point = convert(event.locationInWindow, from: nil)
    // An area stays on the display it was started on.
    current = CGPoint(
      x: min(max(point.x, 0), bounds.width), y: min(max(point.y, 0), bounds.height))
    needsDisplay = true
  }

  override func mouseUp(with event: NSEvent) {
    if let picker, picker.pickingWindow {
      // On release, so no half of the click reaches the window under it.
      picker.hover(at: NSEvent.mouseLocation)
      if let window = picker.hovered { picker.finish(.window(window.number)) }
      return
    }
    guard let area = dragged, let picker else { return }
    start = nil
    current = nil
    // A click, or a drag too small to be meant, is not an area: picking
    // goes on. As MIN_AREA_POINTS in shared/capture/types.ts.
    guard area.width >= 4, area.height >= 4 else {
      needsDisplay = true
      return
    }
    // From the bottom left of this display to its top left, in whole
    // points. The edges are rounded, not the sides: a side rounded up from
    // an edge rounded up would reach a point past the display.
    let left = area.minX.rounded()
    let top = (bounds.height - area.maxY).rounded()
    let rect = CGRect(
      x: left, y: top,
      width: max(4, min(area.maxX.rounded(), bounds.width) - left),
      height: max(4, min((bounds.height - area.minY).rounded(), bounds.height) - top))
    picker.finish(.area(display, rect, bounds.size))
  }
}
