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
    case "read-codes":
      return try VisionCommands.readCodes(request)
    case "voices":
      return VoiceCommands.voices(request)
    case "speak":
      return try await VoiceCommands.speak(request)
    case "make-qr":
      return try VisionCommands.makeQR(request)
    case "lift-subject":
      return try VisionCommands.liftSubject(request)
    case "probe-media":
      return try await MediaCommands.probe(request)
    case "extract-audio":
      return try await MediaCommands.extractAudio(request)
    case "replace-audio":
      return try await MediaCommands.replaceAudio(request)
    case "burn-subtitles":
      return try await MediaCommands.burnSubtitles(request)
    case "transcribe":
      return try await SpeechCommands.transcribe(request)
    case "speech-language":
      return try await SpeechCommands.language(request)
    case "translate":
      return try await LanguageCommands.translate(request)
    case "translation-language":
      return try await LanguageCommands.translationLanguage(request)
    case "generate":
      return try await LanguageCommands.generate(request)
    case "count-tokens":
      return try await LanguageCommands.countTokens(request)
    case "audio-devices":
      return try AudioCommands.devices(request)
    case "audio-set":
      return try AudioCommands.set(request)
    case "watch-audio":
      return try await AudioCommands.watch(request)
    case "microphone-access":
      return try await MicrophoneCommands.access(request)
    case "microphone-in-use":
      return MicrophoneCommands.inUse(request)
    case "capture-microphone":
      return try await MicrophoneCommands.capture(request)
    case "permission-probe":
      return try await PermissionCommands.probe(request)
    case "travel-time":
      return try await TravelCommands.travelTime(request)
    case "capture-pick":
      return try await CaptureCommands.pick(request)
    case "capture-take":
      return try await CaptureCommands.take(request)
    case "capture-scroll":
      return try await ScrollCaptureCommands.run(request)
    case "record-screen":
      return try await RecordingCommands.record(request)
    case "join-recording":
      return try await RecordingCommands.join(request)
    case "calendar-access":
      return try await CalendarCommands.access(request)
    case "calendar-list":
      return try await CalendarCommands.list(request)
    case "calendar-events":
      return try await CalendarCommands.events(request)
    case "calendar-add":
      return try await CalendarCommands.add(request)
    case "calendar-remove":
      return try await CalendarCommands.remove(request)
    case "reminder-access":
      return try await ReminderCommands.access(request)
    case "reminder-lists":
      return try await ReminderCommands.lists(request)
    case "reminder-add":
      return try await ReminderCommands.add(request)
    case "reminder-remove":
      return try await ReminderCommands.remove(request)
    case "reminder-day":
      return try await ReminderCommands.day(request)
    case "reminder-done":
      return try await ReminderCommands.done(request)
    case "reminder-move":
      return try await ReminderCommands.move(request)
    default:
      throw HelperFailure(.failed, "Offlane's helper doesn't know what that is.")
    }
  }
}
