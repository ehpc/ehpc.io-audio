"""Project converted display text without changing lyric or pitch evidence."""

import re

from backend.lyric_view_types import (
    LyricViewDocument,
    LyricViewMode,
    LyricViewResult,
    LyricViewRow,
    LyricViewUnit,
    display_key,
)
from backend.models import JobRecord, header_title, pitched_lyrics_available
from separator.audio import transposed_key
from separator.lyrics import (
    LyricDisplayLine,
    ordered_lyric_lines,
    transcript_export_text,
)
from separator.pitch import pitch_from_json
from separator.pitched_lyrics import _printable, pitched_lyrics_tracks

# Match the original spelling and boundaries of the karaoke lexical tokens.
_LEXICAL = re.compile(r"[^\W_]+(?:['\u2019][^\W_]+)*", re.UNICODE)


def _source_rows(job: JobRecord) -> tuple[list[LyricViewRow], list[LyricDisplayLine]]:
    transcript = job.transcript
    if transcript is None:
        return [], []
    lines: list[LyricDisplayLine] = []

    def marker(line: LyricDisplayLine) -> str:
        lines.append(line)
        return f"\0{len(lines) - 1}\0\n"

    body = transcript_export_text(transcript, marker, title=header_title(job.title))
    rows = []
    for row in body.splitlines():
        match = re.fullmatch(r"\0(\d+)\0", row)
        if match:
            line = lines[int(match.group(1))]
            rows.append(
                LyricViewRow(
                    source=line.text,
                    prefix=f"[{line.prefix}] ",
                    key=display_key(line.text) if line.text.strip() else None,
                    text=line.text,
                )
            )
        else:
            rows.append(LyricViewRow(source=row, text=row))
    return rows, lines


def build_document(job: JobRecord, mode: LyricViewMode) -> LyricViewDocument:
    """Gather deduplicated conversion units in canonical display order."""
    _, lines = _source_rows(job)
    units: dict[str, LyricViewUnit] = {}

    def add(text: str, context: str, key: str | None = None) -> None:
        if text.strip():
            key = key or display_key(text, context)
            units.setdefault(key, LyricViewUnit(key, text, context))

    for line in lines:
        add(line.text, line.text)
        if mode != "english":
            for match in _LEXICAL.finditer(line.text):
                add(match.group(), line.text)
            for cell in re.findall(r"\S+", _printable(line.text)):
                add(cell, line.text)

    if mode != "english":
        transcript = job.transcript
        pitch = pitch_from_json(job.pitch_json) if job.pitch_json else None
        contexts: dict[int, str] = {}
        if transcript is not None:
            projections = ordered_lyric_lines(transcript)
            for line in projections:
                for word in line.words:
                    contexts.setdefault(word.word_index, line.text)
            for index, word in enumerate(transcript.words):
                if index not in contexts:
                    containing = [
                        line.text
                        for line in projections
                        if line.source_kind in {"segment", "asr-extra", "asr-word"}
                        and line.onset_s is not None
                        and line.end_s is not None
                        and line.onset_s <= word.start_s
                        and word.end_s <= line.end_s
                    ]
                    if len(containing) == 1:
                        contexts[index] = containing[0]
                add(word.text, contexts.get(index, word.text), display_key(word.text))
        if pitch is not None:
            for word in pitch.words:
                context = word.text
                if transcript is not None:
                    rate = pitch.tempo_percent / 100
                    for index, source in enumerate(transcript.words):
                        if (
                            source.text == word.text
                            and abs(source.start_s / rate - word.start_s) < 0.001
                            and abs(source.end_s / rate - word.end_s) < 0.001
                        ):
                            context = contexts.get(index, word.text)
                            break
                add(word.text, context, display_key(word.text))

    return LyricViewDocument(
        language=job.transcript.language if job.transcript is not None else None,
        context="\n".join(line.text for line in lines),
        units=list(units.values()),
    )


def render_document(
    job: JobRecord, mode: LyricViewMode, values: dict[str, str]
) -> LyricViewResult:
    """Render source rows and, for romanization, reflow original pitch cells."""
    document = build_document(job, mode)
    missing = [unit.key for unit in document.units if unit.key not in values]
    if missing:
        raise ValueError(f"Missing lyric view value for {missing[0]}")
    rows, _ = _source_rows(job)
    for row in rows:
        if row.key is not None:
            row.text = values[row.key]

    tracks = []
    if mode != "english" and pitched_lyrics_available(job):
        assert job.transcript is not None and job.pitch_json is not None
        pitch = pitch_from_json(job.pitch_json)
        tracks = pitched_lyrics_tracks(
            job.transcript,
            pitch,
            title=header_title(job.title),
            output_key=transposed_key(job.original_key, job.options.pitch_semitones),
            display_text=lambda text, context: values[display_key(text, context)],
        )
    return LyricViewResult(
        work_id=job.id,
        revision=job.result_generation,
        mode=mode,
        language=document.language,
        values=values,
        rows=rows,
        pitched_lyrics=tracks,
    )
