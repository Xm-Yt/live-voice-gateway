# Voice Memory & Turn Lifecycle Hook Protocol

This document defines the HTTP webhook protocol used by `live-voice-gateway` to integrate with external persona, context-injection, and long-term memory backends without coupling the real-time audio gateway to any specific storage engine.

## Overview

There are two lifecycle hooks corresponding to the two phases of a voice turn:

1. **`POST /voice/turn`** (`VOICE_HOOK_TURN_URL`): Called when `LLM_PROVIDER=webhook` to perform fast memory recall, assemble a voice-optimized prompt, and stream an OpenAI-compatible SSE response.
2. **`POST /voice/commit`** (`VOICE_HOOK_COMMIT_URL`): Called after a turn finishes playing, is interrupted by barge-in, times out, or disconnects. Can be enabled in both `LLM_PROVIDER=webhook` and `LLM_PROVIDER=openai` modes.

---

## 1. Turn Generation Hook: `POST /voice/turn`

### Request

- **Headers**:
  - `Content-Type: application/json`
  - `Accept: text/event-stream`
  - `Authorization: Bearer <VOICE_HOOK_TOKEN>` & `x-voice-hook-token: <VOICE_HOOK_TOKEN>` (if `VOICE_HOOK_TOKEN` is set)
  - `<VOICE_HOOK_AUTH_HEADER>: <VOICE_HOOK_TOKEN>` (optional extra header if `VOICE_HOOK_AUTH_HEADER` is configured, e.g. `X-Custom-Auth`)
- **Configuration Notes**:
  - `VOICE_DEFAULT_CONVERSATION` sets the fallback `conversation` value (default `default:main`) when a WebSocket session does not specify one; optional `VOICE_CONVERSATION_PATTERN` enforces a regex on all conversation IDs, including ticket payloads and `?conversation=` query parameters (non-matching IDs are rejected with HTTP 403).
  - Structured `speaker` metadata is always sent when speaker recognition is enabled. Set `SPEAKER_HISTORY_PREFIX=0` if your backend handles `speaker` natively and does not want `[Speaker: Name] ` prepended to `messages[].content`.
- **JSON Body**:
  ```json
  {
    "session_id": "voice-a1b2c3d4e5f6",
    "conversation": "default:main",
    "turn_id": "turn_550e8400-e29b-41d4-a716-446655440000",
    "text": "What did we agree on yesterday?",
    "speaker": {
      "status": "identified",
      "matched": true,
      "speakerId": "owner",
      "speakerName": "Alice",
      "role": "owner",
      "isOwner": true,
      "score": 0.87
    },
    "messages": [
      { "role": "user", "content": "Hi there" },
      { "role": "assistant", "content": "Hey! How is it going?" }
    ],
    "max_tokens": 256
  }
  ```

### Response

- **Status**: `200 OK`
- **Headers**:
  - `Content-Type: text/event-stream; charset=utf-8`
  - `X-Voice-Turn-Id`: Canonical turn ID (echoed or assigned by backend)
  - `X-Voice-Memory-Status`: One of `hit` | `bypass` | `skipped` | `timeout`
  - `X-Voice-Memory-Ms`: Integer milliseconds spent on memory recall
  - `X-Voice-Context-Ms`: Integer milliseconds spent on total context assembly
- **Body**: Standard OpenAI SSE chunks followed by `data: [DONE]`:
  ```text
  data: {"id":"turn_...","choices":[{"delta":{"content":"We agreed "}}]}

  data: {"id":"turn_...","choices":[{"delta":{"content":"to meet at 3 PM."}}]}

  data: [DONE]
  ```

### Client Abort Propagation

If the user interrupts (barge-in) or disconnects mid-stream, the gateway immediately aborts the HTTP request. Your `/voice/turn` handler should listen to request/response `close` / `aborted` events and cancel the upstream LLM request to avoid wasted tokens.

### Recommended Backend Guardrails

- **Fast-Path Bypass**: Skip deep vector/graph memory recall for short phatic utterances (e.g. `< 5` characters after stripping punctuation, unless cue words like "remember", "yesterday", etc. are present).
- **Hard Recall Timeout (e.g. 150 ms)**: Race memory recall against an `AbortController` timer (`Promise.race`). On timeout, degrade gracefully (`X-Voice-Memory-Status: timeout`) and proceed to LLM generation immediately.
- **Spoken Prompt Constraints**: Instruct the LLM to reply in 1–3 natural spoken sentences without Markdown lists, code blocks, URLs, or emojis.

---

## 2. Turn Commit Hook: `POST /voice/commit`

Because a user can interrupt the assistant mid-sentence, **only the actually played portion** (`played_text`) should be committed to short-term dialogue history and long-term memory.

### Request

- **Headers**:
  - `Content-Type: application/json`
  - `Authorization: Bearer <VOICE_HOOK_TOKEN>` & `x-voice-hook-token: <VOICE_HOOK_TOKEN>` (if configured)
  - `<VOICE_HOOK_AUTH_HEADER>: <VOICE_HOOK_TOKEN>` (if `VOICE_HOOK_AUTH_HEADER` is configured)
- **JSON Body**:
  ```json
  {
    "session_id": "voice-a1b2c3d4e5f6",
    "conversation": "default:main",
    "turn_id": "turn_550e8400-e29b-41d4-a716-446655440000",
    "user_text": "Tell me about the deployment plan.",
    "played_text": "First, we run the smoke tests in staging.",
    "interrupted": true,
    "reason": "interrupted",
    "speaker": {
      "status": "identified",
      "matched": true,
      "speakerId": "owner",
      "speakerName": "Alice",
      "role": "owner",
      "isOwner": true,
      "score": 0.87
    },
    "spoken_ratio": 0.425,
    "at": 1764590000000
  }
  ```

#### `reason` Enum Values
- `completed`: Full assistant reply finished playing.
- `interrupted`: User barged in before playback finished.
- `disconnected`: WebSocket closed during active turn.
- `timeout`: Playback acknowledgement timed out.
- `degraded`: Downlink packet drops or incomplete playback occurred.
- `tts_fallback`: TTS failed and fell back to subtitle-only mode.
- `error`: A pipeline stage (STT, LLM, or TTS) failed with an unrecoverable error during the turn.

### Response & Idempotency

The gateway retries transient failures (`408`, `429`, `5xx`, or network errors) with exponential backoff (up to 2 retries by default).

Your backend should deduplicate by `(conversation, session_id, turn_id)` and return `202 Accepted` (or `200 OK`) with:

```json
{
  "ok": true,
  "status": "committed",
  "queued": true,
  "duplicate": false,
  "filtered": false,
  "turn_id": "turn_550e8400-e29b-41d4-a716-446655440000",
  "conversation": "default:main",
  "session_id": "voice-a1b2c3d4e5f6",
  "reason": "interrupted"
}
```

### Recommended Noise Gate

Before persisting a turn to long-term memory, filter out:
- Empty or punctuation-only transcripts
- Pure filler / mic-check phrases (e.g. `"hello"`, `"test"`, `"uh"`, `"hmm"`, `"ok"`)
- Single-character repetitions (e.g. `"哈哈哈"`)

If filtered, still return `ok: true, status: "committed", filtered: true` so the gateway does not retry.
