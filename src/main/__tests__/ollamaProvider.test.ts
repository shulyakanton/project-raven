import { beforeEach, describe, expect, it, vi } from 'vitest'
const { create, ctor } = vi.hoisted(() => ({ create: vi.fn(), ctor: vi.fn() }))
vi.mock('openai', () => ({ default: vi.fn(function (options: unknown) {
  ctor(options)
  return { chat: { completions: { create } } }
}) }))
import { clearProviderCache, getProvider } from '../services/ai/providerFactory'
import { validateKeys } from '../validators'
import { planLlmKeyValidation } from '../../renderer/src/lib/llmKeys'
import { modelAcceptsImages } from '../../shared/screenshots'

beforeEach(() => clearProviderCache())
describe('Ollama Cloud', () => {
  it('streams Assist from Ollama with compatible parameters and without unsupported images', async () => {
    create.mockImplementation(async function* () {
      yield { choices: [{ delta: { content: 'Привет' } }] }
      yield { choices: [{ delta: { content: '!' } }] }
    })
    const provider = getProvider({ provider: 'ollama', apiKey: 'test-key', model: 'glm-5.2' })
    const cb = { onText: vi.fn(), onDone: vi.fn(), onError: vi.fn() }
    await provider.streamResponse({ system: 'Russian', messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }, { type: 'image', base64: 'AAAA', mediaType: 'image/png' }] }] }, cb)
    expect(ctor).toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'https://ollama.com/v1', apiKey: 'test-key' }))
    const body = create.mock.calls[0][0]
    expect(body).toMatchObject({ model: 'glm-5.2', stream: true, max_tokens: 8192 })
    expect(body).not.toHaveProperty('reasoning_effort')
    expect(body).not.toHaveProperty('max_completion_tokens')
    expect(JSON.stringify(body)).not.toContain('AAAA')
    expect(cb.onDone).toHaveBeenCalledWith('Привет!')
    expect(modelAcceptsImages('ollama', 'glm-5.2')).toBe(false)
  })
  it('generates notes with the same provider', async () => {
    create.mockResolvedValue({ choices: [{ message: { content: ' Конспект ' } }] })
    const provider = getProvider({ provider: 'ollama', apiKey: 'test-key', model: 'glm-5.2' })
    expect(await provider.generateShort({ prompt: 'Summarize', maxTokens: 80 })).toBe('Конспект')
    expect(create.mock.calls[0][0]).toMatchObject({ model: 'glm-5.2' })
  })
  it('probes chat auth and rejects bad primary credentials', async () => {
    create.mockRejectedValue(Object.assign(new Error('Unauthorized'), { status: 401 }))
    expect(await validateKeys('', 'ollama', 'bad-key')).toMatchObject({ valid: false, aiError: 'Invalid Ollama Cloud API key.' })
    expect(create.mock.calls[0][0]).toMatchObject({ model: 'glm-5.3-flash', max_tokens: 1, stream: false })
    create.mockResolvedValue({ choices: [] })
    expect(await validateKeys('', 'ollama', 'valid-key')).toEqual({ valid: true })
    expect(planLlmKeyValidation({ ollama: ' key ' })).toEqual({ primary: 'ollama', primaryKey: 'key' })
  })
  it('reports a secondary Ollama failure without losing the primary result', async () => {
    create.mockImplementation((body: { model: string }) => body.model === 'glm-5.3-flash'
      ? Promise.reject(Object.assign(new Error('Unauthorized'), { status: 401 }))
      : Promise.resolve({ choices: [] }))
    expect(await validateKeys('', 'local-gpt', 'gemma-key', { gemma4BaseUrl: 'https://example.test/v1', ollamaKey: 'bad-key' })).toMatchObject({
      valid: false, aiError: undefined, ollamaError: 'Invalid Ollama Cloud API key.',
    })
  })

  it('applies the selected output language to Assist and notes', async () => {
    const provider = getProvider({ provider: 'ollama', apiKey: 'test-key', model: 'glm-5.3-flash', outputLanguage: 'ru' })
    create.mockResolvedValue({ choices: [{ message: { content: 'Конспект' } }] })
    await provider.generateShort({ prompt: 'Summarize' })
    expect(create.mock.calls[0][0].messages[0]).toMatchObject({ role: 'system', content: expect.stringContaining('Russian') })
    create.mockImplementation(async function* () { yield { choices: [{ delta: { content: 'Ответ' } }] } })
    await provider.streamResponse({ system: 'Be helpful', messages: [] }, { onText: vi.fn(), onDone: vi.fn(), onError: vi.fn() })
    expect(create.mock.calls[1][0].messages[0].content).toContain('Russian')
  })

})
