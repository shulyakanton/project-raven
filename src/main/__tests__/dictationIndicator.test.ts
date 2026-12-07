import { beforeEach, afterEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  options: vi.fn(), position: vi.fn(), save: vi.fn(), get: vi.fn(), execute: vi.fn(), show: vi.fn(), hide: vi.fn(), destroy: vi.fn(),
  moved: undefined as undefined | (() => void),
}))
vi.mock('electron', () => ({
  BrowserWindow: vi.fn(function (options) {
    mocks.options(options)
    return { isDestroyed: () => false, setAlwaysOnTop: vi.fn(), setVisibleOnAllWorkspaces: vi.fn(),
      on: (_event: string, callback: () => void) => { mocks.moved = callback },
      getPosition: () => [240, 500], setPosition: mocks.position, loadURL: vi.fn().mockResolvedValue(undefined),
      showInactive: mocks.show, hide: mocks.hide, destroy: mocks.destroy,
      webContents: { executeJavaScript: mocks.execute },
    }
  }),
  screen: { getCursorScreenPoint: () => ({ x: 50, y: 50 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
  },
}))
vi.mock('../store', () => ({ getSetting: mocks.get, saveSetting: mocks.save }))
import { dictationAudioLevel, showDictationIndicator, updateDictationIndicatorAudio, hideDictationIndicator, disposeDictationIndicator } from '../dictationIndicator'
beforeEach(() => { mocks.get.mockReturnValue(null); mocks.execute.mockResolvedValue(undefined) })
afterEach(() => { disposeDictationIndicator(); vi.restoreAllMocks(); vi.useRealTimers() })

it('measures PCM speech volume without treating silence or incomplete samples as speech', () => {
  expect(dictationAudioLevel(Buffer.alloc(320))).toBe(0)
  expect(dictationAudioLevel(Buffer.from([255]))).toBe(0)
  const quiet = Buffer.alloc(320), loud = Buffer.alloc(320)
  for (let i = 0; i < 320; i += 2) { quiet.writeInt16LE(i % 4 ? -500 : 500, i); loud.writeInt16LE(i % 4 ? -8000 : 8000, i) }
  expect(dictationAudioLevel(loud)).toBeGreaterThan(dictationAudioLevel(quiet))
  expect(dictationAudioLevel(Buffer.from([0, 128]))).toBe(1)
})
it('shows a draggable HUD without activating it, restores and saves its position', async () => {
  vi.useFakeTimers()
  mocks.get.mockReturnValue({ x: -5000, y: 5000 })
  showDictationIndicator('listening')
  await Promise.resolve()
  expect(mocks.options).toHaveBeenCalledWith(expect.objectContaining({ focusable: false, acceptFirstMouse: true }))
  expect(mocks.position).toHaveBeenCalledWith(0, 1002)
  expect(mocks.show).toHaveBeenCalledOnce()
  mocks.moved?.()
  mocks.moved?.()
  expect(mocks.save).not.toHaveBeenCalled()
  vi.advanceTimersByTime(200)
  expect(mocks.save).toHaveBeenCalledWith('dictationIndicatorPosition', { x: 240, y: 500 })
})
it('updates the waveform from PCM only while recording, throttled to 20 fps', async () => {
  let now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  showDictationIndicator('listening')
  await Promise.resolve()
  updateDictationIndicatorAudio(Buffer.from([255, 127]))
  await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce())
  expect(mocks.execute.mock.calls[0][0]).toContain(',1]')
  await new Promise<void>(resolve => setImmediate(resolve))
  now = 20
  updateDictationIndicatorAudio(Buffer.alloc(32))
  expect(mocks.execute).toHaveBeenCalledOnce()
  now = 60
  updateDictationIndicatorAudio(Buffer.alloc(32))
  await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledTimes(2))
  hideDictationIndicator()
  now = 120
  updateDictationIndicatorAudio(Buffer.alloc(32))
  expect(mocks.execute).toHaveBeenCalledTimes(2)
})
