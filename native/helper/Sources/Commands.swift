// SPDX-License-Identifier: GPL-3.0-or-later
// Which command does what. Each newer framework is reached only behind its
// own availability check, so the helper starts on every macOS the app does.

import Foundation

enum Commands {
  static func run(_ command: String, _ request: [String: Any]) async throws -> [String: Any] {
    switch command {
    case "capabilities":
      return await Capabilities.current()
    case "recognize-text":
      return try VisionCommands.recognizeText(request)
    case "lift-subject":
      return try VisionCommands.liftSubject(request)
    case "replace-audio":
      return try await MediaCommands.replaceAudio(request)
    case "burn-subtitles":
      return try await MediaCommands.burnSubtitles(request)
    case "transcribe":
      return try await SpeechCommands.transcribe(request)
    case "speech-language":
      return try await SpeechCommands.language(request)
    case "translate", "translation-language", "generate", "count-tokens":
      throw HelperFailure(.failed, "This version of Offlane can't do that yet.")
    default:
      throw HelperFailure(.failed, "Offlane's helper doesn't know what that is.")
    }
  }
}
