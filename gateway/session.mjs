import { randomUUID } from 'node:crypto';
import { addAbortSignal, Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { Segmenter } from './audio/segmenter.mjs';
import {
  FRAME_BYTES, MAX_ONSET_FRAMES, MIC_HEADER_BYTES, OUTPUT_RATE,
  PRE_ROLL_FRAMES, validVadSettings, VoiceDetector,
} from './audio/vad.mjs';
import { ConversationHistory } from './history.mjs';
import { ProviderError, providerHint } from './providers/index.mjs';
import { orderedSpeech } from './providers/tts-pipeline.mjs';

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
  const recent = [];
  const history = new ConversationHistory(config.systemPrompt, config.historyTurns);
  const configuredSessionId = String(config?.llm?.sessionId ?? config?.llm?.hook?.sessionId ?? '').trim();
  const boundSessionId = (configuredSessionId && configuredSessionId !== 'voice-default')
    ? configuredSessionId
    : `voice-${randomUUID().slice(0, 12)}`;
  const boundConversation = String(handshake?.conversation || config?.llm?.conversation || 'default:main').trim() || 'default:main';
  let capturing = null;
  let current = null;
  let closed = false;
  let turnId = 0;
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

  function finishTurnPlayback(turn, { timedOut = false } = {}) {
    if (!turn || current !== turn || turn.assistant === undefined) return;
    clearPlaybackDoneTimer();
    const hasDownlinkDrop = Number(turn.droppedDownlinkPackets || 0) > 0;
    const isDegraded = Boolean(turn.ttsFallback || hasDownlinkDrop);
    const partial = Boolean(timedOut || isDegraded);
    const reason = timedOut ? 'timeout' : (isDegraded ? 'degraded' : 'completed');
    commitTurnOnce(turn, partial, reason);
    if (history.record(turn, partial)) showHistory();
    current = null;
  }

  function armPlaybackDoneTimer(turn) {
    clearPlaybackDoneTimer();
    if (!turn || !Number.isFinite(playbackDoneTimeoutMs) || playbackDoneTimeoutMs <= 0) return;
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
      cancel(false);
      socket.close(1013, 'Client is too slow');
      return;
    }
    socket.send(Buffer.isBuffer(data) ? data : JSON.stringify(data));
  }

  function showHistory(cleared = false) {
    send({ type: 'history', entries: history.entries, limit: history.limit, cleared });
  }

  function commitTurnOnce(turn, interrupted = false, reason = '') {
    if (!adapters.commitTurn || !turn || turn.committed || !turn.user) return;
    turn.committed = true;
    const hasDownlinkDrop = Number(turn.droppedDownlinkPackets || 0) > 0;
    const isDegraded = Boolean(turn.ttsFallback || hasDownlinkDrop);
    const terminalReason = reason || (isDegraded ? 'degraded' : (interrupted ? 'interrupted' : 'completed'));
    const partial = Boolean(
      interrupted
      || terminalReason === 'timeout'
      || terminalReason === 'degraded'
      || terminalReason === 'tts_fallback'
      || isDegraded,
    );
    let playedText = '';
    let spokenRatio = 0;
    if (partial) {
      playedText = turn.spoken
        .filter(({ endSample }) => endSample <= turn.playedSamples)
        .map(({ text }) => text)
        .join(' ')
        .trim();
      spokenRatio = turn.sentSamples > 0
        ? Math.max(0, Math.min(1, Number((turn.playedSamples / turn.sentSamples).toFixed(3))))
        : 0;
    } else {
      playedText = String(turn.assistant ?? '').trim();
      spokenRatio = 1;
    }
    void Promise.resolve(adapters.commitTurn({
      session_id: boundSessionId,
      conversation: boundConversation,
      turn_id: turn.voiceTurnId,
      user_text: turn.user,
      played_text: playedText,
      interrupted: partial,
      reason: terminalReason,
      spoken_ratio: spokenRatio,
      at: turn.startedEpochMs,
    })).then((res) => {
      if (res && res.ok === false) {
        console.warn(`[voice-session] commitTurn failed (${turn.voiceTurnId}): ${res.error || res.status || 'unknown'}`);
      }
    }).catch((error) => {
      console.warn(`[voice-session] commitTurn error (${turn.voiceTurnId}): ${String(error?.message ?? error)}`);
    });
  }

  function cancel(notify, interrupted = false, reason = '') {
    clearPlaybackDoneTimer();
    if (!notify) {
      capturing = null;
      vad.reset();
    }
    if (!current) return;
    const previous = current;
    current = null;
    previous.controller.abort();
    if (notify) send({ type: 'turn:cancel', turn: previous.id, voiceTurnId: previous.voiceTurnId });
    if (interrupted) commitTurnOnce(previous, true, reason || 'interrupted');
    if (interrupted && history.record(previous, true)) showHistory();
  }

  function belongs(turn) {
    return current === turn && !turn.controller.signal.aborted;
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
      if (socket.bufferedAmount > highWater) {
        const deadline = performance.now() + 3000;
        do {
          await delay(8, undefined, { signal });
        } while (socket.bufferedAmount > highWater && performance.now() < deadline);
        if (socket.bufferedAmount > dropLimit) {
          turn.droppedDownlinkPackets = (turn.droppedDownlinkPackets || 0) + 1;
          continue;
        }
        if (socket.bufferedAmount > highWater) throw new ProviderError('network');
      }
      signal.throwIfAborted();
      const pcmPart = bytes.subarray(offset, offset + PACKET_BYTES);
      const packet = Buffer.allocUnsafe(4 + pcmPart.length);
      packet.writeUInt32LE(turn.id, 0);
      pcmPart.copy(packet, 4);
      if (!turn.sentSamples && !previewOnly) metric(turn, 'ttsFirst');
      turn.sentSamples += pcmPart.length / 2;
      if (belongs(turn)) send(packet);
    }
  }

  function newTurn({ vadTailMs = 0 } = {}) {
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

  async function startPreview() {
    if (current || capturing || turnId || previewOnly) return;
    previewOnly = true;
    const turn = newTurn();
    emit(turn, 'preview:begin');
    try {
      for await (const bytes of adapters.synthesize(PREVIEW_TEXT, turn.controller.signal)) {
        await sendPcm(turn, bytes);
      }
      if (!turn.sentSamples) throw new ProviderError('empty');
      emit(turn, 'audio:end');
    } catch (error) {
      if (current !== turn) return;
      send({
        type: 'turn:error',
        turn: turn.id,
        stage: 'TTS',
        httpStatus: error?.httpStatus,
        hint: providerHint(error?.kind, error?.httpStatus),
      });
      cancel(false);
    }
  }

  async function runTurn(turn, pcm) {
    const signal = turn.controller.signal;
    let sttDetail = null;
    const transcript = await stage('STT', () => adapters.transcribe(pcm, signal, (info) => {
      if (info && typeof info === 'object') sttDetail = info;
    }));
    signal.throwIfAborted();
    if (sttDetail) {
      turn.latency.coldStart = Boolean(sttDetail.coldStart);
      if (Number.isFinite(sttDetail.queueWaitMs)) turn.latency.sttQueueMs = sttDetail.queueWaitMs;
      if (Number.isFinite(sttDetail.transcribeMs)) turn.latency.sttTranscribeMs = sttDetail.transcribeMs;
    }
    metric(turn, 'stt', {
      coldStart: turn.latency.coldStart,
      ...(turn.latency.sttQueueMs !== null ? { sttQueueMs: turn.latency.sttQueueMs } : {}),
    });
    if (!transcript) {
      emit(turn, 'turn:empty');
      if (current === turn) current = null;
      return;
    }

    turn.user = transcript;
    emit(turn, 'transcript', { text: transcript });
    const messages = history.messages(transcript);
    const sentences = addAbortSignal(signal, new Readable({ objectMode: true, read() {} }));
    sentences.on('error', () => {});
    let receivedText = false;
    let reply = '';

    const isBreeze = config.tts.provider === 'breeze';
    const firstMinLetters = Number.isFinite(Number(config?.tts?.firstMinLetters)) && Number(config.tts.firstMinLetters) > 0
      ? Math.round(Number(config.tts.firstMinLetters))
      : (isBreeze ? 8 : undefined);
    const firstLimit = Number.isFinite(Number(config?.tts?.firstLimit)) && Number(config.tts.firstLimit) > 0
      ? Math.round(Number(config.tts.firstLimit))
      : undefined;
    let emittedFirstSegment = false;
    const generate = stage('LLM', async () => {
      const segmenter = new Segmenter({ minFirstLetters: firstMinLetters, firstLimit });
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
          if (isBreeze && sentenceIndex > 0) await sendPcm(turn, INTER_SENTENCE_PAUSE);
          const stream = isBreeze ? fadeUtterancePcm(job.audio) : job.audio;
          for await (const bytes of stream) await sendPcm(turn, bytes);
          turn.spoken.push({ text: job.text, endSample: turn.sentSamples });
          sentenceIndex += 1;
        }
      } catch (error) {
        signal.throwIfAborted();
        if (config.tts.provider !== 'breeze' || !(error instanceof ProviderError)) throw error;
        turn.ttsFallback = true;
        emit(turn, 'tts:fallback', { httpStatus: error.httpStatus, hint: providerHint(error.kind, error.httpStatus) });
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
    turn.assistant = reply.trim();
    emit(turn, 'latency:turn', {
      voiceTurnId: turn.voiceTurnId,
      memoryStatus: turn.memoryStatus,
      breakdown: { ...turn.latency },
    });
    emit(turn, 'audio:end');
    armPlaybackDoneTimer(turn);
  }

  function receiveAudio(packet) {
    if (closed || socket.readyState !== WebSocket.OPEN) return;
    let pcm = packet;
    let replyActive = Boolean(current);
    let packetUtteranceSeq = 0;
    if (packet.length === FRAME_BYTES + MIC_EXT_HEADER_BYTES && packet[0] <= 1 && packet[1] === MIC_EXT_HEADER_VERSION) {
      replyActive = packet[0] === 1;
      lastClientFrame = packet.readUInt32LE(2);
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
    const vadEvent = vad.push(new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength), replyActive);
    recent.push(pcm);
    if (recent.length > PRE_ROLL_FRAMES + MAX_ONSET_FRAMES) recent.shift();

    if (vadEvent?.type === 'start') {
      cancel(true, true);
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
    if (vadEvent?.type !== 'end') return;
    const captured = capturing;
    capturing = null;
    const eventMeta = {
      frame: vadEvent.frame,
      ...(lastClientFrame ? { clientFrame: lastClientFrame } : {}),
      ...(activeUtteranceSeq ? { utteranceSeq: activeUtteranceSeq } : {}),
    };
    if (!vadEvent.accepted || !Array.isArray(captured) || captured.length === 0) {
      send({ type: 'vad:discard', ...eventMeta });
      return;
    }

    const trimFrames = Math.max(0, Math.min(captured.length, vadEvent.trimFrames || 0));
    const trimmed = trimFrames ? captured.slice(0, captured.length - trimFrames) : captured;
    if (trimmed.length === 0) {
      send({ type: 'vad:discard', ...eventMeta });
      return;
    }

    const turn = newTurn({ vadTailMs: trimFrames * 20 });
    turn.utteranceSeq = activeUtteranceSeq;
    emit(turn, 'vad:end', { ...eventMeta, voiceTurnId: turn.voiceTurnId, vadTailMs: turn.latency.vadTailMs, forced: vadEvent.forced });
    void runTurn(turn, Buffer.concat(trimmed)).catch((error) => {
      if (current !== turn) return;
      current = null;
      turn.controller.abort();
      send({
        type: 'turn:error',
        turn: turn.id,
        stage: error?.stage || 'pipeline',
        httpStatus: error?.status,
        hint: providerHint(error?.kind, error?.status),
      });
    });
  }

  socket.on('message', (data, binary) => {
    if (closed) return;
    if (binary) {
      if (!previewOnly) receiveAudio(data);
      return;
    }
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      socket.close(1003, 'Invalid control message');
      return;
    }
    if (message?.type === 'preview:start') {
      void startPreview();
    } else if (message?.type === 'vad:configure') {
      if (validVadSettings(message.vad) && Number.isSafeInteger(message.revision)) {
        vad.configure(message.vad);
        send({ type: 'vad:configured', revision: message.revision });
      }
    } else if (
      message?.type === 'playback:progress'
      && current?.id === message.turn
      && Number.isSafeInteger(message.samples)
      && message.samples >= 0
      && message.samples <= current.sentSamples
    ) {
      current.playedSamples = Math.max(current.playedSamples, message.samples);
      if (current.assistant !== undefined) armPlaybackDoneTimer(current);
    } else if (message?.type === 'playback:timeout' && current?.id === message.turn && current.assistant !== undefined) {
      finishTurnPlayback(current, { timedOut: true });
    } else if (message?.type === 'playback:done' && current?.id === message.turn && current.assistant !== undefined) {
      finishTurnPlayback(current, { timedOut: message.reason === 'timeout' });
    } else if (message?.type === 'history:clear') {
      cancel(true);
      history.clear();
      showHistory(true);
    }
  });

  socket.on('close', () => {
    closed = true;
    recent.length = 0;
    const hadPlayed = Boolean(current && current.user && (current.playedSamples > 0 || current.assistant !== undefined));
    cancel(false, hadPlayed, 'disconnected');
  });

  socket.on('error', () => {
    closed = true;
    recent.length = 0;
    const hadPlayed = Boolean(current && current.user && (current.playedSamples > 0 || current.assistant !== undefined));
    cancel(false, hadPlayed, 'disconnected');
  });

  send({
    type: 'ready',
    sessionId: boundSessionId,
    conversation: boundConversation,
    vad: config.vad,
    modes: {
      stt: config.stt.provider ?? config.stt.mode,
      llm: config.llm.provider ?? config.llm.mode,
      tts: config.tts.provider ?? config.tts.mode,
    },
  });
  showHistory();
}
