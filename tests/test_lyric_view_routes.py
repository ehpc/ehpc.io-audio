"""Private conversion lifecycle, never a paid provider call."""

import threading
import time
from dataclasses import replace

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from backend import config, drain
from backend.lyric_views import LyricViewError
from backend.main import CacheAdmission, JobAccess
from backend.models import JobRecord, JobStatus
from backend.routes import lyric_views
from backend.session import get_session_id
from separator.lyrics import Transcript, TranscriptSegment
from separator.options import SeparationOptions


@pytest.fixture
def service(monkeypatch, tmp_path):
    job = JobRecord(
        id=7,
        session_id="owner",
        status=JobStatus.DONE,
        source_type="upload",
        source_value="song",
        title="Title.wav",
        options=SeparationOptions(extract_lyrics=True),
        modal_call_id=None,
        result_manifest=None,
        error_message=None,
        created_at=0,
        started_at=None,
        finished_at=None,
        result_generation="rev",
        transcript=Transcript(
            language="ko", segments=[TranscriptSegment(1, 3, "안녕 세상")]
        ),
    )
    jobs = {7: job, 8: replace(job, id=8, session_id="other")}
    monkeypatch.setattr(lyric_views.db, "get_job", jobs.get)
    monkeypatch.setattr(config, "RESULTS_DIR", tmp_path)
    monkeypatch.setattr(drain, "state", drain.DrainState())
    app = FastAPI()
    app.add_middleware(JobAccess)
    app.add_middleware(CacheAdmission)
    app.include_router(lyric_views.router, prefix="/api")

    def owner(request: Request):
        return request.headers.get("x-owner", "owner")

    app.dependency_overrides[get_session_id] = owner
    with TestClient(app) as client:
        yield client, app, jobs


def payload(mode="revised", revision="rev"):
    return {"mode": mode, "revision": revision}


def finished(client, token):
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline:
        response = client.get(f"/api/jobs/7/lyric-view/{token}")
        assert response.status_code == 200
        value = response.json()
        if value["status"] != "pending":
            return value
        time.sleep(0.005)
    pytest.fail("conversion did not finish")


def conversion(units, **kwargs):
    return {unit.key: f"{kwargs['mode']}:{unit.text}" for unit in units}


def test_on_demand_deduplicated_private_revision_bound_result(service, monkeypatch):
    client, app, _ = service
    started, release = threading.Event(), threading.Event()
    calls = []

    def blocked(units, **kwargs):
        calls.append(kwargs)
        started.set()
        assert release.wait(2)
        return conversion(units, **kwargs)

    monkeypatch.setattr(lyric_views, "convert_units", blocked)
    try:
        response = client.post("/api/jobs/7/lyric-view", json=payload())
        assert response.status_code == 202
        token = response.json()["request_id"]
        assert started.wait(1)
        repeated = client.post("/api/jobs/7/lyric-view", json=payload())
        assert repeated.json()["request_id"] == token
        assert len(calls) == 1
        assert calls[0]["owner"] == "owner"
        assert calls[0]["cache_root"].name == ".lyric-views"
        assert calls[0]["cache_root"].parent.name == "rev"
        assert (
            client.get(
                f"/api/jobs/7/lyric-view/{token}", headers={"x-owner": "other"}
            ).status_code
            == 404
        )
        assert (
            client.get(
                f"/api/jobs/8/lyric-view/{token}", headers={"x-owner": "other"}
            ).status_code
            == 404
        )
        assert (
            client.post(
                "/api/jobs/7/lyric-view", json=payload(revision="old")
            ).status_code
            == 409
        )
        assert (
            client.post("/api/jobs/7/lyric-view", json={"mode": "english"}).status_code
            == 422
        )
    finally:
        release.set()
    result = finished(client, token)
    assert result["status"] == "done"
    assert result["result"]["work_id"] == 7
    assert result["result"]["revision"] == "rev"
    assert [row["text"] for row in result["result"]["rows"] if row["key"]] == [
        "revised:안녕 세상"
    ]
    cached = client.post("/api/jobs/7/lyric-view", json=payload())
    assert cached.status_code == 200
    assert cached.json()["request_id"] == token
    assert len(calls) == 1
    assert app.state.lyric_views[token].state.result is not None


def test_changed_or_deleted_generation_never_publishes_stale_text(service, monkeypatch):
    client, app, jobs = service
    release = threading.Event()

    def blocked(units, **kwargs):
        assert release.wait(2)
        return conversion(units, **kwargs)

    monkeypatch.setattr(lyric_views, "convert_units", blocked)
    response = client.post("/api/jobs/7/lyric-view", json=payload())
    token = response.json()["request_id"]
    jobs[7] = replace(jobs[7], result_generation="new")
    release.set()
    assert client.get(f"/api/jobs/7/lyric-view/{token}").status_code == 409
    deadline = time.monotonic() + 2
    while (
        app.state.lyric_views[token].state.status == "pending"
        and time.monotonic() < deadline
    ):
        time.sleep(0.005)
    state = app.state.lyric_views[token].state
    assert state.status == "failed"
    assert state.result is None
    del jobs[7]
    assert client.get(f"/api/jobs/7/lyric-view/{token}").status_code == 404


def test_failed_provider_can_be_retried_without_caching_failed_output(
    service, monkeypatch
):
    client, _, _ = service
    calls = 0

    def fail_once(units, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise LyricViewError("unavailable", "Translation unavailable", 503)
        return conversion(units, **kwargs)

    monkeypatch.setattr(lyric_views, "convert_units", fail_once)
    first = client.post("/api/jobs/7/lyric-view", json=payload("english")).json()[
        "request_id"
    ]
    failed = finished(client, first)
    assert failed["status"] == "failed"
    assert failed["error"] == "Translation unavailable"
    assert failed["result"] is None
    second = client.post("/api/jobs/7/lyric-view", json=payload("english")).json()[
        "request_id"
    ]
    assert second != first
    assert finished(client, second)["status"] == "done"
    assert calls == 2


def test_background_work_holds_deletion_and_drain_until_completion(
    service, monkeypatch
):
    client, app, _ = service
    release = threading.Event()
    access = None

    def blocked(units, **kwargs):
        assert release.wait(2)
        return conversion(units, **kwargs)

    @app.get("/access")
    def inspect(request: Request):
        nonlocal access
        access = request.state.job_access
        return {}

    monkeypatch.setattr(lyric_views, "convert_units", blocked)
    client.get("/access")
    assert access is not None
    token = client.post("/api/jobs/7/lyric-view", json=payload()).json()["request_id"]
    try:
        assert not access.begin_delete(7)
        assert drain.state.tracked
        client.portal.call(drain.state.begin)
        assert (
            client.post("/api/jobs/7/lyric-view", json=payload("english")).status_code
            == 503
        )
        wait = client.portal.start_task_soon(drain.state.wait)
        assert not wait.done()
    finally:
        release.set()
    wait.result(timeout=2)
    assert finished(client, token)["status"] == "done"
    assert access.begin_delete(7)
    access.end_delete(7)


def test_owner_concurrency_limit_and_missing_lyrics(service, monkeypatch):
    client, _, jobs = service
    release = threading.Event()

    def blocked(units, **kwargs):
        assert release.wait(2)
        return conversion(units, **kwargs)

    monkeypatch.setattr(lyric_views, "convert_units", blocked)
    try:
        first = client.post("/api/jobs/7/lyric-view", json=payload()).json()[
            "request_id"
        ]
        second = client.post("/api/jobs/7/lyric-view", json=payload("english")).json()[
            "request_id"
        ]
        assert (
            client.post("/api/jobs/7/lyric-view", json=payload("romaji")).status_code
            == 429
        )
    finally:
        release.set()
    assert finished(client, first)["status"] == "done"
    assert finished(client, second)["status"] == "done"
    jobs[7] = replace(jobs[7], transcript=None, result_generation="empty")
    response = client.post("/api/jobs/7/lyric-view", json=payload(revision="empty"))
    token = response.json()["request_id"]
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline:
        value = client.get(f"/api/jobs/7/lyric-view/{token}").json()
        if value["status"] != "pending":
            break
        time.sleep(0.005)
    assert value["status"] == "failed"
    assert "No lyrics" in value["error"]


def test_private_http_headers_origin_and_small_payload_limit(client):
    missing = client.get("/api/jobs/987654321/lyric-view/missing")
    assert missing.status_code == 404
    assert missing.headers["cache-control"] == "no-store"
    oversized = client.post(
        "/api/jobs/987654321/lyric-view",
        json={"mode": "english", "revision": "x" * 5000},
    )
    assert oversized.status_code == 413
    assert oversized.headers["cache-control"] == "no-store"
    foreign = client.post(
        "/api/jobs/987654321/lyric-view",
        json=payload(),
        headers={"origin": "https://foreign.invalid"},
    )
    assert foreign.status_code == 403
