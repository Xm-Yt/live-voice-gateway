#!/usr/bin/env python3
"""
Optional Silero VAD stdio worker for Live Voice Gateway.

Protocol (JSON Lines over stdin/stdout):
  Startup -> {"event": "ready", "version": "v5" | "v4"}
  Score   <- {"id": 1, "session": "s1", "pcm": "<base64 PCM16LE 16 kHz mono>"}
  Reply   -> {"id": 1, "speechProb": 0.87}
  Reset   <- {"id": 2, "cmd": "reset", "session": "s1"}   (omit session to reset all)
  Reply   -> {"id": 2, "ok": true}
  Drop    <- {"id": 3, "cmd": "drop", "session": "s1"}    (forget a closed session)
  Error   -> {"id": 1, "error": "..."}
  Exit    <- {"exit": true}

The gateway keeps sending its normal 20 ms (320-sample) frames. This worker buffers
them per session and runs Silero on complete 512-sample (32 ms) windows, replying
with the probability of the most recent completed window.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import sys

WINDOW_SAMPLES = 512  # Silero VAD window at 16 kHz
CONTEXT_SAMPLES = 64  # Silero v5 prepends the previous window tail
MAX_SESSIONS = 64
MAX_BUFFER_SAMPLES = WINDOW_SAMPLES * 8


def emit(message: dict) -> None:
    sys.stdout.write(json.dumps(message, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def fail(message: str) -> None:
    sys.stderr.write(message + "\n")
    sys.stderr.flush()
    raise SystemExit(2)


class SileroModel:
    def __init__(self, path: str) -> None:
        try:
            import numpy as np
            import onnxruntime as ort
        except ImportError as error:
            fail(
                "Silero VAD worker requires the 'onnxruntime' and 'numpy' Python packages "
                f"({error}). Install them with: pip install onnxruntime numpy"
            )
        if not path or not os.path.isfile(path):
            fail(
                "Silero VAD model file not found. Set SILERO_VAD_MODEL or pass --model "
                "with the path to silero_vad.onnx"
            )
        options = ort.SessionOptions()
        options.inter_op_num_threads = 1
        options.intra_op_num_threads = 1
        options.log_severity_level = 3
        try:
            self.session = ort.InferenceSession(path, sess_options=options, providers=["CPUExecutionProvider"])
        except Exception as error:  # noqa: BLE001 - report any model load failure clearly
            fail(f"Failed to load Silero VAD ONNX model: {error}")
        self.np = np
        names = {item.name for item in self.session.get_inputs()}
        if "state" in names:
            self.version = "v5"
        elif "h" in names and "c" in names:
            self.version = "v4"
        else:
            fail(f"Unsupported Silero VAD model inputs: {sorted(names)}")
        self.sr = np.array(16000, dtype=np.int64)

    def new_state(self) -> dict:
        np = self.np
        state = {"buffer": np.zeros(0, dtype=np.float32), "prob": 0.0}
        if self.version == "v5":
            state["state"] = np.zeros((2, 1, 128), dtype=np.float32)
            state["context"] = np.zeros((1, CONTEXT_SAMPLES), dtype=np.float32)
        else:
            state["h"] = np.zeros((2, 1, 64), dtype=np.float32)
            state["c"] = np.zeros((2, 1, 64), dtype=np.float32)
        return state

    def infer(self, state: dict, window) -> float:
        np = self.np
        chunk = window.reshape(1, -1)
        if self.version == "v5":
            model_input = np.concatenate([state["context"], chunk], axis=1)
            output, next_state = self.session.run(
                None, {"input": model_input, "state": state["state"], "sr": self.sr}
            )
            state["state"] = next_state
            state["context"] = model_input[:, -CONTEXT_SAMPLES:]
        else:
            output, state["h"], state["c"] = self.session.run(
                None, {"input": chunk, "sr": self.sr, "h": state["h"], "c": state["c"]}
            )
        return float(np.asarray(output).reshape(-1)[0])


class Worker:
    def __init__(self, model: SileroModel) -> None:
        self.model = model
        self.sessions: dict = {}

    def session(self, key: str) -> dict:
        state = self.sessions.get(key)
        if state is None:
            if len(self.sessions) >= MAX_SESSIONS:
                self.sessions.pop(next(iter(self.sessions)))
            state = self.model.new_state()
            self.sessions[key] = state
        return state

    def score(self, key: str, pcm: bytes) -> float:
        np = self.model.np
        if len(pcm) % 2:
            raise ValueError("pcm must be 16-bit samples")
        state = self.session(key)
        samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
        buffer = np.concatenate([state["buffer"], samples])
        # Cap oversized input before slicing windows so the bound is actually enforced.
        if buffer.shape[0] > MAX_BUFFER_SAMPLES:
            buffer = buffer[-MAX_BUFFER_SAMPLES:]
        while buffer.shape[0] >= WINDOW_SAMPLES:
            state["prob"] = self.model.infer(state, buffer[:WINDOW_SAMPLES])
            buffer = buffer[WINDOW_SAMPLES:]
        state["buffer"] = buffer
        return float(state["prob"])

    def reset(self, key) -> None:
        if key is None:
            self.sessions.clear()
        else:
            self.sessions.pop(key, None)


def main() -> None:
    parser = argparse.ArgumentParser(description="Silero VAD stdio worker")
    parser.add_argument("--serve", action="store_true", help="run the JSON-lines stdio loop")
    parser.add_argument("--model", default=os.environ.get("SILERO_VAD_MODEL", ""), help="path to silero_vad.onnx")
    args = parser.parse_args()

    model = SileroModel(args.model.strip())
    worker = Worker(model)
    emit({"event": "ready", "version": model.version})

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except ValueError:
            continue
        if not isinstance(request, dict):
            continue
        if request.get("exit") is True:
            break
        request_id = request.get("id")
        session_key = request.get("session")
        session_key = str(session_key) if session_key is not None else None
        try:
            command = request.get("cmd", "score")
            if command in ("reset", "drop"):
                worker.reset(session_key)
                emit({"id": request_id, "ok": True})
            elif command == "score":
                pcm = base64.b64decode(str(request.get("pcm") or ""), validate=True)
                probability = worker.score(session_key or "default", pcm)
                emit({"id": request_id, "speechProb": round(probability, 6)})
            else:
                emit({"id": request_id, "error": f"unknown cmd: {command}"})
        except Exception as error:  # noqa: BLE001 - keep serving after a bad request
            emit({"id": request_id, "error": str(error)[:200]})


if __name__ == "__main__":
    main()
