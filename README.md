<div align="center">

[![中文](https://img.shields.io/badge/%E4%B8%AD%E6%96%87-ff7aa8?style=for-the-badge)](#中文)
[![English](https://img.shields.io/badge/English-c084fc?style=for-the-badge)](#english)
[![Quickstart](https://img.shields.io/badge/Quickstart-f472b6?style=for-the-badge)](#quickstart)

<br />

<img src="assets/hero-banner.svg" alt="Live Voice Gateway Hero Banner" width="100%" />

<br />

[![CI](https://github.com/Xm-Yt/live-voice-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/Xm-Yt/live-voice-gateway/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.0.0-ff8fb8?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
![OpenAI Compatible](https://img.shields.io/badge/OpenAI-STT%20%7C%20LLM%20%7C%20TTS-f472b6?style=flat-square)
[![License: MIT](https://img.shields.io/badge/License-MIT-fb7185?style=flat-square)](LICENSE)
[![Release](https://img.shields.io/badge/version-v0.4.0-c084fc?style=flat-square)](https://github.com/Xm-Yt/live-voice-gateway/releases)

**基于 Node.js、WebSocket 与浏览器 `AudioWorklet` 的低延迟全双工实时语音通话网关**

<br />

<img src="docs/preview.png" alt="Live Voice Gateway Web Client Preview" width="760" />

</div>

---

<a id="中文"></a>

**Live Voice Gateway** 是一个面向对话式 AI 的低延迟全双工实时语音通话网关。内置自包含的浏览器 WebAudio `AudioWorklet` 客户端与 Node.js WebSocket 网关，支持随时语音打断（Barge-in）、可插拔 STT / LLM / TTS 适配器（兼容 OpenAI 接口、SenseVoice 本地识别与 Breeze 音色克隆），并提供解耦的记忆回流 Webhook 协议。

<br />

<img src="assets/sec-arch.svg" alt="ARCHITECTURE | 架构概览" width="100%" />

```text
浏览器端 (web-client/)                      Node.js 网关 (gateway/)
──────────────────────                      ──────────────────────────
麦克风 (48 kHz) ─► AudioWorklet             WebSocket (/voice)
  ├─ 降采样 16 kHz PCM16LE (20 ms) ──────►   ├─ 服务端 VAD + 打断检测 (Barge-in)
  ├─ 本地 VAD（毫秒级停止播放）               ├─ STT（mock / OpenAI Whisper / SenseVoice stdio）
  └─ 播放 24 kHz ─► 48 kHz + 去爆音 ◄──────├─ LLM（OpenAI SSE / Webhook / Custom / mock）
                                             ├─ 流式分句器（自动剥离 Markdown）
                                             └─ TTS 管线（mock / HTTP / WS / Breeze Clone）
                                                    └─► 轮后提交钩子 (POST /voice/commit)
```

<br />

<a id="quickstart"></a>
<img src="assets/sec-quickstart.svg" alt="QUICKSTART | 快速开始" width="100%" />

### 1. 安装依赖

环境要求：**Node.js >= 22**（已在 Node 24 下验证）。

```bash
git clone https://github.com/Xm-Yt/live-voice-gateway.git
cd live-voice-gateway
npm install
cp .env.example .env
```

### 2. 离线 Mock 模式启动（零外部依赖演示）

```bash
npm run start:mock
```

在浏览器打开 **`http://127.0.0.1:18765/`**，点击 **Start Call** 并授权麦克风即可开箱即测。

### 3. 3 分钟真语音上手（OpenAI / SiliconFlow / Groq 兼容接口）

无需本机安装 SenseVoice 或 Breeze，只需一个 OpenAI 兼容 API Key 即可启动全链路真语音通话：

```env
STT_PROVIDER=openai
LLM_PROVIDER=openai
LLM_MODE=openai
TTS_PROVIDER=openai
OPENAI_API_KEY=your-api-key
# 可选：切换 SiliconFlow / Groq 等兼容网关时设置 OPENAI_BASE_URL 或各阶段 *_BASE_URL
```

执行 `npm start` 后打开 `http://127.0.0.1:18765/` 即可开始真实语音对话。

### 4. 常见问题与排障

- **非 `localhost` 访问无法获取麦克风权限**：现代浏览器的 `AudioWorklet` 与 `getUserMedia` 仅在安全上下文（`https://` 或 `http://localhost` / `http://127.0.0.1`）下可用；局域网或公网部署请通过反向代理启用 HTTPS（并对应使用 `wss://`）。
- **跨域与反向代理配置**：在 `.env` 中可通过 `VOICE_ALLOWED_HOSTS`、`VOICE_PUBLIC_ORIGIN` 和 `VOICE_ALLOWED_ORIGINS` 配置反代域名与前端 Origin；非回环地址（如 `HOST=0.0.0.0`）默认要求设置 `VOICE_WS_SECRET`（除非显式设置 `VOICE_ALLOW_INSECURE_REMOTE=1`）；客户端支持通过 WebSocket 子协议 `lvgticket.<ticket>` 传票据（同时兼容 `?ticket=...`）。
- **并发与离线自检**：通过 `VOICE_MAX_SESSIONS`（默认 `8`，超限返回 HTTP `503`）控制最大并发会话；支持 `npm run bench` 运行离线基准测试，开发或提交前可运行 `npm run sanitize-check`、`npm run check:syntax` 与 `npm test` 进行自检。

<br />

<img src="assets/sec-providers.svg" alt="PROVIDERS | 模型接入" width="100%" />

编辑 `.env` 配置所需的模型适配器，然后使用 `npm start` 启动网关：

| 模块 | 模式 / Provider | 说明与关键配置 |
|---|---|---|
| **LLM** (`LLM_PROVIDER`) | `openai` | 标准 OpenAI 兼容 `/chat/completions` SSE 流式接口（`LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`）；可选 `VOICE_HOOK_COMMIT_URL` 接收轮后记忆回调 |
| **LLM** (`LLM_PROVIDER`) | `webhook` / `mock` / `<custom>`（默认 `mock`） | `LLM_PROVIDER` 未设置或为 `generic` 时跟随 `LLM_MODE`（默认 `mock`）；委托给外部 `POST /voice/turn` 与 `POST /voice/commit`（支持 `VOICE_HOOK_AUTH_HEADER` 自定义鉴权头，见 [docs/voice-memory-hook.md](docs/voice-memory-hook.md)），或通过 `VOICE_PLUGIN` / `registerLlmProvider()` 注册自定义适配器 |
| **STT** (`STT_PROVIDER`) | `openai` | 直接调用 OpenAI 兼容 `/audio/transcriptions`（支持 `STT_API_KEY` 回退 `OPENAI_API_KEY` / `LLM_API_KEY`，默认 `whisper-1`） |
| **STT** (`STT_PROVIDER`) | `generic` (`STT_MODE=openai`) | 向 `<STT_BASE_URL>/audio/transcriptions` 发送 WAV multipart 请求（兼容 Faster-Whisper 等） |
| **STT** (`STT_PROVIDER`) | `sensevoice-stdio` / `<custom>` | 通过标准输入/输出 JSON 行启动本地 Python ASR 进程（`STT_PYTHON`、`STT_SCRIPT`、`STT_MODEL_DIR`、可选 `STT_MODEL_ENV`，请求同时携带 `wav_path` 与 `path`），或通过 `VOICE_PLUGIN` / `registerSttProvider()` 注册自定义适配器 |
| **TTS** (`TTS_PROVIDER`) | `openai` | 直接调用 OpenAI 兼容 `/audio/speech`（WAV 响应自动归一化为 24 kHz 单声道，默认 `gpt-4o-mini-tts` / `alloy`） |
| **TTS** (`TTS_PROVIDER`) | `generic` (`http` / `ws`) | 流式接收 WAV 或原始 PCM16LE 音频并归一化为 24 kHz 单声道 |
| **TTS** (`TTS_PROVIDER`) | `breeze` / `<custom>` | 面向 Breeze / 音色克隆服务的 multipart HTTP 流式适配器（`BREEZE_URL`、`BREEZE_VOICE`、`BREEZE_TOTAL_TIMEOUT_MS`），或通过 `VOICE_PLUGIN` / `registerTtsProvider()` 注册并声明能力（`utteranceFade`、`interSentencePauseMs`、`firstMinLetters`、`allowTextFallback`）。自定义 TTS 可通过 `synthesize()` 函数或 `{ stream() }` 返回 WAV 或 PCM16LE，两种形态都会归一化为 24 kHz 单声道 PCM16LE |
| **插件与会话钩子** (`VOICE_PLUGIN`) | 统一插件与生命周期钩子 | 通过逗号分隔的 `VOICE_PLUGIN`（向后兼容 `VOICE_LLM_PLUGIN`）注册自定义 STT/LLM/TTS 与会话钩子（`onSessionOpen`、`onSessionClose`、`resolveCapabilities`、`formatTurnError`）；支持 `VOICE_DEFAULT_CONVERSATION`、`VOICE_CONVERSATION_PATTERN`、`VOICE_BACKCHANNEL_SOURCE=tone\|tts` 与 `SPEAKER_HISTORY_PREFIX=1\|0` |
| **Speaker** (`SPEAKER_MODE`) | `off` / `mock` / `stdio` / `webhook` | 可插拔双模式声纹识别（`SPEAKER_POLICY=label\|owner-only`，与 STT 并行，支持 `sherpa-onnx` CAM++ 与 `wespeaker` CUDA，仅存 L2 归一化 centroid，提供需认证的 `/speakers` 接口） |
| **VAD** (`VAD_PROVIDER`) | `energy`（默认） / `silero-stdio` | 默认纯 JS 能量 VAD；`silero-stdio` 通过 stdio JSON 行调用本地 Silero ONNX worker（`SILERO_VAD_PYTHON`、`SILERO_VAD_SCRIPT`、`SILERO_VAD_MODEL`、`SILERO_VAD_THRESHOLD`、`SILERO_VAD_TIMEOUT_MS`），worker 加载中、出错或超时的帧自动回退到能量判定，起止、静音与打断时长仍由原 VAD 状态机控制 |
| **转写过滤** (`TRANSCRIPT_NOISE_FILTER`) | `1`（默认） / `0` | 丢弃纯标点/表情、事件标签、短噪声字符和孤立拉丁字母等无意义的终版 STT 结果，保留「好」「嗯」「ok」「no」等真实短回复 |

<br />

<img src="assets/sec-structure.svg" alt="STRUCTURE | 目录结构" width="100%" />

<details>
<summary><b>展开查看完整仓库目录结构</b></summary>

```text
live-voice-gateway/
├── assets/                     # README 粉嫩系视觉头图与分节 SVG
├── gateway/
│   ├── server.mjs              # HTTP 静态服务 + WebSocket (/voice) + /health
│   ├── config.mjs              # 环境变量加载与校验
│   ├── session.mjs             # 全双工会话状态机与 Barge-in 打断
│   ├── turn-policy.mjs         # 轮次判定策略（短回应 / 可恢复打断）
│   ├── manager.mjs             # 可选按需子进程管理与 WS Ticket 鉴权
│   ├── history.mjs             # 滑动窗口短期对话历史
│   ├── plugins.mjs             # 统一插件注册表（STT / LLM / TTS 与会话生命周期钩子）
│   ├── provider-error.mjs      # 结构化错误分类与用户提示
│   ├── audio/
│   │   ├── dsp.mjs             # 二阶 Butterworth 双二阶滤波器
│   │   ├── normalizer.mjs      # 流式 WAV/PCM16LE 归一化与重采样
│   │   ├── segmenter.mjs       # 剥离 Markdown 的流式分句器
│   │   ├── transcript-filter.mjs # 终版转写噪声过滤（纯标点 / 事件标签 / 短噪声字符）
│   │   └── vad.mjs             # 基于能量的 VAD（含 pre-roll 与打断），可选接入 Silero 神经判定
│   ├── speaker/
│   │   └── store.mjs           # 声纹库（L2 归一化 centroid，原子写入）
│   └── providers/
│       ├── index.mjs           # 适配器注册表与 STT/TTS 编排
│       ├── llm.mjs             # 可插拔 LLM（OpenAI / Webhook / Mock / Custom）
│       ├── breeze.mjs          # Breeze 音色克隆 HTTP 适配器
│       ├── openai-stt.mjs      # OpenAI 兼容 STT 适配器
│       ├── openai-tts.mjs      # OpenAI 兼容 TTS 适配器
│       ├── sensevoice-stdio.mjs# 本地 Python stdio ASR 适配器
│       ├── silero-vad-stdio.mjs# 可选 Silero 神经 VAD stdio 适配器
│       ├── speaker.mjs         # 可插拔声纹识别（mock / stdio / webhook）
│       ├── stdio-worker-utils.mjs # stdio JSON-lines worker 公共工具
│       ├── wav.mjs             # WAV 封装工具
│       ├── tts-pipeline.mjs    # 有界预取、保序输出的 TTS 队列
│       └── tts-request.mjs     # JSON 请求体模板映射
├── web-client/
│   ├── index.html              # 开箱即用的极简浏览器测试界面
│   ├── app.js                  # 页面交互与通话控制
│   ├── voice-call.js           # WebSocket 与 WebAudio 状态机
│   └── voice-call-worklet.js   # 自包含 48k↔16k/24k AudioWorkletProcessor
├── docs/
│   ├── preview.png             # Web 客户端界面预览
│   └── voice-memory-hook.md    # /voice/turn 与 /voice/commit Webhook 协议规范
├── scripts/
│   ├── check-syntax.mjs        # 跨平台全仓 JS/MJS 语法检查
│   ├── sanitize-check.mjs      # 密钥、本地路径与内网地址脱敏扫描
│   ├── speaker-worker.py       # 本地声纹 Python worker（sherpa-onnx CAM++ / wespeaker）
│   ├── silero-vad-worker.py    # 可选 Silero VAD Python worker（onnxruntime + numpy）
│   └── voice-benchmark.mjs     # 离线基准测试（npm run bench）
├── tests/
│   ├── audio-pipeline.test.mjs # DSP / 音频归一化 / 分句器 / VAD 离线单测
│   ├── gateway-core.test.mjs   # 配置校验 / 会话历史 / Ticket 鉴权 / Session 单测
│   ├── mock-e2e.test.mjs       # --mock 模式 HTTP + WebSocket 端到端冒烟测试
│   ├── openai-providers.test.mjs # OpenAI 兼容 STT/TTS 适配器单测
│   ├── plugin-hooks-v4.test.mjs # v0.4 统一插件、TTS 能力与会话钩子单测
│   ├── regressions.test.mjs    # 回归测试
│   ├── speaker-recognition.test.mjs # 声纹识别与 /speakers 接口单测
│   ├── vad-and-noise-filter.test.mjs # Silero 神经 VAD 与转写噪声过滤单测
│   └── voice-v3.test.mjs       # v0.3 实验特性与 AudioWorklet 单测
├── .env.example
├── .gitignore
├── CHANGELOG.md
├── LICENSE
└── package.json
```

</details>

---

<a id="english"></a>

## English

A low-latency, full-duplex real-time voice call gateway built with Node.js, WebSockets, and WebAudio `AudioWorklet`. Supports millisecond-level barge-in (interruption), pluggable STT / LLM / TTS providers (OpenAI-compatible APIs, local SenseVoice stdio ASR, Breeze voice cloning), and a decoupled memory/lifecycle webhook protocol.

### Architecture Highlights

- **Browser Client (`web-client/`)**: Captures 48 kHz mic input via `AudioWorklet`, downsamples to 16 kHz PCM16LE (20 ms frames), runs local VAD for instant playback cutoff on barge-in, and upsamples 24 kHz TTS audio to 48 kHz with click suppression.
- **Node.js Gateway (`gateway/`)**: Full-duplex session state machine (`session.mjs`), server-side energy VAD with pre-roll (`vad.mjs`), Markdown-stripping streaming sentence segmenter (`segmenter.mjs`), bounded-prefetch ordered TTS queue (`tts-pipeline.mjs`), and sliding-window history (`history.mjs`).
- **Speaker Recognition (`Speaker`)**: Optional pluggable speaker identification (`SPEAKER_MODE=off|mock|stdio|webhook`) running in parallel with STT, backed by `sherpa-onnx` CAM++ or `wespeaker` (CUDA) workers; stores only L2-normalized centroids and exposes an authenticated `/speakers` API.

### Quick Start (`--mock` Offline Mode)

Requires **Node.js >= 22** (tested on Node 22 & 24).

```bash
git clone https://github.com/Xm-Yt/live-voice-gateway.git
cd live-voice-gateway
npm install
cp .env.example .env
npm run start:mock
```

Open **`http://127.0.0.1:18765/`** in a modern browser (Chrome / Edge / Firefox), click **Start Call**, grant microphone permission, and speak.

### 3-Minute Real Voice Quickstart (OpenAI / Compatible APIs)

No local SenseVoice or Breeze setup required—use any OpenAI, SiliconFlow, or Groq compatible API key:

```env
STT_PROVIDER=openai
LLM_PROVIDER=openai
LLM_MODE=openai
TTS_PROVIDER=openai
OPENAI_API_KEY=your-api-key
# Optional: set OPENAI_BASE_URL (or STT_BASE_URL / LLM_BASE_URL / TTS_BASE_URL) for compatible endpoints
```

Run `npm start` and open `http://127.0.0.1:18765/` to start a real voice call.

### Providers

Configure `.env` and start with `npm start`:

| Stage | Mode / Provider | Key Settings & Notes |
|---|---|---|
| **LLM** (`LLM_PROVIDER`) | `openai` | OpenAI-compatible `/chat/completions` SSE (`LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`); optional `VOICE_HOOK_COMMIT_URL` for post-turn memory commit |
| **LLM** (`LLM_PROVIDER`) | `webhook` / `mock` / `<custom>` (default `mock`) | When `LLM_PROVIDER` is unset or `generic`, it follows `LLM_MODE` (default `mock`); delegates to external `POST /voice/turn` & `POST /voice/commit` (supports custom `VOICE_HOOK_AUTH_HEADER`, see [docs/voice-memory-hook.md](docs/voice-memory-hook.md)), or register custom adapters via `VOICE_PLUGIN` / `registerLlmProvider()` |
| **STT** (`STT_PROVIDER`) | `openai` | OpenAI-compatible `/audio/transcriptions` (`STT_API_KEY` falls back to `OPENAI_API_KEY` / `LLM_API_KEY`; default `whisper-1`) |
| **STT** (`STT_PROVIDER`) | `generic` (`STT_MODE=openai`) | Multipart WAV upload to `<STT_BASE_URL>/audio/transcriptions` (Faster-Whisper, etc.) |
| **STT** (`STT_PROVIDER`) | `sensevoice-stdio` / `<custom>` | Spawns local Python ASR worker over JSON lines (`STT_PYTHON`, `STT_SCRIPT`, `STT_MODEL_DIR`, optional `STT_MODEL_ENV`; sends both `wav_path` and `path`), or register custom adapters via `VOICE_PLUGIN` / `registerSttProvider()` |
| **TTS** (`TTS_PROVIDER`) | `openai` | OpenAI-compatible `/audio/speech` (WAV output normalized to 24 kHz mono; default `gpt-4o-mini-tts` / `alloy`) |
| **TTS** (`TTS_PROVIDER`) | `generic` (`http` / `ws`) | Streams WAV or raw PCM16LE normalized to 24 kHz mono |
| **TTS** (`TTS_PROVIDER`) | `breeze` / `<custom>` | Multipart HTTP streaming adapter for Breeze / voice-clone services (`BREEZE_URL`, `BREEZE_VOICE`), or register custom TTS adapters via `VOICE_PLUGIN` / `registerTtsProvider()` with declarative capabilities (`utteranceFade`, `interSentencePauseMs`, `firstMinLetters`, `allowTextFallback`). Custom providers may yield WAV or PCM16LE from either a `synthesize()` function or `{ stream() }`; both shapes are normalized to 24 kHz mono PCM16LE |
| **Plugins & Session Hooks** (`VOICE_PLUGIN`) | Unified plugins & lifecycle hooks | Comma-separated `VOICE_PLUGIN` (backward-compatible with `VOICE_LLM_PLUGIN`) for custom STT/LLM/TTS and session hooks (`onSessionOpen`, `onSessionClose`, `resolveCapabilities`, `formatTurnError`); plus `VOICE_DEFAULT_CONVERSATION`, `VOICE_CONVERSATION_PATTERN`, `VOICE_BACKCHANNEL_SOURCE=tone\|tts`, and `SPEAKER_HISTORY_PREFIX=1\|0` |
| **Speaker** (`SPEAKER_MODE`) | `off` / `mock` / `stdio` / `webhook` | Pluggable speaker identification (`SPEAKER_POLICY=label\|owner-only`, runs in parallel with STT; supports `sherpa-onnx` CAM++ and `wespeaker` CUDA; stores only L2-normalized centroids; authenticated `/speakers` API) |
| **VAD** (`VAD_PROVIDER`) | `energy` (default) / `silero-stdio` | Pure-JS energy VAD by default; `silero-stdio` calls a local Silero ONNX worker over stdio JSON lines (`SILERO_VAD_PYTHON`, `SILERO_VAD_SCRIPT`, `SILERO_VAD_MODEL`, `SILERO_VAD_THRESHOLD`, `SILERO_VAD_TIMEOUT_MS`). Frames where the worker is loading, errors or times out fall back to the energy decision, while onset, silence and barge-in timing stay with the existing VAD state machine |
| **Transcript filter** (`TRANSCRIPT_NOISE_FILTER`) | `1` (default) / `0` | Drops meaningless final STT results such as punctuation/emoji only, event tags, short noise characters and lone Latin letters, while keeping real short replies like "好", "嗯", "ok" and "no" |

### Verification & Troubleshooting

- **Run offline tests & checks**: `npm run sanitize-check && npm run check:syntax && npm test`
- **Microphone permission on non-`localhost` origins**: Browsers restrict `AudioWorklet` and `getUserMedia` to secure contexts (`https://` or `http://localhost` / `http://127.0.0.1`). Terminate TLS (`https://` + `wss://`) at a reverse proxy for remote deployments.
- **Cross-origin / reverse proxy**: Configure reverse-proxy hostnames and frontend origins in `.env` via `VOICE_ALLOWED_HOSTS`, `VOICE_PUBLIC_ORIGIN`, and `VOICE_ALLOWED_ORIGINS` (comma-separated). Binding a non-loopback address (e.g. `HOST=0.0.0.0`) requires `VOICE_WS_SECRET` by default (unless `VOICE_ALLOW_INSECURE_REMOTE=1` is set explicitly). When `VOICE_WS_SECRET` is set, clients can pass a signed HMAC ticket via the WebSocket subprotocol `lvgticket.<ticket>` (or `?ticket=...`).
- **Concurrency & offline benchmark**: `VOICE_MAX_SESSIONS` (default `8`, excess connections get HTTP `503`) caps concurrent sessions; `npm run bench` runs the offline benchmark.

See [CHANGELOG.md](CHANGELOG.md) for release history.

---

### 开源协议 / License

[MIT](LICENSE)

---

### Related Project / 相关项目

- [Memory River (记忆长河)](https://github.com/Xm-Yt/memory-river) — 轻量级带生命周期管理的对话式 AI 经历记忆与上下文拼装引擎 / Lightweight, lifecycle-aware episodic memory and context-composition engine for conversational AI.
