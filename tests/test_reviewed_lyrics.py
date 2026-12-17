import hashlib
import json
from dataclasses import asdict, replace
from unittest.mock import Mock

import pytest

from separator import lyrics_reference
from separator.artifact_cache import lineage_recorder
from separator.lyrics_reference import (
    ReferenceMetadata,
    ReferenceRecord,
    lookup_reference,
    reference_review_from_dict,
)
from separator.reviewed_lyrics import apply_review, build_review


@pytest.fixture
def record():
    return ReferenceRecord(
        17,
        "Example Artist",
        "Example Song (Live)",
        "Example Album",
        120.0,
        False,
        "First line\nWrong phrase\nWrong phrase\n",
        "[00:01.20] First line\r\n[01:02.30][01:03.400] Wrong phrase\r\n"
        "[01:04.50]Wrong phrase\r\n",
    )


def manifest(record):
    return build_review(
        record,
        [("Wrong phrase", "Right phrase", 2)],
        "https://example.org/review",
        "Artist correction",
    )


def install(cache, record, data):
    path = cache / "reviewed" / f"{record.record_id}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def test_repeated_lines_and_lrc_prefixes_preserved(tmp_path, record):
    data = manifest(record)
    path = install(tmp_path, record, data)
    recorder = Mock()
    token = lineage_recorder.set(recorder)
    try:
        corrected, source, digest = apply_review(record, tmp_path)
    finally:
        lineage_recorder.reset(token)
    recorder.record.assert_called_once_with(path)
    assert corrected.plain_lyrics == "First line\nRight phrase\nRight phrase\n"
    assert corrected.synced_lyrics == (
        "[00:01.20] First line\r\n[01:02.30][01:03.400] Right phrase\r\n"
        "[01:04.50]Right phrase\r\n"
    )
    assert source == "https://example.org/review"
    assert digest == hashlib.sha256(data).hexdigest()
    assert "Wrong phrase" in record.plain_lyrics


@pytest.mark.parametrize(
    "change",
    [
        {"title": "Example Song"},
        {"artist": "Another Artist"},
        {"album": "Another Album"},
        {"duration_s": 121.0},
        {"instrumental": True},
        {"plain_lyrics": "Changed"},
        {"synced_lyrics": "Changed"},
    ],
)
def test_record_mismatch_rejected(tmp_path, record, change):
    install(tmp_path, record, manifest(record))
    with pytest.raises(ValueError, match="mismatch"):
        apply_review(replace(record, **change), tmp_path)


@pytest.mark.parametrize(
    "field,value",
    [
        ("version", 2),
        ("source_url", "javascript:alert(1)"),
        ("reason", ""),
        ("replacements", [["Wrong phrase", "Right phrase", 3]]),
        ("replacements", [["Wrong phrase", "Right phrase\nextra", 2]]),
    ],
)
def test_invalid_manifest_rejected(tmp_path, record, field, value):
    data = json.loads(manifest(record))
    data[field] = value
    install(tmp_path, record, json.dumps(data).encode())
    with pytest.raises(ValueError):
        apply_review(record, tmp_path)


def test_each_lyrics_format_requires_exact_count(record):
    with pytest.raises(ValueError, match="occurrence"):
        build_review(
            record,
            [("Wrong phrase", "Right phrase", 1)],
            "https://example.org",
            "reason",
        )
    with pytest.raises(ValueError, match="occurrence"):
        manifest(replace(record, synced_lyrics="[00:01.20] Wrong phrase"))


def test_missing_review_and_other_song_unchanged(tmp_path, record):
    install(tmp_path, record, manifest(record))
    other = replace(record, record_id=18)
    assert apply_review(other, tmp_path) == (other, None, None)


def test_lookup_preserves_provider_cache_and_roundtrips_provenance(
    tmp_path, record, monkeypatch
):
    data = manifest(record)
    install(tmp_path, record, data)
    calls = []

    def fetch(metadata):
        calls.append(metadata)
        return record

    monkeypatch.setattr(lyrics_reference, "fetch_reference", fetch)
    metadata = ReferenceMetadata(
        record.artist, record.title, record.duration_s, record.album
    )
    first = lookup_reference(metadata, tmp_path)
    provider_path = lyrics_reference._cache_path(tmp_path, metadata)
    raw = provider_path.read_bytes()
    second = lookup_reference(metadata, tmp_path)
    assert provider_path.read_bytes() == raw
    assert json.loads(raw)["record"] == asdict(record)
    assert len(calls) == 1
    assert first.record == second.record
    assert first.review.lines == second.review.lines
    assert [line.text for line in first.review.lines] == [
        "First line",
        "Right phrase",
        "Right phrase",
    ]
    assert (
        first.review.reviewed_sha256
        == second.review.reviewed_sha256
        == hashlib.sha256(data).hexdigest()
    )
    assert first.review.reviewed_source_url == "https://example.org/review"
    assert (
        first.review.synced_lyrics_sha256
        == hashlib.sha256(record.synced_lyrics.encode()).hexdigest()
    )
    assert reference_review_from_dict(asdict(first.review)) == first.review
    assert not first.review.cached and second.review.cached


def test_lookup_rejects_stale_manifest_after_storing_raw_provider(
    tmp_path, record, monkeypatch
):
    install(tmp_path, record, manifest(record))
    changed = replace(record, plain_lyrics=record.plain_lyrics + "Extra line\n")
    monkeypatch.setattr(lyrics_reference, "fetch_reference", lambda metadata: changed)
    metadata = ReferenceMetadata(
        record.artist, record.title, record.duration_s, record.album
    )
    with pytest.raises(ValueError, match="content mismatch"):
        lookup_reference(metadata, tmp_path)
    raw = lyrics_reference._cache_path(tmp_path, metadata).read_bytes()
    assert json.loads(raw)["record"] == asdict(changed)
    with pytest.raises(ValueError, match="content mismatch"):
        lookup_reference(metadata, tmp_path)


def test_mismatched_record_is_rejected_before_review(tmp_path, record, monkeypatch):
    install(tmp_path, record, b"not json")
    monkeypatch.setattr(lyrics_reference, "fetch_reference", lambda metadata: record)
    metadata = ReferenceMetadata(record.artist, "Different song", record.duration_s)
    result = lookup_reference(metadata, tmp_path)
    assert result.record is None
    assert result.review.status == "rejected"
