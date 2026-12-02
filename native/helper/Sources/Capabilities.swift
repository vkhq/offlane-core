// SPDX-License-Identifier: GPL-3.0-or-later
// What this Mac can do: the answer to `capabilities`. Nothing here asks for
// a permission or downloads anything.

import Foundation
import Speech
import Translation
import Vision

#if canImport(FoundationModels)
  import FoundationModels
#endif

enum Capabilities {
  static func current() async -> [String: Any] {
    let version = ProcessInfo.processInfo.operatingSystemVersion
    let macos = "\(version.majorVersion).\(version.minorVersion).\(version.patchVersion)"
    return [
      "macos": macos,
      "text": text(),
      "subject": ["available": subjectAvailable()],
      "speech": await speech(),
      "translation": await translation(),
      "model": await model(),
    ]
  }

  /** Vision's text recognition, accurate, in every language it reads. */
  static func text() -> [String: Any] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    let languages = (try? request.supportedRecognitionLanguages()) ?? []
    return ["available": !languages.isEmpty, "languages": unique(languages)]
  }

  static func subjectAvailable() -> Bool {
    if #available(macOS 14.0, *) { return true }
    return false
  }

  /** SpeechAnalyzer's transcriber, and the languages already on this Mac. */
  static func speech() async -> [String: Any] {
    if #available(macOS 26.0, *) {
      let supported = await SpeechTranscriber.supportedLocales.map { $0.identifier(.bcp47) }
      let installed = await SpeechTranscriber.installedLocales.map { $0.identifier(.bcp47) }
      return [
        "available": !supported.isEmpty,
        "languages": unique(supported),
        "installed": unique(installed),
      ]
    }
    return ["available": false, "languages": [String](), "installed": [String]()]
  }

  /** Translation without a window needs macOS 26.4. */
  static func translation() async -> [String: Any] {
    if #available(macOS 26.4, *) {
      let languages = await LanguageAvailability().supportedLanguages.map { $0.minimalIdentifier }
      return ["available": !languages.isEmpty, "languages": unique(languages)]
    }
    return ["available": false, "languages": [String]()]
  }

  /** Apple's on-device model, and why it isn't there when it isn't. */
  static func model() async -> [String: Any] {
    #if canImport(FoundationModels)
      if #available(macOS 26.0, *) {
        let model = SystemLanguageModel.default
        switch model.availability {
        case .available:
          // Apple's documented window is 4,096 tokens; newer macOS can say,
          // but has been seen to say 0 before the model is first used.
          var size = 4096
          if #available(macOS 26.4, *), model.contextSize > 0 {
            size = model.contextSize
          }
          return ["availability": "available", "contextSize": size]
        case .unavailable(.appleIntelligenceNotEnabled):
          return ["availability": "not-enabled", "contextSize": NSNull()]
        case .unavailable(.deviceNotEligible):
          return ["availability": "not-eligible", "contextSize": NSNull()]
        case .unavailable(.modelNotReady):
          return ["availability": "not-ready", "contextSize": NSNull()]
        default:
          return ["availability": "not-ready", "contextSize": NSNull()]
        }
      }
    #endif
    return ["availability": "unsupported-os", "contextSize": NSNull()]
  }

  /** The tags in order, each once, only those main will accept. */
  static func unique(_ tags: [String]) -> [String] {
    var seen = Set<String>()
    let shape = try! NSRegularExpression(pattern: "^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,6}$")
    return tags.filter { tag in
      let range = NSRange(tag.startIndex..., in: tag)
      guard shape.firstMatch(in: tag, range: range) != nil else { return false }
      return seen.insert(tag).inserted
    }
  }
}
