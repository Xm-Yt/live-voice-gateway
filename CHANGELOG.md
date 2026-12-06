# Changelog

All notable changes to this project will be documented in this file.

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
