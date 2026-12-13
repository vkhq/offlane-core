// SPDX-License-Identifier: GPL-3.0-or-later
// The person's calendars, for the Agenda, through EventKit.
// `calendar-access` says what macOS allows, and asks the person only when
// told to, which the core does only when the person asks for it. The others
// never ask: where Calendar isn't allowed they end at once with
// `not-enabled`, so nothing brings up macOS's question by surprise.
// `calendar-list` names the calendars, `calendar-events` reads the events
// between two moments, and `calendar-add` adds one.
//
// An event's words were written by whoever sent the invitation. They are
// cut short here and never read as anything but text; the notes never
// leave the helper, only the https links in them, and the core decides
// which of those is a call (shared/agenda/callLinks.ts).
//
// Each answer is written, and the helper ends, on the main thread: a Mac
// showed that a command handling events which leaves it first can end
// before its last line is written.

import CoreGraphics
import EventKit
import Foundation

enum CalendarCommands {
  /** Lengths kept, in UTF-16 units, a little under the core's limits
   *  (shared/agenda/types.ts). */
  static let idMost = 256
  static let titleMost = 500
  static let accountMost = 500
  static let locationMost = 500
  static let linkMost = 2048
  static let linksMost = 8
  static let calendarsMost = 500
  static let eventsMost = 2000
  /** How much of the notes is looked through for links. */
  static let notesMost = 20_000
  /** The most bytes of events one answer holds: well under the 1 MiB line
   *  the core reads. */
  static let answerBudget = 900_000

  static func access(_ request: [String: Any]) async throws -> [String: Any] {
    guard let ask = request["ask"] as? Bool else {
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }
    await answerAccess(ask: ask)
  }

  static func list(_ request: [String: Any]) async throws -> [String: Any] {
    guard request.isEmpty else {
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }
    guard canRead() else { throw notAllowed() }
    await answerList()
  }

  static func events(_ request: [String: Any]) async throws -> [String: Any] {
    guard let from = request["from"] as? Double, let to = request["to"] as? Double, to > from,
      request.keys.contains("calendars")
    else {
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }
    let ids: [String]?
    if request["calendars"] is NSNull {
      ids = nil
    } else if let list = request["calendars"] as? [String] {
      ids = list
    } else {
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }
    guard canRead() else { throw notAllowed() }
    await answerEvents(
      from: Date(timeIntervalSince1970: from / 1000), to: Date(timeIntervalSince1970: to / 1000),
      ids: ids)
  }

  static func add(_ request: [String: Any]) async throws -> [String: Any] {
    guard let title = request["title"] as? String,
      let when = request["when"] as? [String: Any], let kind = when["kind"] as? String
    else {
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }
    let location = request["location"] as? String
    let calendar = request["calendar"] as? String
    let timing: Timing
    switch kind {
    case "timed":
      guard let start = when["start"] as? Double, let end = when["end"] as? Double, end > start
      else {
        throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
      }
      timing = .timed(
        Date(timeIntervalSince1970: start / 1000), Date(timeIntervalSince1970: end / 1000))
    case "all-day":
      guard let day = when["day"] as? String, let days = when["days"] as? Int, days >= 1,
        let first = dateOfDay(day)
      else {
        throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
      }
      timing = .allDay(first, days)
    default:
      throw HelperFailure(.failed, "Offlane's helper couldn't read what it was asked.")
    }
    guard canAdd() else { throw notAllowed() }
    await answerAdd(title: title, location: location, timing: timing, calendar: calendar)
  }

  enum Timing {
    case timed(Date, Date)
    case allDay(Date, Int)
  }

  // ---- Access

  static func notAllowed() -> HelperFailure {
    HelperFailure(.notEnabled, "Offlane isn't allowed to use your calendars.")
  }

  static func word(_ status: EKAuthorizationStatus) -> String {
    if #available(macOS 14.0, *) {
      if status == .fullAccess { return "allowed" }
      if status == .writeOnly { return "add-only" }
    }
    switch status {
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "not-asked"
    // Allowed, as macOS before 14 names it.
    default: return status.rawValue == 3 ? "allowed" : "denied"
    }
  }

  static func canRead() -> Bool {
    word(EKEventStore.authorizationStatus(for: .event)) == "allowed"
  }

  static func canAdd() -> Bool {
    let now = word(EKEventStore.authorizationStatus(for: .event))
    return now == "allowed" || now == "add-only"
  }

  @MainActor
  static func answerAccess(ask: Bool) async -> Never {
    let before = word(EKEventStore.authorizationStatus(for: .event))
    // Only a person who was never asked, or who allowed adding only, is
    // asked: macOS shows nothing to one who refused, who is sent to System
    // Settings instead.
    if ask && (before == "not-asked" || before == "add-only") {
      let store = EKEventStore()
      if #available(macOS 14.0, *) {
        _ = try? await store.requestFullAccessToEvents()
      } else {
        _ = try? await store.requestAccess(to: .event)
      }
    }
    Output.result(["access": word(EKEventStore.authorizationStatus(for: .event))])
    exit(0)
  }

  // ---- Reading

  @MainActor
  static func answerList() -> Never {
    let store = EKEventStore()
    let calendars = store.calendars(for: .event).prefix(calendarsMost).map {
      calendar -> [String: Any] in
      [
        "id": clip(calendar.calendarIdentifier, idMost),
        "title": clip(calendar.title, titleMost),
        "account": clip(calendar.source?.title ?? "", accountMost),
        "colour": hex(calendar.cgColor) ?? NSNull(),
        "writable": calendar.allowsContentModifications,
      ]
    }
    Output.result(["calendars": Array(calendars)])
    exit(0)
  }

  @MainActor
  static func answerEvents(from: Date, to: Date, ids: [String]?) -> Never {
    let store = EKEventStore()
    var calendars = store.calendars(for: .event)
    if let ids {
      let chosen = Set(ids)
      calendars = calendars.filter { chosen.contains($0.calendarIdentifier) }
    }
    // No calendars would read every one: none chosen reads none.
    guard !calendars.isEmpty else {
      Output.result(["events": [Any](), "truncated": false])
      exit(0)
    }
    let predicate = store.predicateForEvents(withStart: from, end: to, calendars: calendars)
    let found = store.events(matching: predicate).sorted {
      $0.compareStartDate(with: $1) == .orderedAscending
    }
    var events: [[String: Any]] = []
    var bytes = 0
    var truncated = false
    for event in found where event.status != .canceled {
      guard let item = describe(event) else { continue }
      let size =
        (try? JSONSerialization.data(withJSONObject: item, options: [.withoutEscapingSlashes]))?
        .count ?? 16_384
      if events.count >= eventsMost || bytes + size > answerBudget {
        truncated = true
        break
      }
      bytes += size
      events.append(item)
    }
    Output.result(["events": events, "truncated": truncated])
    exit(0)
  }

  static func describe(_ event: EKEvent) -> [String: Any]? {
    guard let start = event.startDate, let end = event.endDate, let calendar = event.calendar
    else { return nil }
    let url = event.url?.absoluteString ?? ""
    var item: [String: Any] = [
      "id": clip(event.calendarItemIdentifier, idMost),
      "calendar": clip(calendar.calendarIdentifier, idMost),
      "title": clip(event.title ?? "", titleMost),
      "start": ms(start),
      "end": ms(max(start, end)),
      "allDay": event.isAllDay,
      "days": NSNull(),
      // A zone's name too long for the core to read is left out.
      "timeZone": event.timeZone.map(\.identifier).flatMap { $0.utf16.count <= 64 ? $0 : nil }
        ?? NSNull(),
      "location": clip(event.location ?? "", locationMost),
      // A link longer than the core reads is no link.
      "url": url.utf16.count <= linkMost ? url : "",
      "links": links(in: event.notes ?? ""),
      "declined": event.attendees?.first(where: { $0.isCurrentUser })?.participantStatus
        == .declined,
    ]
    if event.isAllDay {
      let days = Calendar.current
      let first = days.startOfDay(for: start)
      // An all-day event ends a moment before midnight, or at it.
      let last = days.startOfDay(for: max(start, end.addingTimeInterval(-1)))
      let after = days.date(byAdding: .day, value: 1, to: last) ?? last
      item["days"] = ["first": dayText(first), "after": dayText(after)]
    }
    return item
  }

  /** The https links in some notes, in order, each once. */
  static func links(in notes: String) -> [String] {
    guard !notes.isEmpty,
      let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)
    else { return [] }
    let text = notes.utf16.count > notesMost ? clip(notes, notesMost) : notes
    var found: [String] = []
    let all = NSRange(text.startIndex..., in: text)
    for match in detector.matches(in: text, options: [], range: all) {
      guard let link = match.url, link.scheme?.lowercased() == "https" else { continue }
      let written = link.absoluteString
      if written.utf16.count <= linkMost && !found.contains(written) { found.append(written) }
      if found.count >= linksMost { break }
    }
    return found
  }

  // ---- Adding

  @MainActor
  static func answerAdd(title: String, location: String?, timing: Timing, calendar id: String?)
    -> Never
  {
    let store = EKEventStore()
    let target: EKCalendar
    if let id {
      guard let found = store.calendar(withIdentifier: id), found.allowsContentModifications
      else {
        Output.error(.unreadable, "That calendar can't be added to.")
        exit(1)
      }
      target = found
    } else {
      guard let found = store.defaultCalendarForNewEvents else {
        Output.error(.unreadable, "There's no calendar to add to.")
        exit(1)
      }
      target = found
    }
    let event = EKEvent(eventStore: store)
    event.calendar = target
    event.title = title
    event.location = location
    switch timing {
    case .timed(let start, let end):
      event.startDate = start
      event.endDate = end
    case .allDay(let first, let days):
      event.isAllDay = true
      event.startDate = first
      event.endDate = Calendar.current.date(byAdding: .day, value: days - 1, to: first) ?? first
    }
    do {
      try store.save(event, span: .thisEvent, commit: true)
    } catch {
      Output.error(.failed, "The event couldn't be added.")
      exit(1)
    }
    Output.result([
      "id": clip(event.calendarItemIdentifier, idMost),
      "calendar": clip(target.calendarIdentifier, idMost),
    ])
    exit(0)
  }

  // ---- Small things

  static func ms(_ date: Date) -> Int64 {
    Int64((date.timeIntervalSince1970 * 1000).rounded())
  }

  /** A day of the Mac's own calendar as `YYYY-MM-DD`. */
  static func dayText(_ date: Date) -> String {
    let parts = Calendar.current.dateComponents([.year, .month, .day], from: date)
    return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
  }

  /** The start of a `YYYY-MM-DD` day on the Mac's own calendar. */
  static func dateOfDay(_ text: String) -> Date? {
    let parts = text.split(separator: "-").compactMap { Int($0) }
    guard parts.count == 3 else { return nil }
    var components = DateComponents()
    components.year = parts[0]
    components.month = parts[1]
    components.day = parts[2]
    return Calendar.current.date(from: components)
  }

  /** Text cut to at most `most` UTF-16 units, whole characters only, with
   *  an ellipsis where it was cut. */
  static func clip(_ text: String, _ most: Int) -> String {
    if text.utf16.count <= most { return text }
    var out = ""
    var count = 0
    for character in text {
      let size = character.utf16.count
      if count + size > most - 1 { break }
      out.append(character)
      count += size
    }
    return out + "…"
  }

  /** A colour as sRGB `#rrggbb`. */
  static func hex(_ colour: CGColor?) -> String? {
    guard let colour, let space = CGColorSpace(name: CGColorSpace.sRGB),
      let converted = colour.converted(to: space, intent: .defaultIntent, options: nil),
      let parts = converted.components, parts.count >= 3
    else { return nil }
    let byte = { (value: CGFloat) in Int((min(max(value, 0), 1) * 255).rounded()) }
    return String(format: "#%02x%02x%02x", byte(parts[0]), byte(parts[1]), byte(parts[2]))
  }
}
