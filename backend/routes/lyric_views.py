"""Owned, revision-bound display conversions with tracked background work."""

import asyncio
import logging
import secrets
import time
from dataclasses import dataclass
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from backend import db, drain
from backend.lyric_view_document import build_document, render_document
from backend.lyric_view_types import LyricViewMode, LyricViewRequest, LyricViewStatus
from backend.lyric_views import LyricViewError, convert_units
from backend.models import JobRecord, result_directory
from backend.routes.results import _tracked_thread
from backend.session import get_session_id

router = APIRouter(tags=["lyric views"])
logger = logging.getLogger(__name__)
MAX_RUNNING = 4
MAX_OWNER_RUNNING = 2
MAX_COMPLETED = 64
RETENTION_SECONDS = 900


@dataclass
class Conversion:
    owner: str
    job_id: int
    revision: str | None
    mode: LyricViewMode
    state: LyricViewStatus
    completed: float | None = None


def _registry(request: Request) -> dict[str, Conversion]:
    if not hasattr(request.app.state, "lyric_views"):
        request.app.state.lyric_views = {}
    entries = request.app.state.lyric_views
    completed = sorted(
        ((key, value) for key, value in entries.items() if value.completed is not None),
        key=lambda item: item[1].completed or 0,
    )
    cutoff = time.monotonic() - RETENTION_SECONDS
    for index, (key, entry) in enumerate(completed):
        if (entry.completed or 0) < cutoff or index < len(completed) - MAX_COMPLETED:
            del entries[key]
    return entries


async def _owned_job(job_id: int, owner: str) -> JobRecord:
    job = await asyncio.to_thread(db.get_job, job_id)
    if job is None or job.session_id != owner:
        raise HTTPException(404, "Song not found")
    if job.status != "done":
        raise HTTPException(409, "Lyrics are not ready")
    return job


def _generate(entry: Conversion, job: JobRecord):
    document = build_document(job, entry.mode)
    if not document.units:
        raise LyricViewError("no_lyrics", "No lyrics are available to convert.", 404)
    values = convert_units(
        document.units,
        context=document.context,
        mode=entry.mode,
        owner=entry.owner,
        cache_root=result_directory(job) / ".lyric-views",
        should_stop=lambda: drain.state.draining,
    )
    return render_document(job, entry.mode, values)


async def _convert(entry: Conversion, job: JobRecord, access) -> None:
    try:
        result = await _tracked_thread(_generate, entry, job)
        current = await _owned_job(job.id, entry.owner)
        if current.result_generation != entry.revision:
            raise HTTPException(409, "Song changed. Reopen its lyrics.")
        entry.state.result = result
        entry.state.status = "done"
    except asyncio.CancelledError:
        entry.state.status = "failed"
        entry.state.error = "Lyric conversion was interrupted. Please retry."
        raise
    except LyricViewError as exc:
        entry.state.status = "failed"
        entry.state.error = exc.message
    except HTTPException as exc:
        entry.state.status = "failed"
        entry.state.error = str(exc.detail)
    except Exception:
        logger.exception("Lyric display conversion failed for work %s", job.id)
        entry.state.status = "failed"
        entry.state.error = "Lyric conversion failed. Please retry."
    finally:
        entry.completed = time.monotonic()
        access.end_read(job.id)


@router.post("/jobs/{job_id}/lyric-view", response_model=LyricViewStatus)
async def prepare_view(
    job_id: int,
    body: LyricViewRequest,
    request: Request,
    response: Response,
    owner: Annotated[str, Depends(get_session_id)],
) -> LyricViewStatus:
    job = await _owned_job(job_id, owner)
    if job.result_generation != body.revision:
        raise HTTPException(409, "Song changed. Reopen its lyrics.")
    entries = _registry(request)
    for entry in entries.values():
        if (entry.owner, entry.job_id, entry.revision, entry.mode) == (
            owner,
            job_id,
            body.revision,
            body.mode,
        ) and entry.state.status != "failed":
            response.status_code = 202 if entry.state.status == "pending" else 200
            return entry.state
    running = [entry for entry in entries.values() if entry.state.status == "pending"]
    if (
        len(running) >= MAX_RUNNING
        or sum(entry.owner == owner for entry in running) >= MAX_OWNER_RUNNING
    ):
        raise HTTPException(429, "Another lyric conversion is running. Please wait.")
    access = request.state.job_access
    if not access.begin_read(job_id):
        raise HTTPException(404, "Song not found")
    token = secrets.token_urlsafe(24)
    entry = Conversion(
        owner,
        job_id,
        body.revision,
        body.mode,
        LyricViewStatus(request_id=token, status="pending"),
    )
    entries[token] = entry
    task = asyncio.create_task(_convert(entry, job, access))
    drain.state.track(task)
    response.status_code = 202
    return entry.state


@router.get("/jobs/{job_id}/lyric-view/{token}", response_model=LyricViewStatus)
async def view_status(
    job_id: int,
    token: str,
    request: Request,
    owner: Annotated[str, Depends(get_session_id)],
) -> LyricViewStatus:
    job = await _owned_job(job_id, owner)
    entry = _registry(request).get(token)
    if entry is None or (entry.owner, entry.job_id) != (owner, job_id):
        raise HTTPException(404, "Lyric conversion not found. Please retry.")
    if job.result_generation != entry.revision:
        raise HTTPException(409, "Song changed. Reopen its lyrics.")
    return entry.state
