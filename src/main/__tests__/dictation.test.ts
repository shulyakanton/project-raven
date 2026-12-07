import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  register: vi.fn(), unregister: vi.fn(), isRegistered: vi.fn(), spawn: vi.fn(), execFile: vi.fn(), fetch: vi.fn(),
  getSetting: vi.fn(), saveSetting: vi.fn(), clipboard: vi.fn(), message: vi.fn(), permission: vi.fn(), trusted: vi.fn(), tray: vi.fn(), indicator: vi.fn(), audio: vi.fn(),
}))
vi.mock('electron', () => ({
  globalShortcut: { register: mocks.register, unregister: mocks.unregister, isRegistered: mocks.isRegistered },
  clipboard: { writeText: mocks.clipboard }, dialog: { showMessageBox: mocks.message }, net: { fetch: mocks.fetch },
  systemPreferences: { askForMediaAccess: mocks.permission, isTrustedAccessibilityClient: mocks.trusted },
  ipcMain: { handle: vi.fn() },
}))
vi.mock('child_process', () => ({ spawn: mocks.spawn, execFile: mocks.execFile }))
vi.mock('../store', () => ({ getApiKey: () => 'test-dg-key', getSetting: mocks.getSetting, saveSetting: mocks.saveSetting }))
vi.mock('../systemAudioNative', () => ({ getBinaryPath: () => '/test/audiocapture' }))
vi.mock('../dictationIndicator', () => ({ showDictationIndicator: mocks.indicator, updateDictationIndicatorAudio: mocks.audio, hideDictationIndicator: vi.fn(), disposeDictationIndicator: vi.fn() }))
vi.mock('../trayManager', () => ({ updateTrayDictationState: mocks.tray }))
import { DictationService } from '../dictation'
let service: DictationService
let capture: EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn>; exitCode: number | null; signalCode: null }
let pasted: string
beforeEach(() => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
  mocks.getSetting.mockImplementation((key: string) => key === 'outputLanguage' ? 'ru' : 'multi')
  service = new DictationService()
  capture = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, kill: vi.fn(() => { queueMicrotask(() => capture.emit('close', 0)); return true }) })
  mocks.spawn.mockReturnValue(capture)
  mocks.permission.mockResolvedValue(true); mocks.trusted.mockReturnValue(true)
  mocks.register.mockReturnValue(true); mocks.isRegistered.mockReturnValue(false)
  mocks.message.mockResolvedValue({ response: 1 })
  mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: 'Привет. Hello.' }] }] } })))
  mocks.execFile.mockImplementation((_file, args, _opts, callback) => {
    queueMicrotask(() => callback(null, args[0] === '--frontmost' ? '123' : '', ''))
    return { stdin: { end: (text: string) => { if (args[0] === '--paste') pasted = text } } }
  })
})
afterEach(() => { service.dispose(); vi.restoreAllMocks() })
describe('global dictation', () => {
  it('captures only mic, transcribes mixed languages and pastes into the same app', async () => {
    await service.toggle()
    expect(service.getState().status).toBe('listening')
    expect(mocks.indicator).toHaveBeenCalledWith('listening')
    expect(service.hasUnfinishedAudio()).toBe(true)
    expect(mocks.spawn).toHaveBeenCalledWith('/test/audiocapture', ['--mic-only'], expect.any(Object))
    capture.stdout.write(Buffer.from([1, 2, 3, 4]))
    expect(mocks.audio).toHaveBeenCalledWith(Buffer.from([1, 2, 3, 4]))
    await service.toggle()
    expect(capture.kill).toHaveBeenCalledWith('SIGTERM')
    expect(mocks.fetch.mock.calls[0][0]).toContain('language=multi')
    expect(new URL(mocks.fetch.mock.calls[0][0]).searchParams.getAll('language_hint')).toEqual(['ru', 'en'])
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(mocks.execFile.mock.calls.filter(([, args]) => args[0] === '--paste')).toHaveLength(1)
    expect(mocks.fetch.mock.calls[0][1].body).toEqual(new Uint8Array([1, 2, 3, 4]))
    expect(pasted).toBe('Привет. Hello.')
    expect(mocks.indicator).toHaveBeenCalledWith('processing')
    expect(mocks.indicator).toHaveBeenLastCalledWith('done')
    expect(mocks.execFile.mock.calls[1][1]).toEqual(['--paste', '123'])
    expect(service.getState().status).toBe('idle')
    expect(service.hasUnfinishedAudio()).toBe(false)
  })
  it.each(['auto', 'invalid', 'en&language=be'])('omits an unsupported language hint: %s', async hint => {
    mocks.getSetting.mockImplementation((key: string) => key === 'outputLanguage' ? hint : 'multi')
    await service.toggle(); capture.stdout.write(Buffer.alloc(100)); await service.toggle()
    expect(new URL(mocks.fetch.mock.calls[0][0]).searchParams.has('language_hint')).toBe(false)
  })
  it('keeps text in the clipboard if focus changes or insertion fails', async () => {
    mocks.execFile.mockImplementation((_file, args, _opts, cb) => {
      queueMicrotask(() => cb(args[0] === '--paste' ? new Error('focus changed') : null, '123', ''))
      return { stdin: { end: vi.fn() } }
    })
    await service.toggle(); capture.stdout.write(Buffer.alloc(100))
    await expect(service.toggle()).rejects.toThrow('Your text is in the clipboard')
    expect(mocks.clipboard).toHaveBeenCalledWith('Привет. Hello.')
  })
  it('preserves audio for retry after a network failure', async () => {
    mocks.fetch.mockRejectedValueOnce(new Error('Network down'))
    await service.toggle(); capture.stdout.write(Buffer.alloc(100))
    await expect(service.toggle()).rejects.toThrow('Network down')
    await service.toggle()
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect(pasted).toBe('Привет. Hello.')
    expect(mocks.indicator).toHaveBeenCalledWith('processing')
    expect(mocks.indicator).toHaveBeenLastCalledWith('done')
  })
  it('does not start a microphone without Accessibility permission', async () => {
    mocks.trusted.mockReturnValue(false)
    await expect(service.toggle()).rejects.toThrow('Accessibility')
    expect(mocks.spawn).not.toHaveBeenCalled()
  })
  it('keeps the previous shortcut if the replacement cannot be registered', () => {
    service.setShortcut('Alt+Space')
    mocks.register.mockReturnValueOnce(false)
    expect(() => service.setShortcut('Command+K')).toThrow('unavailable')
    expect(service.getState().shortcut).toBe('Alt+Space')
    expect(mocks.unregister).not.toHaveBeenCalled()
    expect(mocks.saveSetting).toHaveBeenLastCalledWith('dictationShortcut', 'Alt+Space')
  })
  it('rejects unmodified keys and resumes a suspended shortcut', () => {
    expect(() => service.setShortcut('A')).toThrow('modifier')
    service.setShortcut('Alt+Space'); service.suspendShortcut(); service.resumeShortcut()
    expect(mocks.unregister).toHaveBeenCalledWith('Alt+Space')
    expect(mocks.register).toHaveBeenCalledTimes(2)
  })
})
