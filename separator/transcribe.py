"""Isolated singing ASR, followed by independently checked reference alignment.

Qwen sees no reference/song identity during recognition. MMS CTC then aligns
candidate text to audio; failed/unsupported alignment never invents timestamps.
"""

# Heavy imports stay within the concrete producers, after cache lookup.
# ruff: noqa: PLC0415
from __future__ import annotations

import math
import re
from dataclasses import replace
from difflib import SequenceMatcher
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    import numpy as np

    from separator.align_lyrics import VocalAligner

from separator import cache_versions
from separator.cache_versions import ASR_SAMPLE_RATE as SAMPLE_RATE
from separator.lyrics import (
    RecognitionChunk,
    TranscriptWord,
)
from separator.lyrics_reference import (
    AcousticEvidence,
    ReferencePhrase,
    ReferenceReview,
    counterfactual_line,
    tokens,
)

MODEL = cache_versions.QWEN_MODEL


def _windows(audio: np.ndarray) -> list[tuple[int, int]]:
    """Full-track 25s recognition contexts, with no speech VAD or lyric prompts."""
    size = 25 * SAMPLE_RATE
    return [
        (start, min(len(audio), start + size)) for start in range(0, len(audio), size)
    ]


def _load_audio(source: Path) -> tuple[np.ndarray, int]:
    import librosa  # ty: ignore[unresolved-import]

    return librosa.load(str(source), sr=SAMPLE_RATE, mono=True)


def _load_aligner(model_cache: Path) -> VocalAligner:
    import torchaudio  # ty: ignore[unresolved-import]

    # Torchaudio otherwise downloads a missing checkpoint despite offline
    # Hugging Face settings. Require the prepared bundle before importing it.
    checkpoint = Path(torchaudio.pipelines.MMS_FA._path).name
    if not (model_cache / "torch" / "checkpoints" / checkpoint).is_file():
        raise FileNotFoundError(f"Alignment model must be prepared: {checkpoint}")
    from separator.align_lyrics import VocalAligner

    return VocalAligner(model_cache)


def _hangul(text: str) -> str:
    return "".join(char for char in text if "\uac00" <= char <= "\ud7a3")


def _repeated_latin(text: str) -> bool:
    words = re.findall(r"[a-z]+", text.lower())
    # Limit mixed-script challenges to dominant repeated phrases, not ordinary
    # code-switching. Repetition alone is not evidence for replacing lyrics.
    return any(
        sum(
            words[i : i + size] == words[start : start + size]
            for i in range(start, len(words) - size + 1, size)
        )
        * size
        >= max(3 * size, len(words) * 0.75)
        for size in range(1, min(6, len(words) // 3 + 1))
        for start in range(size)
    )


def _korean_challenge_indices(chunks: list[RecognitionChunk]) -> list[int]:
    """Challenge suspect windows only after repeated independent Hangul evidence."""
    counts = [len(_hangul(chunk.text)) for chunk in chunks]
    if sum(count >= 8 for count in counts) < 3 or sum(counts) < 40:
        return []
    return [
        index
        for index, chunk in enumerate(chunks)
        if sum(char.isascii() and char.isalpha() for char in chunk.text) >= 8
        and (counts[index] == 0 or _repeated_latin(chunk.text))
    ]


def _choose_korean_hypotheses(
    audio: np.ndarray,
    windows: list[tuple[int, int]],
    chunks: list[RecognitionChunk],
    indices: list[int],
    alternatives: list,
    aligner: VocalAligner,
) -> list[RecognitionChunk]:
    """Select only alternatives supported on the same entire acoustic context."""
    selected = list(chunks)
    for index, alternative in zip(indices, alternatives, strict=True):
        chunk = chunks[index]
        start, end = windows[index]
        emission, frame_s = aligner.emissions(audio[start:end])
        raw_score = aligner.log_score(emission, chunk.text)
        alternative_score = aligner.log_score(emission, alternative.text)
        raw_hangul = _hangul(chunk.text)
        alternative_hangul = _hangul(alternative.text)
        finite = math.isfinite(raw_score) and math.isfinite(alternative_score)
        if raw_hangul:
            matcher = SequenceMatcher(
                None, raw_hangul, alternative_hangul, autojunk=False
            )
            retained = sum(block.size for block in matcher.get_matching_blocks())
            comparable_mixed = retained >= 0.9 * len(raw_hangul)
        else:
            comparable_mixed = True
        raw_support = alt_support = None
        accept = False
        if finite and alternative_hangul and comparable_mixed:
            raw_support, alt_support = aligner.compare_token_support(
                emission, chunk.text, alternative.text
            )
            raw_frames = raw_support.supported_frames
            raw_tokens = raw_support.total_tokens
            alt_frames = alt_support.supported_frames
            alt_tokens = alt_support.supported_tokens
            total_tokens = alt_support.total_tokens
            # Do not discard any supported Latin from a mixed passage.
            # Forced labels count only where they beat blank and every other
            # non-wildcard label; arbitrary extra text gains no blank support.
            support_win = (
                total_tokens > 0
                and alt_tokens / total_tokens >= 0.30
                and alt_frames >= 1.5 * raw_frames
                and (alt_frames - raw_frames) * frame_s >= 0.5
            )
            # Whole-window CTC scores are comparable only for similarly sized
            # targets. Require a CTC gain and strictly more supported frames;
            # absolute occupancy varies with the voice and resampling.
            comparable_win = (
                raw_tokens > 0
                and 0.65 * raw_tokens <= total_tokens <= 1.5 * raw_tokens
                and alt_frames > raw_frames
                and (alternative_score - raw_score) * emission.shape[0] >= 10
            )
            accept = (not raw_hangul or raw_support.supported_latin_frames == 0) and (
                support_win or comparable_win
            )
        selected[index] = replace(
            chunk,
            text=alternative.text if accept else chunk.text,
            language=alternative.language if accept else chunk.language,
            raw_text=chunk.text,
            raw_language=chunk.language,
            language_policy="korean-acoustic-comparison-v3",
            alternative_text=alternative.text,
            alternative_language=alternative.language,
            raw_score=raw_score if math.isfinite(raw_score) else None,
            alternative_score=alternative_score
            if math.isfinite(alternative_score)
            else None,
            raw_support=raw_support._asdict() if raw_support is not None else None,
            alternative_support=alt_support._asdict()
            if alt_support is not None
            else None,
            support_frame_s=frame_s if raw_support is not None else None,
        )
    return selected


def _recognize_windows(
    audio: np.ndarray,
    sample_rate: int,
    windows: list[tuple[int, int]],
    model_cache: Path,
) -> list[RecognitionChunk]:
    import torch  # ty: ignore[unresolved-import]
    from qwen_asr import Qwen3ASRModel  # ty: ignore[unresolved-import]

    model = Qwen3ASRModel.from_pretrained(
        MODEL,
        revision=cache_versions.QWEN_REVISION,
        dtype=torch.bfloat16,
        device_map="cuda:0",
        max_inference_batch_size=2,
        max_new_tokens=512,
    )
    try:
        results = model.transcribe(
            audio=[(audio[start:end], sample_rate) for start, end in windows]
        )
        chunks = [
            RecognitionChunk(
                start / sample_rate,
                end / sample_rate,
                start / sample_rate,
                end / sample_rate,
                result.text,
                result.language,
            )
            for (start, end), result in zip(windows, results, strict=True)
        ]
        indices = _korean_challenge_indices(chunks)
        alternatives = (
            model.transcribe(
                audio=[
                    (audio[windows[i][0] : windows[i][1]], sample_rate) for i in indices
                ],
                language="Korean",
            )
            if indices
            else []
        )
    finally:
        del model
        torch.cuda.empty_cache()
    if indices:
        aligner = _load_aligner(model_cache)
        try:
            chunks = _choose_korean_hypotheses(
                audio, windows, chunks, indices, alternatives, aligner
            )
        finally:
            del aligner
            torch.cuda.empty_cache()
    return chunks


def align_reference_acoustics(
    audio: np.ndarray,
    aligner: VocalAligner,
    review: ReferenceReview,
    phrases: list[ReferencePhrase],
) -> tuple[dict[int, list[TranscriptWord]], dict[int, AcousticEvidence]]:
    """Measure prepared reference candidates without planning or acceptance."""
    duration_s = len(audio) / SAMPLE_RATE
    aligned_lines = {}
    acoustic_evidence = {}
    previous_candidate_end = 0.0
    for phrase in phrases:
        start = round(phrase.start_s * SAMPLE_RATE)
        end = min(len(audio), round(phrase.end_s * SAMPLE_RATE))
        context_start = start / SAMPLE_RATE
        emission, frame_s = aligner.emissions(audio[start:end])
        canonical_lines = [review.lines[index].text for index in phrase.line_indices]
        candidate = aligner.align(emission, frame_s, phrase.text, context_start)
        if [token for word in candidate for token in tokens(word.text)] != tokens(
            phrase.text
        ):
            continue
        phrase_score = aligner.log_score(emission, phrase.text)
        cursor = 0
        for position, index in enumerate(phrase.line_indices):
            line = review.lines[index]
            count = len(tokens(line.text))
            line_words = candidate[cursor : cursor + count]
            cursor += count
            alternative_text = (
                line.provider_text
                if line.provider_text is not None
                and tokens(line.provider_text) != tokens(line.text)
                else counterfactual_line(
                    line.text,
                    phrase.recognized_lines[position],
                )
            )
            if (
                review.provider_timing_status == "validated"
                and line.provider_start_s is not None
                and line.provider_end_s is not None
            ):
                line_words = aligner.search(
                    emission,
                    frame_s,
                    line.text,
                    context_start,
                    max(previous_candidate_end, line.provider_start_s - 0.75),
                    min(duration_s, line.provider_end_s + 0.75),
                )
                if len(line_words) != count:
                    continue
                # The acoustic model still sees the complete 20-30s phrase.
                # Compare both hypotheses on the SAME measured phone-frame
                # interval, never target-word/character-normalized scores.
                score_start = max(context_start, line_words[0].start_s - 0.15)
                score_end = min(end / SAMPLE_RATE, line_words[-1].end_s + 0.15)
                first = max(0, round((score_start - context_start) / frame_s))
                last = min(
                    emission.shape[0], round((score_end - context_start) / frame_s)
                )
                scored = emission[first:last]
                canonical_score = aligner.log_score(scored, line.text)
                alternative_score = aligner.log_score(scored, alternative_text)
                frame_count = last - first
            else:
                canonical_score = phrase_score
                alternative = list(canonical_lines)
                alternative[position] = alternative_text
                alternative_score = aligner.log_score(emission, "\n".join(alternative))
                frame_count = emission.shape[0]
                score_start, score_end = context_start, end / SAMPLE_RATE
            if len(line_words) != count:
                continue
            aligned_lines[index] = line_words
            previous_candidate_end = line_words[-1].end_s
            if math.isfinite(canonical_score) and math.isfinite(alternative_score):
                acoustic_evidence[index] = AcousticEvidence(
                    canonical_score,
                    alternative_score,
                    phrase.recognized_lines[position],
                    frame_count,
                    alternative_text,
                    score_start,
                    score_end,
                )
    return aligned_lines, acoustic_evidence
