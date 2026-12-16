"""CPU-only dominant-voice F0 estimates from the original vocal waveform.

This monophonic estimator cannot resolve overlapping singers. Periodicity is a
confidence measure, not a guarantee that a polyphonic frame is one singer.
"""

from __future__ import annotations

import subprocess
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING, TypedDict

if TYPE_CHECKING:
    import numpy as np

CONTOUR_MODEL = "mpm-dominant-voice"
CONTOUR_VERSION = "2"
_SAMPLE_RATE = 16000
_HOP_SECONDS = 0.02
_WINDOW_SECONDS = 0.08
_MIN_HZ = 50.0
_MAX_HZ = 1200.0
_BATCH_FRAMES = 64
_MIN_RMS = 0.0001
_MIN_CONFIDENCE = 0.8


class ContourFrame(TypedDict):
    time_s: float
    frequency_hz: float | None
    confidence: float


type PitchCandidate = tuple[float, float]
type CandidateFrame = tuple[list[PitchCandidate], float | None]


def _finish_contour(result: list[ContourFrame]) -> None:
    """Break implausible joins and reject very short pitch-break fragments.

    This does not interpolate or change any measured frequency. A sustained
    large leap remains visible after a one-frame gap; a short fragment after a
    stable pitch is too ambiguous to claim as a separate voice or note.
    """
    import math  # noqa: PLC0415

    start = 0
    previous_length = 0
    previous_end_frequency: float | None = None
    while start < len(result):
        frequency = result[start]["frequency_hz"]
        if frequency is None:
            previous_length = 0
            previous_end_frequency = None
            start += 1
            continue
        end = start + 1
        last_frequency = frequency
        while end < len(result):
            next_frequency = result[end]["frequency_hz"]
            if (
                next_frequency is None
                or abs(math.log2(next_frequency / last_frequency)) > 7 / 12
            ):
                break
            last_frequency = next_frequency
            end += 1
        length = end - start
        if previous_end_frequency is not None:
            if length <= 4 and previous_length >= 3:
                for index in range(start, end):
                    result[index]["frequency_hz"] = None
            else:
                result[start]["frequency_hz"] = None
        previous_length = length
        previous_end_frequency = last_frequency
        start = end


def _resolve_candidates(
    frames: list[CandidateFrame],
    index: int,
) -> PitchCandidate | None:
    """Use nearby independent estimates to disambiguate periodicity peaks."""
    import math  # noqa: PLC0415

    candidates, selected = frames[index]
    if selected is None:
        return None
    neighbors = [
        frequency
        for offset in (-2, -1, 1, 2)
        if 0 <= index + offset < len(frames)
        for frequency in [frames[index + offset][1]]
        if frequency is not None
    ]

    # Only compare measured, confidently periodic candidates. Prefer the
    # original MPM choice on a tie, so real sustained pitch changes settle.
    def votes(frequency: float) -> int:
        return sum(abs(math.log2(other / frequency)) < 2 / 12 for other in neighbors)

    selected_votes = votes(selected)
    best = next(candidate for candidate in candidates if candidate[0] == selected)
    for candidate in candidates:
        support = votes(candidate[0])
        if support >= 2 and support > selected_votes:
            best = candidate
            selected_votes = support
    return best


def measure_vocal_contour_array(
    samples: np.ndarray, sample_rate: int
) -> list[ContourFrame]:
    """Estimate a mono waveform's periodic F0 at 20 ms source-clock intervals.

    Frames are centered on their timestamps, with zero padding at the ends.
    RMS is measured in the central hop to avoid drawing through quiet gaps.
    No note events, pitch quantization, smoothing, or gap interpolation are used.
    """
    import numpy as np  # noqa: PLC0415

    if sample_rate <= 0:
        raise ValueError("sample_rate must be positive")
    samples = np.asarray(samples)
    if samples.ndim != 1:
        raise ValueError("samples must be a mono waveform")
    if not len(samples):
        return []

    hop = max(1, round(sample_rate * _HOP_SECONDS))
    window = max(4, round(sample_rate * _WINDOW_SECONDS))
    window += window % 2
    min_lag = max(2, int(sample_rate / _MAX_HZ))
    max_lag = min(window - 2, int(sample_rate / _MIN_HZ))
    if min_lag >= max_lag:
        raise ValueError("sample_rate is too low for the vocal pitch range")
    fft_size = 1 << (2 * window - 1).bit_length()
    result: list[ContourFrame] = []
    history: list[CandidateFrame] = [([], None), ([], None)]
    resolved = 0

    def advance(entry: CandidateFrame) -> None:
        nonlocal resolved
        history.append(entry)
        if len(history) == 5:
            choice = _resolve_candidates(history, 2)
            if choice is not None:
                result[resolved]["frequency_hz"] = choice[0]
                result[resolved]["confidence"] = choice[1]
            resolved += 1
            del history[0]

    for start in range(0, len(samples), hop * _BATCH_FRAMES):
        centers = np.arange(start, min(len(samples), start + hop * _BATCH_FRAMES), hop)
        # Only the current batch is materialized, including the end padding.
        first = int(centers[0]) - window // 2
        last = int(centers[-1]) + window // 2
        segment = np.zeros(last - first, dtype=np.float64)
        source_start, source_end = max(0, first), min(len(samples), last)
        segment[source_start - first : source_end - first] = samples[
            source_start:source_end
        ]
        frames = np.lib.stride_tricks.sliding_window_view(segment, window)[::hop].copy()
        frames -= frames.mean(axis=1, keepdims=True)
        middle = frames[:, window // 2 - hop // 2 : window // 2 + (hop + 1) // 2]
        rms = np.sqrt(np.mean(middle * middle, axis=1))
        spectrum = np.fft.rfft(frames, n=fft_size, axis=1)
        correlation = np.fft.irfft(spectrum * spectrum.conj(), n=fft_size, axis=1)[
            :, : max_lag + 2
        ]
        squares = np.concatenate(
            (np.zeros((len(frames), 1)), np.cumsum(frames * frames, axis=1)), axis=1
        )
        lags = np.arange(max_lag + 2)
        denominator = (
            squares[:, window - lags] + squares[:, window, None] - squares[:, lags]
        )
        nsdf = np.divide(
            2 * correlation,
            denominator,
            out=np.zeros_like(correlation),
            where=denominator > 1e-20,
        )
        for index, center in enumerate(centers):
            curve = nsdf[index]
            candidates = (
                np.flatnonzero(
                    (curve[min_lag : max_lag + 1] > curve[min_lag - 1 : max_lag])
                    & (curve[min_lag : max_lag + 1] >= curve[min_lag + 1 : max_lag + 2])
                )
                + min_lag
            )
            frequency = None
            confidence = 0.0
            measured: list[PitchCandidate] = []
            if rms[index] >= _MIN_RMS and len(candidates):
                peak = float(np.max(curve[candidates]))
                confidence = float(np.clip(peak, 0.0, 1.0))
                for lag_value in candidates:
                    lag = int(lag_value)
                    strength = float(np.clip(curve[lag], 0.0, 1.0))
                    if strength < _MIN_CONFIDENCE or strength < peak - 0.15:
                        continue
                    left, mid, right = curve[lag - 1 : lag + 2]
                    curvature = left - 2 * mid + right
                    offset = 0.5 * (left - right) / curvature if curvature else 0.0
                    measured.append((float(sample_rate / (lag + offset)), strength))
                # MPM selects the first strong periodicity peak. The temporal
                # resolver can pick another measured peak when neighbors agree.
                for candidate_frequency, strength in measured:
                    if strength >= 0.9 * peak:
                        frequency, confidence = candidate_frequency, strength
                        break
            result.append(
                {
                    "time_s": float(center / sample_rate),
                    "frequency_hz": frequency,
                    "confidence": confidence,
                }
            )
            advance((measured, frequency))
    advance(([], None))
    advance(([], None))
    _finish_contour(result)
    return result


def measure_vocal_contour(audio: bytes) -> list[ContourFrame]:
    """Decode any FFmpeg-supported audio without retaining decoded PCM in RAM."""
    import numpy as np  # noqa: PLC0415

    with tempfile.TemporaryDirectory(prefix="vocal-contour-") as directory:
        source = Path(directory) / "source"
        decoded = Path(directory) / "mono.f32"
        source.write_bytes(audio)
        try:
            subprocess.run(
                [
                    "ffmpeg",
                    "-nostdin",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-i",
                    str(source),
                    "-map",
                    "0:a:0",
                    "-vn",
                    "-ac",
                    "1",
                    "-ar",
                    str(_SAMPLE_RATE),
                    "-f",
                    "f32le",
                    "-c:a",
                    "pcm_f32le",
                    str(decoded),
                ],
                check=True,
                capture_output=True,
            )
        except FileNotFoundError as exc:
            raise RuntimeError("Required audio tool not found: ffmpeg") from exc
        except subprocess.CalledProcessError as exc:
            detail = exc.stderr.decode(errors="replace").strip()
            raise RuntimeError(f"ffmpeg failed: {detail}") from exc
        if decoded.stat().st_size == 0:
            return []
        samples = np.memmap(decoded, dtype="<f4", mode="r")
        try:
            return measure_vocal_contour_array(samples, _SAMPLE_RATE)
        finally:
            del samples
