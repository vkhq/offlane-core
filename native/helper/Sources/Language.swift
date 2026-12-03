// SPDX-License-Identifier: GPL-3.0-or-later
// `translate`, `translation-language`, `generate` and `count-tokens`: macOS's
// own translation, and Apple's on-device language model. Only the model on
// this Mac is ever used, never a server.

import Foundation
import NaturalLanguage
import Translation

#if canImport(FoundationModels)
  import FoundationModels
#endif

enum LanguageCommands {
  // MARK: Translation

  /** Whether a pair of languages is on this Mac, can be added, or can't be
   *  had. Adding one needs System Settings: a program with no window can't
   *  show macOS's own download sheet, so `install` only asks. */
  static func translationLanguage(_ request: [String: Any]) async throws -> [String: Any] {
    guard let from = request["from"] as? String, let to = request["to"] as? String else {
      throw HelperFailure(.failed, "Offlane's helper wasn't told which languages.")
    }
    guard #available(macOS 26.4, *) else {
      throw HelperFailure(.unsupportedOS, "Translating needs macOS 26.4 or later.")
    }
    return ["status": await status(from: Locale.Language(identifier: from), to: Locale.Language(identifier: to))]
  }

  @available(macOS 26.4, *)
  private static func status(from: Locale.Language, to: Locale.Language) async -> String {
    switch await LanguageAvailability().status(from: from, to: to) {
    case .installed: return "installed"
    case .supported: return "downloadable"
    default: return "unsupported"
    }
  }

  /** Each text in the target language, in the same order. */
  static func translate(_ request: [String: Any]) async throws -> [String: Any] {
    guard let to = request["to"] as? String, let texts = request["texts"] as? [String] else {
      throw HelperFailure(.failed, "Offlane's helper wasn't told what to translate.")
    }
    guard #available(macOS 26.4, *) else {
      throw HelperFailure(.unsupportedOS, "Translating needs macOS 26.4 or later.")
    }
    let target = Locale.Language(identifier: to)
    let source: Locale.Language
    if let from = request["from"] as? String {
      source = Locale.Language(identifier: from)
    } else {
      let recognizer = NLLanguageRecognizer()
      recognizer.processString(texts.joined(separator: "\n").prefix(20_000).description)
      guard let found = recognizer.dominantLanguage, found != .undetermined else {
        throw HelperFailure(.languageUnsupported, "The language of this text couldn't be told. Choose it under From.")
      }
      source = Locale.Language(identifier: found.rawValue)
    }
    switch await status(from: source, to: target) {
    case "installed": break
    case "downloadable":
      throw HelperFailure(.languageMissing, "These languages aren't on this Mac yet.")
    default:
      throw HelperFailure(.languageUnsupported, "macOS can't translate between these languages.")
    }

    let session = TranslationSession(installedSource: source, target: target)
    var out = texts
    // Empty texts stay empty; the rest go in batches, so progress moves.
    let wanted = texts.indices.filter { !texts[$0].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    var done = 0
    for batch in stride(from: 0, to: wanted.count, by: 20) {
      let indices = Array(wanted[batch..<min(batch + 20, wanted.count)])
      let requests = indices.map {
        TranslationSession.Request(sourceText: texts[$0], clientIdentifier: String($0))
      }
      // macOS's translation can fail its first request while it starts
      // up: tried once more, a moment later, before saying so.
      var answers: [TranslationSession.Response]? = nil
      for attempt in 0..<2 where answers == nil {
        do {
          answers = try await session.translations(from: requests)
        } catch {
          FileHandle.standardError.write("translate: \(error)\n".data(using: .utf8)!)
          if attempt == 0 { try? await Task.sleep(nanoseconds: 1_500_000_000) }
        }
      }
      guard let answers else {
        throw HelperFailure(.failed, "macOS couldn't translate this right now. Try again in a few minutes.")
      }
      for answer in answers {
        if let id = answer.clientIdentifier, let index = Int(id), out.indices.contains(index) {
          out[index] = answer.targetText
        }
      }
      done += indices.count
      Output.progress(Double(done) / Double(max(wanted.count, 1)))
    }
    return ["from": source.minimalIdentifier, "texts": out]
  }

  // MARK: The on-device model

  /** What Apple's on-device model writes for the instructions and prompt. */
  static func generate(_ request: [String: Any]) async throws -> [String: Any] {
    guard let instructions = request["instructions"] as? String,
      let prompt = request["prompt"] as? String
    else { throw HelperFailure(.failed, "Offlane's helper wasn't told what to write.") }
    let maxTokens = request["maxTokens"] as? Int ?? 500
    let temperature = request["temperature"] as? Double ?? 0.3
    #if canImport(FoundationModels)
      if #available(macOS 26.0, *) {
        let model = SystemLanguageModel.default
        switch model.availability {
        case .available: break
        case .unavailable(.appleIntelligenceNotEnabled):
          throw HelperFailure(.notEnabled, "Apple Intelligence is turned off.")
        case .unavailable(.deviceNotEligible):
          throw HelperFailure(.notEligible, "This Mac can't run Apple Intelligence.")
        default:
          throw HelperFailure(.modelNotReady, "Apple Intelligence is still getting ready on this Mac.")
        }
        Output.progress(nil)
        let session = LanguageModelSession(model: model, instructions: instructions)
        let options = GenerationOptions(temperature: temperature, maximumResponseTokens: maxTokens)
        do {
          let answer = try await session.respond(to: prompt, options: options)
          Output.progress(1)
          return ["text": answer.content]
        } catch let error as LanguageModelSession.GenerationError {
          switch error {
          case .exceededContextWindowSize:
            throw HelperFailure(.tooLong, "This is too long for the model to read at once.")
          case .guardrailViolation, .refusal:
            throw HelperFailure(.refusedByModel, "The model wouldn't write about this text.")
          case .unsupportedLanguageOrLocale:
            throw HelperFailure(
              .languageUnsupported, "Apple Intelligence can't write in this text's language.")
          case .assetsUnavailable, .rateLimited, .concurrentRequests:
            // The model's own files or turn aren't there just now.
            FileHandle.standardError.write("generate: \(error)\n".data(using: .utf8)!)
            throw HelperFailure(
              .modelNotReady,
              "Apple Intelligence isn't ready on this Mac right now. Try again in a few minutes.")
          default:
            FileHandle.standardError.write("generate: \(error)\n".data(using: .utf8)!)
            throw HelperFailure(.failed, "The model couldn't write this.")
          }
        } catch {
          // Not about what was asked: macOS's model itself wasn't there to
          // answer (it is being updated, or its files can't be read just
          // now). Said as not ready, so the person tries again later.
          FileHandle.standardError.write("generate: \(error)\n".data(using: .utf8)!)
          throw HelperFailure(
            .modelNotReady,
            "Apple Intelligence isn't ready on this Mac right now. Try again in a few minutes.")
        }
      }
    #endif
    throw HelperFailure(.unsupportedOS, "This needs macOS 26 or later.")
  }

  /** How many of the model's tokens a text takes: counted by macOS where it
   *  can, else estimated from its length. */
  static func countTokens(_ request: [String: Any]) async throws -> [String: Any] {
    guard let text = request["text"] as? String else {
      throw HelperFailure(.failed, "Offlane's helper wasn't told what to count.")
    }
    let estimate = Int((Double(text.count) / 3.5).rounded(.up))
    #if canImport(FoundationModels)
      if #available(macOS 26.4, *) {
        let model = SystemLanguageModel.default
        if case .available = model.availability,
          let counted = try? await model.tokenCount(for: text), counted >= 0
        {
          return ["tokens": counted]
        }
      }
    #endif
    return ["tokens": estimate]
  }
}
