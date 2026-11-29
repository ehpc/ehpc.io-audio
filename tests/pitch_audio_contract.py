"""Run inside the pinned pitch image; no model weights or GPU are required."""

import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf

from separator.detect_pitch import SAMPLE_RATE, _load_pitch_audio


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="pitch-audio-contract-") as directory:
        root = Path(directory)
        samples = np.arange(SAMPLE_RATE, dtype=np.float64)
        tone = (0.4 * np.sin(2 * np.pi * 220 * samples / SAMPLE_RATE)).astype("float32")
        paths = [root / name for name in ("mono.wav", "dual.wav", "unequal.wav")]
        sf.write(paths[0], tone, SAMPLE_RATE, subtype="FLOAT")
        sf.write(paths[1], np.column_stack((tone, tone)), SAMPLE_RATE, subtype="FLOAT")
        sf.write(
            paths[2], np.column_stack((tone, tone * 0.25)), SAMPLE_RATE, subtype="FLOAT"
        )
        mono, mono_duration = _load_pitch_audio(paths[0])
        dual, dual_duration = _load_pitch_audio(paths[1])
        unequal, unequal_duration = _load_pitch_audio(paths[2])
        for duration in (mono_duration, dual_duration, unequal_duration):
            assert duration == 1.0
        np.testing.assert_allclose(mono.numpy().squeeze(), tone, atol=1e-7)
        np.testing.assert_allclose(dual.numpy(), mono.numpy(), atol=1e-7)
        np.testing.assert_allclose(unequal.numpy().squeeze(), tone * 0.625, atol=1e-7)

        high_rate = 32000
        high_samples = np.arange(int(high_rate * 1.2), dtype=np.float64)
        high_tone = (0.4 * np.sin(2 * np.pi * 220 * high_samples / high_rate)).astype(
            "float32"
        )
        source = root / "resampled.wav"
        sf.write(
            source, np.column_stack((high_tone, high_tone)), high_rate, subtype="FLOAT"
        )
        resampled, duration = _load_pitch_audio(source)
        assert resampled.shape == (1, 19200)
        assert duration == 1.2
        expected = 0.4 * np.sin(2 * np.pi * 220 * np.arange(19200) / SAMPLE_RATE)
        actual = resampled.numpy().squeeze()
        assert np.corrcoef(actual[100:-100], expected[100:-100])[0, 1] > 0.99999
        assert (
            abs(
                np.sqrt(np.mean(actual[100:-100] ** 2))
                - np.sqrt(np.mean(expected[100:-100] ** 2))
            )
            < 0.001
        )
    print(
        "Pitch audio contract passed: mono, dual-mono, unequal channels, "
        "gain and 16 kHz clock"
    )


if __name__ == "__main__":
    main()
