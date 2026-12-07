import { EventEmitter } from 'node:events'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mock = vi.hoisted(() => ({
  profiles: vi.fn(), sample: vi.fn(), saveSample: vi.fn(), saveProfile: vi.fn(), forget: vi.fn(), scope: vi.fn(), session: vi.fn(),
  fork: vi.fn(), chmod: vi.fn(),
}))
vi.mock('electron', () => ({ app: { isPackaged: false }, utilityProcess: { fork: mock.fork } }))
vi.mock('../database', () => ({ databaseService: {
  getVoiceProfiles: mock.profiles, getVoiceSample: mock.sample, saveVoiceSample: mock.saveSample, saveVoiceProfile: mock.saveProfile,
  forgetVoiceProfile: mock.forget, getVoiceMemoryScope: mock.scope, getSession: mock.session,
} }))
vi.mock('node:fs', () => ({ existsSync: () => true, readFileSync: () => Buffer.from('model'), chmodSync: mock.chmod }))
vi.mock('node:crypto', () => ({ randomUUID: () => 'profile-new', createHash: () => ({ update: () => ({ digest: () => '1a331345f04805badbb495c775a6ddffcdd1a732567d5ec8b3d5749e3c7a5e4b' }) }) }))
import { voiceMemory, matchVoice, normalizedVoice, VOICE_MODEL_ID } from '../voiceMemory'

const vector = (index: number) => Array.from({ length: 512 }, (_, i) => i === index ? 1 : 0)
const profile = (id: string, index: number) => ({ id, name: id, modelId: VOICE_MODEL_ID, embeddings: [vector(index)] })
const pcm = Buffer.alloc(6 * 32000)
for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(1000, i)
let child: EventEmitter & { postMessage: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn>; stdout: null; stderr: null }
beforeEach(() => {
  mock.profiles.mockReturnValue([]); mock.scope.mockReturnValue('/profile/data/raven.db'); mock.session.mockReturnValue({ id: 'session' })
  mock.sample.mockReturnValue({ modelId: VOICE_MODEL_ID, embedding: vector(0), seconds: 6 })
  child = Object.assign(new EventEmitter(), { stdout: null, stderr: null, postMessage: vi.fn(), kill: vi.fn() })
  child.kill.mockImplementation(() => { child.emit('exit', 0); return true })
  child.postMessage.mockImplementation(({ id }) => { queueMicrotask(() => child.emit('message', { id, embedding: vector(0) })) })
  mock.fork.mockReturnValue(child)
})
afterEach(() => voiceMemory.dispose())

describe('local voice memory', () => {
  it('recognizes a clear match but rejects unknown, ambiguous, and incompatible profiles', () => {
    expect(matchVoice(vector(0), [profile('Alice', 0), profile('Bob', 1)])?.name).toBe('Alice')
    expect(matchVoice(vector(2), [profile('Alice', 0), profile('Bob', 1)])).toBeNull()
    const ambiguous = vector(0); ambiguous[0] = Math.SQRT1_2; ambiguous[1] = Math.SQRT1_2
    expect(matchVoice(ambiguous, [profile('Alice', 0), profile('Bob', 1)])).toBeNull()
    expect(matchVoice(vector(0), [{ ...profile('Alice', 0), modelId: 'old-model' }])).toBeNull()
    expect(normalizedVoice([1, NaN])).toBeNull()
  })
  it('stores a local candidate and predicts a name without training the profile', async () => {
    mock.profiles.mockReturnValue([profile('Alice', 0)])
    expect((await voiceMemory.analyze('session', 'speaker', pcm, true))?.name).toBe('Alice')
    expect(mock.saveSample).toHaveBeenCalledWith('session', 'speaker', expect.objectContaining({ modelId: VOICE_MODEL_ID, seconds: 6 }))
    expect(mock.saveProfile).not.toHaveBeenCalled()
    expect(mock.chmod).toHaveBeenCalledWith('/profile/data', 0o700)
  })
  it('never persists samples from Incognito meetings', async () => {
    mock.profiles.mockReturnValue([profile('Alice', 0)])
    expect((await voiceMemory.analyze('incognito', 'speaker', pcm, false))?.name).toBe('Alice')
    expect(mock.saveSample).not.toHaveBeenCalled(); expect(mock.saveProfile).not.toHaveBeenCalled()
  })
  it('does not recreate deleted sessions or cross an account switch', async () => {
    mock.session.mockReturnValue(null)
    expect(await voiceMemory.analyze('deleted', 'speaker', pcm, true)).toBeNull()
    expect(mock.saveSample).not.toHaveBeenCalled()
    const pending = voiceMemory.analyze('session', 'speaker', pcm, true)
    mock.scope.mockReturnValue('/other-account/raven.db')
    expect(await pending).toBeNull()
    expect(mock.saveSample).not.toHaveBeenCalled()
  })
  it('learns only the explicitly assigned speaker name', () => {
    expect(voiceMemory.remember('session', 'speaker', 'Alice').remembered).toBe(true)
    expect(mock.saveProfile).toHaveBeenCalledWith({ id: 'profile-new', name: 'Alice', modelId: VOICE_MODEL_ID, embeddings: [vector(0)] })
  })
  it('reports missing speech without falsely claiming that the voice was remembered', () => {
    mock.sample.mockReturnValue(null)
    expect(voiceMemory.remember('old-session', 'speaker', 'Alice').remembered).toBe(false)
    expect(mock.saveProfile).not.toHaveBeenCalled()
  })
  it('does not poison an existing person with a different voice under the same name', () => {
    mock.profiles.mockReturnValue([profile('Alice', 1)])
    expect(voiceMemory.remember('session', 'speaker', 'Alice').remembered).toBe(false)
    expect(mock.saveProfile).not.toHaveBeenCalled()
  })
  it('keeps at most five confirmed examples and hides embeddings from the interface', () => {
    mock.profiles.mockReturnValue([{ ...profile('Alice', 0), embeddings: Array.from({ length: 5 }, () => vector(0)) }])
    voiceMemory.remember('session', 'speaker', 'Alice')
    expect(mock.saveProfile.mock.calls[0][0].embeddings).toHaveLength(5)
    expect(voiceMemory.list()).toEqual([{ id: 'Alice', name: 'Alice' }])
  })
  it('rejects silence and malformed worker output without writing profiles', async () => {
    await expect(voiceMemory.analyze('s', 'p', Buffer.alloc(6 * 32000), true)).rejects.toThrow('quiet')
    child.postMessage.mockImplementation(({ id }) => queueMicrotask(() => child.emit('message', { id, embedding: [NaN] })))
    await expect(voiceMemory.analyze('s', 'p', pcm, true)).rejects.toThrow('invalid profile')
    expect(mock.saveSample).not.toHaveBeenCalled()
  })
  it('forgets only the selected profile and validates the IPC identifier', () => {
    mock.forget.mockReturnValue(true)
    expect(voiceMemory.forget('Alice')).toBe(true)
    expect(mock.forget).toHaveBeenCalledWith('Alice')
    expect(() => voiceMemory.forget({ id: 'Alice' })).toThrow('Invalid')
  })
})
