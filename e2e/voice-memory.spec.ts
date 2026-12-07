import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import Conf from 'conf'

test('assigning a name remembers a local voice across restart and lets the user forget it', async () => {
  const testInfo = test.info()
  const profile = await mkdtemp(join(tmpdir(), 'raven-voice-ui-'))
  const config = new Conf({ cwd: profile, configName: 'raven-config', projectName: 'project-raven', projectVersion: '2.5.0',
    encryptionKey: createHash('sha256').update(`${userInfo().username}-raven-v2`).digest('hex').slice(0, 32) })
  config.set({ onboardingComplete: true, aiProvider: 'ollama', deepgramApiKey: 'test-only', ollamaApiKey: 'test-only' })
  const launch = async () => {
    const app = await electron.launch({ args: [resolve('dist/main/index.js'), `--user-data-dir=${profile}`], env: { ...process.env, NODE_ENV: 'test' } })
    const page = await app.firstWindow()
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('permissions:get-status')
      ipcMain.handle('permissions:get-status', () => ({ microphone: 'granted', screen: 'granted', accessibility: 'granted' }))
    })
    await page.addInitScript(() => { navigator.mediaDevices.getUserMedia = async () => { throw new Error('Microphone is not used in this test.') } })
    await page.reload()
    await expect(page.getByRole('button', { name: 'Start Raven', exact: true })).toBeVisible()
    return { app, page }
  }
  let running: Awaited<ReturnType<typeof launch>> | undefined
  try {
    running = await launch()
    await running.page.evaluate(async () => {
      await window.raven.sessions.create({ id: 'voice-test', title: 'Voice memory test', transcript: [{ id: 'entry', source: 'system', text: 'Testing voice memory.', speakerId: 'voice-a', speakerName: 'Speaker 1', timestamp: Date.now(), isFinal: true }], aiResponses: [], summary: null, modeId: null, durationSeconds: 6, startedAt: Date.now(), endedAt: Date.now() } as Parameters<typeof window.raven.sessions.create>[0])
    })
    // Fixture is an already-extracted vector. Actual native inference is checked separately.
    await running.app.evaluate(({ app }) => {
      const require = process.getBuiltinModule('module').createRequire(`${app.getAppPath()}/package.json`)
      const Database = require('better-sqlite3')
      const path = process.getBuiltinModule('path')
      const db = new Database(path.join(app.getPath('userData'), 'data/raven.db'))
      const embedding = Array.from({ length: 512 }, (_, i) => i === 0 ? 1 : 0)
      db.prepare('INSERT INTO session_voice_samples (session_id, speaker_id, model_id, embedding_json, seconds) VALUES (?, ?, ?, ?, ?)')
        .run('voice-test', 'voice-a', 'eres2net-base-3dspeaker-16k:1a331345', JSON.stringify(embedding), 6)
      db.close()
    })
    await running.page.reload()
    await running.page.getByText('Voice memory test', { exact: true }).click()
    await running.page.getByRole('button', { name: 'Transcript', exact: true }).click()
    await running.page.getByRole('button', { name: 'Rename Speaker 1', exact: true }).click()
    await running.page.getByRole('textbox', { name: 'Speaker name' }).fill('Alice')
    await running.page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(running.page.getByRole('status')).toHaveText('Voice remembered locally for future meetings.')
    expect((await running.page.evaluate(() => window.raven.voices.list())).map(v => v.name)).toEqual(['Alice'])
    await running.app.close(); running = undefined
    running = await launch()
    expect((await running.page.evaluate(() => window.raven.voices.list())).map(v => v.name)).toEqual(['Alice'])
    await running.app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find(win => !win.webContents.getURL().includes('#overlay'))?.webContents.send('tray:open-settings') })
    await running.page.getByRole('button', { name: 'Audio', exact: true }).click()
    await expect(running.page.getByRole('button', { name: 'Forget Alice', exact: true })).toBeVisible()
    await running.page.screenshot({ path: testInfo.outputPath('remembered-voice.png'), fullPage: true })
    await running.page.getByRole('button', { name: 'Forget Alice', exact: true }).click()
    await expect(running.page.getByText('No voices remembered yet.', { exact: true })).toBeVisible()
    expect(await running.page.evaluate(() => window.raven.voices.list())).toEqual([])
  } finally {
    if (running) await running.app.close()
    await rm(profile, { recursive: true, force: true })
  }
})
