(function () {
  const api = globalThis.LiveVoiceCall;
  const wsInput = document.getElementById('ws-url');
  const stateBadge = document.getElementById('state-badge');
  const voiceOrb = document.getElementById('voice-orb');
  const stageTitle = document.getElementById('stage-title');
  const stageDesc = document.getElementById('stage-desc');
  const btnStart = document.getElementById('btn-start');
  const btnMute = document.getElementById('btn-mute');
  const btnStop = document.getElementById('btn-stop');
  const errorBox = document.getElementById('error-box');
  const subUser = document.getElementById('sub-user');
  const subAssistant = document.getElementById('sub-assistant');
  const metricsEl = document.getElementById('metrics');

  const STATE_HINTS = {
    idle: ['Ready to connect', 'Click Start Call and allow microphone access.'],
    connecting: ['Connecting...', 'Opening WebSocket and AudioWorklet pipeline.'],
    listening: ['Listening', 'Speak naturally — interrupt anytime (barge-in enabled).'],
    thinking: ['Thinking...', 'Transcribing speech and generating reply.'],
    speaking: ['Speaking', 'Streaming 24 kHz audio; speak to interrupt.'],
    muted: ['Microphone muted', 'Click Unmute to resume voice input.'],
    error: ['Disconnected', 'Check gateway status and retry Start Call.'],
  };

  const defaultWs = location.host
    ? `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/voice`
    : api.DEFAULT_VOICE_GATEWAY_URL;
  wsInput.value = defaultWs;

  const engine = api.createVoiceCallEngine({
    getGatewayUrl: () => wsInput.value,
    startAudio: (opts) => api.createBrowserAudioBridge({
      ...opts,
      workletUrl: './voice-call-worklet.js',
    }),
    onState(next) {
      stateBadge.dataset.state = next;
      voiceOrb.dataset.state = next;
      stateBadge.textContent = api.VOICE_STATE_LABELS[next] || next;
      const [title, desc] = STATE_HINTS[next] || [next, ''];
      stageTitle.textContent = title;
      stageDesc.textContent = desc;
      const active = next !== 'idle' && next !== 'error';
      btnStart.disabled = active;
      btnMute.disabled = !active;
      btnStop.disabled = !active;
      if (!active) btnMute.textContent = 'Mute';
    },
    onSubtitle({ user, assistant }) {
      subUser.textContent = user || '...';
      subAssistant.textContent = assistant || '...';
    },
    onLatency(snap) {
      const parts = [
        snap.sttMs !== null ? `STT ${snap.sttMs}ms` : null,
        snap.llmFirstMs !== null ? `LLM 1st ${snap.llmFirstMs}ms` : null,
        snap.ttsFirstMs !== null ? `TTS 1st ${snap.ttsFirstMs}ms` : null,
        snap.audioFirstMs !== null ? `Audio 1st ${snap.audioFirstMs}ms` : null,
      ].filter(Boolean);
      metricsEl.replaceChildren();
      if (!parts.length) {
        metricsEl.textContent = 'Latency: n/a';
        return;
      }
      for (const label of parts) {
        const pill = document.createElement('span');
        pill.className = 'metric-pill';
        pill.textContent = label;
        metricsEl.appendChild(pill);
      }
    },
    onError(msg) {
      if (msg) {
        errorBox.textContent = msg;
        errorBox.hidden = false;
      } else {
        errorBox.hidden = true;
      }
    },
  });

  btnStart.addEventListener('click', () => void engine.start());
  btnStop.addEventListener('click', () => engine.stop());
  btnMute.addEventListener('click', () => {
    const muted = engine.setMuted(!engine.isMuted());
    btnMute.textContent = muted ? 'Unmute' : 'Mute';
  });
})();
