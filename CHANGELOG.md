# Changelog

All notable changes to this project will be documented in this file.

## [0.4.1] - 2026-12-27

### Fixed
- Deduplicated `VOICE_PLUGIN` / `VOICE_LLM_PLUGIN` loading so `register()` and session hooks run once when both settings point at the same module.
- Rejected non-sendable `onSessionOpen` WebSocket close codes by falling back to `1011`, and terminated the socket if `close()` still failed, so a bad `err.wsCode` cannot leak the connection or session slot.
- Intersected `resolveCapabilities` results with server-offered features so hooks cannot re-enable features the server disabled.
- Kept session cleanup → `onSessionClose` order when the client disconnects during `onSessionOpen`, and added `VOICE_SESSION_OPEN_TIMEOUT_MS` (default 10000) so a hung open hook cannot hold a session slot forever.
- Logged pre-open message buffer overflow once per session instead of dropping frames silently.
- Applied `STT_TIMEOUT_MS` / `TTS_TIMEOUT_MS` abort deadlines to custom plugin STT/TTS providers.
- Normalized custom TTS output from both synthesize functions and `{ stream }` providers (WAV or PCM16LE → 24 kHz mono), and documented the expected audio format.
- Rejected plugin registration of built-in STT/LLM/TTS provider names, and validated plugin-declared TTS capability fields the same way env overrides are validated.
- Rejected non-matching `?conversation=` query IDs with HTTP 403 when `VOICE_CONVERSATION_PATTERN` is set, matching ticket enforcement.
- Passed a shallow frozen config view into plugin hooks, and logged errors from `onSessionClose`, `resolveCapabilities`, `formatTurnError`, and open cleanup callbacks.
- Guarded `VOICE_HOOK_AUTH_HEADER` against reserved HTTP headers and `STT_MODEL_ENV` against critical process environment variables; continued remaining `VOICE_BACKCHANNEL_SOURCE=tts` cues after a failed cue synthesis.

## [0.4.0] - 2026-12-27

### Added
- Unified plugin system (`gateway/plugins.mjs`, `VOICE_PLUGIN` comma-separated list, 100% backward-compatible with `VOICE_LLM_PLUGIN` and `register(registerLlm)` plugins) supporting `registerLlmProvider`, `registerTtsProvider`, `registerSttProvider`, and `registerSessionHooks`.
- Declarative TTS provider `capabilities` (`utteranceFade`, `interSentencePauseMs`, `firstMinLetters`, `allowTextFallback`) plus optional env overrides (`TTS_UTTERANCE_FADE`, `TTS_INTER_SENTENCE_PAUSE_MS`, `TTS_ALLOW_TEXT_FALLBACK`), replacing hardcoded `provider === 'breeze'` checks in `gateway/session.mjs`.
- Session lifecycle and extension hooks: `onSessionOpen` (with bounded pre-open message buffering, cleanup callback rollback, and `1011` close before `ready` on failure), `onSessionClose`, `resolveCapabilities` (for host-controlled v3 feature negotiation such as trial features), and `formatTurnError` (custom stage/status error hints).
- SenseVoice stdio protocol compatibility: requests now include both `wav_path` and `path`, and optional `STT_MODEL_ENV` mirrors `STT_MODEL_DIR` alongside `ASR_MODEL_DIR`.
- Webhook and conversation extensibility: `VOICE_HOOK_AUTH_HEADER` (custom HTTP auth header on `/voice/turn` and `/voice/commit`), `VOICE_DEFAULT_CONVERSATION` (default `default:main`), optional `VOICE_CONVERSATION_PATTERN` regex validation, `VOICE_BACKCHANNEL_SOURCE=tone|tts` + `VOICE_BACKCHANNEL_CUES`, and `SPEAKER_HISTORY_PREFIX=1|0` to toggle `[Speaker: Name] ` prefixing in `ConversationHistory`.

## [0.3.2] - 2026-12-26

### Added
- Optional Silero neural VAD backend (`VAD_PROVIDER=silero-stdio`, `energy` remains default) via `gateway/providers/silero-vad-stdio.mjs` and `scripts/silero-vad-worker.py` (Silero v4/v5 ONNX, per-session state, automatic fallback to energy VAD on error/timeout/backpressure, `ws` remains the sole runtime dependency).
- Final transcript short-noise filter (`TRANSCRIPT_NOISE_FILTER=1` by default) via `gateway/audio/transcript-filter.mjs`, stripping SenseVoice/Whisper tags and dropping punctuation/emoji/short garbled noise while keeping valid short replies (`好`, `嗯`, `ok`, `no`, `I`), also wired into resumable-barge-in checks.

### Fixed
- Replaced `audioChain` with an arrival-ordered inbound queue that drops backlogged neural scoring (>3 pending frames) and unblocks control messages (`playback:reject`, `barge:expire`, `history:clear`, `playback:done`, `vad:configure`) by falling back to energy VAD immediately.
- Prevented overlapping Silero worker spawns while a timed-out process is still exiting (5 s cap + 500 ms default `retryDelayMs`).
- Validated 8-byte audio packet headers before Silero scoring, cleaned SenseVoice tags in `updateProbe()` before endpoint heuristics, made `vadScorer.release()` idempotent on error + close, and moved `MAX_BUFFER_SAMPLES` trim before the window loop in `silero-vad-worker.py`.
- Extracted shared stdio JSON-lines worker utilities into `gateway/providers/stdio-worker-utils.mjs` across Silero VAD, SenseVoice, and Speaker providers.

## [0.3.1] - 2026-12-26

### Fixed
- Fixed worklet `resume` turn check (`this.turn === data.turn`) and cleared backchannel `cue` after playback completes on both 48 kHz and resampled rates.
- Made `SpeakerStore.#load()` throw on corrupted `speakers.json` instead of silently resetting to empty and risking overwrite on later `enroll`/`delete`.
- Switched `StdioSpeakerExtractor` and `webhookSpeakerRequest` timeouts to referenced `createTimeoutSignal()` cleared in `finally`, and passed `CUDA_VISIBLE_DEVICES` through in `sensevoice-stdio.mjs`.
- Aligned `VAD_SILENCE_MS` default to `440` across `gateway/config.mjs`, `gateway/audio/vad.mjs`, and `.env.example`.
- Added `.py` to `scripts/sanitize-check.mjs` `SCAN_EXTS` and synced `README.md` English docs, directory tree, and `LLM_PROVIDER` default (`mock`).

## [0.3.0] - 2026-12-26

### Fixed
- Kept the SenseVoice transcription timeout timer referenced so a hung worker still times out and respawns under the Node 22 test runner and runtime.

## [0.3.0-rc.2] - 2026-12-25

### Added
- Reverse-proxy and security controls: `VOICE_ALLOWED_HOSTS`, `VOICE_PUBLIC_ORIGIN`, fail-closed non-loopback binding (overridable via `VOICE_ALLOW_INSECURE_REMOTE=1`), WebSocket subprotocol `lvgticket.<ticket>` (with `?ticket=` fallback), and `VOICE_MAX_SESSIONS` (default 8, returning HTTP `503` when exceeded).
- Dynamic AudioWorklet resampling using global `sampleRate` (preserving the 48 kHz fast path while supporting 44.1 kHz and other rates), continuous all-zero muted frames, congestion silent-frame shedding, and server `uplink:gap` sequence-jump notifications.
- Custom LLM provider loading via `registerLlmProvider()` and `VOICE_LLM_PLUGIN`, bounded SenseVoice stderr ring buffer + timeout kill/respawn + post-exit temp WAV cleanup + `SENSEVOICE_MAX_QUEUE`, `BREEZE_TOTAL_TIMEOUT_MS` (default 60s), and `npm run bench`.
- Pluggable dual-mode speaker recognition (`SPEAKER_MODE=off|mock|stdio|webhook`, `SPEAKER_POLICY=label|owner-only`, parallel execution with STT via `Promise.allSettled`, `SPEAKER_MIN_DURATION_MS=1200` short-speech fallback, vector-only L2-normalized centroid storage in `./data/speakers.json` with atomic writes, Python worker supporting `sherpa-onnx` CAM++ and `wespeaker` CUDA, and authenticated `/speakers` list/enroll/delete endpoints).

### Fixed
- Extracted inline `<script>` from `web-client/index.html` into `web-client/app.js` and registered `/app.js` in `ASSETS` while preserving strict `script-src 'self'` CSP.
- Fixed `LLM_PROVIDER` vs `LLM_MODE` precedence and aligned `.env.example` (`LLM_PROVIDER=generic`).
- Isolated `preview:start` into an independent preview turn reset in `finally` so mic audio and v3 capability negotiation are never permanently broken.
- Validated ticket `conversation` before consuming nonce in `verifyVoiceWsTicket`.
- Distinguished true user interruptions from timeout/degraded/fallback turns in `ConversationHistory` and unified `part.complete` filtering via `heardSpokenParts`.
- Aligned memory hook `reason` (`tts_fallback`, documented `error`), isolated `session_id` per conversation and connection, and removed unused `probeBreezePort`.

## [0.2.0] - 2026-12-06

### Added
- Offline unit test suite (`tests/audio-pipeline.test.mjs`, `tests/gateway-core.test.mjs`) using `node:test` and `node:assert/strict`.
- End-to-end `--mock` smoke test (`tests/mock-e2e.test.mjs`) verifying `/health`, `/`, WebSocket `/voice` handshake, and clean child-process shutdown.
- Cross-platform syntax check (`scripts/check-syntax.mjs`) covering `gateway/`, `web-client/`, `tests/`, and `scripts/`.
- Automated sanitization scanner (`scripts/sanitize-check.mjs`) and `npm run sanitize-check` to guard against accidental credentials, local paths, or private network leaks.

### Changed
- Upgraded GitHub Actions CI (`.github/workflows/ci.yml`) to a Node.js `[22, 24]` matrix running `sanitize-check`, `check:syntax`, and `npm test`.
- Expanded `README.md` with English architecture highlights, provider matrix, and troubleshooting tips (HTTPS requirement for non-localhost microphone access, CORS/WebSocket origins, and port/host binding).

## [0.1.0] - 2026-12-01

### Added
- Initial public release of Live Voice Gateway: Node.js WebSocket gateway, WebAudio `AudioWorklet` client, energy-based VAD with barge-in, Markdown-stripping streaming `Segmenter`, pluggable STT/LLM/TTS providers, and `/voice/turn` + `/voice/commit` webhook lifecycle hooks.
