'use strict'

// Native inference stays in a utility process so it cannot stall audio capture.
const { SpeakerEmbeddingExtractor } = require(process.argv[2])
const extractor = new SpeakerEmbeddingExtractor({ model: process.argv[3], numThreads: 2, provider: 'cpu', debug: false })
process.parentPort.on('message', ({ data }) => {
  try {
    if (!(data.samples instanceof Float32Array) || data.samples.length < 96000 || data.samples.length > 192000) throw new Error('Invalid voice sample.')
    const stream = extractor.createStream()
    stream.acceptWaveform({ sampleRate: 16000, samples: data.samples })
    if (!extractor.isReady(stream)) throw new Error('Not enough speech for a voice profile.')
    process.parentPort.postMessage({ id: data.id, embedding: Array.from(extractor.compute(stream, false)) })
  } catch (error) {
    process.parentPort.postMessage({ id: data.id, error: error.message || 'Voice analysis failed.' })
  }
})
