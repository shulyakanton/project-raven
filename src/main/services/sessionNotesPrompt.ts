import { TITLE_TRANSCRIPT_SLICE } from '../constants'

export interface NotesTemplateSection {
  title: string
  instructions: string
}

/**
 * Normalize a mode's stored notesTemplate into the {title, instructions}
 * pairs the summary prompt sends to the model. Sections without a title are
 * dropped; a missing/blank instruction is preserved as an empty string so the
 * section still appears as a heading hint.
 */
export function notesTemplateSections(
  notesTemplate: Array<{ title: string; instructions?: string }> | null | undefined,
): NotesTemplateSection[] {
  if (!notesTemplate?.length) return []
  return notesTemplate
    .filter((section) => section.title)
    .map((section) => ({
      title: section.title,
      instructions: section.instructions?.trim() ?? '',
    }))
}

export function buildSessionTitlePrompt(transcript: string): string {
  return `<task>Write a 3-7 word title for this session transcript. Output ONLY the title text.</task>

<rules>
- Ground the title in what people actually said. Do not invent a meeting type, product, or industry that is never named.
- Casual chat, a demo, or a YouTube video on a call is a valid topic. Do not upgrade it into a "platform" or "efficiency" discussion.
- Words like "train" or numbers do not mean AI/ML unless those words appear.
</rules>

<transcript>
${transcript.slice(0, TITLE_TRANSCRIPT_SLICE)}
</transcript>

<examples>
Good: "YouTube video call test", "Q4 sales review", "Catch-up with Sam"
Bad: "AI/ML Platform Testing and Training Efficiency Discussion" (domain not in the transcript)
Bad: "I'd be happy to help...", "Here's a title:", "The conversation is about..."
</examples>

Title:`
}

export interface MeetingPromptContext {
  /** YYYY-MM-DD in Europe/Moscow; deadlines are resolved against it. */
  dateIso: string
  /** e.g. "понедельник, 7 декабря 2026 г., 12:31–13:15 (МСК)" */
  dateLabel: string
  calendarTitle: string | null
  organizer: string | null
  attendees: string[]
  /** The person speaking on the microphone ("Я"/mic lines). */
  owner: string
}

/**
 * Meeting facts for the prompt. Everything here is metadata, not something
 * that was said: the model uses it to name people and resolve dates only.
 */
export function buildMeetingContextBlock(meeting: MeetingPromptContext): string {
  const lines = [
    `- Date and time: ${meeting.dateLabel}; ISO date ${meeting.dateIso}.`,
    `- The microphone speaker (lines labelled "${meeting.owner}") is ${meeting.owner}, the owner of these notes.`,
  ]
  if (meeting.calendarTitle) lines.push(`- Calendar event: «${meeting.calendarTitle}».`)
  if (meeting.organizer) lines.push(`- Organizer: ${meeting.organizer}.`)
  if (meeting.attendees.length) lines.push(`- Invited attendees: ${meeting.attendees.join('; ')}.`)
  return `\n\nMEETING CONTEXT (calendar metadata, not speech; use it to name people and resolve dates, do not invent attendance or topics from it):\n${lines.join('\n')}\n- Other speakers appear as "Speaker N" or by a recognised name. Match them to attendees only when the transcript makes it clear (they are addressed by name, introduce themselves, etc.).`
}

/** Instructions for the trailing machine-readable action block. */
export function buildActionBlockInstructions(owner: string, dateIso: string | null): string {
  return `

ACTION BLOCK — after the markdown notes, end your answer with exactly one fenced block, even when there are no tasks:
\`\`\`raven-actions
{"action_items":[{"task":"…","owner":"имя из участников или «не назначен»","is_anton":"yes|likely|no|unknown","is_anton_confidence":0.0,"deadline_raw":"как прозвучало или null","deadline":"YYYY-MM-DD или null","context":"зачем / критерий готовности","evidence":"короткая цитата или mm:ss"}]}
\`\`\`
Rules for the block:
- One entry per task already listed in the notes; same wording, Russian. Empty list "[]" when nobody committed to anything.
- is_anton refers to ${owner}: "yes" — ${owner} committed himself ("я сделаю", "беру") or was asked by name and agreed; "likely" — the owner is described by role ("докладчик", "ведущий") and that is ${owner} in this transcript; "no" — clearly someone else; "unknown" — cannot tell.
- is_anton_confidence is 0..1 for that judgement.
- deadline: an ISO date only when it is unambiguous${dateIso ? ` relative to the meeting date ${dateIso}` : ''}; otherwise null and keep deadline_raw.
- Valid JSON: double quotes, no comments, no trailing commas.`
}

export function buildSessionSummaryPrompt(opts: {
  transcript: string
  slice: number
  modeName?: string | null
  notesSections?: NotesTemplateSection[]
  screenshotCount?: number
  meeting?: MeetingPromptContext | null
}): string {
  const sections = (opts.notesSections ?? []).filter((section) => section.title)
  const modeLine = opts.modeName
    ? `\nSession mode name (do not let this invent a topic): ${opts.modeName}`
    : ''
  const sectionsBlock = sections.length
    ? `\n\nNOTES TEMPLATE — the user set up these sections for this mode. Use each section the transcript supports and follow its guidance. Skip a section only when the transcript genuinely has nothing for it:\n${sections
        .map((section) =>
          section.instructions ? `- ${section.title}: ${section.instructions}` : `- ${section.title}`,
        )
        .join('\n')}`
    : ''
  const count = opts.screenshotCount ?? 0
  const screenshotsBlock = count > 0
    ? `\n\nSCREENSHOTS: ${count} screenshot${count === 1 ? ' is' : 's are'} attached in the order of the [Screenshot N · mm:ss] markers in the transcript. The user pasted them during the call on purpose; what they show was on screen at that moment and counts as a fact of the session. Use them, but do not invent anything they do not show.`
    : ''

  const meetingBlock = opts.meeting ? buildMeetingContextBlock(opts.meeting) : ''
  const actionBlock = buildActionBlockInstructions(opts.meeting?.owner ?? 'the user', opts.meeting?.dateIso ?? null)

  return `Write a title and notes for this transcript.${modeLine}${meetingBlock}${sectionsBlock}${screenshotsBlock}

The transcript may be a meeting, a casual chat, a live demo, or audio from a video playing on the call. Treat it as speech, not as a brief you must complete.

HARD RULES:
- Only state facts that appear in the transcript. Do not infer an industry, product, platform, or meeting purpose that is never named.
- Do not upgrade casual or fragmented speech into corporate or technical jargon. "Train ten minutes a day" is not "AI/ML training" unless those words appear.
- If speakers talk over each other, test a YouTube video, or the audio is incomplete, say that. Do not invent a coherent professional agenda to fill the gaps.
- If there is not enough to recap, use a short What was said section and one line that the transcript is incomplete. Do not pad with Open Questions or Next Steps the speakers did not raise.
- If anyone commits to a task, next step, or deliverable (for example "I'll send the deck", "we'll follow up next week", "due Friday"), you MUST include an "Action items" section listing them with the owner and any deadline that was stated. Only capture commitments that were actually spoken.

FORMAT:
- Title: 5-10 words, no quotes, from the actual topic.
- Use ## headings that fit THIS transcript.
- Bullets starting with "- ".
- **Bold** names and numbers that were actually said.

Respond in this exact format:
TITLE: [your title here]
SUMMARY:
[your markdown summary here]
[the raven-actions block]
${actionBlock}

TRANSCRIPT:
${opts.transcript.slice(0, opts.slice)}`
}
