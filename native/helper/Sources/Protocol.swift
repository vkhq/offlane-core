// SPDX-License-Identifier: GPL-3.0-or-later
// The lines the helper writes, and the errors it can end with, as
// shared/helper/protocol.ts names them.

import Foundation

enum ErrorCode: String {
  case unsupportedOS = "unsupported-os"
  case notEnabled = "not-enabled"
  case notEligible = "not-eligible"
  case modelNotReady = "model-not-ready"
  case languageMissing = "language-missing"
  case languageUnsupported = "language-unsupported"
  case unreadable
  case refusedByModel = "refused-by-model"
  case tooLong = "too-long"
  case cancelled
  case failed
}

/** A failure with words meant for the person. */
struct HelperFailure: Error {
  let code: ErrorCode
  let message: String
  init(_ code: ErrorCode, _ message: String) {
    self.code = code
    self.message = message
  }
}

enum Output {
  /** Writes one JSON line and flushes it, so main reads it at once. */
  static func write(_ object: [String: Any]) {
    guard
      let data = try? JSONSerialization.data(
        withJSONObject: object, options: [.withoutEscapingSlashes]),
      var line = String(data: data, encoding: .utf8)
    else { return }
    line.append("\n")
    FileHandle.standardOutput.write(line.data(using: .utf8)!)
  }

  static func progress(_ fraction: Double?) {
    write(["type": "progress", "fraction": fraction.map { min(max($0, 0), 1) } ?? NSNull()])
  }

  static func segment(start: Double, end: Double, text: String, words: [[String: Any]]? = nil) {
    var line: [String: Any] = ["type": "segment", "start": start, "end": end, "text": text]
    if let words { line["words"] = words }
    write(line)
  }

  static func result(_ value: [String: Any]) {
    write(["type": "result", "value": value])
  }

  static func error(_ code: ErrorCode, _ message: String) {
    write(["type": "error", "code": code.rawValue, "message": message])
  }
}
