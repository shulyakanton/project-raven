/**
 * Meeting triage: which notes template to use for a session, plus the
 * calendar context (title, organizer, attendees) that goes into the prompt.
 *
 * Calendar data comes from <userData>/calendar-cache.json, which the
 * triage sync job (scripts/sync-meeting-notes.py → raven-eventkit) refreshes
 * every 10 minutes. Raven itself does not hold Calendar permission.
 *
 * Template choice, in order:
 *   1. manual: the session's mode is anything other than General Assistant
 *   2. calendar: title rules, then attendee count (2 → 1:1), then external domains
 *   3. llm: a short classifier call on the first minutes of the transcript
 *   4. fallback: the session's own mode (General Assistant)
 */
import fs from 'fs'
import path from 'path'
import { app } from 'electron'
import { databaseService, type Session } from './database'
import { getNotesProvider } from './ai/providerFactory'
import { getSetting, saveSetting } from '../store'
import { createLogger } from '../logger'
import {
  MEETING_TEMPLATES,
  classifyCalendarEvent,
  isNotAMeeting,
  templateForKind,
  uniqueAttendees,
  type CalendarEventInfo,
  type MeetingKind,
} from '../../shared/meetingTemplates'

const log = createLogger('MeetingTriage')

export const OWNER_FALLBACK_NAME = 'Антон Шуляк'
const GENERAL_ASSISTANT = 'General Assistant'
const CLASSIFIER_SLICE = 6000

export type TemplateSource = 'manual' | 'calendar' | 'llm' | 'fallback'

export interface MeetingContext {
  event: CalendarEventInfo | null
  notesModeId: string | null
  notesModeName: string | null
  source: TemplateSource
  reason: string
}

/** The user's own name for the prompt and the transcript's mic lines. */
export function ownerName(): string {
  const name = ((getSetting('displayName') as string) || '').trim()
  return name && name.toLowerCase() !== 'you' ? name : OWNER_FALLBACK_NAME
}

/** Seed the meeting templates (fixed ids, never overwritten) and the display name. */
export function ensureMeetingTemplates(): void {
  try {
    for (const t of MEETING_TEMPLATES) {
      const created = databaseService.seedMode({
        id: t.id,
        name: t.name,
        icon: t.icon,
        color: t.color,
        systemPrompt: t.systemPrompt,
        notesTemplate: t.notesTemplate,
        isDefault: false,
        isBuiltin: false,
        titleFromMode: false,
      })
      if (created) log.info('Seeded meeting template:', t.name)
    }
    if (!((getSetting('displayName') as string) || '').trim()) {
      saveSetting('displayName', OWNER_FALLBACK_NAME)
      log.info('Display name set to the owner fallback')
    }
  } catch (err) {
    log.error('Seeding meeting templates failed:', err)
  }
}

function calendarCachePath(): string {
  return path.join(app.getPath('userData'), 'calendar-cache.json')
}

/** The calendar event that overlaps the recording the most, if any. */
export function findOverlappingEvent(startedAt: number, endedAt: number | null): CalendarEventInfo | null {
  let events: CalendarEventInfo[] & Array<{ allDay?: boolean }>
  try {
    const raw = JSON.parse(fs.readFileSync(calendarCachePath(), 'utf-8')) as { events?: unknown }
    events = Array.isArray(raw.events) ? (raw.events as typeof events) : []
  } catch {
    return null
  }
  const end = endedAt && endedAt > startedAt ? endedAt : startedAt + 30 * 60_000
  let best: CalendarEventInfo | null = null
  let bestOverlap = 0
  for (const e of events) {
    if (e.allDay || !e.title || isNotAMeeting(e.title)) continue
    const s = Date.parse(e.start)
    const f = Date.parse(e.end)
    if (!Number.isFinite(s) || !Number.isFinite(f)) continue
    const overlap = Math.min(end, f) - Math.max(startedAt, s)
    if (overlap > bestOverlap) {
      bestOverlap = overlap
      best = e
    }
  }
  // At least 5 minutes, or a third of a short recording.
  const needed = Math.min(5 * 60_000, (end - startedAt) / 3)
  if (!best || bestOverlap < needed) return null
  return {
    title: best.title,
    start: best.start,
    end: best.end,
    organizer: best.organizer ?? null,
    attendees: Array.isArray(best.attendees) ? best.attendees : [],
    calendar: best.calendar,
    location: best.location,
  }
}

async function classifyWithLlm(transcript: string, selection?: string): Promise<MeetingKind | null> {
  const options = MEETING_TEMPLATES.map((t) => `- ${t.kind}: ${t.description}`).join('\n')
  const prompt = `Определи тип встречи по началу расшифровки. Ответь ОДНИМ словом из списка или "general", если не уверен.

${options}
- general: не подходит ни один тип

<transcript>
${transcript.slice(0, CLASSIFIER_SLICE)}
</transcript>

Тип:`
  try {
    const provider = await getNotesProvider(selection)
    const text = (await provider.generateShort({ prompt, maxTokens: 20 })).trim().toLowerCase()
    const kind = MEETING_TEMPLATES.find((t) => text.includes(t.kind))?.kind
    return kind ?? null
  } catch (err) {
    log.warn('Template classifier failed:', err instanceof Error ? err.message : err)
    return null
  }
}

export async function resolveMeetingContext(
  session: Session,
  transcriptText: string,
  selection?: string,
): Promise<MeetingContext> {
  const event = findOverlappingEvent(session.startedAt, session.endedAt)
  const mode = session.modeId ? databaseService.getMode(session.modeId) : null
  if (mode && mode.name !== GENERAL_ASSISTANT) {
    return { event, notesModeId: mode.id, notesModeName: mode.name, source: 'manual', reason: 'режим выбран вручную' }
  }
  const pick = (kind: MeetingKind, source: TemplateSource, reason: string): MeetingContext | null => {
    const t = templateForKind(kind)
    const seeded = databaseService.getMode(t.id)
    return seeded ? { event, notesModeId: seeded.id, notesModeName: seeded.name, source, reason } : null
  }
  if (event) {
    const byCalendar = classifyCalendarEvent(event)
    const picked = byCalendar && pick(byCalendar.kind, 'calendar', byCalendar.reason)
    if (picked) return picked
  }
  const kind = await classifyWithLlm(transcriptText, selection)
  const byLlm = kind && pick(kind, 'llm', 'классификатор по началу расшифровки')
  if (byLlm) return byLlm
  return {
    event,
    notesModeId: mode?.id ?? null,
    notesModeName: mode?.name ?? null,
    source: 'fallback',
    reason: 'тип встречи не определён',
  }
}

/** Prompt-ready description of the meeting: date/time, calendar title, people. */
export function describeMeeting(session: Session, ctx: MeetingContext): {
  dateIso: string
  dateLabel: string
  calendarTitle: string | null
  organizer: string | null
  attendees: string[]
  owner: string
} {
  const tz = 'Europe/Moscow'
  const start = new Date(session.startedAt)
  const end = session.endedAt ? new Date(session.endedAt) : null
  const day = new Intl.DateTimeFormat('ru-RU', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(start)
  const time = (d: Date) => new Intl.DateTimeFormat('ru-RU', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(d)
  const dateIso = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(start)
  const person = (p: { name: string; email: string }) => (p.name ? (p.email ? `${p.name} <${p.email}>` : p.name) : p.email)
  const event = ctx.event
  return {
    dateIso,
    dateLabel: `${day}, ${time(start)}${end ? `–${time(end)}` : ''} (МСК)`,
    calendarTitle: event?.title ?? null,
    organizer: event?.organizer ? person(event.organizer) : null,
    attendees: event ? uniqueAttendees(event).filter((p) => p.status !== 'declined').map(person) : [],
    owner: ownerName(),
  }
}
