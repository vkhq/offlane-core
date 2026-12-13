// SPDX-License-Identifier: GPL-3.0-or-later
// `transcribe` and `speech-language`, with macOS's own speech recognition
// (SpeechAnalyzer, macOS 26). A language is downloaded from Apple only when
// `speech-language` is asked to install it; transcribing never fetches one.

import AVFoundation
import Foundation
import Speech

enum SpeechCommands {
  /** Whether a language is on this Mac, can be fetched, or can't be had;
   *  with `install`, fetches it first. */
  static func language(_ request: [String: Any]) async throws -> [String: Any] {
    guard let tag = request["language"] as? String else {
      throw HelperFailure(.failed, "Offlane's helper wasn't told which language.")
    }
    let install = request["install"] as? Bool ?? false
    guard #available(macOS 26.0, *) else {
      throw HelperFailure(.unsupportedOS, "Transcribing needs macOS 26 or later.")
    }
    guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: tag))
    else { return ["status": "unsupported"] }
    if await isInstalled(locale) { return ["status": "installed"] }
    guard install else { return ["status": "downloadable"] }

    let transcriber = SpeechTranscriber(locale: locale, preset: .transcription)
    do {
      if let fetch = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
        let watching = Task {
          while !Task.isCancelled {
            Output.progress(fetch.progress.fractionCompleted)
            try? await Task.sleep(nanoseconds: 500_000_000)
          }
        }
        defer { watching.cancel() }
        try await fetch.downloadAndInstall()
      }
    } catch {
      throw HelperFailure(.failed, "The language couldn't be downloaded from Apple. Try again.")
    }
    return ["status": await isInstalled(locale) ? "installed" : "downloadable"]
  }

  @available(macOS 26.0, *)
  private static func isInstalled(_ locale: Locale) async -> Bool {
    let wanted = locale.identifier(.bcp47)
    return await SpeechTranscriber.installedLocales.contains { $0.identifier(.bcp47) == wanted }
  }

  /** Each word of a result with its times, from the time range macOS
   *  puts on each run of its text. Runs without one, or with nothing but
   *  spaces, are passed over; the core joins punctuation to its word. */
  @available(macOS 26.0, *)
  private static func words(_ text: AttributedString) -> [[String: Any]] {
    var words: [[String: Any]] = []
    for run in text.runs {
      guard let range = run.audioTimeRange else { continue }
      let word = String(text[run.range].characters)
        .trimmingCharacters(in: .whitespacesAndNewlines)
      let start = range.start.seconds
      let end = range.end.seconds
      guard !word.isEmpty, start.isFinite, end.isFinite else { continue }
      words.append(["text": word, "start": max(start, 0), "end": max(end, start, 0)])
    }
    return words
  }

  /** The words in a sound file, as timed segments, said as they are found;
   *  with `words`, each segment's words and their times too. */
  static func transcribe(_ request: [String: Any]) async throws -> [String: Any] {
    guard let path = request["audio"] as? String, let tag = request["language"] as? String else {
      throw HelperFailure(.failed, "Offlane's helper wasn't told what to transcribe.")
    }
    let wantWords = request["words"] as? Bool ?? false
    guard #available(macOS 26.0, *) else {
      throw HelperFailure(.unsupportedOS, "Transcribing needs macOS 26 or later.")
    }
    guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: tag))
    else {
      throw HelperFailure(.languageUnsupported, "macOS can't transcribe this language.")
    }
    guard await isInstalled(locale) else {
      throw HelperFailure(.languageMissing, "This language isn't on this Mac yet.")
    }
    let file: AVAudioFile
    do {
      file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
    } catch {
      throw HelperFailure(.unreadable, "macOS can't read this sound.")
    }
    let seconds = Double(file.length) / max(file.processingFormat.sampleRate, 1)

    let transcriber = SpeechTranscriber(
      locale: locale, transcriptionOptions: [], reportingOptions: [],
      attributeOptions: [.audioTimeRange])
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    // Words and names the person said it is likely to hold, so they are
    // heard as the person spells them. Without them it still transcribes.
    let vocabulary = (request["vocabulary"] as? [String] ?? []).filter { !$0.isEmpty }
    if !vocabulary.isEmpty {
      let context = AnalysisContext()
      context.contextualStrings[.general] = vocabulary
      try? await analyzer.setContext(context)
    }
    Output.progress(0)
    // Each finished stretch of speech is said at once, with its times.
    let reading = Task {
      for try await result in transcriber.results {
        let text = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
        let start = max(result.range.start.seconds, 0)
        let end = max(result.range.end.seconds, start)
        if !text.isEmpty, start.isFinite, end.isFinite {
          Output.segment(
            start: start, end: end, text: text,
            words: wantWords ? SpeechCommands.words(result.text) : nil)
        }
        if seconds > 0, end.isFinite { Output.progress(min(end / seconds, 0.99)) }
      }
    }
    do {
      if let last = try await analyzer.analyzeSequence(from: file) {
        try await analyzer.finalizeAndFinish(through: last)
      } else {
        await analyzer.cancelAndFinishNow()
      }
      try await reading.value
    } catch {
      reading.cancel()
      throw HelperFailure(.failed, "macOS couldn't transcribe this sound.")
    }
    Output.progress(1)
    return ["language": locale.identifier(.bcp47), "seconds": seconds]
  }
}
