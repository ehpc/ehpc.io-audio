"""Compare extractive web witnesses before independently measuring lyric candidates."""

from __future__ import annotations

import json
import time
from dataclasses import asdict, replace
from pathlib import Path
from urllib.parse import urlsplit

from separator.artifact_cache import atomic_write, cache_key, locked, record_path
from separator.lyric_sources import (
    MAX_LINES,
    SOURCE_MODEL,
    SOURCE_POLICY,
    SourceEvidence,
    SourceLookup,
    retrieve_sources,
    source_lookup_from_dict,
)
from separator.lyrics_reference import (
    ReferenceMetadata,
    ReferenceReview,
    normalize,
    tokens,
)

VERIFICATION_POLICY = "extractive-two-site-acoustic-v1"
_SUCCESS_TTL = 7 * 24 * 3600
_RETRY_TTL = 15 * 60


def source_family(url: str) -> str:
    """Conservatively collapse subdomains; multi-label public suffixes undercount."""
    host = (urlsplit(url).hostname or "").casefold().rstrip(".")
    return ".".join(host.split(".")[-2:])


def _lookup(metadata: ReferenceMetadata, lines: list[str]) -> SourceLookup:
    # Repeated choruses share one query, but every original occurrence retains evidence.
    unique: list[str] = []
    occurrences: dict[str, list[int]] = {}
    for index, line in enumerate(lines):
        key = normalize(line)
        if key not in occurrences:
            occurrences[key] = []
            unique.append(line)
        occurrences[key].append(index)
    sources: list[SourceEvidence] = []
    failures = []
    for start in range(0, len(unique), MAX_LINES):
        batch = unique[start : start + MAX_LINES]
        result = retrieve_sources(metadata, batch)
        if result.status != "matched":
            failures.append(result)
        for source in result.sources:
            expanded = tuple(
                replace(line, line_index=index)
                for line in source.lines
                for index in occurrences[normalize(batch[line.line_index])]
            )
            sources.append(replace(source, lines=expanded))
    if sources:
        return SourceLookup(
            "matched",
            "Extractive website witnesses retrieved; "
            "agreements are not proof of sung words."
            + (" Some searches did not return usable evidence." if failures else ""),
            sources=tuple(sources),
        )
    if failures:
        priority = {"no_evidence": 0, "unavailable": 1, "invalid": 2}
        return max(failures, key=lambda result: priority.get(result.status, -1))
    return SourceLookup(
        "no_evidence", "No lyric lines are available for source comparison."
    )


def prepare_source_verification(
    review: ReferenceReview,
    metadata: ReferenceMetadata | None,
    cache: Path,
    *,
    now: float | None = None,
) -> ReferenceReview:
    """Prepare candidates, never certify or rewrite words without audio evidence."""
    checked_at = time.time() if now is None else now
    key = cache_key(
        VERIFICATION_POLICY,
        SOURCE_POLICY,
        SOURCE_MODEL,
        asdict(metadata) if metadata is not None else None,
        [line.text for line in review.lines],
        review.reviewed_sha256,
    )
    path = cache / f"{key}.json"
    with locked(path):
        try:
            record_path(path)
            saved = json.loads(path.read_text("utf-8"))
            expires_at = saved["expires_at"]
            saved_checked = saved["checked_at"]
            if (
                saved["policy"] != VERIFICATION_POLICY
                or not isinstance(expires_at, (int, float))
                or not isinstance(saved_checked, (int, float))
                or not saved_checked <= checked_at < expires_at
            ):
                raise ValueError("Source comparison expired")
            lookup = source_lookup_from_dict(saved["lookup"])
            if lookup.policy != SOURCE_POLICY or lookup.model != SOURCE_MODEL:
                raise ValueError("Source producer changed")
            checked_at = saved_checked
        except (OSError, ValueError, TypeError, KeyError):
            lookup = (
                _lookup(metadata, [line.text for line in review.lines])
                if metadata is not None and review.lines
                else SourceLookup(
                    "no_evidence",
                    "No matched reference or credible metadata; "
                    "words remain unchecked.",
                )
            )
            expires_at = checked_at + (
                _SUCCESS_TTL if lookup.status == "matched" else _RETRY_TTL
            )
            atomic_write(
                path,
                json.dumps(
                    {
                        "policy": VERIFICATION_POLICY,
                        "checked_at": checked_at,
                        "expires_at": expires_at,
                        "lookup": asdict(lookup),
                    },
                    ensure_ascii=False,
                ).encode(),
            )
            record_path(path)
    lines = []
    for index, line in enumerate(review.lines):
        variants: dict[tuple[str, ...], dict[str, str]] = {}
        spellings: dict[tuple[str, ...], str] = {}
        for source in lookup.sources:
            for evidence in source.lines:
                if evidence.line_index != index:
                    continue
                key = tuple(tokens(evidence.text))
                if not key:
                    continue
                variants.setdefault(key, {})[source_family(source.url)] = source.url
                spellings.setdefault(key, evidence.text)
        original = tuple(tokens(line.text))
        winners = [key for key, sites in variants.items() if len(sites) >= 2]
        selected = winners[0] if len(winners) == 1 else None
        urls = sorted({url for sites in variants.values() for url in sites.values()})
        conflict = bool(variants and any(key != original for key in variants))
        if selected is not None and selected != original and not review.reviewed_sha256:
            lines.append(
                replace(
                    line,
                    text=spellings[selected],
                    provider_text=line.text,
                    proposed_text=spellings[selected],
                    source_urls=sorted(variants[selected].values()),
                    verification_status="conflict",
                )
            )
        else:
            lines.append(
                replace(
                    line,
                    source_urls=urls,
                    verification_status=(
                        "conflict"
                        if conflict
                        else "corroborated"
                        if selected == original
                        else "unchecked"
                    ),
                )
            )
    return replace(
        review,
        lines=lines,
        source_verification=lookup,
        source_verification_checked_at=checked_at,
        source_verification_expires_at=expires_at,
    )
