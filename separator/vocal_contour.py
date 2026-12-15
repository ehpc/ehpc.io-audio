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
CONTOUR_VERSION = "1"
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
            if rms[index] >= _MIN_RMS and len(candidates):
                peak = float(np.max(curve[candidates]))
                # MPM: choose the earliest strong peak, avoiding subharmonics.
                lag = int(
                    candidates[np.flatnonzero(curve[candidates] >= 0.9 * peak)[0]]
                )
                confidence = float(np.clip(curve[lag], 0.0, 1.0))
                if confidence >= _MIN_CONFIDENCE:
                    left, mid, right = curve[lag - 1 : lag + 2]
                    curvature = left - 2 * mid + right
                    offset = 0.5 * (left - right) / curvature if curvature else 0.0
                    frequency = float(sample_rate / (lag + offset))
            result.append(
                {
                    "time_s": float(center / sample_rate),
                    "frequency_hz": frequency,
                    "confidence": confidence,
                }
            )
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
