'use strict'

/** Local builds reuse the certificate in login Keychain. Apple release signing stays with electron-builder. */

const { execFileSync } = require('child_process')
const fs = require('fs')
const path = require('path')
const os = require('os')
const { createHash } = require('crypto')

const BUNDLE_ID = 'com.laxcorpresearch.raven'
const LOCAL_CERTIFICATE = path.join(os.homedir(), 'Library/Application Support/project-raven/signing/raven-local.cer')

/**
 * True when electron-builder will not apply a Developer ID signature.
 * @param {NodeJS.ProcessEnv} [env]
 */
function shouldAdhocSignMacApp(env = process.env) {
  if (env.CSC_LINK || env.CSC_NAME) return false
  return env.CSC_IDENTITY_AUTO_DISCOVERY === 'false'
}

/**
 * @param {string} appPath
 * @param {{ execFileSync: typeof execFileSync, existsSync: (p: string) => boolean }} [deps]
 */
function adhocSignMacApp(appPath, deps) {
  const run = deps?.execFileSync ?? execFileSync
  const exists = deps?.existsSync ?? fs.existsSync
  if (!exists(appPath)) {
    throw new Error(`afterPack: Mac app not found at ${appPath}`)
  }
  run(
    'codesign',
    ['--force', '--sign', '-', '--identifier', BUNDLE_ID, appPath],
    { stdio: 'inherit' },
  )
}

async function signLocalMacApp(appPath, certificatePath, deps = {}) {
  const readFile = deps.readFileSync ?? fs.readFileSync
  const sign = deps.signAsync ?? require('@electron/osx-sign').signAsync
  const identity = createHash('sha1').update(readFile(certificatePath)).digest('hex').toUpperCase()
  await sign({
    app: appPath,
    platform: 'darwin',
    identity,
    // A local certificate anchors the designated requirement without trusting a new root CA.
    identityValidation: false,
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
    ignore: filePath => /\/(?:linux|win32)\/|\.(?:dll|exe|so)(?:\.|$)/i.test(filePath),
    optionsForFile: () => ({
      entitlements: path.join(__dirname, '../build/entitlements.mac.plist'),
      hardenedRuntime: true,
      timestamp: 'none',
    }),
  })
}

/**
 * @param {{ electronPlatformName: string, appOutDir: string, packager: { appInfo: { productFilename: string } } }} context
 */
async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return
  if (process.env.CSC_LINK || process.env.CSC_NAME) return
  const appPath = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
  )
  if (fs.existsSync(LOCAL_CERTIFICATE)) {
    await signLocalMacApp(appPath, LOCAL_CERTIFICATE)
  } else if (shouldAdhocSignMacApp()) {
    adhocSignMacApp(appPath)
  }
}

module.exports = afterPack
module.exports._adhocSignMacApp = adhocSignMacApp
module.exports._shouldAdhocSignMacApp = shouldAdhocSignMacApp
module.exports._BUNDLE_ID = BUNDLE_ID

module.exports._signLocalMacApp = signLocalMacApp
