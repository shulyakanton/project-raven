import { clipboard, dialog, globalShortcut, ipcMain, net, systemPreferences } from 'electron'
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'child_process'
import { getApiKey, getSetting, saveSetting } from './store'
import { getBinaryPath } from './systemAudioNative'
import { updateTrayDictationState } from './trayManager'

import { showDictationIndicator, updateDictationIndicatorAudio, hideDictationIndicator, disposeDictationIndicator } from './dictationIndicator'

const DEFAULT_SHORTCUT = 'Alt+Space'
// shortcut: one take is limited to five minutes in RAM; use chunked transcription for longer takes.
const MAX_AUDIO_BYTES = 16_000 * 2 * 300

function helper(binary: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, { timeout: 5000, maxBuffer: 4096 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || 'Could not insert the dictated text.'))
      else resolve(stdout.trim())
    })
    child.stdin?.end(input ?? '')
  })
}

export class DictationService {
  private shortcut = ''
  private status: 'idle' | 'starting' | 'listening' | 'processing' = 'idle'
  private capture: ChildProcessWithoutNullStreams | null = null
  private chunks: Buffer[] = []
  private bytes = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private abort: AbortController | null = null
  private pending: { audio: Buffer; target: string } | null = null
  private quitting = false

  hasUnfinishedAudio(): boolean { return this.status !== 'idle' || this.pending !== null }

  getState() { return { shortcut: this.shortcut || DEFAULT_SHORTCUT, status: this.status } }

  setShortcut(value: string): void {
    if (process.platform !== 'darwin') throw new Error('Global dictation is currently available on macOS.')
    const parts = value.split('+')
    if (value.length > 80 || parts.length < 2 || !parts.at(-1) || !parts.slice(0, -1).every(p => ['Command', 'Control', 'Alt', 'Shift'].includes(p))) {
      throw new Error('Choose a shortcut with at least one modifier key.')
    }
    if (value === this.shortcut && globalShortcut.isRegistered(value)) return
    if (!globalShortcut.register(value, () => { void this.toggle().catch(error => this.fail(error)) })) {
      throw new Error('This shortcut is unavailable. Choose another combination.')
    }
    if (this.shortcut && this.shortcut !== value) globalShortcut.unregister(this.shortcut)
    this.shortcut = value
    saveSetting('dictationShortcut', value)
  }

  suspendShortcut(): void { if (this.shortcut) globalShortcut.unregister(this.shortcut) }
  resumeShortcut(): void { this.setShortcut(this.shortcut || DEFAULT_SHORTCUT) }

  async toggle(): Promise<void> {
    if (this.status === 'listening') return this.finish()
    if (this.status !== 'idle' || this.quitting) return
    if (this.pending) return this.transcribe()
    if (!getApiKey('deepgramApiKey')) throw new Error('Add a Deepgram key in Settings → API Keys.')
    if (!systemPreferences.isTrustedAccessibilityClient(false)) throw new Error('Allow Raven in System Settings → Privacy & Security → Accessibility to insert dictated text.')
    this.status = 'starting'; showDictationIndicator('starting')
    if (!await systemPreferences.askForMediaAccess('microphone')) throw new Error('Allow Raven to use your microphone in System Settings.')
    const binary = getBinaryPath()
    if (!binary) throw new Error('Microphone helper is missing. Reinstall Raven.')
    this.chunks = []; this.bytes = 0
    const child = spawn(binary, ['--mic-only'], { stdio: 'pipe' })
    this.capture = child
    child.stderr.resume()
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.capture !== child) return
      updateDictationIndicatorAudio(chunk)
      this.chunks.push(chunk); this.bytes += chunk.length
      if (this.bytes >= MAX_AUDIO_BYTES) void this.finish().catch(error => this.fail(error))
    })
    child.on('error', error => this.fail(error))
    child.on('close', () => {
      if (this.capture === child && this.status === 'listening') this.fail(new Error('Microphone capture stopped unexpectedly. Check microphone permissions.'))
    })
    this.status = 'listening'; updateTrayDictationState('listening'); showDictationIndicator('listening')
    this.timer = setTimeout(() => { void this.finish().catch(error => this.fail(error)) }, 300_000)
  }

  private async finish(): Promise<void> {
    if (this.status !== 'listening' || !this.capture) return
    this.status = 'processing'; updateTrayDictationState('processing'); showDictationIndicator('processing')
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const child = this.capture
    const binary = getBinaryPath()
    if (!binary) throw new Error('Microphone helper is missing.')
    const target = await helper(binary, ['--frontmost'])
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve(); return }
      const killTimer = setTimeout(() => child.kill('SIGKILL'), 2000)
      child.once('close', () => { clearTimeout(killTimer); resolve() })
      child.kill('SIGTERM')
    })
    this.capture = null
    const audio = Buffer.concat(this.chunks); this.chunks = []
    if (!audio.length) throw new Error('No microphone audio was captured.')
    this.pending = { audio, target }
    return this.transcribe()
  }

  private async transcribe(): Promise<void> {
    if (!this.pending || this.quitting) return
    this.status = 'processing'; updateTrayDictationState('processing'); showDictationIndicator('processing')
    const { audio, target } = this.pending
    const binary = getBinaryPath()
    if (!binary) throw new Error('Microphone helper is missing.')
    this.abort = new AbortController()
    const timeout = setTimeout(() => this.abort?.abort(), 60_000)
    try {
      const params = new URLSearchParams({ model: 'nova-3', language: (getSetting('transcriptionLanguage') as string) || 'multi', encoding: 'linear16', sample_rate: '16000', channels: '1', smart_format: 'true', punctuate: 'true' })
      const hint = getSetting('outputLanguage') as string
      // Bias toward the preferred language without disabling multilingual speech.
      if (params.get('language') === 'multi' && ['en', 'ru', 'hi', 'es', 'fr', 'de', 'it', 'pt', 'ja', 'ko', 'zh'].includes(hint)) {
        params.append('language_hint', hint)
        if (hint !== 'en') params.append('language_hint', 'en')
      }
      const response = await net.fetch(`https://api.deepgram.com/v1/listen?${params}`, {
        method: 'POST', headers: { Authorization: `Token ${getApiKey('deepgramApiKey')}`, 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(audio), signal: this.abort.signal,
      })
      if (!response.ok) throw new Error(`Deepgram returned HTTP ${response.status}. Try dictation again.`)
      const result = await response.json() as { results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string }> }> } }
      const text = result.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim()
      this.pending = null
      if (!text) throw new Error('No speech recognized. Try speaking closer to the microphone.')
      try { await helper(binary, ['--paste', target], text) }
      catch {
        clipboard.writeText(text)
        throw new Error('Automatic insertion failed or focus changed. Your text is in the clipboard; press Command+V to paste it.')
      }
      showDictationIndicator('done')
    } finally {
      clearTimeout(timeout); this.abort = null
      this.status = 'idle'; updateTrayDictationState('idle')
    }
  }

  private fail(error: unknown): void {
    if (this.quitting) return
    this.reset()
    showDictationIndicator('error')
    const pending = this.pending
    void dialog.showMessageBox({
      type: 'error', title: 'Raven Dictation', message: error instanceof Error ? error.message : 'Dictation failed.',
      ...(pending ? { detail: 'Audio is kept in memory until you retry or discard it.', buttons: ['Retry', 'Discard'], cancelId: 1 } : {}),
    }).then(({ response }) => {
      if (this.pending !== pending || !pending) return
      if (response === 0) void this.transcribe().catch(nextError => this.fail(nextError))
      else this.pending = null
    })
  }

  dispose(): void { this.quitting = true; this.pending = null; this.reset(); disposeDictationIndicator() }

  private reset(): void {
    this.status = 'idle'; this.capture?.kill('SIGTERM'); this.capture = null
    this.abort?.abort(); this.abort = null
    if (this.timer) clearTimeout(this.timer)
    this.timer = null; this.chunks = []; updateTrayDictationState('idle'); hideDictationIndicator()
  }
}

export const dictation = new DictationService()

export function setupDictation(): void {
  ipcMain.handle('dictation:get-state', () => dictation.getState())
  ipcMain.handle('dictation:set-shortcut', (_event, value: unknown) => {
    if (typeof value !== 'string') return { success: false, error: 'Invalid shortcut.' }
    try { dictation.setShortcut(value); return { success: true } }
    catch (error) { return { success: false, error: error instanceof Error ? error.message : 'Could not set shortcut.' } }
  })
  ipcMain.handle('dictation:suspend-shortcut', () => dictation.suspendShortcut())
  ipcMain.handle('dictation:resume-shortcut', () => { try { dictation.resumeShortcut() } catch { /* Settings shows registration errors on Save. */ } })
}
