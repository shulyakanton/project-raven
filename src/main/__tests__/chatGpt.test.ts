import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({ profile: '', openExternal: vi.fn() }))
vi.mock('electron', () => ({
  app: { getPath: () => electron.profile },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString(),
  },
  shell: { openExternal: electron.openExternal },
}))

import { chatGptStatus, connectChatGpt, disconnectChatGpt, selectChatGptModel } from '../services/ai/chatGptAuth'
import { ChatGptProvider } from '../services/ai/chatGptProvider'

it('validates a loopback sign-in, rotates credentials once, and uses Responses for both slots', async () => {
  electron.profile = mkdtempSync(join(tmpdir(), 'raven-chatgpt-test-'))
  const actualFetch = globalThis.fetch
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const issuer = 'https://auth.openai.com'
  const clientId = 'oaiapp_test'
  let nonce = ''
  let challenge = ''
  let refreshes = 0
  let terminalEvent = 'response.completed'
  const requests: Array<{ model: string; store: boolean; stream: boolean }> = []

  electron.openExternal.mockImplementation(async (href: string) => {
    const url = new URL(href)
    expect(url.origin).toBe(issuer)
    expect(url.searchParams.get('client_id')).toBe('dynamic_agent_client')
    nonce = url.searchParams.get('nonce')!
    challenge = url.searchParams.get('code_challenge')!
    const callback = new URL(url.searchParams.get('redirect_uri')!)
    expect(callback.hostname).toBe('127.0.0.1')
    callback.search = new URLSearchParams({ code: 'code', client_id: clientId, state: 'wrong' }).toString()
    expect((await actualFetch(callback)).status).toBe(400)
    callback.searchParams.set('state', url.searchParams.get('state')!)
    expect((await actualFetch(callback)).status).toBe(200)
  })

  function idToken() {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const unsigned = `${encode({ alg: 'RS256', kid: 'test' })}.${encode({
      iss: issuer, aud: clientId, sub: 'account', email: 'raven@example.test', nonce,
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}`
    return `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`
  }

  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (String(url).endsWith('/oauth/token')) {
      const form = new URLSearchParams(init.body as URLSearchParams)
      expect(form.get('client_id')).toBe(clientId)
      expect(form.get('resource')).toBe('https://api.openai.com/v1')
      const isRefresh = form.get('grant_type') === 'refresh_token'
      if (isRefresh) {
        refreshes++
        expect(form.get('refresh_token')).toBe('original-refresh')
      } else {
        expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(challenge)
      }
      return Response.json({
        access_token: isRefresh ? 'new-access' : 'old-access',
        refresh_token: isRefresh ? 'rotated-refresh' : 'original-refresh',
        id_token: idToken(), expires_in: isRefresh ? 3600 : 30, token_type: 'Bearer',
        scope: 'openid resource.invoke chatgpt.tokens.use.direct',
      })
    }
    if (String(url).endsWith('/jwks.json')) {
      return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test' }] })
    }
    if (String(url).endsWith('/models')) {
      return Response.json({ models: ['assist-model', 'notes-model'].map((slug) => ({ slug, visibility: 'list' })) })
    }
    if (String(url).endsWith('/responses')) {
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer new-access')
      requests.push(JSON.parse(init.body as string))
      return new Response(`data: {"type":"response.output_text.delta","delta":"Готово"}\n\ndata: {"type":"${terminalEvent}"}\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } })
    }
    if (String(url).endsWith('/oauth/revoke')) {
      expect(new URLSearchParams(init.body as URLSearchParams).get('token')).toBe('rotated-refresh')
      return new Response(null, { status: 200 })
    }
    throw new Error('Unexpected request')
  })

  try {
    expect(chatGptStatus().connected).toBe(false)
    const connection = await connectChatGpt()
    expect(connection).toMatchObject({ connected: true, email: 'raven@example.test', assist: 'assist-model' })
    expect(JSON.stringify(connection)).not.toContain('old-access')
    expect(selectChatGptModel('notes', 'notes-model').notes).toBe('notes-model')
    expect(statSync(join(electron.profile, 'chatgpt-oauth.enc')).mode & 0o777).toBe(0o600)

    const callbacks = { onText: vi.fn(), onDone: vi.fn(), onError: vi.fn() }
    const [, notes] = await Promise.all([
      new ChatGptProvider('assist-model', 'ru').streamResponse({ system: 'Assist', messages: [{ role: 'user', content: 'Тест' }] }, callbacks),
      new ChatGptProvider('notes-model').generateShort({ prompt: 'Саммари' }),
    ])
    expect(notes).toBe('Готово')
    expect(callbacks.onDone).toHaveBeenCalledWith('Готово')
    expect(refreshes).toBe(1)
    expect(requests).toHaveLength(2)
    expect(requests.map((request) => request.model).sort()).toEqual(['assist-model', 'notes-model'])
    expect(requests.every((request) => request.store === false && request.stream === true)).toBe(true)
    expect(readFileSync(join(electron.profile, 'chatgpt-oauth.enc'), 'utf8')).toContain('rotated-refresh')

    terminalEvent = 'response.incomplete'
    await expect(new ChatGptProvider('notes-model').generateShort({ prompt: 'Саммари' })).rejects.toThrow('incomplete')
    expect(await disconnectChatGpt()).toEqual({ revoked: true })
    expect(chatGptStatus().connected).toBe(false)
    expect(readFileSync(join(electron.profile, 'chatgpt-oauth.enc'), 'utf8')).not.toContain('rotated-refresh')
  } finally {
    vi.unstubAllGlobals()
    rmSync(electron.profile, { recursive: true, force: true })
  }
})
