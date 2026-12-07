import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import Conf from 'conf'

test('speaker names remain separate and persist after renaming and restart', async () => {
  const testInfo = test.info()
  const profile = await mkdtemp(join(tmpdir(), 'raven-speakers-'))
  const config = new Conf({ cwd: profile, configName: 'raven-config', projectName: 'project-raven', projectVersion: '2.5.0',
    encryptionKey: createHash('sha256').update(`${userInfo().username}-raven-v2`).digest('hex').slice(0, 32) })
  config.set({ onboardingComplete: true, aiProvider: 'ollama', deepgramApiKey: 'test-only', ollamaApiKey: 'test-only' })
  const launch = async () => {
    const app = await electron.launch({ args: [resolve('dist/main/index.js'), `--user-data-dir=${profile}`], env: { ...process.env, NODE_ENV: 'test' } })
    const page = await app.firstWindow()
    // This test never captures audio; macOS permissions are outside the fixture.
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('permissions:get-status')
      ipcMain.handle('permissions:get-status', () => ({ microphone: 'granted', screen: 'granted', accessibility: 'granted' }))
    })
    await page.reload()
    await expect(page.getByRole('button', { name: 'Start Raven', exact: true })).toBeVisible()
    return { app, page }
  }
  let running: { app: ElectronApplication; page: Awaited<ReturnType<ElectronApplication['firstWindow']>> } | undefined
  try {
    running = await launch()
    await running.page.evaluate(async () => {
      await window.raven.sessions.create({ id: 'diarization-test', title: 'Speaker test', startedAt: Date.now(), endedAt: Date.now(), durationSeconds: 10,
        modeId: null, summary: null, aiResponses: [], transcript: [
          { id: 'a', source: 'system', speakerId: 'voice-a', speakerName: 'Speaker 1', text: 'Good morning.', timestamp: Date.now(), isFinal: true },
          { id: 'b', source: 'system', speakerId: 'voice-b', speakerName: 'Speaker 2', text: 'Hello.', timestamp: Date.now() + 1, isFinal: true },
          { id: 'c', source: 'system', speakerId: 'voice-a', speakerName: 'Speaker 1', text: 'Let us begin.', timestamp: Date.now() + 2, isFinal: true },
        ] } as Parameters<typeof window.raven.sessions.create>[0])
    })
    await running.page.reload()
    await running.page.getByText('Speaker test', { exact: true }).click()
    await running.page.getByRole('button', { name: 'Transcript', exact: true }).click()
    await expect(running.page.getByRole('button', { name: 'Rename Speaker 1', exact: true })).toHaveCount(2)
    await running.page.getByRole('button', { name: 'Rename Speaker 1', exact: true }).first().click()
    await running.page.getByRole('textbox', { name: 'Speaker name' }).fill('Мария')
    await running.page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(running.page.getByRole('button', { name: 'Rename Мария', exact: true })).toHaveCount(2)
    await expect(running.page.getByRole('button', { name: 'Rename Speaker 2', exact: true })).toHaveCount(1)
    await running.page.screenshot({ path: testInfo.outputPath('speaker-renamed.png'), fullPage: true })
    const saved = await running.page.evaluate(() => window.raven.sessions.get('diarization-test'))
    expect(saved?.transcript.map(e => e.speakerName)).toEqual(['Мария', 'Speaker 2', 'Мария'])
    await running.app.close(); running = undefined
    running = await launch()
    await running.page.getByText('Speaker test', { exact: true }).click()
    await running.page.getByRole('button', { name: 'Transcript', exact: true }).click()
    await expect(running.page.getByRole('button', { name: 'Rename Мария', exact: true })).toHaveCount(2)
    await expect(running.page.getByRole('button', { name: 'Rename Speaker 2', exact: true })).toHaveCount(1)
  } finally {
    if (running) await running.app.close()
    await rm(profile, { recursive: true, force: true })
  }
})
