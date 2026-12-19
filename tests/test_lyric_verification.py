"""Source comparisons are recording-bound proposals, not model-certified lyrics."""

import json
import time
from dataclasses import asdict, replace

import pytest
from audio_samples import tone_wav
from inference_fixture import fixture_manifest

from backend import config, coverage, db
from separator import lyric_verification as verification
from separator.lyric_sources import (
    SOURCE_MODEL,
    SOURCE_POLICY,
    SourceEvidence,
    SourceLine,
    SourceLookup,
)
from separator.lyrics import Transcript, TranscriptWord
from separator.lyrics_reference import ReferenceLine, ReferenceMetadata, ReferenceReview
from separator.options import SeparationOptions

METADATA = ReferenceMetadata("Synthetic Artist", "Silver Light", 180, "Night")


def witness(url, text="Silver light", index=0):
    return SourceEvidence(
        url,
        "Silver Light lyrics",
        "a" * 64,
        METADATA.artist,
        METADATA.title,
        "Synthetic Artist - Silver Light",
        (SourceLine(index, text, text),),
    )


def review(*lines):
    return ReferenceReview(
        "matched", "Test record", lines=[ReferenceLine(text) for text in lines]
    )


def test_two_sites_prepare_correction_but_do_not_claim_audio_verification(
    tmp_path, monkeypatch
):
    evidence = SourceLookup(
        "matched",
        "Extractive witnesses",
        sources=(
            witness("https://lyrics.example.org/song"),
            witness("https://artist.example.net/song"),
        ),
    )
    monkeypatch.setattr(verification, "retrieve_sources", lambda *args: evidence)
    original = replace(
        review("Silver night"),
        lines=[ReferenceLine("Silver night", provider_start_s=12, provider_end_s=14)],
    )
    result = verification.prepare_source_verification(
        original, METADATA, tmp_path, now=100
    )
    line = result.lines[0]
    assert line.text == line.proposed_text == "Silver light"
    assert line.provider_text == "Silver night"
    assert line.verification_status == "conflict"
    assert (line.start_s, line.end_s) == (None, None)
    assert (line.provider_start_s, line.provider_end_s) == (12, 14)
    assert original.lines[0].text == "Silver night"


def test_same_site_subdomains_cannot_vote_a_correction_into_primary_text(
    tmp_path, monkeypatch
):
    evidence = SourceLookup(
        "matched",
        "Same publisher",
        sources=(
            witness("https://a.example.org/song"),
            witness("https://b.example.org/song"),
        ),
    )
    monkeypatch.setattr(verification, "retrieve_sources", lambda *args: evidence)
    result = verification.prepare_source_verification(
        review("Silver night"), METADATA, tmp_path, now=100
    )
    assert result.lines[0].text == "Silver night"
    assert result.lines[0].verification_status == "conflict"


def test_equal_external_consensuses_remain_unresolved(tmp_path, monkeypatch):
    sources = tuple(
        witness(f"https://source{i}.example{j}/song", text)
        for j, text in [(1, "Silver light"), (2, "Silver star")]
        for i in range(2)
    )
    # Use genuinely different conservative site families.
    sources = tuple(
        replace(source, url=f"https://site{i}.org/song")
        for i, source in enumerate(sources)
    )
    monkeypatch.setattr(
        verification,
        "retrieve_sources",
        lambda *args: SourceLookup("matched", "Conflict", sources=sources),
    )
    result = verification.prepare_source_verification(
        review("Silver night"), METADATA, tmp_path, now=100
    )
    assert result.lines[0].text == "Silver night"
    assert result.lines[0].verification_status == "conflict"


def test_repeated_choruses_all_receive_evidence_without_repeated_queries(
    tmp_path, monkeypatch
):
    calls = []

    def retrieve(metadata, lines):
        calls.append(lines)
        return SourceLookup(
            "matched",
            "Sources",
            sources=(witness("https://a.org/song"), witness("https://b.net/song")),
        )

    monkeypatch.setattr(verification, "retrieve_sources", retrieve)
    result = verification.prepare_source_verification(
        review(*(["Silver night"] * 6)), METADATA, tmp_path, now=100
    )
    assert calls == [["Silver night"]]
    assert [line.text for line in result.lines] == ["Silver light"] * 6
    assert result.source_verification is not None
    assert [
        line.line_index for line in result.source_verification.sources[0].lines
    ] == list(range(6))


def test_current_reviewed_authority_is_not_overwritten_by_web_consensus(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(
        verification,
        "retrieve_sources",
        lambda *args: SourceLookup(
            "matched",
            "Sources",
            sources=(witness("https://a.org/song"), witness("https://b.net/song")),
        ),
    )
    original = replace(review("Silver night"), reviewed_sha256="b" * 64)
    result = verification.prepare_source_verification(
        original, METADATA, tmp_path, now=100
    )
    assert result.lines[0].text == "Silver night"
    assert result.lines[0].verification_status == "conflict"


def test_expired_outage_is_retried_but_recent_outage_is_not_called_verified(
    tmp_path, monkeypatch
):
    calls = []

    def retrieve(*args):
        calls.append(1)
        return (
            SourceLookup("unavailable", "Offline")
            if len(calls) == 1
            else SourceLookup(
                "matched",
                "Sources",
                sources=(witness("https://a.org/song"), witness("https://b.net/song")),
            )
        )

    monkeypatch.setattr(verification, "retrieve_sources", retrieve)
    first = verification.prepare_source_verification(
        review("Silver night"), METADATA, tmp_path, now=100
    )
    cached = verification.prepare_source_verification(
        review("Silver night"), METADATA, tmp_path, now=200
    )
    assert cached.source_verification is not None
    assert cached.source_verification.status == "unavailable"
    assert cached.lines[0].verification_status == "unchecked"
    assert calls == [1]
    assert first.source_verification_expires_at is not None
    recovered = verification.prepare_source_verification(
        review("Silver night"),
        METADATA,
        tmp_path,
        now=first.source_verification_expires_at + 1,
    )
    assert recovered.lines[0].proposed_text == "Silver light"
    assert len(calls) == 2


def test_recording_version_is_part_of_source_cache_identity(tmp_path, monkeypatch):
    calls = []

    def retrieve(metadata, lines):
        calls.append(metadata.title)
        return SourceLookup("no_evidence", "No exact source")

    monkeypatch.setattr(verification, "retrieve_sources", retrieve)
    verification.prepare_source_verification(
        review("Silver night"), METADATA, tmp_path, now=100
    )
    verification.prepare_source_verification(
        review("Silver night"),
        replace(METADATA, title="Silver Light (Live)"),
        tmp_path,
        now=100,
    )
    assert calls == ["Silver Light", "Silver Light (Live)"]


def test_cjk_source_text_remains_native_and_unconfirmed_until_acoustic_gate(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(
        verification,
        "retrieve_sources",
        lambda *args: SourceLookup(
            "matched",
            "Sources",
            sources=(
                witness("https://a.org/song", "오늘 밤"),
                witness("https://b.net/song", "오늘 밤"),
            ),
        ),
    )
    result = verification.prepare_source_verification(
        review("오날 밤"), METADATA, tmp_path, now=100
    )
    assert result.lines[0].text == "오늘 밤"
    assert result.lines[0].provider_text == "오날 밤"
    assert result.lines[0].verification_status == "conflict"


@pytest.mark.parametrize("status", ["matched", "no_evidence", "unavailable", "invalid"])
def test_coverage_reuses_explicit_recent_checks_not_legacy_or_expired_claims(status):
    value = {
        "reference": {
            "source_verification": asdict(SourceLookup(status, "Test")),
            "source_verification_checked_at": 100,
            "source_verification_expires_at": 200,
        }
    }
    payload = json.dumps(value)
    assert coverage.lyric_proof_current(payload, now=150)
    assert not coverage.lyric_proof_current(payload, now=200)
    assert not coverage.lyric_proof_current(payload, now=99)
    value["reference"]["source_verification"]["policy"] = SOURCE_POLICY + "-old"
    assert not coverage.lyric_proof_current(json.dumps(value), now=150)
    assert not coverage.lyric_proof_current(
        json.dumps({"reference": {"status": "aligned"}}), now=150
    )


def test_source_model_changes_expire_saved_lyric_coverage():
    payload = {
        "reference": {
            "source_verification": {
                "model": SOURCE_MODEL + "-old",
                "policy": SOURCE_POLICY,
                "status": "matched",
            },
            "source_verification_checked_at": 100,
            "source_verification_expires_at": 200,
        }
    }
    assert not coverage.lyric_proof_current(json.dumps(payload), now=150)


def test_saved_unchecked_lyrics_require_refresh_but_recent_explicit_checks_reuse(
    client, tmp_path, monkeypatch
):

    fixture_manifest(tmp_path / "producer")
    monkeypatch.setattr(
        config, "PRODUCER_MANIFEST", tmp_path / "producer" / "fixture-manifest.json"
    )
    options = SeparationOptions(extract_lyrics=True)
    first = client.post(
        "/api/jobs",
        files={"file": ("song.wav", tone_wav((220,), 1), "audio/wav")},
        data={"extract_lyrics": "true"},
    ).json()
    unchecked = Transcript(words=[TranscriptWord(0.1, 0.4, "Silver")])
    db.mark_done(first["work_id"], [], transcript=unchecked)
    unknown = client.get(f"/api/jobs/{first['work_id']}").json()
    assert unknown["lyrics_need_verification"] is False
    assert unknown["transcript"]["reference"] is None
    unchecked = replace(
        unchecked,
        reference=ReferenceReview(
            "matched",
            "Legacy unchecked recording",
            artist=METADATA.artist,
            title=METADATA.title,
            lines=[ReferenceLine("Silver")],
        ),
    )
    db.mark_done(
        first["work_id"],
        [],
        transcript=unchecked,
        provenance=coverage.signatures(options),
    )
    dto = client.get(f"/api/jobs/{first['work_id']}").json()
    assert dto["lyrics_need_verification"] is True
    refreshed = client.post(
        f"/api/songs/{first['song_id']}/work", data={"extract_lyrics": "true"}
    ).json()
    assert refreshed["work_id"] not in (None, first["work_id"])
    checked = replace(
        unchecked,
        reference=ReferenceReview(
            "skipped",
            "No reliable identity",
            source_verification=SourceLookup("no_evidence", "No exact recording"),
            source_verification_checked_at=time.time(),
            source_verification_expires_at=time.time() + 900,
        ),
    )
    db.mark_done(
        refreshed["work_id"],
        [],
        transcript=checked,
        provenance=coverage.signatures(options),
    )
    assert (
        client.get(f"/api/jobs/{refreshed['work_id']}").json()[
            "lyrics_need_verification"
        ]
        is False
    )
    reused = client.post(
        f"/api/songs/{first['song_id']}/work", data={"extract_lyrics": "true"}
    ).json()
    assert reused["work_id"] is None


def test_batched_long_song_retains_global_line_indices_and_reuses_evidence(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(verification, "MAX_LINES", 2)
    calls = []

    def retrieve(metadata, lines):
        calls.append(lines)
        extracted = tuple(
            SourceLine(
                i, text.replace("night", "light"), text.replace("night", "light")
            )
            for i, text in enumerate(lines)
        )
        return SourceLookup(
            "matched",
            "Sources",
            sources=tuple(
                replace(witness(url), lines=extracted)
                for url in ["https://a.org/song", "https://b.net/song"]
            ),
        )

    monkeypatch.setattr(verification, "retrieve_sources", retrieve)
    original = review("Silver night", "Quiet night", "Distant night", "Silver night")
    first = verification.prepare_source_verification(
        original, METADATA, tmp_path, now=100
    )
    assert [line.text for line in first.lines] == [
        "Silver light",
        "Quiet light",
        "Distant light",
        "Silver light",
    ]
    assert calls == [["Silver night", "Quiet night"], ["Distant night"]]
    cached = verification.prepare_source_verification(
        original, METADATA, tmp_path, now=101
    )
    assert cached.lines == first.lines
    assert len(calls) == 2
