import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('imports an MP4 into a finished session and reports an unreadable recording', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'raven-import-test-'))
  const recording = join(profile, 'Test recording.mp4')
  await writeFile(recording, 'test media')
  const app = await electron.launch({
    args: [resolve('dist/main/index.js'), `--user-data-dir=${profile}`],
    env: { ...process.env, NODE_ENV: 'test' },
  })
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ dialog, ipcMain }, path) => {
      ipcMain.removeHandler('permissions:get-status')
      ipcMain.handle('permissions:get-status', () => ({ microphone: 'granted', screen: 'granted', accessibility: 'granted' }))
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
      const actualFetch = globalThis.fetch
      let attempts = 0
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input))
        if (url.hostname !== 'api.deepgram.com' || url.pathname !== '/v1/listen') return actualFetch(input, init)
        const body = await new Response(init?.body).text()
        if (body !== 'test media' || url.searchParams.get('language') !== 'ru' ||
            new Headers(init?.headers).get('authorization') !== 'Token import-test') {
          throw new Error('Unexpected transcription request')
        }
        if (++attempts === 1) return new Response(null, { status: 422 })
        return Response.json({
          metadata: { duration: 8.3 },
          results: { utterances: [
            { transcript: 'Проверяем импорт.', start: 0.5, speaker: 0 },
            { transcript: 'Вторая реплика.', start: 3, speaker: 1 },
          ] },
        })
      }
    }, recording)
    await page.evaluate(async () => {
      await window.raven.apiKeysSave('import-test', 'import-test')
      await window.raven.storeSet('onboardingComplete', true)
      await window.raven.storeSet('transcriptionLanguage', 'ru')
    })
    await page.reload()
    const importButton = page.getByRole('button', { name: 'Import recording', exact: true })
    await importButton.click()
    await expect(page.getByRole('alert')).toContainText('Check that it has an audio track')
    expect(await page.evaluate(() => window.raven.sessions.getAll())).toHaveLength(0)
    await importButton.click()
    await expect(page.getByRole('heading', { name: 'Test recording' })).toBeVisible()
    await page.getByRole('button', { name: 'Transcript', exact: true }).click()
    await expect(page.getByText('Проверяем импорт.')).toBeVisible()
    await expect(page.getByText('Speaker 2', { exact: true })).toBeVisible()
  } finally {
    await app.close()
    await rm(profile, { recursive: true, force: true })
  }
})
