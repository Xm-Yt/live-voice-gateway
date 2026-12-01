# Live Voice Gateway

A low-latency, full-duplex real-time voice call gateway built with Node.js, WebSockets, and WebAudio `AudioWorklet`. Supports barge-in (interruption), pluggable STT / LLM / TTS providers (including Breeze TTS and OpenAI-compatible APIs), and a decoupled memory/lifecycle webhook protocol.

一个基于 Node.js、WebSocket 与浏览器 `AudioWorklet` 的低延迟全双工实时语音通话网关。支持随时打断（Barge-in）、可插拔 STT / LLM / TTS 适配器（兼容 OpenAI 接口与 Breeze 音色克隆），并提供解耦的记忆回流 Webhook 协议。

---

## Architecture / 架构概览

```text
Browser (web-client/)                      Node.js Gateway (gateway/)
─────────────────────                      ──────────────────────────
Mic (48 kHz) ─► AudioWorklet               WebSocket (/voice)
  ├─ Downsample 16 kHz PCM16LE (20 ms) ──►   ├─ Server VAD + Barge-in
  ├─ Local VAD (instant playback stop)       ├─ STT (mock / OpenAI Whisper / SenseVoice stdio)
  └─ Playback 24 kHz ─► 48 kHz + De-click ◄──├─ LLM (OpenAI SSE / Webhook / Custom / mock)
                                             ├─ Streaming Sentence Segmenter (strips Markdown)
                                             └─ TTS Pipeline (mock / HTTP / WS / Breeze Clone)
                                                    └─► Commit Hook (POST /voice/commit)
```

---

## Quick Start / 快速开始

### 1. Install Dependencies / 安装依赖

Requires **Node.js >= 22** (tested on Node 24).

```bash
npm install
cp .env.example .env
```

### 2. Start in Mock Mode (Zero-Dependency Demo) / 离线 Mock 模式启动

```bash
npm run start:mock
```

Open **`http://127.0.0.1:18765/`** in a modern browser (Chrome / Edge / Firefox), click **Start Call**, grant microphone permission, and speak.

在浏览器打开 `http://127.0.0.1:18765/`，点击 **Start Call** 并授权麦克风即可开箱即测。

### 3. Production / Real Providers / 接入真实模型

Edit `.env` to configure your providers:

- **LLM (`LLM_PROVIDER`)**:
  - `openai` (default): Standard OpenAI-compatible `/chat/completions` SSE streaming (`LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`). Optionally set `VOICE_HOOK_COMMIT_URL` to receive post-turn commit callbacks.
  - `webhook`: Delegates turn generation & memory recall to external `POST /voice/turn` and `POST /voice/commit` endpoints (see [docs/voice-memory-hook.md](docs/voice-memory-hook.md)).
  - `mock`: Offline mock responder.
  - Programmatic: Use `registerLlmProvider(name, factory)` from `gateway/providers/index.mjs`.
- **STT (`STT_PROVIDER` / `STT_MODE`)**:
  - `generic` + `STT_MODE=openai`: Sends WAV multipart to `<STT_BASE_URL>/audio/transcriptions` (works with OpenAI Whisper, Faster-Whisper, etc.).
  - `sensevoice-stdio`: Spawns a local Python ASR worker over stdin/stdout JSON lines (`STT_PYTHON`, `STT_SCRIPT`).
- **TTS (`TTS_PROVIDER` / `TTS_MODE`)**:
  - `generic` + `TTS_MODE=http` or `ws`: Streams WAV or raw PCM16LE and normalizes to 24 kHz mono.
  - `breeze`: Multipart HTTP streaming adapter for Breeze / voice-clone servers (`BREEZE_URL`, `BREEZE_VOICE`).

Start the gateway:

```bash
npm start
```

---

## Project Structure / 目录结构

```text
live-voice-gateway/
├── gateway/
│   ├── server.mjs              # HTTP static server + WebSocket (/voice) + /health
│   ├── config.mjs              # Environment variable loader & validator
│   ├── session.mjs             # Full-duplex session state machine & barge-in
│   ├── manager.mjs             # Optional on-demand child process & WS ticket manager
│   ├── history.mjs             # Sliding-window short-term conversation history
│   ├── provider-error.mjs      # Structured error kinds & user hints
│   ├── audio/
│   │   ├── dsp.mjs             # 2nd-order Butterworth Biquad filter
│   │   ├── normalizer.mjs      # Streaming WAV/PCM16LE normalizer & resampler
│   │   ├── segmenter.mjs       # Markdown-stripping streaming sentence segmenter
│   │   └── vad.mjs             # Energy-based VAD with pre-roll & barge-in
│   └── providers/
│       ├── index.mjs           # Provider registry & STT/TTS orchestration
│       ├── llm.mjs             # Pluggable LLM (OpenAI / Webhook / Mock / Custom)
│       ├── breeze.mjs          # Breeze voice-clone HTTP adapter
│       ├── sensevoice-stdio.mjs# Local Python stdio ASR worker adapter
│       ├── tts-pipeline.mjs    # Bounded-prefetch ordered TTS queue
│       └── tts-request.mjs     # JSON body template mapper
├── web-client/
│   ├── index.html              # Minimal ready-to-use browser test UI
│   ├── voice-call.js           # WebSocket & WebAudio state machine
│   └── voice-call-worklet.js   # Self-contained 48k↔16k/24k AudioWorkletProcessor
├── docs/
│   └── voice-memory-hook.md    # /voice/turn & /voice/commit webhook protocol spec
├── .env.example
├── .gitignore
├── LICENSE
└── package.json
```

---

## License

[MIT](LICENSE)

---

## Related Project / 相关项目

- [Memory River (记忆长河)](https://github.com/xingmengyingtong7/memory-river) — Lightweight, lifecycle-aware episodic memory and context-composition engine for conversational AI / 轻量级带生命周期管理的对话式 AI 经历记忆与上下文拼装引擎。
