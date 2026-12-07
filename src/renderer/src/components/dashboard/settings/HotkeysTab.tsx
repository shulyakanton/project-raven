import { useState, useEffect } from 'react'
import { detectMacPlatform, modifierLabel, shortcutKeycaps } from '../../../lib/shortcutLabels'

export function HotkeysTab() {
  const [dictationShortcut, setDictationShortcut] = useState('Alt+Space')
  const [capturing, setCapturing] = useState(false)
  const [shortcutError, setShortcutError] = useState('')
  useEffect(() => {
    void window.raven.dictation.getState().then(state => setDictationShortcut(state.shortcut)).catch(() => setShortcutError('Could not load dictation settings.'))
    return () => { void window.raven.dictation.resumeShortcut() }
  }, [])
  const isMac = detectMacPlatform()
  const cmdKey = modifierLabel(isMac)

  const hotkeyGroups = [
    {
      title: 'General',
      shortcuts: [
        {
          action: 'Toggle visibility of Raven',
          icon: (
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 8V6a2 2 0 012-2h2M3 16v2a2 2 0 002 2h2m10-16h2a2 2 0 012 2v2m0 8v2a2 2 0 01-2 2h-2" />
            </svg>
          ),
          keys: [cmdKey, '\\'],
        },
        {
          action: 'Ask Raven for help',
          icon: (
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z" />
            </svg>
          ),
          keys: shortcutKeycaps('assist', isMac),
        },
        {
          action: 'Start or stop recording',
          icon: (
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 18.75a6 6 0 006-6v-1.5m-6 7.5a6 6 0 01-6-6v-1.5m6 7.5v3.75m-3.75 0h7.5M12 15.75a3 3 0 01-3-3V4.5a3 3 0 116 0v8.25a3 3 0 01-3 3z" />
            </svg>
          ),
          keys: shortcutKeycaps('recording', isMac),
        },
        {
          action: 'Clear current conversation',
          icon: (
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99" />
            </svg>
          ),
          keys: shortcutKeycaps('clear', isMac),
        },
      ],
    },
  ]

  return (
    <div className="space-y-6 max-w-xl">
      <div>
        <h3 className="text-lg font-semibold text-gray-900">Keyboard shortcuts</h3>
        <p className="text-sm text-gray-500 mt-1">
          Raven works with these easy to remember commands.
        </p>
      </div>

      {isMac && <div className="rounded-xl border border-gray-200 p-4 space-y-3">
        <h4 className="font-medium text-gray-900">Dictation in any app</h4>
        <p className="text-sm text-gray-500">Press once to dictate, again to insert the text. Uses your microphone and Deepgram. A floating indicator shows recording, transcription and completion without taking focus. Up to five minutes per take.</p>
        <label className="block text-sm text-gray-700">Dictation shortcut</label>
        {capturing ? <input autoFocus readOnly aria-label="Record dictation shortcut" placeholder="Press a shortcut…"
          className="w-full rounded-lg border border-blue-500 px-3 py-2 text-sm"
          onBlur={() => { setCapturing(false); void window.raven.dictation.resumeShortcut() }}
          onKeyDown={async event => {
            event.preventDefault(); event.stopPropagation()
            if (event.key === 'Escape' && !event.altKey && !event.ctrlKey && !event.metaKey) { setCapturing(false); void window.raven.dictation.resumeShortcut(); return }
            if (['Alt', 'Shift', 'Control', 'Meta'].includes(event.key)) return
            const key = event.code === 'Space' ? 'Space' : event.code.startsWith('Key') ? event.code.slice(3) : event.code.startsWith('Digit') ? event.code.slice(5) : event.code.replace('Arrow', '')
            const modifiers = [event.metaKey && 'Command', event.ctrlKey && 'Control', event.altKey && 'Alt', event.shiftKey && 'Shift'].filter(Boolean)
            if (!modifiers.length) { setShortcutError('Include Command, Control, Option or Shift.'); return }
            try {
              const value = [...modifiers, key].join('+')
              const result = await window.raven.dictation.setShortcut(value)
              if (!result.success) setShortcutError(result.error || 'Shortcut unavailable.')
              else { setDictationShortcut(value); setShortcutError('') }
            } catch { setShortcutError('Could not save shortcut. Try again.') }
            setCapturing(false); void window.raven.dictation.resumeShortcut()
          }} /> : <button className="rounded-lg border border-gray-300 px-3 py-2 text-sm hover:bg-gray-50" aria-label="Change dictation shortcut"
          onClick={async () => { await window.raven.dictation.suspendShortcut(); setCapturing(true); setShortcutError('') }}>
          {dictationShortcut.replace(/Alt/g, 'Option').replace(/\+/g, ' + ')} · Change
        </button>}
        {shortcutError && <p role="alert" className="text-sm text-red-600">{shortcutError}</p>}
      </div>}

      {hotkeyGroups.map((group, groupIndex) => (
        <div key={groupIndex} className="space-y-2">
          <h4 className="text-sm font-semibold text-gray-900">{group.title}</h4>
          <div className="space-y-1">
            {group.shortcuts.map((shortcut, index) => (
              <div
                key={index}
                className="flex items-center justify-between py-3 px-3 rounded-lg hover:bg-gray-50 transition-colors"
              >
                <div className="flex items-center gap-3">
                  <span className="text-gray-400">{shortcut.icon}</span>
                  <span className="text-sm text-gray-700">{shortcut.action}</span>
                </div>
                <div className="flex items-center gap-1">
                  {shortcut.keys.map((key, keyIndex) => (
                    <kbd
                      key={keyIndex}
                      className="min-w-[28px] h-7 px-2 flex items-center justify-center text-xs font-medium text-gray-600 bg-gray-100 border border-gray-200 rounded-md shadow-sm"
                    >
                      {key}
                    </kbd>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}
