import hashlib
import json
from dataclasses import asdict
from types import SimpleNamespace

import pytest

from backend import config, db
from backend.models import JobStatus
from backend.review_lyrics import review_lyrics
from separator.lyrics_reference import ReferenceRecord, ReferenceReview
from separator.reviewed_lyrics import apply_review


@pytest.fixture
def saved_reference(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    record = ReferenceRecord(
        42,
        "Artist",
        "Title",
        "Album",
        120.0,
        False,
        "Wrong line\nOther line\nWrong line\n",
        "[00:01.00]Wrong line\n[00:05.00]Other line\n[00:09.00]Wrong line\n",
    )
    review = ReferenceReview(
        "matched",
        "matched",
        source_url="https://lrclib.net/api/get/42",
        record_id=42,
        artist=record.artist,
        title=record.title,
        album=record.album,
        duration_s=record.duration_s,
        fetched_at="time",
    )
    job = SimpleNamespace(
        session_id="owner",
        status=JobStatus.DONE,
        transcript=SimpleNamespace(reference=review),
    )
    monkeypatch.setattr(db, "get_job", lambda work_id: job if work_id == 5 else None)
    cache = tmp_path / "artifacts" / "lyrics-references"
    cache.mkdir(parents=True)
    provider = cache / ("a" * 64 + ".json")
    provider.write_text(json.dumps({"record": asdict(record), "fetched_at": "time"}))
    return job, record, cache, provider


def _run(**kwargs):
    return review_lyrics(
        5,
        "Wrong line",
        "Right line",
        2,
        "https://example.com/source",
        "Artist correction",
        **kwargs,
    )


def test_dry_run_and_atomic_apply_are_idempotent(saved_reference):
    _, record, cache, provider = saved_reference
    original = provider.read_bytes()
    receipt = _run()
    assert not receipt["applied"]
    assert sorted(p.name for p in cache.iterdir()) == [provider.name]
    applied = _run(apply=True)
    manifest = (cache / "reviewed" / "42.json").read_bytes()
    assert (
        applied["applied"]
        and applied["manifest_sha256"] == hashlib.sha256(manifest).hexdigest()
    )
    assert _run(apply=True) == applied
    assert provider.read_bytes() == original
    corrected, url, digest = apply_review(record, cache)
    assert corrected.plain_lyrics == "Right line\nOther line\nRight line\n"
    assert (
        corrected.synced_lyrics
        == "[00:01.00]Right line\n[00:05.00]Other line\n[00:09.00]Right line\n"
    )
    assert url == "https://example.com/source" and digest == applied["manifest_sha256"]


def test_rejects_invalid_or_stale_work(saved_reference):
    job, _, cache, provider = saved_reference
    with pytest.raises(ValueError):
        review_lyrics(
            99, "Wrong line", "Right line", 2, "https://example.com", "reason"
        )
    job.status = JobStatus.RUNNING
    with pytest.raises(ValueError):
        _run()
    job.status = JobStatus.DONE
    with pytest.raises(ValueError):
        review_lyrics(
            5,
            "Wrong line",
            "Right line",
            1,
            "https://example.com",
            "reason",
            apply=True,
        )
    provider.write_text(provider.read_text().replace('"time"', '"different"'))
    with pytest.raises(ValueError):
        _run(apply=True)
    assert not (cache / "reviewed").exists()


def test_overwrite_requires_explicit_replacement(saved_reference):
    _, _, cache, _ = saved_reference
    _run(apply=True)
    path = cache / "reviewed" / "42.json"
    original = path.read_bytes()
    args = (
        5,
        "Wrong line",
        "Another line",
        2,
        "https://example.com/source",
        "Artist correction",
    )
    with pytest.raises(ValueError):
        review_lyrics(*args, apply=True)
    assert path.read_bytes() == original
    review_lyrics(*args, apply=True, replace=True)
    assert path.read_bytes() != original


def test_rejects_symlinked_review_and_provider(saved_reference, tmp_path):
    _, _, cache, provider = saved_reference
    outside = tmp_path / "outside"
    outside.mkdir()
    (cache / "reviewed").symlink_to(outside, target_is_directory=True)
    with pytest.raises(OSError):
        _run(apply=True)
    assert list(outside.iterdir()) == []
    (cache / "reviewed").unlink()
    data = provider.read_bytes()
    provider.unlink()
    target = outside / "provider.json"
    target.write_bytes(data)
    provider.symlink_to(target)
    with pytest.raises(OSError):
        _run(apply=True)
