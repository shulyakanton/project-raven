import { app, utilityProcess, type UtilityProcess } from 'electron'
import { createRequire } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, chmodSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { databaseService, type VoiceProfile } from './database'

export const VOICE_MODEL_ID = 'eres2net-base-3dspeaker-16k:1a331345'
const MODEL_SHA = '1a331345f04805badbb495c775a6ddffcdd1a732567d5ec8b3d5749e3c7a5e4b'
const DIM = 512
const require = createRequire(import.meta.url)

export function normalizedVoice(vector: number[]): number[] | null {
  if (vector.length !== DIM || !vector.every(Number.isFinite)) return null
  const norm = Math.hypot(...vector)
  return norm > 0 ? vector.map(v => v / norm) : null
}

function cosine(a: number[], b: number[]): number {
  return a.reduce((sum, v, i) => sum + v * b[i], 0)
}

export function matchVoice(vector: number[], profiles: VoiceProfile[]): VoiceProfile | null {
  const candidates = profiles.filter(p => p.modelId === VOICE_MODEL_ID).map(profile => ({
    profile,
    score: Math.max(-1, ...profile.embeddings.map(normalizedVoice).filter((v): v is number[] => v !== null).map(v => cosine(vector, v))),
  })).sort((a, b) => b.score - a.score)
  // shortcut: conservative model-specific thresholds; calibrate with real calls before relaxing them.
  return candidates[0]?.score >= 0.6 && candidates[0].score - (candidates[1]?.score ?? -1) >= 0.15 ? candidates[0].profile : null
}

class VoiceMemory {
  private child: UtilityProcess | null = null
  private sequence = 0
  private jobs = new Map<number, { resolve: (v: number[]) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()

  private worker(): UtilityProcess {
    if (this.child) return this.child
    const root = app.isPackaged ? join(process.resourcesPath, 'voice') : join(dirname(fileURLToPath(import.meta.url)), '../../resources/voice')
    const model = join(root, 'speaker-embedding.onnx')
    if (!existsSync(model) || createHash('sha256').update(readFileSync(model)).digest('hex') !== MODEL_SHA) throw new Error('Voice recognition model is missing or damaged. Reinstall Raven.')
    const child = utilityProcess.fork(join(root, 'embedding-worker.cjs'), [require.resolve('sherpa-onnx-node'), model], { serviceName: 'Raven voice recognition', stdio: 'pipe' })
    child.stdout?.resume(); child.stderr?.resume()
    child.on('message', (data: { id: number; embedding?: number[]; error?: string }) => {
      const job = this.jobs.get(data.id)
      if (!job) return
      this.jobs.delete(data.id); clearTimeout(job.timer)
      const vector = Array.isArray(data.embedding) ? normalizedVoice(data.embedding) : null
      if (vector) job.resolve(vector)
      else job.reject(new Error(data.error || 'Voice analysis returned an invalid profile.'))
    })
    child.on('exit', () => {
      if (this.child !== child) return
      this.child = null
      for (const job of this.jobs.values()) { clearTimeout(job.timer); job.reject(new Error('Voice analysis process stopped.')) }
      this.jobs.clear()
    })
    this.child = child
    return child
  }

  private extract(pcm: Buffer): Promise<number[]> {
    if (pcm.length < 16000 * 2 * 6 || pcm.length > 16000 * 2 * 12 || pcm.length % 2) return Promise.reject(new Error('Voice recognition needs 6-12 seconds of speech.'))
    const samples = new Float32Array(pcm.length / 2)
    let energy = 0
    for (let i = 0; i < samples.length; i++) { samples[i] = pcm.readInt16LE(i * 2) / 32768; energy += samples[i] ** 2 }
    if (Math.sqrt(energy / samples.length) < 0.002) return Promise.reject(new Error('Voice sample is too quiet.'))
    return new Promise((resolve, reject) => {
      let id = 0
      try {
        if (this.jobs.size >= 16) throw new Error('Voice analysis is busy. Try the next speaker turn.')
        const child = this.worker()
        id = ++this.sequence
        const timer = setTimeout(() => { child.kill() }, 20_000)
        this.jobs.set(id, { resolve, reject, timer })
        child.postMessage({ id, samples })
      } catch (error) {
        const job = this.jobs.get(id)
        if (job) { clearTimeout(job.timer); this.jobs.delete(id) }
        reject(error instanceof Error ? error : new Error('Voice analysis failed.'))
      }
    })
  }

  async analyze(sessionId: string, speakerId: string, pcm: Buffer, persist: boolean): Promise<VoiceProfile | null> {
    const scope = databaseService.getVoiceMemoryScope()
    const embedding = await this.extract(pcm)
    if (databaseService.getVoiceMemoryScope() !== scope) return null
    if (persist) {
      if (!databaseService.getSession(sessionId)) return null
      // Voiceprints stay in the local database and are never added to cloud sync payloads.
      chmodSync(dirname(scope), 0o700)
      databaseService.saveVoiceSample(sessionId, speakerId, { modelId: VOICE_MODEL_ID, embedding, seconds: pcm.length / 32000 })
    }
    return matchVoice(embedding, databaseService.getVoiceProfiles())
  }

  remember(sessionId: string, speakerId: string, name: string): { remembered: boolean; message: string } {
    const sample = databaseService.getVoiceSample(sessionId, speakerId)
    const vector = sample && sample.modelId === VOICE_MODEL_ID && sample.seconds >= 6 ? normalizedVoice(sample.embedding) : null
    if (!vector) return { remembered: false, message: 'Name saved. No voice profile is available: record at least six seconds of this speaker in a new meeting.' }
    const key = (s: string) => s.normalize('NFKC').toLocaleLowerCase().trim()
    const existing = databaseService.getVoiceProfiles().find(p => key(p.name) === key(name) && p.modelId === VOICE_MODEL_ID)
    if (existing && !matchVoice(vector, [existing])) return { remembered: false, message: 'Name saved, but this sample differs from the remembered voice. Forget the old profile before replacing it.' }
    const profile = { id: existing?.id || randomUUID(), name, modelId: VOICE_MODEL_ID, embeddings: [...(existing?.embeddings || []), vector].slice(-5) }
    databaseService.saveVoiceProfile(profile)
    return { remembered: true, message: 'Voice remembered locally for future meetings.' }
  }

  list() { return databaseService.getVoiceProfiles().map(p => ({ id: p.id, name: p.name })) }
  forget(id: unknown): boolean {
    if (typeof id !== 'string' || !id || id.length > 128) throw new Error('Invalid voice profile.')
    return databaseService.forgetVoiceProfile(id)
  }
  dispose(): void { this.child?.kill() }
}

export const voiceMemory = new VoiceMemory()
