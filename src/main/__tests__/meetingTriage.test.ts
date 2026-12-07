import { describe, expect, it } from 'vitest'
import { extractRavenActions } from '../../shared/ravenActions'
import { parseActionItems } from '../../shared/actionItems'
import { classifyCalendarEvent, isNotAMeeting, type CalendarEventInfo } from '../../shared/meetingTemplates'

const ev = (title: string, attendees: string[] = []): CalendarEventInfo => ({
  title,
  start: '2026-12-07T09:30:00Z',
  end: '2026-12-07T10:00:00Z',
  organizer: null,
  attendees: attendees.map((name) => ({ name, email: `${name}@detmir.ru` })),
})

describe('extractRavenActions', () => {
  it('strips the block and maps owner to assignee', () => {
    const summary = '## Итоги\n- ok\n\n```raven-actions\n{"action_items":[{"task":"Сделать X","owner":"Антон Шуляк","is_anton":"yes","is_anton_confidence":0.9,"deadline_raw":"в пятницу","deadline":"2026-12-11","context":"c","evidence":"e"}]}\n```'
    const r = extractRavenActions(summary)
    expect(r.summary).toBe('## Итоги\n- ok')
    expect(r.items).toEqual([{ task: 'Сделать X', assignee: 'Антон Шуляк', deadline: '2026-12-11', n: 1, is_anton: 'yes', is_anton_confidence: 0.9, deadline_raw: 'в пятницу', context: 'c', evidence: 'e' }])
  })
  it('handles an unterminated block (outer fence stripped) and empty lists', () => {
    const r = extractRavenActions('notes\n```raven-actions\n{"action_items":[]}')
    expect(r.summary).toBe('notes')
    expect(r.items).toEqual([])
  })
  it('returns null items when the block is missing or broken', () => {
    expect(extractRavenActions('notes').items).toBeNull()
    expect(extractRavenActions('notes\n```raven-actions\n{oops}\n```').items).toBeNull()
  })
  it('keeps extra fields through a done round-trip', () => {
    const stored = JSON.stringify([{ task: 't', assignee: 'a', deadline: null, is_anton: 'likely', is_anton_confidence: 0.6, done: true }])
    expect(parseActionItems(stored)[0]).toMatchObject({ is_anton: 'likely', is_anton_confidence: 0.6, done: true })
  })
})

describe('classifyCalendarEvent', () => {
  const cases: Array<[string, string]> = [
    ['1-1 Дмитрий Бахтин / Антон Шуляк', '1on1'],
    ['Дейли команды Алькор', 'team_sync'],
    ['Daily команды Центавр', 'team_sync'],
    ['Планирование и статус проектов Маркетплейса', 'team_sync'],
    ['Груминг задач команды Alcor Team', 'team_sync'],
    ['Ретро команды Сириус', 'team_sync'],
    ['Синк СТО', 'team_sync'],
    ['Vendor Portal: TeamLead Weekly', 'team_sync'],
    ['Weekly: Кроссбордер', 'team_sync'],
    ['Архитектурный комитет ДМ', 'architecture'],
    ['Техническая встреча Маркетплейс (бэкенд)', 'architecture'],
    ['Тех. встреча 2026', 'architecture'],
    ['FW: Техно встреча бэкенда сайта', 'architecture'],
    ['Переезд с CEPH на новую СХД в течение H1 2027', 'architecture'],
    ['DevOps Journey Sync', 'architecture'],
    ['РЦОД Лайт (Еком)', 'architecture'],
    ['Обсудим архитекторов', 'architecture'],
    ['Рабочая группа: внедрение ИИ в процессы разработки', 'working_group'],
    ['Обсуждения бэклога рабочей группы по ИИ', 'working_group'],
    ['Сео-Хная. Возвращение легенды.', 'working_group'],
    ['Инструмент эффективности ИТ', 'working_group'],
    ['Разбор численности МП', 'working_group'],
    ['Воркстримы - регулярное демо', 'demo'],
    ['Новинки от разработки ДМ-тех', 'demo'],
    ['FW: Демонстрация нового каталога', 'demo'],
    ['Созвон TheBurst', 'external'],
  ]
  it.each(cases)('%s → %s', (title, kind) => {
    expect(classifyCalendarEvent(ev(title))?.kind).toBe(kind)
  })
  it('two attendees means 1:1 when the title says nothing', () => {
    expect(classifyCalendarEvent(ev('Бородина Лиза / Антон Шуляк', ['Бородина Лиза', 'Шуляк Антон']))?.kind).toBe('1on1')
    expect(classifyCalendarEvent(ev('Обсудить отпуск', ['A', 'B']))?.kind).toBe('1on1')
  })
  it('flags personal reminders', () => {
    expect(isNotAMeeting('Просмотреть фронтовые пулл реквесты')).toBe(true)
    expect(isNotAMeeting('Проставить дежурного')).toBe(true)
    expect(isNotAMeeting('Платформенные задачи')).toBe(true)
    expect(isNotAMeeting('Синк СТО')).toBe(false)
  })
})
