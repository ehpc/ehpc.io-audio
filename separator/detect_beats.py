"""Offline Beat This! final0 inference on the unmodified source clock."""
# Neural dependencies are loaded only in the selected producer runtime.
# ruff: noqa: PLC0415

import json
import subprocess
from pathlib import Path

from separator.beats import MODEL
from separator.cache_versions import BEAT_ASSET


def predict_beats(source: Path, model_cache: Path) -> bytes:
    import numpy as np
    from beat_this.inference import Audio2Frames  # ty: ignore[unresolved-import]
    from beat_this.model.postprocessor import (  # ty: ignore[unresolved-import]
        Postprocessor,
    )

    checkpoint = model_cache / BEAT_ASSET
    if not checkpoint.is_file():
        raise FileNotFoundError(f"Prepared Beat This checkpoint missing: {checkpoint}")
    decoded = subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-i",
            str(source),
            "-ac",
            "1",
            "-ar",
            "22050",
            "-f",
            "f32le",
            "pipe:1",
        ],
        capture_output=True,
        check=True,
    ).stdout
    audio = np.frombuffer(decoded, dtype="<f4")
    sample_rate = 22050
    if not len(audio):
        raise ValueError("Beat analysis requires nonempty audio")
    duration = len(audio) / sample_rate
    model = Audio2Frames(str(checkpoint), device="cuda")
    beat_logits, downbeat_logits = model(audio, sample_rate)
    beats, downbeats = Postprocessor(type="minimal")(beat_logits, downbeat_logits)
    strong = set(map(float, downbeats))
    activations = beat_logits.sigmoid().cpu().numpy()
    events = []
    for position in beats:
        position = float(position)
        if position < 0 or position > duration:
            continue
        frame = min(round(position * 50), len(activations) - 1)
        events.append(
            {
                "time_s": position,
                "is_downbeat": position in strong,
                "confidence": float(activations[frame]),
            }
        )
    return json.dumps({"model": MODEL, "beats": events}, allow_nan=False).encode()
