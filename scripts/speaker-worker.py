#!/usr/bin/env python3
"""
Pluggable stdio speaker embedding worker for Live Voice Gateway.

Supports multiple speaker verification backends without locking to one model:
  - sherpa-onnx (e.g. CAM++ 3D-Speaker ONNX models, CPU or CUDA)
  - wespeaker   (WeSpeaker ResNet/CAM++/ECAPA models, CUDA or CPU)

Protocol (JSON Lines over stdin/stdout):
  Startup -> {"event": "ready", "backend": "...", "device": "...", "dim": 192}
  Request <- {"id": 1, "wav_path": "/tmp/.../input.wav"}
  Reply   -> {"id": 1, "embedding": [...], "dim": 192}
  Error   -> {"id": 1, "error": "..."}
  Exit    <- {"exit": true}
"""

from __future__ import annotations

import argparse
import json
import math
import os
import struct
import sys
import wave
from typing import List, Tuple


def l2_normalize(values: List[float]) -> List[float]:
    norm = math.sqrt(sum(v * v for v in values))
    if not math.isfinite(norm) or norm <= 0.0:
        raise ValueError("embedding norm must be positive")
    return [float(v / norm) for v in values]


def read_wav_mono_float(wav_path: str) -> Tuple[List[float], int]:
    with wave.open(wav_path, "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        sample_rate = wf.getframerate()
        nframes = wf.getnframes()
        raw = wf.readframes(nframes)
    if sampwidth != 2:
        raise ValueError(f"unsupported WAV sample width: {sampwidth} bytes (expected 16-bit PCM)")
    total_samples = nframes * channels
    ints = struct.unpack(f"<{total_samples}h", raw)
    if channels == 1:
        samples = [s / 32768.0 for s in ints]
    else:
        samples = []
        for i in range(0, total_samples, channels):
            samples.append(sum(ints[i : i + channels]) / (channels * 32768.0))
    return samples, sample_rate


class SherpaOnnxCamppBackend:
    """sherpa-onnx SpeakerEmbeddingExtractor backend (CAM++ / 3D-Speaker ONNX)."""

    def __init__(self, model_path: str, device: str = "cpu", num_threads: int = 2) -> None:
        if not model_path:
            raise ValueError("SPEAKER_MODEL (--model) is required for sherpa-onnx backend")
        import sherpa_onnx  # type: ignore

        provider = "cuda" if device.lower().startswith("cuda") else "cpu"
        config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=model_path,
            num_threads=max(1, int(num_threads)),
            debug=False,
            provider=provider,
        )
        if not config.validate():
            raise ValueError(f"Invalid sherpa-onnx SpeakerEmbeddingExtractorConfig for model: {model_path}")
        self.extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)
        self.dim = int(self.extractor.dim)
        self.device = provider

    def extract(self, wav_path: str) -> List[float]:
        samples, sample_rate = read_wav_mono_float(wav_path)
        if not samples:
            raise ValueError("empty audio")
        stream = self.extractor.create_stream()
        stream.accept_waveform(sample_rate=sample_rate, waveform=samples)
        stream.input_finished()
        if not self.extractor.is_ready(stream):
            raise ValueError("audio too short for sherpa-onnx speaker extractor")
        vec = list(self.extractor.compute(stream))
        return l2_normalize([float(x) for x in vec])


class WeSpeakerBackend:
    """WeSpeaker backend with CUDA support (falls back to CPU when requested or CUDA unavailable)."""

    def __init__(self, model_spec: str, device: str = "cuda") -> None:
        import torch  # type: ignore
        import wespeaker  # type: ignore

        requested = (device or "cuda").strip().lower()
        use_cuda = requested.startswith("cuda") and torch.cuda.is_available()
        resolved_device = requested if use_cuda else "cpu"

        if model_spec and os.path.isdir(model_spec):
            self.model = wespeaker.load_model_local(model_spec)
        else:
            self.model = wespeaker.load_model(model_spec or "chinese")

        if hasattr(self.model, "set_device"):
            self.model.set_device(resolved_device)
        elif hasattr(self.model, "set_gpu"):
            gpu_idx = 0
            if ":" in resolved_device:
                try:
                    gpu_idx = int(resolved_device.split(":", 1)[1])
                except ValueError:
                    gpu_idx = 0
            self.model.set_gpu(gpu_idx if use_cuda else -1)

        self.device = resolved_device
        self.dim = 0

    def extract(self, wav_path: str) -> List[float]:
        emb = self.model.extract_embedding(wav_path)
        if emb is None:
            raise ValueError("wespeaker returned empty embedding")
        if hasattr(emb, "detach"):
            emb = emb.detach().cpu().numpy()
        if hasattr(emb, "reshape"):
            emb = emb.reshape(-1)
        vec = [float(x) for x in emb.tolist()] if hasattr(emb, "tolist") else [float(x) for x in emb]
        self.dim = len(vec)
        return l2_normalize(vec)


def create_backend(backend_name: str, model: str, device: str, threads: int):
    name = (backend_name or "sherpa-onnx").strip().lower()
    if name in ("sherpa-onnx", "sherpa", "campp", "cam++"):
        return "sherpa-onnx", SherpaOnnxCamppBackend(model, device=device or "cpu", num_threads=threads)
    if name in ("wespeaker", "wespeaker-cuda"):
        return "wespeaker", WeSpeakerBackend(model, device=device or "cuda")
    raise ValueError(f"Unsupported speaker backend: {backend_name}")


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=True) + "\n")
    sys.stdout.flush()


def main() -> int:
    parser = argparse.ArgumentParser(description="Live Voice Gateway speaker embedding worker")
    parser.add_argument("--serve", action="store_true", help="Run persistent JSON-lines server on stdio")
    parser.add_argument("--backend", default=os.environ.get("SPEAKER_BACKEND", "sherpa-onnx"))
    parser.add_argument("--model", default=os.environ.get("SPEAKER_MODEL", ""))
    parser.add_argument("--device", default=os.environ.get("SPEAKER_DEVICE", ""))
    parser.add_argument("--threads", type=int, default=int(os.environ.get("SPEAKER_THREADS", "2")))
    args = parser.parse_args()

    try:
        backend_id, backend = create_backend(args.backend, args.model, args.device, args.threads)
    except Exception as exc:
        sys.stderr.write(f"[speaker-worker] init failed: {exc}\n")
        sys.stderr.flush()
        return 1

    emit({
        "event": "ready",
        "backend": backend_id,
        "device": getattr(backend, "device", args.device or "cpu"),
        "dim": int(getattr(backend, "dim", 0)),
    })

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            continue
        if req.get("exit"):
            break
        req_id = req.get("id")
        wav_path = str(req.get("wav_path") or "").strip()
        if not wav_path:
            emit({"id": req_id, "error": "missing_wav_path"})
            continue
        try:
            vec = backend.extract(wav_path)
            emit({"id": req_id, "embedding": vec, "dim": len(vec)})
        except Exception as exc:
            sys.stderr.write(f"[speaker-worker] extract error: {exc}\n")
            sys.stderr.flush()
            emit({"id": req_id, "error": str(exc)})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
