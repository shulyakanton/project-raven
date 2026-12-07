# Local speaker recognition

The worker uses sherpa-onnx-node (Apache-2.0) with the ERes2Net base speaker
embedding model from the official sherpa-onnx speaker-recognition release.
Raw meeting audio is held in memory only. Confirmed voice profiles and per-session
candidate embeddings stay in the local SQLite database, outside cloud sync.

Download the model before building:

```sh
curl -fL https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx -o resources/voice/speaker-embedding.onnx
```

SHA-256: `1a331345f04805badbb495c775a6ddffcdd1a732567d5ec8b3d5749e3c7a5e4b`.
The application verifies this hash before loading the native model. The binary
is ignored by git and copied into the app by electron-builder.

Model source: https://github.com/modelscope/3D-Speaker (Apache-2.0).
Runtime API: https://k2-fsa.github.io/sherpa/onnx/javascript-api/examples/api_speaker_identification.html

Recognition requires six seconds of diarized speech. Only explicit user naming
adds enrollment samples (up to five per profile); predictions never train profiles.
Candidates use a cosine threshold of 0.6 and a 0.15 margin over the second person.
These are conservative initial settings, not an accuracy guarantee. Forgetting a
profile stops future recognition; names already written into transcripts remain.
