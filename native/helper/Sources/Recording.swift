// SPDX-License-Identifier: GPL-3.0-or-later
// Recordings of the screen: `record-screen` records an area, a window or the
// display the pointer is on through macOS's own recorder (SCRecordingOutput,
// macOS 15), with the pointer, the Mac's sound and the microphone as main
// asks, and the camera in a round bubble in a corner, which is recorded with
// the rest. The windows of the apps main names (Offlane's own, among them
// the bar) are never in it. `join-recording` joins the parts of one into a
// single file without making the picture or sound again.
//
// macOS's recorder can't pause, so a pause ends the part being written and
// a resume starts the next, at main's stem with the part's number and
// ".mov". Main tells it to pause or resume with a line on stdin each, and to
// stop by closing stdin; SIGTERM stops it the same way. However it stops,
// the part under way is written out first, and the last line says why, how
// many parts there are and how long they last. Main decides everything else.
//
// Where main gives a file for them, the pointer, each click and, where the
// person chose to show shortcuts, each shortcut are noted as it records (see
// RecordingNotes.swift), with when each part began.
//
// It never asks for a permission: where one it needs isn't given, it ends at
// once; where keys can't be listened to, the rest is still noted. The bubble's panel never takes the keyboard or comes to the front,
// as a helper can't; events are handled on the main thread until the
// recording ends, and the last line is written and the program ended before
// leaving it, as with picking.

import AVFoundation
import AppKit
import CoreMedia
import Foundation
import ScreenCaptureKit

enum RecordingCommands {
  static func record(_ request: [String: Any]) async throws -> [String: Any] {
    guard #available(macOS 15.0, *) else {
      throw HelperFailure(.unsupportedOS, "Recording the screen needs macOS 15 or later.")
    }
    guard let target = request["target"] as? [String: Any], let kind = target["kind"] as? String,
      let stem = request["parts"] as? String, let leaveOut = request["leaveOut"] as? [String],
      let systemAudio = request["systemAudio"] as? Bool,
      let microphone = request["microphone"] as? Bool, let camera = request["camera"] as? Bool
    else {
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }
    guard CGPreflightScreenCaptureAccess() else {
      throw HelperFailure(.notEnabled, "Offlane isn't allowed to record the screen.")
    }
    if microphone && AVCaptureDevice.authorizationStatus(for: .audio) != .authorized {
      throw HelperFailure(.notEnabled, "Offlane isn't allowed to use the microphone.")
    }
    if camera && AVCaptureDevice.authorizationStatus(for: .video) != .authorized {
      throw HelperFailure(.notEnabled, "Offlane isn't allowed to use the camera.")
    }
    // Both optional: a main that doesn't give them gets no notes.
    let notes = request["notes"] as? String
    let keys = request["keys"] as? Bool ?? false
    let recorder = try await ScreenRecorder.start(
      kind: kind, target: target, stem: stem, leaveOut: leaveOut,
      systemAudio: systemAudio, microphone: microphone, camera: camera,
      notes: notes, keys: keys)
    return await recorder.run()
  }

  static func join(_ request: [String: Any]) async throws -> [String: Any] {
    guard #available(macOS 15.0, *) else {
      throw HelperFailure(.unsupportedOS, "Recording the screen needs macOS 15 or later.")
    }
    guard let parts = request["parts"] as? [String], parts.count >= 2,
      let out = request["out"] as? String
    else {
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }
    let composition = AVMutableComposition()
    // A track of the joined file for each of a part's, by kind and place:
    // the picture, the Mac's sound and the microphone each stay apart.
    var tracks: [AVMediaType: [AVMutableCompositionTrack]] = [:]
    var cursor = CMTime.zero
    do {
      for part in parts {
        let asset = AVURLAsset(url: URL(fileURLWithPath: part))
        let duration = try await asset.load(.duration)
        guard duration.isNumeric, duration > .zero else { continue }
        var seen: [AVMediaType: Int] = [:]
        for track in try await asset.load(.tracks) {
          let type = track.mediaType
          let index = seen[type, default: 0]
          seen[type] = index + 1
          var list = tracks[type] ?? []
          if index >= list.count {
            guard
              let made = composition.addMutableTrack(
                withMediaType: type, preferredTrackID: kCMPersistentTrackID_Invalid)
            else { continue }
            list.append(made)
            tracks[type] = list
          }
          let range = try await track.load(.timeRange)
          try list[index].insertTimeRange(range, of: track, at: cursor + range.start)
        }
        cursor = cursor + duration
      }
    } catch {
      FileHandle.standardError.write("join: \(error)\n".data(using: .utf8)!)
      throw HelperFailure(.unreadable, "A part of the recording couldn't be read.")
    }
    guard cursor > .zero,
      let export = AVAssetExportSession(
        asset: composition, presetName: AVAssetExportPresetPassthrough)
    else {
      throw HelperFailure(.failed, "The recording couldn't be joined.")
    }
    do {
      try await export.export(to: URL(fileURLWithPath: out), as: .mov)
    } catch {
      FileHandle.standardError.write("join: \(error)\n".data(using: .utf8)!)
      throw HelperFailure(.failed, "The recording couldn't be joined.")
    }
    return ["seconds": cursor.seconds]
  }
}

/** One recording, from its first part to its last line. Its state is kept
 *  on its own queue; the main thread only handles events and waits for it
 *  to be done. */
@available(macOS 15.0, *)
final class ScreenRecorder: NSObject, SCStreamDelegate, SCRecordingOutputDelegate,
  @unchecked Sendable
{
  private enum State { case recording, pausing, paused, stopping, done }

  private let queue = DispatchQueue(label: "offlane.recording")
  private let stem: String
  private var stream: SCStream?
  private var bubble: CameraBubble?
  private var state = State.recording
  private var output: SCRecordingOutput?
  /** The part whose length is being read. */
  private var measuring: SCRecordingOutput?
  private var part = 0
  /** How long each part that ended lasts, in seconds. */
  private var lasted: [Double] = []
  private var why = "asked"
  /** What to do once the part under way is written out. */
  private var whenWritten: (() -> Void)?
  private var signals: DispatchSourceSignal?
  /** macOS stopped the stream itself: the part under way is written out
   *  without being asked, and the stream needn't be stopped. */
  private var streamGone = false
  /** The last line, once it is done; read by the main thread. */
  private let lock = NSLock()
  private var lastLine: [String: Any]?
  /** What is noted as it records, where main asked. */
  private var notes: RecordingNotes?
  /** Each part's number, and when it was asked for on the Mac's clock. */
  private var numbers: [ObjectIdentifier: (part: Int, asked: Double)] = [:]

  private init(stem: String) {
    self.stem = stem
  }

  // ---- Starting

  static func start(
    kind: String, target: [String: Any], stem: String, leaveOut: [String],
    systemAudio: Bool, microphone: Bool, camera: Bool, notes: String?, keys: Bool
  ) async throws -> ScreenRecorder {
    // A filter of one window ends the process unless it is already
    // connected to the screen's server; and the bubble needs the app.
    await MainActor.run {
      let app = NSApplication.shared
      app.setActivationPolicy(.accessory)
      app.finishLaunching()
    }
    let recorder = ScreenRecorder(stem: stem)
    if camera {
      let corner = await MainActor.run { CameraBubble.corner(kind: kind, target: target) }
      guard let corner else { throw HelperFailure(.unreadable, "That isn't on screen any more.") }
      recorder.bubble = try await MainActor.run { try CameraBubble.show(in: corner) }
      // The window server lists a window a moment after it shows.
      try? await Task.sleep(nanoseconds: 300_000_000)
    }
    do {
      try await recorder.begin(
        kind: kind, target: target, leaveOut: leaveOut, systemAudio: systemAudio,
        microphone: microphone, notes: notes, keys: keys)
    } catch {
      await MainActor.run { recorder.bubble?.close() }
      throw error
    }
    return recorder
  }

  private func begin(
    kind: String, target: [String: Any], leaveOut: [String], systemAudio: Bool,
    microphone: Bool, notes notesPath: String?, keys: Bool
  ) async throws {
    let content: SCShareableContent
    do {
      content = try await SCShareableContent.excludingDesktopWindows(
        false, onScreenWindowsOnly: true)
    } catch {
      FileHandle.standardError.write("record: \(error)\n".data(using: .utf8)!)
      throw HelperFailure(.failed, "macOS couldn't list what is on screen. Try again.")
    }
    // Offlane's own apps are left out, but never this helper: the bubble is
    // its only window, and is meant to be recorded.
    let hidden = content.applications.filter {
      CaptureCommands.isLeftOut($0.bundleIdentifier, leaveOut) && $0.processID != getpid()
    }
    let bubble = self.bubble
    let bubbleNumber = await MainActor.run { bubble.map { CGWindowID($0.windowNumber) } }
    let bubbleWindow = content.windows.first { $0.windowID == bubbleNumber }

    let config = SCStreamConfiguration()
    config.showsCursor = true
    config.minimumFrameInterval = CMTime(value: 1, timescale: 60)
    config.queueDepth = 6
    config.capturesAudio = systemAudio
    config.excludesCurrentProcessAudio = true
    config.captureMicrophone = microphone
    let filter: SCContentFilter
    var app: String?
    // What is recorded, in points from the top left of the main display,
    // for the places noted.
    var region: CGRect

    switch kind {
    case "screen":
      let pointer = await MainActor.run { CaptureCommands.pointerDisplay() }
      let wanted = pointer ?? CGMainDisplayID()
      guard let display = content.displays.first(where: { $0.displayID == wanted })
        ?? content.displays.first
      else { throw HelperFailure(.unreadable, "No screen could be found.") }
      filter = SCContentFilter(display: display, excludingApplications: hidden, exceptingWindows: [])
      let scale = CGFloat(filter.pointPixelScale)
      config.width = Int((filter.contentRect.width * scale).rounded())
      config.height = Int((filter.contentRect.height * scale).rounded())
      app = CaptureCommands.frontApp(leaveOut: leaveOut)
      region = display.frame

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
      // Video wants even sides.
      config.width = Int((rect.width * scale / 2).rounded()) * 2
      config.height = Int((rect.height * scale / 2).rounded()) * 2
      region = rect.offsetBy(dx: display.frame.minX, dy: display.frame.minY)
      let centre = CGPoint(x: display.frame.minX + rect.midX, y: display.frame.minY + rect.midY)
      app = CaptureCommands.appUnder(centre, leaveOut: leaveOut)
        ?? CaptureCommands.frontApp(leaveOut: leaveOut)

    case "window":
      guard let number = target["window"] as? Int else {
        throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
      }
      guard let window = content.windows.first(where: { $0.windowID == CGWindowID(number) }),
        !CaptureCommands.isLeftOut(window.owningApplication?.bundleIdentifier, leaveOut)
      else { throw HelperFailure(.unreadable, "That window has closed.") }
      if let bubbleWindow,
        let display = content.displays.first(where: { $0.frame.intersects(window.frame) })
      {
        // The window and the bubble over it, where the window is: a filter
        // of one window would leave the bubble out.
        filter = SCContentFilter(display: display, including: [window, bubbleWindow])
        let scale = CGFloat(filter.pointPixelScale)
        let rect = window.frame.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
          .intersection(CGRect(x: 0, y: 0, width: display.width, height: display.height))
        guard !rect.isEmpty else { throw HelperFailure(.unreadable, "That window isn't on screen.") }
        config.sourceRect = rect
        config.width = Int((rect.width * scale / 2).rounded()) * 2
        config.height = Int((rect.height * scale / 2).rounded()) * 2
        region = rect.offsetBy(dx: display.frame.minX, dy: display.frame.minY)
      } else {
        filter = SCContentFilter(desktopIndependentWindow: window)
        let scale = CGFloat(filter.pointPixelScale)
        config.width = Int((filter.contentRect.width * scale / 2).rounded()) * 2
        config.height = Int((filter.contentRect.height * scale / 2).rounded()) * 2
        // Where the window was as it began: one moved later is noted where
        // it was.
        region = window.frame
      }
      app = window.owningApplication?.applicationName

    default:
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }
    guard config.width > 0, config.height > 0 else {
      throw HelperFailure(.unreadable, "There is nothing there to record.")
    }
    Self.fit(config)
    if let notesPath {
      notes = RecordingNotes(path: notesPath, region: region, keys: keys)
    }

    let stream = SCStream(filter: filter, configuration: config, delegate: self)
    self.stream = stream
    do {
      try queue.sync { try self.startPart() }
      try await stream.startCapture()
    } catch let failure as HelperFailure {
      throw failure
    } catch {
      FileHandle.standardError.write("record: \(error)\n".data(using: .utf8)!)
      throw HelperFailure(.failed, "macOS couldn't start recording. Try again.")
    }
    Output.write([
      "type": "recording",
      "width": config.width,
      "height": config.height,
      "scale": Double(filter.pointPixelScale),
      "app": app.map { $0 as Any } ?? NSNull(),
      // Whether shortcuts are noted, so the bar can say where they can't be.
      "keys": notes?.keys ?? "off",
    ])
  }

  /** Makes the picture small enough for the encoder, keeping its shape: a
   *  5K or 6K display holds more than it can write. Sides stay even. */
  private static func fit(_ config: SCStreamConfiguration) {
    let (wide, tall) = (CGFloat(config.width), CGFloat(config.height))
    let most: CGFloat = 4096
    let share = min(1, most / max(wide, tall), (most * 2304 / (wide * tall)).squareRoot())
    config.scalesToFit = true
    config.width = max(2, Int(wide * share / 2) * 2)
    config.height = max(2, Int(tall * share / 2) * 2)
  }

  /** On the queue: starts writing the next part. */
  private func startPart() throws {
    guard let stream else { return }
    part += 1
    let config = SCRecordingOutputConfiguration()
    config.outputURL = URL(fileURLWithPath: "\(stem)\(part).mov")
    config.outputFileType = .mov
    config.videoCodecType = .h264
    let output = SCRecordingOutput(configuration: config, delegate: self)
    numbers[ObjectIdentifier(output)] = (part, RecordingNotes.clock())
    do {
      try stream.addRecordingOutput(output)
    } catch {
      FileHandle.standardError.write("record: \(error)\n".data(using: .utf8)!)
      throw HelperFailure(.failed, "macOS couldn't start recording. Try again.")
    }
    self.output = output
  }

  // ---- Under way

  /** Listens for main, then handles events until it is done: never
   *  returns. */
  func run() async -> [String: Any] {
    // A line each to pause or resume; stdin closing stops it, as main
    // going does.
    Thread.detachNewThread { [self] in
      while let line = readLine() {
        guard let data = line.data(using: .utf8),
          let message = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let what = message["do"] as? String
        else { continue }
        queue.async { [self] in
          if what == "pause" { pause() } else if what == "resume" { resume() }
        }
      }
      queue.async { [self] in stop(because: "asked") }
    }
    signal(SIGTERM, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: queue)
    source.setEventHandler { [self] in stop(because: "asked") }
    source.resume()
    signals = source

    let bubble = self.bubble
    let notes = self.notes
    return await MainActor.run {
      notes?.start()
      let app = NSApplication.shared
      while self.finalLine() == nil {
        autoreleasepool {
          if let event = app.nextEvent(
            matching: .any, until: Date(timeIntervalSinceNow: 0.25), inMode: .default,
            dequeue: true)
          {
            app.sendEvent(event)
          }
        }
      }
      bubble?.close()
      notes?.stop()
      // Written before the main thread is left, which may end the program.
      Output.write(self.finalLine() ?? [:])
      exit(0)
    }
  }

  private func finalLine() -> [String: Any]? {
    lock.lock()
    defer { lock.unlock() }
    return lastLine
  }

  /** On the queue: ends the part under way. */
  private func pause() {
    guard state == .recording else { return }
    state = .pausing
    endPart { [self] in
      guard state == .pausing else { return }
      state = .paused
      Output.write(["type": "paused"])
    }
  }

  /** On the queue: starts the next part. */
  private func resume() {
    guard state == .paused else { return }
    do {
      try startPart()
    } catch {
      why = "failed"
      finish()
      return
    }
    state = .recording
    Output.write(["type": "resumed"])
  }

  /** On the queue: writes out the part under way and stops, once. */
  private func stop(because reason: String) {
    switch state {
    case .stopping, .done: return
    case .pausing:
      // The part is being written out already; stopping follows it.
      state = .stopping
      why = reason
      let then = whenWritten
      whenWritten = { [self] in
        then?()
        finish()
      }
    default:
      state = .stopping
      why = reason
      endPart { [self] in finish() }
    }
  }

  /** On the queue: ends the part under way, if any, and then `then`, once
   *  it is written out; or after a while, should macOS never say. */
  private func endPart(then: @escaping () -> Void) {
    guard let output, let stream else {
      then()
      return
    }
    whenWritten = then
    if !streamGone {
      do {
        try stream.removeRecordingOutput(output)
      } catch {
        // Already ended with the stream.
        written(output)
        return
      }
    }
    queue.asyncAfter(deadline: .now() + 15) { [self] in
      if self.output === output { written(output) }
    }
  }

  /** On the queue: a part is written out. Its length is read from its own
   *  file, as macOS's recorder gives it in whole seconds only. */
  private func written(_ ended: SCRecordingOutput) {
    guard output === ended, measuring !== ended else { return }
    measuring = ended
    let said = ended.recordedDuration.seconds
    let file = URL(fileURLWithPath: "\(stem)\(part).mov")
    Task { [self] in
      let read = try? await AVURLAsset(url: file).load(.duration).seconds
      queue.async { [self] in measured(ended, seconds: read ?? said) }
    }
    // A file that can't be read in time is as long as macOS said.
    queue.asyncAfter(deadline: .now() + 3) { [self] in measured(ended, seconds: said) }
  }

  /** On the queue: a part's length is known, once. */
  private func measured(_ ended: SCRecordingOutput, seconds: Double) {
    guard output === ended else { return }
    lasted.append(seconds.isFinite ? max(0, seconds) : 0)
    if let number = numbers[ObjectIdentifier(ended)] {
      notes?.partEnded(number.part, seconds: lasted.last ?? 0, started: number.asked)
    }
    output = nil
    measuring = nil
    let then = whenWritten
    whenWritten = nil
    then?()
  }

  /** On the queue: the stream stops, and the last line is ready. */
  private func finish() {
    guard state != .done else { return }
    state = .done
    let line: [String: Any] = [
      "type": "stopped", "why": why, "parts": part, "seconds": lasted.reduce(0, +),
    ]
    let done = { [self] in
      lock.lock()
      lastLine = line
      lock.unlock()
    }
    guard let stream, !streamGone else { return done() }
    stream.stopCapture { _ in done() }
    // A stream already stopped by macOS may never answer.
    queue.asyncAfter(deadline: .now() + 5) { done() }
  }

  // ---- What macOS says

  func recordingOutputDidStartRecording(_ recordingOutput: SCRecordingOutput) {
    queue.async { [self] in
      if let number = numbers[ObjectIdentifier(recordingOutput)] {
        notes?.partBegan(number.part)
      }
    }
  }

  func recordingOutputDidFinishRecording(_ recordingOutput: SCRecordingOutput) {
    queue.async { [self] in written(recordingOutput) }
  }

  func recordingOutput(_ recordingOutput: SCRecordingOutput, didFailWithError error: Error) {
    FileHandle.standardError.write("record: \(error)\n".data(using: .utf8)!)
    let nsError = error as NSError
    let full =
      nsError.code == AVError.diskFull.rawValue
      || (nsError.domain == NSPOSIXErrorDomain && nsError.code == Int(ENOSPC))
    queue.async { [self] in
      written(recordingOutput)
      stop(because: full ? "disk" : "failed")
    }
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    FileHandle.standardError.write("record: \(error)\n".data(using: .utf8)!)
    // Stopped from macOS's own menu, the person stopped it; otherwise what
    // was recorded went away: a display unplugged, a window closed.
    let code = (error as NSError).code
    let reason = code == SCStreamError.Code.userStopped.rawValue ? "asked" : "screen"
    queue.async { [self] in
      streamGone = true
      stop(because: reason)
    }
  }
}

/** The camera in a round bubble over a corner of what is recorded, which
 *  the person can drag elsewhere. It never takes the keyboard. */
@MainActor
final class CameraBubble {
  private let panel: NSPanel
  private let session: AVCaptureSession

  var windowNumber: Int { panel.windowNumber }

  private init(panel: NSPanel, session: AVCaptureSession) {
    self.panel = panel
    self.session = session
  }

  /** Where the bubble goes, in the screen's own Cocoa coordinates: the
   *  bottom right of what is recorded, and its size. */
  static func corner(kind: String, target: [String: Any]) -> (CGPoint, CGFloat)? {
    let margin: CGFloat = 20
    var frame: CGRect?
    switch kind {
    case "screen":
      let wanted = CaptureCommands.pointerDisplay() ?? CGMainDisplayID()
      frame = NSScreen.screens.first { CaptureCommands.displayID($0) == wanted }?.frame
    case "area":
      guard let number = target["display"] as? Int, let parts = target["rect"] as? [Double],
        parts.count == 4,
        let screen = NSScreen.screens.first(where: {
          CaptureCommands.displayID($0) == CGDirectDisplayID(number)
        })
      else { return nil }
      // From the display's top left to Cocoa's bottom left.
      frame = CGRect(
        x: screen.frame.minX + parts[0], y: screen.frame.maxY - parts[1] - parts[3],
        width: parts[2], height: parts[3])
    case "window":
      guard let number = target["window"] as? Int,
        let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(number))
          as? [[String: Any]],
        let bounds = list.first?[kCGWindowBounds as String] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary)
      else { return nil }
      let top = NSScreen.screens.first?.frame.maxY ?? 0
      frame = CGRect(x: rect.minX, y: top - rect.maxY, width: rect.width, height: rect.height)
    default:
      return nil
    }
    guard let frame else { return nil }
    let size = max(48, min(180, frame.width / 3, frame.height / 3))
    return (CGPoint(x: frame.maxX - size - margin, y: frame.minY + margin), size)
  }

  static func show(in corner: (CGPoint, CGFloat)) throws -> CameraBubble {
    let session = AVCaptureSession()
    guard let device = AVCaptureDevice.default(for: .video),
      let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input)
    else { throw HelperFailure(.failed, "There's no camera to show.") }
    session.addInput(input)
    let (origin, size) = corner
    let panel = NSPanel(
      contentRect: CGRect(origin: origin, size: CGSize(width: size, height: size)),
      styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    panel.level = .floating
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.hidesOnDeactivate = false
    panel.isMovableByWindowBackground = true
    // Said outright, or a click where the camera shows nothing yet would go
    // to the window under it, and the bubble couldn't be dragged.
    panel.ignoresMouseEvents = false
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
    let view = BubbleView(frame: CGRect(x: 0, y: 0, width: size, height: size))
    view.wantsLayer = true
    view.layer?.cornerRadius = size / 2
    view.layer?.masksToBounds = true
    view.layer?.backgroundColor = NSColor.black.cgColor
    let preview = AVCaptureVideoPreviewLayer(session: session)
    preview.videoGravity = .resizeAspectFill
    preview.frame = view.bounds
    // As a mirror, the way people expect to see themselves.
    if let connection = preview.connection, connection.isVideoMirroringSupported {
      connection.automaticallyAdjustsVideoMirroring = false
      connection.isVideoMirrored = true
    }
    view.layer?.addSublayer(preview)
    panel.contentView = view
    panel.orderFrontRegardless()
    let running = SessionBox(session)
    DispatchQueue.global(qos: .userInitiated).async { running.session.startRunning() }
    return CameraBubble(panel: panel, session: session)
  }

  func close() {
    panel.orderOut(nil)
    let running = SessionBox(session)
    DispatchQueue.global(qos: .userInitiated).async { running.session.stopRunning() }
  }
}

/** A capture session handed to another queue to start or stop, which
 *  blocks while it does. */
private final class SessionBox: @unchecked Sendable {
  let session: AVCaptureSession
  init(_ session: AVCaptureSession) { self.session = session }
}

/** The bubble's view: dragging anywhere on it moves it, and the first
 *  click counts, as the panel is never in front. */
private final class BubbleView: NSView {
  override var mouseDownCanMoveWindow: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}
