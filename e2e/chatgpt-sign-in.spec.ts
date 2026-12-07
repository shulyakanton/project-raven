import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('the ChatGPT sign-in command reaches the main process from Raven', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'raven-chatgpt-e2e-'))
  const app = await electron.launch({
    args: [resolve('dist/main/index.js'), `--user-data-dir=${profile}`],
    env: { ...process.env, NODE_ENV: 'test' },
  })
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ shell }) => {
      shell.openExternal = async (address) => {
        const authorize = new URL(address)
        if (authorize.origin !== 'https://auth.openai.com') throw new Error('Unexpected OAuth destination')
        const callback = new URL(authorize.searchParams.get('redirect_uri')!)
        callback.searchParams.set('state', authorize.searchParams.get('state')!)
        callback.searchParams.set('error', 'access_denied')
        await fetch(callback)
      }
    })
    await expect(page.evaluate(() => window.raven.chatGpt.status()))
      .resolves.toEqual({ connected: false, models: [] })
    await expect(page.evaluate(() => window.raven.chatGpt.connect()))
      .resolves.toMatchObject({ __ipcError: true, error: 'ChatGPT sign-in was declined or could not be completed.' })
  } finally {
    await app.close()
    await rm(profile, { recursive: true, force: true })
  }
})
