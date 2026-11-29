"""MuScriptor Large voice events on the complete original stem."""

# Neural imports remain local to the actual producer.
# ruff: noqa: PLC0415
import json
import math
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


def _load_pitch_audio(source: Path):
    """Use MuScriptor's own channel averaging and 16 kHz resampling."""
    import torch  # ty: ignore[unresolved-import]
    from muscriptor.utils.audio import load_audio  # ty: ignore[unresolved-import]

    audio = load_audio(source, target_sr=SAMPLE_RATE)
    if audio.numel() == 0 or not torch.isfinite(audio).all():
        raise ValueError("Pitch detection requires finite, nonempty audio")
    return audio, audio.shape[-1] / SAMPLE_RATE


def predict_pitch(source: Path, model_cache: Path, *, device: str = "cuda") -> bytes:
    """Transcribe one uncut source, retaining all overlapping voice notes."""
    import torch  # ty: ignore[unresolved-import]
    from muscriptor.events import NoteEndEvent  # ty: ignore[unresolved-import]
    from muscriptor.transcription_model import (  # ty: ignore[unresolved-import]
        TranscriptionModel,
    )

    weights = model_cache / "muscriptor" / PITCH_MODEL_REVISION / "model.safetensors"
    for path in (weights, weights.with_name("config.json")):
        if not path.is_file():
            raise FileNotFoundError(f"Prepared MuScriptor asset missing: {path}")

    audio, duration = _load_pitch_audio(source)
    model = TranscriptionModel.load_model(weights, device=device)
    events = (
        (
            event.start_event.start_time,
            event.end_time,
            event.start_event.pitch,
            event.start_event.instrument,
        )
        for event in model.transcribe(
            (audio, SAMPLE_RATE),
            instruments=["voice"],
            batch_size=1,
            prelude_forcing=False,
        )
        if isinstance(event, NoteEndEvent)
    )
    with torch.inference_mode():
        notes = _source_notes(events, duration)
    return json.dumps(
        {"duration_s": duration, "notes": notes}, allow_nan=False
    ).encode()
