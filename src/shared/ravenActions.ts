/**
 * The machine-readable action block the notes prompt asks for at the end of
 * every summary:
 *
 * ```raven-actions
 * {"action_items":[{"task":"…","owner":"…","is_anton":"yes","is_anton_confidence":0.9,
 *   "deadline_raw":"в пятницу","deadline":"2026-12-11","context":"…","evidence":"…"}]}
 * ```
 *
 * extractRavenActions strips the block from the visible summary and returns
 * the items in the ActionItem shape (owner → assignee) for action_items_json.
 */
import { parseActionItems, type ActionItem } from './actionItems'

const BLOCK = /```\s*raven-actions\s*\n([\s\S]*?)```/i
const UNTERMINATED = /```\s*raven-actions\s*\n([\s\S]*)$/i

export interface RavenActionsResult {
  summary: string
  /** null when the block is missing or malformed (keep any previous items). */
  items: ActionItem[] | null
}

export function extractRavenActions(summary: string): RavenActionsResult {
  const match = summary.match(BLOCK) ?? summary.match(UNTERMINATED)
  if (!match) return { summary, items: null }
  const cleaned = summary.replace(match[0], '').replace(/\n{3,}/g, '\n\n').trim()
  let data: unknown
  try {
    data = JSON.parse(match[1].trim())
  } catch {
    return { summary: cleaned, items: null }
  }
  const list = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { action_items?: unknown }).action_items)
      ? (data as { action_items: unknown[] }).action_items
      : null
  if (!list) return { summary: cleaned, items: null }
  const mapped = list.map((entry, index) => {
    if (!entry || typeof entry !== 'object') return entry
    const record = entry as Record<string, unknown>
    return { n: index + 1, ...record, assignee: record.assignee ?? record.owner ?? null }
  })
  return { summary: cleaned, items: parseActionItems(JSON.stringify(mapped)) }
}
