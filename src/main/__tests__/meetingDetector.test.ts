import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'

// meetingDetector imports electron/store/sessionManager/windowManager at module
// load; mock them so the pure evaluateDetection can be imported in node.
vi.mock('electron', () => ({ desktopCapturer: { getSources: vi.fn() } }))
vi.mock('../systemAudioNative', () => ({ meetingWindowState: vi.fn() }))
vi.mock('../store', () => ({ getSetting: vi.fn() }))
vi.mock('../services/sessionManager', () => ({ sessionManager: { getActiveSession: vi.fn() } }))
vi.mock('../windowManager', () => ({ getOverlayWindow: vi.fn(), showOverlayWindow: vi.fn() }))
vi.mock('../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

import { desktopCapturer } from 'electron'
import { getSetting } from '../store'
import { meetingWindowState } from '../systemAudioNative'
import { sessionManager } from '../services/sessionManager'
import { evaluateDetection, startMeetingDetector, stopMeetingDetector } from '../meetingDetector'

describe('evaluateDetection', () => {
  it('does nothing when the mode is off', () => {
    const decision = evaluateDetection({
      mode: 'off',
      hasActiveSession: false,
      windowTitles: ['Zoom Meeting'],
      lastNotifiedPlatform: null,
    })
    expect(decision.action).toBe('none')
  })

  it('does nothing while a session is already active', () => {
    const decision = evaluateDetection({
      mode: 'prompt',
      hasActiveSession: true,
      windowTitles: ['Zoom Meeting'],
      lastNotifiedPlatform: null,
    })
    expect(decision.action).toBe('none')
  })

  it('notifies without auto-start in prompt mode when a new meeting appears', () => {
    const decision = evaluateDetection({
      mode: 'prompt',
      hasActiveSession: false,
      windowTitles: ['Zoom Meeting'],
      lastNotifiedPlatform: null,
    })
    expect(decision).toEqual({
      action: 'notify',
      platform: 'zoom',
      title: 'Zoom Meeting',
      autoStart: false,
      lastNotifiedPlatform: 'zoom',
    })
  })

  it('flags auto-start in auto mode', () => {
    const decision = evaluateDetection({
      mode: 'auto',
      hasActiveSession: false,
      windowTitles: ['Meet - abc-defg-hij'],
      lastNotifiedPlatform: null,
    })
    expect(decision.action).toBe('notify')
    expect(decision.platform).toBe('meet')
    expect(decision.autoStart).toBe(true)
  })

  it('auto-starts for a Russian Zoom meeting window, but not Zoom Workplace', () => {
    const state = {
      mode: 'auto',
      hasActiveSession: false,
      windowTitles: ['Zoom Workplace'],
      lastNotifiedPlatform: null,
    }
    expect(evaluateDetection(state).action).toBe('none')
    expect(evaluateDetection({
      ...state,
      windowTitles: [...state.windowTitles, 'Конференция Zoom'],
    })).toMatchObject({ action: 'notify', platform: 'zoom', autoStart: true })
  })

  it('snoozes: does not re-notify for the same platform already notified', () => {
    const decision = evaluateDetection({
      mode: 'prompt',
      hasActiveSession: false,
      windowTitles: ['Zoom Meeting'],
      lastNotifiedPlatform: 'zoom',
    })
    expect(decision.action).toBe('none')
    expect(decision.lastNotifiedPlatform).toBe('zoom')
  })

  it('resets the snooze latch when the meeting window disappears', () => {
    const decision = evaluateDetection({
      mode: 'prompt',
      hasActiveSession: false,
      windowTitles: ['Slack', 'VS Code'],
      lastNotifiedPlatform: 'zoom',
    })
    expect(decision.action).toBe('none')
    expect(decision.lastNotifiedPlatform).toBeNull()
  })

  it('re-notifies for a different platform than the one last notified', () => {
    const decision = evaluateDetection({
      mode: 'prompt',
      hasActiveSession: false,
      windowTitles: ['Meet - abc-defg-hij'],
      lastNotifiedPlatform: 'zoom',
    })
    expect(decision.action).toBe('notify')
    expect(decision.platform).toBe('meet')
  })
})

describe('detecting the end of a recorded call', () => {
  const stop = vi.fn().mockResolvedValue(undefined)
  const tick = (count = 1) => vi.advanceTimersByTimeAsync(5000 * count)
  const windows = (...names: string[]) => vi.mocked(desktopCapturer.getSources).mockResolvedValue(
    names.map((name, i) => ({ id: 'window:' + i + ':0', name })) as Electron.DesktopCapturerSource[],
  )

  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    vi.mocked(getSetting).mockImplementation(key => key === 'meetingAutoStop' ? true : 'off')
    vi.mocked(sessionManager.getActiveSession).mockReturnValue({ id: 'manual' } as any)
    vi.mocked(meetingWindowState).mockResolvedValue({ state: 'unknown', owner: 42 })
    startMeetingDetector(stop)
  })
  afterEach(() => { stopMeetingDetector(); vi.useRealTimers() })

  it('requires an observed meeting, two successive end signals and the same recording', async () => {
    windows('Zoom Workplace')
    await tick(3)
    expect(stop).not.toHaveBeenCalled()
    windows('Конференция Zoom')
    await tick()
    windows('Zoom Workplace')
    await tick()
    windows('Конференция Zoom')
    await tick()
    windows('Zoom Workplace')
    await tick()
    expect(stop).not.toHaveBeenCalled()
    await tick()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('keeps a background Meet tab recording and stops on its landing page', async () => {
    windows('Meet - abc-defg-hij - Google Chrome')
    await tick()
    windows('Project notes - Google Chrome')
    await tick(3)
    expect(stop).not.toHaveBeenCalled()
    windows('Google Meet - Google Chrome')
    await tick(2)
    expect(stop).toHaveBeenCalledOnce()
  })

  it.skipIf(process.platform !== 'darwin')('stops after a browser releases its observed call audio with the tab gone', async () => {
    vi.mocked(meetingWindowState).mockResolvedValue({ state: 'input', owner: 42 })
    windows('Meet - abc-defg-hij - Google Chrome')
    await tick()
    windows('Project notes - Google Chrome')
    vi.mocked(meetingWindowState).mockResolvedValue({ state: 'output', owner: 42 })
    await tick(3)
    expect(stop).not.toHaveBeenCalled()
    vi.mocked(meetingWindowState).mockResolvedValue({ state: 'idle', owner: 42 })
    await tick(2)
    expect(stop).toHaveBeenCalledOnce()
  })

  it('ends a manual Zoom recording when the call closes but Zoom Workplace stays open', async () => {
    windows('Zoom Workplace', 'Конференция Zoom')
    await tick()
    windows('Zoom Workplace')
    vi.mocked(meetingWindowState).mockResolvedValue({ state: 'closed', owner: 42 })
    await tick()
    expect(stop).not.toHaveBeenCalled()
    await tick()
    expect(stop).toHaveBeenCalledOnce()
    expect(meetingWindowState).toHaveBeenLastCalledWith('window:1:0', expect.any(Number))
  })

  it('survives source errors, minimization and a session switch during the native check', async () => {
    windows('Zoom Meeting')
    await tick()
    vi.mocked(desktopCapturer.getSources).mockRejectedValueOnce(new Error('window enumeration unavailable'))
    windows()
    await tick(4)
    expect(stop).not.toHaveBeenCalled()
    vi.mocked(meetingWindowState).mockImplementationOnce(async () => {
      vi.mocked(sessionManager.getActiveSession).mockReturnValue({ id: 'later' } as any)
      return { state: 'closed', owner: 42 }
    })
    await tick(3)
    expect(stop).not.toHaveBeenCalled()
  })

  it('drops a pending stop when the preference is disabled', async () => {
    windows('Zoom Meeting')
    await tick()
    windows('Zoom Workplace')
    await tick()
    vi.mocked(getSetting).mockReturnValue(false)
    await tick(2)
    expect(stop).not.toHaveBeenCalled()
  })
})
