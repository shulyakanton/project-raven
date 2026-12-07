// raven-eventkit: tiny EventKit CLI used by scripts/sync-meeting-notes.py.
//   status                         -> {"calendar": "...", "reminders": "..."}
//   events <fromISO> <toISO>       -> [{title,start,end,allDay,calendar,location}]
//   reminders-find <list> <tag>    -> [{id,title,completed,notes}] whose notes contain tag
//   reminder-add <list>  (JSON on stdin: {title, notes, due?: "YYYY-MM-DD"}) -> {"id": "..."}
// Requests access on first use; exits 2 when access is denied.
import EventKit
import Foundation

let store = EKEventStore()
let iso = ISO8601DateFormatter()
iso.formatOptions = [.withInternetDateTime]

func out(_ obj: Any) {
    let data = try! JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}
func fail(_ msg: String, _ code: Int32 = 1) -> Never {
    FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
    exit(code)
}
func statusName(_ s: EKAuthorizationStatus) -> String {
    switch s {
    case .notDetermined: return "notDetermined"
    case .restricted: return "restricted"
    case .denied: return "denied"
    case .fullAccess: return "fullAccess"
    case .writeOnly: return "writeOnly"
    @unknown default: return "unknown"
    }
}
func requireAccess(_ type: EKEntityType) {
    let sem = DispatchSemaphore(value: 0)
    var granted = false
    let done: EKEventStoreRequestAccessCompletionHandler = { ok, _ in granted = ok; sem.signal() }
    if type == .event { store.requestFullAccessToEvents(completion: done) } else { store.requestFullAccessToReminders(completion: done) }
    if sem.wait(timeout: .now() + 120) == .timedOut { fail("access request timed out", 2) }
    if !granted { fail("access denied for \(type == .event ? "calendar" : "reminders")", 2) }
}

func participant(_ p: EKParticipant) -> [String: Any] {
    let url = p.url.absoluteString
    let email = url.lowercased().hasPrefix("mailto:") ? String(url.dropFirst(7)) : ""
    let status: String
    switch p.participantStatus {
    case .accepted: status = "accepted"
    case .declined: status = "declined"
    case .tentative: status = "tentative"
    case .pending: status = "pending"
    default: status = "unknown"
    }
    return ["name": p.name ?? "", "email": email, "status": status, "isMe": p.isCurrentUser]
}

let args = CommandLine.arguments
guard args.count >= 2 else { fail("usage: raven-eventkit status|events|reminders-find|reminder-add") }

switch args[1] {
case "status":
    out(["calendar": statusName(EKEventStore.authorizationStatus(for: .event)),
         "reminders": statusName(EKEventStore.authorizationStatus(for: .reminder))])
case "events":
    guard args.count == 4, let from = iso.date(from: args[2]), let to = iso.date(from: args[3]) else { fail("usage: events <fromISO> <toISO>") }
    requireAccess(.event)
    let pred = store.predicateForEvents(withStart: from, end: to, calendars: nil)
    let events = store.events(matching: pred).map { e -> [String: Any] in
        ["title": e.title ?? "", "start": iso.string(from: e.startDate), "end": iso.string(from: e.endDate),
         "allDay": e.isAllDay, "calendar": e.calendar?.title ?? "", "location": e.location ?? "",
         "attendees": (e.attendees ?? []).map(participant),
         "organizer": e.organizer.map(participant) as Any]
    }
    out(events)
case "reminders-find":
    guard args.count == 4 else { fail("usage: reminders-find <list> <tag>") }
    requireAccess(.reminder)
    guard let cal = store.calendars(for: .reminder).first(where: { $0.title == args[2] }) else { out([]); exit(0) }
    let sem = DispatchSemaphore(value: 0)
    var found: [[String: Any]] = []
    store.fetchReminders(matching: store.predicateForReminders(in: [cal])) { rems in
        for r in rems ?? [] where (r.notes ?? "").contains(args[3]) {
            found.append(["id": r.calendarItemIdentifier, "title": r.title ?? "", "completed": r.isCompleted, "notes": r.notes ?? ""])
        }
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 60)
    out(found)
case "reminder-add":
    guard args.count == 3 else { fail("usage: reminder-add <list>  (JSON on stdin)") }
    requireAccess(.reminder)
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let obj = try? JSONSerialization.jsonObject(with: input) as? [String: Any], let title = obj["title"] as? String else { fail("bad JSON on stdin") }
    var cal = store.calendars(for: .reminder).first(where: { $0.title == args[2] })
    if cal == nil {
        let c = EKCalendar(for: .reminder, eventStore: store)
        c.title = args[2]
        guard let src = store.defaultCalendarForNewReminders()?.source else { fail("no reminders source") }
        c.source = src
        do { try store.saveCalendar(c, commit: true) } catch { fail("cannot create list: \(error)") }
        cal = c
    }
    let r = EKReminder(eventStore: store)
    r.title = title
    r.notes = obj["notes"] as? String
    r.calendar = cal
    if let due = obj["due"] as? String, due.count == 10 {
        let parts = due.split(separator: "-").compactMap { Int($0) }
        if parts.count == 3 {
            var dc = DateComponents(); dc.year = parts[0]; dc.month = parts[1]; dc.day = parts[2]; dc.hour = 10
            dc.timeZone = TimeZone(identifier: "Europe/Moscow")
            r.dueDateComponents = dc
            if let d = Calendar(identifier: .gregorian).date(from: dc) { r.addAlarm(EKAlarm(absoluteDate: d)) }
        }
    }
    do { try store.save(r, commit: true) } catch { fail("cannot save reminder: \(error)") }
    out(["id": r.calendarItemIdentifier])
default:
    fail("unknown command \(args[1])")
}
