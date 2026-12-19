"""Current source evidence reuses alignment without retaining stale check dates."""

import json
from dataclasses import asdict, replace

from audio_samples import tone_wav
from inference_fixture import fixture_manifest

from separator import processing
from separator.artifact_cache import cache_key, digest
from separator.lyric_sources import SourceLookup
from separator.lyrics import Transcript, TranscriptWord
from separator.lyrics_reference import ReferenceLookup, ReferenceReview


def test_same_source_evidence_refreshes_expiry_without_repeating_alignment(
    tmp_path, monkeypatch
):
    source = tone_wav((220,), 1)
    manifest = fixture_manifest(tmp_path / "producer")
    review = ReferenceReview(
        "skipped",
        "No reliable recording metadata",
        source_verification=SourceLookup("no_evidence", "No matched recording"),
        source_verification_checked_at=100,
        source_verification_expires_at=1000,
    )
    legacy_identity = asdict(review)
    for field in (
        "fetched_at",
        "cached",
        "reason",
        "reviewed_source_url",
        "reviewed_sha256",
        "source_verification_checked_at",
        "source_verification_expires_at",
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
    monkeypatch.setattr(
        processing,
        "prepare_source_verification",
        lambda *args: replace(
            review,
            source_verification_checked_at=200,
            source_verification_expires_at=2000,
        ),
    )

    def forbidden(*args):
        raise AssertionError("An unchanged source check repeated an acoustic model")

    context = processing.ProcessingContext(tmp_path / "cache", manifest, forbidden)
    result = processing.transcribe_source(source, context, None)
    assert result.words == [TranscriptWord(0.1, 0.4, "retained")]
    assert path.read_bytes() == payload
    assert result.reference is not None
    assert result.reference.source_verification_checked_at == 200
    assert result.reference.source_verification_expires_at == 2000
