import json

import pytest

from separator.beats import Beat, BeatGrid, beat_grid_from_json
from separator.pitch import (
    PitchAnalysis,
    PitchTrack,
    pitch_from_json,
    pitch_to_json,
    restore_source_analysis,
    transform_analysis,
)


def test_beat_clock_round_trip_and_legacy_payload():
    grid = BeatGrid("fixture", (Beat(0.5, True, 0.8), Beat(1.5, False, None)))
    source = PitchAnalysis(4, 4, [PitchTrack("vocals", [])], beat_grid=grid)
    output = transform_analysis(source, 3, 125)
    assert output.beat_grid is not None
    assert [b.time_s for b in output.beat_grid.beats] == [0.4, 1.2]
    assert pitch_from_json(pitch_to_json(output)) == output
    assert restore_source_analysis(output) == source
    legacy = json.loads(pitch_to_json(source))
    del legacy["beat_grid"]
    assert pitch_from_json(json.dumps(legacy)).beat_grid is None


@pytest.mark.parametrize(
    "events",
    [
        [{"time_s": float("nan"), "is_downbeat": False, "confidence": None}],
        [{"time_s": -1, "is_downbeat": False, "confidence": None}],
        [{"time_s": 1, "is_downbeat": 1, "confidence": None}],
        [{"time_s": 1, "is_downbeat": False, "confidence": 1.1}],
        [{"time_s": 1, "is_downbeat": False, "confidence": None}] * 2,
    ],
)
def test_malformed_beats_rejected(events):
    with pytest.raises(ValueError):
        beat_grid_from_json(json.dumps({"model": "fixture", "beats": events}))


def test_beats_outside_pitch_clock_rejected():
    grid = BeatGrid("fixture", (Beat(2.1, False, 0.9),))
    with pytest.raises(ValueError):
        PitchAnalysis(2, 2, [], beat_grid=grid)
