import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import type { TranscriptEntry } from './database'
import { effectiveSttEngine, parseVocabulary, sanitizeKeyterms } from './transcriptProviderRouting'

interface Segment {
  text: string
  startMs: number
  speaker?: string | number
}

interface Options {
  language: string
  vocabulary: string
  preferredProvider: unknown
  deepgramKey: string
  assemblyKey: string
}

function transcriptEntries(segments: Segment[], startedAt: number): TranscriptEntry[] {
  const speakers = new Map<string | number, string>()
  return segments
    .filter((segment) => segment.text.trim() && Number.isFinite(segment.startMs) && segment.startMs >= 0)
    .sort((a, b) => a.startMs - b.startMs)
    .map(({ text, startMs, speaker }) => {
      if (speaker !== undefined && !speakers.has(speaker)) speakers.set(speaker, `Speaker ${speakers.size + 1}`)
      return {
        id: randomUUID(), source: 'system', text: text.trim(), isFinal: true,
        timestamp: startedAt + Math.round(startMs),
        ...(speaker !== undefined ? { speakerId: String(speaker), speakerName: speakers.get(speaker) } : {}),
      }
    })
}

async function jsonRequest<T>(url: string, provider: string, options: RequestInit & { duplex?: 'half' }): Promise<T> {
  let response: Response
  try {
    response = await fetch(url, { ...options, redirect: 'error' })
  } catch {
    throw new Error(options.signal?.aborted
      ? 'Transcription timed out. Try a shorter recording.'
      : `Could not reach ${provider}. Check your connection and try again.`)
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    if (response.status === 401 || response.status === 403) throw new Error(`Check your ${provider} key in Settings → API Keys.`)
    if (response.status === 400 || response.status === 415 || response.status === 422) {
      throw new Error(`${provider} could not read this recording. Check that it has an audio track and try MP3 or WAV.`)
    }
    throw new Error(`${provider} could not transcribe the file (HTTP ${response.status}).`)
  }
  return await response.json() as T
}

interface DeepgramResult {
  metadata?: { duration?: number }
  results?: {
    utterances?: Array<{ transcript: string; start: number; speaker?: number }>
    channels?: Array<{ alternatives?: Array<{ transcript?: string }> }>
  }
}

interface AssemblyResult {
  id: string
  status: 'queued' | 'processing' | 'completed' | 'error'
  audio_duration?: number
  text?: string
  utterances?: Array<{ text: string; start: number; speaker: string }>
}

export async function transcribeRecording(path: string, opts: Options) {
  const engine = effectiveSttEngine({
    language: opts.language, preferredProvider: opts.preferredProvider,
    hasAssemblyKey: !!opts.assemblyKey, hasDeepgramKey: !!opts.deepgramKey,
  })
  if (engine === 'none') throw new Error('Add a Deepgram or AssemblyAI key in Settings → API Keys.')

  const signal = AbortSignal.timeout(60 * 60_000)
  const file = await open(path, 'r')
  let segments: Segment[]
  let duration: number | undefined
  try {
    const stat = await file.stat()
    if (!stat.isFile() || !stat.size) throw new Error('Choose a non-empty audio or video file.')
    if (stat.size > 2_000_000_000) throw new Error('Choose a recording up to 2 GB.')
    const stream = file.createReadStream({ autoClose: false })
    try {
      const upload = {
        method: 'POST', duplex: 'half' as const, signal,
        body: stream as unknown as BodyInit,
      }
      const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': String(stat.size) }
      if (engine === 'deepgram') {
        const params = new URLSearchParams({
          model: 'nova-3', language: opts.language, smart_format: 'true',
          punctuate: 'true', diarize_model: 'latest', utterances: 'true',
        })
        for (const term of sanitizeKeyterms(parseVocabulary(opts.vocabulary))) params.append('keyterm', term)
        const result = await jsonRequest<DeepgramResult>(`https://api.deepgram.com/v1/listen?${params}`, 'Deepgram', {
          ...upload, headers: { ...headers, Authorization: `Token ${opts.deepgramKey}` },
        })
        segments = result.results?.utterances?.map((line) => ({
          text: line.transcript, startMs: line.start * 1000, speaker: line.speaker,
        })) ?? []
        if (!segments.length) segments = [{ text: result.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? '', startMs: 0 }]
        duration = result.metadata?.duration
      } else {
        const authorization = { Authorization: opts.assemblyKey }
        const { upload_url } = await jsonRequest<{ upload_url: string }>('https://api.assemblyai.com/v2/upload', 'AssemblyAI', {
          ...upload, headers: { ...headers, ...authorization },
        })
        const endpoint = 'https://api.assemblyai.com/v2/transcript'
        let result = await jsonRequest<AssemblyResult>(endpoint, 'AssemblyAI', {
          method: 'POST', signal, headers: { ...authorization, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            audio_url: upload_url, speech_models: ['universal-3-pro', 'universal-2'], speaker_labels: true,
            ...(opts.language === 'multi' ? { language_detection: true } : { language_code: opts.language.toLowerCase().replace('-', '_') }),
          }),
        })
        while (result.status === 'queued' || result.status === 'processing') {
          try {
            await delay(3000, undefined, { signal })
          } catch {
            throw new Error('Transcription timed out. Try a shorter recording.')
          }
          result = await jsonRequest<AssemblyResult>(`${endpoint}/${encodeURIComponent(result.id)}`, 'AssemblyAI', { headers: authorization, signal })
        }
        if (result.status !== 'completed') throw new Error('AssemblyAI could not transcribe this recording. Check that the file has an audio track.')
        segments = result.utterances?.map((line) => ({ text: line.text, startMs: line.start, speaker: line.speaker })) ?? []
        if (!segments.length) segments = [{ text: result.text ?? '', startMs: 0 }]
        duration = result.audio_duration
      }
    } finally {
      stream.destroy()
    }
  } finally {
    await file.close()
  }

  const endedAt = Date.now()
  const lastStartMs = segments.reduce((last, segment) => Number.isFinite(segment.startMs) ? Math.max(last, segment.startMs) : last, 0)
  const durationSeconds = Math.ceil(Math.max(Number.isFinite(duration) ? duration! : 0, lastStartMs / 1000, 1))
  const startedAt = endedAt - durationSeconds * 1000
  const transcript = transcriptEntries(segments, startedAt)
  if (!transcript.length) throw new Error('No speech was recognized in this recording.')
  return { transcript, startedAt, endedAt, durationSeconds }
}
