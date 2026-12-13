// SPDX-License-Identifier: GPL-3.0-or-later
// offlane-helper: gives Offlane macOS's own text recognition, subject
// lifting, speech, translation, on-device language model, sound devices,
// Maps' travel times and the person's calendars. Started once per request as `offlane-helper <command>`;
// the request is one JSON line on stdin, and the answers are JSON lines on
// stdout (see
// shared/helper/protocol.ts): progress, segments, then one result or one
// error. Main ends it after that, or with SIGTERM to cancel. A watch
// (`watch-audio`) writes a line each time the sound devices change instead,
// until main closes its stdin; a capture (`capture-microphone`) writes what
// the microphone hears the same way, and reading aloud (`speak`) each word
// as it is spoken.
//
// It never uses the network itself but in two ways: macOS fetches its own
// language assets only when a request asks it to install one, and travel
// time asks Apple Maps (Travel.swift).

import Foundation

@main
struct Helper {
  static func main() async {
    let arguments = CommandLine.arguments
    guard arguments.count == 2 else {
      Output.error(.failed, "Offlane's helper was started the wrong way.")
      exit(2)
    }
    let command = arguments[1]
    guard let line = readLine(strippingNewline: true),
      let data = line.data(using: .utf8),
      let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    else {
      Output.error(.failed, "Offlane's helper couldn't read what it was asked.")
      exit(2)
    }
    do {
      let value = try await Commands.run(command, request)
      Output.result(value)
      exit(0)
    } catch let failure as HelperFailure {
      Output.error(failure.code, failure.message)
      exit(1)
    } catch {
      Output.error(.failed, "Something went wrong in Offlane's helper.")
      exit(1)
    }
  }
}
