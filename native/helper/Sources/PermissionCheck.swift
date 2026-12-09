// SPDX-License-Identifier: GPL-3.0-or-later
// Permission Check's part in the helper: `permission-probe` says who the
// helper is as macOS sees it and what macOS says of one permission here,
// and with `ask`, asks for it first and says what the request answered and
// how long that took, or no answer where none came within a short limit. It
// finds out which process macOS gives a permission to, the helper or the
// core. The core decides what is asked and in what order, and sends `ask`
// only where the app's Info.plist has the reason macOS needs
// (shared/launcher/permissionCheck.ts): a request without one would end
// the helper.

import AVFoundation
import ApplicationServices
import AudioToolbox
import Contacts
import CoreAudio
import CoreGraphics
import CoreLocation
import EventKit
import Foundation
import IOKit.hid
import Security
import Speech

enum PermissionCommands {
  static func probe(_ request: [String: Any]) async throws -> [String: Any] {
    guard let permission = request["permission"] as? String, let ask = request["ask"] as? Bool,
      known.contains(permission)
    else {
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }
    let before = await status(permission)
    var answer: Any = NSNull()
    var ms: Any = NSNull()
    if ask {
      let start = DispatchTime.now().uptimeNanoseconds
      answer = await self.ask(permission, within: askLimit) ?? NSNull()
      ms = Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000
    }
    return [
      "process": process(),
      "before": before,
      "answer": answer,
      "ms": ms,
      "after": await status(permission),
    ]
  }

  /** The longest one request waits for macOS to answer, in seconds, as
   *  ASK_LIMIT_MS in shared/launcher/permissionCheck.ts. macOS may show no
   *  prompt at all, as for Location with Location Services off, and the
   *  check mustn't wait on for it. */
  static let askLimit: TimeInterval = 30

  static let known: Set<String> = [
    "accessibility", "input-monitoring", "screen-recording", "camera", "microphone", "calendar",
    "contacts", "location", "speech-recognition", "system-audio",
  ]

  /** The helper's process id, program and signer; null for what can't be
   *  read. The signature is the one on disk, as System Settings goes by it. */
  static func process() -> [String: Any] {
    var identifier: Any = NSNull()
    var team: Any = NSNull()
    var code: SecCode?
    var onDisk: SecStaticCode?
    var signing: CFDictionary?
    if SecCodeCopySelf([], &code) == errSecSuccess, let code,
      SecCodeCopyStaticCode(code, [], &onDisk) == errSecSuccess, let onDisk,
      SecCodeCopySigningInformation(onDisk, SecCSFlags(rawValue: kSecCSSigningInformation), &signing)
        == errSecSuccess,
      let found = signing as? [String: Any]
    {
      if let one = found[kSecCodeInfoIdentifier as String] as? String { identifier = one }
      if let two = found[kSecCodeInfoTeamIdentifier as String] as? String { team = two }
    }
    let path: Any = Bundle.main.executableURL?.resolvingSymlinksInPath().path ?? NSNull()
    return [
      "pid": Int(ProcessInfo.processInfo.processIdentifier), "path": path, "id": identifier, "team": team,
    ]
  }

  static func media(_ status: AVAuthorizationStatus) -> String {
    switch status {
    case .authorized: return "granted"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "not-asked"
    @unknown default: return "unknown"
    }
  }

  /** What macOS says of a permission here; never asks. Accessibility and
   *  Screen Recording say only whether they are allowed; macOS has no way
   *  to read whether system audio may be recorded. */
  static func status(_ permission: String) async -> String {
    switch permission {
    case "accessibility":
      return AXIsProcessTrusted() ? "granted" : "denied"
    case "input-monitoring":
      switch IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) {
      case kIOHIDAccessTypeGranted: return "granted"
      case kIOHIDAccessTypeDenied: return "denied"
      default: return "not-asked"
      }
    case "screen-recording":
      return CGPreflightScreenCaptureAccess() ? "granted" : "denied"
    case "camera":
      return media(AVCaptureDevice.authorizationStatus(for: .video))
    case "microphone":
      return media(AVCaptureDevice.authorizationStatus(for: .audio))
    case "calendar":
      return calendar(EKEventStore.authorizationStatus(for: .event))
    case "contacts":
      switch CNContactStore.authorizationStatus(for: .contacts) {
      case .authorized: return "granted"
      case .denied: return "denied"
      case .restricted: return "restricted"
      case .notDetermined: return "not-asked"
      default: return "limited"
      }
    case "location":
      return await MainActor.run { PermissionCommands.location(CLLocationManager().authorizationStatus) }
    case "speech-recognition":
      switch SFSpeechRecognizer.authorizationStatus() {
      case .authorized: return "granted"
      case .denied: return "denied"
      case .restricted: return "restricted"
      case .notDetermined: return "not-asked"
      @unknown default: return "unknown"
      }
    default:
      return "unknown"
    }
  }

  static func calendar(_ status: EKAuthorizationStatus) -> String {
    if #available(macOS 14.0, *) {
      if status == .fullAccess { return "granted" }
      if status == .writeOnly { return "limited" }
    }
    switch status {
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "not-asked"
    default: return status.rawValue == 3 ? "granted" : "unknown"
    }
  }

  static func location(_ status: CLAuthorizationStatus) -> String {
    switch status {
    case .authorizedAlways: return "granted"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "not-asked"
    default: return "unknown"
    }
  }

  /** Asks macOS for one, and gives what it answered, or nil if nothing
   *  came within `limit` seconds. An answer that comes later is let go:
   *  the helper ends once it has replied. */
  static func ask(_ permission: String, within limit: TimeInterval) async -> String? {
    await withCheckedContinuation { done in
      let once = FirstAnswer(done)
      Task {
        let answer = await PermissionCommands.ask(permission)
        once.give(answer)
      }
      DispatchQueue.global().asyncAfter(deadline: .now() + limit) { once.give(nil) }
    }
  }

  /** Asks macOS for one, and gives what it answered. Those asked in System
   *  Settings answer at once. */
  static func ask(_ permission: String) async -> String {
    switch permission {
    case "accessibility":
      let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
      return AXIsProcessTrustedWithOptions(options) ? "granted" : "denied"
    case "input-monitoring":
      return CGRequestListenEventAccess() ? "granted" : "denied"
    case "screen-recording":
      return CGRequestScreenCaptureAccess() ? "granted" : "denied"
    case "camera":
      return await AVCaptureDevice.requestAccess(for: .video) ? "granted" : "denied"
    case "microphone":
      return await AVCaptureDevice.requestAccess(for: .audio) ? "granted" : "denied"
    case "calendar":
      let store = EKEventStore()
      if #available(macOS 14.0, *) {
        let granted = (try? await store.requestFullAccessToEvents()) ?? false
        return granted ? "granted" : calendar(EKEventStore.authorizationStatus(for: .event))
      }
      let granted = (try? await store.requestAccess(to: .event)) ?? false
      return granted ? "granted" : "denied"
    case "contacts":
      let granted = (try? await CNContactStore().requestAccess(for: .contacts)) ?? false
      return granted ? "granted" : "denied"
    case "location":
      return await LocationAsk().ask()
    case "speech-recognition":
      let answer = await withCheckedContinuation { done in
        SFSpeechRecognizer.requestAuthorization { done.resume(returning: $0) }
      }
      return answer == .authorized ? "granted" : answer == .notDetermined ? "not-asked" : "denied"
    case "system-audio":
      return await SystemAudioAsk.ask()
    default:
      return "unknown"
    }
  }
}

/**
 * Asks for Location and waits for the person's answer. Core Location
 * answers on the run loop of the thread its manager was made on, so this is
 * made and used on the main actor, as Travel's is.
 */
@MainActor
final class LocationAsk: NSObject, CLLocationManagerDelegate {
  private let manager = CLLocationManager()
  private var answered: CheckedContinuation<String, Never>?

  func ask() async -> String {
    manager.delegate = self
    if manager.authorizationStatus != .notDetermined {
      return PermissionCommands.location(manager.authorizationStatus)
    }
    return await withCheckedContinuation { done in
      answered = done
      manager.requestWhenInUseAuthorization()
      // No answer comes where Location Services are off. The request has
      // given up by then; this only lets the wait go.
      let after = PermissionCommands.askLimit + 1
      DispatchQueue.main.asyncAfter(deadline: .now() + after) { [weak self] in
        MainActor.assumeIsolated { self?.answer("not-asked") }
      }
    }
  }

  private func answer(_ word: String) {
    answered?.resume(returning: word)
    answered = nil
  }

  nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    let status = manager.authorizationStatus
    MainActor.assumeIsolated {
      if status != .notDetermined { answer(PermissionCommands.location(status)) }
    }
  }
}

/**
 * Asks to record what the Mac plays: macOS asks the person the first time a
 * process tap's sound is heard (macOS 14.2 and later). A tap of every
 * process is made, put in a private aggregate device and started; the
 * answer is whether any sound came through within a few seconds, which
 * needs something playing, so it is only a hint. Everything made is taken
 * down again.
 */
enum SystemAudioAsk {
  static func ask() async -> String {
    guard #available(macOS 14.2, *) else { return "unknown" }
    return await Task.detached { tapAndListen() }.value
  }

  @available(macOS 14.2, *)
  static func tapAndListen() -> String {
    let description = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
    description.isPrivate = true
    description.muteBehavior = .unmuted
    var tap = AudioObjectID(kAudioObjectUnknown)
    guard AudioHardwareCreateProcessTap(description, &tap) == noErr else { return "denied" }
    defer { AudioHardwareDestroyProcessTap(tap) }
    let aggregate: [String: Any] = [
      kAudioAggregateDeviceUIDKey: "offlane-permission-check-\(UUID().uuidString)",
      kAudioAggregateDeviceNameKey: "Offlane Permission Check",
      kAudioAggregateDeviceIsPrivateKey: true,
      kAudioAggregateDeviceTapAutoStartKey: true,
      kAudioAggregateDeviceTapListKey: [[kAudioSubTapUIDKey: description.uuid.uuidString]],
    ]
    var device = AudioObjectID(kAudioObjectUnknown)
    guard AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &device) == noErr else {
      return "unknown"
    }
    defer { AudioHardwareDestroyAggregateDevice(device) }
    let heard = Heard()
    var proc: AudioDeviceIOProcID?
    let made = AudioDeviceCreateIOProcIDWithBlock(&proc, device, nil) { _, input, _, _, _ in
      let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
      for buffer in buffers {
        guard let data = buffer.mData else { continue }
        let samples = data.bindMemory(to: Float.self, capacity: Int(buffer.mDataByteSize) / 4)
        for index in 0..<(Int(buffer.mDataByteSize) / 4) where samples[index] != 0 {
          heard.set()
          return
        }
      }
    }
    guard made == noErr, let proc else { return "unknown" }
    defer { AudioDeviceDestroyIOProcID(device, proc) }
    // Starting is what has macOS ask; it may wait for the answer.
    guard AudioDeviceStart(device, proc) == noErr else { return "denied" }
    defer { AudioDeviceStop(device, proc) }
    let until = Date().addingTimeInterval(3)
    while Date() < until && !heard.value { Thread.sleep(forTimeInterval: 0.05) }
    return heard.value ? "granted" : "unknown"
  }
}

/** The first of a request's answer and its limit, given once: whichever
 *  comes second is let go. */
final class FirstAnswer: @unchecked Sendable {
  private let lock = NSLock()
  private var done: CheckedContinuation<String?, Never>?

  init(_ done: CheckedContinuation<String?, Never>) { self.done = done }

  func give(_ answer: String?) {
    lock.lock()
    let waiting = done
    done = nil
    lock.unlock()
    waiting?.resume(returning: answer)
  }
}

/** Whether a tap has heard anything, set on Core Audio's thread. */
final class Heard: @unchecked Sendable {
  private let lock = NSLock()
  private var heard = false
  var value: Bool {
    lock.lock()
    defer { lock.unlock() }
    return heard
  }
  func set() {
    lock.lock()
    heard = true
    lock.unlock()
  }
}
