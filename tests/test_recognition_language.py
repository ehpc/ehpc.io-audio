"""Language consistency uses repeated source evidence and acoustic comparisons."""

import json
import sys
from dataclasses import asdict
from types import SimpleNamespace
from typing import TYPE_CHECKING, cast

import numpy as np
import pytest

from separator import transcribe
from separator.lyrics import RecognitionChunk, TokenSupport
from separator.transcribe import _choose_korean_hypotheses, _korean_challenge_indices

if TYPE_CHECKING:
    from separator.align_lyrics import VocalAligner


def chunk(index, text, language="English"):
    return RecognitionChunk(
        index * 25, (index + 1) * 25, index * 25, (index + 1) * 25, text, language
    )


class Aligner:
    def __init__(self, scores, supports=None, frame_s=0.25):
        self.scores = scores
        self.supports = supports or {}
        self.frame_s = frame_s
        self.contexts = []

    def emissions(self, audio):
        self.contexts.append(audio)
        return SimpleNamespace(shape=(1249,)), self.frame_s

    def log_score(self, emission, text):
        return self.scores[text]

    def compare_token_support(self, emission, raw, alternative):
        def with_latin(value):
            return TokenSupport(
                value[0], value[1], value[2], value[3] if len(value) == 4 else 0
            )

        return (
            with_latin(self.supports.get(raw, (10, 10, 10))),
            with_latin(self.supports.get(alternative, (10, 10, 10))),
        )


def test_repeated_korean_evidence_challenges_only_latin_windows():
    texts = [
        "가나다라마바사아자차카타파하",
        "some English and 한국어",
        "가나다라마바사아자차카타파하",
        "가나다라마바사아자차카타파하",
        "I know you love me",
        "",
    ]
    chunks = [chunk(i, text) for i, text in enumerate(texts)]
    assert _korean_challenge_indices(chunks) == [4]
    assert not _korean_challenge_indices(
        [chunk(0, "Hello my darling"), chunk(1, "가나다라마바사아")]
    )
    assert not _korean_challenge_indices(
        [chunk(0, "hello there"), chunk(1, "good morning")]
    )


def test_mixed_repetition_is_challenged_but_normal_code_switching_is_not():
    chunks = [
        chunk(0, "가나다라마바사아자차카타파하"),
        chunk(1, "가나다라마바사아자차카타파하"),
        chunk(2, "가나다라마바사아자차카타파하"),
        chunk(3, "It is snow. It is snow. It is snow. It is snow. 난 알아요 이 밤이"),
        chunk(4, "I love you baby 난 알아요 이 밤이"),
    ]
    assert _korean_challenge_indices(chunks) == [3]


@pytest.mark.parametrize(
    ("raw", "raw_score", "alternative", "alternative_score"),
    [
        (
            "I really liked your words, my dear.",
            -0.1532265,
            "이제는 나도 알 수가 알 수가 있어요 사랑을 한다는 말은 못했어 "
            "어쨌거나 지금은 너무 늦어버렸어 그때 나는 무엇 하고 있었나 "
            "그 미소는 너무 아름다웠어 난 정말 그대 그대 말을 좋아했어 나에게",
            -0.3696557,
        ),
        (
            "I'm just a fool, yeah. I know.",
            -0.1706142,
            "나는 지금 울잖아요 난 알아요 이 밤이 흐르면 울게 돼 "
            "또 나는 무수분들로 하고 "
            "마지막 키스에 슬픈 마음 정말 떠나는 거",
            -0.2574646,
        ),
        (
            "I really liked your words.",
            -0.2624877,
            "어렵다는 편지는 쓰지 않아도 내 너의 시시한 모습을 바라보고 있어요 "
            "아직도 마음속에 내가 있나요 "
            "나는 그대 영원한 난 정말 그대 그대 말을 좋아했어 나에게 이런 슬픔",
            -0.3216619,
        ),
    ],
)
def test_short_english_does_not_win_by_blank_frame_coverage(
    raw, raw_score, alternative, alternative_score
):
    original = chunk(0, raw)
    result = _choose_korean_hypotheses(
        np.zeros(25, dtype=np.float32),
        [(0, 25)],
        [original],
        [0],
        [SimpleNamespace(text=alternative, language="Korean")],
        cast(
            "VocalAligner",
            Aligner(
                {raw: raw_score, alternative: alternative_score},
                {raw: (10, 10, 20), alternative: (80, 80, 100)},
            ),
        ),
    )[0]
    assert result.text == alternative
    assert result.raw_text == raw and result.raw_score == raw_score
    assert result.alternative_text == alternative
    assert result.alternative_score == alternative_score


def test_sparse_outro_rejects_long_korean_with_little_ctc_support():
    raw = "Peace, love, peace, love."
    alternative = "주저말도 나가요, 어기세요 가지마세요, 날치구무잖아요."
    result = _choose_korean_hypotheses(
        np.zeros(25, dtype=np.float32),
        [(0, 25)],
        [chunk(0, raw)],
        [0],
        [SimpleNamespace(text=alternative, language="Korean")],
        cast(
            "VocalAligner",
            Aligner(
                {raw: -0.05830, alternative: -0.09659},
                {raw: (3, 3, 18), alternative: (11, 11, 50)},
                frame_s=0.020016,
            ),
        ),
    )[0]
    assert result.text == raw
    assert result.raw_text == raw and result.alternative_text == alternative


def test_rap_window_accepts_measured_ctc_support_despite_short_target_bias():
    raw = "I really liked your words, my dear."
    alternative = (
        "이제는 나도 알 수가 알 수가 있어요 사랑을 한다는 말은 못했어 "
        "어쨌거나 지금은 너무 늦어버렸어 그때 나는 무엇 하고 있었나 "
        "그 미소는 너무 아름다웠어 난 정말 그대 그대 말을 좋아했어 나에게"
    )
    result = _choose_korean_hypotheses(
        np.zeros(25, dtype=np.float32),
        [(0, 25)],
        [chunk(0, raw)],
        [0],
        [SimpleNamespace(text=alternative, language="Korean")],
        cast(
            "VocalAligner",
            Aligner(
                {raw: -0.15460, alternative: -0.38827},
                {raw: (2, 2, 27), alternative: (71, 71, 214)},
                frame_s=0.020016,
            ),
        ),
    )[0]
    assert result.text == alternative
    assert result.raw_text == raw and result.alternative_text == alternative


@pytest.mark.parametrize(("latin_frames", "accept"), [(0, True), (1, False)])
def test_measured_mixed_candidate_preserves_supported_english(latin_frames, accept):
    raw = (
        "It is snow. It is snow. It is snow. It is snow. "
        "난 알아요 이 밤이 흐르고 흐르면 누군가가 나를 떠나버려야 "
        "나는 그 사실을 그 이유를."
    )
    alternative = (
        "난 알아요 이 밤이 흐르고 흐르면 누군가가 나를 도나 버려야 "
        "한다는 그 사실을 그 이유를."
    )
    result = _choose_korean_hypotheses(
        np.zeros(25, dtype=np.float32),
        [(0, 25)],
        [chunk(0, raw)],
        [0],
        [SimpleNamespace(text=alternative, language="Korean")],
        cast(
            "VocalAligner",
            Aligner(
                {raw: -0.26672, alternative: -0.17510},
                {
                    raw: (16, 16, 121, latin_frames),
                    alternative: (17, 17, 90, 0),
                },
                frame_s=0.020016,
            ),
        ),
    )[0]
    assert result.text == (alternative if accept else raw)
    assert result.raw_text == raw and result.alternative_text == alternative
    assert result.raw_support == {
        "supported_frames": 16,
        "supported_tokens": 16,
        "total_tokens": 121,
        "supported_latin_frames": latin_frames,
    }
    assert result.support_frame_s == 0.020016
    assert RecognitionChunk(**json.loads(json.dumps(asdict(result)))) == result


def test_longer_mixed_alternative_retains_original_hangul():
    raw = "It is snow. It is snow. It is snow. 가나다라마바아자차카타파하"
    alternative = (
        "가나다라마바아자차카타파하 노래하며 이 밤이 끝나지 않도록 "
        "그대와 함께 걷고 싶어요 언제나 사랑해요"
    )
    result = _choose_korean_hypotheses(
        np.zeros(25, dtype=np.float32),
        [(0, 25)],
        [chunk(0, raw)],
        [0],
        [SimpleNamespace(text=alternative, language="Korean")],
        cast(
            "VocalAligner",
            Aligner(
                {raw: -0.15, alternative: -0.3},
                {raw: (10, 10, 30), alternative: (80, 80, 120)},
            ),
        ),
    )[0]
    assert result.text == alternative


def test_comparable_length_winner_with_measured_ctc_support():
    raw = "Oh, give it yo, give it yo, give it yo. " * 4
    alternative = "난 가주는 굿이요 굿이요 가지 마세요 날 정말 돌아가나요"
    result = _choose_korean_hypotheses(
        np.zeros(25, dtype=np.float32),
        [(0, 25)],
        [chunk(0, raw)],
        [0],
        [SimpleNamespace(text=alternative, language="Korean")],
        cast(
            "VocalAligner",
            Aligner(
                {raw: -0.34685, alternative: -0.23664},
                {raw: (11, 11, 104), alternative: (19, 19, 107)},
                frame_s=0.020016,
            ),
        ),
    )[0]
    assert result.text == alternative


@pytest.mark.parametrize(
    ("raw_frames", "alternative_frames", "alternative_score", "accepted"),
    [
        (8, 14, -0.23236120634789081, True),
        (0, 0, -0.23236120634789081, False),
        (8, 8, -0.23236120634789081, False),
        (8, 14, -0.334, False),
    ],
)
def test_comparable_lyrics_use_relative_evidence_not_absolute_occupancy(
    raw_frames, alternative_frames, alternative_score, accepted
):
    raw = "Oh, give it yo, give it yo, give it yo. " * 4
    alternative = "난 가주는 굿이요 굿이요 가지 마세요 날 정말 돌아가나요"
    result = _choose_korean_hypotheses(
        np.zeros(25, dtype=np.float32),
        [(0, 25)],
        [chunk(0, raw)],
        [0],
        [SimpleNamespace(text=alternative, language="Korean")],
        cast(
            "VocalAligner",
            Aligner(
                {raw: -0.33414661416633307, alternative: alternative_score},
                {
                    raw: (raw_frames, raw_frames, 104),
                    alternative: (alternative_frames, alternative_frames, 107),
                },
                frame_s=0.020016012810248198,
            ),
        ),
    )[0]
    assert result.text == (alternative if accepted else raw)
    assert result.raw_support is not None
    assert result.alternative_support is not None
    assert result.raw_support["supported_frames"] == raw_frames
    assert result.alternative_support["supported_frames"] == alternative_frames


def test_coverage_does_not_override_strong_english_or_unrelated_mixed_text():
    raw = "I love you baby I need you tonight"
    alternative = "사랑해요 그대여 언제나 함께 해요 나를 떠나지 말아요"
    mixed = "It is snow. It is snow. It is snow. 난 알아요 이 밤이 흐르고"
    unrelated = "그대여 떠나지 말아요 나를 사랑해요 그대여"
    result = _choose_korean_hypotheses(
        np.zeros(50, dtype=np.float32),
        [(0, 25), (25, 50)],
        [chunk(0, raw), chunk(1, mixed)],
        [0, 1],
        [
            SimpleNamespace(text=alternative, language="Korean"),
            SimpleNamespace(text=unrelated, language="Korean"),
        ],
        cast(
            "VocalAligner",
            Aligner(
                {raw: -0.03, alternative: -0.35, mixed: -0.5, unrelated: -0.1},
                {raw: (20, 18, 20), alternative: (12, 12, 80)},
            ),
        ),
    )
    assert [item.text for item in result] == [raw, mixed]
    assert result[1].alternative_text == unrelated


def test_mixed_repetition_can_be_replaced_when_korean_content_agrees():
    raw = "It is snow. It is snow. It is snow. 난 알아요 이 밤이 흐르고"
    alternative = "난 알아요 이 밤이 흐르고 누군가가 나를 떠나버려야"
    result = _choose_korean_hypotheses(
        np.zeros(25, dtype=np.float32),
        [(0, 25)],
        [chunk(0, raw)],
        [0],
        [SimpleNamespace(text=alternative, language="Korean")],
        cast(
            "VocalAligner",
            Aligner(
                {raw: -0.5, alternative: -0.1},
                {raw: (10, 10, 20), alternative: (40, 40, 50)},
            ),
        ),
    )[0]
    assert result.text == alternative
    assert result.raw_text == raw and result.alternative_text == alternative


def test_acoustic_selection_preserves_english_and_provenance():
    audio = np.arange(100, dtype=np.float32)
    windows = [(0, 25), (25, 50), (50, 75), (75, 100)]
    texts = [
        "가나다라마바사아자차카타파하",
        "wrong english sounds",
        "I love you baby",
        "가나다라마바사아자차카타파하",
    ]
    chunks = [chunk(i, text) for i, text in enumerate(texts)]
    alternatives = [
        SimpleNamespace(text="한국어 노래", language="Korean"),
        SimpleNamespace(text="사랑해요", language="Korean"),
    ]
    aligner = Aligner(
        {
            "wrong english sounds": -1.0,
            "한국어 노래": -0.8,
            "I love you baby": -0.5,
            "사랑해요": -0.7,
        },
        {
            "wrong english sounds": (10, 5, 10),
            "한국어 노래": (30, 20, 25),
            "I love you baby": (25, 20, 25),
            "사랑해요": (10, 5, 15),
        },
    )
    result = _choose_korean_hypotheses(
        audio, windows, chunks, [1, 2], alternatives, cast("VocalAligner", aligner)
    )
    for actual, expected in zip(
        aligner.contexts, [audio[25:50], audio[50:75]], strict=True
    ):
        np.testing.assert_array_equal(actual, expected)
    assert result[0] == chunks[0] and result[3] == chunks[3]
    assert result[1].text == "한국어 노래" and result[1].language == "Korean"
    assert result[1].raw_text == "wrong english sounds"
    assert result[1].raw_language == "English"
    assert result[1].alternative_text == "한국어 노래" and result[1].raw_score == -1.0
    assert result[2].text == "I love you baby"
    assert result[2].alternative_text == "사랑해요"
    for before, after in zip(chunks, result, strict=True):
        assert (
            before.input_start_s,
            before.input_end_s,
            before.ownership_start_s,
            before.ownership_end_s,
        ) == (
            after.input_start_s,
            after.input_end_s,
            after.ownership_start_s,
            after.ownership_end_s,
        )


def test_unscorable_and_empty_candidates_do_not_replace_source():
    original = chunk(0, "real English phrase")
    for alternative, score in [("", -0.1), ("한국어", float("-inf"))]:
        aligner = Aligner({original.text: -1.0, alternative: score})
        result = _choose_korean_hypotheses(
            np.zeros(25, dtype=np.float32),
            [(0, 25)],
            [original],
            [0],
            [SimpleNamespace(text=alternative, language="Korean")],
            cast("VocalAligner", aligner),
        )
        assert result[0].text == original.text
        assert result[0].alternative_score == (
            None if score == float("-inf") else score
        )


def test_alignment_failure_is_not_silently_discarded():
    class FailedAligner:
        def emissions(self, audio):
            raise RuntimeError("acoustic model unavailable")

    with pytest.raises(RuntimeError, match="acoustic model unavailable"):
        _choose_korean_hypotheses(
            np.zeros(25, dtype=np.float32),
            [(0, 25)],
            [chunk(0, "hello there")],
            [0],
            [SimpleNamespace(text="한국어", language="Korean")],
            cast("VocalAligner", FailedAligner()),
        )


def test_mismatched_hypothesis_count_is_an_error():
    with pytest.raises(ValueError):
        _choose_korean_hypotheses(
            np.zeros(25, dtype=np.float32),
            [(0, 25)],
            [chunk(0, "hello there")],
            [0],
            [],
            cast("VocalAligner", Aligner({})),
        )


def test_recognition_keeps_full_windows_and_uses_same_model(monkeypatch, tmp_path):
    texts = [
        "가나다라마바사아자차카타파하",
        "가나다라마바사아자차카타파하",
        "가나다라마바사아자차카타파하",
        "unrecognised english words",
    ]
    calls = []
    cleared = []

    class Model:
        def transcribe(self, *, audio, language=None):
            calls.append((audio, language))
            if language:
                return [SimpleNamespace(text="한국어 노래", language="Korean")]
            return [SimpleNamespace(text=text, language="English") for text in texts]

    model = Model()
    monkeypatch.setitem(
        sys.modules,
        "qwen_asr",
        SimpleNamespace(
            Qwen3ASRModel=SimpleNamespace(from_pretrained=lambda *args, **kwargs: model)
        ),
    )
    monkeypatch.setitem(
        sys.modules,
        "torch",
        SimpleNamespace(
            bfloat16=object(),
            cuda=SimpleNamespace(empty_cache=lambda: cleared.append(True)),
        ),
    )
    monkeypatch.setattr(
        transcribe,
        "_load_aligner",
        lambda _: Aligner(
            {
                texts[3]: -1.0,
                "한국어 노래": -0.8,
            },
            {texts[3]: (10, 8, 10), "한국어 노래": (30, 20, 25)},
        ),
    )
    audio = np.arange(100, dtype=np.float32)
    windows = [(0, 25), (25, 50), (50, 75), (75, 100)]
    result = transcribe._recognize_windows(audio, 1, windows, tmp_path)
    assert [call[1] for call in calls] == [None, "Korean"]
    for (actual, rate), (start, end) in zip(calls[0][0], windows, strict=True):
        np.testing.assert_array_equal(actual, audio[start:end])
        assert rate == 1
    assert len(calls[1][0]) == 1
    np.testing.assert_array_equal(calls[1][0][0][0], audio[75:100])
    assert calls[1][0][0][1] == 1
    assert result[3].text == "한국어 노래"
    assert result[3].raw_text == texts[3]
    assert len(cleared) == 2


def test_qwen_failure_propagates_and_releases_cuda(monkeypatch, tmp_path):
    cleared = []

    class Model:
        def transcribe(self, *, audio):
            raise RuntimeError("recognizer unavailable")

    monkeypatch.setitem(
        sys.modules,
        "qwen_asr",
        SimpleNamespace(
            Qwen3ASRModel=SimpleNamespace(
                from_pretrained=lambda *args, **kwargs: Model()
            )
        ),
    )
    monkeypatch.setitem(
        sys.modules,
        "torch",
        SimpleNamespace(
            bfloat16=object(),
            cuda=SimpleNamespace(empty_cache=lambda: cleared.append(True)),
        ),
    )
    with pytest.raises(RuntimeError, match="recognizer unavailable"):
        transcribe._recognize_windows(
            np.zeros(25, dtype=np.float32), 1, [(0, 25)], tmp_path
        )
    assert cleared == [True]


def test_aligner_rejects_missing_checkpoint_without_loading_model(
    monkeypatch, tmp_path
):
    monkeypatch.setitem(
        sys.modules,
        "torchaudio",
        SimpleNamespace(
            pipelines=SimpleNamespace(MMS_FA=SimpleNamespace(_path="models/model.pt"))
        ),
    )
    with pytest.raises(FileNotFoundError, match="Alignment model must be prepared"):
        transcribe._load_aligner(tmp_path)


def test_aligner_loads_prepared_checkpoint(monkeypatch, tmp_path):
    checkpoint = tmp_path / "torch" / "checkpoints" / "model.pt"
    checkpoint.parent.mkdir(parents=True)
    checkpoint.write_bytes(b"prepared")
    monkeypatch.setitem(
        sys.modules,
        "torchaudio",
        SimpleNamespace(
            pipelines=SimpleNamespace(MMS_FA=SimpleNamespace(_path="models/model.pt"))
        ),
    )
    monkeypatch.setitem(
        sys.modules,
        "separator.align_lyrics",
        SimpleNamespace(VocalAligner=lambda path: ("loaded", path)),
    )
    assert transcribe._load_aligner(tmp_path) == ("loaded", tmp_path)
