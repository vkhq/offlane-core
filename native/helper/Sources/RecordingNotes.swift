// SPDX-License-Identifier: GPL-3.0-or-later
// What is noted while the screen is recorded, so it can be made easier to
// follow afterwards: where the pointer is, each click, and, where the person
// chose to show shortcuts, each key pressed with Command, Control or Option
// held. It is written a line each to a file of its own beside the parts,
// which main matches to the recording once it is kept.
//
// A key is never noted without one of those three held, nor a letter with
// Option alone, which is how many are typed, so typed text never is, nor anything at all while a password field has the keyboard (secure
// input on). Keys are listened to only where macOS already lets Offlane
// (Accessibility); it is never asked for here, and where it isn't allowed the
// rest is still noted and the first line says so.
//
// Times are on the Mac's own clock since it started; each part's start and
// length are noted on it too, so main can take the paused time out. Places
// are in points from the top left of what is recorded.

import AppKit
import Carbon
import Foundation

@available(macOS 15.0, *)
final class RecordingNotes: @unchecked Sendable {
  private let queue = DispatchQueue(label: "offlane.recording.notes")
  private let handle: FileHandle
  private let origin: CGPoint
  private var buffer = Data()
  private var timer: DispatchSourceTimer?
  private var monitors: [Any] = []
  private var last: CGPoint?
  private var ticks = 0
  private var closed = false
  /** Parts whose start was noted. */
  private var begun = Set<Int>()

  /** Whether keys are noted: asked for and allowed, not asked for, or asked
   *  for where macOS doesn't allow it. */
  let keys: String

  /** Opens the notes at `path`, for what is recorded at `region`, in
   *  points from the top left of the main display. Null where the file
   *  can't be made: the recording goes on without notes. */
  init?(path: String, region: CGRect, keys wanted: Bool) {
    guard FileManager.default.createFile(
      atPath: path, contents: nil, attributes: [.posixPermissions: 0o600]),
      let handle = FileHandle(forWritingAtPath: path)
    else { return nil }
    self.handle = handle
    self.origin = region.origin
    keys = !wanted ? "off" : AXIsProcessTrusted() ? "on" : "refused"
    write(["t": "begin", "w": Double(region.width), "h": Double(region.height), "keys": keys])
  }

  private static var now: Double { ProcessInfo.processInfo.systemUptime }

  /** Starts listening: on the main thread, as monitors are added there. */
  @MainActor
  func start() {
    let clicks = NSEvent.addGlobalMonitorForEvents(
      matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]
    ) { [self] event in clicked(event) }
    if let clicks { monitors.append(clicks) }
    if keys == "on",
      let presses = NSEvent.addGlobalMonitorForEvents(
        matching: .keyDown, handler: { [self] event in pressed(event) })
    {
      monitors.append(presses)
    }
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now(), repeating: .milliseconds(33))
    timer.setEventHandler { [self] in
      sample()
      // Written out about once a second, so a helper that ends loses
      // little of it.
      ticks += 1
      if ticks % 30 == 0 { flush() }
    }
    timer.resume()
    self.timer = timer
  }

  /** Stops listening and writes out what is left: on the main thread. */
  @MainActor
  func stop() {
    for monitor in monitors { NSEvent.removeMonitor(monitor) }
    monitors = []
    queue.sync {
      timer?.cancel()
      timer = nil
      flush()
      closed = true
      try? handle.close()
    }
  }

  // ---- Parts

  /** A part began recording. */
  func partBegan(_ part: Int) {
    let at = Self.now
    queue.async { [self] in
      guard !begun.contains(part) else { return }
      begun.insert(part)
      write(["t": "part", "n": part, "at": at])
    }
  }

  /** A part was written out, lasting `seconds`; `started` is when it was
   *  asked for, for one macOS never said began. */
  func partEnded(_ part: Int, seconds: Double, started: Double) {
    queue.async { [self] in
      if !begun.contains(part) {
        begun.insert(part)
        write(["t": "part", "n": part, "at": started])
      }
      write(["t": "end", "n": part, "s": seconds])
      flush()
    }
  }

  static func clock() -> Double { now }

  // ---- What is noted

  /** Where the pointer is, when it has moved. */
  private func sample() {
    guard let location = CGEvent(source: nil)?.location else { return }
    if let last, abs(last.x - location.x) < 0.25, abs(last.y - location.y) < 0.25 { return }
    last = location
    write([
      "t": "m", "at": Self.now,
      "x": Double(location.x - origin.x), "y": Double(location.y - origin.y),
    ])
  }

  private func clicked(_ event: NSEvent) {
    let at = Self.now
    let location = event.cgEvent?.location ?? CGEvent(source: nil)?.location
    guard let location else { return }
    let button: Int =
      switch event.type {
      case .leftMouseDown: 0
      case .rightMouseDown: 1
      default: 2
      }
    queue.async { [self] in
      write([
        "t": "c", "at": at, "b": button,
        "x": Double(location.x - origin.x), "y": Double(location.y - origin.y),
      ])
    }
  }

  private func pressed(_ event: NSEvent) {
    // Never while a password is being typed, and never a key held down
    // repeating.
    guard !IsSecureEventInputEnabled(), !event.isARepeat else { return }
    let flags = event.modifierFlags
    // Only shortcuts: never Shift alone, never a key on its own.
    guard flags.contains(.command) || flags.contains(.control) || flags.contains(.option)
    else { return }
    guard let key = Self.keyName(event) else { return }
    // Option is also how many letters are typed (ą, ł, é, or @ on a German
    // keyboard): with it alone, only a key with a name of its own counts.
    guard flags.contains(.command) || flags.contains(.control) || key.count > 1 else { return }
    var held: [String] = []
    if flags.contains(.control) { held.append("control") }
    if flags.contains(.option) { held.append("option") }
    if flags.contains(.shift) { held.append("shift") }
    if flags.contains(.command) { held.append("command") }
    let at = Self.now
    queue.async { [self] in write(["t": "k", "at": at, "m": held, "k": key]) }
  }

  /** The key, by name where it has one, or as the letter it is with no
   *  modifier held, on the person's own keyboard layout. */
  private static func keyName(_ event: NSEvent) -> String? {
    let named: [UInt16: String] = [
      36: "return", 76: "return", 48: "tab", 49: "space", 51: "delete", 117: "forwardDelete",
      53: "escape", 123: "left", 124: "right", 125: "down", 126: "up", 115: "home",
      119: "end", 116: "pageUp", 121: "pageDown", 122: "f1", 120: "f2", 99: "f3", 118: "f4",
      96: "f5", 97: "f6", 98: "f7", 100: "f8", 101: "f9", 109: "f10", 103: "f11", 111: "f12",
    ]
    if let name = named[event.keyCode] { return name }
    guard let letters = event.characters(byApplyingModifiers: []), letters.count == 1,
      let scalar = letters.unicodeScalars.first,
      !CharacterSet.controlCharacters.contains(scalar),
      !CharacterSet.whitespacesAndNewlines.contains(scalar)
    else { return nil }
    return letters
  }

  // ---- The file

  /** On the queue: adds a line. */
  private func write(_ line: [String: Any]) {
    guard !closed,
      let data = try? JSONSerialization.data(withJSONObject: line, options: [])
    else { return }
    buffer.append(data)
    buffer.append(0x0A)
  }

  /** On the queue: writes out what is waiting. A disk that fills ends the
   *  notes, never the recording. */
  private func flush() {
    guard !closed, !buffer.isEmpty else { return }
    do {
      try handle.write(contentsOf: buffer)
    } catch {
      closed = true
    }
    buffer.removeAll(keepingCapacity: true)
  }
}
