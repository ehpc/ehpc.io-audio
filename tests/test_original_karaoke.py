import pytest
from fastapi.testclient import TestClient

from backend import config, db
from separator.lyrics import Transcript, TranscriptSegment, TranscriptWord
from separator.pitch import (
    PitchAnalysis,
    PitchNote,
    PitchTrack,
    pitch_to_json,
    restore_source_analysis,
    transform_analysis,
)


def source_analysis() -> PitchAnalysis:
    return PitchAnalysis(
        12,
        12,
        [
            PitchTrack(
                "lead",
                [
                    PitchNote(
                        2, 4, 60.1, 440 * 2 ** ((60.1 - 69) / 12), 0.8, word_indices=[0]
                    )
                ],
            ),
            PitchTrack(
                "backing",
                [
                    PitchNote(
                        3, 5, 67, 440 * 2 ** ((67 - 69) / 12), None, word_indices=[0]
                    )
                ],
            ),
        ],
        words=[TranscriptWord(2, 5, "sing")],
        word_alignment="fixture",
    )


@pytest.mark.parametrize("pitch,tempo", [(-3, 100), (-2.5, 125), (4.25, 80)])
def test_restoring_source_keeps_notes_words_and_polyphony(
    pitch: float, tempo: float
) -> None:
    source = source_analysis()
    shifted = transform_analysis(
        source, pitch, tempo, source.words, source.word_alignment
    )
    saved = pitch_to_json(shifted)
    restored = restore_source_analysis(shifted)
    assert restored.duration_s == source.duration_s
    assert restored.pitch_shift_semitones == 0
    assert restored.tempo_percent == 100
    assert restored.words == source.words
    assert restored.word_alignment == source.word_alignment
    for actual, expected in zip(restored.tracks, source.tracks, strict=True):
        assert actual.label == expected.label
        for note, original in zip(actual.notes, expected.notes, strict=True):
            assert note.start_s == pytest.approx(original.start_s)
            assert note.end_s == pytest.approx(original.end_s)
            assert note.midi == pytest.approx(original.midi)
            assert note.frequency_hz == pytest.approx(original.frequency_hz)
            assert (note.note, note.cents, note.confidence, note.word_indices) == (
                original.note,
                original.cents,
                original.confidence,
                original.word_indices,
            )
    assert pitch_to_json(shifted) == saved
    assert restore_source_analysis(source) is source


def test_original_karaoke_is_read_only_owner_scoped_and_uses_source_timing(
    client: TestClient, other_client: TestClient
) -> None:
    submitted = client.post(
        "/api/jobs",
        files={"file": ("song.wav", b"source", "audio/wav")},
        data={
            "detect_pitch": "true",
            "pitch_semitones": "-2.5",
            "tempo_percent": "125",
        },
    )
    assert submitted.status_code == 200
    work_id = submitted.json()["work_id"]
    url = f"/api/jobs/{work_id}"
    assert client.get(f"{url}?original=true").status_code == 404
    source = source_analysis()
    shifted = transform_analysis(source, -2.5, 125, source.words, source.word_alignment)
    transcript = Transcript(
        segments=[TranscriptSegment(2, 5, "sing")], words=source.words
    )
    db.mark_done(work_id, [], transcript=transcript, pitch_json=pitch_to_json(shifted))
    directory = config.RESULTS_DIR / str(work_id)
    directory.mkdir(parents=True, exist_ok=True)
    (directory / ".pitch-vocals.mp3").write_bytes(b"shifted guide")
    before = client.get(url).json()
    original = client.get(f"{url}?original=true")
    assert original.status_code == 200
    payload = original.json()
    assert payload["options"]["pitch_semitones"] == 0
    assert payload["options"]["tempo_percent"] == 100
    assert payload["pitch"]["duration_s"] == 12
    assert payload["pitch"]["tracks"][0]["notes"][0]["midi"] == pytest.approx(60.1)
    assert payload["pitch"]["tracks"][0]["notes"][0]["start_s"] == 2
    assert payload["pitch"]["words"][0]["start_s"] == 2
    assert payload["pitch"]["words"][0]["end_s"] == 5
    assert payload["transcript"] == before["transcript"]
    assert payload["lyric_pitch_lines"][0]["start_s"] == 2
    assert payload["lyric_pitch_lines"][0]["end_s"] == 5
    assert payload["manifest"] == []
    assert payload["has_pitch_vocals"] is False
    assert before["has_pitch_vocals"] is True
    assert payload["result_revision"] == before["result_revision"]
    assert client.get(url).json() == before
    stored = db.get_job(work_id)
    assert stored is not None
    assert stored.pitch_json == pitch_to_json(shifted)
    assert client.get(f"/api/jobs/{work_id}/original").content == b"source"
    assert other_client.get(f"{url}?original=true").status_code == 404
    assert client.get("/api/jobs/999999?original=true").status_code == 404
