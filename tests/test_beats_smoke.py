"""Real isolated beat inference with an optional authorized local audio override."""

import os
import subprocess
from pathlib import Path

import pytest
from gpu_smoke import gpu_context
from lyrics_fixture import full_sung_song

from separator.artifact_cache import digest
from separator.beats import beat_grid_from_json

pytestmark = [pytest.mark.smoke, pytest.mark.timeout(1500)]


def test_real_beat_model(tmp_path):
    override = os.environ.get("BEAT_SMOKE_AUDIO")
    if override:
        source = Path(override)
    else:
        source = tmp_path / "beat-fixture.wav"
        subprocess.run(
            [
                "ffmpeg",
                "-nostdin",
                "-v",
                "error",
                "-i",
                "pipe:0",
                "-ss",
                "10",
                "-t",
                "12",
                "-ar",
                "22050",
                "-ac",
                "1",
                str(source),
            ],
            input=full_sung_song(),
            capture_output=True,
            check=True,
        )
    data = source.read_bytes()
    context = gpu_context(tmp_path)
    result = context.stage(
        "beat", data, source.name, {}, digest(data), beat_grid_from_json
    )
    assert result.model == "CPJKU/beat_this-final0"
    assert result.beats, "Choose an authorized rhythmic recording with detected beats"
