import { vi, describe, it, expect, beforeEach } from 'vitest'

const { mockCreate, mockCtor } = vi.hoisted(() => ({
  mockCreate: vi.fn(),
  mockCtor: vi.fn(),
}))

vi.mock('openai', () => ({
  default: vi.fn(function (opts: unknown) {
    mockCtor(opts)
    return { chat: { completions: { create: mockCreate } } }
  }),
}))

import { ZaiProvider } from '../services/ai/zaiProvider'

const emptyStream = () => ({ [Symbol.asyncIterator]: async function* () {} })
const callbacks = () => ({ onText: vi.fn(), onDone: vi.fn(), onError: vi.fn() })
const PNG = { type: 'image' as const, base64: 'iVBORw0KGgo=', mediaType: 'image/png' }

describe('ZaiProvider', () => {
  it('replaces generateShort images with a note on text-only GLM', async () => {
    const provider = new ZaiProvider('k', 'glm-5.3')
    mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: 'ok' } }] })

    await provider.generateShort({ prompt: 'Summarize', images: [{ base64: 'AAAA', mediaType: 'image/png' }] })

    const payload = mockCreate.mock.calls[0][0] as { messages: Array<{ content: unknown }> }
    expect(payload.messages[0].content).toBe('Summarize\n[Screenshot omitted: this model cannot read images.]')
  })

  beforeEach(() => {
    mockCreate.mockReset()
    mockCtor.mockReset()
  })

  it('has name "zai" and talks to the Z.ai base URL with the Z.ai key', async () => {
    const provider = new ZaiProvider('zai-test-key', 'glm-5.2')
    mockCreate.mockResolvedValueOnce(emptyStream())

    await provider.streamResponse({ system: 'S', messages: [{ role: 'user', content: 'Hi' }] }, callbacks())

    expect(provider.name).toBe('zai')
    expect(mockCtor).toHaveBeenCalledWith({ apiKey: 'zai-test-key', baseURL: 'https://api.z.ai/api/paas/v4/' })
  })

  it('streams with max_tokens and an explicit thinking switch, never OpenAI-only params', async () => {
    const provider = new ZaiProvider('k', 'glm-5.2', 'low')
    mockCreate.mockResolvedValueOnce(emptyStream())

    await provider.streamResponse(
      { system: 'S', messages: [{ role: 'user', content: 'Hi' }], maxTokens: 256 },
      callbacks(),
    )

    const payload = mockCreate.mock.calls[0][0] as Record<string, unknown>
    expect(payload.model).toBe('glm-5.2')
    expect(payload.max_tokens).toBe(256)
    expect(payload).not.toHaveProperty('max_completion_tokens')
    expect(payload).not.toHaveProperty('reasoning_effort')
    expect(payload.thinking).toEqual({ type: 'disabled' })
    expect(payload.stream).toBe(true)
  })

  it('enables thinking for effort high', async () => {
    const provider = new ZaiProvider('k', 'glm-5.1', 'high')
    mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: ' ok ' } }] })

    const text = await provider.generateShort({ prompt: 'title' })

    const payload = mockCreate.mock.calls[0][0] as Record<string, unknown>
    expect(text).toBe('ok')
    expect(payload.thinking).toEqual({ type: 'enabled' })
    expect(payload.max_tokens).toBe(128000)
    expect(payload).not.toHaveProperty('max_completion_tokens')
  })

  it('sends reasoning_effort with thinking on for GLM-5.3 Flash (Notes default)', async () => {
    const provider = new ZaiProvider('k', 'glm-5.3-flash', 'low')
    mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: 'TITLE: t' } }] })

    await provider.generateShort({ prompt: 'notes' })

    const payload = mockCreate.mock.calls[0][0] as Record<string, unknown>
    expect(payload.thinking).toEqual({ type: 'enabled' })
    expect(payload.reasoning_effort).toBe('low')
  })

  it('keeps image_url parts for GLM-5.3 Flash', async () => {
    const provider = new ZaiProvider('k', 'glm-5.3-flash')
    mockCreate.mockResolvedValueOnce(emptyStream())

    await provider.streamResponse(
      { system: 'S', messages: [{ role: 'user', content: [{ type: 'text', text: 'Look' }, PNG] }] },
      callbacks(),
    )

    const payload = mockCreate.mock.calls[0][0] as { messages: Array<{ role: string; content: unknown }> }
    expect(payload.messages[1].content).toEqual([
      { type: 'text', text: 'Look' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
    ])
  })

  it('replaces screenshots with a note for text-only GLM models', async () => {
    const provider = new ZaiProvider('k', 'glm-5.2')
    mockCreate.mockResolvedValueOnce(emptyStream())

    await provider.streamResponse(
      { system: 'S', messages: [{ role: 'user', content: [{ type: 'text', text: 'What is on screen?' }, PNG] }] },
      callbacks(),
    )

    const payload = mockCreate.mock.calls[0][0] as { messages: Array<{ role: string; content: unknown }> }
    expect(payload.messages[1]).toEqual({
      role: 'user',
      content: 'What is on screen?\n[Screenshot omitted: this model cannot read images.]',
    })
  })

  it('keeps image_url parts for GLM-5V', async () => {
    const provider = new ZaiProvider('k', 'glm-5v-turbo')
    mockCreate.mockResolvedValueOnce(emptyStream())

    await provider.streamResponse(
      { system: 'S', messages: [{ role: 'user', content: [{ type: 'text', text: 'Look' }, PNG] }] },
      callbacks(),
    )

    const payload = mockCreate.mock.calls[0][0] as { messages: Array<{ role: string; content: unknown }> }
    expect(payload.messages[1].content).toEqual([
      { type: 'text', text: 'Look' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
    ])
  })

  it('reports a bad key as a Z.ai key, not an OpenAI key', async () => {
    const provider = new ZaiProvider('bad', 'glm-5.2')
    mockCreate.mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { status: 401 }))
    const cb = callbacks()

    await expect(
      provider.streamResponse({ system: 'S', messages: [{ role: 'user', content: 'Hi' }] }, cb),
    ).rejects.toThrow('unauthorized')

    expect(cb.onError).toHaveBeenCalledWith('Invalid Z.ai API key. Check settings.')
  })
})

import { OpenCodeGoProvider, OPENCODE_GO_BASE_URL } from '../services/ai/openCodeGoProvider'

it('routes Go completions and streaming to OpenCode with max reasoning and stable session headers', async () => {
  const provider = new OpenCodeGoProvider('go-test-key', 'glm-5.3-flash', 'max')
  mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: 'Готово' } }] })
  expect(await provider.generateShort({ prompt: 'Summarize' })).toBe('Готово')
  expect(mockCtor).toHaveBeenLastCalledWith(expect.objectContaining({ apiKey: 'go-test-key', baseURL: OPENCODE_GO_BASE_URL, defaultHeaders: { 'User-Agent': 'Raven/2.5.0', 'x-opencode-session': expect.any(String) } }))
  expect(mockCreate).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'glm-5.3-flash', reasoning_effort: 'max', max_tokens: expect.any(Number), thinking: { type: 'enabled' } }))
  const session = mockCtor.mock.lastCall?.[0].defaultHeaders['x-opencode-session']
  mockCreate.mockResolvedValueOnce(emptyStream())
  const cb = callbacks()
  await provider.streamResponse({ system: 'Assist', messages: [{ role: 'user', content: 'Help' }] }, cb)
  expect(mockCreate).toHaveBeenLastCalledWith(expect.objectContaining({ stream: true, reasoning_effort: 'max' }))
  expect(mockCtor.mock.lastCall?.[0].defaultHeaders['x-opencode-session']).toBe(session)
  expect(cb.onDone).toHaveBeenCalledOnce()
})
