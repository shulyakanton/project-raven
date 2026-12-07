import { test, expect, _electron as electron } from '@playwright/test'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { WebSocketServer } from 'ws'
import { once } from 'node:events'

test('keeps a hidden call recording and saves it when Zoom returns to its lobby', async () => {
  test.skip(process.platform !== 'darwin', 'Uses the macOS window server')
  const profile = await mkdtemp(join(tmpdir(), 'raven-meeting-end-'))
  const helper = 'src/native/swift/AudioCapture/.build/release/audiocapture'
  const binary = join(profile, helper)
  await mkdir(dirname(binary), { recursive: true })
  // Only the real window probe runs. Capture produces no audio.
  await writeFile(binary, '#!/bin/sh\nif [ "$1" = "--meeting-window" ]; then exec "$RAVEN_TEST_WINDOW_PROBE" "$@"; fi\nexec /bin/sleep 120\n')
  await chmod(binary, 0o755)
  const stt = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  stt.on('connection', socket => socket.on('message', message => {
    if (String(message).includes('CloseStream')) socket.close()
  }))
  await once(stt, 'listening')
  const app = await electron.launch({
    cwd: profile, args: [resolve('dist/main/index.js'), `--user-data-dir=${profile}`],
    env: { ...process.env, NODE_ENV: 'test', RAVEN_TEST_WINDOW_PROBE: resolve(helper) },
  })
  try {
    const page = await app.firstWindow()
    const address = stt.address()
    if (!address || typeof address === 'string') throw new Error('Missing test STT port')
    await app.evaluate(({ BrowserWindow, desktopCapturer, systemPreferences }, port) => {
      const http = process.getBuiltinModule('node:http')
      const https = process.getBuiltinModule('node:https')
      https.request = opts => {
        if (opts.host !== 'api.deepgram.com') throw new Error('Unexpected network request')
        return http.request({ hostname: '127.0.0.1', port, path: opts.path, headers: opts.headers, method: 'GET' })
      }
      systemPreferences.getMediaAccessStatus = () => 'granted'
      const call = new BrowserWindow({ title: 'Raven fixture call', width: 280, height: 160 })
      // Expose only this isolated app's windows to the real detector.
      desktopCapturer.getSources = async () => BrowserWindow.getAllWindows()
        .filter(w => w.isVisible() && !w.isMinimized())
        .map(w => ({ id: w.getMediaSourceId(), name: w.getTitle() === 'Raven fixture call' ? 'Конференция Zoom' : w.getTitle() === 'Raven fixture lobby' ? 'Zoom Workplace' : w.getTitle() })) as Electron.DesktopCapturerSource[]
      call.showInactive()
    }, address.port)
    await page.evaluate(async () => {
      await window.raven.apiKeysSave('test-only', 'test-only')
      await window.raven.storeSet('meetingAutoStart', 'off')
      await window.raven.storeSet('meetingAutoStop', true)
      window.raven.sendOnboardingCompleted()
      const result = await window.raven.audioStartRecording()
      if (!result.success) throw new Error(result.error)
    })
    await expect.poll(() => page.evaluate(() => window.raven.sessions.getActive())).toBeTruthy()
    // A poll must see the call before it is hidden, then two must miss it.
    await page.waitForTimeout(5500)
    const callId = await app.evaluate(({ BrowserWindow }) => {
      const call = BrowserWindow.getAllWindows().find(w => w.getTitle() === 'Raven fixture call')!
      call.hide()
      return call.id
    })
    await page.waitForTimeout(11000)
    expect(await page.evaluate(() => window.raven.audioGetState())).toMatchObject({ isRecording: true })
    await app.evaluate(({ BrowserWindow }, id) => {
      const call = BrowserWindow.fromId(id)!
      call.setTitle('Raven fixture lobby')
      call.showInactive()
    }, callId)
    await expect.poll(() => page.evaluate(() => window.raven.audioGetState()), { timeout: 15000 }).toMatchObject({ isRecording: false })
    await expect.poll(async () => {
      const sessions = await page.evaluate(() => window.raven.sessions.getAll())
      return sessions.length === 1 && Number(sessions[0].endedAt) > sessions[0].startedAt
    }).toBe(true)
  } finally {
    await app.close()
    stt.close()
    await rm(profile, { recursive: true, force: true })
  }
})
