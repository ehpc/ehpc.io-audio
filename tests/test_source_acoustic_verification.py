"""Source proposals require independent same-audio evidence before publication."""

from dataclasses import asdict, replace
from typing import TYPE_CHECKING, cast

import numpy as np
import pytest

from separator.lyric_sources import SourceEvidence, SourceLine, SourceLookup
from separator.lyrics import Transcript, TranscriptWord
from separator.lyrics_reference import (
    AcousticEvidence,
    ReferenceLine,
    ReferencePhrase,
    ReferenceReview,
    apply_reference,
    reference_review_from_dict,
    reuse_exact_asr_candidates,
)
from separator.transcribe import SAMPLE_RATE, align_reference_acoustics

if TYPE_CHECKING:
    from separator.align_lyrics import VocalAligner


OLD = "amber lanterns fade"
NEW = "amber lanterns glow"
URLS = ["https://one.example/song", "https://two.example/song"]


def fixture_review(old=OLD, new=NEW, indices=(0,)):
    sources = tuple(
        SourceEvidence(
            url,
            "Song",
            "a" * 64,
            "Artist",
            "Song",
            "Artist - Song",
            tuple(SourceLine(index, new, new) for index in indices),
        )
        for url in URLS
    )
    line = ReferenceLine(
        new,
        provider_text=old,
        proposed_text=new,
        source_urls=URLS,
        verification_status="conflict",
        provider_start_s=1,
        provider_end_s=5,
    )
    return ReferenceReview(
        "matched",
        "test",
        lines=[line for _ in indices],
        source_verification=SourceLookup("matched", "test", sources=sources),
    )


def word_list(text, start=1, score=0.8):
    return [
        TranscriptWord(start + i, start + i + 0.8, word, alignment_score=score)
        for i, word in enumerate(text.split())
    ]


def evidence(alternative=OLD, canonical=-1.0, other=-1.1):
    return AcousticEvidence(canonical, other, NEW, 100, alternative, 0, 10)


def assert_positions_valid(result):
    for position in result.canonical_word_positions:
        line = result.reference.lines[position.reference_line_index]
        assert (
            result.words[position.word_index].text
            == line.text.split()[position.reference_token_index]
        )


@pytest.mark.parametrize(
    "proof,score",
    [
        (None, 0.8),
        (evidence(other=-1.01), 0.8),
        (evidence(other=-0.9), 0.8),
        (evidence(canonical=float("nan")), 0.8),
        (evidence(alternative=NEW), 0.8),
        (evidence(), 0.05),
    ],
)
def test_unproven_proposal_restores_provider_without_candidate_positions(proof, score):
    review = fixture_review()
    raw = word_list(NEW)
    result = apply_reference(
        Transcript(words=raw),
        review,
        {0: word_list(NEW, score=score)},
        {0: proof} if proof else {},
    )
    assert result.reference is not None
    line = result.reference.lines[0]
    assert (line.text, line.proposed_text, line.verification_status) == (
        OLD,
        NEW,
        "conflict",
    )
    assert line.status == "unconfirmed" and line.start_s is None and line.end_s is None
    assert line.provider_start_s == 1 and line.provider_end_s == 5
    assert result.reference.original_words == raw
    assert result.canonical_word_positions == []
    assert_positions_valid(result)


def test_strong_sources_and_acoustics_publish_even_when_asr_repeats_old_text():
    raw = word_list(OLD)
    result = apply_reference(
        Transcript(words=raw),
        fixture_review(),
        {0: word_list(NEW)},
        {0: replace(evidence(), recognized_text=OLD)},
    )
    assert result.reference is not None
    line = result.reference.lines[0]
    assert line.text == NEW and line.verification_status == "acoustically_verified"
    assert line.status == "aligned" and "source" in line.reason
    assert result.reference.original_words == raw
    assert_positions_valid(result)
    assert any(
        result.words[p.word_index].text == "glow"
        for p in result.canonical_word_positions
    )


def test_distinct_urls_on_same_host_or_unmatched_sources_are_insufficient():
    review = fixture_review()
    assert review.source_verification is not None
    source = review.source_verification.sources[0]
    duplicate = replace(source, url="https://www.one.example/another")
    line = replace(review.lines[0], source_urls=[source.url, duplicate.url])
    lookup = replace(review.source_verification, sources=(source, duplicate))
    result = apply_reference(
        Transcript(),
        replace(review, lines=[line], source_verification=lookup),
        {0: word_list(NEW)},
        {0: evidence()},
    )
    assert result.reference is not None
    assert result.reference.lines[0].text == OLD
    mismatch = replace(duplicate, url=URLS[1], lines=(SourceLine(0, OLD, OLD),))
    result = apply_reference(
        Transcript(),
        replace(
            review, source_verification=replace(lookup, sources=(source, mismatch))
        ),
        {0: word_list(NEW)},
        {0: evidence()},
    )
    assert result.reference is not None
    assert result.reference.lines[0].text == OLD


def test_repeated_lines_are_verified_independently_and_positions_remain_valid():
    review = fixture_review(indices=(0, 1))
    result = apply_reference(
        Transcript(),
        review,
        {0: word_list(NEW), 1: word_list(NEW, 6)},
        {0: evidence(), 1: evidence(other=-0.9)},
    )
    assert result.reference is not None
    assert [line.text for line in result.reference.lines] == [NEW, OLD]
    assert [line.verification_status for line in result.reference.lines] == [
        "acoustically_verified",
        "conflict",
    ]
    assert_positions_valid(result)
    assert all(p.reference_line_index == 0 for p in result.canonical_word_positions)


def test_cjk_correction_requires_the_same_source_and_acoustic_proof():
    old, new = "星が 消える", "星が 輝く"
    review = fixture_review(old, new)
    proof = replace(evidence(alternative=old), recognized_text=old)
    result = apply_reference(
        Transcript(words=word_list(old)), review, {0: word_list(new)}, {0: proof}
    )
    assert result.reference is not None
    assert result.reference.lines[0].text == new
    assert result.reference.lines[0].verification_status == "acoustically_verified"
    assert_positions_valid(result)


def test_conflicting_sources_without_proposal_do_not_become_verified_by_asr():
    line = ReferenceLine(OLD, verification_status="conflict")
    result = apply_reference(
        Transcript(words=word_list(OLD)),
        ReferenceReview("matched", "test", lines=[line]),
        {0: word_list(OLD)},
    )
    assert result.reference is not None
    assert result.reference.lines[0].text == OLD
    assert result.reference.lines[0].verification_status == "conflict"


def test_legacy_and_source_review_roundtrip():
    old = reference_review_from_dict(
        {"status": "matched", "reason": "old", "lines": [{"text": OLD}]}
    )
    assert old.source_verification is None
    assert old.lines[0].verification_status == "unchecked"
    review = replace(
        fixture_review(),
        source_verification_checked_at=100,
        source_verification_expires_at=200,
    )
    assert reference_review_from_dict(asdict(review)) == review


def test_provisional_candidate_never_reuses_asr_even_with_provider_priors():
    raw = word_list(NEW)
    review = replace(fixture_review(), provider_timing_status="validated")
    aligned, reused = reuse_exact_asr_candidates(Transcript(words=raw), review, {}, raw)
    assert aligned == {} and reused == set()


@pytest.mark.parametrize("old,new", [(OLD, NEW), ("星が 消える", "星が 輝く")])
def test_acoustic_challenge_uses_original_text_on_same_frames(old, new):
    class Aligner:
        def __init__(self):
            self.calls = []
            self.emission = np.zeros((100, 2))

        def emissions(self, audio):
            return self.emission, 0.1

        def align(self, emission, frame_s, text, start):
            return word_list(text)

        def log_score(self, emission, text):
            self.calls.append((emission, text))
            return -1 if text == new else -1.1

    aligner = Aligner()
    review = fixture_review(old, new)
    phrase = ReferencePhrase([0], 0, 10, new, [new])
    aligned, scores = align_reference_acoustics(
        np.zeros(10 * SAMPLE_RATE), cast("VocalAligner", aligner), review, [phrase]
    )
    assert aligned[0] and scores[0].alternative_text == old
    assert [text for _, text in aligner.calls] == [new, old]
    assert all(frames is aligner.emission for frames, _ in aligner.calls)
