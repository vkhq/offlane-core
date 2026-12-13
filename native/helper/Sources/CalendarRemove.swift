// SPDX-License-Identifier: GPL-3.0-or-later
// Takes back an event Quick Add added, for Undo, by the id EventKit gave it
// as it was added. Never asks: where Calendar isn't allowed it ends at once
// with `not-enabled`. Kept apart from the calendar's other commands
// (Calendar.swift), which only read events and add them.

import EventKit
import Foundation

extension CalendarCommands {
  static func remove(_ request: [String: Any]) async throws -> [String: Any] {
    guard let id = request["id"] as? String, !id.isEmpty else {
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }
    // Finding the event again needs more than adding-only access.
    guard canRead() else { throw notAllowed() }
    await answerRemove(id: id)
  }

  @MainActor
  static func answerRemove(id: String) -> Never {
    let store = EKEventStore()
    // Only an event: an id that names anything else is taken as gone.
    guard let event = store.calendarItem(withIdentifier: id) as? EKEvent else {
      Output.result(["removed": false])
      exit(0)
    }
    do {
      try store.remove(event, span: .thisEvent, commit: true)
    } catch {
      Output.error(.failed, "The event couldn't be removed.")
      exit(1)
    }
    Output.result(["removed": true])
    exit(0)
  }
}
