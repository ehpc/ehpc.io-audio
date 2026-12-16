import io
import subprocess
import time
from itertools import pairwise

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


def test_harmonic_rich_voice_rejects_brief_octave_ambiguity():
    t = np.arange(2 * RATE) / RATE
    frequency = np.full(len(t), 220.0)
    phase = 2 * np.pi * np.cumsum(frequency) / RATE
    # A changing fundamental-to-overtone ratio causes periodicity peaks at
    # both F0 and 2*F0, as occurs in vowel/consonant transitions.
    fundamental = np.full(len(t), 0.11)
    fundamental[(t >= 0.97) & (t < 1.03)] = 0.01
    audio = fundamental * np.sin(phase) + 0.3 * np.sin(2 * phase)
    points = measure_vocal_contour_array(audio, RATE)
    measured = [
        (point["time_s"], point["frequency_hz"])
        for point in points
        if 0.15 < point["time_s"] < 1.85 and point["frequency_hz"] is not None
    ]
    assert len(measured) > 70
    assert all(
        abs(cents(value, frequency[round(t_s * RATE)])) < 35 for t_s, value in measured
    )


def test_real_sustained_octave_change_remains_visible_without_vertical_join():
    audio = np.concatenate((tone(220, 0.7), tone(440, 0.7)))
    points = measure_vocal_contour_array(audio, RATE)
    low = voiced(points, 0.2, 0.6)
    high = voiced(points, 0.85, 1.25)
    assert len(low) >= 15 and len(high) >= 15
    assert abs(cents(np.median(low), 220)) < 5
    assert abs(cents(np.median(high), 440)) < 5
    for first, second in pairwise(points):
        a, b = first["frequency_hz"], second["frequency_hz"]
        assert a is None or b is None or abs(cents(a, b)) <= 700


def test_octave_transients_next_to_silence_or_noise_do_not_bridge_gap():
    rng = np.random.default_rng(28)
    audio = np.concatenate(
        (
            tone(220, 0.5),
            tone(440, 0.04),
            np.zeros(int(0.2 * RATE)),
            rng.normal(0, 0.08, int(0.2 * RATE)),
            tone(330, 0.5),
        )
    )
    points = measure_vocal_contour_array(audio, RATE)
    assert all(p["frequency_hz"] is None for p in points if 0.60 <= p["time_s"] < 0.88)
    for first, second in pairwise(points):
        a, b = first["frequency_hz"], second["frequency_hz"]
        assert a is None or b is None or abs(cents(a, b)) <= 700
