// SPDX-License-Identifier: GPL-3.0-or-later
// `recognize-text` and `lift-subject`, with macOS's Vision. Words for the
// person never name a path: main knows which file it asked about.

import CoreImage
import Foundation
import ImageIO
import NaturalLanguage
import Vision

enum VisionCommands {
  /** The text of each picture, line by line, with where each line is. */
  static func recognizeText(_ request: [String: Any]) throws -> [String: Any] {
    guard let images = request["images"] as? [String], !images.isEmpty else {
      throw HelperFailure(.failed, "Offlane's helper wasn't told which pictures to read.")
    }
    let languages = request["languages"] as? [String]
    let fast = request["fast"] as? Bool ?? false
    var pages: [[String: Any]] = []
    for (index, image) in images.enumerated() {
      Output.progress(Double(index) / Double(images.count))
      pages.append(try readPage(at: image, languages: languages, fast: fast))
    }
    Output.progress(1)
    return ["pages": pages]
  }

  private static func readPage(at file: String, languages: [String]?, fast: Bool) throws
    -> [String: Any]
  {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = fast ? .fast : .accurate
    request.usesLanguageCorrection = !fast
    if let languages, !languages.isEmpty {
      request.recognitionLanguages = languages
    } else if #available(macOS 13.0, *) {
      request.automaticallyDetectsLanguage = true
    }
    let url = URL(fileURLWithPath: file)
    // A picture that doesn't open is said so; one that does but Vision
    // fails on (a busy Mac, models still loading) is tried once more.
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
      CGImageSourceGetCount(source) > 0
    else { throw HelperFailure(.unreadable, "This picture can't be read.") }
    var done = false
    for _ in 0..<2 where !done {
      do {
        try VNImageRequestHandler(url: url).perform([request])
        done = true
      } catch {
        FileHandle.standardError.write("recognize-text: \(error)\n".data(using: .utf8)!)
      }
    }
    guard done else {
      throw HelperFailure(.failed, "macOS couldn't read the text in this picture. Try again.")
    }
    var lines: [[String: Any]] = []
    var text = ""
    for observation in request.results ?? [] {
      guard let best = observation.topCandidates(1).first else { continue }
      let box = observation.boundingBox
      // Vision measures from the bottom left; main from the top left.
      let x = clamp(box.minX)
      let y = clamp(1 - box.maxY)
      lines.append([
        "text": best.string,
        "box": [x, y, clamp(box.width, to: 1 - x), clamp(box.height, to: 1 - y)],
        "confidence": Double(best.confidence),
      ])
      text += best.string + "\n"
    }
    return ["lines": lines, "language": language(of: text) ?? NSNull()]
  }

  /** The language most of the text is in, if it says enough to tell. */
  private static func language(of text: String) -> String? {
    guard text.count >= 20 else { return nil }
    let recognizer = NLLanguageRecognizer()
    recognizer.processString(text)
    guard let found = recognizer.dominantLanguage, found != .undetermined else { return nil }
    return found.rawValue
  }

  private static func clamp(_ value: CGFloat, to most: CGFloat = 1) -> Double {
    Double(min(max(value, 0), max(most, 0)))
  }

  /** Everything in front cut out, on a clear background, as a PNG. */
  static func liftSubject(_ request: [String: Any]) throws -> [String: Any] {
    guard let image = request["image"] as? String, let out = request["out"] as? String else {
      throw HelperFailure(.failed, "Offlane's helper wasn't told which picture to cut out.")
    }
    let crop = request["crop"] as? Bool ?? false
    guard #available(macOS 14.0, *) else {
      throw HelperFailure(.unsupportedOS, "Removing a background needs macOS 14 or later.")
    }
    Output.progress(nil)
    let handler = VNImageRequestHandler(url: URL(fileURLWithPath: image))
    let mask = VNGenerateForegroundInstanceMaskRequest()
    do {
      try handler.perform([mask])
    } catch {
      throw HelperFailure(.unreadable, "This picture can't be read.")
    }
    guard let found = mask.results?.first, !found.allInstances.isEmpty else {
      let size = pictureSize(image)
      return ["width": size.width, "height": size.height, "subjects": 0]
    }
    let buffer: CVPixelBuffer
    do {
      buffer = try found.generateMaskedImage(
        ofInstances: found.allInstances, from: handler, croppedToInstancesExtent: crop)
    } catch {
      throw HelperFailure(.failed, "The subject couldn't be cut out of this picture.")
    }
    let picture = CIImage(cvPixelBuffer: buffer)
    let context = CIContext()
    guard let space = CGColorSpace(name: CGColorSpace.sRGB) else {
      throw HelperFailure(.failed, "The subject couldn't be cut out of this picture.")
    }
    do {
      try context.writePNGRepresentation(
        of: picture, to: URL(fileURLWithPath: out), format: .RGBA8, colorSpace: space)
    } catch {
      throw HelperFailure(.failed, "The cut-out couldn't be saved.")
    }
    Output.progress(1)
    return [
      "width": CVPixelBufferGetWidth(buffer),
      "height": CVPixelBufferGetHeight(buffer),
      "subjects": found.allInstances.count,
    ]
  }

  private static func pictureSize(_ file: String) -> (width: Int, height: Int) {
    guard let picture = CIImage(contentsOf: URL(fileURLWithPath: file)) else { return (1, 1) }
    return (max(1, Int(picture.extent.width)), max(1, Int(picture.extent.height)))
  }
}
