<div align="center">

[![中文](https://img.shields.io/badge/%E4%B8%AD%E6%96%87-ff7aa8?style=for-the-badge)](#中文)
[![English](https://img.shields.io/badge/English-c084fc?style=for-the-badge)](#english)
[![Quickstart](https://img.shields.io/badge/Quickstart-f472b6?style=for-the-badge)](#quickstart)

<br />

<img src="assets/hero-banner.svg" alt="Live Voice Gateway Hero Banner" width="100%" />

<br />

[![CI](https://github.com/xingmengyingtong7/live-voice-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/xingmengyingtong7/live-voice-gateway/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.0.0-ff8fb8?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-fb7185?style=flat-square)](LICENSE)
[![Release](https://img.shields.io/badge/version-v0.1.0-c084fc?style=flat-square)](https://github.com/xingmengyingtong7/live-voice-gateway/releases)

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
git clone https://github.com/xingmengyingtong7/live-voice-gateway.git
cd live-voice-gateway
npm install
cp .env.example .env
```

### 2. 离线 Mock 模式启动（零外部依赖演示）

```bash
npm run start:mock
```

在浏览器打开 **`http://127.0.0.1:18765/`**，点击 **Start Call** 并授权麦克风即可开箱即测。

<br />

<img src="assets/sec-providers.svg" alt="PROVIDERS | 模型接入" width="100%" />

编辑 `.env` 配置所需的模型适配器，然后使用 `npm start` 启动网关：

| 模块 | 模式 / Provider | 说明与关键配置 |
|---|---|---|
| **LLM** (`LLM_PROVIDER`) | `openai`（默认） | 标准 OpenAI 兼容 `/chat/completions` SSE 流式接口（`LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`）；可选 `VOICE_HOOK_COMMIT_URL` 接收轮后记忆回调 |
| **LLM** (`LLM_PROVIDER`) | `webhook` / `mock` | 委托给外部 `POST /voice/turn` 与 `POST /voice/commit`（见 [docs/voice-memory-hook.md](docs/voice-memory-hook.md)），或使用 `registerLlmProvider()` 注册自定义适配器 |
| **STT** (`STT_PROVIDER`) | `generic` (`STT_MODE=openai`) | 向 `<STT_BASE_URL>/audio/transcriptions` 发送 WAV multipart 请求（兼容 OpenAI Whisper、Faster-Whisper 等） |
| **STT** (`STT_PROVIDER`) | `sensevoice-stdio` | 通过标准输入/输出 JSON 行启动本地 Python ASR 进程（`STT_PYTHON`、`STT_SCRIPT`） |
| **TTS** (`TTS_PROVIDER`) | `generic` (`http` / `ws`) | 流式接收 WAV 或原始 PCM16LE 音频并归一化为 24 kHz 单声道 |
| **TTS** (`TTS_PROVIDER`) | `breeze` | 面向 Breeze / 音色克隆服务的 multipart HTTP 流式适配器（`BREEZE_URL`、`BREEZE_VOICE`） |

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
│   ├── manager.mjs             # 可选按需子进程管理与 WS Ticket 鉴权
│   ├── history.mjs             # 滑动窗口短期对话历史
│   ├── provider-error.mjs      # 结构化错误分类与用户提示
│   ├── audio/
│   │   ├── dsp.mjs             # 二阶 Butterworth 双二阶滤波器
│   │   ├── normalizer.mjs      # 流式 WAV/PCM16LE 归一化与重采样
│   │   ├── segmenter.mjs       # 剥离 Markdown 的流式分句器
│   │   └── vad.mjs             # 基于能量的 VAD（含 pre-roll 与打断）
│   └── providers/
│       ├── index.mjs           # 适配器注册表与 STT/TTS 编排
│       ├── llm.mjs             # 可插拔 LLM（OpenAI / Webhook / Mock / Custom）
│       ├── breeze.mjs          # Breeze 音色克隆 HTTP 适配器
│       ├── sensevoice-stdio.mjs# 本地 Python stdio ASR 适配器
│       ├── tts-pipeline.mjs    # 有界预取、保序输出的 TTS 队列
│       └── tts-request.mjs     # JSON 请求体模板映射
├── web-client/
│   ├── index.html              # 开箱即用的极简浏览器测试界面
│   ├── voice-call.js           # WebSocket 与 WebAudio 状态机
│   └── voice-call-worklet.js   # 自包含 48k↔16k/24k AudioWorkletProcessor
├── docs/
│   ├── preview.png             # Web 客户端界面预览
│   └── voice-memory-hook.md    # /voice/turn 与 /voice/commit Webhook 协议规范
├── .env.example
├── .gitignore
├── LICENSE
└── package.json
```

</details>

---

<a id="english"></a>

## English

A low-latency, full-duplex real-time voice call gateway built with Node.js, WebSockets, and WebAudio `AudioWorklet`. Supports barge-in (interruption), pluggable STT / LLM / TTS providers (including Breeze TTS, SenseVoice stdio ASR, and OpenAI-compatible APIs), and a decoupled memory/lifecycle webhook protocol.

### Quick Start

Requires **Node.js >= 22** (tested on Node 24).

```bash
git clone https://github.com/xingmengyingtong7/live-voice-gateway.git
cd live-voice-gateway
npm install
cp .env.example .env
npm run start:mock
```

Open **`http://127.0.0.1:18765/`** in a modern browser (Chrome / Edge / Firefox), click **Start Call**, grant microphone permission, and speak.

For production provider setup (`openai`, `webhook`, `sensevoice-stdio`, `breeze`) and webhook specs, see [docs/voice-memory-hook.md](docs/voice-memory-hook.md).

---

### 开源协议 / License

[MIT](LICENSE)

---

### Related Project / 相关项目

- [Memory River (记忆长河)](https://github.com/xingmengyingtong7/memory-river) — 轻量级带生命周期管理的对话式 AI 经历记忆与上下文拼装引擎 / Lightweight, lifecycle-aware episodic memory and context-composition engine for conversational AI.
