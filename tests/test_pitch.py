import asyncio
import json
import shutil
import zipfile
from pathlib import Path

import pytest
from audio_samples import mp3_measurements, tone_wav
from fastapi.testclient import TestClient
from inference_fixture import StemSignal, cpu_inference, fixture_manifest

from backend import config, db, inference, modal_client, queue
from backend.routes import results as results_route
from separator import stems
from separator.artifact_cache import digest
from separator.detect_pitch import _source_notes
from separator.lyrics import TranscriptWord
from separator.options import MixSpec, SeparationOptions
from separator.pitch import (
    PitchAnalysis,
    PitchContourPoint,
    PitchNote,
    PitchTrack,
    assemble_pitch_prediction,
    note_name,
    pitch_from_json,
    pitch_to_json,
    respell_analysis,
    restore_source_analysis,
    transform_analysis,
)
from separator.processing import ProcessingContext, ProcessingResult, asdict_output

_NATIVE_TRANSFORM = all(
    shutil.which(tool) is not None for tool in ("ffmpeg", "rubberband")
)


@pytest.mark.parametrize(
    ("midi", "key", "expected"),
    [
        (70, "Bb minor", "Bb4"),
        (61, "Bb minor", "Db4"),
        (63, "Bb minor", "Eb4"),
        (66, "Bb minor", "Gb4"),
        (68, "Bb minor", "Ab4"),
        (65, "F# major", "E#4"),
        (60, "C# major", "B#3"),
        (59, "Cb major", "Cb4"),
        (64, "Cb major", "Fb4"),
        (61, None, "C#4"),
        (61, "B♭ minor", "Db4"),
    ],
)
def test_key_aware_note_spelling(midi, key, expected):
    assert note_name(midi, key) == expected


def test_display_projection_preserves_acoustics_and_bass_associations():
    source = PitchAnalysis(
        3,
        3,
        [
            PitchTrack("vocals", [PitchNote(1, 2, 60.75, 277, 0.8)]),
            PitchTrack("bass", [PitchNote(1, 2, 36.75, 69, 0.7)]),
        ],
    )
    transformed = transform_analysis(source, 0, 100, [TranscriptWord(1, 2, "word")])
    assert transformed.tracks[0].notes[0].word_indices == [0]
    assert transformed.tracks[1].notes[0].word_indices == []
    saved = pitch_to_json(transformed)
    projected = respell_analysis(transformed, "Bb minor")
    before, after = transformed.tracks[0].notes[0], projected.tracks[0].notes[0]
    assert before.note == "C#4" and after.note == "Db4"
    assert (
        after.midi,
        after.frequency_hz,
        after.confidence,
        after.cents,
        after.start_s,
        after.end_s,
    ) == (
        before.midi,
        before.frequency_hz,
        before.confidence,
        before.cents,
        before.start_s,
        before.end_s,
    )
    assert pitch_to_json(transformed) == saved


def test_contour_json_and_fractional_transform_round_trip():
    points = [
        PitchContourPoint(0.0137123, 217.3847, 0.93),
        PitchContourPoint(0.0349456, None, 0.17),
        PitchContourPoint(0.0561789, 221.3481, 0.81),
    ]
    track = PitchTrack("vocals", [], points, "measured-fixture")
    source = PitchAnalysis(2, 2, [track])
    assert pitch_from_json(pitch_to_json(source)) == source
    shifted = transform_analysis(source, 1.375, 117.5)
    result = shifted.tracks[0]
    ratio = 2 ** (1.375 / 12)
    assert result.contour_model == "measured-fixture"
    for original, projected in zip(points, result.contour, strict=True):
        assert projected.time_s == pytest.approx(original.time_s / 1.175)
        assert projected.frequency_hz == (
            pytest.approx(original.frequency_hz * ratio)
            if original.frequency_hz is not None
            else None
        )
        assert projected.confidence == original.confidence
    restored = restore_source_analysis(pitch_from_json(pitch_to_json(shifted)))
    for original, point in zip(points, restored.tracks[0].contour, strict=True):
        assert point.time_s == pytest.approx(original.time_s)
        assert point.frequency_hz == (
            pytest.approx(original.frequency_hz)
            if original.frequency_hz is not None
            else None
        )
        assert point.confidence == original.confidence
    assert respell_analysis(shifted, "Bb minor").tracks[0].contour == result.contour


def test_historical_pitch_tracks_without_contours_load():
    source = PitchAnalysis(2, 2, [PitchTrack("vocals", [])])
    payload = json.loads(pitch_to_json(source))
    del payload["tracks"][0]["contour"]
    del payload["tracks"][0]["contour_model"]
    assert pitch_from_json(json.dumps(payload)).tracks[0] == source.tracks[0]


def test_polyphonic_events_keep_nested_octaves_and_source_clock():
    payload = json.dumps(
        {
            "duration_s": 12,
            "notes": [
                {"start_s": 4.9, "end_s": 7.5, "midi": 60},
                {"start_s": 5.1, "end_s": 5.5, "midi": 72},
                {"start_s": 5.1, "end_s": 6.2, "midi": 67},
            ],
        }
    ).encode()
    source = assemble_pitch_prediction(payload, "lead")
    assert source.version == 2
    result = transform_analysis(source, 1.25, 125, [TranscriptWord(5, 6, "sing")])
    notes = result.tracks[0].notes
    assert result.tracks[0].label == "lead"
    assert [(n.note, n.start_s, n.end_s) for n in notes] == [
        ("C#4", pytest.approx(3.92), 6.0),
        ("C#5", pytest.approx(4.08), 4.4),
        ("G#4", pytest.approx(4.08), pytest.approx(4.96)),
    ]
    assert all(
        n.word_indices == [0] and n.confidence is None and n.cents is None
        for n in notes
    )
    assert notes[0].frequency_hz == pytest.approx(440 * 2 ** ((61.25 - 69) / 12))
    assert result.version == 2
    assert pitch_from_json(pitch_to_json(result)) == result


def test_historical_version_one_pitch_round_trips_without_reinterpretation():
    legacy = PitchAnalysis(
        4,
        4,
        [PitchTrack("vocals", [PitchNote(1, 2, 69.2, 445.1, 0.8)])],
        model="historical/model",
        version=1,
    )
    loaded = pitch_from_json(pitch_to_json(legacy))
    assert loaded.version == 1 and loaded.model == "historical/model"
    assert loaded.tracks[0].notes[0].cents == 20
    assert transform_analysis(loaded, 0, 100).version == 1


def test_completed_voice_events_preserve_cross_chunk_overlap_and_audio_end():
    events = [
        (5.0, 5.4, 72, "voice"),
        (4.8, 7.2, 60, "voice"),
        (5.0, 6.4, 67, "voice"),
        (9.8, 10.3, 69, "voice"),
        (10.1, 10.2, 65, "voice"),
    ]
    notes = _source_notes(events, 10)
    source = assemble_pitch_prediction(
        json.dumps({"duration_s": 10, "notes": notes}).encode()
    )
    assert [(n.note, n.start_s, n.end_s) for n in source.tracks[0].notes] == [
        ("C4", 4.8, 7.2),
        ("C5", 5.0, 5.4),
        ("G4", 5.0, 6.4),
        ("A4", 9.8, 10),
    ]
    with pytest.raises(ValueError, match="unexpected instrument"):
        _source_notes([(1, 2, 60, "piano")], 10)


def test_bass_groups_preserve_completed_notes_and_reject_voice():
    groups = ("acoustic_bass", "electric_bass")
    assert _source_notes(
        [(0.2, 0.8, 40, "electric_bass"), (0.7, 2.5, 36, "acoustic_bass")],
        2,
        groups,
    ) == [
        {"start_s": 0.2, "end_s": 0.8, "midi": 40},
        {"start_s": 0.7, "end_s": 2, "midi": 36},
    ]
    with pytest.raises(ValueError, match="unexpected instrument"):
        _source_notes([(0.2, 0.8, 40, "voice")], 2, groups)


def test_fractional_transposition_tempo_and_melisma_preserve_measured_information() -> (
    None
):
    source = PitchAnalysis(
        8,
        8,
        [
            PitchTrack(
                "lead",
                [
                    PitchNote(2, 3, 60.1, 440 * 2 ** ((60.1 - 69) / 12), 0.8),
                    PitchNote(3, 4, 62.1, 440 * 2 ** ((62.1 - 69) / 12), 0.7),
                    PitchNote(6, 7, 64, 329.6276, 0.9),
                ],
            )
        ],
    )
    words = [
        TranscriptWord(2, 4.1, "world", 0.95),
        TranscriptWord(5, 5.5, "no-overlap", 0.8),
    ]
    result = transform_analysis(source, 1.25, 125, words)
    assert result.timestamp_reference == result.pitch_reference == "output"
    assert result.source_duration_s == 8
    assert result.duration_s == 6.4
    first, second, third = result.tracks[0].notes
    assert first.start_s == 1.6
    assert first.end_s == 2.4
    assert first.midi == pytest.approx(61.35)
    assert first.note == "C#4"
    assert first.cents == 35
    assert first.frequency_hz / source.tracks[0].notes[0].frequency_hz == pytest.approx(
        2 ** (1.25 / 12)
    )
    assert first.word_indices == second.word_indices == [0]
    assert third.word_indices == []
    assert result.words[0].end_s == pytest.approx(3.28)
    assert words[0].end_s == 4.1
    assert source.tracks[0].notes[0].midi == 60.1
    assert pitch_from_json(pitch_to_json(result)) == result


@pytest.mark.parametrize(
    "options,expected",
    [
        (SeparationOptions(), []),
        (SeparationOptions(detect_pitch=True), ["vocals"]),
        (SeparationOptions(detect_pitch=True, extract_instruments=True), ["vocals"]),
        (
            SeparationOptions(
                detect_pitch=True,
                mixes=(
                    MixSpec(
                        "mix-female", "Female + Instruments", ("female", "instruments")
                    ),
                ),
            ),
            ["vocals"],
        ),
        (
            SeparationOptions(detect_pitch=True, lead_backing=True, dereverb=True),
            ["lead", "lead-dry", "backing", "backing-dry"],
        ),
        (
            SeparationOptions(detect_pitch=True, genders=True, extract_vocals=True),
            ["vocals", "vocals-male", "vocals-female"],
        ),
    ],
)
def test_pitch_targets_every_requested_vocal_stem_not_instrumental_mixes(
    options: SeparationOptions, expected: list[str]
) -> None:
    assert options.pitch_labels == expected


def test_pitch_lifecycle_download_history_retry_and_session_isolation(
    client: TestClient, other_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    analysis = PitchAnalysis(
        5, 5, [PitchTrack("vocals", [PitchNote(1, 2, 69, 440, 0.9)])]
    )
    encoded = pitch_to_json(analysis)
    response = client.post(
        "/api/jobs",
        files={"file": ("歌声.wav", b"source", "audio/wav")},
        data={"detect_pitch": "true"},
    )
    job_id = response.json()["work_id"]
    monkeypatch.setattr(queue, "detect_key", lambda *args: None)
    monkeypatch.setattr(
        queue, "process_source", lambda *args: ProcessingResult({}, pitch_json=encoded)
    )
    job = db.get_job(job_id)
    assert job is not None
    asyncio.run(queue._run_job(job))
    payload = client.get(f"/api/jobs/{job_id}").json()
    assert payload["status"] == "done", payload["error_message"]
    assert payload["manifest"] == []
    assert payload["transcript"] is None
    assert payload["pitch"] == json.loads(encoded)
    download = client.get(f"/api/jobs/{job_id}/pitch")
    assert download.json() == payload["pitch"]
    assert "application/json" in download.headers["content-type"]
    assert "pitch.json" in download.headers["content-disposition"]
    db.init_db()
    assert client.get(f"/api/jobs/{job_id}").json()["pitch"] == payload["pitch"]
    assert (
        json.loads(
            client.get(f"/api/jobs/{job_id}/events").text.removeprefix("data: ")
        )["pitch"]
        == payload["pitch"]
    )
    assert other_client.get(f"/api/jobs/{job_id}/pitch").status_code == 404
    assert other_client.get(f"/api/jobs/{job_id}").status_code == 404
    assert client.get(f"/api/jobs/{job_id}/results/vocals").status_code == 404
    retry = client.post(f"/api/jobs/{job_id}/retry")
    assert retry.status_code == 200
    retry_work_id = retry.json()["work_id"]
    assert (
        client.get(f"/api/jobs/{retry_work_id}").json()["options"]["detect_pitch"]
        is True
    )


@pytest.mark.skipif(not _NATIVE_TRANSFORM, reason="FFmpeg and Rubber Band required")
def test_pitch_only_job_serves_its_private_vocal_reference_to_its_owner(
    client: TestClient, other_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    analysis = PitchAnalysis(
        2, 2, [PitchTrack("vocals", [PitchNote(0.2, 0.8, 69, 440, 0.9)])]
    )
    encoded = pitch_to_json(analysis)
    source_bytes = tone_wav((440,), duration_s=2)
    private_audio = source_bytes
    response = client.post(
        "/api/jobs",
        files={"file": ("song.wav", source_bytes, "audio/wav")},
        data={
            "detect_pitch": "true",
            "pitch_semitones": "12",
            "tempo_percent": "125",
        },
    )
    job_id = response.json()["work_id"]
    monkeypatch.setattr(queue, "detect_key", lambda *args: None)
    monkeypatch.setattr(
        queue,
        "process_source",
        lambda *args: ProcessingResult(
            {}, pitch_json=encoded, pitch_vocals=private_audio
        ),
    )
    job = db.get_job(job_id)
    assert job is not None
    asyncio.run(queue._run_job(job))

    payload = client.get(f"/api/jobs/{job_id}").json()
    assert payload["status"] == "done"
    assert [entry["label"] for entry in payload["manifest"]] == ["song"]
    assert payload["has_pitch_vocals"] is True
    assert client.get(f"/api/jobs/{job_id}/results/vocals").status_code == 404
    reference = client.get(f"/api/jobs/{job_id}/pitch-reference/vocals")
    assert reference.status_code == 200
    duration, frequency = mp3_measurements(reference.content)
    assert duration == pytest.approx(2 / 1.25, abs=0.12)
    assert frequency == pytest.approx(880, rel=0.02)
    assert reference.headers["content-type"].startswith("audio/")
    assert (
        other_client.get(f"/api/jobs/{job_id}/pitch-reference/vocals").status_code
        == 404
    )


@pytest.mark.skipif(not _NATIVE_TRANSFORM, reason="FFmpeg and Rubber Band required")
def test_legacy_pitch_vocal_recovery_reuses_only_an_exact_cached_stem(
    client: TestClient,
    other_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    analysis = PitchAnalysis(
        2, 2, [PitchTrack("vocals", [PitchNote(0.2, 0.8, 69, 440, 0.9)])]
    )
    encoded = pitch_to_json(analysis)
    source_bytes = tone_wav((440,), duration_s=2)

    def submit_legacy_pitch_job() -> int:
        response = client.post(
            "/api/jobs",
            files={"file": ("song.wav", source_bytes, "audio/wav")},
            data={
                "detect_pitch": "true",
                "pitch_semitones": "12",
                "tempo_percent": "125",
            },
        )
        job_id = response.json()["work_id"]
        job = db.get_job(job_id)
        assert job is not None
        asyncio.run(queue._run_job(job))
        return job_id

    monkeypatch.setattr(queue, "detect_key", lambda *args: None)
    processing_calls = 0

    def process_pitch(*args: object) -> ProcessingResult:
        nonlocal processing_calls
        processing_calls += 1
        return ProcessingResult({}, pitch_json=encoded)

    def forbidden_inference(*args: object, **kwargs: object) -> None:
        raise AssertionError("Vocal recovery must not dispatch model inference")

    monkeypatch.setattr(queue, "process_source", process_pitch)
    monkeypatch.setattr(modal_client, "spawn", forbidden_inference)
    job_id = submit_legacy_pitch_job()
    assert processing_calls == 1
    assert client.get(f"/api/jobs/{job_id}").json()["has_pitch_vocals"] is False

    producer_root = tmp_path / "cpu-producer"
    manifest = fixture_manifest(producer_root)
    monkeypatch.setattr(
        config, "PRODUCER_MANIFEST", producer_root / "fixture-manifest.json"
    )
    artifact_root = config.DATA_DIR / "artifacts"
    cache_calls: list[bytes] = []

    def exact_cached_vocals(source: bytes) -> bytes | None:
        cache_calls.append(source)
        return inference.recover_vocals(source)

    monkeypatch.setattr(results_route, "recover_vocals", exact_cached_vocals)
    assert client.post(f"/api/jobs/{job_id}/pitch-reference/vocals").status_code == 404
    assert client.get(f"/api/jobs/{job_id}").json()["has_pitch_vocals"] is False
    assert cache_calls == [source_bytes]

    producer_calls = 0

    def produce(request, key):
        nonlocal producer_calls
        producer_calls += 1
        return cpu_inference(request, key, root=producer_root)

    source = tmp_path / "source.wav"
    source.write_bytes(source_bytes)
    context = ProcessingContext(artifact_root, manifest, produce)
    context.separate(source, stems.VOCALS_STEM, tmp_path / "separated")
    assert producer_calls == 1

    recovered = client.post(f"/api/jobs/{job_id}/pitch-reference/vocals")
    assert recovered.status_code == 204
    assert cache_calls == [source_bytes, source_bytes]
    assert producer_calls == 1
    assert processing_calls == 1
    payload = client.get(f"/api/jobs/{job_id}").json()
    assert payload["has_pitch_vocals"] is True
    assert [entry["label"] for entry in payload["manifest"]] == ["song"]
    assert client.get(f"/api/jobs/{job_id}/results/vocals").status_code == 404
    reference = client.get(f"/api/jobs/{job_id}/pitch-reference/vocals")
    assert reference.status_code == 200
    duration, frequency = mp3_measurements(reference.content)
    assert duration == pytest.approx(2 / 1.25, abs=0.12)
    assert frequency == pytest.approx(880, rel=0.02)
    assert client.post(f"/api/jobs/{job_id}/pitch-reference/vocals").status_code == 204
    assert cache_calls == [source_bytes, source_bytes]
    assert producer_calls == 1
    assert processing_calls == 1

    # A genuinely different configured CPU producer must not reuse old vocals.
    fixture_manifest(producer_root, signals={"vocals": StemSignal(660, 2)})
    changed_model_job_id = submit_legacy_pitch_job()
    assert processing_calls == 2
    assert (
        client.post(
            f"/api/jobs/{changed_model_job_id}/pitch-reference/vocals"
        ).status_code
        == 404
    )
    assert (
        client.get(f"/api/jobs/{changed_model_job_id}").json()["has_pitch_vocals"]
        is False
    )
    assert cache_calls == [source_bytes, source_bytes, source_bytes]
    assert processing_calls == 2
    assert producer_calls == 1
    assert (
        other_client.post(f"/api/jobs/{job_id}/pitch-reference/vocals").status_code
        == 404
    )
    assert (
        other_client.get(f"/api/jobs/{job_id}/pitch-reference/vocals").status_code
        == 404
    )


@pytest.mark.parametrize("archive_kind", ["corrupt", "missing-vocals"])
def test_unreadable_cached_vocal_archives_return_http_unavailable(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    archive_kind: str,
) -> None:
    analysis = PitchAnalysis(
        5, 5, [PitchTrack("vocals", [PitchNote(1, 2, 69, 440, 0.9)])]
    )
    encoded = pitch_to_json(analysis)
    source_bytes = b"original-upload-for-cache-key"
    response = client.post(
        "/api/jobs",
        files={"file": ("song.wav", source_bytes, "audio/wav")},
        data={"detect_pitch": "true"},
    )
    job_id = response.json()["work_id"]
    monkeypatch.setattr(queue, "detect_key", lambda *args: None)
    monkeypatch.setattr(
        queue, "process_source", lambda *args: ProcessingResult({}, pitch_json=encoded)
    )
    job = db.get_job(job_id)
    assert job is not None
    asyncio.run(queue._run_job(job))

    producer_root = tmp_path / "cpu-producer"
    manifest = fixture_manifest(producer_root)
    monkeypatch.setattr(
        config, "PRODUCER_MANIFEST", producer_root / "fixture-manifest.json"
    )

    def forbidden_inference(*args: object, **kwargs: object) -> bytes:
        raise AssertionError("Invalid cached vocals must not trigger model inference")

    monkeypatch.setattr(modal_client, "spawn", forbidden_inference)
    artifact_root = config.DATA_DIR / "artifacts"
    context = ProcessingContext(artifact_root, manifest, forbidden_inference)
    parameters = {
        "model": stems.VOCALS_STEM.model,
        "outputs": [asdict_output(output) for output in stems.VOCALS_STEM.outputs],
    }
    cache_id = context.key(
        "separation", [digest(source_bytes), parameters], stems.VOCALS_STEM.model
    )
    archive_path = artifact_root / "inference" / f"{cache_id}.bin"
    archive_path.parent.mkdir(parents=True, exist_ok=True)
    if archive_kind == "corrupt":
        archive_path.write_bytes(b"not a ZIP archive")
    else:
        with zipfile.ZipFile(archive_path, "w") as archive:
            archive.writestr("other-output", b"not vocal audio")

    recovery = client.post(f"/api/jobs/{job_id}/pitch-reference/vocals")
    assert recovery.status_code == 503
    assert client.get(f"/api/jobs/{job_id}").json()["has_pitch_vocals"] is False


def test_missing_analysis_fails_instead_of_fake_success(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    job_id = client.post(
        "/api/jobs", data={"url": "https://example.org/song", "detect_pitch": "true"}
    ).json()["work_id"]
    monkeypatch.setattr(
        queue, "_load_source_bytes", lambda *args: (b"source", "song.mp3")
    )
    monkeypatch.setattr(queue, "detect_key", lambda *args: None)
    monkeypatch.setattr(queue, "process_source", lambda *args: ProcessingResult({}))
    job = db.get_job(job_id)
    assert job is not None
    asyncio.run(queue._run_job(job))
    result = client.get(f"/api/jobs/{job_id}").json()
    assert result["status"] == "failed"
    assert result["error_message"] == "Pitch detection returned no analysis"
    assert result["pitch"] is None
    assert client.get(f"/api/jobs/{job_id}/pitch").status_code == 404
