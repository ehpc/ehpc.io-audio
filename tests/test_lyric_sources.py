"""Synthetic citations exercise metadata-only search and extractive grounding."""

import hashlib
import json
from dataclasses import asdict

import pytest
import requests

from separator import lyric_sources as sources
from separator.lyrics_reference import ReferenceMetadata

META = ReferenceMetadata("Example Artist", "Paper Lantern", 120)
URL = "https://lyrics.example.org/paper"
IDENTITY = "Example Artist - Paper Lantern"
TEXT = "Blue lanterns float"
CONTENT = f"{IDENTITY}\n{TEXT}\n"


def citation(content=CONTENT, url=URL):
    return {
        "type": "url_citation",
        "url_citation": {
            "url": url,
            "title": "Example song lyrics",
            "content": content,
        },
    }


def response(content=CONTENT, url=URL):
    return {
        "choices": [
            {
                "finish_reason": "stop",
                "message": {
                    "content": json.dumps({"sources": [url]}),
                    "annotations": [citation(content, url)],
                },
            }
        ]
    }


class FakeResponse:
    def __init__(self, payload, status=200):
        self.payload = payload
        self.status_code = status

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def iter_content(self, chunk_size):
        yield json.dumps(self.payload, ensure_ascii=False).encode()


@pytest.fixture
def api(monkeypatch):
    calls = []
    result = {"payload": response(), "status": 200}
    monkeypatch.setenv("OPENROUTER_API_KEY", "secret")

    def post(url, **kwargs):
        calls.append((url, kwargs))
        return FakeResponse(result["payload"], result["status"])

    monkeypatch.setattr(sources.requests, "post", post)
    return result, calls


def lookup(metadata=META, lines=None):
    return sources.retrieve_sources(
        metadata, lines if lines is not None else ["Blue lanterns glow"]
    )


def test_valid_extractive_correction_and_metadata_only_search(api):
    found = lookup()
    assert found.status == "matched"
    evidence = found.sources[0]
    assert (evidence.url, evidence.title, evidence.identity_quote) == (
        URL,
        "Example song lyrics",
        IDENTITY,
    )
    assert evidence.content_sha256 == hashlib.sha256(CONTENT.encode()).hexdigest()
    assert evidence.lines == (sources.SourceLine(0, TEXT, TEXT),)
    assert sources.source_lookup_from_dict(asdict(found)) == found
    _, request = api[1][0]
    assert request["json"]["model"] == sources.SOURCE_MODEL
    assert request["json"]["plugins"] == [
        {
            "id": "web",
            "engine": "exa",
            "max_results": 5,
            "exclude_domains": ["lrclib.net"],
        }
    ]
    assert request["json"]["response_format"]["json_schema"]["strict"] is True
    assert "Blue lanterns glow" not in json.dumps(request["json"])
    assert request["allow_redirects"] is False and request["stream"] is True


def test_search_query_uses_recording_metadata_without_input_lyrics(api):
    metadata = ReferenceMetadata(
        "Example Artist", "Paper Lantern (Live)", 120, "Night Album"
    )
    lookup(metadata, ["Secret recognized lyric wording"])
    request = api[1][0][1]["json"]
    query = request["messages"][1]["content"]
    assert query == (
        'Find original-language song lyrics for "Paper Lantern (Live)" by '
        '"Example Artist", from the album "Night Album". Find this exact recording '
        "and version, not chords, tabs, or album-only results."
    )
    assert "Secret recognized lyric wording" not in json.dumps(request)


def test_model_prose_or_url_without_annotation_content_is_not_evidence(api):
    payload = response("")
    payload["choices"][0]["message"]["content"] = json.dumps({"sources": [URL]})
    api[0]["payload"] = payload
    assert lookup().status == "no_evidence"
    payload["choices"][0]["message"]["annotations"] = []
    assert lookup().status == "no_evidence"


@pytest.mark.parametrize(
    "url",
    [
        "http://lyrics.example.org/x",
        "https://user:pass@lyrics.example.org/x",
        "https://127.0.0.1/x",
        "https://[::1]/x",
        "https://localhost/x",
        "https://lrclib.net/x",
        "https://sub.lrclib.net/x",
    ],
)
def test_unsafe_and_original_provider_urls_rejected(api, url):
    api[0]["payload"] = response(url=url)
    assert lookup().status == "no_evidence"


def test_attributed_provider_mirror_rejected(api):
    api[0]["payload"] = response(CONTENT + "Lyrics provided by LRCLIB")
    assert lookup().status == "no_evidence"


@pytest.mark.parametrize(
    "heading",
    [
        "Paper Lantern Lyrics by Example Artist",
        "# Example Artist \u2013 Paper Lantern Lyrics",
        "# Example Artist - Paper Lantern (Official Video)",
        "# Paper Lantern Lyrics & Meaning↓\n\nby Example Artist",
        "Paper Lantern Lyrics\nExample Artist",
        "Artist: Example Artist\nTitle: Paper Lantern",
    ],
)
def test_common_source_headings_are_grounded(api, heading):
    api[0]["payload"] = response(f"{heading}\n{TEXT}")
    found = lookup()
    assert found.status == "matched"
    assert sources.source_lookup_from_dict(asdict(found)) == found


@pytest.mark.parametrize(
    "heading",
    [
        "Paper Lantern (Live) Lyrics by Example Artist",
        "Example Artist \u2013 Paper Lantern (Remix) Lyrics",
        "Paper Lantern (Live) Lyrics\nExample Artist",
    ],
)
def test_other_recording_versions_rejected(api, heading):
    api[0]["payload"] = response(f"{heading}\n{TEXT}")
    assert lookup().status == "no_evidence"


def test_unmarked_discussion_and_article_title_cannot_vote(api):
    api[0]["payload"] = response(
        f"# {IDENTITY}\n\nPaper Lantern by Example Artist - Song Facts\n\n"
        "One fan misheard Blue lanterns float during a discussion."
    )
    annotation = api[0]["payload"]["choices"][0]["message"]["annotations"][0]
    annotation["url_citation"]["title"] = "Paper Lantern by Example Artist - Song Facts"
    assert (
        lookup(lines=["Now Paper Lantern", "Blue lanterns glow"]).status
        == "no_evidence"
    )


def test_article_title_excluded_even_on_marked_lyrics_page(api):
    api[0]["payload"] = response(
        f"# {IDENTITY}\nPaper Lantern by Example Artist - Song Facts\n{TEXT}"
    )
    result = lookup(lines=["Now Paper Lantern", "Blue lanterns glow"])
    assert [line.line_index for line in result.sources[0].lines] == [1]


@pytest.mark.parametrize(
    "title",
    [
        "Example Artist \u2013 Paper Lantern Lyrics | Example",
        "Paper Lantern Lyrics by Example Artist | Example",
    ],
)
def test_citation_title_supplies_identity_for_verse_only_excerpt(api, title):
    api[0]["payload"] = response(TEXT)
    api[0]["payload"]["choices"][0]["message"]["annotations"][0]["url_citation"][
        "title"
    ] = title
    result = lookup()
    assert result.status == "matched"
    assert result.sources[0].identity_quote == title
    assert result.sources[0].lines[0].quote == TEXT
    assert sources.source_lookup_from_dict(asdict(result)) == result


def test_citation_title_rejects_wrong_version_and_heading_only(api):
    api[0]["payload"] = response(TEXT)
    citation_data = api[0]["payload"]["choices"][0]["message"]["annotations"][0][
        "url_citation"
    ]
    citation_data["title"] = "Example Artist - Paper Lantern (Live) Lyrics | Example"
    assert lookup().status == "no_evidence"
    citation_data["title"] = "Example Artist - Paper Lantern Lyrics | Example"
    citation_data["content"] = "# Paper Lantern"
    assert lookup(lines=["Now Paper Lantern"]).status == "no_evidence"


def test_title_heading_and_identity_are_not_lyric_evidence(api):
    api[0]["payload"] = response(
        "# Paper Lantern\n\nby Example Artist\n\n# Paper Lantern"
    )
    assert lookup(lines=["Now paper lantern"]).status == "no_evidence"


def test_title_can_be_lyric_in_explicit_lyrics_body(api):
    api[0]["payload"] = response(
        "# Paper Lantern\n\nby Example Artist\n\n## Lyrics\nPaper Lantern"
    )
    result = lookup(lines=["Paper Lantern"])
    assert result.sources[0].lines[0].text == "Paper Lantern"


def test_flattened_excerpt_and_multiple_sources(api):
    second = "https://other.example.org/song"
    api[0]["payload"]["choices"][0]["message"]["annotations"].append(
        citation(
            f"# {IDENTITY} (Official Video)\n"
            "Chorus: Blue lanterns float Bright rivers shine",
            second,
        )
    )
    result = lookup()
    assert len(result.sources) == 2
    assert result.sources[1].lines[0].text == TEXT


def test_nonlatin_source_text_is_not_transliterated(api):
    metadata = ReferenceMetadata("架空楽団", "灯り (Live)", 120)
    identity, line = "架空楽団 - 灯り (Live)", "青い灯りが揺れる"
    api[0]["payload"] = response(f"{identity}\n{line}")
    assert lookup(metadata, ["青い灯りが光る"]).sources[0].lines[0].text == line
    api[0]["payload"] = response(f"{identity}\nBlue lights sway")
    assert lookup(metadata, ["青い灯りが光る"]).status == "no_evidence"


def test_refusal_truncation_and_outage(api, monkeypatch):
    api[0]["payload"]["choices"][0]["finish_reason"] = "length"
    assert lookup().status == "invalid"
    api[0]["payload"]["choices"][0]["finish_reason"] = "stop"
    api[0]["payload"]["choices"][0]["message"]["refusal"] = "No"
    assert lookup().status == "invalid"
    api[0]["status"] = 503
    assert lookup().status == "unavailable"

    def fail(*args, **kwargs):
        raise requests.Timeout()

    monkeypatch.setattr(sources.requests, "post", fail)
    assert lookup().status == "unavailable"


def test_request_and_response_limits(api):
    assert lookup(lines=["x"] * (sources.MAX_LINES + 1)).status == "invalid"
    assert lookup(lines=["x" * (sources.MAX_LINE_CHARS + 1)]).status == "invalid"
    api[0]["payload"] = {"padding": "x" * sources.MAX_RESPONSE_BYTES}
    assert lookup().status == "invalid"


def test_persisted_aggregate_and_corruption(api):
    saved = asdict(lookup())
    item = saved["sources"][0]
    item["lines"] = [
        {"line_index": i, "text": TEXT, "quote": TEXT} for i in range(1000)
    ]
    saved["sources"] = [item for _ in range(6)]
    restored = sources.source_lookup_from_dict(saved)
    assert len(restored.sources) == 6
    assert restored.sources[0].lines[-1].line_index == 999
    item["lines"][0]["quote"] = "invented"
    with pytest.raises(ValueError):
        sources.source_lookup_from_dict(saved)
