export type ChatGptSlot = 'assist' | 'notes'

export interface ChatGptStatus {
  connected: boolean
  email?: string
  models: Array<{ id: string; label: string }>
  assist?: string
  notes?: string
}
