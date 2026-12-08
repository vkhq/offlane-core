// SPDX-License-Identifier: GPL-3.0-or-later
// The Mac's sound devices, through Core Audio: which there are, which is
// the default output and input, and each one's mute and volume. The core
// decides what to change (shared/launcher/sound.ts); this only reads and
// makes the changes it is asked for. `watch-audio` goes on writing the
// devices each time they change until its stdin closes, so a core that has
// gone never leaves one behind. No permission is needed for any of it.

import AudioToolbox
import CoreAudio
import Foundation

enum AudioCommands {
  static func devices(_ request: [String: Any]) throws -> [String: Any] {
    try AudioDevices.state()
  }

  /** Makes each change, then the default output; says which it couldn't. */
  static func set(_ request: [String: Any]) throws -> [String: Any] {
    guard let changes = request["changes"] as? [[String: Any]] else {
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }
    var failed: [String] = []
    let devices = AudioDevices.all()
    for change in changes {
      guard let uid = change["uid"] as? String,
        let side = change["side"] as? String,
        let device = devices.first(where: { AudioDevices.uid(of: $0) == uid })
      else {
        if let uid = change["uid"] as? String, !failed.contains(uid) { failed.append(uid) }
        continue
      }
      let scope = side == "input" ? kAudioObjectPropertyScopeInput : kAudioObjectPropertyScopeOutput
      var done = true
      if let muted = change["muted"] as? Bool {
        done = AudioDevices.setMuted(device, scope, muted) && done
      }
      if let volume = change["volume"] as? Double {
        done = AudioDevices.setVolume(device, scope, Float32(min(max(volume, 0), 1))) && done
      }
      if !done && !failed.contains(uid) { failed.append(uid) }
    }
    if let output = request["output"] as? String {
      let device = devices.first(where: {
        AudioDevices.uid(of: $0) == output && AudioDevices.channels($0, kAudioObjectPropertyScopeOutput) > 0
      })
      if device == nil || !AudioDevices.setDefaultOutput(device!) {
        if !failed.contains(output) { failed.append(output) }
      }
    }
    return ["state": try AudioDevices.state(), "failed": failed]
  }

  /** Writes the devices now, and again each time they change, until stdin
   *  closes. Never returns. */
  static func watch(_ request: [String: Any]) async throws -> [String: Any] {
    let watch = AudioWatch()
    try watch.start()
    // Main closes stdin to end the watch, and so does its going.
    Thread.detachNewThread {
      while readLine() != nil {}
      exit(0)
    }
    while true {
      try? await Task.sleep(nanoseconds: 3_600_000_000_000)
      _ = watch
    }
  }
}

/** Four characters as Core Audio packs them into a number. */
private func fourCC(_ text: String) -> UInt32 {
  text.utf8.reduce(0) { ($0 << 8) | UInt32($1) }
}

enum AudioDevices {
  static let system = AudioObjectID(kAudioObjectSystemObject)

  static func address(
    _ selector: AudioObjectPropertySelector,
    _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal,
    _ element: AudioObjectPropertyElement = kAudioObjectPropertyElementMain
  ) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: element)
  }

  static func get<T>(_ id: AudioObjectID, _ where_: AudioObjectPropertyAddress, _ initial: T) -> T? {
    var address = where_
    var value = initial
    var size = UInt32(MemoryLayout<T>.size)
    guard AudioObjectHasProperty(id, &address) else { return nil }
    let status = AudioObjectGetPropertyData(id, &address, 0, nil, &size, &value)
    return status == noErr ? value : nil
  }

  static func settable(_ id: AudioObjectID, _ where_: AudioObjectPropertyAddress) -> Bool {
    var address = where_
    guard AudioObjectHasProperty(id, &address) else { return false }
    var settable: DarwinBoolean = false
    return AudioObjectIsPropertySettable(id, &address, &settable) == noErr && settable.boolValue
  }

  static func put<T>(_ id: AudioObjectID, _ where_: AudioObjectPropertyAddress, _ value: T) -> Bool {
    var address = where_
    var value = value
    let size = UInt32(MemoryLayout<T>.size)
    return AudioObjectSetPropertyData(id, &address, 0, nil, size, &value) == noErr
  }

  static func string(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
    var at = address(selector)
    var value: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectHasProperty(id, &at),
      AudioObjectGetPropertyData(id, &at, 0, nil, &size, &value) == noErr,
      let value
    else { return nil }
    return value.takeRetainedValue() as String
  }

  /** Every device macOS shows; hidden ones are left out. */
  static func all() -> [AudioObjectID] {
    var at = address(kAudioHardwarePropertyDevices)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &at, 0, nil, &size) == noErr else {
      return []
    }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(system, &at, 0, nil, &size, &ids) == noErr else {
      return []
    }
    return ids.filter { get($0, AudioDevices.address(kAudioDevicePropertyIsHidden), UInt32(0)) != 1 }
  }

  static func uid(of id: AudioObjectID) -> String? {
    string(id, kAudioDevicePropertyDeviceUID)
  }

  /** How many channels a device has on one side; none means it has no
   *  such side. */
  static func channels(_ id: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Int {
    var at = address(kAudioDevicePropertyStreamConfiguration, scope)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(id, &at, 0, nil, &size) == noErr, size > 0 else {
      return 0
    }
    let raw = UnsafeMutableRawPointer.allocate(
      byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { raw.deallocate() }
    guard AudioObjectGetPropertyData(id, &at, 0, nil, &size, raw) == noErr else { return 0 }
    let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
    return list.reduce(0) { $0 + Int($1.mNumberChannels) }
  }

  /** The elements a control is on: the whole device's, or else each
   *  channel's that can be set. */
  static func elements(
    _ id: AudioObjectID, _ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope
  ) -> [AudioObjectPropertyElement] {
    if settable(id, address(selector, scope)) { return [kAudioObjectPropertyElementMain] }
    let count = channels(id, scope)
    guard count > 0 else { return [] }
    return (1...UInt32(count)).filter { settable(id, address(selector, scope, $0)) }
  }

  static func muted(_ id: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Bool? {
    let on = elements(id, kAudioDevicePropertyMute, scope)
    guard !on.isEmpty else { return nil }
    return on.allSatisfy {
      get(id, address(kAudioDevicePropertyMute, scope, $0), UInt32(0)) == 1
    }
  }

  static func volume(_ id: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Double? {
    let main = address(kAudioHardwareServiceDeviceProperty_VirtualMainVolume, scope)
    if settable(id, main), let value = get(id, main, Float32(0)) { return Double(value) }
    let on = elements(id, kAudioDevicePropertyVolumeScalar, scope)
    let values = on.compactMap {
      get(id, address(kAudioDevicePropertyVolumeScalar, scope, $0), Float32(0))
    }
    // The loudest channel is the device's volume, as the menu bar shows it.
    return values.max().map { Double($0) }
  }

  static func setMuted(_ id: AudioObjectID, _ scope: AudioObjectPropertyScope, _ muted: Bool) -> Bool {
    let on = elements(id, kAudioDevicePropertyMute, scope)
    guard !on.isEmpty else { return false }
    return on.reduce(true) {
      put(id, address(kAudioDevicePropertyMute, scope, $1), UInt32(muted ? 1 : 0)) && $0
    }
  }

  static func setVolume(_ id: AudioObjectID, _ scope: AudioObjectPropertyScope, _ volume: Float32) -> Bool {
    let main = address(kAudioHardwareServiceDeviceProperty_VirtualMainVolume, scope)
    if settable(id, main) { return put(id, main, volume) }
    let on = elements(id, kAudioDevicePropertyVolumeScalar, scope)
    guard !on.isEmpty else { return false }
    return on.reduce(true) {
      put(id, address(kAudioDevicePropertyVolumeScalar, scope, $1), volume) && $0
    }
  }

  static func setDefaultOutput(_ id: AudioObjectID) -> Bool {
    put(system, address(kAudioHardwarePropertyDefaultOutputDevice), id)
  }

  /** Core Audio's ways a device is joined, as the protocol names them. */
  static let transports: [UInt32: String] = [
    UInt32(kAudioDeviceTransportTypeBuiltIn): "built-in",
    UInt32(kAudioDeviceTransportTypeUSB): "usb",
    UInt32(kAudioDeviceTransportTypeBluetooth): "bluetooth",
    UInt32(kAudioDeviceTransportTypeBluetoothLE): "bluetooth",
    UInt32(kAudioDeviceTransportTypeHDMI): "hdmi",
    UInt32(kAudioDeviceTransportTypeDisplayPort): "displayport",
    UInt32(kAudioDeviceTransportTypeThunderbolt): "thunderbolt",
    UInt32(kAudioDeviceTransportTypeAirPlay): "airplay",
    UInt32(kAudioDeviceTransportTypeVirtual): "virtual",
    UInt32(kAudioDeviceTransportTypeAggregate): "aggregate",
    UInt32(kAudioDeviceTransportTypeAutoAggregate): "aggregate",
  ]

  static func transport(_ id: AudioObjectID) -> String {
    guard let kind = get(id, address(kAudioDevicePropertyTransportType), UInt32(0)) else {
      return "other"
    }
    return transports[kind] ?? "other"
  }

  /** Whether a device is worn: headphones in the Mac's own socket, a
   *  stream that says it is headphones, or a set on Bluetooth, which is
   *  nearly always worn. */
  static func headphones(_ id: AudioObjectID, _ transport: String) -> Bool {
    guard channels(id, kAudioObjectPropertyScopeOutput) > 0 else { return false }
    if transport == "bluetooth" { return true }
    let source = get(id, address(kAudioDevicePropertyDataSource, kAudioObjectPropertyScopeOutput), UInt32(0))
    if source == fourCC("hdpn") { return true }
    var where_ = address(kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(id, &where_, 0, nil, &size) == noErr, size > 0 else {
      return false
    }
    var streams = [AudioStreamID](repeating: 0, count: Int(size) / MemoryLayout<AudioStreamID>.size)
    guard AudioObjectGetPropertyData(id, &where_, 0, nil, &size, &streams) == noErr else {
      return false
    }
    return streams.contains {
      get($0, address(kAudioStreamPropertyTerminalType), UInt32(0)) == fourCC("hdph")
    }
  }

  static func side(_ id: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Any {
    guard channels(id, scope) > 0 else { return NSNull() }
    return [
      "muted": muted(id, scope).map { $0 as Any } ?? NSNull(),
      "volume": volume(id, scope).map { min(max($0, 0), 1) as Any } ?? NSNull(),
    ]
  }

  static func defaultDevice(_ selector: AudioObjectPropertySelector) -> AudioObjectID? {
    let id = get(system, address(selector), AudioObjectID(0))
    return id == 0 ? nil : id
  }

  /** The devices as they are now. */
  static func state() throws -> [String: Any] {
    var at = address(kAudioHardwarePropertyDevices)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &at, 0, nil, &size) == noErr else {
      throw HelperFailure(.failed, "macOS couldn't list the sound devices.")
    }
    var devices: [[String: Any]] = []
    var seen = Set<String>()
    for id in all() {
      guard let uid = uid(of: id), !seen.contains(uid) else { continue }
      seen.insert(uid)
      let kind = transport(id)
      devices.append([
        "uid": uid,
        "name": string(id, kAudioObjectPropertyName) ?? "",
        "transport": kind,
        "headphones": headphones(id, kind),
        "input": side(id, kAudioObjectPropertyScopeInput),
        "output": side(id, kAudioObjectPropertyScopeOutput),
      ])
    }
    let uidOf = { (selector: AudioObjectPropertySelector) -> Any in
      defaultDevice(selector).flatMap { uid(of: $0) } ?? NSNull()
    }
    return [
      "devices": devices,
      "output": uidOf(kAudioHardwarePropertyDefaultOutputDevice),
      "input": uidOf(kAudioHardwarePropertyDefaultInputDevice),
    ]
  }
}

/** Listens to Core Audio, and writes the devices each time they change.
 *  Changes that come together are written once, a moment later. */
final class AudioWatch {
  private let queue = DispatchQueue(label: "offlane.audio-watch")
  private var block: AudioObjectPropertyListenerBlock?
  private var onDevices: [(AudioObjectID, AudioObjectPropertyAddress)] = []
  private var pending = false
  private var last: Data?

  /** What is listened to on the system as a whole. */
  private static let systemSelectors = [
    kAudioHardwarePropertyDevices,
    kAudioHardwarePropertyDefaultOutputDevice,
    kAudioHardwarePropertyDefaultInputDevice,
  ]

  /** And on each device, on either side and every channel. */
  private static let deviceSelectors = [
    kAudioDevicePropertyMute,
    kAudioDevicePropertyVolumeScalar,
    kAudioHardwareServiceDeviceProperty_VirtualMainVolume,
    kAudioDevicePropertyDataSource,
  ]

  func start() throws {
    let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in self?.changed() }
    self.block = block
    for selector in Self.systemSelectors {
      var address = AudioDevices.address(selector)
      let status = AudioObjectAddPropertyListenerBlock(AudioDevices.system, &address, queue, block)
      guard status == noErr else {
        throw HelperFailure(.failed, "macOS couldn't watch the sound devices.")
      }
    }
    try queue.sync {
      self.rewatch()
      try self.send()
    }
  }

  /** Called on the queue for each change. */
  private func changed() {
    if pending { return }
    pending = true
    queue.asyncAfter(deadline: .now() + 0.15) { [weak self] in
      guard let self else { return }
      self.pending = false
      self.rewatch()
      try? self.send()
    }
  }

  /** Listens to each device there is now, and no longer to those gone. */
  private func rewatch() {
    guard let block else { return }
    for (id, where_) in onDevices {
      var address = where_
      AudioObjectRemovePropertyListenerBlock(id, &address, queue, block)
    }
    onDevices = []
    for id in AudioDevices.all() {
      for selector in Self.deviceSelectors {
        var address = AudioDevices.address(
          selector, kAudioObjectPropertyScopeWildcard, kAudioObjectPropertyElementWildcard)
        if AudioObjectAddPropertyListenerBlock(id, &address, queue, block) == noErr {
          onDevices.append((id, address))
        }
      }
    }
  }

  /** Writes the devices, unless they are as last written. */
  private func send() throws {
    let state = try AudioDevices.state()
    let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys])
    if let data, data == last { return }
    last = data
    Output.write(["type": "devices", "value": state])
  }
}
