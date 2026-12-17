"""Unreviewed songs keep reusable transcripts when review provenance is added."""

import json
from dataclasses import asdict

from audio_samples import tone_wav
from inference_fixture import fixture_manifest

from separator import processing
from separator.artifact_cache import cache_key, digest
from separator.lyrics import Transcript, TranscriptWord
from separator.lyrics_reference import ReferenceLookup, ReferenceReview


def test_unreviewed_song_reuses_pre_review_transcript_without_model_calls(
    tmp_path, monkeypatch
):
    source = tone_wav((220,), 1)
    manifest = fixture_manifest(tmp_path / "producer")
    review = ReferenceReview("skipped", "No reliable recording metadata")
    legacy_identity = asdict(review)
    for field in (
        "fetched_at",
        "cached",
        "reason",
        "reviewed_source_url",
        "reviewed_sha256",
    ):
        legacy_identity.pop(field, None)
    key = cache_key(
        manifest.operation_identity("recognition"),
        manifest.operation_identity("alignment"),
        digest(source),
        legacy_identity,
    )
    saved = Transcript(words=[TranscriptWord(0.1, 0.4, "retained")], reference=review)
    legacy_payload = asdict(saved)
    legacy_payload["reference"].pop("reviewed_source_url", None)
    legacy_payload["reference"].pop("reviewed_sha256", None)
    path = tmp_path / "cache" / "transcripts" / f"{key}.bin"
    path.parent.mkdir(parents=True)
    payload = json.dumps(legacy_payload).encode()
    path.write_bytes(payload)
    monkeypatch.setattr(
        processing, "lookup_reference", lambda *args: ReferenceLookup(None, review)
    )

    def forbidden(*args):
        raise AssertionError("Unrelated reviewed-lyrics support repeated a model")

    context = processing.ProcessingContext(tmp_path / "cache", manifest, forbidden)
    result = processing.transcribe_source(source, context, None)
    assert result.words == [TranscriptWord(0.1, 0.4, "retained")]
    assert path.read_bytes() == payload
