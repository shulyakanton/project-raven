import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('generates and regenerates meeting notes with the selected provider and model', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'raven-summary-model-'))
  const app = await electron.launch({
    args: [resolve('dist/main/index.js'), `--user-data-dir=${profile}`],
    env: { ...process.env, NODE_ENV: 'test' },
  })
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('permissions:get-status')
      ipcMain.handle('permissions:get-status', () => ({ microphone: 'granted', screen: 'granted', accessibility: 'granted' }))
      globalThis.fetch = async (input, init) => {
        const body = JSON.parse(String(init?.body))
        if (new URL(String(input)).hostname !== 'ollama.com' ||
            !['glm-5.2', 'glm-5.3-flash'].includes(body.model)) throw new Error('Unexpected notes route')
        return Response.json({ choices: [{ message: { content: 'TITLE: Meeting\nSUMMARY: Notes from ' + body.model } }] })
      }
    })
    await page.evaluate(async () => {
      await window.raven.apiKeysSave('test-only', 'test-only', undefined, { ollamaApiKey: 'test-only' })
      await window.raven.storeSet('onboardingComplete', true)
      const now = Date.now()
      await window.raven.sessions.create({
        id: 'model-test', title: 'Quarterly planning', startedAt: now, endedAt: now, durationSeconds: 30,
        transcript: [{ id: 't', source: 'mic', text: 'We decided to publish the quarterly plan next Friday.', timestamp: now, isFinal: true }],
        modeId: null, summary: null, aiResponses: [],
      } as Parameters<typeof window.raven.sessions.create>[0])
    })
    await page.reload()
    await page.getByText('Quarterly planning', { exact: true }).click()
    const picker = page.getByRole('combobox', { name: 'Summary model' })
    await expect(picker).toBeVisible()
    await picker.selectOption({ label: 'GLM-5.2 (Ollama Cloud)' })
    await page.getByRole('button', { name: 'Generate Summary', exact: true }).click()
    await expect(page.getByText('Notes from glm-5.2', { exact: true })).toBeVisible()
    await picker.selectOption({ label: 'GLM-5.3 Flash (Ollama Cloud)' })
    await page.getByRole('button', { name: 'Regenerate summary', exact: true }).click()
    await expect(page.getByText('Notes from glm-5.3-flash', { exact: true })).toBeVisible()
    expect(await page.evaluate(() => window.raven.storeGet('notesProvider'))).toBe('')
  } finally {
    await app.close()
    await rm(profile, { recursive: true, force: true })
  }
})
