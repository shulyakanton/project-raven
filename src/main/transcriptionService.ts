/**
 * TranscriptionService - main process.
 * Opens a WebSocket to Deepgram, streams audio chunks, receives transcript events.
 * Emits transcript updates to the overlay window.
 */

import { BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import type WebSocket from 'ws';
import { VoiceCapture } from './services/voiceCapture';
import { voiceMemory } from './services/voiceMemory';
import { sessionManager } from './services/sessionManager';
import { getSetting } from './store';
import { createLogger } from './logger';
import { AUDIO_SAMPLE_RATE, AUDIO_CHANNELS, DEEPGRAM_KEEPALIVE_MS, DEEPGRAM_ENDPOINTING_MS, DEEPGRAM_UTTERANCE_END_MS, TRANSCRIPT_MERGE_WINDOW_MS, TRANSCRIPT_FLUSH_TIMEOUT_MS } from './constants';

const log = createLogger('Transcription');

const DEEPGRAM_WS_BASE = 'wss://api.deepgram.com/v1/listen';

type AudioSource = 'mic' | 'system';

interface TranscriptEntry {
  id: string;
  source: AudioSource;
  text: string;
  speaker: 'you' | 'them';
  speakerId?: string;
  speakerProfileId?: string;
  speakerName?: string | null;
  timestamp: number;
  isFinal: boolean;
}

const RECONNECT_BUFFER_MAX_CHUNKS = 50;

interface ConnectionState {
  ws: WebSocket | null;
  isConnected: boolean;
  keepAliveInterval: NodeJS.Timeout | null;
  currentInterim: string;
  sendCount?: number;
  reconnectAttempts?: number;
  pendingAudio?: Buffer[];
}

const MAX_RECONNECT_ATTEMPTS = 3;
const RECONNECT_DELAY_MS = 1000;
const MAX_TRANSCRIPT_ENTRIES = 5000;

export class TranscriptionService {
  private micConnection: ConnectionState = { ws: null, isConnected: false, keepAliveInterval: null, currentInterim: '', sendCount: 0, reconnectAttempts: 0 };
  private systemConnection: ConnectionState = { ws: null, isConnected: false, keepAliveInterval: null, currentInterim: '', sendCount: 0, reconnectAttempts: 0 };
  private overlayWindow: BrowserWindow | null = null;
  private dashboardWindow: BrowserWindow | null = null;
  private apiKey: string = '';
  private transcriptEntries: TranscriptEntry[] = [];
  private isActive = false;
  private systemSpeakers = new Map<number, { speakerId: string; speakerName: string; speakerProfileId?: string }>();
  private nextSpeakerNumber = 1;
  private defaultSpeakerNames = new Map<string, string>();
  private voiceCapture: VoiceCapture | null = null;
  private voiceJobs = new Set<Promise<void>>();

  setWindows(dashboard: BrowserWindow | null, overlay: BrowserWindow | null): void {
    this.dashboardWindow = dashboard;
    this.overlayWindow = overlay;
  }

  setApiKey(key: string): void {
    this.apiKey = key;
  }

  async start(): Promise<{ success: boolean; error?: string }> {
    if (!this.apiKey) {
      log.error('No Deepgram API key!');
      return { success: false, error: 'No Deepgram API key configured' };
    }

    log.info('Starting both connections...');
    this.isActive = true;

    const [micResult, systemResult] = await Promise.all([
      this.startConnection('mic'),
      this.startConnection('system'),
    ]);

    log.info(
      `Connection results - Mic: ${micResult.success}, System: ${systemResult.success}`
    );

    if (!micResult.success && !systemResult.success) {
      this.isActive = false;
      return { success: false, error: 'Failed to start transcription' };
    }

    return { success: true };
  }

  private async startConnection(source: AudioSource): Promise<{ success: boolean }> {
    const state = source === 'mic' ? this.micConnection : this.systemConnection;

    if (state.isConnected) {
      log.debug(`${source} already connected`);
      return { success: true };
    }

    try {
      const { default: WebSocketModule } = await import('ws');

      const transcriptionLanguage = (getSetting('transcriptionLanguage') as string) || 'multi';

      const params = new URLSearchParams({
        model: 'nova-3',
        language: transcriptionLanguage,
        smart_format: 'true',
        interim_results: 'true',
        punctuate: 'true',
        sample_rate: String(AUDIO_SAMPLE_RATE),
        channels: String(AUDIO_CHANNELS),
        encoding: 'linear16',
        endpointing: String(DEEPGRAM_ENDPOINTING_MS),
        utterance_end_ms: String(DEEPGRAM_UTTERANCE_END_MS),
      });

      // Provider speaker IDs are scoped to a WebSocket, not a person across reconnects.
      if (source === 'system') {
        params.set('diarize_model', 'v1');
        this.voiceCapture = new VoiceCapture((id, pcm) => this.recognizeVoice(id, pcm));
        this.systemSpeakers.clear();
      }

      // Inject keyterms (brand name + user vocabulary) for nova-3's
      // Keyword Prompting feature. Free-tier path talks directly to
      // Deepgram so we can't share the backend's sanitizer - replicate
      // the mandatory-"Raven"-first + dedupe + 100-cap contract here.
      const vocabString = (getSetting('vocabulary' as keyof import('./store').LocalSettings) as string) || '';
      const userTerms = vocabString.split(',').map((t) => t.trim()).filter((t) => t.length > 0);
      const seen = new Set<string>();
      const finalTerms: string[] = [];
      for (const term of ['Raven', ...userTerms]) {
        const key = term.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        finalTerms.push(term);
        if (finalTerms.length >= 100) break;
      }
      // URLSearchParams repeats a key for each appended value - which is
      // exactly how Deepgram wants `keyterms` passed.
      for (const term of finalTerms) params.append('keyterms', term);

      const url = `${DEEPGRAM_WS_BASE}?${params.toString()}`;

      state.ws = new WebSocketModule(url, {
        headers: { Authorization: `Token ${this.apiKey}` },
      }) as WebSocket;

      return new Promise((resolve) => {
        const connectionTimeout = setTimeout(() => {
          log.error(`${source} WebSocket connection timed out after 10s`);
          try { state.ws?.close(); } catch { /* already-closed, ignore */ }
          resolve({ success: false });
        }, 10_000);

        state.ws!.onopen = () => {
          clearTimeout(connectionTimeout);
          log.info(`${source} WebSocket connected`);
          state.isConnected = true;

          state.keepAliveInterval = setInterval(() => {
            if (state.ws && state.isConnected) {
              try {
                state.ws.send(JSON.stringify({ type: 'KeepAlive' }));
              } catch (err) {
                log.error(`${source} keep-alive error:`, err);
              }
            }
          }, DEEPGRAM_KEEPALIVE_MS);

          this.broadcastStatus(`${source}-connected`);
          resolve({ success: true });
        };

        state.ws!.onmessage = (event: { data: unknown }) => {
          try {
            const data = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
            
            log.debug(`${source} received:`, JSON.stringify(data).slice(0, 200));
            
            this.handleTranscriptResult(data, source);
          } catch (err) {
            log.error(`${source} parse error:`, err);
          }
        };

        state.ws!.onerror = (event: { message?: string }) => {
          clearTimeout(connectionTimeout);
          log.error(`${source} WebSocket error:`, event.message || event);
          resolve({ success: false });
        };

        state.ws!.onclose = (event: { code?: number; reason?: string }) => {
          const code = event?.code ?? 'unknown';
          const reason = event?.reason ?? 'no reason';
          log.warn(`${source} WebSocket closed (code=${code}, reason="${reason}", sends=${state.sendCount || 0})`);
          state.isConnected = false;
          this.clearKeepAlive(state);

          // Reconnect if session is still active and this was unexpected
          if (this.isActive && code !== 1000) {
            this.attemptReconnect(source);
          }
        };
      });
    } catch (err: unknown) {
      log.error(`${source} failed to connect:`, err);
      return { success: false };
    }
  }

  private reconnecting = new Set<AudioSource>();

  private async attemptReconnect(source: AudioSource): Promise<void> {
    if (this.reconnecting.has(source)) return;
    this.reconnecting.add(source);

    const state = source === 'mic' ? this.micConnection : this.systemConnection;
    state.reconnectAttempts = (state.reconnectAttempts || 0) + 1;

    if (state.reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
      log.error(`${source} exceeded max reconnect attempts (${MAX_RECONNECT_ATTEMPTS}), giving up`);
      this.reconnecting.delete(source);
      this.broadcastStatus(`${source}-disconnected`);
      return;
    }

    const delay = RECONNECT_DELAY_MS * state.reconnectAttempts;
    log.info(`${source} reconnecting in ${delay}ms (attempt ${state.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);

    await new Promise(resolve => setTimeout(resolve, delay));

    if (!this.isActive) {
      log.debug(`${source} session ended during reconnect wait, aborting`);
      this.reconnecting.delete(source);
      return;
    }

    state.sendCount = 0;
    const result = await this.startConnection(source);
    this.reconnecting.delete(source);
    if (result.success) {
      log.info(`${source} reconnected successfully`);
      state.reconnectAttempts = 0;
    } else {
      log.error(`${source} reconnect failed`);
      this.attemptReconnect(source);
    }
  }

  private handleTranscriptResult(
    data: {
      channel?: {
        alternatives?: Array<{
          transcript?: string
          words?: Array<{ speaker?: number; word?: string; punctuated_word?: string; start?: number; end?: number }>
        }>
      }
      is_final?: boolean
    },
    source: AudioSource,
  ): void {
    log.debug(`handleTranscriptResult called for ${source}`);
    
    const transcript = data.channel?.alternatives?.[0]?.transcript;
    if (!transcript) {
      log.debug(`${source} - no transcript in message`);
      return;
    }

    log.debug(`${source} transcript: "${transcript}" (final: ${data.is_final})`);

    const isFinal = !!data.is_final;
    const state = source === 'mic' ? this.micConnection : this.systemConnection;

    const speaker: 'you' | 'them' = source === 'mic' ? 'you' : 'them';
    const turns: Array<{ text: string; speakerId?: string; speakerName?: string; speakerProfileId?: string; start?: number; end?: number }> = [];
    const words = data.channel?.alternatives?.[0]?.words;
    if (isFinal && source === 'system' && words?.length && words.every(w => w.punctuated_word || w.word)) {
      for (const word of words) {
        const number = word.speaker;
        let identity: { speakerId: string; speakerName: string; speakerProfileId?: string } | undefined;
        if (typeof number === 'number' && Number.isSafeInteger(number) && number >= 0) {
          identity = this.systemSpeakers.get(number);
          if (!identity) {
            identity = { speakerId: randomUUID(), speakerName: `Speaker ${this.nextSpeakerNumber++}` };
            this.systemSpeakers.set(number, identity);
            this.defaultSpeakerNames.set(identity.speakerId, identity.speakerName);
          }
        }
        const last = turns.at(-1);
        const text = (word.punctuated_word || word.word)!;
        if (last && last.speakerId === identity?.speakerId) { last.text += ` ${text}`; last.end = word.end; }
        else turns.push({ text, ...identity, start: word.start, end: word.end });
      }
      // Preserve Deepgram smart formatting when no speaker boundary splits the result.
      if (turns.length === 1) turns[0].text = transcript;
    } else turns.push({ text: transcript });

    if (isFinal) {
      const now = Date.now();

      for (const turn of turns) {
        const lastEntry = this.transcriptEntries[this.transcriptEntries.length - 1];
        const shouldMerge = lastEntry
          && lastEntry.speaker === speaker
          && lastEntry.speakerId === turn.speakerId
          && (now - lastEntry.timestamp) < TRANSCRIPT_MERGE_WINDOW_MS;

        if (shouldMerge && lastEntry) {
          lastEntry.text = `${lastEntry.text} ${turn.text}`;
          lastEntry.timestamp = now;
        } else {
          if (this.transcriptEntries.length >= MAX_TRANSCRIPT_ENTRIES) {
            const dropped = this.transcriptEntries.length - Math.floor(MAX_TRANSCRIPT_ENTRIES * 0.8);
            log.warn(`Transcript cap reached (${MAX_TRANSCRIPT_ENTRIES}) - dropping ${dropped} oldest entries`);
            this.transcriptEntries = this.transcriptEntries.slice(-Math.floor(MAX_TRANSCRIPT_ENTRIES * 0.8));
          }
          const entry: TranscriptEntry = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            source,
            ...turn,
            speaker,
            timestamp: now,
            isFinal: true,
          };
          this.transcriptEntries.push(entry);
        }

        state.currentInterim = '';

        const latestEntry = this.transcriptEntries[this.transcriptEntries.length - 1];
        sessionManager.addTranscriptEntry({
          id: latestEntry.id,
          source: latestEntry.source,
          text: latestEntry.text,
          timestamp: latestEntry.timestamp,
          isFinal: latestEntry.isFinal,
          speakerId: latestEntry.speakerId,
          speakerName: latestEntry.speakerName,
          speakerProfileId: latestEntry.speakerProfileId,
        });

        this.broadcastTranscript({
          entry: this.transcriptEntries[this.transcriptEntries.length - 1],
          isFinal: true,
          fullTranscript: this.getFullTranscriptText(),
        });
        if (turn.speakerId && typeof turn.start === 'number' && typeof turn.end === 'number') this.voiceCapture?.addSpeech(turn.speakerId, turn.start, turn.end);
      }
    } else {
      state.currentInterim = transcript;

      sessionManager.addTranscriptEntry({
        id: `interim-${source}`,
        source,
        text: transcript,
        timestamp: Date.now(),
        isFinal: false,
      });

      this.broadcastTranscript({
        entry: {
          id: `interim-${source}`,
          source,
          text: transcript,
          speaker,
          timestamp: Date.now(),
          isFinal: false,
        },
        isFinal: false,
        fullTranscript: this.getFullTranscriptText(),
        interims: {
          mic: this.micConnection.currentInterim,
          system: this.systemConnection.currentInterim,
        },
      });
    }
  }

  private recognizeVoice(speakerId: string, pcm: Buffer): void {
    const session = sessionManager.getActiveSession();
    if (!session) return;
    const sessionId = session.id;
    const persist = !sessionManager.isIncognitoSession();
    const job = voiceMemory.analyze(sessionId, speakerId, pcm, persist).then(profile => {
      if (sessionManager.getActiveSession()?.id !== sessionId) return;
      const name = profile?.name || this.defaultSpeakerNames.get(speakerId);
      if (!name) return;
      for (const identity of this.systemSpeakers.values()) {
        if (identity.speakerId === speakerId) { identity.speakerName = name; identity.speakerProfileId = profile?.id; }
      }
      for (const entry of this.transcriptEntries) {
        if (entry.speakerId !== speakerId) continue;
        entry.speakerName = name; entry.speakerProfileId = profile?.id;
        sessionManager.addTranscriptEntry(entry);
        this.broadcastTranscript({ entry, isFinal: true, fullTranscript: this.getFullTranscriptText() });
      }
    }).catch(() => log.warn('Voice recognition unavailable; keeping numbered speaker labels.'));
    this.voiceJobs.add(job);
    void job.finally(() => this.voiceJobs.delete(job));
  }

  /**
   * Send audio data to the appropriate Deepgram connection.
   */
  sendAudio(buffer: Buffer | ArrayBuffer, source: AudioSource): void {
    const state = source === 'mic' ? this.micConnection : this.systemConnection;
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

    if (!state.ws || !state.isConnected) {
      if (!state.pendingAudio) state.pendingAudio = [];
      if (state.pendingAudio.length < RECONNECT_BUFFER_MAX_CHUNKS) {
        state.pendingAudio.push(buf);
      }
      return;
    }

    // Flush any buffered audio from a recent reconnect
    if (state.pendingAudio && state.pendingAudio.length > 0) {
      log.info(`${source} flushing ${state.pendingAudio.length} buffered chunks after reconnect`);
      for (const pending of state.pendingAudio) {
        try { state.ws.send(pending); if (source === 'system') this.voiceCapture?.append(pending); } catch { break; }
      }
      state.pendingAudio = [];
    }

    try {
      state.sendCount = (state.sendCount || 0) + 1;
      if (state.sendCount <= 5 || state.sendCount % 200 === 0) {
        const samples = new Int16Array(buf.buffer, buf.byteOffset, Math.min(10, buf.byteLength / 2));
        const maxVal = samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
        log.debug(`${source} send #${state.sendCount}: ${buf.byteLength} bytes, first10max=${maxVal}, first5=[${Array.from(samples).slice(0, 5)}]`);
      }
      state.ws.send(buf);
      if (source === 'system') this.voiceCapture?.append(buf);
    } catch (err) {
      log.error(`${source} send error:`, err);
    }
  }

  async stop(): Promise<void> {
    this.isActive = false;
    await Promise.all([
      this.stopConnection(this.micConnection),
      this.stopConnection(this.systemConnection),
    ]);
    await Promise.allSettled([...this.voiceJobs]);
    this.voiceCapture = null;
    this.micConnection.reconnectAttempts = 0;
    this.systemConnection.reconnectAttempts = 0;
    log.info('All connections stopped');
  }

  private async stopConnection(state: ConnectionState): Promise<void> {
    this.clearKeepAlive(state);

    if (state.ws) {
      try {
        if (state.isConnected) {
          state.ws.send(JSON.stringify({ type: 'CloseStream' }));

          await new Promise<void>((resolve) => {
            const timeout = setTimeout(() => {
              log.warn('Flush timeout reached, force closing');
              try { state.ws?.close(); } catch { /* already-closed, ignore */ }
              resolve();
            }, TRANSCRIPT_FLUSH_TIMEOUT_MS);

            const origOnClose = state.ws!.onclose;
            state.ws!.onclose = (ev) => {
              clearTimeout(timeout);
              if (typeof origOnClose === 'function') origOnClose.call(state.ws, ev);
              resolve();
            };
          });
        } else {
          state.ws.close();
        }
      } catch (err) {
        log.error('Close error:', err);
        try { state.ws?.close(); } catch { /* already-closed, ignore */ }
      }
      state.ws = null;
    }

    state.isConnected = false;
    state.currentInterim = '';
  }

  getFullTranscript(): string {
    return this.getFullTranscriptText();
  }

  /**
   * Returns finalized transcript PLUS any current interim (still-speaking) text.
   * Interims are labeled so the LLM knows the speaker hasn't finished yet.
   */
  getFullTranscriptWithInterims(): string {
    let text = this.getFullTranscriptText();
    const displayName = getSetting('displayName') || 'You';

    if (this.systemConnection.currentInterim) {
      text += `\nThem (still speaking): ${this.systemConnection.currentInterim}`;
    }
    if (this.micConnection.currentInterim) {
      text += `\n${displayName} (still speaking): ${this.micConnection.currentInterim}`;
    }

    return text;
  }

  getTranscriptEntries(): TranscriptEntry[] {
    return this.transcriptEntries;
  }

  private getFullTranscriptText(): string {
    const displayName = getSetting('displayName') || 'You';
    return this.transcriptEntries
      .map((e) => `${e.speaker === 'you' ? displayName : (e.speakerName || 'Them')}: ${e.text}`)
      .join('\n');
  }

  getTranscriptBySource(source: 'mic' | 'system' | 'all'): string {
    const displayName = getSetting('displayName') || 'You';
    const filtered = source === 'all'
      ? this.transcriptEntries
      : this.transcriptEntries.filter(e => e.source === source);
    return filtered
      .map(e => `${e.speaker === 'you' ? displayName : (e.speakerName || 'Them')}: ${e.text}`)
      .join('\n');
  }

  clearTranscript(): void {
    this.transcriptEntries = [];
    this.systemSpeakers.clear();
    this.defaultSpeakerNames.clear();
    this.voiceCapture = null;
    this.nextSpeakerNumber = 1;
    this.micConnection.currentInterim = '';
    this.systemConnection.currentInterim = '';
  }

  /**
   * Preload a resumed session's saved transcript so getFullTranscript* and
   * the merge window see the earlier sitting. Replaces any current entries;
   * only finals are kept and speaker is re-derived from capture source,
   * which is how live entries are labelled too.
   */
  seedTranscript(entries: ReadonlyArray<{ id: string; source: AudioSource; text: string; timestamp: number; isFinal: boolean; speakerId?: string; speakerName?: string | null; speakerProfileId?: string }>): void {
    this.transcriptEntries = entries
      .filter((e) => e.isFinal && e.text.trim())
      .map((e): TranscriptEntry => ({
        id: e.id,
        source: e.source,
        speakerId: e.speakerId,
        speakerProfileId: e.speakerProfileId,
        speakerName: e.speakerName,
        text: e.text,
        speaker: e.source === 'mic' ? 'you' : 'them',
        timestamp: e.timestamp,
        isFinal: true,
      }))
      .sort((a, b) => a.timestamp - b.timestamp);
    this.systemSpeakers.clear();
    this.defaultSpeakerNames.clear();
    this.voiceCapture = null;
    this.nextSpeakerNumber = Math.max(0, new Set(entries.map(e => e.speakerId).filter(Boolean)).size, ...entries.map(e => Number(/^Speaker (\d+)$/.exec(e.speakerName || '')?.[1]) || 0)) + 1;
    this.micConnection.currentInterim = '';
    this.systemConnection.currentInterim = '';
  }

  private broadcastTranscript(data: {
    entry: TranscriptEntry;
    isFinal: boolean;
    fullTranscript: string;
    interims?: { mic: string; system: string };
  }): void {
    const payload = data;

    try {
      if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
        this.overlayWindow.webContents.send('transcription:update', payload);
      }
    } catch (err) {
      log.error('Broadcast to overlay failed:', err);
    }

    try {
      if (this.dashboardWindow && !this.dashboardWindow.isDestroyed()) {
        this.dashboardWindow.webContents.send('transcription:update', payload);
      }
    } catch (err) {
      log.error('Broadcast to dashboard failed:', err);
    }
  }

  private broadcastStatus(status: string): void {
    const payload = { status };

    try {
      if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
        this.overlayWindow.webContents.send('transcription:status', payload);
      }
    } catch (err) { /* ignore */ }

    try {
      if (this.dashboardWindow && !this.dashboardWindow.isDestroyed()) {
        this.dashboardWindow.webContents.send('transcription:status', payload);
      }
    } catch (err) { /* ignore */ }
  }

  private clearKeepAlive(state: ConnectionState): void {
    if (state.keepAliveInterval) {
      clearInterval(state.keepAliveInterval);
      state.keepAliveInterval = null;
    }
  }
}
