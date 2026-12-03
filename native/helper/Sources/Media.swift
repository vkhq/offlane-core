// SPDX-License-Identifier: GPL-3.0-or-later
// `replace-audio` and `burn-subtitles`, with AVFoundation: the media tools'
// macOS engine. Video is copied as it is where it can be; only what changes
// is encoded again.

import AVFoundation
import AppKit
import Foundation

enum MediaCommands {
  // MARK: Replace Audio

  static func replaceAudio(_ request: [String: Any]) async throws -> [String: Any] {
    guard let videoPath = request["video"] as? String,
      let audioPath = request["audio"] as? String,
      let outPath = request["out"] as? String
    else { throw HelperFailure(.failed, "Offlane's helper wasn't told which files to use.") }
    let loop = request["loop"] as? Bool ?? false
    let keepOriginal = request["keepOriginal"] as? Bool ?? false
    let gain = Float(min(max(request["gain"] as? Double ?? 1, 0), 1))

    let video = AVURLAsset(url: URL(fileURLWithPath: videoPath))
    let audio = AVURLAsset(url: URL(fileURLWithPath: audioPath))
    guard let picture = try? await video.loadTracks(withMediaType: .video).first else {
      throw HelperFailure(.unreadable, "macOS can't read this video.")
    }
    guard let sound = try? await audio.loadTracks(withMediaType: .audio).first else {
      throw HelperFailure(.unreadable, "This audio file has no sound macOS can read.")
    }
    let length = try await video.load(.duration)
    let soundLength = try await audio.load(.duration)
    guard length.seconds > 0, soundLength.seconds > 0 else {
      throw HelperFailure(.unreadable, "This file is empty.")
    }

    let composition = AVMutableComposition()
    guard
      let pictureTrack = composition.addMutableTrack(
        withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid),
      let soundTrack = composition.addMutableTrack(
        withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid)
    else { throw HelperFailure(.failed, "The video couldn't be put together.") }
    try pictureTrack.insertTimeRange(
      CMTimeRange(start: .zero, duration: length), of: picture, at: .zero)
    pictureTrack.preferredTransform = try await picture.load(.preferredTransform)

    // The new sound: repeated to the end, or once, with silence after.
    var at = CMTime.zero
    repeat {
      let piece = CMTimeMinimum(soundLength, length - at)
      try soundTrack.insertTimeRange(CMTimeRange(start: .zero, duration: piece), of: sound, at: at)
      at = at + piece
    } while loop && at < length

    var parameters: [AVMutableAudioMixInputParameters] = []
    let newMix = AVMutableAudioMixInputParameters(track: soundTrack)
    newMix.setVolume(gain, at: .zero)
    parameters.append(newMix)
    var mixed = [soundTrack]
    if keepOriginal, let own = try? await video.loadTracks(withMediaType: .audio).first,
      let ownTrack = composition.addMutableTrack(
        withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid)
    {
      try ownTrack.insertTimeRange(CMTimeRange(start: .zero, duration: length), of: own, at: .zero)
      let ownMix = AVMutableAudioMixInputParameters(track: ownTrack)
      ownMix.setVolume(0.25, at: .zero)  // about 12 dB under
      parameters.append(ownMix)
      mixed.append(ownTrack)
    }
    let mix = AVMutableAudioMix()
    mix.inputParameters = parameters

    try await write(
      composition: composition, picture: pictureTrack,
      transform: pictureTrack.preferredTransform, sounds: mixed, mix: mix,
      length: length, to: URL(fileURLWithPath: outPath))
    return ["seconds": length.seconds]
  }

  /** Copies the picture's samples as they are and encodes the mixed sound
   *  as AAC, into the container `out` names. */
  private static func write(
    composition: AVComposition, picture: AVAssetTrack, transform: CGAffineTransform,
    sounds: [AVAssetTrack], mix: AVAudioMix, length: CMTime, to out: URL
  ) async throws {
    let reader: AVAssetReader
    let writer: AVAssetWriter
    do {
      reader = try AVAssetReader(asset: composition)
      writer = try AVAssetWriter(outputURL: out, fileType: fileType(of: out))
    } catch {
      throw HelperFailure(.failed, "The video couldn't be written.")
    }
    let pictureOut = AVAssetReaderTrackOutput(track: picture, outputSettings: nil)
    let soundOut = AVAssetReaderAudioMixOutput(
      audioTracks: sounds,
      audioSettings: [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 48000,
        AVNumberOfChannelsKey: 2])
    soundOut.audioMix = mix
    reader.add(pictureOut)
    reader.add(soundOut)

    let hint = try await picture.load(.formatDescriptions).first
    let pictureIn = AVAssetWriterInput(
      mediaType: .video, outputSettings: nil, sourceFormatHint: hint)
    pictureIn.transform = transform
    pictureIn.expectsMediaDataInRealTime = false
    let soundIn = AVAssetWriterInput(
      mediaType: .audio,
      outputSettings: [AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 48000,
        AVNumberOfChannelsKey: 2, AVEncoderBitRateKey: 192_000])
    soundIn.expectsMediaDataInRealTime = false
    writer.add(pictureIn)
    writer.add(soundIn)

    guard reader.startReading(), writer.startWriting() else {
      throw HelperFailure(.failed, "The video couldn't be written.")
    }
    writer.startSession(atSourceTime: .zero)
    let total = max(length.seconds, 0.001)
    await withTaskGroup(of: Void.self) { group in
      group.addTask { pump(pictureOut, into: pictureIn, label: "picture", total: total) }
      // Silence after a short sound, to the picture's end, as the FFmpeg
      // engine makes it.
      group.addTask {
        pump(soundOut, into: soundIn, label: "sound", total: nil, padTo: length)
      }
    }
    if reader.status == .failed {
      writer.cancelWriting()
      throw HelperFailure(.failed, "The video couldn't be read through.")
    }
    await writer.finishWriting()
    guard writer.status == .completed else {
      throw HelperFailure(.failed, "The video couldn't be written.")
    }
    Output.progress(1)
  }

  /** Moves every sample from `output` to `input`, as fast as it takes them. */
  private static func pump(
    _ output: AVAssetReaderOutput, into input: AVAssetWriterInput, label: String, total: Double?,
    padTo: CMTime? = nil
  ) {
    let queue = DispatchQueue(label: "offlane.helper.\(label)")
    let done = DispatchSemaphore(value: 0)
    var lastSaid = -1.0
    var last: CMSampleBuffer?
    var padding = false
    input.requestMediaDataWhenReady(on: queue) {
      while input.isReadyForMoreMediaData {
        var next = padding ? nil : output.copyNextSampleBuffer()
        if next == nil, let padTo, let model = last {
          padding = true
          next = silence(after: model, until: padTo)
        }
        guard let sample = next else {
          input.markAsFinished()
          done.signal()
          return
        }
        last = sample
        if let total {
          let fraction = CMSampleBufferGetPresentationTimeStamp(sample).seconds / total
          if fraction - lastSaid >= 0.02 {
            lastSaid = fraction
            Output.progress(fraction * 0.98)
          }
        }
        if !input.append(sample) {
          input.markAsFinished()
          done.signal()
          return
        }
      }
    }
    done.wait()
  }

  /** Up to a tenth of a second of silence in `model`'s format, starting
   *  where it ends; nil once `until` is reached. */
  private static func silence(after model: CMSampleBuffer, until: CMTime) -> CMSampleBuffer? {
    guard let format = CMSampleBufferGetFormatDescription(model),
      let stream = CMAudioFormatDescriptionGetStreamBasicDescription(format)?.pointee,
      stream.mBytesPerFrame > 0, stream.mSampleRate > 0
    else { return nil }
    let start = CMSampleBufferGetPresentationTimeStamp(model) + CMSampleBufferGetDuration(model)
    let left = (until - start).seconds
    guard left > 0.0005 else { return nil }
    let frames = Int(min(left, 0.1) * stream.mSampleRate)
    guard frames > 0 else { return nil }
    let bytes = frames * Int(stream.mBytesPerFrame)
    var block: CMBlockBuffer?
    guard
      CMBlockBufferCreateWithMemoryBlock(
        allocator: kCFAllocatorDefault, memoryBlock: nil, blockLength: bytes,
        blockAllocator: kCFAllocatorDefault, customBlockSource: nil, offsetToData: 0,
        dataLength: bytes, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block)
        == kCMBlockBufferNoErr, let block,
      CMBlockBufferFillDataBytes(with: 0, blockBuffer: block, offsetIntoDestination: 0, dataLength: bytes)
        == kCMBlockBufferNoErr
    else { return nil }
    var sample: CMSampleBuffer?
    let made = CMAudioSampleBufferCreateReadyWithPacketDescriptions(
      allocator: kCFAllocatorDefault, dataBuffer: block, formatDescription: format,
      sampleCount: frames, presentationTimeStamp: CMTime(seconds: start.seconds, preferredTimescale: Int32(stream.mSampleRate)),
      packetDescriptions: nil, sampleBufferOut: &sample)
    return made == noErr ? sample : nil
  }

  private static func fileType(of url: URL) -> AVFileType {
    switch url.pathExtension.lowercased() {
    case "mov": return .mov
    case "m4v": return .m4v
    default: return .mp4
    }
  }

  // MARK: Measuring and taking out the sound

  /** What a sound or video is: its length, its picture as shown, and
   *  whether it has sound. */
  static func probe(_ request: [String: Any]) async throws -> [String: Any] {
    guard let path = request["file"] as? String else {
      throw HelperFailure(.failed, "Offlane's helper wasn't told which file.")
    }
    let asset = AVURLAsset(url: URL(fileURLWithPath: path))
    guard let length = try? await asset.load(.duration), length.isNumeric,
      let tracks = try? await asset.load(.tracks), !tracks.isEmpty
    else { throw HelperFailure(.unreadable, "macOS can't read this file.") }
    var video: Any = NSNull()
    if let picture = try? await asset.loadTracks(withMediaType: .video).first {
      let size = try await picture.load(.naturalSize)
      let turn = try await picture.load(.preferredTransform)
      let shown = CGRect(origin: .zero, size: size).applying(turn)
      let width = Int(abs(shown.width).rounded())
      let height = Int(abs(shown.height).rounded())
      if width > 0, height > 0 { video = ["width": width, "height": height] }
    }
    let sound = (try? await asset.loadTracks(withMediaType: .audio).first) != nil
    return ["seconds": max(length.seconds, 0), "video": video, "audio": sound]
  }

  /** The file's sound as 16 kHz mono 16-bit WAV, as speech recognition
   *  takes it. */
  static func extractAudio(_ request: [String: Any]) async throws -> [String: Any] {
    guard let path = request["media"] as? String, let outPath = request["out"] as? String else {
      throw HelperFailure(.failed, "Offlane's helper wasn't told which files to use.")
    }
    let asset = AVURLAsset(url: URL(fileURLWithPath: path))
    guard let sound = try? await asset.loadTracks(withMediaType: .audio).first else {
      throw HelperFailure(.unreadable, "This file has no sound macOS can read.")
    }
    let length = try await asset.load(.duration)
    let pcm: [String: Any] = [
      AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16000, AVNumberOfChannelsKey: 1,
      AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false,
      AVLinearPCMIsNonInterleaved: false,
    ]
    let reader: AVAssetReader
    let writer: AVAssetWriter
    do {
      reader = try AVAssetReader(asset: asset)
      writer = try AVAssetWriter(outputURL: URL(fileURLWithPath: outPath), fileType: .wav)
    } catch {
      throw HelperFailure(.failed, "The sound couldn't be taken out of this file.")
    }
    let output = AVAssetReaderTrackOutput(track: sound, outputSettings: pcm)
    let input = AVAssetWriterInput(mediaType: .audio, outputSettings: pcm)
    input.expectsMediaDataInRealTime = false
    reader.add(output)
    writer.add(input)
    guard reader.startReading(), writer.startWriting() else {
      throw HelperFailure(.failed, "The sound couldn't be taken out of this file.")
    }
    writer.startSession(atSourceTime: .zero)
    let total = max(length.seconds, 0.001)
    await withTaskGroup(of: Void.self) { group in
      group.addTask { pump(output, into: input, label: "sound", total: total) }
    }
    if reader.status == .failed {
      writer.cancelWriting()
      throw HelperFailure(.failed, "The sound couldn't be read through.")
    }
    await writer.finishWriting()
    guard writer.status == .completed else {
      throw HelperFailure(.failed, "The sound couldn't be written.")
    }
    Output.progress(1)
    return ["seconds": max(length.seconds, 0)]
  }

  // MARK: Burn In Subtitles

  static func burnSubtitles(_ request: [String: Any]) async throws -> [String: Any] {
    guard let videoPath = request["video"] as? String,
      let subtitlePath = request["subtitles"] as? String,
      let outPath = request["out"] as? String
    else { throw HelperFailure(.failed, "Offlane's helper wasn't told which files to use.") }
    let size = min(max(request["size"] as? Double ?? 0.055, 0.02), 0.12)

    guard let data = FileManager.default.contents(atPath: subtitlePath),
      let text = String(data: data, encoding: .utf8)
        ?? String(data: data, encoding: .utf16)
        ?? String(data: data, encoding: .windowsCP1252)
    else { throw HelperFailure(.unreadable, "This subtitle file can't be read.") }
    let cues = Subtitles.parse(text)
    guard !cues.isEmpty else {
      throw HelperFailure(.unreadable, "This subtitle file has no subtitles macOS can read.")
    }

    let asset = AVURLAsset(url: URL(fileURLWithPath: videoPath))
    guard (try? await asset.loadTracks(withMediaType: .video).first) != nil else {
      throw HelperFailure(.unreadable, "macOS can't read this video.")
    }
    let length = try await asset.load(.duration)
    // The size the picture is shown at, turned as the video says.
    guard let track = try? await asset.loadTracks(withMediaType: .video).first else {
      throw HelperFailure(.unreadable, "macOS can't read this video.")
    }
    let natural = try await track.load(.naturalSize)
    let turn = try await track.load(.preferredTransform)
    let shown = CGRect(origin: .zero, size: natural).applying(turn)
    let frame = CGRect(x: 0, y: 0, width: abs(shown.width), height: abs(shown.height))
    guard frame.width > 0, frame.height > 0 else {
      throw HelperFailure(.unreadable, "macOS can't read this video.")
    }
    // Each cue drawn once, as a picture of its words, laid over the frames
    // it is shown on. Core Image needs no window, as a command-line helper
    // has none.
    let fontSize = frame.height * size
    let drawn: [(cue: Subtitles.Cue, words: CIImage)] = cues.compactMap { cue in
      guard cue.start < length.seconds, let words = picture(of: cue.text, in: frame, fontSize: fontSize)
      else { return nil }
      return (cue, words)
    }
    let composition = AVMutableVideoComposition(asset: asset) { request in
      let time = request.compositionTime.seconds
      var image = request.sourceImage.clampedToExtent()
      if let shownNow = drawn.first(where: { time >= $0.cue.start && time < $0.cue.end }) {
        image = shownNow.words.composited(over: image)
      }
      request.finish(with: image.cropped(to: request.sourceImage.extent), context: nil)
    }

    guard
      let session = AVAssetExportSession(asset: asset, presetName: AVAssetExportPresetHighestQuality)
    else { throw HelperFailure(.failed, "The video couldn't be made.") }
    session.videoComposition = composition
    session.outputURL = URL(fileURLWithPath: outPath)
    session.outputFileType = .mp4
    session.shouldOptimizeForNetworkUse = true

    let watching = Task {
      while !Task.isCancelled {
        Output.progress(Double(session.progress) * 0.98)
        try? await Task.sleep(nanoseconds: 300_000_000)
      }
    }
    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
      session.exportAsynchronously { done.resume() }
    }
    watching.cancel()
    guard session.status == .completed else {
      throw HelperFailure(.failed, "The video couldn't be made.")
    }
    Output.progress(1)
    return ["seconds": length.seconds]
  }

  /** A cue's words as a picture the size of the frame: white, outlined in
   *  black with a soft shadow, centred near its foot, wrapped to 90% of its
   *  width, clear everywhere else. */
  private static func picture(of text: String, in frame: CGRect, fontSize: CGFloat) -> CIImage? {
    let width = Int(frame.width)
    let height = Int(frame.height)
    guard
      let space = CGColorSpace(name: CGColorSpace.sRGB),
      let context = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
        space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { return nil }
    let font = NSFont.systemFont(ofSize: fontSize, weight: .semibold)
    let shadow = NSShadow()
    shadow.shadowColor = NSColor.black.withAlphaComponent(0.8)
    shadow.shadowBlurRadius = fontSize * 0.12
    shadow.shadowOffset = .zero
    let style = NSMutableParagraphStyle()
    style.alignment = .center
    style.lineBreakMode = .byWordWrapping
    let attributes: [NSAttributedString.Key: Any] = [
      .font: font, .foregroundColor: NSColor.white, .paragraphStyle: style, .shadow: shadow,
    ]
    let box = CGRect(
      x: frame.width * 0.05, y: frame.height * 0.06, width: frame.width * 0.9,
      height: fontSize * 2.8)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
    // The outline first, then the letters over it, so the edge never eats
    // into them.
    var outline = attributes
    outline[.foregroundColor] = NSColor.black
    outline[.strokeColor] = NSColor.black
    outline[.strokeWidth] = 8.0
    let measured = NSAttributedString(string: text, attributes: attributes)
      .boundingRect(with: box.size, options: [.usesLineFragmentOrigin])
    // Kept to the foot: the text's top sits as low as its lines allow.
    let drawBox = CGRect(x: box.minX, y: box.minY, width: box.width, height: ceil(measured.height))
    NSAttributedString(string: text, attributes: outline).draw(
      with: drawBox, options: [.usesLineFragmentOrigin])
    NSAttributedString(string: text, attributes: attributes).draw(
      with: drawBox, options: [.usesLineFragmentOrigin])
    NSGraphicsContext.restoreGraphicsState()
    guard let made = context.makeImage() else { return nil }
    return CIImage(cgImage: made)
  }
}

/** SRT and VTT cues: times and words, tags taken out. */
enum Subtitles {
  struct Cue {
    let start: Double
    let end: Double
    let text: String
  }

  static func parse(_ text: String) -> [Cue] {
    let lines = text.replacingOccurrences(of: "\r\n", with: "\n")
      .replacingOccurrences(of: "\r", with: "\n").components(separatedBy: "\n")
    var cues: [Cue] = []
    var index = 0
    while index < lines.count {
      let line = lines[index]
      if line.contains("-->"), let times = times(line) {
        var words: [String] = []
        index += 1
        while index < lines.count, !lines[index].trimmingCharacters(in: .whitespaces).isEmpty {
          words.append(clean(lines[index]))
          index += 1
        }
        let joined = words.filter { !$0.isEmpty }.joined(separator: "\n")
        if !joined.isEmpty, times.1 > times.0 {
          cues.append(Cue(start: times.0, end: times.1, text: joined))
        }
      } else {
        index += 1
      }
    }
    return cues
  }

  private static func times(_ line: String) -> (Double, Double)? {
    let parts = line.components(separatedBy: "-->")
    guard parts.count == 2, let start = seconds(parts[0]),
      let end = seconds(parts[1].split(separator: " ", omittingEmptySubsequences: true).first.map(String.init) ?? "")
    else { return nil }
    return (start, end)
  }

  /** "00:01:02,500", "01:02.500" or "1:02:03.4" in seconds. */
  private static func seconds(_ raw: String) -> Double? {
    let text = raw.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ",", with: ".")
    let fields = text.split(separator: ":").map(String.init)
    guard (2...3).contains(fields.count) else { return nil }
    var total = 0.0
    for field in fields {
      guard let value = Double(field), value >= 0 else { return nil }
      total = total * 60 + value
    }
    return total
  }

  /** Words without <i>, <b>, <font …> or {\an8}-style marks. */
  private static func clean(_ line: String) -> String {
    var out = line.replacingOccurrences(of: "<[^>]*>", with: "", options: .regularExpression)
    out = out.replacingOccurrences(of: "\\{[^}]*\\}", with: "", options: .regularExpression)
    return out.trimmingCharacters(in: .whitespaces)
  }
}
