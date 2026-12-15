"""Language consistency uses repeated source evidence and acoustic comparisons."""

import sys
from types import SimpleNamespace
from typing import TYPE_CHECKING, cast

import numpy as np
import pytest

from separator import transcribe
from separator.lyrics import RecognitionChunk
from separator.transcribe import _choose_korean_hypotheses, _korean_challenge_indices

if TYPE_CHECKING:
    from separator.align_lyrics import VocalAligner


def chunk(index, text, language="English"):
    return RecognitionChunk(
        index * 25, (index + 1) * 25, index * 25, (index + 1) * 25, text, language
    )


class Aligner:
    def __init__(self, scores):
        self.scores = scores
        self.contexts = []

    def emissions(self, audio):
        self.contexts.append(audio)
        return SimpleNamespace(shape=(100,)), 0.25

    def log_score(self, emission, text):
        return self.scores[text]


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
        }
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
            }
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
