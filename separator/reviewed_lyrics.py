"""Exact-record, explicitly reviewed whole-line provider corrections."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from separator.artifact_cache import record_path

if TYPE_CHECKING:
    from separator.lyrics_reference import ReferenceRecord


type ReviewedReplacement = tuple[str, str, int]
type ReviewApplication = tuple[ReferenceRecord, str | None, str | None]


_LRC_PREFIX = re.compile(r"^(?:\[\d+:\d{2}(?:\.\d+)?\])+[ \t]*")


def _sha256(text: str | None) -> str | None:
    return (
        hashlib.sha256(text.encode("utf-8")).hexdigest() if text is not None else None
    )


def _identity(record: ReferenceRecord) -> dict:
    from separator.lyrics_reference import normalize  # noqa: PLC0415

    return {
        "record_id": record.record_id,
        "artist": normalize(record.artist),
        "title": normalize(record.title),
        "album": normalize(record.album),
        "duration_s": record.duration_s,
        "instrumental": record.instrumental,
    }


def _replace_lines(
    text: str, replacements: list[ReviewedReplacement], *, synced: bool
) -> str:
    mapping = {old: new for old, new, _ in replacements}
    counts = dict.fromkeys(mapping, 0)
    result = []
    for line in text.splitlines(keepends=True):
        content = line.rstrip("\r\n")
        ending = line[len(content) :]
        prefix = ""
        if synced:
            match = _LRC_PREFIX.match(content)
            if match is None:
                result.append(line)
                continue
            prefix = match.group()
            content = content[len(prefix) :]
        if content in mapping:
            counts[content] += 1
            content = mapping[content]
        result.append(prefix + content + ending)
    for old, _, expected in replacements:
        if counts[old] != expected:
            raise ValueError(f"Reviewed lyric occurrence mismatch for {old!r}")
    return "".join(result)


def _validate_replacements(value: object) -> list[ReviewedReplacement]:
    if not isinstance(value, list) or not value:
        raise ValueError("Reviewed lyrics require replacements")
    result = []
    seen = set()
    for item in value:
        if not isinstance(item, (list, tuple)) or len(item) != 3:
            raise ValueError("Invalid reviewed lyric replacement")
        old, new, count = item
        if (
            not isinstance(old, str)
            or not isinstance(new, str)
            or not old.strip()
            or not new.strip()
            or old == new
            or any(c in old or c in new for c in "\r\n")
            or len(old.splitlines()) != 1
            or len(new.splitlines()) != 1
            or type(count) is not int
            or count <= 0
            or old in seen
        ):
            raise ValueError("Invalid reviewed lyric replacement")
        seen.add(old)
        result.append((old, new, count))
    return result


def _apply(
    record: ReferenceRecord, replacements: list[ReviewedReplacement]
) -> ReferenceRecord:
    if record.plain_lyrics is None:
        raise ValueError("Reviewed lyrics require plain lyrics")
    plain = _replace_lines(record.plain_lyrics, replacements, synced=False)
    synced = (
        _replace_lines(record.synced_lyrics, replacements, synced=True)
        if record.synced_lyrics is not None
        else None
    )
    return replace(record, plain_lyrics=plain, synced_lyrics=synced)


def _validate_provenance(source_url: object, reason: object) -> None:
    if (
        not isinstance(source_url, str)
        or not isinstance(reason, str)
        or not reason.strip()
    ):
        raise ValueError("Reviewed lyrics require source and reason")
    parsed = urlsplit(source_url)
    if (
        parsed.scheme not in ("http", "https")
        or not parsed.netloc
        or source_url != source_url.strip()
    ):
        raise ValueError("Reviewed lyrics require an HTTP source URL")


def build_review(
    record: ReferenceRecord,
    replacements: list[ReviewedReplacement],
    source_url: str,
    reason: str,
) -> bytes:
    """Build a manifest only when every correction matches the original record."""
    _validate_provenance(source_url, reason)
    replacements = _validate_replacements(replacements)
    _apply(record, replacements)
    manifest = {
        "version": 1,
        "record": _identity(record),
        "plain_lyrics_sha256": _sha256(record.plain_lyrics),
        "synced_lyrics_sha256": _sha256(record.synced_lyrics),
        "replacements": replacements,
        "source_url": source_url,
        "reason": reason,
    }
    return (
        json.dumps(manifest, ensure_ascii=False, sort_keys=True, indent=2) + "\n"
    ).encode("utf-8")


def apply_review(record: ReferenceRecord, cache: Path) -> ReviewApplication:
    """Apply an exact manifest, or raise ValueError if a present review is stale."""
    path = cache / "reviewed" / f"{record.record_id}.json"
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        return record, None, None
    record_path(path)
    try:
        value = json.loads(data)
        if not isinstance(value, dict) or set(value) != {
            "version",
            "record",
            "plain_lyrics_sha256",
            "synced_lyrics_sha256",
            "replacements",
            "source_url",
            "reason",
        }:
            raise ValueError("Invalid reviewed lyrics manifest")
        if type(value["version"]) is not int or value["version"] != 1:
            raise ValueError("Unsupported reviewed lyrics manifest version")
        identity = value["record"]
        if (
            not isinstance(identity, dict)
            or type(identity.get("record_id")) is not int
            or type(identity.get("instrumental")) is not bool
            or type(identity.get("duration_s")) not in (int, float)
            or identity != _identity(record)
        ):
            raise ValueError("Reviewed lyrics recording metadata mismatch")
        if value["plain_lyrics_sha256"] != _sha256(record.plain_lyrics) or value[
            "synced_lyrics_sha256"
        ] != _sha256(record.synced_lyrics):
            raise ValueError("Reviewed lyrics provider content mismatch")
        _validate_provenance(value["source_url"], value["reason"])
        replacements = _validate_replacements(value["replacements"])
        corrected = _apply(record, replacements)
        return corrected, value["source_url"], hashlib.sha256(data).hexdigest()
    except (UnicodeDecodeError, json.JSONDecodeError, TypeError, KeyError) as exc:
        raise ValueError("Invalid reviewed lyrics manifest") from exc
