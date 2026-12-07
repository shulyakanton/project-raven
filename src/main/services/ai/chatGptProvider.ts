import OpenAI from 'openai'
import type { ResponseInput } from 'openai/resources/responses/responses'
import type { AIMessage, AIProvider, StreamCallbacks } from './types'
import { chatGptAccessToken } from './chatGptAuth'

function requestError(code: string | null | undefined, status?: number): Error {
  if (code === 'subscription_sharing_usage_limit_exceeded' || status === 429) {
    return new Error('ChatGPT usage limit reached. Try again when your limit resets.')
  }
  if (code === 'subscription_sharing_usage_unavailable' || status === 403) {
    return new Error('ChatGPT subscription access is unavailable. Check the account and permissions in Settings → Models.')
  }
  if (status === 401) return new Error('Reconnect ChatGPT in Settings → Models.')
  return new Error('ChatGPT could not complete the response.')
}

export class ChatGptProvider implements AIProvider {
  readonly name = 'openai' as const

  constructor(readonly model: string, private readonly outputLanguage?: string) {}

  private async response(system: string | undefined, messages: AIMessage[], onText?: (text: string) => void): Promise<string> {
    const language = this.outputLanguage && /^[a-z]{2,3}$/.test(this.outputLanguage)
      ? new Intl.DisplayNames(['en'], { type: 'language' }).of(this.outputLanguage)
      : undefined
    const instructions = language
      ? [system, `Respond in ${language}. Keep names, code and direct quotations in their original language. Preserve required output formats and JSON field names.`].filter(Boolean).join('\n\n')
      : system
    const input: ResponseInput = messages.map(({ role, content }) => ({
      role,
      content: typeof content === 'string' ? content : role === 'assistant'
        ? content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n')
        : content.map((part) => part.type === 'text'
          ? { type: 'input_text' as const, text: part.text }
          : { type: 'input_image' as const, image_url: `data:${part.mediaType};base64,${part.base64}`, detail: 'auto' as const }),
    }))
    const openStream = (apiKey: string) => {
      const client = new OpenAI({ apiKey, baseURL: 'https://api.openai.com/v1', maxRetries: 0, timeout: 90_000, organization: null, project: null })
      return client.responses.create({ model: this.model, instructions, input, store: false, stream: true },
        { fetchOptions: { redirect: 'error' } })
    }
    const token = await chatGptAccessToken()
    let fullText = ''
    try {
      const stream = await openStream(token).catch(async (error: unknown) => {
        if (error instanceof OpenAI.APIError && error.status === 401) {
          return openStream(await chatGptAccessToken(token))
        }
        throw error
      })
      for await (const event of stream) {
        if (event.type === 'response.output_text.delta') {
          fullText += event.delta
          onText?.(event.delta)
        } else if (event.type === 'response.completed') {
          return fullText
        } else if (event.type === 'response.failed') {
          throw requestError(event.response.error?.code)
        } else if (event.type === 'error') {
          throw requestError(event.code)
        } else if (event.type === 'response.incomplete') {
          throw new Error('ChatGPT returned an incomplete response.')
        }
      }
    } catch (error) {
      if (error instanceof OpenAI.APIError) throw requestError(error.code, error.status)
      if (error instanceof Error && error.message.startsWith('ChatGPT')) throw error
      throw new Error('Could not reach ChatGPT. Try again.')
    }
    throw new Error('The ChatGPT response ended before completion.')
  }

  async streamResponse(params: Parameters<AIProvider['streamResponse']>[0], callbacks: StreamCallbacks): Promise<void> {
    try {
      callbacks.onDone(await this.response(params.system, params.messages, callbacks.onText))
    } catch (error) {
      callbacks.onError(error instanceof Error ? error.message : 'ChatGPT could not complete the response.')
      throw error
    }
  }

  async generateShort(params: Parameters<AIProvider['generateShort']>[0]): Promise<string> {
    const content: AIMessage['content'] = params.images?.length
      ? [{ type: 'text', text: params.prompt }, ...params.images.map((image) => ({ type: 'image' as const, ...image }))]
      : params.prompt
    return (await this.response(params.system, [{ role: 'user', content }])).trim()
  }
}
