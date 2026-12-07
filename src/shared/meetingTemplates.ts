/**
 * Meeting-type notes templates and the rules that pick one automatically.
 *
 * Seeded as modes with fixed ids (see services/meetingTriage.ts). The summary
 * prompt always appends the `raven-actions` JSON block (sessionNotesPrompt),
 * so every template, including the General Assistant fallback, ends with it.
 */

export type MeetingKind = '1on1' | 'team_sync' | 'architecture' | 'working_group' | 'demo' | 'external'

export interface MeetingTemplate {
  kind: MeetingKind
  id: string
  name: string
  icon: string
  color: string
  /** One line for the LLM classifier. */
  description: string
  systemPrompt: string
  notesTemplate: Array<{ id: string; title: string; instructions: string }>
}

const COMMON = 'Пиши по-русски; имена, названия и термины сохраняй в оригинале. Используй только расшифровку и контекст встречи, ничего не выдумывай.'
const TASKS =
  'Только явно озвученные задачи, поручения и обещания. Формат: задача — ответственный — срок. Ответственного называй по имени из списка участников; если не назван, пиши «не назначен». Срок пересчитывай в дату от даты встречи, если он однозначен, иначе пиши как прозвучал или «не указан». Не превращай идеи и вопросы в задачи. Если задач нет, пропусти раздел.'

export const MEETING_TEMPLATES: MeetingTemplate[] = [
  {
    kind: '1on1',
    id: 'raven-tpl-1on1',
    name: '1:1',
    icon: '🤝',
    color: '#0ea5e9',
    description: 'встреча один на один: руководитель, подчинённый или коллега',
    systemPrompt: 'Встреча один на один. Помогай коротко и по делу: напоминай о договорённостях, задавай уточняющие вопросы, фиксируй обещания обеих сторон.',
    notesTemplate: [
      { id: 'o-1', title: 'Краткое содержание', instructions: `${COMMON} 2-4 предложения: с кем встреча и о чём говорили.` },
      { id: 'o-2', title: 'Прогресс и блокеры', instructions: 'Что сделано, что мешает, где нужна помощь. Пунктами.' },
      { id: 'o-3', title: 'Обратная связь', instructions: 'Обратная связь в обе стороны, если прозвучала. Без оценок от себя.' },
      { id: 'o-4', title: 'Развитие и планы', instructions: 'Карьера, цели, обучение, планы — только если обсуждали.' },
      { id: 'o-5', title: 'Договорённости и задачи', instructions: `${TASKS} Явно разделяй задачи Антона и собеседника.` },
    ],
  },
  {
    kind: 'team_sync',
    id: 'raven-tpl-sync',
    name: 'Синк команды',
    icon: '🔄',
    color: '#22c55e',
    description: 'дейли, статус, планирование, груминг, приоритизация, ретро, weekly',
    systemPrompt: 'Командный синк, статус, груминг или ретро. Помогай отслеживать статусы, риски и решения, коротко.',
    notesTemplate: [
      { id: 's-1', title: 'Краткое содержание', instructions: `${COMMON} 2-3 предложения: какая команда и главный итог.` },
      { id: 's-2', title: 'Статус по проектам и задачам', instructions: 'Пункт на проект или задачу: статус, риск или блокер, если прозвучал.' },
      { id: 's-3', title: 'Решения и приоритеты', instructions: 'Только принятые решения и изменения приоритетов. Отличай «решили» от «предложили».' },
      { id: 's-4', title: 'Блокеры и зависимости', instructions: 'Что мешает и от кого зависит. Пропусти, если ничего.' },
      { id: 's-5', title: 'Задачи и ответственные', instructions: TASKS },
    ],
  },
  {
    kind: 'architecture',
    id: 'raven-tpl-arch',
    name: 'Архитектура и тех. решения',
    icon: '🏗️',
    color: '#f97316',
    description: 'архитектурный комитет, техническая встреча, миграции, инфраструктура, выбор технологий',
    systemPrompt: 'Архитектурная или техническая встреча. Помогай точно: варианты, компромиссы, цифры, критерии решения.',
    notesTemplate: [
      { id: 'a-1', title: 'Краткое содержание', instructions: `${COMMON} 2-4 предложения: какая проблема и чем закончилось.` },
      { id: 'a-2', title: 'Проблема и ограничения', instructions: 'Контекст, требования, ограничения, точные цифры (объёмы, SLA, сроки, бюджет).' },
      { id: 'a-3', title: 'Рассмотренные варианты', instructions: 'Вариант → плюсы, минусы, риски, цифры. Только прозвучавшее.' },
      { id: 'a-4', title: 'Решение', instructions: 'Статус: решено / предложено / не решено. Причины и условия, кто утверждает. Не выдавай предложение за решение.' },
      { id: 'a-5', title: 'Открытые вопросы и риски', instructions: 'Что осталось открытым и чьё решение нужно.' },
      { id: 'a-6', title: 'Задачи и ответственные', instructions: TASKS },
    ],
  },
  {
    kind: 'working_group',
    id: 'raven-tpl-workgroup',
    name: 'Рабочая группа',
    icon: '🧩',
    color: '#a855f7',
    description: 'рабочая группа, кросс-командная инициатива, бэклог инициативы, оргвопросы и численность',
    systemPrompt: 'Рабочая группа или кросс-командная инициатива. Помогай держать фокус на целях, решениях и следующих шагах.',
    notesTemplate: [
      { id: 'w-1', title: 'Краткое содержание', instructions: `${COMMON} 2-4 предложения: инициатива и итог встречи.` },
      { id: 'w-2', title: 'Цели и статус инициативы', instructions: 'Цели, метрики, текущий статус, если прозвучали.' },
      { id: 'w-3', title: 'Обсуждение и решения', instructions: 'Ключевые темы и принятые решения. Отличай «решили» от «предложили».' },
      { id: 'w-4', title: 'Открытые вопросы', instructions: 'Что осталось открытым и у кого.' },
      { id: 'w-5', title: 'Задачи и ответственные', instructions: TASKS },
    ],
  },
  {
    kind: 'demo',
    id: 'raven-tpl-demo',
    name: 'Демо и презентации',
    icon: '🎬',
    color: '#64748b',
    description: 'демо, презентация, обзор новинок; в основном слушаем, задач мало',
    systemPrompt: 'Демо или презентация. В основном слушаем: помогай фиксировать главное и вопросы.',
    notesTemplate: [
      { id: 'd-1', title: 'Краткое содержание', instructions: `${COMMON} 2-3 предложения: что показывали.` },
      { id: 'd-2', title: 'Что показали', instructions: 'Пункт на демо или доклад: кто, что, ключевые цифры и сроки запуска.' },
      { id: 'd-3', title: 'Что важно для нас', instructions: 'Только то, что прямо касается Маркетплейса или команд Антона, если прозвучало.' },
      { id: 'd-4', title: 'Вопросы и задачи', instructions: `Вопросы из зала и ответы. ${TASKS}` },
    ],
  },
  {
    kind: 'external',
    id: 'raven-tpl-external',
    name: 'Внешние и сайд-проекты',
    icon: '🌐',
    color: '#eab308',
    description: 'внешние партнёры, вендоры, сайд-проекты (например TheBurst)',
    systemPrompt: 'Внешняя встреча или сайд-проект. Помогай фиксировать договорённости каждой стороны, цифры и следующий контакт.',
    notesTemplate: [
      { id: 'e-1', title: 'Краткое содержание', instructions: `${COMMON} 2-4 предложения: кто участвовал и итог.` },
      { id: 'e-2', title: 'Обсуждение', instructions: 'Предложения, цены, сроки, условия — только прозвучавшее.' },
      { id: 'e-3', title: 'Договорённости сторон', instructions: 'Обязательства каждой стороны отдельно.' },
      { id: 'e-4', title: 'Задачи и следующий контакт', instructions: `${TASKS} Отдельной строкой — когда следующий контакт, если договорились.` },
    ],
  },
]

/** Calendar entries that are personal reminders, not meetings. */
export const NOT_A_MEETING = [/просмотреть фронтовые пул{1,2} ?реквесты/i, /проставить дежурного/i, /^\s*платформ/i]

/** Ordered: first match wins. Matched against the calendar event title. */
export const TITLE_RULES: Array<{ kind: MeetingKind; re: RegExp }> = [
  { kind: '1on1', re: /(^|\s)1\s*(-|:|–|на|x)\s*1(\s|$)|one[- ]on[- ]one/i },
  { kind: 'demo', re: /демо|demo|демонстрац|новинки от разработки|воркстрим/i },
  { kind: 'architecture', re: /архитект|тех(\.|ническ[а-яё]*|но)\s*встреч|переезд|ceph|цеф|схд|devops journey|рцод|design review|\badr\b/i },
  { kind: 'working_group', re: /рабоч[а-яё]* групп|сео-хная|инструмент эффективности|разбор численности|инициатив/i },
  { kind: 'team_sync', re: /дейли|daily|груминг|grooming|ретро|retro|синк|\bsync\b|статус|планировани|приоритизац|weekly|teamlead|stand-?up/i },
  { kind: 'external', re: /theburst/i },
]

/** People Anton has regular 1:1s with (surname match). */
export const ONE_ON_ONE_PEOPLE = /бахтин|бородина|хотьян|ромайкин|белоусов|майоров|шмырин/i

export interface CalendarAttendee {
  name: string
  email: string
  status?: string
  isMe?: boolean
}

export interface CalendarEventInfo {
  title: string
  start: string
  end: string
  organizer: CalendarAttendee | null
  attendees: CalendarAttendee[]
  calendar?: string
  location?: string
}

export function isNotAMeeting(title: string): boolean {
  return NOT_A_MEETING.some((re) => re.test(title))
}

/** Pick a template kind from the calendar title, then from the attendee list. */
export function classifyCalendarEvent(event: CalendarEventInfo): { kind: MeetingKind; reason: string } | null {
  const title = event.title.trim()
  for (const rule of TITLE_RULES) {
    if (rule.re.test(title)) return { kind: rule.kind, reason: `название «${title}»` }
  }
  const people = uniqueAttendees(event)
  if (people.length === 2) return { kind: '1on1', reason: 'в событии 2 участника' }
  if (ONE_ON_ONE_PEOPLE.test(title) && people.length <= 3) return { kind: '1on1', reason: `название «${title}»` }
  const external = people.filter((p) => p.email && !/@(detmir|dm-tech|detmir-group)\./i.test(p.email) && !p.isMe)
  if (people.length > 0 && external.length > 0 && external.length === people.filter((p) => !p.isMe).length) {
    return { kind: 'external', reason: 'все участники вне домена detmir' }
  }
  return null
}

export function uniqueAttendees(event: CalendarEventInfo): CalendarAttendee[] {
  const all = [...event.attendees, ...(event.organizer ? [event.organizer] : [])]
  const seen = new Set<string>()
  return all.filter((p) => {
    const key = (p.email || p.name).toLowerCase()
    if (!key || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function templateForKind(kind: MeetingKind): MeetingTemplate {
  return MEETING_TEMPLATES.find((t) => t.kind === kind)!
}
