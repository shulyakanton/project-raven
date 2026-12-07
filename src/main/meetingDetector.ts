import { desktopCapturer } from 'electron'
import { meetingWindowState } from './systemAudioNative'
import { getSetting } from './store'
import { sessionManager } from './services/sessionManager'
import { getOverlayWindow, showOverlayWindow } from './windowManager'
import { detectMeetingFromWindows, classifyMeetingWindow, isMeetingLandingWindow, type MeetingPlatform } from '../shared/meetingDetection'
import { createLogger } from './logger'

const log = createLogger('MeetingDetector')

const POLL_INTERVAL_MS = 5_000

export interface DetectionState {
  mode: string
  hasActiveSession: boolean
  windowTitles: string[]
  lastNotifiedPlatform: MeetingPlatform | null
}

export interface DetectionDecision {
  action: 'none' | 'notify'
  platform?: MeetingPlatform
  title?: string
  autoStart?: boolean
  lastNotifiedPlatform: MeetingPlatform | null
}

/**
 * Pure decision function. Notifies at most once per continuous presence of a
 * given platform's meeting window (snooze): once notified we stay quiet until
 * that platform's window disappears (match clears), which resets the latch.
 */
export function evaluateDetection(state: DetectionState): DetectionDecision {
  if (state.mode !== 'prompt' && state.mode !== 'auto') {
    return { action: 'none', lastNotifiedPlatform: state.lastNotifiedPlatform }
  }
  if (state.hasActiveSession) {
    return { action: 'none', lastNotifiedPlatform: state.lastNotifiedPlatform }
  }

  const match = detectMeetingFromWindows(state.windowTitles)
  if (!match) {
    // No meeting on screen — clear the latch so the next meeting re-notifies.
    return { action: 'none', lastNotifiedPlatform: null }
  }
  if (match.platform === state.lastNotifiedPlatform) {
    return { action: 'none', lastNotifiedPlatform: state.lastNotifiedPlatform }
  }

  return {
    action: 'notify',
    platform: match.platform,
    title: match.title,
    autoStart: state.mode === 'auto',
    lastNotifiedPlatform: match.platform,
  }
}

let timer: NodeJS.Timeout | null = null
let lastNotifiedPlatform: MeetingPlatform | null = null

type ActiveSession = NonNullable<ReturnType<typeof sessionManager.getActiveSession>>
type EndRecording = () => Promise<void>
interface TrackedCall {
  session: ActiveSession
  windowId: string
  platform: MeetingPlatform
  owner: number
  observedCallAudio: boolean
  misses: number
}

let tracked: TrackedCall | null = null
let polling = false

async function checkMeetingEnd(session: ActiveSession, sources: Electron.DesktopCapturerSource[]): Promise<boolean> {
  if (!tracked) {
    for (const source of sources) {
      const platform = classifyMeetingWindow(source.name)
      if (platform) {
        tracked = { session, windowId: source.id, platform, owner: 0, observedCallAudio: false, misses: 0 }
        lastNotifiedPlatform = platform
        break
      }
    }
  }
  const call = tracked
  if (!call) return false
  const window = sources.find(s => s.id === call.windowId)
  if (window && classifyMeetingWindow(window.name) === call.platform) {
    call.misses = 0
    if (process.platform === 'darwin' && !call.observedCallAudio) {
      const probe = await meetingWindowState(call.windowId, call.owner)
      call.owner = probe.owner
      call.observedCallAudio = probe.state === 'input' || (call.platform === 'zoom' && probe.state === 'output')
    }
    return false
  }
  let ended = !!window && isMeetingLandingWindow(window.name, call.platform)
  if (!ended) {
    const { state } = await meetingWindowState(call.windowId, call.owner)
    ended = state === 'closed' || (call.observedCallAudio && state === 'idle')
  }
  call.misses = ended ? call.misses + 1 : 0
  return call.misses >= 2
}

async function poll(endRecording: EndRecording): Promise<void> {
  if (polling) return
  polling = true
  const detector = timer
  try {
    const mode = getSetting('meetingAutoStart')
    const session = sessionManager.getActiveSession()
    const autoStop = getSetting('meetingAutoStop') === true
    if (tracked && (tracked.session !== session || !autoStop)) tracked = null
    if (session && !autoStop) return
    if (!session && mode !== 'prompt' && mode !== 'auto') {
      lastNotifiedPlatform = null
      return
    }

    const sources = await desktopCapturer.getSources({
      types: ['window'],
      thumbnailSize: { width: 0, height: 0 },
      fetchWindowIcons: false,
    })
    if (detector !== timer || session !== sessionManager.getActiveSession()) return

    if (session) {
      if (!getSetting('meetingAutoStop')) { tracked = null; return }
      if (!await checkMeetingEnd(session, sources)) return
      if (detector !== timer || session !== sessionManager.getActiveSession() || !getSetting('meetingAutoStop')) return
      await endRecording()
      tracked = null
      lastNotifiedPlatform = null
      return
    }
    if (mode !== getSetting('meetingAutoStart')) return
    const windowTitles = sources.map(s => s.name)
    const decision = evaluateDetection({
      mode,
      hasActiveSession: false,
      windowTitles,
      lastNotifiedPlatform,
    })
    lastNotifiedPlatform = decision.lastNotifiedPlatform

    if (decision.action !== 'notify') return

    const overlay = getOverlayWindow()
    if (!overlay || overlay.isDestroyed()) return

    showOverlayWindow()
    overlay.webContents.send('meeting:detected', {
      platform: decision.platform,
      title: decision.title,
      autoStart: decision.autoStart,
    })
    log.info(`Meeting detected (${decision.platform}); mode=${mode}`)
  } catch (err) {
    // Never let a detection failure take down the app. On macOS without
    // Screen Recording permission, getSources yields no usable titles — we
    // simply detect nothing.
    if (tracked) tracked.misses = 0
    log.debug('Meeting detection poll failed (non-fatal):', err)
  } finally {
    polling = false
  }
}

export function startMeetingDetector(endRecording: EndRecording): void {
  if (timer) return
  timer = setInterval(() => {
    void poll(endRecording)
  }, POLL_INTERVAL_MS)
  log.info('Meeting detector started')
}

export function stopMeetingDetector(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
  lastNotifiedPlatform = null
  tracked = null
}
