import { app, safeStorage, shell } from 'electron'
import { createHash, createPublicKey, randomBytes, randomUUID, verify, type JsonWebKey } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import type { ChatGptSlot, ChatGptStatus } from '../../../shared/chatGpt'

const ISSUER = 'https://auth.openai.com'
const RESOURCE = 'https://api.openai.com/v1'
const PLAN_SCOPE = 'chatgpt.tokens.use.direct'
const CALLBACK = '/auth/callback'
const HTTP_TIMEOUT = 15_000

interface Tokens {
  access: string
  refresh: string
  idToken: string
  expiresAt: number
}

interface Registration {
  clientId: string
  subject: string
  email: string
  tokens?: Tokens
  models: ChatGptStatus['models']
  assist: string
  notes: string
}

interface AuthState {
  hostId: string
  registration?: Registration
}

let state: AuthState | undefined
let signingIn: Promise<ChatGptStatus> | undefined
let refresh: Promise<string> | undefined
let signingOut = false

function path() {
  return join(app.getPath('userData'), 'chatgpt-oauth.enc')
}

function read(): AuthState {
  if (state) return state
  try {
    const raw = readFileSync(path())
    state = JSON.parse(safeStorage.decryptString(raw)) as AuthState
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('Could not read the saved ChatGPT sign-in.')
    }
    state = { hostId: `urn:uuid:${randomUUID()}` }
  }
  return state
}

function save(value: AuthState): void {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure storage is unavailable.')
  const target = path()
  const temp = `${target}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, safeStorage.encryptString(JSON.stringify(value)), { mode: 0o600, flag: 'wx' })
    renameSync(temp, target)
  } finally {
    rmSync(temp, { force: true })
  }
  state = value
}

export function chatGptStatus(): ChatGptStatus {
  const record = read().registration
  if (!record?.tokens) return { connected: false, models: [] }
  return { connected: true, email: record.email, models: record.models, assist: record.assist, notes: record.notes }
}

function randomSecret(): string {
  return randomBytes(32).toString('base64url')
}

async function authorization(current: AuthState) {
  const state = randomSecret()
  const nonce = randomSecret()
  const verifier = randomSecret()
  const savedClient = current.registration?.clientId
  let redirect = ''
  let timeout: ReturnType<typeof setTimeout> | undefined
  let settle: (result: { code: string; clientId: string }) => void
  let fail: (error: Error) => void
  const callback = new Promise<{ code: string; clientId: string }>((resolve, reject) => {
    settle = resolve
    fail = reject
  })
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || !req.url?.startsWith(`${CALLBACK}?`)) {
      res.writeHead(400).end('Invalid Raven sign-in request.')
      return
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.searchParams.get('state') !== state) {
      res.writeHead(400).end('Invalid Raven sign-in request.')
      return
    }
    const code = url.searchParams.get('code')
    const issued = url.searchParams.get('client_id')
    const clientId = issued || savedClient
    if (url.searchParams.has('error') || !code || !clientId || !/^oaiapp_[\w-]+$/.test(clientId) || (savedClient && clientId !== savedClient)) {
      res.writeHead(400).end('ChatGPT sign-in was declined or could not be completed. Return to Raven.')
      fail(new Error('ChatGPT sign-in was declined or could not be completed.'))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      .end('ChatGPT authorization received. Return to Raven to finish connecting.', () => settle({ code, clientId }))
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Could not start ChatGPT sign-in.')
    redirect = `http://127.0.0.1:${address.port}${CALLBACK}`
    const url = new URL(`${ISSUER}/api/accounts/authorize`)
    url.search = new URLSearchParams({
      client_id: savedClient ?? 'dynamic_agent_client',
      ...(!savedClient ? { agent_name_hint: 'Raven' } : {}),
      ext_agent_host_id: current.hostId,
      response_type: 'code',
      redirect_uri: redirect,
      scope: `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`,
      resource: RESOURCE,
      state,
      nonce,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString()
    timeout = setTimeout(() => fail(new Error('ChatGPT sign-in timed out.')), 180_000)
    const [result] = await Promise.all([callback, shell.openExternal(url.href)])
    return { ...result, redirect, nonce, verifier }
  } finally {
    clearTimeout(timeout)
    server.close()
    server.closeAllConnections()
  }
}

async function exchange(fields: Record<string, string>, previous?: Tokens): Promise<Tokens> {
  const response = await fetch(`${ISSUER}/api/accounts/oauth/token`, {
    method: 'POST',
    body: new URLSearchParams({ ...fields, resource: RESOURCE }),
    signal: AbortSignal.timeout(HTTP_TIMEOUT),
    redirect: 'error',
  })
  if (!response.ok) throw new Error('ChatGPT authorization failed. Reconnect in Settings → Models.')
  const data = await response.json().catch(() => null)
  if (!data) throw new Error('ChatGPT returned an invalid sign-in response.')
  if ((data.scope === undefined && !previous) || (data.scope !== undefined &&
      (typeof data.scope !== 'string' || !data.scope.split(/\s+/).includes(PLAN_SCOPE)))) {
    throw new Error('ChatGPT did not grant access to the subscription.')
  }
  const idToken = data.id_token ?? previous?.idToken
  const refreshToken = data.refresh_token ?? previous?.refresh
  if (typeof data.access_token !== 'string' || !data.access_token || typeof refreshToken !== 'string' ||
      !refreshToken || typeof idToken !== 'string' || !idToken || typeof data.expires_in !== 'number' ||
      !Number.isFinite(data.expires_in) || data.expires_in <= 0 ||
      (typeof data.token_type !== 'string' || data.token_type.toLowerCase() !== 'bearer')) {
    throw new Error('ChatGPT returned an invalid sign-in response.')
  }
  return { access: data.access_token, refresh: refreshToken, idToken, expiresAt: Date.now() + data.expires_in * 1000 }
}

async function verifiedIdentity(token: string, clientId: string, nonce: string) {
  const [encodedHeader, encodedClaims, signature, extra] = token.split('.')
  if (!encodedHeader || !encodedClaims || !signature || extra !== undefined) throw new Error('Invalid ChatGPT identity token.')
  const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString())
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error('Unsupported ChatGPT identity token.')
  const response = await fetch(`${ISSUER}/.well-known/jwks.json`, { signal: AbortSignal.timeout(HTTP_TIMEOUT), redirect: 'error' })
  if (!response.ok) throw new Error('Could not verify the ChatGPT identity.')
  const { keys } = await response.json() as { keys: Array<JsonWebKey & { kid: string }> }
  const jwk = keys.find((key) => key.kid === header.kid && key.kty === 'RSA')
  if (!jwk || !verify('RSA-SHA256', Buffer.from(`${encodedHeader}.${encodedClaims}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(signature, 'base64url'))) {
    throw new Error('Could not verify the ChatGPT identity.')
  }
  const claims = JSON.parse(Buffer.from(encodedClaims, 'base64url').toString())
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  const now = Date.now() / 1000
  if (claims.iss !== ISSUER || !audiences.includes(clientId) ||
      ((audiences.length > 1 || claims.azp !== undefined) && claims.azp !== clientId) ||
      typeof claims.exp !== 'number' || claims.exp <= now || claims.nbf > now || claims.nonce !== nonce ||
      typeof claims.sub !== 'string' || !claims.sub) {
    throw new Error('Could not validate the ChatGPT account.')
  }
  return { subject: claims.sub as string, email: typeof claims.email === 'string' ? claims.email : '' }
}

async function listModels(access: string): Promise<ChatGptStatus['models']> {
  const response = await fetch(`${RESOURCE}/models`, {
    headers: { Authorization: `Bearer ${access}` },
    signal: AbortSignal.timeout(HTTP_TIMEOUT),
    redirect: 'error',
  })
  if (!response.ok) throw new Error('Could not list models for this ChatGPT subscription.')
  const { models } = await response.json()
  if (!Array.isArray(models)) throw new Error('ChatGPT returned an invalid model list.')
  return models.flatMap((model) =>
    model?.visibility === 'list' && typeof model.slug === 'string' && model.slug
      ? [{ id: model.slug, label: typeof model.display_name === 'string' ? model.display_name : model.slug }]
      : [],
  )
}

export function connectChatGpt(): Promise<ChatGptStatus> {
  if (signingOut) throw new Error('Wait for ChatGPT sign-out to finish.')
  if (signingIn) return signingIn
  signingIn = (async () => {
    const current = read()
    save(current)
    const login = await authorization(current)
    const tokens = await exchange({
      grant_type: 'authorization_code', client_id: login.clientId, code: login.code,
      code_verifier: login.verifier, redirect_uri: login.redirect,
    })
    const identity = await verifiedIdentity(tokens.idToken, login.clientId, login.nonce)
    if (current.registration && current.registration.subject !== identity.subject) {
      throw new Error('Choose the original ChatGPT account to reconnect.')
    }
    const models = await listModels(tokens.access)
    if (!models.length) throw new Error('This ChatGPT account has no available models.')
    const assist = models.find(({ id }) => id === current.registration?.assist)?.id ?? models[0].id
    const notes = models.find(({ id }) => id === current.registration?.notes)?.id ?? assist
    save({ ...current, registration: { ...identity, clientId: login.clientId, tokens, models, assist, notes } })
    return chatGptStatus()
  })().finally(() => { signingIn = undefined })
  return signingIn
}

export function selectChatGptModel(slot: ChatGptSlot, id: string): ChatGptStatus {
  const current = read()
  const record = current.registration
  if ((slot !== 'assist' && slot !== 'notes') || !record?.tokens || !record.models.some((model) => model.id === id)) {
    throw new Error('Choose an available ChatGPT model.')
  }
  save({ ...current, registration: { ...record, [slot]: id } })
  return chatGptStatus()
}

export async function chatGptAccessToken(rejected?: string): Promise<string> {
  const current = read()
  const record = current.registration
  if (!record?.tokens || signingOut) throw new Error('Connect ChatGPT in Settings → Models.')
  if (record.tokens.expiresAt > Date.now() + 60_000 && record.tokens.access !== rejected) return record.tokens.access
  if (!refresh) {
    const previous = record.tokens
    refresh = (async () => {
      const tokens = await exchange({ grant_type: 'refresh_token', client_id: record.clientId, refresh_token: previous.refresh }, previous)
      const latest = read()
      if (latest.registration?.tokens !== previous) throw new Error('The ChatGPT sign-in changed. Try again.')
      save({ ...latest, registration: { ...latest.registration, tokens } })
      return tokens.access
    })().finally(() => { refresh = undefined })
  }
  return refresh
}

export async function disconnectChatGpt(forget = false): Promise<{ revoked: boolean }> {
  if (signingIn || signingOut) throw new Error('Wait for the current ChatGPT sign-in operation.')
  signingOut = true
  try {
    await refresh?.catch(() => undefined)
    const current = read()
    const record = current.registration
    if (record?.tokens) save({ ...current, registration: { ...record, tokens: undefined } })
    if (forget) {
      rmSync(path(), { force: true })
      state = undefined
    }
    if (!record?.tokens) return { revoked: true }
    const request = () => fetch(`${ISSUER}/api/accounts/oauth/revoke`, {
      method: 'POST',
      body: new URLSearchParams({ token: record.tokens!.refresh, token_type_hint: 'refresh_token', client_id: record.clientId }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT),
      redirect: 'error',
    }).then((response) => response.ok)
    return { revoked: await request().catch(() => false) }
  } finally {
    signingOut = false
  }
}
