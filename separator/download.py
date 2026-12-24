import subprocess
import tempfile
import time
from collections.abc import Iterator
from contextlib import contextmanager
from http.cookiejar import MozillaCookieJar
from pathlib import Path
from urllib.parse import urlsplit

# YouTube throws these intermittently as anti-bot / rate-limit measures; a retry
# often succeeds. Other errors (404, private, DRM, unavailable) are permanent, so
# we fail fast rather than loop.
_TRANSIENT_MARKERS = ("403", "forbidden", "429", "too many requests")


def _youtube_domain(host: str) -> bool:
    return host == "youtube.com" or host.endswith(".youtube.com")


@contextmanager
def _youtube_session(url: str, cookies_file: Path | None) -> Iterator[Path | None]:
    host = (urlsplit(url).hostname or "").lower()
    if cookies_file is None or not (_youtube_domain(host) or host == "youtu.be"):
        yield None
        return
    source = MozillaCookieJar(str(cookies_file))
    try:
        if cookies_file.stat().st_size > 1024 * 1024:
            raise ValueError("Cookie file too large")
        source.load(ignore_discard=True, ignore_expires=True)
    except (OSError, ValueError):
        raise RuntimeError(
            "YouTube authentication is misconfigured. "
            "Ask the administrator to replace the private session file."
        ) from None
    with tempfile.TemporaryDirectory(prefix="youtube-session-") as directory:
        private_file = Path(directory) / "cookies.txt"
        private_file.touch(mode=0o600, exist_ok=False)
        session = MozillaCookieJar(str(private_file))
        for cookie in source:
            if (
                _youtube_domain(cookie.domain.lstrip(".").lower())
                and not cookie.is_expired()
            ):
                session.set_cookie(cookie)
        if not session:
            raise RuntimeError(
                "YouTube authentication has no usable YouTube session cookies. "
                "Ask the administrator to replace the private session file."
            )
        session.save(ignore_discard=True, ignore_expires=True)
        yield private_file


def public_download_error(message: str) -> str:
    lowered = message.lower()
    if (
        message.startswith("Download failed:")
        and "[youtube]" in lowered
        and "sign in to confirm" in lowered
    ):
        return (
            "Download failed: YouTube requires an authorized session for this video. "
            "Upload the audio file instead, or ask the administrator to configure "
            "YouTube authentication."
        )
    return message


def _download_error(stderr: str) -> str:
    """Pull yt-dlp's own ERROR line out of stderr for a user-facing message."""
    errors = [
        line.strip()
        for line in stderr.splitlines()
        if line.strip().startswith("ERROR:")
    ]
    detail = errors[-1].removeprefix("ERROR:").strip() if errors else "download failed"
    return public_download_error(f"Download failed: {detail}")


def _is_transient(message: str) -> bool:
    lowered = message.lower()
    return any(marker in lowered for marker in _TRANSIENT_MARKERS)


def download_mp3(
    url: str,
    dest_dir: str,
    *,
    max_attempts: int = 3,
    backoff_s: float = 10.0,
    metadata_path: Path | None = None,
    cookies_file: Path | None = None,
) -> tuple[bytes, str]:
    with _youtube_session(url, cookies_file) as session_file:
        authentication = (
            [
                "--cookies",
                str(session_file),
                "--match-filter",
                "availability = public",
            ]
            if session_file is not None
            else []
        )
        last_error = "Download failed"
        for attempt in range(1, max(1, max_attempts) + 1):
            result = subprocess.run(
                [
                    "yt-dlp",
                    "--ignore-config",
                    *authentication,
                    "-f",
                    "bestaudio/best",
                    "-x",
                    "--audio-format",
                    "mp3",
                    "--audio-quality",
                    "0",
                    "--no-playlist",
                    # Artist/creator metadata determines the saved original name.
                    "-o",
                    str(
                        Path(dest_dir)
                        / "%(artist,creator|)s%(artist,creator& - |)s%(title)s.%(ext)s"
                    ),
                    url,
                    *(
                        [
                            "--print-to-file",
                            "after_move:%(.{artist,track,album,duration})j",
                            str(metadata_path),
                        ]
                        if metadata_path is not None
                        else []
                    ),
                ],
                capture_output=True,
                text=True,
            )
            if result.returncode == 0:
                mp3_files = list(Path(dest_dir).glob("*.mp3"))
                if not mp3_files:
                    raise RuntimeError(
                        "Authenticated YouTube download produced no public audio."
                        if session_file is not None
                        else "yt-dlp produced no MP3 file"
                    )
                path = mp3_files[0]
                return path.read_bytes(), path.name
            last_error = _download_error(result.stderr)
            if attempt >= max_attempts or not _is_transient(last_error):
                break
            time.sleep(backoff_s * attempt)
        raise RuntimeError(last_error)
