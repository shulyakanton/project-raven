import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import Conf from 'conf'

test('onboarding keeps draft keys across restart without Next', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'raven-key-persistence-'))
  const config = new Conf({
    cwd: profile, configName: 'raven-config', projectName: 'project-raven', projectVersion: '2.5.0',
    encryptionKey: createHash('sha256').update(`${userInfo().username}-raven-v2`).digest('hex').slice(0, 32),
  })
  config.set({ onboardingStep: 3, aiProvider: 'ollama' })
  const launch = () => electron.launch({
    args: [resolve('dist/main/index.js'), `--user-data-dir=${profile}`],
    env: { ...process.env, NODE_ENV: 'test' },
  })
  let app = await launch()
  try {
    const page = await app.firstWindow()
    const deepgram = page.getByPlaceholder('Enter your Deepgram API key')
    const ollama = page.getByPlaceholder('Ollama Cloud API key')
    await deepgram.fill('draft-deepgram-test-only')
    await ollama.fill('draft-ollama-test-only')
    // The saved flag prevents the close from racing the asynchronous IPC write.
    await expect(page.getByText('Keys saved locally')).toBeVisible({ timeout: 3000 })
    const rawConfig = await readFile(join(profile, 'raven-config.json'), 'utf8')
    expect(rawConfig).not.toContain('draft-deepgram-test-only')
    expect(rawConfig).not.toContain('draft-ollama-test-only')
    await app.close()
    app = await launch()
    const restored = await app.firstWindow()
    await expect(restored.getByPlaceholder('Enter your Deepgram API key')).toHaveValue('draft-deepgram-test-only')
    await expect(restored.getByPlaceholder('Ollama Cloud API key')).toHaveValue('draft-ollama-test-only')
    await expect(restored.getByRole('heading', { name: 'API Keys' })).toBeVisible()
  } finally {
    await app.close()
    await rm(profile, { recursive: true, force: true })
  }
})
