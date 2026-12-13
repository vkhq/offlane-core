// SPDX-License-Identifier: GPL-3.0-or-later
// The person's reminders for Today, through EventKit. `reminder-day` reads
// the reminders not done that are due before a moment, late ones too, and
// those ticked off between two moments. `reminder-done` ticks one off, or
// back on for Undo. `reminder-move` changes when one is due, as Move to
// Tomorrow does. None of them asks: where Reminders isn't allowed they end
// at once with `not-enabled`, so nothing brings up macOS's question by
// surprise. Only a reminder's id, list, title and when it is due or was
// done leave the helper; its notes never do.
//
// Each answer is written, and the helper ends, on the main thread, as the
// calendar's commands do (see Calendar.swift).

import EventKit
import Foundation

extension ReminderCommands {
  /** The most reminders one answer holds, and the bytes they may take:
   *  well under the 1 MiB line the core reads. */
  static let dayMost = 500
  static let dayBudget = 900_000

  static func day(_ request: [String: Any]) async throws -> [String: Any] {
    guard let before = request["before"] as? Double, let from = request["doneFrom"] as? Double,
      let to = request["doneTo"] as? Double, to > from, request.count == 3
    else { throw badRequest() }
    guard allowed() else { throw notAllowed() }
    let store = EKEventStore()
    let calendars = store.calendars(for: .reminder)
    let due = await fetch(
      store,
      store.predicateForIncompleteReminders(
        withDueDateStarting: nil, ending: Date(timeIntervalSince1970: before / 1000),
        calendars: calendars))
    let done = await fetch(
      store,
      store.predicateForCompletedReminders(
        withCompletionDateStarting: Date(timeIntervalSince1970: from / 1000),
        ending: Date(timeIntervalSince1970: to / 1000), calendars: calendars))
    await answerDay(store, due: due, done: done)
  }

  static func done(_ request: [String: Any]) async throws -> [String: Any] {
    guard let id = request["id"] as? String, !id.isEmpty, let done = request["done"] as? Bool
    else { throw badRequest() }
    guard allowed() else { throw notAllowed() }
    await answerDone(id: id, done: done)
  }

  static func move(_ request: [String: Any]) async throws -> [String: Any] {
    guard let id = request["id"] as? String, !id.isEmpty,
      let raw = request["due"] as? [String: Any]
    else { throw badRequest() }
    let due = try readDue(raw)
    guard allowed() else { throw notAllowed() }
    await answerMove(id: id, due: due)
  }

  /** The reminders a predicate finds; EventKit answers on a queue of its
   *  own. */
  static func fetch(_ store: EKEventStore, _ predicate: NSPredicate) async -> [EKReminder] {
    await withCheckedContinuation { continuation in
      store.fetchReminders(matching: predicate) { found in
        continuation.resume(returning: found ?? [])
      }
    }
  }

  /** When a reminder is due, as the core reads it: a day, or a moment
   *  where it has a time. */
  static func dueOf(_ reminder: EKReminder) -> Any {
    guard let parts = reminder.dueDateComponents else { return NSNull() }
    if parts.hour != nil, let date = parts.date ?? Calendar.current.date(from: parts) {
      return ["kind": "timed", "at": CalendarCommands.ms(date)] as [String: Any]
    }
    guard let year = parts.year, let month = parts.month, let day = parts.day else {
      return NSNull()
    }
    return ["kind": "day", "day": String(format: "%04d-%02d-%02d", year, month, day)]
      as [String: Any]
  }

  static func describe(_ reminder: EKReminder) -> [String: Any]? {
    guard let list = reminder.calendar else { return nil }
    return [
      "id": CalendarCommands.clip(reminder.calendarItemIdentifier, idMost),
      "list": CalendarCommands.clip(list.calendarIdentifier, idMost),
      "title": CalendarCommands.clip(reminder.title ?? "", titleMost),
      "due": dueOf(reminder),
      "done": reminder.completionDate.map { CalendarCommands.ms($0) } ?? NSNull(),
    ]
  }

  /** `store` is held until everything is read: once it goes, EventKit's
   *  reminders lose their lists. */
  @MainActor
  static func answerDay(_ store: EKEventStore, due: [EKReminder], done: [EKReminder]) -> Never {
    var bytes = 0
    var truncated = false
    func take(_ found: [EKReminder]) -> [[String: Any]] {
      var items: [[String: Any]] = []
      for reminder in found {
        guard let item = describe(reminder) else { continue }
        let size =
          (try? JSONSerialization.data(withJSONObject: item, options: [.withoutEscapingSlashes]))?
          .count ?? 4096
        if items.count >= dayMost || bytes + size > dayBudget / 2 {
          truncated = true
          break
        }
        bytes += size
        items.append(item)
      }
      return items
    }
    let (dueItems, doneItems) = withExtendedLifetime(store) {
      let dueItems = take(due)
      bytes = 0
      return (dueItems, take(done))
    }
    Output.result(["due": dueItems, "done": doneItems, "truncated": truncated])
    exit(0)
  }

  @MainActor
  static func answerDone(id: String, done: Bool) -> Never {
    let store = EKEventStore()
    guard let reminder = store.calendarItem(withIdentifier: id) as? EKReminder else {
      Output.result(["changed": false])
      exit(0)
    }
    reminder.isCompleted = done
    do {
      try store.save(reminder, commit: true)
    } catch {
      Output.error(.failed, "The reminder couldn't be changed.")
      exit(1)
    }
    Output.result(["changed": true])
    exit(0)
  }

  @MainActor
  static func answerMove(id: String, due: Due) -> Never {
    let store = EKEventStore()
    guard let reminder = store.calendarItem(withIdentifier: id) as? EKReminder else {
      Output.result(["changed": false])
      exit(0)
    }
    // An alert at the old time would no longer fit: alerts at a moment go,
    // and one is set at the new time where it has one.
    for alarm in reminder.alarms ?? [] where alarm.absoluteDate != nil {
      reminder.removeAlarm(alarm)
    }
    switch due {
    case .day(let year, let month, let day):
      var parts = DateComponents()
      parts.calendar = Calendar(identifier: .gregorian)
      parts.year = year
      parts.month = month
      parts.day = day
      reminder.dueDateComponents = parts
    case .at(let date):
      let calendar = Calendar.current
      var parts = calendar.dateComponents([.year, .month, .day, .hour, .minute], from: date)
      parts.calendar = calendar
      parts.timeZone = calendar.timeZone
      reminder.dueDateComponents = parts
      reminder.addAlarm(EKAlarm(absoluteDate: date))
    }
    do {
      try store.save(reminder, commit: true)
    } catch {
      Output.error(.failed, "The reminder couldn't be changed.")
      exit(1)
    }
    Output.result(["changed": true])
    exit(0)
  }
}
