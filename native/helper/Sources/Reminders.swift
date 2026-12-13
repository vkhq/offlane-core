// SPDX-License-Identifier: GPL-3.0-or-later
// The person's reminders, for Quick Add, through EventKit.
// `reminder-access` says what macOS allows, and asks the person only when
// told to, which the core does only as the person makes their first
// reminder or asks for it. The others never ask: where Reminders isn't
// allowed they end at once with `not-enabled`, so nothing brings up macOS's
// question by surprise. `reminder-lists` names the lists, `reminder-add`
// adds one reminder, and `reminder-remove` takes back one the core added,
// for Undo.
//
// Each answer is written, and the helper ends, on the main thread, as the
// calendar's commands do (see Calendar.swift).

import CoreGraphics
import EventKit
import Foundation

enum ReminderCommands {
  /** The longest a list's id, name and account are sent, as for calendars. */
  static let idMost = CalendarCommands.idMost
  static let titleMost = CalendarCommands.titleMost
  static let listsMost = CalendarCommands.calendarsMost

  static func badRequest() -> HelperFailure {
    HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
  }

  static func access(_ request: [String: Any]) async throws -> [String: Any] {
    guard let ask = request["ask"] as? Bool else { throw badRequest() }
    await answerAccess(ask: ask)
  }

  static func lists(_ request: [String: Any]) async throws -> [String: Any] {
    guard request.isEmpty else { throw badRequest() }
    guard allowed() else { throw notAllowed() }
    await answerLists()
  }

  static func add(_ request: [String: Any]) async throws -> [String: Any] {
    guard let title = request["title"] as? String, !title.isEmpty else { throw badRequest() }
    let notes = request["notes"] as? String
    let link = (request["link"] as? String).flatMap { URL(string: $0) }
    let list = request["list"] as? String
    var due: Due? = nil
    if let raw = request["due"] as? [String: Any] {
      due = try readDue(raw)
    } else if !(request["due"] is NSNull) {
      throw badRequest()
    }
    var repeating: EKRecurrenceRule? = nil
    if let raw = request["repeat"] as? [String: Any] {
      // Reminders repeats only one that is due.
      guard due != nil else { throw badRequest() }
      repeating = try readRepeat(raw)
    } else if !(request["repeat"] is NSNull) {
      throw badRequest()
    }
    guard allowed() else { throw notAllowed() }
    await answerAdd(
      title: title, notes: notes, link: link, list: list, due: due, repeating: repeating)
  }

  static func remove(_ request: [String: Any]) async throws -> [String: Any] {
    guard let id = request["id"] as? String, !id.isEmpty else { throw badRequest() }
    guard allowed() else { throw notAllowed() }
    await answerRemove(id: id)
  }

  enum Due {
    /** A day of the Mac's own calendar, as year, month and day. */
    case day(Int, Int, Int)
    case at(Date)
  }

  static func readDue(_ raw: [String: Any]) throws -> Due {
    switch raw["kind"] as? String {
    case "day":
      guard let text = raw["day"] as? String else { throw badRequest() }
      let parts = text.split(separator: "-").compactMap { Int($0) }
      guard parts.count == 3 else { throw badRequest() }
      return .day(parts[0], parts[1], parts[2])
    case "timed":
      guard let at = raw["at"] as? Double else { throw badRequest() }
      return .at(Date(timeIntervalSince1970: at / 1000))
    default:
      throw badRequest()
    }
  }

  static func readRepeat(_ raw: [String: Any]) throws -> EKRecurrenceRule {
    guard let unit = raw["unit"] as? String, let interval = raw["interval"] as? Int,
      interval >= 1, interval <= 99
    else { throw badRequest() }
    let frequency: EKRecurrenceFrequency
    switch unit {
    case "day": frequency = .daily
    case "week": frequency = .weekly
    case "month": frequency = .monthly
    case "year": frequency = .yearly
    default: throw badRequest()
    }
    var days: [EKRecurrenceDayOfWeek]? = nil
    if let weekdays = raw["weekdays"] as? [Int] {
      guard unit == "week", !weekdays.isEmpty else { throw badRequest() }
      // EventKit counts Sunday as 1; the core counts it as 0.
      days = try weekdays.map { day in
        guard let weekday = EKWeekday(rawValue: day + 1) else { throw badRequest() }
        return EKRecurrenceDayOfWeek(weekday)
      }
    } else if !(raw["weekdays"] is NSNull) {
      throw badRequest()
    }
    return EKRecurrenceRule(
      recurrenceWith: frequency, interval: interval, daysOfTheWeek: days,
      daysOfTheMonth: nil, monthsOfTheYear: nil, weeksOfTheYear: nil, daysOfTheYear: nil,
      setPositions: nil, end: nil)
  }

  // ---- Access

  static func notAllowed() -> HelperFailure {
    HelperFailure(.notEnabled, "Offlane isn't allowed to use your reminders.")
  }

  static func word(_ status: EKAuthorizationStatus) -> String {
    if #available(macOS 14.0, *) {
      if status == .fullAccess { return "allowed" }
      // Reminders has no adding-only access; one is never given.
      if status == .writeOnly { return "denied" }
    }
    switch status {
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "not-asked"
    // Allowed, as macOS before 14 names it.
    default: return status.rawValue == 3 ? "allowed" : "denied"
    }
  }

  static func allowed() -> Bool {
    word(EKEventStore.authorizationStatus(for: .reminder)) == "allowed"
  }

  @MainActor
  static func answerAccess(ask: Bool) async -> Never {
    let before = word(EKEventStore.authorizationStatus(for: .reminder))
    // Only a person who was never asked is asked: macOS shows nothing to
    // one who refused, who is sent to System Settings instead.
    if ask && before == "not-asked" {
      let store = EKEventStore()
      if #available(macOS 14.0, *) {
        _ = try? await store.requestFullAccessToReminders()
      } else {
        _ = try? await store.requestAccess(to: .reminder)
      }
    }
    Output.result(["access": word(EKEventStore.authorizationStatus(for: .reminder))])
    exit(0)
  }

  // ---- Lists

  @MainActor
  static func answerLists() -> Never {
    let store = EKEventStore()
    let lists = store.calendars(for: .reminder).prefix(listsMost).map {
      list -> [String: Any] in
      [
        "id": CalendarCommands.clip(list.calendarIdentifier, idMost),
        "title": CalendarCommands.clip(list.title, titleMost),
        "account": CalendarCommands.clip(list.source?.title ?? "", titleMost),
        "colour": CalendarCommands.hex(list.cgColor) ?? NSNull(),
        "writable": list.allowsContentModifications,
      ]
    }
    let chosen = store.defaultCalendarForNewReminders()?.calendarIdentifier
    Output.result([
      "lists": Array(lists),
      // An id too long to send is as good as none.
      "default": chosen.flatMap { $0.utf16.count <= idMost ? $0 : nil } ?? NSNull(),
    ])
    exit(0)
  }

  // ---- Adding and taking back

  @MainActor
  static func answerAdd(
    title: String, notes: String?, link: URL?, list id: String?, due: Due?,
    repeating: EKRecurrenceRule?
  ) -> Never {
    let store = EKEventStore()
    let target: EKCalendar
    if let id {
      guard let found = store.calendar(withIdentifier: id), found.allowsContentModifications,
        found.allowedEntityTypes.contains(.reminder)
      else {
        Output.error(.unreadable, "That list can't be added to.")
        exit(1)
      }
      target = found
    } else {
      guard let found = store.defaultCalendarForNewReminders() else {
        Output.error(.unreadable, "There's no list to add reminders to.")
        exit(1)
      }
      target = found
    }
    let reminder = EKReminder(eventStore: store)
    reminder.calendar = target
    reminder.title = title
    reminder.notes = notes
    reminder.url = link
    let calendar = Calendar.current
    switch due {
    case .day(let year, let month, let day):
      var parts = DateComponents()
      // The core counts years as the Gregorian calendar does, whichever
      // calendar the Mac shows.
      parts.calendar = Calendar(identifier: .gregorian)
      parts.year = year
      parts.month = month
      parts.day = day
      reminder.dueDateComponents = parts
    case .at(let date):
      var parts = calendar.dateComponents([.year, .month, .day, .hour, .minute], from: date)
      parts.calendar = calendar
      parts.timeZone = calendar.timeZone
      reminder.dueDateComponents = parts
      // A reminder with a time says so then.
      reminder.addAlarm(EKAlarm(absoluteDate: date))
    case nil:
      break
    }
    if let repeating { reminder.addRecurrenceRule(repeating) }
    do {
      try store.save(reminder, commit: true)
    } catch {
      Output.error(.failed, "The reminder couldn't be added.")
      exit(1)
    }
    Output.result([
      "id": CalendarCommands.clip(reminder.calendarItemIdentifier, idMost),
      "list": CalendarCommands.clip(target.calendarIdentifier, idMost),
    ])
    exit(0)
  }

  @MainActor
  static func answerRemove(id: String) -> Never {
    let store = EKEventStore()
    // Only a reminder: an id that names anything else is taken as gone.
    guard let reminder = store.calendarItem(withIdentifier: id) as? EKReminder else {
      Output.result(["removed": false])
      exit(0)
    }
    do {
      try store.remove(reminder, commit: true)
    } catch {
      Output.error(.failed, "The reminder couldn't be removed.")
      exit(1)
    }
    Output.result(["removed": true])
    exit(0)
  }
}
