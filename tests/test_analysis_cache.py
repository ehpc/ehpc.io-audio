"""Source-clock cache dependencies exercised through finite CPU inference."""

import io
import json
import wave
from array import array
from collections import Counter
from dataclasses import asdict, replace

import pytest
from audio_samples import mp3_measurements, tone_wav
from inference_fixture import StemSignal, cpu_inference, fixture_manifest

from separator import processing
from separator.artifact_cache import cache_key, digest
from separator.inference import InferenceRequest
from separator.lyrics import (
    RecognitionChunk,
    Transcript,
    TranscriptWord,
    recognition_transcript,
)
from separator.lyrics_reference import ReferenceReview
from separator.options import MixSpec, SeparationOptions
from separator.pitch import pitch_from_json
from separator.producer_manifest import save_manifest
from separator.stems import INSTRUMENTS_STEM, VOCALS_STEM


def test_legacy_audio_requires_its_actual_native_producer_identity(tmp_path):
    """An inspection on another runtime must not replace artifact provenance."""
    source = tmp_path / "source.wav"
    source_bytes = tone_wav((220,), 2.4)
    source.write_bytes(source_bytes)
    producer = tmp_path / "producer"
    runtime = fixture_manifest(producer, signals={"vocals": StemSignal(330, 2.4)})
    request = InferenceRequest(
        "separation",
        source_bytes,
        source.name,
        runtime.digest_for("separation", VOCALS_STEM.model),
        {
            "model": VOCALS_STEM.model,
            "outputs": [
                {"label": output.label, "keep_pattern": output.keep_pattern}
                for output in VOCALS_STEM.outputs
            ],
        },
    )
    # Execute the real CPU fixture producer once. Its configuration, provider
    # source and native FFmpeg fingerprint are recorded, not invented GPU output.
    archive = cpu_inference(request, request.fingerprint(), root=producer)
    native = runtime.separator
    old_key = cache_key(
        runtime.versions["STEM"],
        native.packages["audio-separator"],
        {
            name: native.packages[name]
            for name in ("torch", "onnxruntime-gpu", "librosa")
        },
        native.ffmpeg,
        VOCALS_STEM.model,
        VOCALS_STEM.outputs,
        digest(source_bytes),
        runtime.models[VOCALS_STEM.model],
    )
    root = tmp_path / "cache"
    old_path = root / "stems" / "versioned" / "outputs" / f"{old_key}.bin"
    old_path.parent.mkdir(parents=True)
    old_path.write_bytes(archive)
    save_manifest(root / "legacy-producer-manifest.json", runtime)
    inspection = replace(
        runtime,
        separator=replace(
            native, ffmpeg=digest(b"owned differing inspection-runtime dependency")
        ),
    )
    assert processing.cached_pitch_vocals(source_bytes, root, inspection) is None

    def forbidden(*args):
        raise AssertionError("completed native producer was invoked again")

    context = processing.ProcessingContext(root, runtime, forbidden)
    audio, output = context.separate(source, VOCALS_STEM, tmp_path / "job-one")[
        "vocals"
    ]
    duration, frequency = mp3_measurements(audio.data)
    assert duration == pytest.approx(2.4, abs=0.1)
    assert frequency == pytest.approx(330, abs=1)
    assert output.read_bytes() == audio.data
    assert processing.cached_pitch_vocals(source_bytes, root, runtime) == audio.data
    # A populated new cache must not turn the other runtime into a blanket alias.
    assert processing.cached_pitch_vocals(source_bytes, root, inspection) is None
    assert processing.cached_pitch_vocals(tone_wav((440,), 2.4), root, runtime) is None
    with pytest.raises(AssertionError):
        context.separate(source, INSTRUMENTS_STEM, tmp_path / "other-model")
    assert old_path.read_bytes() == archive
    assert source.read_bytes() == source_bytes


def test_processing_reuses_source_clock_analysis_across_export_changes(tmp_path):
    source = tmp_path / "source.wav"
    source.write_bytes(tone_wav((220,), 4))
    producer = tmp_path / "producer"
    manifest = fixture_manifest(producer)
    calls = []
    vocal_durations = []

    def infer(request, key):
        calls.append(request.operation)
        if request.operation == "recognition":
            vocal_durations.append(mp3_measurements(request.audio_bytes)[0])
        return cpu_inference(request, key, root=producer)

    context = processing.ProcessingContext(tmp_path / "cache", manifest, infer)
    options = SeparationOptions(
        extract_lyrics=True,
        detect_pitch=True,
        mixes=(MixSpec("mix-one", "First name", ("vocals", "instruments")),),
    )
    first = processing.run_processing(source, options, tmp_path, context)
    assert first.transcript is not None and first.pitch_json is not None
    assert [word.text for word in first.transcript.words] == ["fixture"]
    assert first.transcript.words[0].start_s == pytest.approx(
        vocal_durations[0] / 4, abs=1 / 16000
    )
    assert Counter(calls) == Counter(
        separation=3, recognition=1, alignment=1, structure=1, pitch=2, beat=1
    )

    def forbidden(*args):
        raise AssertionError("export changes invoked a cached model stage")

    context.infer = forbidden
    shifted = processing.run_processing(
        source,
        replace(
            options,
            mixes=(
                MixSpec("mix-two", "Other private name", ("vocals", "instruments")),
            ),
            pitch_semitones=12,
            tempo_percent=200,
        ),
        tmp_path,
        context,
    )
    assert shifted.transcript == first.transcript
    assert list(shifted.audio) == [
        "drums-vocals",
        "bass-vocals",
        "drums-bass-vocals",
        "mix-two",
    ]
    assert shifted.pitch_json is not None
    pitch = pitch_from_json(shifted.pitch_json)
    original_pitch = pitch_from_json(first.pitch_json)
    assert pitch.tracks[0].label == "vocals"
    assert pitch.tracks[0].notes[0].frequency_hz == pytest.approx(440, abs=1)
    assert pitch.tracks[0].notes[0].start_s == pytest.approx(
        original_pitch.tracks[0].notes[0].start_s / 2
    )
    assert pitch.words[0].start_s == pytest.approx(
        first.transcript.words[0].start_s / 2
    )
    assert pitch.tracks[0].notes[0].word_indices == [0]
    assert pitch.source_duration_s == original_pitch.source_duration_s
    duration, frequency = mp3_measurements(shifted.audio["mix-two"].data)
    # Processing owns source-clock audio; export transformation is a CPU consumer.
    assert duration == pytest.approx(4, abs=0.1)
    assert frequency == pytest.approx(220, rel=0.025)


def test_karaoke_pitch_uses_original_bass_stem_and_keeps_vocal_indices(tmp_path):
    source = tmp_path / "source.wav"
    source.write_bytes(tone_wav((220,), 2))
    producer = tmp_path / "producer"
    manifest = fixture_manifest(
        producer,
        signals={
            "vocals": StemSignal(440, 2),
            "bass": StemSignal(110, 2),
        },
    )
    seen = {}

    def infer(request, key):
        if request.operation == "pitch":
            role = request.parameters.get("instrument", "voice")
            seen[role] = mp3_measurements(request.audio_bytes)[1]
            midi = 45 if role == "bass" else 69
            return json.dumps(
                {
                    "duration_s": 2.2 if role == "bass" else 2,
                    "notes": [
                        {
                            "start_s": 0.5,
                            "end_s": 2.2 if role == "bass" else 1.5,
                            "midi": midi,
                        }
                    ],
                }
            ).encode()
        return cpu_inference(request, key, root=producer)

    context = processing.ProcessingContext(tmp_path / "cache", manifest, infer)
    result = processing.run_processing(
        source,
        SeparationOptions(detect_pitch=True, pitch_semitones=12, tempo_percent=200),
        tmp_path,
        context,
    )
    assert result.pitch_json is not None
    analysis = pitch_from_json(result.pitch_json)
    assert seen["voice"] == pytest.approx(440, abs=2)
    assert seen["bass"] == pytest.approx(110, abs=2)
    assert [track.label for track in analysis.tracks] == ["vocals", "bass"]
    assert analysis.tracks[1].notes[0].midi == 57
    assert analysis.tracks[1].notes[0].start_s == pytest.approx(0.25)
    assert analysis.tracks[1].notes[0].word_indices == []
    assert analysis.source_duration_s == 2
    assert analysis.duration_s == 1
    assert analysis.tracks[1].notes[0].end_s == 1


def test_contour_is_cached_separately_from_expensive_note_inference(
    tmp_path, monkeypatch
):
    source = tmp_path / "source.wav"
    source.write_bytes(tone_wav((220,), 1))
    producer = tmp_path / "producer"
    manifest = fixture_manifest(producer)
    operations = []
    measurements = []

    def infer(request, key):
        operations.append(request.operation)
        return cpu_inference(request, key, root=producer)

    def contour(audio):
        measurements.append(digest(audio))
        return [{"time_s": 0.4, "frequency_hz": 220.5, "confidence": 0.9}]

    monkeypatch.setattr(processing, "measure_vocal_contour", contour)
    context = processing.ProcessingContext(tmp_path / "cache", manifest, infer)
    options = SeparationOptions(
        detect_pitch=True, pitch_semitones=12, tempo_percent=200
    )
    first = processing.run_processing(source, options, tmp_path, context)
    assert first.pitch_json is not None
    pitch = pitch_from_json(first.pitch_json)
    voice = pitch.tracks[0]
    assert voice.contour_model == processing.CONTOUR_MODEL
    assert voice.contour[0].time_s == pytest.approx(0.2)
    assert voice.contour[0].frequency_hz == pytest.approx(441)
    assert pitch.tracks[-1].contour_model is None
    assert len(measurements) == 1
    operations.clear()
    processing.run_processing(source, options, tmp_path, context)
    assert not operations and len(measurements) == 1
    monkeypatch.setattr(processing, "CONTOUR_VERSION", "new-contour-version")
    processing.run_processing(source, options, tmp_path, context)
    assert not operations and len(measurements) == 2


def test_vocal_notes_use_measured_centers_before_export_without_changing_bass(tmp_path):
    source = tmp_path / "source.wav"
    source.write_bytes(tone_wav((220,), 2))
    producer = tmp_path / "producer"
    manifest = fixture_manifest(producer, signals={"vocals": StemSignal(330, 2)})

    def infer(request, key):
        return cpu_inference(request, key, root=producer)

    context = processing.ProcessingContext(tmp_path / "cache", manifest, infer)
    result = processing.run_processing(
        source, SeparationOptions(detect_pitch=True), tmp_path, context
    )
    assert result.pitch_json is not None
    pitch = pitch_from_json(result.pitch_json)
    voice, bass = pitch.tracks
    assert voice.label == "vocals" and bass.label == "bass"
    assert voice.notes[0].frequency_hz == pytest.approx(330, abs=1)
    assert voice.notes[0].confidence is not None
    assert voice.notes[0].cents is not None
    assert bass.notes[0].confidence is None

    def forbidden(*args):
        raise AssertionError("Refining cached vocals repeated a neural producer")

    context.infer = forbidden
    shifted = processing.run_processing(
        source,
        SeparationOptions(detect_pitch=True, pitch_semitones=12, tempo_percent=200),
        tmp_path,
        context,
    )
    assert shifted.pitch_json is not None
    shifted_voice = pitch_from_json(shifted.pitch_json).tracks[0]
    assert shifted_voice.notes[0].frequency_hz == pytest.approx(660, abs=2)
    assert shifted_voice.notes[0].midi == pytest.approx(voice.notes[0].midi + 12)
    assert shifted_voice.notes[0].start_s == pytest.approx(voice.notes[0].start_s / 2)


@pytest.mark.parametrize(
    "version,expected",
    [
        ("ASR", "recognition"),
        ("ALIGNMENT", "alignment"),
        ("STRUCTURE", "structure"),
        ("PITCH", "pitch"),
    ],
)
def test_version_change_invokes_only_its_missing_stage(tmp_path, version, expected):
    source = tmp_path / "source.wav"
    source.write_bytes(tone_wav((220,), 4))
    producer = tmp_path / "producer"
    manifest = fixture_manifest(producer)
    context = processing.ProcessingContext(
        tmp_path / "cache",
        manifest,
        lambda request, key: cpu_inference(request, key, root=producer),
    )
    options = SeparationOptions(extract_lyrics=True, detect_pitch=True)
    first = processing.run_processing(source, options, tmp_path, context)
    context.manifest = replace(
        manifest, versions={**manifest.versions, version: "synthetic-revision-two"}
    )
    save_manifest(producer / "fixture-manifest.json", context.manifest)
    calls = []

    def only_missing(request, key):
        assert request.operation == expected, "unrelated cached stage was invoked"
        calls.append(request.operation)
        return cpu_inference(request, key, root=producer)

    context.infer = only_missing
    updated = processing.run_processing(source, options, tmp_path, context)
    assert calls == [expected] * (2 if expected == "pitch" else 1)
    assert updated.transcript == first.transcript
    assert updated.pitch_json == first.pitch_json

    def forbidden(*args):
        raise AssertionError("new version was not cached")

    context.infer = forbidden
    repeated = processing.run_processing(source, options, tmp_path, context)
    assert repeated.transcript == updated.transcript
    assert repeated.pitch_json == updated.pitch_json


def test_adding_lyrics_to_cached_pitch_invokes_only_missing_dependencies(tmp_path):
    source = tmp_path / "source.wav"
    source.write_bytes(tone_wav((220,), 4))
    producer = tmp_path / "producer"
    manifest = fixture_manifest(producer)
    calls = []

    def infer(request, key):
        calls.append(request.operation)
        return cpu_inference(request, key, root=producer)

    context = processing.ProcessingContext(tmp_path / "cache", manifest, infer)
    first = processing.run_processing(
        source, SeparationOptions(detect_pitch=True), tmp_path, context
    )
    assert calls == ["separation", "separation", "separation", "pitch", "pitch", "beat"]
    assert first.transcript is None and first.pitch_json is not None
    assert pitch_from_json(first.pitch_json).words == []
    calls.clear()

    def missing(request, key):
        assert request.operation not in {"separation", "pitch", "beat"}
        return infer(request, key)

    context.infer = missing
    result = processing.run_processing(
        source,
        SeparationOptions(detect_pitch=True, extract_lyrics=True),
        tmp_path,
        context,
    )
    assert calls == ["recognition", "alignment", "structure"]
    assert result.transcript is not None and result.pitch_json is not None
    pitch = pitch_from_json(result.pitch_json)
    assert pitch.words == result.transcript.words
    assert pitch.tracks[0].notes[0].word_indices == [0]


def test_cached_raw_pitch_is_reassembled_without_inference(tmp_path):
    manifest = fixture_manifest(tmp_path / "producer")
    root = tmp_path / "cache"
    source = b"previously-analyzed-vocals"
    identity = digest(source)
    raw = json.dumps(
        {
            "duration_s": 0.9,
            "notes": [
                {"start_s": 0.2, "end_s": 0.8, "midi": 69},
                {"start_s": 0.4, "end_s": 0.525, "midi": 82},
            ],
        }
    ).encode()

    def forbidden(*_args):
        raise AssertionError("cached MuScriptor notes must not invoke inference")

    context = processing.ProcessingContext(root, manifest, forbidden)
    path = root / "inference" / f"{context.key('pitch', identity)}.bin"
    path.parent.mkdir(parents=True)
    path.write_bytes(raw)
    result = context.stage(
        "pitch", source, "vocals.mp3", {}, identity, processing._pitch_result
    )
    assert [note.note for note in result.tracks[0].notes] == ["A4", "A#5"]
    assert result.tracks[0].notes[1].start_s == pytest.approx(0.4)
    assert result.tracks[0].notes[1].end_s == pytest.approx(0.525)
    assert path.read_bytes() == raw


def test_baseline_alignment_tracks_decoded_pcm_not_container_or_asr_version(tmp_path):
    source = tone_wav((220,), 4)
    producer = tmp_path / "producer"
    manifest = fixture_manifest(
        producer, transcript=Transcript(words=[TranscriptWord(1, 2, "hello")])
    )
    calls = []

    def infer(request, key):
        calls.append(request.operation)
        return cpu_inference(request, key, root=producer)

    context = processing.ProcessingContext(tmp_path / "cache", manifest, infer)
    first = processing.transcribe_source(source, context, None)
    assert first.words[0].start_s == 1
    assert calls == ["recognition", "alignment"]
    metadata = b"JUNK" + (4).to_bytes(4, "little") + b"meta"
    repackaged = (
        source[:4]
        + (len(source) + len(metadata) - 8).to_bytes(4, "little")
        + source[8:]
        + metadata
    )

    def recognition_only(request, key):
        assert request.operation == "recognition", "unchanged PCM repeated alignment"
        return infer(request, key)

    context.infer = recognition_only
    assert processing.transcribe_source(repackaged, context, None) == first
    context.manifest = replace(
        manifest, versions={**manifest.versions, "ASR": "synthetic-asr-two"}
    )
    save_manifest(producer / "fixture-manifest.json", context.manifest)
    assert processing.transcribe_source(repackaged, context, None) == first
    assert calls == ["recognition", "alignment", "recognition", "recognition"]

    context.infer = infer
    # Different decoded samples with the same duration/chunks must realign.
    changed = processing.transcribe_source(tone_wav((330,), 4), context, None)
    assert changed.words == first.words
    assert calls[-2:] == ["recognition", "alignment"]


@pytest.mark.parametrize("scenario", ["matching", "wrong-pcm", "wrong-producer"])
def test_legacy_asr_migrates_only_when_real_pcm_matches_baseline(tmp_path, scenario):
    # Independently known PCM16 values yield exact float32 sample values.
    samples = array("h", [0, 4096, 0, -4096]) * (4 * 16000 // 4)
    stream = io.BytesIO()
    with wave.open(stream, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(16000)
        audio.writeframes(samples.tobytes())
    source = stream.getvalue()
    pcm = array("f", (value / 32768 for value in samples))
    identity = [16000, "f", [len(pcm)], digest(memoryview(pcm))]
    manifest = fixture_manifest(tmp_path / "producer")
    root = tmp_path / "cache"
    old_manifest = manifest
    if scenario == "wrong-producer":
        old_manifest = replace(
            manifest,
            versions={**manifest.versions, "ALIGNMENT": "different-producer"},
        )
    root.mkdir()
    save_manifest(root / "legacy-producer-manifest.json", old_manifest)
    chunk = RecognitionChunk(0, 4, 0, 4, "amber", "English")
    word = TranscriptWord(1, 1.5, "amber", alignment_score=0.8)
    transcript = recognition_transcript(
        [chunk],
        [[word]],
        str(manifest.versions["QWEN_MODEL"]),
        str(manifest.versions["ALIGNMENT_MODEL"]),
        0.03,
    )
    raw = json.dumps([asdict(chunk)]).encode()
    raw_key = cache_key(
        manifest.versions["ASR"],
        manifest.versions["QWEN_REVISION"],
        digest(source),
        manifest.asr.ffmpeg,
        dict(manifest.asr.packages),
    )
    recognition_path = root / "qwen-asr" / "results" / "recognition" / f"{raw_key}.bin"
    recognition_path.parent.mkdir(parents=True)
    recognition_path.write_bytes(raw)
    stored_identity = identity if scenario != "wrong-pcm" else [*identity[:3], "0" * 64]
    baseline_key = cache_key(
        manifest.versions["ALIGNMENT"],
        manifest.versions["ALIGNMENT_MODEL"],
        stored_identity,
        digest(raw),
        dict(manifest.asr.alignment_packages),
    )
    baseline_path = (
        root / "qwen-asr" / "results" / "recognition-alignment" / f"{baseline_key}.bin"
    )
    baseline_path.parent.mkdir(parents=True)
    baseline_path.write_text(
        json.dumps({"transcript": asdict(transcript), "evidence": [asdict(word)]})
    )

    def no_inference(*args):
        raise AssertionError("Legacy verification must not rerun either model")

    context = processing.ProcessingContext(root, manifest, no_inference)
    review = ReferenceReview("skipped", "No reference")
    info_path = root / "recognition-info" / f"{raw_key}.json"
    if scenario == "matching":
        result = processing._transcribe_source(source, context, review, {})
        assert result.words == [word]
        assert result.recognition_chunks == [chunk]
        assert json.loads(info_path.read_text()) == {
            "duration_s": 4.0,
            "pcm_identity": identity,
        }
        # The next consumer uses verified cached metadata, never a model call.
        assert processing._transcribe_source(source, context, review, {}) == result
    else:
        with pytest.raises(RuntimeError):
            processing._transcribe_source(source, context, review, {})
        assert not info_path.exists()
