// SPDX-License-Identifier: GPL-3.0-or-later
// `voices` and `speak`: the Mac's own voices, with AVSpeechSynthesizer.
// `speak` is a watch: it reads its text aloud, writes a line as each word
// starts and one once all of it has been spoken, and ends at once when
// main closes its stdin, so a core that stops never leaves a voice talking.

import AVFoundation
import Foundation

enum VoiceCommands {
  /** The voices that can read aloud, novelty voices left out. */
  static func voices(_ request: [String: Any]) -> [String: Any] {
    var voices: [[String: Any]] = []
    for voice in AVSpeechSynthesisVoice.speechVoices() {
      if #available(macOS 14.0, *), voice.voiceTraits.contains(.isNoveltyVoice) { continue }
      let quality: String
      switch voice.quality {
      case .premium: quality = "premium"
      case .enhanced: quality = "enhanced"
      default: quality = "default"
      }
      voices.append([
        "id": voice.identifier,
        "name": voice.name,
        "language": voice.language,
        "quality": quality,
      ])
      if voices.count == 2000 { break }
    }
    return ["voices": voices]
  }

  /** Reads the text aloud until it is all spoken, or main closes stdin. */
  static func speak(_ request: [String: Any]) async throws -> [String: Any] {
    guard let text = request["text"] as? String, !text.isEmpty else {
      throw HelperFailure(.failed, "Offlane's helper wasn't told what to read.")
    }
    let utterance = AVSpeechUtterance(string: text)
    if let id = request["voice"] as? String {
      guard let voice = AVSpeechSynthesisVoice(identifier: id) else {
        throw HelperFailure(.languageMissing, "That voice isn't on this Mac any more.")
      }
      utterance.voice = voice
    }
    let speed = Float(request["speed"] as? Double ?? 1)
    utterance.rate = min(
      max(AVSpeechUtteranceDefaultSpeechRate * speed, AVSpeechUtteranceMinimumSpeechRate),
      AVSpeechUtteranceMaximumSpeechRate)
    let reader = Reader()
    // Main closes stdin to stop, and so does its going: the voice stops
    // mid-word.
    Thread.detachNewThread {
      while readLine() != nil {}
      exit(0)
    }
    reader.read(utterance)
    while true {
      try? await Task.sleep(nanoseconds: 3_600_000_000_000)
      _ = reader
    }
  }
}

final class Reader: NSObject, AVSpeechSynthesizerDelegate {
  private let synthesizer = AVSpeechSynthesizer()

  func read(_ utterance: AVSpeechUtterance) {
    synthesizer.delegate = self
    synthesizer.speak(utterance)
  }

  func speechSynthesizer(
    _ synthesizer: AVSpeechSynthesizer, willSpeakRangeOfSpeechString range: NSRange,
    utterance: AVSpeechUtterance
  ) {
    Output.write(["type": "speaking", "from": range.location, "length": range.length])
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance)
  {
    Output.write(["type": "spoken"])
    exit(0)
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance)
  {
    exit(0)
  }
}
