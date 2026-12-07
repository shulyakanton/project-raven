import { BrowserWindow, screen } from 'electron'
import { getSetting, saveSetting } from './store'

export type DictationIndicatorState = 'starting' | 'listening' | 'processing' | 'done' | 'error'
const WIDTH = 340
const HEIGHT = 78
const BAR_COUNT = 18
let revision = 0
let window: BrowserWindow | null = null
let positionTimer: ReturnType<typeof setTimeout> | null = null
let rememberedPosition: { x: number; y: number } | null = null
let hideTimer: ReturnType<typeof setTimeout> | null = null
let listening = false
let ready = false
let updating = false
let lastUpdate = -Infinity
let levels = Array<number>(BAR_COUNT).fill(0)

/** Native capture emits mono, little-endian signed PCM16 at 16 kHz. */
export function dictationAudioLevel(audio: Buffer): number {
  const samples = Math.floor(audio.length / 2)
  if (!samples) return 0
  let energy = 0
  for (let i = 0; i < samples; i++) energy += (audio.readInt16LE(i * 2) / 32768) ** 2
  const rms = Math.sqrt(energy / samples)
  return Math.min(1, Math.sqrt(Math.max(0, rms - 0.002)) * 3)
}

export function updateDictationIndicatorAudio(audio: Buffer): void {
  const now = performance.now()
  if (!listening || !ready || updating || !window || window.isDestroyed() || now - lastUpdate < 50) return
  lastUpdate = now
  levels = [...levels.slice(1), dictationAudioLevel(audio)]
  updating = true
  // Only normalized numbers enter this fixed script; microphone audio stays in main.
  void window.webContents.executeJavaScript(`document.querySelectorAll('.bar').forEach((bar, i) => { bar.style.height = (3 + ${JSON.stringify(levels)}[i] * 27) + 'px' })`)
    .catch(() => { /* A state transition can replace the document during an update. */ })
    .finally(() => { updating = false })
}

/** A non-activating, draggable HUD keeps keyboard focus in the receiving app. */
export function showDictationIndicator(state: DictationIndicatorState): void {
  if (hideTimer) clearTimeout(hideTimer)
  hideTimer = null
  listening = state === 'listening'
  ready = false
  levels = Array<number>(BAR_COUNT).fill(0)
  lastUpdate = -Infinity
  if (!window || window.isDestroyed()) {
    window = new BrowserWindow({
      width: WIDTH, height: HEIGHT, show: false, frame: false, transparent: true,
      resizable: false, focusable: false, skipTaskbar: true, alwaysOnTop: true,
      acceptFirstMouse: true, hasShadow: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    })
    const hud = window
    hud.setAlwaysOnTop(true, 'floating')
    hud.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    hud.on('moved', () => {
      if (hud.isDestroyed()) return
      const [x, y] = hud.getPosition()
      rememberedPosition = { x, y }
      if (positionTimer) clearTimeout(positionTimer)
      positionTimer = setTimeout(() => {
        positionTimer = null
        saveSetting('dictationIndicatorPosition', rememberedPosition)
      }, 200)
    })
  }
  const current = ++revision
  const hud = window
  const position = rememberedPosition ?? getSetting('dictationIndicatorPosition')
  const saved = position && Number.isFinite(position.x) && Number.isFinite(position.y) ? position : null
  const { x, y, width, height } = (saved
    ? screen.getDisplayMatching({ ...saved, width: WIDTH, height: HEIGHT })
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())).workArea
  hud.setPosition(
    Math.round(Math.max(x, Math.min(saved?.x ?? x + (width - WIDTH) / 2, x + Math.max(0, width - WIDTH)))),
    Math.round(Math.max(y, Math.min(saved?.y ?? y + height - 110, y + Math.max(0, height - HEIGHT)))),
  )
  const labels = { starting: 'Подключаю микрофон', listening: 'Записываю голос', processing: 'Распознаю речь', done: 'Текст вставлен', error: 'Диктовка не завершена' }
  const details = { starting: 'Подготовка к диктовке', listening: 'Повторное нажатие завершит запись', processing: 'Запись закончена · Подождите', done: 'Готово', error: 'Подробности в сообщении Raven' }
  const color = listening ? '#fb7185' : state === 'done' ? '#4ade80' : state === 'error' ? '#fbbf24' : '#a78bfa'
  const bars = Array.from({ length: BAR_COUNT }, (_, i) => `<span class="bar" style="animation-delay:${i * -65}ms"></span>`).join('')
  const html = `<!doctype html><html lang="ru"><meta charset="utf-8"><title>Диктовка Raven</title><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>
    *{box-sizing:border-box}body{margin:8px;background:transparent;font-family:-apple-system,BlinkMacSystemFont,sans-serif;color:#fff;user-select:none}
    .pill{height:62px;display:flex;align-items:center;gap:13px;padding:12px 16px;border-radius:20px;background:rgba(24,24,27,.96);border:1px solid #ffffff26;box-shadow:0 3px 10px #0004;-webkit-app-region:drag;cursor:grab}
    .wave{width:70px;height:32px;display:flex;align-items:center;justify-content:center;gap:2px;flex-shrink:0;color:${color}}
    .bar{display:block;width:2px;height:3px;border-radius:2px;background:currentColor;transition:height 80ms ease-out;${state === 'processing' ? 'animation:pulse 900ms ease-in-out infinite' : ''}}
    strong{display:block;font-size:14px;font-weight:600}small{display:block;margin-top:4px;font-size:10px;color:#c4c4cc}
    @keyframes pulse{50%{height:22px;opacity:.5}}
    @media(prefers-reduced-motion:reduce){.bar{animation:none;transition:none}}
    </style><div class="pill" role="status" title="Перетащите, чтобы переместить"><div class="wave" aria-hidden="true">${state === 'done' ? '✓' : state === 'error' ? '!' : bars}</div><div><strong>${labels[state]}</strong><small>${details[state]}</small></div></div></html>`
  void hud.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).then(() => {
    if (current === revision && !hud.isDestroyed()) { ready = true; hud.showInactive() }
  }).catch(() => { /* Dictation must still work if the HUD cannot render. */ })
  if (state === 'done' || state === 'error') hideTimer = setTimeout(hideDictationIndicator, state === 'done' ? 1800 : 3500)
}

export function hideDictationIndicator(): void {
  revision++
  listening = false
  ready = false
  if (hideTimer) clearTimeout(hideTimer)
  hideTimer = null
  if (window && !window.isDestroyed()) window.hide()
}

export function disposeDictationIndicator(): void {
  hideDictationIndicator()
  if (positionTimer) {
    clearTimeout(positionTimer)
    positionTimer = null
    saveSetting('dictationIndicatorPosition', rememberedPosition)
  }
  rememberedPosition = null
  if (window && !window.isDestroyed()) window.destroy()
  window = null
}
