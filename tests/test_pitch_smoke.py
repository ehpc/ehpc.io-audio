"""Opt-in real full-song vocal transcription and word-link checks."""

import json
import os
import subprocess
import time
from collections import Counter
from dataclasses import asdict
from pathlib import Path

import pytest
from gpu_smoke import gpu_context
from lyrics_fixture import full_sung_song

from separator.artifact_cache import digest
from separator.modal_app import TIMEOUT
from separator.options import SeparationOptions
from separator.pitch import pitch_from_json
from separator.processing import run_processing

pytestmark = [pytest.mark.smoke, pytest.mark.timeout(TIMEOUT + 600)]


def test_deployed_full_singing_per_stem_words_and_fractional_transform(
    tmp_path: Path,
) -> None:
    source = full_sung_song()
    started = time.monotonic()
    source_path = tmp_path / "auld-lang-syne-full.ogg"
    source_path.write_bytes(source)
    context = gpu_context(tmp_path / "computed")
    infer = context.infer
    bass_source = []

    def capture_bass(request, key):
        result = infer(request, key)
        if request.operation == "pitch" and request.parameters == {
            "instrument": "bass"
        }:
            bass_source.append(result)
        return result

    context.infer = capture_bass
    result = run_processing(
        source_path,
        SeparationOptions(
            detect_pitch=True,
            extract_lyrics=True,
            extract_vocals=True,
            lead_backing=True,
            pitch_semitones=1.25,
            tempo_percent=125,
        ),
        tmp_path,
        context,
    )
    elapsed = time.monotonic() - started
    assert list(result.audio) == [
        "vocals",
        "lead",
        "backing",
        "drums-vocals",
        "bass-vocals",
    ]
    assert result.pitch_json is not None
    analysis = pitch_from_json(result.pitch_json)
    transcript = result.transcript
    assert transcript is not None
    evidence = os.environ.get("PITCH_EVIDENCE_DIR")
    if evidence:
        directory = Path(evidence)
        directory.mkdir(parents=True, exist_ok=True)
        (directory / "pitch.json").write_text(result.pitch_json, "utf-8")
        (directory / "transcript.json").write_text(
            json.dumps(asdict(transcript), ensure_ascii=False), "utf-8"
        )
        for label, audio in result.audio.items():
            (directory / f"{label}.mp3").write_bytes(audio.data)
        for track in analysis.tracks[:-1]:
            stem_data = result.audio[track.label].data
            key = context.key("pitch", digest(stem_data))
            raw = context.root / "inference" / f"{key}.bin"
            (directory / f"{track.label}-source-notes.json").write_bytes(
                raw.read_bytes()
            )
        (directory / "bass-source-notes.json").write_bytes(bass_source[0])
        (directory / "runtime.json").write_text(
            json.dumps(
                {
                    "elapsed_s": elapsed,
                    "source_bytes": len(source),
                    "notes": {
                        track.label: len(track.notes) for track in analysis.tracks
                    },
                    "words": len(analysis.words),
                }
            ),
            "utf-8",
        )
    assert [track.label for track in analysis.tracks] == [
        "vocals",
        "lead",
        "backing",
        "bass",
    ]
    assert all(not note.word_indices for note in analysis.tracks[-1].notes)
    assert all(
        track.contour_model is not None and track.contour
        for track in analysis.tracks[:-1]
    )
    assert len(bass_source) == 1
    assert 141 < analysis.source_duration_s < 142
    backing_path = tmp_path / "drums-vocals.mp3"
    backing_path.write_bytes(result.audio["drums-vocals"].data)
    probe = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=codec_name,sample_rate:format=duration",
            "-of",
            "json",
            str(backing_path),
        ],
        capture_output=True,
        check=True,
        text=True,
    )
    backing = json.loads(probe.stdout)
    assert backing["streams"][0]["codec_name"] == "mp3"
    assert int(backing["streams"][0]["sample_rate"]) == 48000
    # run_processing keeps source-clock audio; export applies tempo later.
    assert float(backing["format"]["duration"]) == pytest.approx(
        analysis.source_duration_s, abs=0.2
    )
    assert analysis.duration_s == pytest.approx(analysis.source_duration_s / 1.25)
    assert analysis.pitch_shift_semitones == 1.25
    assert analysis.timestamp_reference == analysis.pitch_reference == "output"
    assert analysis.word_alignment == "torchaudio/MMS_FA"
    assert all(
        note.confidence is None and note.cents is None
        for track in analysis.tracks
        for note in track.notes
    )
    associations = Counter(
        index for note in analysis.tracks[0].notes for index in note.word_indices
    )
    assert any(count > 1 for count in associations.values()), (
        "Real singing must retain word-to-many-note links"
    )
    assert transcript.timestamp_reference == "original"
    assert transcript.segments[-1].end_s > 100
    recognized = " ".join(segment.text for segment in transcript.segments).casefold()
    assert "acquaintance be forgot" in recognized
    assert "cup of kindness" in recognized
    acquaintance = next(
        word for word in analysis.words if word.text.casefold() == "acquaintance"
    )
    assert 14 < acquaintance.start_s * 1.25 < 17
    for track in analysis.tracks[:2]:
        assert any(
            note.start_s < acquaintance.end_s and note.end_s > acquaintance.start_s
            for note in track.notes
        ), f"{track.label} must detect pitch during the independently known sung word"
    assert transcript.reference is not None
    assert transcript.reference.status == "skipped"
    assert transcript.reference.original_words == transcript.words
    for original, output in zip(transcript.words, analysis.words, strict=True):
        assert output.start_s == pytest.approx(original.start_s / 1.25)
        assert output.end_s == pytest.approx(original.end_s / 1.25)
        assert output.text == original.text
    print(
        "SMOKE_PITCH_FULL_SONG "
        + json.dumps(
            {
                "elapsed_s": elapsed,
                "notes": {track.label: len(track.notes) for track in analysis.tracks},
                "words": len(analysis.words),
            }
        )
    )
