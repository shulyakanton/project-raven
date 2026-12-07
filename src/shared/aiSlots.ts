/**
 * Live assist vs notes vs system memory.
 *
 * Memory is not a Settings slot. A weak compact poisons Assist for the
 * rest of the session, so this is Sonnet-class, not Haiku/Luna. Still
 * hits the Live assist vendor's key:
 * Anthropic → Claude Sonnet 5, OpenAI → GPT-5.6 Terra, Z.ai → GLM-5.1.
 *
 * Unset notes* still defaults to the cheap models (Haiku / Luna).
 */

export type AIProviderName = 'anthropic' | 'openai' | 'zai' | 'ollama' | 'local-gpt' | 'opencode-go'

export interface SummaryModelOptions {
  defaultLabel: string
  models: Array<{ id: string; label: string }>
}

/** Display and fallback order. Anthropic first: it is the app default. */
export const AI_PROVIDERS: readonly AIProviderName[] = ['anthropic', 'openai', 'zai', 'ollama', 'local-gpt', 'opencode-go']

export const PROVIDER_LABELS: Record<AIProviderName, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  'opencode-go': 'OpenCode Go',
  zai: 'Z.ai',
  ollama: 'Ollama Cloud',
  'local-gpt': 'Gemma 4',
}

export function summaryModelLabel(provider: AIProviderName | 'chatgpt', label: string): string {
  const name = provider === 'chatgpt' ? 'ChatGPT' : PROVIDER_LABELS[provider]
  return label.includes(name) ? label : name + ' · ' + label
}

export type AIProviderKeyField = 'anthropicApiKey' | 'openaiApiKey' | 'zaiApiKey' | 'ollamaApiKey' | 'localGptApiKey' | 'opencodeGoApiKey'

/** Store field holding each vendor's key. Never fall back to another vendor's key. */
export const PROVIDER_API_KEY_FIELD: Record<AIProviderName, AIProviderKeyField> = {
  anthropic: 'anthropicApiKey',
  openai: 'openaiApiKey',
  'opencode-go': 'opencodeGoApiKey',
  zai: 'zaiApiKey',
  ollama: 'ollamaApiKey',
  'local-gpt': 'localGptApiKey',
}

export const NOTES_FAST_MODELS: Record<AIProviderName, string> = {
  anthropic: 'claude-haiku-4-5',
  openai: 'gpt-5.6-luna',
  'opencode-go': 'glm-5.3-flash',
  zai: 'glm-5.3-flash',
  ollama: 'glm-5.3-flash',
  'local-gpt': 'detmir-gpt',
}

/** System memory compact. Not user-configurable. Not the notes cheap default. */
export const MEMORY_MODELS: Record<AIProviderName, string> = {
  anthropic: 'claude-sonnet-5',
  openai: 'gpt-5.6-terra',
  'opencode-go': 'glm-5.3-flash',
  zai: 'glm-5.1',
  ollama: 'glm-5.3-flash',
  'local-gpt': 'detmir-gpt',
}

export function parseAIProviderName(value: unknown): AIProviderName | null {
  return (AI_PROVIDERS as readonly unknown[]).includes(value) ? (value as AIProviderName) : null
}

/** notesProvider if set, else assist aiProvider, else Anthropic. */
export function resolveNotesProvider(notesProvider: unknown, aiProvider: unknown): AIProviderName {
  return parseAIProviderName(notesProvider) ?? parseAIProviderName(aiProvider) ?? 'anthropic'
}

/** Catalog id if the user picked a notes model; otherwise the cheap default. */
export function resolveNotesModel(
  provider: AIProviderName,
  notesModel: unknown,
  catalog: readonly string[],
): string {
  const requested = typeof notesModel === 'string' ? notesModel.trim() : ''
  if (requested && catalog.includes(requested)) return requested
  return NOTES_FAST_MODELS[provider]
}

export function notesSlotIsExplicit(notesProvider: unknown, notesModel: unknown): boolean {
  const model = typeof notesModel === 'string' ? notesModel.trim() : ''
  return parseAIProviderName(notesProvider) !== null && model.length > 0
}

/** Notes Settings picker. Live assist uses the full catalog. */
export function resolveSettingsPickerModel(
  provider: AIProviderName,
  requested: unknown,
): string {
  const id = typeof requested === 'string' ? requested.trim() : ''
  if (provider === 'opencode-go' && (id === 'glm-5.3-flash' || id === 'glm-5.3')) return id
  return id === NOTES_FAST_MODELS[provider] ? id : NOTES_FAST_MODELS[provider]
}

export type NotesEffort = 'none' | 'low' | 'high' | 'max'

/**
 * Notes effort when none is stored. GLM-5.3 Flash skips reasoning at low and
 * gets facts wrong, so Z.ai notes think by default. Haiku has no effort API.
 */
export const NOTES_DEFAULT_EFFORT: Record<AIProviderName, NotesEffort> = {
  anthropic: 'low',
  openai: 'low',
  'opencode-go': 'max',
  zai: 'high',
  ollama: 'none',
  'local-gpt': 'low',
}

/** Notes effort: none/low/high; anything else falls back to the vendor default. */
export function resolveSettingsPickerEffort(
  requested: unknown,
  provider: AIProviderName = 'anthropic',
): NotesEffort {
  if (provider === 'opencode-go' && requested === 'max') return 'max'
  return requested === 'none' || requested === 'low' || requested === 'high'
    ? requested
    : NOTES_DEFAULT_EFFORT[provider]
}

/** Live-assist vendor only. Ignores notesProvider / notesModel. */
export function resolveMemoryProvider(aiProvider: unknown): AIProviderName {
  return parseAIProviderName(aiProvider) ?? 'anthropic'
}

export function resolveMemoryModel(aiProvider: unknown): string {
  return MEMORY_MODELS[resolveMemoryProvider(aiProvider)]
}
