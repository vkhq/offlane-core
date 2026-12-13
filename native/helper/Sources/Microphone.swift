// SPDX-License-Identifier: GPL-3.0-or-later
// The microphone, for Speak to Type: whether Offlane may use it, and a
// capture that hears it. `microphone-access` says what macOS allows, and
// asks the person only when told to, which the core does only as the
// person turns on something that needs it. `capture-microphone` never asks:
// where it isn't allowed it ends at once, so no capture brings up macOS's
// question by surprise.
//
// A capture hears one input device through AVAudioEngine, turns what it
// hears into 16 kHz mono 16-bit samples, and writes them about a tenth of a
// second at a time until its stdin closes. It then writes what it still
// holds and ends, so the last words before the key came up aren't lost. The
// core decides everything else: how long it runs, what the level is, and
// what is done with the sound (shared/launcher/speakToType.ts).

import AVFoundation
import AudioToolbox
import CoreAudio
import Foundation

enum MicrophoneCommands {
  static func access(_ request: [String: Any]) async throws -> [String: Any] {
    guard let ask = request["ask"] as? Bool else {
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }
    var status = AVCaptureDevice.authorizationStatus(for: .audio)
    if status == .notDetermined && ask {
      _ = await AVCaptureDevice.requestAccess(for: .audio)
      status = AVCaptureDevice.authorizationStatus(for: .audio)
    }
    return ["access": word(status)]
  }

  /** Whether any app is using a microphone now, as one does in a call.
   *  Core Audio says so without anything being heard, so no permission is
   *  needed and macOS shows no microphone in use. Asked of each program
   *  from macOS 14.2; before it, of each device with an input, which also
   *  counts a headset that only plays sound where it is one device. */
  static func inUse(_ request: [String: Any]) -> [String: Any] {
    if #available(macOS 14.2, *), let programs = programs() {
      return [
        "inUse": programs.contains { program in
          AudioDevices.get(
            program, AudioDevices.address(kAudioProcessPropertyIsRunningInput), UInt32(0)) == 1
        }
      ]
    }
    let running = AudioDevices.all().contains { device in
      AudioDevices.channels(device, kAudioObjectPropertyScopeInput) > 0
        && AudioDevices.get(
          device, AudioDevices.address(kAudioDevicePropertyDeviceIsRunningSomewhere), UInt32(0)) == 1
    }
    return ["inUse": running]
  }

  /** The programs using sound at all, as Core Audio numbers them; nil
   *  where it won't say. */
  @available(macOS 14.2, *)
  private static func programs() -> [AudioObjectID]? {
    let system = AudioObjectID(kAudioObjectSystemObject)
    var at = AudioDevices.address(kAudioHardwarePropertyProcessObjectList)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &at, 0, nil, &size) == noErr else { return nil }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(system, &at, 0, nil, &size, &ids) == noErr else { return nil }
    return ids
  }

  static func word(_ status: AVAuthorizationStatus) -> String {
    switch status {
    case .authorized: return "allowed"
    case .denied: return "denied"
    case .restricted: return "restricted"
    default: return "not-asked"
    }
  }

  /** Hears the microphone until stdin closes. Never returns. */
  static func capture(_ request: [String: Any]) async throws -> [String: Any] {
    guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
      throw HelperFailure(.notEnabled, "Offlane isn't allowed to use the microphone.")
    }
    let capture = MicrophoneCapture()
    try capture.start(uid: request["device"] as? String)
    // Main closes stdin to end the capture, and so does its going: what is
    // still held is written first.
    Thread.detachNewThread {
      while readLine() != nil {}
      capture.finish()
      exit(0)
    }
    while true {
      try? await Task.sleep(nanoseconds: 3_600_000_000_000)
      _ = capture
    }
  }
}

final class MicrophoneCapture {
  /** Samples written in one line: a tenth of a second. */
  private static let chunkSamples = 1600
  private static let chunkBytes = chunkSamples * 2

  private let engine = AVAudioEngine()
  /** Every sample is kept and written on this queue, in order. */
  private let queue = DispatchQueue(label: "offlane.microphone")
  private let format = AVAudioFormat(
    commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!
  private var converter: AVAudioConverter?
  private var pending = Data()
  private var seq = 0
  private var observer: NSObjectProtocol?

  func start(uid: String?) throws {
    let input = engine.inputNode
    var used: AudioObjectID?
    if let uid,
      let id = AudioDevices.all().first(where: {
        AudioDevices.uid(of: $0) == uid
          && AudioDevices.channels($0, kAudioObjectPropertyScopeInput) > 0
      }),
      let unit = input.audioUnit
    {
      var device = id
      let status = AudioUnitSetProperty(
        unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &device,
        UInt32(MemoryLayout<AudioObjectID>.size))
      if status == noErr { used = id }
    }
    // One that isn't connected now is heard as the default input instead.
    guard let device = used ?? AudioDevices.defaultDevice(kAudioHardwarePropertyDefaultInputDevice)
    else {
      throw HelperFailure(.failed, "There's no microphone to hear.")
    }
    let heard = input.outputFormat(forBus: 0)
    guard heard.sampleRate > 0, heard.channelCount > 0,
      let converter = AVAudioConverter(from: heard, to: format)
    else {
      throw HelperFailure(.failed, "The microphone couldn't be heard.")
    }
    converter.downmix = true
    self.converter = converter
    input.installTap(onBus: 0, bufferSize: 1024, format: heard) { [weak self] buffer, _ in
      self?.convert(buffer)
    }
    // A device that goes or changes stops the engine: the capture ends,
    // and the core says so, rather than hearing nothing.
    observer = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
    ) { _ in
      Output.error(.failed, "The microphone stopped.")
      exit(1)
    }
    engine.prepare()
    do {
      try engine.start()
    } catch {
      throw HelperFailure(.failed, "The microphone couldn't be heard.")
    }
    Output.write([
      "type": "started",
      "device": AudioDevices.uid(of: device) ?? "unknown",
      "name": AudioDevices.string(device, kAudioObjectPropertyName) ?? "",
    ])
  }

  /** Called on the audio thread with each buffer heard: it is turned into
   *  16 kHz samples here, as the buffer is only good while this runs. */
  private func convert(_ buffer: AVAudioPCMBuffer) {
    guard let converter, buffer.frameLength > 0 else { return }
    let ratio = format.sampleRate / buffer.format.sampleRate
    let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 32
    guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return }
    var given = false
    var error: NSError?
    let status = converter.convert(to: out, error: &error) { _, inputStatus in
      if given {
        inputStatus.pointee = .noDataNow
        return nil
      }
      given = true
      inputStatus.pointee = .haveData
      return buffer
    }
    guard status != .error, out.frameLength > 0, let samples = out.int16ChannelData else { return }
    let data = Data(bytes: samples[0], count: Int(out.frameLength) * 2)
    queue.async { [weak self] in self?.keep(data) }
  }

  /** On the queue: keeps samples, writing each whole chunk. */
  private func keep(_ data: Data) {
    pending.append(data)
    while pending.count >= Self.chunkBytes {
      write(pending.prefix(Self.chunkBytes))
      pending = Data(pending.dropFirst(Self.chunkBytes))
    }
  }

  private func write(_ chunk: Data) {
    Output.write(["type": "audio", "seq": seq, "samples": chunk.base64EncodedString()])
    seq += 1
  }

  /** Stops hearing, and writes what is still held. */
  func finish() {
    engine.inputNode.removeTap(onBus: 0)
    engine.stop()
    if let observer { NotificationCenter.default.removeObserver(observer) }
    queue.sync {
      if !pending.isEmpty { write(pending) }
      pending = Data()
    }
  }
}
