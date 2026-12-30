from copy import deepcopy

import pytest

from backend.lyric_view_document import build_document, render_document
from backend.lyric_view_types import display_key
from backend.models import JobRecord, JobStatus
from separator.lyrics import (
    Transcript,
    TranscriptSegment,
    TranscriptWord,
    UntimedRecognition,
)
from separator.lyrics_reference import ReferenceLine, ReferenceReview
from separator.options import SeparationOptions
from separator.pitch import (
    PitchAnalysis,
    PitchNote,
    PitchTrack,
    pitch_to_json,
    transform_analysis,
)
from separator.pitched_lyrics import pitched_lyrics_text


def job_for(transcript=None, pitch=None):
    return JobRecord(
        id=7,
        session_id="session",
        status=JobStatus.DONE,
        source_type="upload",
        source_value="song",
        title="Title.wav",
        options=SeparationOptions(detect_pitch=True),
        modal_call_id=None,
        result_manifest=None,
        error_message=None,
        created_at=0,
        started_at=None,
        finished_at=None,
        transcript=transcript,
        pitch_json=pitch_to_json(pitch) if pitch else None,
        result_generation="rev",
    )


@pytest.mark.parametrize(
    ("mode", "language", "line", "word"),
    [
        ("romaji", "ja", "今日、 は 今日", "今日"),
        ("pinyin", "zh", "你好\uff0c 世界", "你好"),
        ("revised", "ko", "안녕, 세상", "안녕"),
    ],
)
def test_contextual_tokens_cells_and_global_words(mode, language, line, word):
    transcript = Transcript(
        language=language,
        segments=[TranscriptSegment(1, 3, line)],
        words=[TranscriptWord(1, 2, word)],
    )
    doc = build_document(job_for(transcript), mode)
    units = {unit.key: unit for unit in doc.units}
    assert doc.context == line
    assert doc.language == language
    assert display_key(line) in units
    assert display_key(word, line) in units
    assert display_key(line.split()[0], line) in units
    assert units[display_key(word)].context == line
    assert len(units) == len(doc.units)


def test_repeated_lines_untimed_structure_and_english_are_line_only():
    transcript = Transcript(
        language="ja",
        reference=ReferenceReview(
            "matched",
            "test",
            lines=[
                ReferenceLine("同じ 行"),
                ReferenceLine("同じ 行"),
                ReferenceLine("次の 行", group=1),
            ],
        ),
    )
    job = job_for(transcript)
    before = deepcopy(job)
    english = build_document(job, "english")
    assert english.context == "同じ 行\n同じ 行\n次の 行"
    assert {unit.text for unit in english.units} == {"同じ 行", "次の 行"}
    values = {
        unit.key: "translation " + str(index)
        for index, unit in enumerate(english.units)
    }
    result = render_document(job, "english", values)
    lyric_rows = [row for row in result.rows if row.key]
    assert [row.source for row in lyric_rows] == ["同じ 行", "同じ 行", "次の 行"]
    assert [row.prefix for row in lyric_rows] == ["[??:??] "] * 3
    assert lyric_rows[0].text == lyric_rows[1].text
    assert any(row.source == "" and row.key is None for row in result.rows)
    assert result.pitched_lyrics == []
    assert all("[" not in row.text for row in lyric_rows)
    assert job == before
    with pytest.raises(ValueError, match="Missing lyric view value"):
        render_document(job, "english", {})


def test_timed_rows_and_untimed_provenance_remain_original():
    transcript = Transcript(
        segments=[TranscriptSegment(62, 64, "歌 う")],
        untimed=[UntimedRecognition("終わり", "no evidence")],
    )
    job = job_for(transcript)
    doc = build_document(job, "romaji")
    values = {unit.key: "converted" for unit in doc.units}
    rows = render_document(job, "romaji", values).rows
    assert [(r.prefix, r.source, r.text) for r in rows if r.key] == [
        ("[01:02] ", "歌 う", "converted"),
        ("[??:??] ", "終わり", "converted"),
    ]
    assert any(r.text == "[Alignment unavailable: no evidence]" for r in rows)
    assert rows[0].text == "Title"


def test_pitch_cells_reflow_before_alignment_without_mutating_evidence():
    words = [TranscriptWord(1, 2, "你"), TranscriptWord(2, 3, "好\uff0c")]
    transcript = Transcript(
        segments=[TranscriptSegment(1, 3, "你 好\uff0c")], words=words
    )
    source_pitch = PitchAnalysis(
        4,
        4,
        [
            PitchTrack(
                "lead",
                [
                    PitchNote(1, 1.9, 60, 261, 0.9),
                    PitchNote(2, 2.9, 62, 294, 0.9),
                ],
            )
        ],
    )
    pitch = transform_analysis(source_pitch, 0, 100, words)
    job = job_for(transcript, pitch)
    before = deepcopy(job)
    original = pitched_lyrics_text(transcript, pitch, pitch.tracks[0])
    assert (
        pitched_lyrics_text(
            transcript, pitch, pitch.tracks[0], display_text=lambda text, context: text
        )
        == original
    )
    doc = build_document(job, "pinyin")
    values = {unit.key: unit.text for unit in doc.units}
    values[display_key("你", "你 好\uff0c")] = "a\u0304" * 68
    values[display_key("好\uff0c", "你 好\uff0c")] = "hǎo,"
    result = render_document(job, "pinyin", values)
    text = result.pitched_lyrics[0].text
    lines = text.splitlines()
    first = next(i for i, line in enumerate(lines) if line.startswith("[00:01] "))
    assert lines[first - 1].strip() == "C4"
    assert lines[first].endswith("a\u0304" * 68)
    assert lines[first + 2].strip() == "D4"
    assert lines[first + 3].strip() == "hǎo,"
    assert job == before
    assert pitch_to_json(pitch) == job.pitch_json
    english = build_document(job, "english")
    result = render_document(job, "english", {u.key: "Hello" for u in english.units})
    assert result.pitched_lyrics == []


def test_historical_pitch_words_without_transcript():
    pitch = PitchAnalysis(
        2, 2, [PitchTrack("vocals", [])], words=[TranscriptWord(0, 1, "사랑")]
    )
    job = job_for(pitch=pitch)
    doc = build_document(job, "revised")
    assert [(u.key, u.context) for u in doc.units] == [(display_key("사랑"), "사랑")]
    assert build_document(job, "english").units == []
    assert render_document(job, "revised", {doc.units[0].key: "sarang"}).rows == []


def test_split_asr_words_use_each_cue_as_conversion_context():
    text = (
        "오늘 밤에는 조용한 강가에서 작은 별들이 반짝이고 "
        "은빛 나뭇잎들이 부드러운 바람 따라 천천히 춤을 춥니다"
    )
    words = [
        TranscriptWord(i + 1, i + 1.6, token) for i, token in enumerate(text.split())
    ]
    transcript = Transcript(
        language="ko", segments=[TranscriptSegment(0, 30, text)], words=words
    )
    doc = build_document(job_for(transcript), "revised")
    rows = [
        row
        for row in render_document(
            job_for(transcript), "revised", {unit.key: unit.text for unit in doc.units}
        ).rows
        if row.key
    ]
    assert len(rows) > 1
    assert "".join(row.source for row in rows) == text
    units = {unit.key: unit for unit in doc.units}
    for row in rows:
        assert display_key(row.source) in units
        for token in row.source.split():
            assert units[display_key(token, row.source)].context == row.source
