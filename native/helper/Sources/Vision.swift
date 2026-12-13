// SPDX-License-Identifier: GPL-3.0-or-later
// `recognize-text`, `read-codes` and `lift-subject`, with macOS's Vision,
// and `make-qr`, with Core Image. Words for the
// person never name a path: main knows which file it asked about.

import CoreImage
import CoreImage.CIFilterBuiltins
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

  /** The QR codes and barcodes in a picture, and what each says. A code
   *  that holds only bytes, not text, isn't listed; one found twice (Vision
   *  can report a code once per symbology it tries) is listed once. */
  static func readCodes(_ request: [String: Any]) throws -> [String: Any] {
    guard let image = request["image"] as? String else {
      throw HelperFailure(.failed, "Offlane's helper wasn't told which picture to read.")
    }
    let url = URL(fileURLWithPath: image)
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
      CGImageSourceGetCount(source) > 0
    else { throw HelperFailure(.unreadable, "This picture can't be read.") }
    Output.progress(nil)
    let detect = VNDetectBarcodesRequest()
    do {
      try VNImageRequestHandler(url: url).perform([detect])
    } catch {
      FileHandle.standardError.write("read-codes: \(error)\n".data(using: .utf8)!)
      throw HelperFailure(.failed, "macOS couldn't look for codes in this picture. Try again.")
    }
    var codes: [[String: Any]] = []
    var seen = Set<String>()
    for observation in detect.results ?? [] {
      guard let text = observation.payloadStringValue, !text.isEmpty else { continue }
      let type = codeType(observation.symbology)
      guard seen.insert(type + "\u{0}" + text).inserted else { continue }
      let box = observation.boundingBox
      let x = clamp(box.minX)
      let y = clamp(1 - box.maxY)
      codes.append([
        "type": type,
        "text": text,
        "box": [x, y, clamp(box.width, to: 1 - x), clamp(box.height, to: 1 - y)],
      ])
      if codes.count == 100 { break }
    }
    Output.progress(1)
    return ["codes": codes]
  }

  /** A symbology as main names it: the square codes by name, and every
   *  barcode in a line as one kind. */
  private static func codeType(_ symbology: VNBarcodeSymbology) -> String {
    switch symbology {
    case .qr, .microQR: return "qr"
    case .aztec: return "aztec"
    case .dataMatrix: return "data-matrix"
    case .pdf417, .microPDF417: return "pdf417"
    default: return "barcode"
    }
  }

  /** A QR code of some text, drawn about 1,000 pixels a side with whole
   *  pixels to each module, black on white, with the quiet border of four
   *  modules a reader needs. */
  static func makeQR(_ request: [String: Any]) throws -> [String: Any] {
    guard let text = request["text"] as? String, !text.isEmpty else {
      throw HelperFailure(.failed, "Offlane's helper wasn't told what the code says.")
    }
    let filter = CIFilter.qrCodeGenerator()
    filter.message = Data(text.utf8)
    filter.correctionLevel = "M"
    guard let code = filter.outputImage, code.extent.width > 0 else {
      throw HelperFailure(.tooLong, "This is too long for a QR code.")
    }
    let modules = Int(code.extent.width.rounded())
    let scale = CGFloat(max(1, 1000 / (modules + 8)))
    let quiet = 4 * scale
    let drawn = code.samplingNearest()
      .transformed(by: CGAffineTransform(scaleX: scale, y: scale))
      .transformed(by: CGAffineTransform(translationX: quiet, y: quiet))
    let side = code.extent.width * scale + 2 * quiet
    let frame = CGRect(x: 0, y: 0, width: side, height: side)
    let picture = drawn.composited(over: CIImage(color: .white).cropped(to: frame))
    guard let space = CGColorSpace(name: CGColorSpace.sRGB),
      let png = CIContext().pngRepresentation(of: picture, format: .RGBA8, colorSpace: space)
    else {
      throw HelperFailure(.failed, "The QR code couldn't be drawn.")
    }
    return ["png": png.base64EncodedString(), "size": Int(side.rounded())]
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
