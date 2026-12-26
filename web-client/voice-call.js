/* Live Voice Call WebSocket & WebAudio engine (ws://127.0.0.1:18765/voice). */
(function registerLiveVoiceCall(global) {
  const DEFAULT_VOICE_GATEWAY_URL = 'ws://127.0.0.1:18765/voice';
  const VOICE_GATEWAY_STORAGE_KEY = 'live-voice-gateway.url.v1';
  const VOICE_CALL_STATES = Object.freeze([
    'idle', 'connecting', 'listening', 'thinking', 'speaking', 'muted', 'error',
  ]);
  const VOICE_STATE_LABELS = Object.freeze({
    idle: 'Idle',
    connecting: 'Connecting...',
    listening: 'Listening',
    thinking: 'Thinking...',
    speaking: 'Speaking',
    muted: 'Muted',
    error: 'Disconnected',
  });
  const GATEWAY_OFFLINE_HINT = 'Voice gateway is offline. Please start the gateway server first.';
  const DEFAULT_GATEWAY_START_TIMEOUT_MS = 12000;
  const DEFAULT_LEASE_RENEW_INTERVAL_MS = 3 * 60 * 1000;
  const DEFAULT_LEASE_RENEW_TIMEOUT_MS = 5000;
  const DEFAULT_READY_TIMEOUT_MS = 10000;
  const DEFAULT_PLAYBACK_DONE_TIMEOUT_MS = 15000;
  const DEFAULT_UPLINK_HIGH_WATER_BYTES = 128 * 1024;

  function createAbortControl() {
    if (typeof globalThis.AbortController === 'function') {
      return new globalThis.AbortController();
    }
    const listeners = new Set();
    const signal = {
      aborted: false,
      addEventListener(type, fn) { if (type === 'abort' && typeof fn === 'function') listeners.add(fn); },
      removeEventListener(type, fn) { if (type === 'abort') listeners.delete(fn); },
    };
    return {
      signal,
      abort() {
        if (signal.aborted) return;
        signal.aborted = true;
        for (const fn of [...listeners]) {
          try { fn({ type: 'abort' }); } catch { /* ignore */ }
        }
        listeners.clear();
      },
    };
  }

  function normalizeVoiceGatewayUrl(raw) {
    const text = String(raw ?? '').trim();
    if (!text) return DEFAULT_VOICE_GATEWAY_URL;
    try {
      const parsed = new URL(text);
      if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return '';
      if (!parsed.pathname || parsed.pathname === '/') parsed.pathname = '/voice';
      return parsed.href;
    } catch {
      return '';
    }
  }

  function readVoiceGatewayUrl(storage = globalThis.localStorage) {
    try {
      const saved = storage?.getItem(VOICE_GATEWAY_STORAGE_KEY);
      const normalized = normalizeVoiceGatewayUrl(saved);
      return normalized || DEFAULT_VOICE_GATEWAY_URL;
    } catch {
      return DEFAULT_VOICE_GATEWAY_URL;
    }
  }

  function saveVoiceGatewayUrl(raw, storage = globalThis.localStorage) {
    const normalized = normalizeVoiceGatewayUrl(raw);
    if (!normalized) return { ok: false, error: 'Please enter a valid ws:// or wss:// URL' };
    try {
      storage?.setItem(VOICE_GATEWAY_STORAGE_KEY, normalized);
    } catch { /* ignore */ }
    return { ok: true, url: normalized };
  }

  function buildVoiceChatMessages(turn) {
    const out = [];
    const at = Number.isFinite(Number(turn?.at)) ? Number(turn.at) : Date.now();
    const baseId = String(turn?.voiceTurnId || `voice_${turn?.turnId || 0}_${at}`);
    const conversation = String(turn?.conversation ?? '').trim();
    const userText = String(turn?.userText ?? '').trim();
    const rawAssistant = String(turn?.assistantText ?? '').trim();
    const interrupted = Boolean(turn?.interrupted);
    if (userText) {
      out.push({
        id: `voice-in-${baseId}`,
        ...(conversation ? { conversation } : {}),
        role: 'user',
        text: userText,
        at,
        channel: 'voice',
      });
    }
    const assistantText = interrupted
      ? (rawAssistant ? `${rawAssistant} (interrupted)` : '(interrupted)')
      : rawAssistant;
    if (assistantText) {
      out.push({
        id: `voice-out-${baseId}`,
        ...(conversation ? { conversation } : {}),
        role: 'assistant',
        text: assistantText,
        at: at + 1,
        channel: 'voice',
        interrupted,
        memoryStatus: turn?.memoryStatus || '',
      });
    }
    return out;
  }

  function createVoiceCallEngine({
    WebSocketImpl = globalThis.WebSocket,
    getGatewayUrl = () => readVoiceGatewayUrl(),
    getConversation = () => '',
    ensureGateway = null,
    renewGateway = null,
    releaseGateway = null,
    createLeaseId = null,
    gatewayStartTimeoutMs = DEFAULT_GATEWAY_START_TIMEOUT_MS,
    leaseRenewIntervalMs = DEFAULT_LEASE_RENEW_INTERVAL_MS,
    leaseRenewTimeoutMs = DEFAULT_LEASE_RENEW_TIMEOUT_MS,
    startAudio = null,
    readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
    playbackDoneTimeoutMs = DEFAULT_PLAYBACK_DONE_TIMEOUT_MS,
    uplinkHighWaterBytes = DEFAULT_UPLINK_HIGH_WATER_BYTES,
    startBufferSamples = null,
    setTimeoutImpl = typeof globalThis.setTimeout === 'function' ? globalThis.setTimeout.bind(globalThis) : null,
    clearTimeoutImpl = typeof globalThis.clearTimeout === 'function' ? globalThis.clearTimeout.bind(globalThis) : null,
    onState = () => {},
    onSubtitle = () => {},
    onTurnComplete = () => {},
    onMeta = () => {},
    onLatency = () => {},
    onError = () => {},
  } = {}) {
    let callState = 'idle';
    let muted = false;
    let socket = null;
    let audioBridge = null;
    let currentTurn = null;
    let latestSpeechFrame = 0;
    let latestUtteranceSeq = 0;
    let callSeq = 0;
    let activeSession = null;
    let boundConversation = '';
    let boundSessionId = '';
    let opened = false;
    let stopping = false;
    let readyTimer = null;
    let playbackTimer = null;
    let renewTimer = null;
    let droppedUplinkFrames = 0;
    let droppedSilentUplinkFrames = 0;
    const latencyLog = [];
    let negotiated = false;
    const features = new Set();
    const pendingFinal = new Map();
    function awaitFinal(turn, interrupted, reason) {
      if (!negotiated) return finalizeTurn(turn, interrupted, reason);
      pendingFinal.set(turn.id,turn);
      if (!setTimeoutImpl) {
        pendingFinal.delete(turn.id);
        turn.assistantText = '';
        return finalizeTurn(turn,true,'disconnected');
      }
      turn.expire = setTimeoutImpl(() => {
        if (!pendingFinal.delete(turn.id)) return;
        turn.assistantText = '';
        finalizeTurn(turn,true,'timeout');
      }, 3000);
    }
    const audioClock = new Map();
    let lastAudioTime = 0;
    const nowMonotonic = () => (typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now());

    function nextLeaseId(gen) {
      if (typeof createLeaseId === 'function') {
        const custom = String(createLeaseId(gen) || '').trim();
        if (custom) return custom;
      }
      return `voice-lease-${gen}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    }

    function clearRenewTimer() {
      if (renewTimer !== null && clearTimeoutImpl) {
        try { clearTimeoutImpl(renewTimer); } catch { /* ignore */ }
      }
      renewTimer = null;
    }

    function armRenewTimer(gen, session) {
      clearRenewTimer();
      const ms = Number(leaseRenewIntervalMs);
      if (typeof renewGateway !== 'function' || !setTimeoutImpl || !Number.isFinite(ms) || ms <= 0) return;
      renewTimer = setTimeoutImpl(() => {
        renewTimer = null;
        if (!isCurrentCall(gen) || activeSession !== session || session.released) return;
        if (!session.renewInFlight) {
          session.renewInFlight = true;
          const renewCtrl = createAbortControl();
          session.renewController = renewCtrl;
          let renewTimeout = null;
          const tMs = Number(leaseRenewTimeoutMs);
          const runRenew = async () => {
            try {
              const reqPromise = Promise.resolve(renewGateway({
                leaseId: session.leaseId,
                gatewayUrl: session.gatewayUrl,
                signal: renewCtrl.signal,
                gen,
              }));
              let result;
              if (setTimeoutImpl && Number.isFinite(tMs) && tMs > 0) {
                result = await new Promise((resolve, reject) => {
                  renewTimeout = setTimeoutImpl(() => {
                    renewTimeout = null;
                    try { renewCtrl.abort(); } catch { /* ignore */ }
                    reject(new Error('VOICE_LEASE_RENEW_TIMEOUT'));
                  }, tMs);
                  reqPromise.then(resolve, reject);
                });
              } else {
                result = await reqPromise;
              }
              if (isCurrentCall(gen) && result && result.ok === false) {
                console?.warn?.('[voice-call] lease renew rejected:', result.error || 'unknown');
              }
            } catch (error) {
              if (isCurrentCall(gen) && !renewCtrl.signal.aborted) {
                console?.warn?.('[voice-call] lease renew failed:', String(error?.message || error));
              }
            } finally {
              if (renewTimeout !== null && clearTimeoutImpl) {
                try { clearTimeoutImpl(renewTimeout); } catch { /* ignore */ }
              }
              session.renewInFlight = false;
              if (session.renewController === renewCtrl) session.renewController = null;
            }
          };
          void runRenew();
        }
        armRenewTimer(gen, session);
      }, ms);
    }

    function releaseSession(session, { keepalive = false } = {}) {
      if (!session) return;
      if (activeSession === session) clearRenewTimer();
      try { session.startController?.abort?.(); } catch { /* ignore */ }
      try { session.renewController?.abort?.(); } catch { /* ignore */ }
      session.renewController = null;
      session.renewInFlight = false;
      if (session.gatewayAcquired && !session.released && typeof releaseGateway === 'function') {
        session.released = true;
        try {
          void releaseGateway({
            leaseId: session.leaseId,
            gatewayUrl: session.gatewayUrl,
            gen: session.gen,
            keepalive: Boolean(keepalive),
          });
        } catch { /* ignore */ }
      }
      if (activeSession === session) {
        activeSession = null;
      }
    }

    function failActiveCall(gen, session, msg) {
      if (!isCurrentCall(gen)) {
        releaseSession(session);
        return;
      }
      onError(msg);
      disposeActiveSession();
      releaseSession(session);
      setState('error', msg);
    }

    function isCurrentCall(gen) {
      return gen === callSeq && !stopping;
    }

    function clearReadyTimer() {
      if (readyTimer !== null && clearTimeoutImpl) {
        try { clearTimeoutImpl(readyTimer); } catch { /* ignore */ }
      }
      readyTimer = null;
    }

    function clearPlaybackTimer() {
      if (playbackTimer !== null && clearTimeoutImpl) {
        try { clearTimeoutImpl(playbackTimer); } catch { /* ignore */ }
      }
      playbackTimer = null;
    }

    function armReadyTimer(gen, ws, session) {
      clearReadyTimer();
      const ms = Number(readyTimeoutMs);
      if (!setTimeoutImpl || !Number.isFinite(ms) || ms <= 0) return;
      readyTimer = setTimeoutImpl(() => {
        readyTimer = null;
        if (!isCurrentCall(gen) || socket !== ws) return;
        failActiveCall(gen, session, 'Voice gateway handshake timed out');
      }, ms);
    }

    function armPlaybackTimer(gen, turnId) {
      clearPlaybackTimer();
      const ms = Number(playbackDoneTimeoutMs);
      if (!setTimeoutImpl || !Number.isFinite(ms) || ms <= 0) return;
      playbackTimer = setTimeoutImpl(() => {
        playbackTimer = null;
        if (!isCurrentCall(gen) || !currentTurn || currentTurn.id !== turnId) return;
        const timedOutTurn = currentTurn;
        currentTurn = null;
        sendJson({ type: 'playback:timeout', turn: timedOutTurn.id, reason: 'timeout' });
        audioBridge?.discard?.(timedOutTurn.frame, timedOutTurn.utteranceSeq, timedOutTurn.id);
        awaitFinal(timedOutTurn, true, 'timeout');
        setState(muted ? 'muted' : 'listening');
      }, ms);
    }

    function safeDisposeAudio(bridge) {
      if (!bridge) return;
      try { bridge.stop?.(); } catch { /* ignore */ }
    }

    function safeCloseSocket(ws) {
      if (!ws) return;
      try { ws.close?.(); } catch { /* ignore */ }
    }

    function disposeActiveSession() {
      clearReadyTimer();
      clearPlaybackTimer();
      clearRenewTimer();
      if (negotiated) {
        for (const turn of [...pendingFinal.values(),currentTurn]) {
          if (!turn || turn.finalized) continue;
          if (turn.expire) clearTimeoutImpl?.(turn.expire);
          turn.assistantText = '';
          finalizeTurn(turn,true,'disconnected');
        }
        pendingFinal.clear();
        currentTurn = null;
      }
      negotiated = false;
      features.clear();
      audioClock.clear();
      lastAudioTime = 0;
      const prevSocket = socket;
      socket = null;
      safeCloseSocket(prevSocket);
      const prevAudio = audioBridge;
      audioBridge = null;
      safeDisposeAudio(prevAudio);
    }

    function setState(next, detail = '') {
      callState = next;
      onState(next, detail);
    }

    function sendJson(payload) {
      if (!socket || socket.readyState !== 1) return false;
      try {
        socket.send(JSON.stringify(payload));
        return true;
      } catch {
        return false;
      }
    }

    function finalizeTurn(turn, interrupted = false, reason = '') {
      if (!turn || turn.finalized) return;
      turn.finalized = true;
      if (turn.latency) {
        const snapshot = {
          ...turn.latency,
          voiceTurnId: turn.voiceTurnId || turn.latency.voiceTurnId || '',
          interrupted: Boolean(interrupted),
          reason: reason || (interrupted ? 'interrupted' : 'completed'),
        };
        latencyLog.push(snapshot);
        if (latencyLog.length > 50) latencyLog.shift();
        try { onLatency(snapshot); } catch { /* ignore */ }
      }
      if (!turn.userText && !turn.assistantText) return;
      onTurnComplete({
        turnId: turn.id,
        voiceTurnId: turn.voiceTurnId || '',
        conversation: turn.conversation || boundConversation || '',
        sessionId: boundSessionId || '',
        userText: turn.userText || '',
        assistantText: turn.assistantText || '',
        interrupted: Boolean(interrupted),
        reason: reason || (interrupted ? 'interrupted' : 'completed'),
        memoryStatus: turn.memoryStatus || '',
        at: turn.startedAt || Date.now(),
      });
    }

    function isSilentMicPacket(data) {
      if (typeof data.silent === 'boolean') return data.silent;
      if (data.muted === true) return true;
      if (data.event?.type === 'start' || data.event?.type === 'end') return false;
      const pkt = data.packet;
      if (!pkt) return false;
      let view;
      if (pkt instanceof ArrayBuffer) {
        if (pkt.byteLength <= 8) return true;
        view = new DataView(pkt, 8);
      } else if (ArrayBuffer.isView(pkt)) {
        if (pkt.byteLength <= 8) return true;
        view = new DataView(pkt.buffer, pkt.byteOffset + 8, pkt.byteLength - 8);
      } else {
        return false;
      }
      for (let off = 0; off + 1 < view.byteLength; off += 2) {
        if (Math.abs(view.getInt16(off, true)) >= 16) return false;
      }
      return true;
    }

    function handleWorkletMessage(data, gen = callSeq) {
      if (!data || !isCurrentCall(gen) || callState === 'idle' || callState === 'error') return;
      if (data.type === 'mic') {
        if (!socket || socket.readyState !== 1) return;
        if (typeof data.utteranceSeq === 'number' && data.utteranceSeq > latestUtteranceSeq) {
          latestUtteranceSeq = data.utteranceSeq;
        }
        if (Number.isFinite(data.audioTime)) {
          lastAudioTime = data.audioTime;
          if (currentTurn && Number.isFinite(data.noiseDb)) currentTurn.latency.noiseDb = data.noiseDb;
          audioClock.set(data.frame, lastAudioTime);
          if (audioClock.size > 256) audioClock.delete(audioClock.keys().next().value);
        }
        if (data.event?.type === 'start') {
          if (currentTurn?.latency && data.playback) {
            currentTurn.latency.bargeToSilenceMs = (data.frame - (data.event.onsetFrame ?? Math.max(1,data.event.from+6))+1)*20;
          }
          clearPlaybackTimer();
          if (data.playback) {
            sendJson({ type: 'playback:progress', ...data.playback });
          }
          latestSpeechFrame = data.frame || 0;
          if (currentTurn && !currentTurn.finalized && !(data.playback && features.has('recover'))) {
            awaitFinal(currentTurn, true);
            currentTurn = null;
          }
          setState(muted ? 'muted' : 'listening');
        } else if (data.event?.type === 'end') {
          if (data.event.accepted) {
            setState('thinking');
          } else if (callState === 'thinking' && !currentTurn) {
            setState(muted ? 'muted' : 'listening');
          }
        }
        if (data.packet) {
          const highWater = Number.isFinite(Number(uplinkHighWaterBytes)) && Number(uplinkHighWaterBytes) > 0
            ? Number(uplinkHighWaterBytes)
            : DEFAULT_UPLINK_HIGH_WATER_BYTES;
          const hardLimit = highWater * 2;
          const buffered = Number(socket.bufferedAmount || 0);
          const silentFrame = isSilentMicPacket(data);
          if (buffered > hardLimit || (buffered > highWater && silentFrame)) {
            droppedUplinkFrames += 1;
            if (silentFrame) droppedSilentUplinkFrames += 1;
          } else {
            try { socket.send(data.packet); } catch { /* ignore */ }
          }
        }
        return;
      }

      if (!currentTurn || data.turn !== currentTurn.id) return;
      if (currentTurn.latency && Number.isFinite(data.underruns)) {
        currentTurn.latency.audioUnderrunCount = data.underruns;
        currentTurn.latency.queuedAudioMs = data.queuedMs;
      }
      if (data.type === 'resumed') currentTurn.latency.resumeLatencyMs = data.ms;
      if (data.type === 'pauseExpired') {
        sendJson({type:'barge:expire',turn:data.turn});
        return;
      }
      if (data.type === 'rejected') {
        clearPlaybackTimer();
        const rejected = currentTurn;
        currentTurn = null;
        if (negotiated) {
          sendJson({type:'playback:reject',turn:rejected.id});
          awaitFinal(rejected,true);
        } else finalizeTurn(rejected, true);
        setState(muted ? 'muted' : 'listening');
      } else if (data.type === 'first') {
        if (currentTurn.latency && currentTurn.latency.audioFirstMs === null) {
          if (Number.isFinite(currentTurn.speechEndTime) && Number.isFinite(data.audioTime))
            currentTurn.latency.speechEndToAudioMs = Math.max(0, Math.round((data.audioTime-currentTurn.speechEndTime)*1000));
          currentTurn.latency.audioFirstMs = Math.max(0, Math.round(nowMonotonic() - currentTurn.latency.vadEndAt));
        }
        setState(muted ? 'muted' : 'speaking');
      } else if (data.type === 'progress') {
        if (currentTurn.audioEnded) armPlaybackTimer(gen, currentTurn.id);
        sendJson({ type: 'playback:progress', turn: currentTurn.id, samples: data.samples, queuedAudioMs:data.queuedMs, underruns:data.underruns });
      } else if (data.type === 'drained') {
        clearPlaybackTimer();
        sendJson({ type: 'playback:done', turn: currentTurn.id, samples:data.samples });
        const finished = currentTurn;
        currentTurn = null;
        awaitFinal(finished, false);
        setState(muted ? 'muted' : 'listening');
      }
    }

    function handleBinary(rawBuffer, gen = callSeq) {
      if (!isCurrentCall(gen)) return;
      const buffer = rawBuffer instanceof ArrayBuffer
        ? rawBuffer
        : (rawBuffer?.buffer ? rawBuffer.buffer.slice(rawBuffer.byteOffset, rawBuffer.byteOffset + rawBuffer.byteLength) : null);
      if (!buffer || buffer.byteLength <= 4 || buffer.byteLength % 2 !== 0) return;
      const turnId = new DataView(buffer).getUint32(0, true);
      if (turnId === 0 && features.has('backchannel') && buffer.byteLength <= 48004) {
        audioBridge?.control?.({type:'cue',buffer});
        return;
      }
      if (!currentTurn || currentTurn.id !== turnId) return;
      if (callState !== 'speaking' && !muted) setState('speaking');
      audioBridge?.postAudio?.(turnId, buffer);
    }

    function handleServerEvent(message, gen = callSeq) {
      if (!message || typeof message !== 'object' || !isCurrentCall(gen)) return;
      if (message.type === 'capabilities:active') {
        negotiated = true;
        for (const name of message.features) features.add(name);
        audioBridge?.control?.({type:'features', features:[...features]});
        return;
      }
      if (negotiated && message.type === 'commit:status') {
        const entry = latencyLog.find(item=>item.voiceTurnId===message.voiceTurnId);
        if (entry) {
          entry.commitStatus = message.commitStatus;
          try { onLatency({...entry}); } catch { /* optional observer */ }
        }
        return;
      }
      if (negotiated && message.type === 'turn:finalized') {
        const turn = pendingFinal.get(message.turn) || (currentTurn?.id===message.turn ? currentTurn : null);
        if (!turn || turn.finalized) return;
        pendingFinal.delete(turn.id);
        if (turn.expire) clearTimeoutImpl?.(turn.expire);
        if (currentTurn === turn) {
          clearPlaybackTimer();
          audioBridge?.discard?.(turn.frame,0,turn.id);
          currentTurn = null;
          setState(muted ? 'muted' : 'listening');
        }
        turn.voiceTurnId = message.voiceTurnId;
        turn.assistantText = message.playedText || '';
        Object.assign(turn.latency,{commitStatus:message.commitStatus,droppedDownlinkMs:message.droppedDownlinkMs});
        finalizeTurn(turn,message.interrupted,message.reason);
        return;
      }
      if (message.type === 'ready') {
        if (message.capabilities?.version === 3) sendJson({type:'capabilities',version:3,features:['recover','endpoint','early','shortFirst','buffer','noise', ...(audioBridge?.deviceSettings?.echoCancellation === true ? ['backchannel'] : [])]});
        clearReadyTimer();
        if (typeof message.sessionId === 'string' && message.sessionId.trim()) {
          boundSessionId = message.sessionId.trim();
        }
        if (typeof message.conversation === 'string' && message.conversation.trim()) {
          boundConversation = message.conversation.trim();
        }
        audioBridge?.configure?.(
          message.vad,
          Number.isFinite(Number(startBufferSamples)) && Number(startBufferSamples) > 0
            ? { startBufferSamples: Math.round(Number(startBufferSamples)) }
            : undefined,
        );
        setState(muted ? 'muted' : 'listening');
        return;
      }
      if (features.has('recover') && message.type === 'barge:pause' && message.turn === currentTurn?.id) {
        clearPlaybackTimer();
        audioBridge?.control?.({type:'pause',turn:message.turn,candidateId:message.candidateId});
        return;
      }
      if (features.has('recover') && message.type === 'barge:resume' && message.turn === currentTurn?.id) {
        audioBridge?.control?.({type:'resume',turn:message.turn,candidateId:message.candidateId});
        if (currentTurn.audioEnded) armPlaybackTimer(gen,currentTurn.id);
        setState(muted ? 'muted' : 'speaking');
        return;
      }
      if (message.type === 'vad:start') {
        if (typeof message.utteranceSeq === 'number' && message.utteranceSeq > latestUtteranceSeq) {
          latestUtteranceSeq = message.utteranceSeq;
        }
        if (!muted) setState('listening');
        return;
      }
      if (message.type === 'vad:discard') {
        clearPlaybackTimer();
        if (currentTurn && features.has('recover')) {
          audioBridge?.control?.({type:'resume',turn:currentTurn.id,candidateId:message.utteranceSeq});
          if (currentTurn.audioEnded) armPlaybackTimer(gen,currentTurn.id);
          return;
        }
        audioBridge?.discard?.(message.frame, message.utteranceSeq);
        if (!currentTurn && callState === 'thinking') {
          setState(muted ? 'muted' : 'listening');
        }
        return;
      }
      if (message.type === 'vad:end') {
        const hasUtteranceSeq = typeof message.utteranceSeq === 'number' && message.utteranceSeq > 0;
        if (hasUtteranceSeq) {
          if (message.utteranceSeq < latestUtteranceSeq) return;
          latestUtteranceSeq = message.utteranceSeq;
        } else if (typeof message.frame === 'number' && message.frame < latestSpeechFrame) {
          return;
        }
        clearPlaybackTimer();
        const canonicalVoiceTurnId = String(message.voiceTurnId ?? '').trim();
        currentTurn = {
          id: message.turn,
          frame: message.frame,
          speechEndTime: audioClock.get(message.speechEndFrame),
          utteranceSeq: hasUtteranceSeq ? message.utteranceSeq : 0,
          conversation: boundConversation || '',
          userText: '',
          assistantText: '',
          voiceTurnId: canonicalVoiceTurnId,
          memoryStatus: '',
          startedAt: Date.now(),
          audioEnded: false,
          finalized: false,
          latency: {
            turnId: message.turn,
            voiceTurnId: canonicalVoiceTurnId,
            sttExtraRequests: message.sttExtraRequests || 0,
            vadEndAt: nowMonotonic(),
            vadDecisionMs: audioClock.has(message.speechEndFrame)
              ? Math.round((lastAudioTime-audioClock.get(message.speechEndFrame))*1000) : null,
            speechEndToAudioMs: null, bargeToSilenceMs: null, resumeLatencyMs: null,
            audioUnderrunCount: 0, queuedAudioMs: 0, droppedDownlinkMs: 0, commitStatus: 'unknown',
            vadTailMs: Number.isFinite(Number(message.vadTailMs)) ? Math.round(Number(message.vadTailMs)) : null,
            coldStart: false,
            sttQueueMs: null,
            sttMs: null,
            memoryMs: null,
            contextMs: null,
            llmFirstMs: null,
            firstSegmentMs: null,
            ttsFirstMs: null,
            subtitleFirstMs: null,
            audioFirstMs: null,
          },
        };
        onSubtitle({ user: '', assistant: '' });
        setState('thinking');
        audioBridge?.playTurn?.(message.turn, message.frame, currentTurn.utteranceSeq);
        return;
      }
      if (negotiated && message.type==='turn:error' && !currentTurn) {
        onError(message.hint || 'Voice processing failed');
        return;
      }
      if (!currentTurn || message.turn !== currentTurn.id) return;

      if (message.type === 'transcript') {
        currentTurn.userText = String(message.text ?? '').trim();
        onSubtitle({ user: currentTurn.userText, assistant: currentTurn.assistantText });
        setState('thinking');
      } else if (message.type === 'voice:meta') {
        currentTurn.voiceTurnId = String(message.voiceTurnId ?? '').trim() || currentTurn.voiceTurnId;
        currentTurn.memoryStatus = String(message.memoryStatus ?? '');
        if (currentTurn.latency) {
          currentTurn.latency.voiceTurnId = currentTurn.voiceTurnId;
          if (Number.isFinite(Number(message.memoryMs))) currentTurn.latency.memoryMs = Math.round(Number(message.memoryMs));
          if (Number.isFinite(Number(message.contextMs))) currentTurn.latency.contextMs = Math.round(Number(message.contextMs));
        }
        onMeta({
          turn: currentTurn.id,
          voiceTurnId: currentTurn.voiceTurnId,
          memoryStatus: currentTurn.memoryStatus,
          ...(Number.isFinite(Number(message.memoryMs)) ? { memoryMs: Math.round(Number(message.memoryMs)) } : {}),
        });
      } else if (message.type === 'metric') {
        if (currentTurn.latency && typeof message.ms === 'number') {
          if (message.name === 'stt') {
            currentTurn.latency.sttMs = message.ms;
            if (typeof message.coldStart === 'boolean') currentTurn.latency.coldStart = message.coldStart;
            if (Number.isFinite(Number(message.sttQueueMs))) currentTurn.latency.sttQueueMs = Math.round(Number(message.sttQueueMs));
          } else if (message.name === 'llmFirst') {
            currentTurn.latency.llmFirstMs = message.ms;
          } else if (message.name === 'firstSegment') {
            currentTurn.latency.firstSegmentMs = message.ms;
          } else if (message.name === 'ttsFirst') {
            currentTurn.latency.ttsFirstMs = message.ms;
          }
        }
      } else if (message.type === 'latency:turn') {
        if (currentTurn.latency && message.breakdown && typeof message.breakdown === 'object') {
          const b = message.breakdown;
          if (Number.isFinite(b.vadTailMs)) currentTurn.latency.vadTailMs = b.vadTailMs;
          if (typeof b.coldStart === 'boolean') currentTurn.latency.coldStart = b.coldStart;
          if (Number.isFinite(b.sttQueueMs)) currentTurn.latency.sttQueueMs = b.sttQueueMs;
          if (Number.isFinite(b.stt)) currentTurn.latency.sttMs = b.stt;
          if (Number.isFinite(b.memoryMs)) currentTurn.latency.memoryMs = b.memoryMs;
          if (Number.isFinite(b.contextMs)) currentTurn.latency.contextMs = b.contextMs;
          if (Number.isFinite(b.llmFirst)) currentTurn.latency.llmFirstMs = b.llmFirst;
          if (Number.isFinite(b.firstSegment)) currentTurn.latency.firstSegmentMs = b.firstSegment;
          if (Number.isFinite(b.ttsFirst)) currentTurn.latency.ttsFirstMs = b.ttsFirst;
        }
      } else if (message.type === 'subtitle') {
        if (currentTurn.latency && currentTurn.latency.subtitleFirstMs === null && String(message.delta ?? '').trim()) {
          currentTurn.latency.subtitleFirstMs = Math.max(0, Math.round(nowMonotonic() - currentTurn.latency.vadEndAt));
        }
        currentTurn.assistantText += String(message.delta ?? '');
        onSubtitle({ user: currentTurn.userText, assistant: currentTurn.assistantText });
        if (callState === 'thinking' && !muted) setState('speaking');
      } else if (message.type === 'audio:end') {
        currentTurn.audioEnded = true;
        audioBridge?.endTurn?.(currentTurn.id);
        armPlaybackTimer(gen, currentTurn.id);
      } else if (message.type === 'turn:cancel') {
        clearPlaybackTimer();
        if (typeof message.voiceTurnId === 'string' && message.voiceTurnId.trim() && !currentTurn.voiceTurnId) {
          currentTurn.voiceTurnId = message.voiceTurnId.trim();
        }
        audioBridge?.discard?.(currentTurn.frame, negotiated ? 0 : currentTurn.utteranceSeq, currentTurn.id);
        const cancelled = currentTurn;
        currentTurn = null;
        awaitFinal(cancelled, true, 'interrupted');
        setState(muted ? 'muted' : 'listening');
      } else if (message.type === 'turn:empty') {
        clearPlaybackTimer();
        audioBridge?.discard?.(currentTurn.frame, currentTurn.utteranceSeq, currentTurn.id);
        currentTurn = null;
        setState(muted ? 'muted' : 'listening');
      } else if (message.type === 'turn:error') {
        clearPlaybackTimer();
        audioBridge?.discard?.(currentTurn.frame, currentTurn.utteranceSeq, currentTurn.id);
        currentTurn = null;
        const msg = message.hint || `${message.stage || 'Voice'} processing failed`;
        onError(msg);
        setState(muted ? 'muted' : 'listening');
      }
    }

    async function start() {
      if (callState !== 'idle' && callState !== 'error') return;
      const prevSession = activeSession;
      activeSession = null;
      releaseSession(prevSession);

      const gen = ++callSeq;
      stopping = false;
      opened = false;
      muted = false;
      currentTurn = null;
      latestSpeechFrame = 0;
      latestUtteranceSeq = 0;
      boundConversation = String(typeof getConversation === 'function' ? (getConversation() || '') : '').trim();
      boundSessionId = '';
      disposeActiveSession();
      onSubtitle({ user: '', assistant: '' });
      onError('');
      setState('connecting');

      const gatewayUrl = normalizeVoiceGatewayUrl(getGatewayUrl());
      if (!gatewayUrl) {
        if (!isCurrentCall(gen)) return;
        onError('Invalid voice gateway WebSocket URL');
        setState('error', 'Invalid gateway URL');
        return;
      }

      const session = {
        gen,
        leaseId: nextLeaseId(gen),
        gatewayUrl,
        startController: createAbortControl(),
        gatewayAcquired: false,
        released: false,
      };
      activeSession = session;

      let wsTicket = '';
      if (typeof ensureGateway === 'function') {
        session.gatewayAcquired = true;
        let gatewayTimer = null;
        let timedOut = false;
        const startMs = Number(gatewayStartTimeoutMs);
        try {
          const startPromise = Promise.resolve(ensureGateway(gatewayUrl, {
            leaseId: session.leaseId,
            conversation: boundConversation,
            signal: session.startController.signal,
            gen,
          }));
          let started;
          if (setTimeoutImpl && Number.isFinite(startMs) && startMs > 0) {
            started = await new Promise((resolve, reject) => {
              gatewayTimer = setTimeoutImpl(() => {
                gatewayTimer = null;
                timedOut = true;
                try { session.startController.abort(); } catch { /* ignore */ }
                reject(new Error('VOICE_GATEWAY_START_TIMEOUT'));
              }, startMs);
              startPromise.then(resolve, reject);
            });
          } else {
            started = await startPromise;
          }
          if (!isCurrentCall(gen)) {
            releaseSession(session);
            return;
          }
          if (started && started.ok === false) {
            failActiveCall(gen, session, started.error || GATEWAY_OFFLINE_HINT);
            return;
          }
          if (typeof started?.wsTicket === 'string' && started.wsTicket.trim()) {
            wsTicket = started.wsTicket.trim();
          }
          armRenewTimer(gen, session);
        } catch (error) {
          if (!isCurrentCall(gen)) {
            releaseSession(session);
            return;
          }
          const msg = timedOut
            ? 'Voice gateway startup timed out'
            : (error?.name === 'AbortError'
              ? 'Voice gateway startup cancelled'
              : (String(error?.message || '').trim() || GATEWAY_OFFLINE_HINT));
          failActiveCall(gen, session, msg);
          return;
        } finally {
          if (gatewayTimer !== null && clearTimeoutImpl) {
            try { clearTimeoutImpl(gatewayTimer); } catch { /* ignore */ }
          }
        }
      }

      let localAudio = null;
      if (typeof startAudio === 'function') {
        try {
          localAudio = await startAudio({
            onWorkletMessage: (data) => handleWorkletMessage(data, gen),
            isCancelled: () => !isCurrentCall(gen),
          });
        } catch (error) {
          if (!isCurrentCall(gen)) {
            releaseSession(session);
            return;
          }
          const msg = error?.name === 'NotAllowedError'
            ? 'Microphone permission denied'
            : `Microphone initialization failed: ${String(error?.message || error || 'unknown error')}`;
          failActiveCall(gen, session, msg);
          return;
        }
        if (!isCurrentCall(gen)) {
          safeDisposeAudio(localAudio);
          releaseSession(session);
          return;
        }
        audioBridge = localAudio;
      }

      let localSocket = null;
      try {
        let connectUrl = gatewayUrl;
        if (boundConversation) {
          try {
            const parsedWs = new URL(gatewayUrl);
            parsedWs.searchParams.set('conversation', boundConversation);
            connectUrl = parsedWs.href;
          } catch { /* keep raw url */ }
        }
        localSocket = wsTicket
          ? new WebSocketImpl(connectUrl, [`lvgticket.${wsTicket}`])
          : new WebSocketImpl(connectUrl);
        localSocket.binaryType = 'arraybuffer';
        if (!isCurrentCall(gen)) {
          safeCloseSocket(localSocket);
          safeDisposeAudio(localAudio);
          releaseSession(session);
          return;
        }
        socket = localSocket;
        armReadyTimer(gen, localSocket, session);

        localSocket.addEventListener('open', () => {
          if (!isCurrentCall(gen) || socket !== localSocket) return;
          opened = true;
        });

        localSocket.addEventListener('message', (event) => {
          if (!isCurrentCall(gen) || socket !== localSocket) return;
          if (typeof event.data === 'string') {
            try { handleServerEvent(JSON.parse(event.data), gen); } catch { /* ignore */ }
          } else {
            handleBinary(event.data, gen);
          }
        });

        localSocket.addEventListener('error', () => {
          if (!isCurrentCall(gen) || socket !== localSocket) return;
          const msg = opened ? 'Voice connection interrupted' : GATEWAY_OFFLINE_HINT;
          failActiveCall(gen, session, msg);
        });

        localSocket.addEventListener('close', () => {
          if (!isCurrentCall(gen) || socket !== localSocket) return;
          const msg = opened ? 'Voice connection closed' : GATEWAY_OFFLINE_HINT;
          failActiveCall(gen, session, msg);
        });
      } catch {
        safeCloseSocket(localSocket);
        if (!isCurrentCall(gen)) {
          safeDisposeAudio(localAudio);
          releaseSession(session);
          return;
        }
        failActiveCall(gen, session, GATEWAY_OFFLINE_HINT);
      }
    }

    function setMuted(nextMuted) {
      muted = Boolean(nextMuted);
      audioBridge?.setMuted?.(muted);
      if (callState === 'listening' && muted) setState('muted');
      else if (callState === 'muted' && !muted) setState('listening');
      return muted;
    }

    function stop({ keepalive = false } = {}) {
      const prevSession = activeSession;
      activeSession = null;
      callSeq += 1;
      stopping = true;
      if (currentTurn && !currentTurn.finalized) {
        if (negotiated) currentTurn.assistantText = '';
        finalizeTurn(currentTurn, true);
      }
      currentTurn = null;
      disposeActiveSession();
      muted = false;
      setState('idle');
      releaseSession(prevSession, { keepalive });
    }

    return {
      start,
      stop,
      setMuted,
      getState: () => callState,
      getCallSeq: () => callSeq,
      getBinding: () => ({ conversation: boundConversation, sessionId: boundSessionId }),
      getAudioSettings: () => ({...audioBridge?.deviceSettings}),
      getLatencyLog: () => latencyLog.map((item) => ({ ...item })),
      getStats: () => ({ droppedUplinkFrames, droppedSilentUplinkFrames }),
      isMuted: () => muted,
      handleWorkletMessage,
      handleServerEvent,
      handleBinary,
    };
  }

  async function createBrowserAudioBridge({
    onWorkletMessage,
    isCancelled = () => false,
    workletUrl = './voice-call-worklet.js',
  }) {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtx || !globalThis.navigator?.mediaDevices?.getUserMedia) {
      throw new Error('WebAudio / getUserMedia is not supported in this browser');
    }
    let context = null;
    let stream = null;
    let source = null;
    let worklet = null;
    let disposed = false;

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (worklet) {
        try { worklet.port.onmessage = null; } catch { /* ignore */ }
        try { worklet.port.close(); } catch { /* ignore */ }
        try { worklet.disconnect(); } catch { /* ignore */ }
        worklet = null;
      }
      if (source) {
        try { source.disconnect(); } catch { /* ignore */ }
        source = null;
      }
      if (stream) {
        for (const track of stream.getTracks()) {
          try { track.stop(); } catch { /* ignore */ }
        }
        stream = null;
      }
      if (context) {
        const ctxToClose = context;
        context = null;
        if (ctxToClose.state !== 'closed') {
          void ctxToClose.close().catch(() => {});
        }
      }
    }

    try {
      try {
        context = new AudioCtx({ sampleRate: 48000, latencyHint: 'interactive' });
      } catch {
        context = new AudioCtx({ latencyHint: 'interactive' });
      }
      await context.resume();
      if (isCancelled()) { dispose(); return { stop: dispose }; }
      await context.audioWorklet.addModule(workletUrl);
      if (isCancelled()) { dispose(); return { stop: dispose }; }

      stream = await globalThis.navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (isCancelled()) { dispose(); return { stop: dispose }; }

      const applied = stream.getAudioTracks?.()[0]?.getSettings?.() || {};
      const deviceSettings = Object.fromEntries(['echoCancellation','noiseSuppression','autoGainControl']
        .map(key=>[key, typeof applied[key] === 'boolean' ? applied[key] : null]));
      source = context.createMediaStreamSource(stream);
      worklet = new globalThis.AudioWorkletNode(context, 'voice-duplex-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      worklet.port.onmessage = ({ data }) => {
        if (!disposed) onWorkletMessage(data);
      };
      source.connect(worklet);
      worklet.connect(context.destination);

      return {
        deviceSettings,
        control(data) { if (!disposed) worklet?.port.postMessage(data); },
        configure(vad, playback) {
          if (!disposed) worklet?.port.postMessage({ type: 'configure', vad, ...(playback ? { playback } : {}) });
        },
        setMuted(muted) {
          if (disposed) return;
          worklet?.port.postMessage({ type: 'mute', muted: Boolean(muted) });
          for (const track of stream?.getAudioTracks?.() || []) track.enabled = !muted;
        },
        playTurn(turn, frame, utteranceSeq = 0) {
          if (!disposed) worklet?.port.postMessage({ type: 'play', turn, frame, utteranceSeq });
        },
        postAudio(turn, buffer) {
          if (!disposed) worklet?.port.postMessage({ type: 'audio', turn, buffer }, [buffer]);
        },
        endTurn(turn) {
          if (!disposed) worklet?.port.postMessage({ type: 'end', turn });
        },
        discard(frame, utteranceSeq = 0, turn = 0) {
          if (!disposed) worklet?.port.postMessage({ type: 'discard', frame, utteranceSeq, turn });
        },
        stop: dispose,
      };
    } catch (error) {
      dispose();
      throw error;
    }
  }

  global.LiveVoiceCall = {
    DEFAULT_VOICE_GATEWAY_URL,
    VOICE_GATEWAY_STORAGE_KEY,
    VOICE_CALL_STATES,
    VOICE_STATE_LABELS,
    GATEWAY_OFFLINE_HINT,
    normalizeVoiceGatewayUrl,
    readVoiceGatewayUrl,
    saveVoiceGatewayUrl,
    buildVoiceChatMessages,
    createVoiceCallEngine,
    createBrowserAudioBridge,
  };
})(globalThis);
