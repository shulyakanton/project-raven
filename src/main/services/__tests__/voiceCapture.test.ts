import { describe, it, expect, vi } from 'vitest'
import { VoiceCapture } from '../voiceCapture'

const pcm = (seconds: number, sample = 1000) => {
  const b = Buffer.alloc(seconds * 32000)
  for (let i = 0; i < b.length; i += 2) b.writeInt16LE(sample, i)
  return b
}

describe('VoiceCapture', () => {
  it('collects only diarized speech for each voice and waits for six seconds', () => {
    const analyze = vi.fn(), capture = new VoiceCapture(analyze)
    capture.append(pcm(4, 1000)); capture.append(pcm(4, 2000)); capture.append(pcm(4, 3000))
    capture.addSpeech('alice', 0, 4)
    capture.addSpeech('bob', 4, 8)
    expect(analyze).not.toHaveBeenCalled()
    capture.addSpeech('alice', 8, 10)
    expect(analyze).toHaveBeenCalledTimes(1)
    expect(analyze.mock.calls[0][0]).toBe('alice')
    expect(analyze.mock.calls[0][1]).toEqual(Buffer.concat([pcm(4, 1000), pcm(2, 3000)]))
  })
  it('never enrolls the same audio twice when final results overlap', () => {
    const analyze = vi.fn(), capture = new VoiceCapture(analyze)
    capture.append(pcm(10))
    capture.addSpeech('alice', 0, 4); capture.addSpeech('alice', 0, 4)
    expect(analyze).not.toHaveBeenCalled()
    capture.addSpeech('alice', 3, 6)
    expect(analyze).toHaveBeenCalledOnce()
    expect(analyze.mock.calls[0][1]).toHaveLength(6 * 32000)
  })
  it('caps samples at twelve seconds and stops retaining completed voices', () => {
    const analyze = vi.fn(), capture = new VoiceCapture(analyze)
    capture.append(pcm(30)); capture.addSpeech('alice', 0, 25); capture.addSpeech('alice', 25, 30)
    expect(analyze).toHaveBeenCalledOnce()
    expect(analyze.mock.calls[0][1]).toHaveLength(12 * 32000)
  })
  it('does not substitute recent audio for timestamps outside the rolling buffer', () => {
    const analyze = vi.fn(), capture = new VoiceCapture(analyze)
    for (let i = 0; i < 100; i++) capture.append(pcm(1))
    capture.addSpeech('alice', 0, 6)
    expect(analyze).not.toHaveBeenCalled()
    capture.addSpeech('alice', 91, 97)
    expect(analyze).toHaveBeenCalledOnce()
  })
  it('rejects invalid ranges and keeps connection timelines independent', () => {
    const analyze = vi.fn(), old = new VoiceCapture(analyze), current = new VoiceCapture(analyze)
    old.append(pcm(10)); current.append(pcm(2))
    current.addSpeech('alice', -1, 10); current.addSpeech('alice', 4, 2); current.addSpeech('alice', NaN, 10)
    current.addSpeech('alice', 0, 6)
    expect(analyze).not.toHaveBeenCalled()
  })
})
