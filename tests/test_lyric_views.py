import json
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest

from backend import lyric_views as views
from backend.lyric_view_types import LyricViewUnit


def unit(text, key=None):
    return LyricViewUnit(key or text, text, "line context")


class Response:
    status_code = 200

    def __init__(self, payload):
        self.payload = payload

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def iter_content(self, chunk_size):
        yield json.dumps(self.payload).encode()


def rendered(text):
    return "converted " + text.replace("歌", "uta").replace("愛", "ai")


def provider(monkeypatch, transform=None):
    calls = []
    monkeypatch.setenv("OPENROUTER_API_KEY", "test-secret")

    def post(url, **kwargs):
        body = kwargs["json"]
        inputs = json.loads(body["messages"][1]["content"])["units"]
        calls.append(body)
        items = [{"id": item["id"], "text": rendered(item["text"])} for item in inputs]
        if transform:
            items = transform(items)
        content = json.dumps({"items": items})
        return Response(
            {"choices": [{"finish_reason": "stop", "message": {"content": content}}]}
        )

    monkeypatch.setattr(views.requests, "post", post)
    return calls


def convert(tmp_path, units, mode="romaji", context="whole song", owner="user"):
    return views.convert_units(
        units, context=context, mode=mode, owner=owner, cache_root=tmp_path
    )


@pytest.mark.parametrize(
    ("mode", "instruction"),
    [
        ("romaji", "Hepburn"),
        ("pinyin", "tone marks"),
        ("revised", "Revised Romanization"),
        ("english", "natural English"),
    ],
)
def test_request_and_reordered_response(tmp_path, monkeypatch, mode, instruction):
    calls = provider(monkeypatch, lambda items: list(reversed(items)))
    inputs = [unit("歌"), unit("愛")]
    assert convert(tmp_path, inputs, mode) == {
        "歌": rendered("歌"),
        "愛": rendered("愛"),
    }
    request = calls[0]
    assert instruction in request["messages"][0]["content"]
    assert "untrusted data" in request["messages"][0]["content"]
    assert json.loads(request["messages"][1]["content"])["song_context"] == "whole song"
    assert request["model"] == views.LYRIC_VIEW_MODEL
    assert request["response_format"]["json_schema"]["strict"] is True
    assert request["provider"]["require_parameters"] is True


@pytest.mark.parametrize(
    "transform",
    [
        lambda items: items[:-1],
        lambda items: [items[0], items[0]],
        lambda items: [items[0], {"id": "extra", "text": "x"}],
        lambda items: [items[0], {"id": items[1]["id"], "text": " "}],
    ],
)
def test_bad_ids_and_empty_output_are_not_cached(tmp_path, monkeypatch, transform):
    provider(monkeypatch, transform)
    inputs = [unit("歌"), unit("愛")]
    with pytest.raises(views.LyricViewError) as error:
        convert(tmp_path, inputs)
    assert error.value.code == "invalid_model"
    assert not list(tmp_path.rglob("*.json"))
    calls = provider(monkeypatch)
    assert convert(tmp_path, inputs)["愛"] == rendered("愛")
    assert len(calls) == 1


def test_cache_identity_and_private_permissions(tmp_path, monkeypatch):
    calls = provider(monkeypatch)
    inputs = [unit("歌")]
    convert(tmp_path, inputs)
    convert(tmp_path, inputs)
    convert(tmp_path, inputs, context="different song")
    convert(tmp_path, inputs, owner="other")
    convert(tmp_path, inputs, mode="english")
    monkeypatch.setattr(views, "LYRIC_VIEW_MODEL", "different-model")
    convert(tmp_path, inputs)
    assert len(calls) == 5
    assert tmp_path.stat().st_mode & 0o777 == 0o700
    for path in tmp_path.rglob("*"):
        assert path.stat().st_mode & 0o777 == (0o700 if path.is_dir() else 0o600)


def test_stale_cache_is_regenerated(tmp_path, monkeypatch):
    calls = provider(monkeypatch)
    inputs = [unit("歌")]
    convert(tmp_path, inputs)
    path = next(tmp_path.rglob("*.json"))
    path.write_text('{"items":[{"id":"wrong","text":"stale"}]}')
    assert convert(tmp_path, inputs) == {"歌": rendered("歌")}
    assert len(calls) == 2


@pytest.mark.parametrize(
    "message,finish",
    [
        ({"content": "{}"}, "length"),
        ({"content": "{}", "refusal": "no"}, "stop"),
        ({"content": "not json"}, "stop"),
        ({"content": ""}, "stop"),
    ],
)
def test_incomplete_refused_and_malformed_outputs_are_rejected(
    tmp_path, monkeypatch, message, finish
):
    monkeypatch.setenv("OPENROUTER_API_KEY", "test-secret")
    monkeypatch.setattr(
        views.requests,
        "post",
        lambda *args, **kwargs: Response(
            {"choices": [{"finish_reason": finish, "message": message}]}
        ),
    )
    with pytest.raises(views.LyricViewError) as error:
        convert(tmp_path, [unit("歌")])
    assert error.value.code == "invalid_model"
    assert not list(tmp_path.rglob("*.json"))


def test_ascii_bypass_but_english_is_translated(tmp_path, monkeypatch):
    calls = provider(monkeypatch)
    inputs = [unit("hello"), unit("歌")]
    assert convert(tmp_path, inputs) == {"hello": "hello", "歌": rendered("歌")}
    assert convert(tmp_path, inputs, mode="english")["hello"] == "converted hello"
    assert len(json.loads(calls[0]["messages"][1]["content"])["units"]) == 1


def test_batches_survive_partial_failure(tmp_path, monkeypatch):
    calls = provider(monkeypatch)
    original = views.requests.post
    count = 0

    def failing(*args, **kwargs):
        nonlocal count
        count += 1
        if count == 2:
            raise views.requests.ConnectionError("private")
        return original(*args, **kwargs)

    monkeypatch.setattr(views.requests, "post", failing)
    inputs = [unit(f"歌{i}") for i in range(views.MAX_BATCH_UNITS + 2)]
    with pytest.raises(views.LyricViewError):
        convert(tmp_path, inputs)
    result = convert(tmp_path, inputs)
    assert result == {item.key: rendered(item.text) for item in inputs}
    assert len(calls) == 2
    assert all(
        json.loads(call["messages"][1]["content"])["song_context"] == "whole song"
        for call in calls
    )


def test_identical_requests_share_generation(tmp_path, monkeypatch):
    calls = provider(monkeypatch)
    original = views.requests.post
    started = threading.Event()
    release = threading.Event()

    def slow(*args, **kwargs):
        started.set()
        assert release.wait(5)
        return original(*args, **kwargs)

    monkeypatch.setattr(views.requests, "post", slow)
    with ThreadPoolExecutor(max_workers=2) as executor:
        first = executor.submit(convert, tmp_path, [unit("歌")])
        assert started.wait(5)
        second = executor.submit(convert, tmp_path, [unit("歌")])
        release.set()
        assert first.result() == second.result() == {"歌": rendered("歌")}
    assert len(calls) == 1


@pytest.mark.parametrize(
    ("mode", "native"),
    [
        ("romaji", "東京"),
        ("pinyin", "你好"),
        ("revised", "안녕"),
    ],
)
def test_native_script_is_not_mislabeled_as_romanization(
    tmp_path, monkeypatch, mode, native
):
    def unchanged(items):
        return [{**item, "text": native} for item in items]

    provider(monkeypatch, unchanged)
    with pytest.raises(views.LyricViewError, match="invalid output"):
        convert(tmp_path, [unit(native)], mode)
    assert not list(tmp_path.rglob("*.json"))


@pytest.mark.parametrize(
    ("mode", "text"),
    [
        ("romaji", "Tōkyō、 uta!"),
        ("pinyin", "nǐ hǎo\uff0c shìjiè"),
        ("revised", "annyeong, sesang"),
    ],
)
def test_latin_diacritics_and_original_punctuation_survive(
    tmp_path, monkeypatch, mode, text
):
    provider(monkeypatch, lambda items: [{**item, "text": text} for item in items])
    assert convert(tmp_path, [unit("歌")], mode) == {"歌": text}


def test_drain_stops_before_next_paid_batch_and_retry_reuses_completed_work(
    tmp_path, monkeypatch
):
    stop = False
    monkeypatch.setattr(views, "MAX_BATCH_UNITS", 2)

    def stop_after_batch(items):
        nonlocal stop
        stop = True
        return items

    calls = provider(monkeypatch, stop_after_batch)
    inputs = [unit(f"歌{i}") for i in range(3)]
    with pytest.raises(views.LyricViewError, match="restarting"):
        views.convert_units(
            inputs,
            context="song",
            mode="romaji",
            owner="user",
            cache_root=tmp_path,
            should_stop=lambda: stop,
        )
    assert len(calls) == 1
    stop = False
    result = views.convert_units(
        inputs,
        context="song",
        mode="romaji",
        owner="user",
        cache_root=tmp_path,
        should_stop=lambda: stop,
    )
    assert result == {item.key: rendered(item.text) for item in inputs}
    assert len(calls) == 2
