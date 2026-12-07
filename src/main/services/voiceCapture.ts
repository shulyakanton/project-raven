const RATE = 16000
const MIN_SAMPLES = RATE * 6
const MAX_SAMPLES = RATE * 12

/** PCM offsets must match exactly the bytes sent to the current STT connection. */
export class VoiceCapture {
  private audio: Array<{ start: number; data: Buffer }> = []
  private end = 0
  private voices = new Map<string, { chunks: Buffer[]; samples: number; computed: number; lastEnd: number }>()

  constructor(private readonly analyze: (speakerId: string, pcm: Buffer) => void) {}

  append(pcm: Buffer): void {
    if (pcm.length % 2) return
    this.audio.push({ start: this.end, data: Buffer.from(pcm) })
    this.end += pcm.length / 2
    while (this.audio.length && this.audio[0].start + this.audio[0].data.length / 2 < this.end - RATE * 90) this.audio.shift()
  }

  addSpeech(speakerId: string, start: number, end: number): void {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return
    let from = Math.floor(start * RATE)
    const to = Math.min(Math.floor(end * RATE), this.end)
    if (from < (this.audio[0]?.start ?? this.end) || to <= from) return
    let voice = this.voices.get(speakerId)
    if (!voice) {
      if (this.voices.size >= 32) return
      voice = { chunks: [], samples: 0, computed: 0, lastEnd: 0 }; this.voices.set(speakerId, voice)
    }
    from = Math.max(from, voice.lastEnd)
    if (voice.samples >= MAX_SAMPLES || to <= from) return
    voice.lastEnd = to
    for (const chunk of this.audio) {
      const a = Math.max(from, chunk.start), b = Math.min(to, chunk.start + chunk.data.length / 2, a + MAX_SAMPLES - voice.samples)
      if (b > a) {
        voice.chunks.push(Buffer.from(chunk.data.subarray((a - chunk.start) * 2, (b - chunk.start) * 2)))
        voice.samples += b - a
      }
    }
    if (voice.samples < MIN_SAMPLES || (voice.computed > 0 && voice.samples < MAX_SAMPLES)) return
    voice.computed = voice.samples
    const pcm = Buffer.concat(voice.chunks)
    if (voice.samples >= MAX_SAMPLES) voice.chunks = []
    this.analyze(speakerId, pcm)
  }

}
