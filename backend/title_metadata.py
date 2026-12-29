"""Bounded, metadata-only YouTube title lookup for URL submissions."""

import asyncio
import json
import re
import threading
import time
from collections import OrderedDict
from urllib.parse import parse_qs, urlsplit

import httpx

from backend.source_cache import source_identity

type TitleCacheEntry = tuple[float, str | None]
_MAX_RESPONSE = 16 * 1024
_CACHE_SIZE = 256
_CACHE_TTL = 300
_TIMEOUT = 3.0
_slots = threading.BoundedSemaphore(8)
_lock = threading.Lock()
_cache: OrderedDict[str, TitleCacheEntry] = OrderedDict()
_VIDEO = re.compile(r"[A-Za-z0-9_-]{11}\Z")


def _video_id(url: str) -> str | None:
    if len(url) > 4096 or any(ord(c) < 32 or ord(c) == 127 for c in url):
        return None
    try:
        parsed = urlsplit(url.strip())
        if (
            parsed.scheme not in {"http", "https"}
            or parsed.username is not None
            or parsed.password is not None
            or parsed.port is not None
        ):
            return None
        if len(parse_qs(parsed.query).get("v", [])) > 1:
            return None
        identity = source_identity(url.strip())
        if not identity.startswith("youtube:"):
            return None
        video = identity.removeprefix("youtube:")
        return video if _VIDEO.fullmatch(video) else None
    except ValueError:
        return None


async def _fetch(video: str) -> str | None:
    async with (
        httpx.AsyncClient(
            timeout=_TIMEOUT, follow_redirects=False, trust_env=False
        ) as client,
        client.stream(
            "GET",
            "https://www.youtube.com/oembed",
            params={
                "url": f"https://www.youtube.com/watch?v={video}",
                "format": "json",
            },
            headers={"Accept-Encoding": "identity"},
        ) as response,
    ):
        if (
            response.status_code != 200
            or response.headers.get("content-encoding", "identity").lower()
            != "identity"
        ):
            return None
        data = bytearray()
        async for chunk in response.aiter_raw():
            if len(data) + len(chunk) > _MAX_RESPONSE:
                return None
            data.extend(chunk)
    value = json.loads(data)
    title = value.get("title") if isinstance(value, dict) else None
    return (
        title
        if isinstance(title, str) and title.strip() and len(title) <= 1024
        else None
    )


async def resolve_title(url: str) -> str | None:
    video = _video_id(url)
    if video is None:
        return None
    now = time.monotonic()
    with _lock:
        cached = _cache.get(video)
        if cached and cached[0] > now:
            _cache.move_to_end(video)
            return cached[1]
        if cached:
            del _cache[video]
    if not _slots.acquire(blocking=False):
        return None
    try:
        try:
            title = await asyncio.wait_for(_fetch(video), timeout=_TIMEOUT)
        except (httpx.HTTPError, OSError, ValueError, RecursionError):
            title = None
        with _lock:
            _cache[video] = (time.monotonic() + _CACHE_TTL, title)
            _cache.move_to_end(video)
            while len(_cache) > _CACHE_SIZE:
                _cache.popitem(last=False)
        return title
    finally:
        _slots.release()
