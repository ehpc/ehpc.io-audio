import io
import subprocess
import time

import numpy as np
import soundfile as sf

from separator.vocal_contour import measure_vocal_contour, measure_vocal_contour_array

RATE = 16000


def tone(frequency, duration=1.0, amplitude=0.3):
    t = np.arange(round(duration * RATE)) / RATE
    return amplitude * np.sin(2 * np.pi * frequency * t)


def voiced(points, start=0.1, end=0.9):
    return np.array(
        [
            point["frequency_hz"]
            for point in points
            if start <= point["time_s"] < end and point["frequency_hz"] is not None
        ]
    )


def cents(actual, expected):
    return 1200 * np.log2(actual / expected)


def test_distinct_detuned_tones_and_low_high_range():
    for frequency in (55, 440 * 2 ** (-25 / 1200), 440 * 2 ** (25 / 1200), 1000):
        values = voiced(measure_vocal_contour_array(tone(frequency), RATE))
        assert len(values) >= 35
        assert abs(cents(np.median(values), frequency)) < 5


def test_vibrato_and_glissando_follow_waveform():
    t = np.arange(RATE) / RATE
    expected = 200 * 2 ** ((2 * t + 0.45 * np.sin(2 * np.pi * 5 * t)) / 12)
    phase = 2 * np.pi * np.cumsum(expected) / RATE
    points = measure_vocal_contour_array(0.3 * np.sin(phase), RATE)
    errors = []
    measured = []
    for point in points:
        if 0.1 < point["time_s"] < 0.9 and point["frequency_hz"] is not None:
            measured.append(point["frequency_hz"])
            errors.append(
                abs(
                    cents(
                        point["frequency_hz"], expected[round(point["time_s"] * RATE)]
                    )
                )
            )
    assert len(measured) > 35
    assert np.percentile(errors, 90) < 20
    assert max(measured) - min(measured) > 15


def test_silence_noise_gap_dc_and_gain():
    rng = np.random.default_rng(7)
    audio = np.concatenate(
        [
            tone(220, 0.5),
            np.zeros(RATE // 4),
            rng.normal(0, 0.1, RATE // 4),
            tone(220, 0.5),
        ]
    )
    points = measure_vocal_contour_array(audio, RATE)
    gap = [p for p in points if 0.56 <= p["time_s"] < 0.95]
    assert all(p["frequency_hz"] is None for p in gap)
    for scale in (0.01, 1):
        values = voiced(
            measure_vocal_contour_array(tone(220, amplitude=scale) + 0.3, RATE)
        )
        assert len(values) >= 35
        assert abs(cents(np.median(values), 220)) < 5
    assert all(0 <= p["confidence"] <= 1 for p in points)


def test_timestamps_and_short_input():
    for samples in (np.zeros(1), tone(180, 0.237)):
        points = measure_vocal_contour_array(samples, RATE)
        times = [p["time_s"] for p in points]
        assert times[0] == 0
        assert times[-1] < len(samples) / RATE
        assert np.allclose(np.diff(times), 0.02)


def test_real_compressed_audio_decode():
    source = io.BytesIO()
    sf.write(source, tone(311.2), RATE, format="WAV")
    mp3 = subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            "pipe:0",
            "-f",
            "mp3",
            "pipe:1",
        ],
        input=source.getvalue(),
        capture_output=True,
        check=True,
    ).stdout
    points = measure_vocal_contour(mp3)
    values = voiced(points, 0.15, 0.85)
    assert len(values) >= 30
    assert abs(cents(np.median(values), 311.2)) < 5
    # MP3 framing/priming can add a short decoder-dependent tail.
    assert 0.98 <= points[-1]["time_s"] <= 1.1


def test_small_signal_finishes_promptly():
    start = time.monotonic()
    points = measure_vocal_contour_array(tone(220, 3), RATE)
    assert len(points) == 150
    assert time.monotonic() - start < 5
