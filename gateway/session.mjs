import { endpointFrames } from './turn-policy.mjs';
import { randomUUID } from 'node:crypto';
import { addAbortSignal, Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { Segmenter } from './audio/segmenter.mjs';
import {
  FRAME_BYTES, MAX_ONSET_FRAMES, MIC_HEADER_BYTES, OUTPUT_RATE,
  PRE_ROLL_FRAMES, validVadSettings, VoiceDetector,
} from './audio/vad.mjs';
import { filterFinalTranscript } from './audio/transcript-filter.mjs';
import { ConversationHistory, heardSpokenParts } from './history.mjs';
import { composeSessionHooks } from './plugins.mjs';
import { ProviderError, providerHint } from './providers/index.mjs';
import { orderedSpeech } from './providers/tts-pipeline.mjs';

const KNOWN_V3_FEATURES = new Set(['recover', 'endpoint', 'early', 'shortFirst', 'buffer', 'noise', 'backchannel']);
const MAX_BUFFERED_PRE_OPEN_MESSAGES = 128;
const DEFAULT_SESSION_OPEN_TIMEOUT_MS = 10_000;

function logSessionHookError(label, error) {
  console.warn(`[voice-session] ${label}:`, error?.message || error);
}

function freezeConfigView(config) {
  if (!config || typeof config !== 'object') return config;
  return Object.freeze({ ...config });
}

function sendableCloseCode(code, fallback = 1011) {
  const value = Number(code);
  if (
    Number.isInteger(value)
    && (
      (value >= 1000 && value <= 1014 && value !== 1004 && value !== 1005 && value !== 1006)
      || (value >= 3000 && value <= 4999)
    )
  ) {
    return value;
  }
  return fallback;
}

function closeSocketSafe(socket, code, reason) {
  try {
    socket.close(code, reason);
  } catch (error) {
    logSessionHookError('socket.close failed; terminating connection', error);
    try { socket.terminate?.(); } catch { /* ignore terminate failure */ }
  }
}

function sessionOpenTimeoutMs(config) {
  const value = Number(config?.sessionOpenTimeoutMs);
  if (Number.isFinite(value) && value > 0) return Math.round(value);
  return DEFAULT_SESSION_OPEN_TIMEOUT_MS;
}

const MAX_AUDIO_BYTES = OUTPUT_RATE * 2 * 90;
const PACKET_BYTES = (OUTPUT_RATE * 2) / 10;
const DOWNLINK_HIGH_WATER_BYTES = 128 * 1024;
const DOWNLINK_DROP_LIMIT_BYTES = 384 * 1024;
const MIC_EXT_HEADER_BYTES = 8; // [replyActive(u8), version=1(u8), frameSeq(u32LE), utteranceSeq(u16LE)]
const MIC_EXT_HEADER_VERSION = 1;
const DEFAULT_PLAYBACK_DONE_TIMEOUT_MS = 30_000;
const UTTERANCE_FADE_SAMPLES = Math.round(OUTPUT_RATE * 0.008); // 8 ms micro fade-in/out
const UTTERANCE_FADE_BYTES = UTTERANCE_FADE_SAMPLES * 2;
const INTER_SENTENCE_PAUSE = Buffer.alloc(Math.round(OUTPUT_RATE * 0.06) * 2); // 60 ms natural breath
const PREVIEW_TEXT = 'Hello. This is a local voice gateway audio preview.';
const MAX_PENDING_AUDIO_FRAMES = 3;
const ABANDONED = Symbol('abandoned');

async function* fadeUtterancePcm(source) {
  let fadeInDone = 0;
  let tail = Buffer.alloc(0);

  for await (const chunk of source) {
    if (!chunk || !chunk.length) continue;
    const buf = Buffer.from(chunk);
    if (fadeInDone < UTTERANCE_FADE_SAMPLES) {
      const samples = Math.floor(buf.length / 2);
      const count = Math.min(samples, UTTERANCE_FADE_SAMPLES - fadeInDone);
      for (let i = 0; i < count; i += 1) {
        const gain = (fadeInDone + i) / UTTERANCE_FADE_SAMPLES;
        const val = Math.round(buf.readInt16LE(i * 2) * gain);
        buf.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
      }
      fadeInDone += count;
    }
    const combined = tail.length ? Buffer.concat([tail, buf]) : buf;
    if (combined.length > UTTERANCE_FADE_BYTES) {
      const emitLen = combined.length - UTTERANCE_FADE_BYTES;
      const evenEmitLen = emitLen - (emitLen % 2);
      if (evenEmitLen > 0) {
        yield combined.subarray(0, evenEmitLen);
        tail = Buffer.from(combined.subarray(evenEmitLen));
      } else {
        tail = combined;
      }
    } else {
      tail = combined;
    }
  }

  if (tail.length >= 2) {
    const out = Buffer.from(tail);
    const totalSamples = Math.floor(out.length / 2);
    const fadeCount = Math.min(totalSamples, UTTERANCE_FADE_SAMPLES);
    const startSample = totalSamples - fadeCount;
    for (let i = 0; i < fadeCount; i += 1) {
      const gain = (fadeCount - 1 - i) / fadeCount;
      const offset = (startSample + i) * 2;
      const val = Math.round(out.readInt16LE(offset) * gain);
      out.writeInt16LE(Math.max(-32768, Math.min(32767, val)), offset);
    }
    yield out;
  }
}

function elapsed(start) {
  return Math.round(performance.now() - start);
}

async function stage(name, run) {
  try {
    return await run();
  } catch (error) {
    throw Object.assign(new Error(name), {
      stage: name,
      status: error?.httpStatus,
      kind: error?.kind,
    });
  }
}

export function attachSession(socket, config, adapters, handshake = {}) {
  const vad = new VoiceDetector(config.vad);
  // Optional Silero neural VAD: frames are scored in arrival order before the
  // energy state machine runs. A null score (worker loading, error, timeout)
  // leaves neuralVoiced undefined so the energy decision applies to that frame.
  const vadScorer = config.vadProvider?.provider === 'silero-stdio' ? adapters.vadScorer ?? null : null;
  const sileroThreshold = Number.isFinite(config.vadProvider?.threshold) ? config.vadProvider.threshold : 0.5;
  const noiseFilterEnabled = config.transcriptNoiseFilter !== false;
  const cleanTranscript = (text) => filterFinalTranscript(text, { enabled: noiseFilterEnabled });
  // Ordered inbound queue for the optional neural VAD path. Audio frames and control
  // messages are applied in arrival order, but a frame never waits for a slow neural
  // score while later frames pile up (backlog > MAX_PENDING_AUDIO_FRAMES) or while a
  // control message is waiting behind it: such frames use the energy decision instead.
  const inbound = [];
  let pumping = false;
  let pendingAudioFrames = 0;
  let abandonScore = null;
  let vadReleased = false;
  const recent = [];
  const history = new ConversationHistory(config.systemPrompt, config.historyTurns, {
    speakerPrefix: config?.speaker?.historyPrefix !== false,
  });
  const configuredSessionId = String(config?.llm?.sessionId ?? config?.llm?.hook?.sessionId ?? '').trim();
  const boundConversation = String(
    handshake?.conversation || config?.llm?.conversation || config?.defaultConversation || 'default:main',
  ).trim() || 'default:main';
  const connId = String(handshake?.connId || '').trim() || randomUUID().slice(0, 12);
  const convSlug = boundConversation.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'main';
  const sessionPrefix = (configuredSessionId && configuredSessionId !== 'voice-default')
    ? configuredSessionId
    : 'voice';
  const boundSessionId = String(handshake?.sessionId || '').trim() || `${sessionPrefix}-${convSlug}-${connId}`;
  const ttsCaps = adapters.ttsCapabilities ?? (
    config?.tts?.provider === 'breeze'
      ? { utteranceFade: true, interSentencePauseMs: 60, firstMinLetters: 8, allowTextFallback: true }
      : { utteranceFade: false, interSentencePauseMs: 0, firstMinLetters: null, allowTextFallback: false }
  );
  const interSentencePauseMs = Number.isFinite(Number(ttsCaps.interSentencePauseMs)) && Number(ttsCaps.interSentencePauseMs) > 0
    ? Math.round(Number(ttsCaps.interSentencePauseMs))
    : 0;
  const interSentencePauseBuf = interSentencePauseMs > 0
    ? (interSentencePauseMs === 60
        ? INTER_SENTENCE_PAUSE
        : Buffer.alloc(Math.round((OUTPUT_RATE * interSentencePauseMs) / 1000) * 2))
    : null;
  const hooks = composeSessionHooks(config?.sessionHooks, adapters?.sessionHooks);
  const hookContext = {
    connId,
    sessionId: boundSessionId,
    conversation: boundConversation,
    handshake: Object.freeze({
      conversation: boundConversation,
      ticketVerified: Boolean(handshake?.ticketVerified),
      leaseId: String(handshake?.leaseId ?? ''),
      ticketSource: String(handshake?.ticketSource ?? 'none'),
    }),
    config: freezeConfigView(config),
  };
  function formatErrorHint(stageName, error) {
    const status = error?.status ?? error?.httpStatus;
    if (hooks?.formatTurnError) {
      try {
        const custom = hooks.formatTurnError({
          ...hookContext,
          stage: stageName,
          status,
          kind: error?.kind,
          error,
        });
        if (typeof custom === 'string' && custom.trim()) return custom.trim();
      } catch (error) {
        logSessionHookError('formatTurnError failed', error);
      }
    }
    return providerHint(error?.kind, status);
  }
  // One optional STT probe per utterance. Never send provisional text to generation.
  let probe = null;
  let defaultEnd = vad.endFrames;
  function clearProbe() {
    probe?.controller.abort();
    probe = null;
    vad.endFrames = defaultEnd;
  }

  function updateProbe() {
    if (!capturing || candidate || !(features.has('endpoint') || features.has('early'))) return;
    if (probe && !probe.stale && !vad.silence) {
      probe.stale = true;
      probe.controller.abort();
      vad.endFrames = defaultEnd;
    }
    if (probe || vad.silence !== (features.has('early') ? 8 : 10) || vad.voiced < 6) return;
    const item = probe = {controller:new AbortController()};
    if (features.has('endpoint')) vad.endFrames = 75;
    const input = Buffer.concat(capturing.slice(0,-5));
    Promise.resolve().then(()=>adapters.transcribe(input,item.controller.signal, info=>{item.detail=info;}))
      .then(text=>{
        if (probe !== item || item.stale) return;
        if (text) item.text = text;
        if (features.has('endpoint')) vad.endFrames = endpointFrames(cleanTranscript(text));
      }).catch(()=>{ if (probe === item && !item.stale) vad.endFrames = defaultEnd; });
  }

  let candidate = null;
  function clearCandidate() {
    if (!candidate) return;
    clearTimeout(candidate.timer);
    candidate.controller.abort();
    candidate = null;
  }

  function resolveCandidate(item, resume, result) {
    if (!item || item !== candidate || item.turn !== current) return;
    clearCandidate();
    if (resume) {
      send({type:'barge:resume',turn:current.id,candidateId:item.id});
      if (current.assistant !== undefined) armPlaybackDoneTimer(current);
    } else {
      cancel(true,true);
      if (item.start) item.start(result);
    }
  }

  function pauseReply(id) {
    clearPlaybackDoneTimer();
    const item = {id, turn:current, base:current.sentSamples, controller:new AbortController()};
    candidate = item;
    item.timer = setTimeout(()=>resolveCandidate(item,false),1500);
    item.timer.unref?.();
    send({type:'barge:pause',turn:current.id,candidateId:id});
  }

  let capturing = null;
  let current = null;
  let closed = false;
  const cueController = new AbortController();
  const backchannelSource = config?.backchannel?.source === 'tts' ? 'tts' : 'tone';
  const backchannelCues = Array.isArray(config?.backchannel?.cues) && config.backchannel.cues.length
    ? config.backchannel.cues.slice(0, 2)
    : ['嗯。', '嗯？'];
  // Reserved PCM turn zero carries at most two session-local cues, never a history entry.
  async function prepareCues() {
    for (const text of backchannelCues) {
      if (closed || current || cueController.signal.aborted) return;
      const chunks = [Buffer.alloc(4)];
      let size = 0;
      if (backchannelSource === 'tts') {
        try {
          for await (const part of adapters.synthesize(text, cueController.signal)) {
            if (!part || !part.length) continue;
            if (size + part.length > 48000) {
              const remain = 48000 - size;
              const evenRemain = remain - (remain % 2);
              if (evenRemain > 0) {
                chunks.push(part.subarray(0, evenRemain));
                size += evenRemain;
              }
              break;
            }
            chunks.push(part);
            size += part.length;
          }
        } catch (error) {
          logSessionHookError(`backchannel cue synthesis failed for ${JSON.stringify(text)}`, error);
          continue;
        }
      } else {
        // Public demo samples are synthetic tones. No call to a paid voice provider.
        const tone = Buffer.alloc(9600);
        for (let n = 0; n < 4800; n += 1) {
          const hz = text.endsWith('？') || text.endsWith('?') ? 170 + n / 160 : 190 - n / 320;
          tone.writeInt16LE(Math.round(5000 * Math.sin(2 * Math.PI * n * hz / 24000) * Math.sin(Math.PI * n / 4800)), 2 * n);
        }
        chunks.push(tone);
        size = tone.length;
      }
      if (size && size <= 48000 && !closed && !current) send(Buffer.concat(chunks));
    }
  }
  let negotiated = false;
  const features = new Set();
  const offered = config.features ?? [];
  let turnId = 0;
  let conversationStarted = false;
  let previewTurn = null;
  let previewOnly = false;
  let lastClientFrame = 0;
  let activeUtteranceSeq = 0;
  let playbackDoneTimer = null;
  const playbackDoneTimeoutMs = Number.isFinite(Number(config?.playbackDoneTimeoutMs)) && Number(config.playbackDoneTimeoutMs) > 0
    ? Math.round(Number(config.playbackDoneTimeoutMs))
    : DEFAULT_PLAYBACK_DONE_TIMEOUT_MS;

  function clearPlaybackDoneTimer() {
    if (playbackDoneTimer) {
      clearTimeout(playbackDoneTimer);
      playbackDoneTimer = null;
    }
  }

  function finishTurnPlayback(turn, { timedOut = false, incomplete = false } = {}) {
    if (!turn || current !== turn || turn.assistant === undefined) return;
    clearPlaybackDoneTimer();
    clearCandidate();
    const hasDownlinkDrop = Number(turn.droppedDownlinkPackets || 0) > 0;
    const isDegraded = Boolean(incomplete || turn.ttsFallback || hasDownlinkDrop);
    const partial = Boolean(timedOut || isDegraded);
    const reason = timedOut
      ? 'timeout'
      : (turn.ttsFallback ? 'tts_fallback' : (hasDownlinkDrop || incomplete ? 'degraded' : 'completed'));
    current = null;
    commitTurnOnce(turn, partial, reason);
    if (history.record(turn, false, reason)) showHistory();
  }

  function armPlaybackDoneTimer(turn) {
    clearPlaybackDoneTimer();
    if (candidate || !turn || !Number.isFinite(playbackDoneTimeoutMs) || playbackDoneTimeoutMs <= 0) return;
    playbackDoneTimer = setTimeout(() => {
      playbackDoneTimer = null;
      if (current !== turn) return;
      finishTurnPlayback(turn, { timedOut: true });
    }, playbackDoneTimeoutMs);
    playbackDoneTimer.unref?.();
  }

  function send(data) {
    if (closed || socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 512 * 1024) {
      closed = true;
      recent.length = 0;
      cancel(false, true, 'disconnected');
      socket.close(1013, 'Client is too slow');
      return;
    }
    socket.send(Buffer.isBuffer(data) ? data : JSON.stringify(data));
  }

  function showHistory(cleared = false) {
    send({ type: 'history', entries: history.entries, limit: history.limit, cleared });
  }

  function commitTurnOnce(turn, interrupted = false, reason = '') {
    if (!turn || turn.committed || !turn.user) return;
    turn.committed = true;
    const partial = interrupted || Boolean(turn.ttsFallback || turn.droppedDownlinkPackets);
    const terminalReason = reason || (partial ? 'interrupted' : 'completed');
    const heard = heardSpokenParts(turn);
    turn.spoken = heard;
    const playedText = heard.map(part => part.text).join(' ').trim();
    if (terminalReason === 'tts_fallback') {
      if (turn.fullAssistant === undefined && typeof turn.assistant === 'string' && turn.assistant.trim()) {
        turn.fullAssistant = turn.assistant.trim();
      }
    } else {
      turn.assistant = playedText;
    }
    const totalSamples = turn.sentSamples + (turn.droppedSamples || 0);
    const spokenRatio = totalSamples ? turn.playedSamples / totalSamples : 0;
    const identity = {turn:turn.id, voiceTurnId:turn.voiceTurnId};
    if (negotiated) send({type:'turn:finalized', ...identity, playedText, interrupted:partial,
      reason:terminalReason, droppedDownlinkMs:(turn.droppedSamples || 0)/24,
      ...(turn.speaker ? { speaker: turn.speaker } : {}),
      commitStatus:adapters.commitTurn ? 'pending' : 'disabled'});
    if (!adapters.commitTurn) return;
    const report = commitStatus => {
      if (commitStatus === 'failed' || commitStatus === 'unconfirmed') console.warn('[voice-session] commit',commitStatus);
      if (negotiated) send({type:'commit:status', ...identity, commitStatus});
    };
    void Promise.resolve().then(() => adapters.commitTurn({
      session_id: boundSessionId,
      conversation: boundConversation,
      turn_id: turn.voiceTurnId,
      user_text: turn.user,
      played_text: playedText,
      interrupted: partial,
      reason: terminalReason,
      ...(turn.speaker ? { speaker: turn.speaker } : {}),
      spoken_ratio: spokenRatio,
      at: turn.startedEpochMs,
    })).then(res => report(res?.ok && res.commitStatus === 'committed' ? (res.filtered ? 'filtered' : 'committed')
      : res?.ok === false ? 'failed' : 'unconfirmed')).catch(() => report('failed'));
  }

  function cancel(notify, interrupted = false, reason = '') {
    clearCandidate();
    clearPlaybackDoneTimer();
    if (!notify) {
      capturing = null;
      clearProbe();
      vad.reset();
    }
    if (!current) return;
    const previous = current;
    current = null;
    previous.controller.abort();
    if (notify) send({ type: 'turn:cancel', turn: previous.id, voiceTurnId: previous.voiceTurnId });
    const terminalReason = reason || 'interrupted';
    if (interrupted) commitTurnOnce(previous, true, terminalReason);
    if (interrupted && history.record(previous, terminalReason === 'interrupted', terminalReason)) showHistory();
  }

  function belongs(turn) {
    if (!turn || turn.controller.signal.aborted) return false;
    return turn.isPreview ? previewTurn === turn : current === turn;
  }

  function emit(turn, type, fields = {}) {
    if (belongs(turn)) send({ type, turn: turn.id, ...fields });
  }

  function metric(turn, name, extra = {}) {
    const ms = elapsed(turn.startedAt);
    if (turn.latency) turn.latency[name] = ms;
    emit(turn, 'metric', { name, ms, voiceTurnId: turn.voiceTurnId, ...extra });
  }

  async function sendPcm(turn, bytes) {
    const signal = turn.controller.signal;
    if (turn.sentSamples * 2 + bytes.length > MAX_AUDIO_BYTES) throw new ProviderError('limit');
    const highWater = Number.isFinite(Number(config?.downlinkHighWaterBytes)) && Number(config.downlinkHighWaterBytes) > 0
      ? Number(config.downlinkHighWaterBytes)
      : DOWNLINK_HIGH_WATER_BYTES;
    const dropLimit = Number.isFinite(Number(config?.downlinkDropLimitBytes)) && Number(config.downlinkDropLimitBytes) > 0
      ? Number(config.downlinkDropLimitBytes)
      : DOWNLINK_DROP_LIMIT_BYTES;
    for (let offset = 0; offset < bytes.length; offset += PACKET_BYTES) {
      if (candidate && turn.sentSamples - candidate.base + Math.min(PACKET_BYTES,bytes.length-offset)/2 > 48000)
        resolveCandidate(candidate,false);
      signal.throwIfAborted();
      if (socket.bufferedAmount > highWater) {
        const begin = performance.now();
        const budget = Math.max(0,(config.congestionMs ?? 1500) - (turn.blockedMs || 0));
        while (socket.bufferedAmount > highWater && socket.bufferedAmount <= dropLimit && performance.now()-begin < budget)
          await delay(8, undefined, {signal});
        turn.blockedMs = (turn.blockedMs || 0) + performance.now()-begin;
        if (socket.bufferedAmount > highWater) {
          turn.droppedSamples = (bytes.length-offset)/2;
          turn.droppedDownlinkPackets = Math.ceil((bytes.length-offset)/PACKET_BYTES);
          throw new ProviderError('network');
        }
      }
      signal.throwIfAborted();
      const pcmPart = bytes.subarray(offset, offset + PACKET_BYTES);
      const packet = Buffer.allocUnsafe(4 + pcmPart.length);
      packet.writeUInt32LE(turn.id, 0);
      pcmPart.copy(packet, 4);
      if (!turn.sentSamples && !turn.isPreview) metric(turn, 'ttsFirst');
      turn.sentSamples += pcmPart.length / 2;
      if (belongs(turn)) send(packet);
    }
  }

  function newTurn({ vadTailMs = 0 } = {}) {
    cueController.abort();
    conversationStarted = true;
    const turn = {
      id: ++turnId,
      startedAt: performance.now(),
      startedEpochMs: Date.now(),
      controller: new AbortController(),
      sentSamples: 0,
      playedSamples: 0,
      spoken: [],
      voiceTurnId: `turn_${randomUUID()}`,
      memoryStatus: '',
      committed: false,
      ttsFallback: false,
      latency: {
        vadTailMs: Math.max(0, Math.round(vadTailMs)),
        coldStart: false,
        sttQueueMs: null,
        sttTranscribeMs: null,
        memoryMs: null,
        contextMs: null,
        stt: null,
        llmFirst: null,
        firstSegment: null,
        ttsFirst: null,
      },
    };
    current = turn;
    return turn;
  }

  function cancelPreview(notify = false) {
    if (!previewTurn) return;
    const prev = previewTurn;
    previewTurn = null;
    previewOnly = false;
    prev.controller.abort();
    if (notify) send({ type: 'turn:cancel', turn: prev.id, voiceTurnId: prev.voiceTurnId });
  }

  async function startPreview() {
    if (current || capturing || previewTurn || previewOnly) return;
    previewOnly = true;
    cueController.abort();
    const turn = {
      id: ++turnId,
      isPreview: true,
      startedAt: performance.now(),
      startedEpochMs: Date.now(),
      controller: new AbortController(),
      sentSamples: 0,
      playedSamples: 0,
      spoken: [],
      voiceTurnId: `preview_${randomUUID()}`,
    };
    previewTurn = turn;
    emit(turn, 'preview:begin');
    try {
      for await (const bytes of adapters.synthesize(PREVIEW_TEXT, turn.controller.signal)) {
        await sendPcm(turn, bytes);
      }
      if (!turn.sentSamples) throw new ProviderError('empty');
      emit(turn, 'audio:end');
    } catch (error) {
      if (previewTurn !== turn || closed || turn.controller.signal.aborted) return;
      send({
        type: 'turn:error',
        turn: turn.id,
        stage: 'TTS',
        httpStatus: error?.httpStatus,
        hint: formatErrorHint('TTS', error),
      });
    } finally {
      if (previewTurn === turn) previewTurn = null;
      previewOnly = false;
    }
  }

  async function runTurn(turn, pcm) {
    const signal = turn.controller.signal;
    let sttDetail = turn.prepared?.detail ?? null;
    const sttPromise = turn.prepared
      ? Promise.resolve(turn.prepared.text)
      : stage('STT', () => adapters.transcribe(pcm, signal, (info) => {
          if (info && typeof info === 'object') sttDetail = info;
        }));
    const speakerPromise = typeof adapters.identifySpeaker === 'function'
      ? Promise.resolve().then(() => adapters.identifySpeaker(pcm, signal))
      : null;

    let transcript;
    let speaker = null;
    if (speakerPromise) {
      const [sttOutcome, speakerOutcome] = await Promise.allSettled([sttPromise, speakerPromise]);
      signal.throwIfAborted();
      if (sttOutcome.status === 'rejected') throw sttOutcome.reason;
      transcript = sttOutcome.value;
      speaker = speakerOutcome.status === 'fulfilled'
        ? speakerOutcome.value
        : {
            status: 'error',
            matched: false,
            speakerId: 'unknown',
            speakerName: 'Unknown',
            role: 'unknown',
            isOwner: false,
            score: null,
          };
    } else {
      transcript = await sttPromise;
      signal.throwIfAborted();
    }

    if (sttDetail) {
      turn.latency.coldStart = Boolean(sttDetail.coldStart);
      if (Number.isFinite(sttDetail.queueWaitMs)) turn.latency.sttQueueMs = sttDetail.queueWaitMs;
      if (Number.isFinite(sttDetail.transcribeMs)) turn.latency.sttTranscribeMs = sttDetail.transcribeMs;
    }
    metric(turn, 'stt', {
      coldStart: turn.latency.coldStart,
      ...(turn.latency.sttQueueMs !== null ? { sttQueueMs: turn.latency.sttQueueMs } : {}),
    });
    transcript = cleanTranscript(transcript);
    if (!transcript) {
      emit(turn, 'turn:empty');
      if (current === turn) current = null;
      return;
    }

    if (speaker) {
      turn.speaker = speaker;
      const speakerPolicy = config?.speaker?.policy || 'label';
      const shortFallback = config?.speaker?.shortFallback || 'allow';
      if (speakerPolicy === 'owner-only') {
        const allowed = (speaker.matched && speaker.isOwner)
          || (speaker.status === 'short_audio' && shortFallback !== 'reject');
        if (!allowed) {
          const rejectReason = speaker.status === 'error'
            ? 'verification_error'
            : (speaker.status === 'short_audio' ? 'short_audio' : 'not_owner');
          emit(turn, 'speaker:rejected', {
            voiceTurnId: turn.voiceTurnId,
            speakerId: speaker.speakerId,
            speakerName: speaker.speakerName,
            role: speaker.role,
            score: speaker.score,
            reason: rejectReason,
          });
          if (current === turn) current = null;
          return;
        }
      }
      emit(turn, 'speaker:identified', {
        voiceTurnId: turn.voiceTurnId,
        ...speaker,
      });
    }

    turn.user = transcript;
    emit(turn, 'transcript', { text: transcript, ...(speaker ? { speaker } : {}) });
    const messages = history.messages(transcript, speaker);
    const sentences = addAbortSignal(signal, new Readable({ objectMode: true, read() {} }));
    sentences.on('error', () => {});
    let receivedText = false;
    let reply = '';

    const firstMinLetters = Number.isFinite(Number(config?.tts?.firstMinLetters)) && Number(config.tts.firstMinLetters) > 0
      ? Math.round(Number(config.tts.firstMinLetters))
      : (Number.isFinite(Number(ttsCaps.firstMinLetters)) && Number(ttsCaps.firstMinLetters) > 0
        ? Math.round(Number(ttsCaps.firstMinLetters))
        : undefined);
    const firstLimit = Number.isFinite(Number(config?.tts?.firstLimit)) && Number(config.tts.firstLimit) > 0
      ? Math.round(Number(config.tts.firstLimit))
      : undefined;
    let emittedFirstSegment = false;
    const generate = stage('LLM', async () => {
      const segmenter = new Segmenter(features.has('shortFirst') ? {minFirstLetters:8,firstLimit:24} : { minFirstLetters: firstMinLetters, firstLimit });
      const onMeta = ({ turnId: serverTurnId, memoryStatus, memoryMs, contextMs }) => {
        if (serverTurnId) turn.voiceTurnId = serverTurnId;
        turn.memoryStatus = memoryStatus || '';
        if (Number.isFinite(memoryMs)) turn.latency.memoryMs = memoryMs;
        if (Number.isFinite(contextMs)) turn.latency.contextMs = contextMs;
        emit(turn, 'voice:meta', {
          voiceTurnId: turn.voiceTurnId,
          memoryStatus: turn.memoryStatus,
          ...(turn.latency.memoryMs !== null ? { memoryMs: turn.latency.memoryMs } : {}),
          ...(turn.latency.contextMs !== null ? { contextMs: turn.latency.contextMs } : {}),
        });
      };
      for await (const delta of adapters.generate(messages, signal, {
        turnId: turn.voiceTurnId,
        sessionId: boundSessionId,
        conversation: boundConversation,
        text: transcript,
        ...(speaker ? { speaker } : {}),
        onMeta,
      })) {
        signal.throwIfAborted();
        if (!delta) continue;
        reply += delta;
        if (reply.length > 12000) throw new ProviderError('limit');
        if (!receivedText && delta.trim()) {
          receivedText = true;
          metric(turn, 'llmFirst');
        }
        turn.draft = reply;
        emit(turn, 'subtitle', { delta });
        if (!sentences.destroyed) {
          for (const text of segmenter.push(delta)) {
            if (!emittedFirstSegment) {
              emittedFirstSegment = true;
              turn.latency.firstSegment = elapsed(turn.startedAt);
            }
            sentences.push(text);
          }
        }
      }
      if (!receivedText) throw new ProviderError('empty');
      if (!sentences.destroyed) {
        for (const text of segmenter.push('', true)) {
          if (!emittedFirstSegment) {
            emittedFirstSegment = true;
            turn.latency.firstSegment = elapsed(turn.startedAt);
          }
          sentences.push(text);
        }
        sentences.push(null);
      }
      emit(turn, 'llm:end');
    });

    const speak = stage('TTS', async () => {
      try {
        let sentenceIndex = 0;
        for await (const job of orderedSpeech(sentences, adapters.synthesize, config.tts.prefetch ?? 1, signal)) {
          if (interSentencePauseBuf && sentenceIndex > 0) await sendPcm(turn, interSentencePauseBuf);
          const stream = ttsCaps.utteranceFade ? fadeUtterancePcm(job.audio) : job.audio;
          const startSample = turn.sentSamples;
          const drops = turn.droppedDownlinkPackets || 0;
          for await (const bytes of stream) await sendPcm(turn, bytes);
          turn.spoken.push({ text: job.text, startSample, endSample: turn.sentSamples,
            complete: turn.sentSamples > startSample && drops === (turn.droppedDownlinkPackets || 0) });
          sentenceIndex += 1;
        }
      } catch (error) {
        signal.throwIfAborted();
        if (turn.droppedDownlinkPackets) return;
        if (!ttsCaps.allowTextFallback || !(error instanceof ProviderError)) throw error;
        turn.ttsFallback = true;
        emit(turn, 'tts:fallback', { httpStatus: error.httpStatus, hint: formatErrorHint('TTS', error) });
      }
    });

    try {
      await Promise.all([generate, speak]);
    } catch (error) {
      turn.controller.abort();
      await Promise.allSettled([generate, speak]);
      throw error;
    }
    if (!belongs(turn)) return;
    turn.fullAssistant = reply.trim();
    turn.assistant = turn.fullAssistant;
    emit(turn, 'latency:turn', {
      voiceTurnId: turn.voiceTurnId,
      memoryStatus: turn.memoryStatus,
      breakdown: { ...turn.latency },
    });
    emit(turn, 'audio:end');
    armPlaybackDoneTimer(turn);
  }

  function receiveAudio(packet, neuralVoiced = undefined) {
    if (closed || socket.readyState !== WebSocket.OPEN) return;
    let pcm = packet;
    let replyActive = Boolean(current || previewTurn);
    let packetUtteranceSeq = 0;
    if (packet.length === FRAME_BYTES + MIC_EXT_HEADER_BYTES && packet[0] <= 1 && packet[1] === MIC_EXT_HEADER_VERSION) {
      replyActive = packet[0] === 1;
      const clientFrame = packet.readUInt32LE(2);
      if (lastClientFrame > 0 && clientFrame > lastClientFrame + 1) {
        send({
          type: 'uplink:gap',
          expected: lastClientFrame + 1,
          received: clientFrame,
          missed: clientFrame - lastClientFrame - 1,
        });
      }
      lastClientFrame = clientFrame;
      packetUtteranceSeq = packet.readUInt16LE(6);
      if (packetUtteranceSeq > 0) activeUtteranceSeq = packetUtteranceSeq;
      pcm = packet.subarray(MIC_EXT_HEADER_BYTES);
    } else if (packet.length === FRAME_BYTES + MIC_HEADER_BYTES && packet[0] <= 1 && packet[1] === 0) {
      replyActive = packet[0] === 1;
      pcm = packet.subarray(MIC_HEADER_BYTES);
    } else if (packet.length !== FRAME_BYTES) {
      socket.close(1003, 'Expected 20 ms PCM16LE frames');
      return;
    }
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const vadEvent = vad.push(view, replyActive, neuralVoiced);
    recent.push(pcm);
    if (recent.length > PRE_ROLL_FRAMES + MAX_ONSET_FRAMES) recent.shift();

    if (vadEvent?.type === 'start') {
      if (previewTurn) cancelPreview(true);
      if (candidate) cancel(true,true);
      if (features.has('recover') && current?.sentSamples && replyActive) pauseReply(activeUtteranceSeq || vadEvent.frame);
      else cancel(true,true);
      capturing = recent.slice(-(vadEvent.frame - vadEvent.from + 1));
      if (packetUtteranceSeq > 0) activeUtteranceSeq = packetUtteranceSeq;
      send({
        type: 'vad:start',
        frame: vadEvent.frame,
        ...(lastClientFrame ? { clientFrame: lastClientFrame } : {}),
        ...(activeUtteranceSeq ? { utteranceSeq: activeUtteranceSeq } : {}),
      });
      return;
    }

    if (capturing) capturing.push(pcm);
    if (candidate && capturing && vad.voiced >= 30) resolveCandidate(candidate,false);
    if (vadEvent?.type !== 'end') return updateProbe();
    const prepared = probe && !probe.stale && probe.text && !vadEvent.forced ? probe : undefined;
    const sttExtraRequests = probe && !prepared ? 1 : 0;
    clearProbe();
    const captured = capturing;
    capturing = null;
    const eventMeta = {
      frame: vadEvent.frame,
      sttExtraRequests,
      speechEndFrame: lastClientFrame ? lastClientFrame - vad.silence : undefined,
      ...(lastClientFrame ? { clientFrame: lastClientFrame } : {}),
      ...(activeUtteranceSeq ? { utteranceSeq: activeUtteranceSeq } : {}),
    };
    if (!vadEvent.accepted || !Array.isArray(captured) || captured.length === 0) {
      if (candidate) resolveCandidate(candidate,true);
      else send({ type: 'vad:discard', ...eventMeta });
      return;
    }

    const trimFrames = Math.max(0, Math.min(captured.length, vadEvent.trimFrames || 0));
    const trimmed = trimFrames ? captured.slice(0, captured.length - trimFrames) : captured;
    if (trimmed.length === 0) {
      if (candidate) resolveCandidate(candidate,true);
      else send({ type: 'vad:discard', ...eventMeta });
      return;
    }

    const pcmInput = Buffer.concat(trimmed);
    const start = result => startTurn(pcmInput, trimFrames, eventMeta, vadEvent, result);
    if (!candidate) return start(prepared);
    const item = candidate;
    item.start = start;
    Promise.resolve().then(()=>adapters.transcribe(pcmInput,item.controller.signal)).then(rawText=>{
      const text = cleanTranscript(rawText);
      const word = String(text ?? '').replace(/[。！？，、,.!?\s]/gu,'');
      const question = /[?？]|(?:吗|呢|[对好可]不[对好可])(?:[。！\s]*)$/u.test(item.turn.draft || '');
      const resume = !word || (!question && /^(嗯|嗯嗯|哦|噢|哈哈|对对)$/u.test(word));
      resolveCandidate(item,resume,{text});
    }).catch(()=>resolveCandidate(item,false));
  }

  function startTurn(pcmInput, trimFrames, eventMeta, vadEvent, result) {
    const turn = newTurn({ vadTailMs: trimFrames * 20 });
    turn.prepared = result;
    turn.latency.sttExtraRequests = eventMeta.sttExtraRequests;
    turn.utteranceSeq = activeUtteranceSeq;
    emit(turn, 'vad:end', { ...eventMeta, voiceTurnId: turn.voiceTurnId, vadTailMs: turn.latency.vadTailMs, forced: vadEvent.forced });
    void runTurn(turn, pcmInput).catch((error) => {
      if (current !== turn) return;
      cancel(false, true, 'error');
      send({
        type: 'turn:error',
        turn: turn.id,
        stage: error?.stage || 'pipeline',
        httpStatus: error?.status,
        hint: formatErrorHint(error?.stage || 'pipeline', error),
      });
    });
  }

  function releaseVad() {
    if (!vadScorer || vadReleased) return;
    vadReleased = true;
    void vadScorer.release(connId).catch(() => {});
  }

  // Mirrors the header checks in receiveAudio so malformed packets are rejected
  // there (1003) without spending a neural scoring call first.
  function scorablePacket(packet) {
    if (packet.length === FRAME_BYTES) return true;
    if (packet.length === FRAME_BYTES + MIC_EXT_HEADER_BYTES) {
      return packet[0] <= 1 && packet[1] === MIC_EXT_HEADER_VERSION;
    }
    if (packet.length === FRAME_BYTES + MIC_HEADER_BYTES) return packet[0] <= 1 && packet[1] === 0;
    return false;
  }

  function abandonPendingScore() {
    abandonScore?.();
  }

  async function scoreFrame(packet) {
    let abandon;
    const abandoned = new Promise((resolve) => { abandon = () => resolve(ABANDONED); });
    abandonScore = abandon;
    try {
      const offset = packet.length - FRAME_BYTES;
      const probability = await Promise.race([
        Promise.resolve().then(() => vadScorer.score(connId, packet.subarray(offset))).catch(() => null),
        abandoned,
      ]);
      return typeof probability === 'number' ? probability >= sileroThreshold : undefined;
    } finally {
      if (abandonScore === abandon) abandonScore = null;
    }
  }

  async function pumpInbound() {
    if (pumping) return;
    pumping = true;
    try {
      while (inbound.length) {
        const item = inbound.shift();
        if (item.kind === 'control') {
          if (!closed) handleControl(item.text);
          continue;
        }
        let neuralVoiced;
        try {
          const controlWaiting = inbound.some((entry) => entry.kind === 'control');
          const backlog = pendingAudioFrames > MAX_PENDING_AUDIO_FRAMES;
          if (!closed && !controlWaiting && !backlog && scorablePacket(item.packet)) {
            neuralVoiced = await scoreFrame(item.packet);
          }
        } finally {
          pendingAudioFrames -= 1;
        }
        if (!closed) receiveAudio(item.packet, neuralVoiced);
      }
    } catch {
      // Keep the session alive; a failed frame must not stall later messages.
    } finally {
      pumping = false;
      if (inbound.length) void pumpInbound();
    }
  }

  let sessionReady = !hooks?.onSessionOpen;
  let sessionCleanup = null;
  let closeHooksRan = false;
  let sessionOpening = Boolean(hooks?.onSessionOpen);
  let preOpenOverflowLogged = false;
  const preOpenMessages = [];

  function dispatchMessage(data, binary) {
    if (closed) return;
    if (binary) {
      if (!vadScorer) {
        receiveAudio(data);
        return;
      }
      pendingAudioFrames += 1;
      inbound.push({ kind: 'audio', packet: Buffer.from(data) });
      if (pendingAudioFrames > MAX_PENDING_AUDIO_FRAMES) abandonPendingScore();
      void pumpInbound();
      return;
    }
    if (vadScorer) {
      // Control messages keep arrival order relative to earlier audio, but a frame
      // still waiting for a neural score is released to the energy decision so
      // playback:reject, barge:expire, history:clear, playback:done etc. run promptly.
      inbound.push({ kind: 'control', text: data.toString() });
      abandonPendingScore();
      void pumpInbound();
      return;
    }
    handleControl(data.toString());
  }

  socket.on('message', (data, binary) => {
    if (closed) return;
    if (!sessionReady) {
      if (preOpenMessages.length < MAX_BUFFERED_PRE_OPEN_MESSAGES) {
        preOpenMessages.push({
          data: binary ? Buffer.from(data) : data.toString(),
          binary: Boolean(binary),
        });
      } else if (!preOpenOverflowLogged) {
        preOpenOverflowLogged = true;
        console.warn(
          `[voice-session] pre-open message buffer exceeded ${MAX_BUFFERED_PRE_OPEN_MESSAGES} messages; dropping further frames until the session is ready`,
        );
      }
      return;
    }
    dispatchMessage(data, binary);
  });

  function handleControl(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      socket.close(1003, 'Invalid control message');
      return;
    }
    if (message?.type === 'capabilities' && message.version === 3 && !negotiated && !conversationStarted) {
      negotiated = true;
      const requested = Array.isArray(message.features) ? message.features : [];
      for (const feature of offered) if (requested.includes(feature)) features.add(feature);
      if (hooks?.resolveCapabilities) {
        try {
          const trialFeatures = Array.isArray(message.trial) ? message.trial : [];
          const extra = hooks.resolveCapabilities({
            ...hookContext,
            offered: [...offered],
            requested: [...requested],
            trialFeatures,
            message,
          });
          if (Array.isArray(extra)) {
            for (const f of extra) {
              if (KNOWN_V3_FEATURES.has(f) && requested.includes(f) && offered.includes(f)) features.add(f);
            }
          }
        } catch (error) {
          logSessionHookError('resolveCapabilities failed', error);
        }
      }
      vad.adaptive = features.has('noise');
      send({type:'capabilities:active', features:[...features]});
      if (features.has('backchannel')) void prepareCues().catch(()=>features.delete('backchannel'));
    } else if (message?.type === 'playback:reject' && negotiated && current?.id === message.turn) {
      cancel(true,true);
    } else if (message?.type === 'barge:expire' && features.has('recover') && current?.id === message.turn) {
      cancel(true,true);
    } else if (message?.type === 'preview:start') {
      void startPreview();
    } else if (message?.type === 'vad:configure') {
      if (validVadSettings(message.vad) && Number.isSafeInteger(message.revision)) {
        vad.configure(message.vad);
        defaultEnd = vad.endFrames;
        send({ type: 'vad:configured', revision: message.revision });
      }
    } else if (
      message?.type === 'playback:progress'
      && current?.id === message.turn
      && Number.isSafeInteger(message.samples)
      && message.samples >= 0
      && message.samples <= current.sentSamples
    ) {
      const before = current.playedSamples;
      current.playedSamples = Math.max(current.playedSamples, message.samples);
      if (current.assistant !== undefined && current.playedSamples > before) armPlaybackDoneTimer(current);
    } else if (message?.type === 'playback:timeout' && current?.id === message.turn && current.assistant !== undefined) {
      finishTurnPlayback(current, { timedOut: true });
    } else if (message?.type === 'playback:done' && current?.id === message.turn && current.assistant !== undefined) {
      const valid = Number.isSafeInteger(message.samples) && message.samples >= 0 && message.samples <= current.sentSamples;
      if (valid) current.playedSamples = Math.max(current.playedSamples, message.samples);
      else if (!negotiated && message.samples === undefined && !current.ttsFallback && !current.droppedDownlinkPackets)
        current.playedSamples = current.sentSamples;
      finishTurnPlayback(current, { timedOut: message.reason === 'timeout', incomplete: current.playedSamples !== current.sentSamples });
    } else if (message?.type === 'history:clear') {
      cancelPreview();
      cancel(true);
      clearProbe();
      capturing = null;
      recent.length = 0;
      vad.reset();
      history.clear();
      showHistory(true);
      if (vadScorer) void vadScorer.reset(connId).catch(() => {});
    }
  }

  function runCloseLifecycle() {
    if (closeHooksRan) return;
    closeHooksRan = true;
    const cleanup = sessionCleanup;
    sessionCleanup = null;
    void (async () => {
      if (typeof cleanup === 'function') {
        try { await cleanup(); } catch (error) {
          logSessionHookError('session cleanup failed', error);
        }
      }
      if (hooks?.onSessionClose) {
        try { await hooks.onSessionClose(hookContext); } catch (error) {
          logSessionHookError('onSessionClose failed', error);
        }
      }
    })();
  }

  function teardownSocket() {
    closed = true;
    preOpenMessages.length = 0;
    cueController.abort();
    cancelPreview();
    recent.length = 0;
    const hadPlayed = Boolean(current?.user);
    cancel(false, hadPlayed, 'disconnected');
    releaseVad();
    if (sessionOpening) return;
    runCloseLifecycle();
  }

  socket.on('close', teardownSocket);
  socket.on('error', teardownSocket);

  function emitReady() {
    send({
      type: 'ready', capabilities: {version:3, features:offered},
      sessionId: boundSessionId,
      conversation: boundConversation,
      vad: config.vad,
      modes: {
        stt: config.stt.provider ?? config.stt.mode,
        llm: config.llm.provider ?? config.llm.mode,
        tts: config.tts.provider ?? config.tts.mode,
      },
      speaker: {
        mode: config.speaker?.mode ?? 'off',
        policy: config.speaker?.policy ?? 'label',
      },
    });
    showHistory();
  }

  function failSessionOpen(err) {
    if (closed) return;
    closed = true;
    preOpenMessages.length = 0;
    closeHooksRan = true;
    closeSocketSafe(socket, sendableCloseCode(err?.wsCode), 'Session initialization failed');
  }

  async function runSessionOpen() {
    const timeoutMs = sessionOpenTimeoutMs(config);
    let timer = null;
    let timedOut = false;
    const openPromise = Promise.resolve().then(() => hooks.onSessionOpen(hookContext));
    void openPromise.catch(() => {});
    try {
      const cleanup = await Promise.race([
        openPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(Object.assign(new Error('onSessionOpen timed out'), { wsCode: 1011 }));
          }, timeoutMs);
        }),
      ]);
      if (timer) clearTimeout(timer);
      sessionOpening = false;
      if (closed) {
        sessionCleanup = typeof cleanup === 'function' ? cleanup : null;
        runCloseLifecycle();
        return;
      }
      sessionCleanup = typeof cleanup === 'function' ? cleanup : null;
      sessionReady = true;
      emitReady();
      while (preOpenMessages.length && !closed) {
        const msg = preOpenMessages.shift();
        dispatchMessage(msg.data, msg.binary);
      }
    } catch (err) {
      if (timer) clearTimeout(timer);
      sessionOpening = false;
      if (timedOut) {
        void openPromise.then((cleanup) => {
          if (typeof cleanup !== 'function') return;
          return Promise.resolve().then(() => cleanup()).catch((error) => {
            logSessionHookError('session cleanup failed', error);
          });
        }).catch(() => {});
        failSessionOpen(err);
        return;
      }
      if (closed) {
        runCloseLifecycle();
        return;
      }
      failSessionOpen(err);
    }
  }

  if (!hooks?.onSessionOpen) {
    emitReady();
  } else {
    void runSessionOpen();
  }
}
