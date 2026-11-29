"""MuScriptor Large voice events on the complete original stem."""

# Neural imports remain local to the actual producer.
# ruff: noqa: PLC0415
import json
import math
import subprocess
from collections.abc import Iterable
from pathlib import Path

from separator.cache_versions import PITCH_MODEL_REVISION

SAMPLE_RATE = 16000

# Original-clock start, end, MIDI pitch and upstream instrument group.
type CompletedVoiceEvent = tuple[float, float, int, str]


def _source_notes(events: Iterable[CompletedVoiceEvent], duration: float) -> list[dict]:
    """Keep actual completed voice events within the unpadded source duration."""
    notes = []
    for start, end, midi, instrument in events:
        if (
            not math.isfinite(start)
            or not math.isfinite(end)
            or start < 0
            or type(midi) is not int
            or not 0 <= midi <= 127
        ):
            raise ValueError("Invalid MuScriptor voice note")
        if instrument != "voice":
            raise ValueError("MuScriptor returned a non-voice note")
        end = min(end, duration)
        if start < duration and end > start:
            notes.append({"start_s": start, "end_s": end, "midi": midi})
    return notes


def predict_pitch(source: Path, model_cache: Path, *, device: str = "cuda") -> bytes:
    """Transcribe one uncut source, retaining all overlapping voice notes."""
    import numpy as np
    import torch  # ty: ignore[unresolved-import]
    from muscriptor.events import NoteEndEvent  # ty: ignore[unresolved-import]
    from muscriptor.transcription_model import (  # ty: ignore[unresolved-import]
        TranscriptionModel,
    )

    weights = model_cache / "muscriptor" / PITCH_MODEL_REVISION / "model.safetensors"
    for path in (weights, weights.with_name("config.json")):
        if not path.is_file():
            raise FileNotFoundError(f"Prepared MuScriptor asset missing: {path}")

    decoded = subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-i",
            str(source),
            "-map",
            "0:a:0",
            "-ac",
            "1",
            "-ar",
            str(SAMPLE_RATE),
            "-f",
            "f32le",
            "pipe:1",
        ],
        check=True,
        capture_output=True,
    ).stdout
    audio = np.frombuffer(decoded, dtype="<f4").copy()
    if not audio.size or not np.isfinite(audio).all():
        raise ValueError("Pitch detection requires finite, nonempty audio")
    duration = audio.size / SAMPLE_RATE
    model = TranscriptionModel.load_model(weights, device=device)
    events = (
        (
            event.start_event.start_time,
            event.end_time,
            event.start_event.pitch,
            event.start_event.instrument,
        )
        for event in model.transcribe(
            (torch.from_numpy(audio).unsqueeze(0), SAMPLE_RATE),
            instruments=["voice"],
            batch_size=1,
            prelude_forcing=True,
        )
        if isinstance(event, NoteEndEvent)
    )
    with torch.inference_mode():
        notes = _source_notes(events, duration)
    return json.dumps(
        {"duration_s": duration, "notes": notes}, allow_nan=False
    ).encode()
