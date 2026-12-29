import asyncio

import httpx
import pytest
from fastapi.testclient import TestClient

from backend import db, title_metadata
from backend.main import app

URL = "https://www.youtube.com/watch?v=abcdefghijk"
FETCH = title_metadata._fetch


def test_preview_and_queued_title_share_lookup(client, other_client, monkeypatch):
    calls = []

    async def fetch(video):
        calls.append(video)
        return "A video title"

    monkeypatch.setattr(title_metadata, "_fetch", fetch)
    first = client.post("/api/jobs", data={"url": "https://example.test/first"}).json()
    running = db.claim_oldest_queued()
    assert running is not None and running.id == first["work_id"]
    assert client.post("/api/source-metadata", data={"url": URL}).json() == {
        "title": "A video title"
    }
    result = client.post("/api/jobs", data={"url": URL}).json()
    assert result["status"] == "queued"
    work = client.get(f"/api/jobs/{result['work_id']}").json()
    assert work["title"] == "A video title"
    assert (
        client.get(f"/api/songs/{result['song_id']}").json()["summary"]["title"]
        == "A video title"
    )
    assert calls == ["abcdefghijk"]
    assert other_client.get(f"/api/jobs/{result['work_id']}").status_code == 404
    assert other_client.get(f"/api/songs/{result['song_id']}").status_code == 404
    assert other_client.get("/api/songs").json() == []


def test_submission_alone_and_dedup_preserve_authoritative_title(client, monkeypatch):
    async def fetch(_video):
        return "Preview"

    monkeypatch.setattr(title_metadata, "_fetch", fetch)
    result = client.post("/api/jobs", data={"url": URL}).json()
    work_id = result["work_id"]
    assert client.get(f"/api/jobs/{work_id}").json()["title"] == "Preview"
    db.set_title(work_id, "Downloaded title")
    assert not db.set_title_if_missing(work_id, "Late preview")
    again = client.post("/api/jobs", data={"url": URL}).json()
    assert again["work_id"] == work_id
    assert client.get(f"/api/jobs/{work_id}").json()["title"] == "Downloaded title"
    variant = client.post("/api/jobs", data={"url": URL, "detect_pitch": "true"}).json()
    assert (
        client.get(f"/api/jobs/{variant['work_id']}").json()["title"]
        == "Downloaded title"
    )


def test_dedup_enriches_unnamed_queued_work(client, monkeypatch):
    first = client.post("/api/jobs", data={"url": URL}).json()
    title_metadata._cache.clear()

    async def fetch(_video):
        return "Found later"

    monkeypatch.setattr(title_metadata, "_fetch", fetch)
    again = client.post("/api/jobs", data={"url": URL}).json()
    assert again["work_id"] == first["work_id"]
    assert client.get(f"/api/jobs/{first['work_id']}").json()["title"] == "Found later"


@pytest.mark.parametrize(
    "url",
    [
        "https://example.com/watch?v=abcdefghijk",
        "https://youtube.com.evil.test/watch?v=abcdefghijk",
        "https://youtube.com@evil.test/watch?v=abcdefghijk",
        "https://user@youtube.com/watch?v=abcdefghijk",
        "https://youtube.com:444/watch?v=abcdefghijk",
        "file://youtube.com/watch?v=abcdefghijk",
        "https://youtube.com/watch?v=abcdefghijk&v=abcdefghijl",
        "https://youtu.be/abc/def",
        "https://[broken",
        "not a url",
        "https://youtu.be/ébcdefghijk",
    ],
)
def test_unsupported_urls_never_fetch(client, monkeypatch, url):
    async def fail(_video):
        pytest.fail("unexpected network lookup")

    monkeypatch.setattr(title_metadata, "_fetch", fail)
    assert client.post("/api/source-metadata", data={"url": url}).json() == {
        "title": None
    }


def test_upload_never_looks_up_and_metadata_requires_auth(client, monkeypatch):
    async def fail(_video):
        pytest.fail("unexpected network lookup")

    monkeypatch.setattr(title_metadata, "_fetch", fail)
    response = client.post(
        "/api/jobs", files={"file": ("song.wav", b"audio", "audio/wav")}
    )
    assert response.status_code == 200
    anonymous = TestClient(
        app, base_url="https://testserver", headers={"origin": "https://testserver"}
    )
    assert anonymous.post("/api/source-metadata", data={"url": URL}).status_code == 401
    assert (
        client.post(
            "/api/source-metadata",
            data={"url": URL},
            headers={"origin": "https://evil.test"},
        ).status_code
        == 403
    )


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(200, stream=httpx.ByteStream(b"not json")),
        httpx.Response(
            200, stream=httpx.ByteStream(b"x" * (title_metadata._MAX_RESPONSE + 1))
        ),
        httpx.Response(302, headers={"location": "http://127.0.0.1/private"}),
        httpx.Response(
            200, stream=httpx.ByteStream(b"{}"), headers={"content-encoding": "gzip"}
        ),
    ],
)
def test_upstream_invalid_response_fails_open(client, monkeypatch, response):
    requests = []
    async_client = httpx.AsyncClient

    def handler(request):
        requests.append(request)
        return response

    def make_client(**kwargs):
        return async_client(transport=httpx.MockTransport(handler), **kwargs)

    monkeypatch.setattr(title_metadata, "_fetch", FETCH)
    monkeypatch.setattr(title_metadata.httpx, "AsyncClient", make_client)
    assert client.post("/api/source-metadata", data={"url": URL}).json() == {
        "title": None
    }
    assert len(requests) == 1
    assert str(requests[0].url).startswith("https://www.youtube.com/oembed?")
    result = client.post("/api/jobs", data={"url": URL})
    assert result.status_code == 200
    assert client.get(f"/api/jobs/{result.json()['work_id']}").json()["title"] is None


def test_oembed_success_uses_fixed_host_and_video_identity(client, monkeypatch):
    requests = []
    async_client = httpx.AsyncClient

    def handler(request):
        requests.append(request)
        return httpx.Response(
            200,
            stream=httpx.ByteStream(
                b'{"title":" Video title ","author_name":"Channel"}'
            ),
        )

    monkeypatch.setattr(title_metadata, "_fetch", FETCH)
    monkeypatch.setattr(
        title_metadata.httpx,
        "AsyncClient",
        lambda **kwargs: async_client(transport=httpx.MockTransport(handler), **kwargs),
    )
    response = client.post(
        "/api/source-metadata", data={"url": "https://youtu.be/abcdefghijk?t=10"}
    )
    assert response.json() == {"title": " Video title "}
    assert requests[0].url.host == "www.youtube.com"
    assert requests[0].url.path == "/oembed"
    assert requests[0].url.params["url"] == URL


def test_backfill_compare_and_set_preserves_download_title(client):
    work_id = client.post("/api/jobs", data={"url": URL}).json()["work_id"]
    assert db.set_title_if_missing(work_id, "Preview")
    db.set_title(work_id, "Downloaded")
    assert not db.set_title_if_missing(work_id, "Late preview")
    assert client.get(f"/api/jobs/{work_id}").json()["title"] == "Downloaded"


def test_timeout_fails_open(client, monkeypatch):
    async def slow(_video):
        await asyncio.sleep(1)
        return "too late"

    monkeypatch.setattr(title_metadata, "_fetch", slow)
    monkeypatch.setattr(title_metadata, "_TIMEOUT", 0.01)
    assert client.post("/api/source-metadata", data={"url": URL}).json() == {
        "title": None
    }
    assert client.post("/api/jobs", data={"url": URL}).status_code == 200
