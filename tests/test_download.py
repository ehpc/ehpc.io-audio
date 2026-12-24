import subprocess
from http.cookiejar import MozillaCookieJar
from pathlib import Path

import pytest
from yt_dlp.utils import match_filter_func

from separator import download
from separator.download import _download_error, download_mp3

FORBIDDEN = "ERROR: unable to download video data: HTTP Error 403: Forbidden\n"
NOT_FOUND = (
    "ERROR: [generic] x: Unable to download webpage: HTTP Error 404: Not Found\n"
)


def test_download_error_extracts_ytdlp_message() -> None:
    stderr = (
        "[youtube] Extracting URL: https://...\n"
        "ERROR: [youtube] abc: HTTP Error 403: Forbidden\n"
    )
    assert (
        _download_error(stderr)
        == "Download failed: [youtube] abc: HTTP Error 403: Forbidden"
    )


def test_download_error_uses_last_error_line() -> None:
    stderr = "ERROR: first\nsome noise\nERROR: last one\n"
    assert _download_error(stderr) == "Download failed: last one"


def test_download_error_falls_back_when_no_error_line() -> None:
    assert (
        _download_error("just some progress output\n")
        == "Download failed: download failed"
    )


def _fake_runner(fail_times: int, stderr: str) -> tuple[object, dict]:
    state = {"calls": 0}

    def fake_run(
        cmd: list[str], capture_output: bool, text: bool
    ) -> subprocess.CompletedProcess:
        state["calls"] += 1
        dest = Path(cmd[cmd.index("-o") + 1]).parent
        if state["calls"] <= fail_times:
            return subprocess.CompletedProcess(cmd, 1, "", stderr)
        (dest / "song.mp3").write_bytes(b"audio")
        return subprocess.CompletedProcess(cmd, 0, "", "")

    return fake_run, state


def test_retries_transient_403_then_succeeds(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    fake_run, state = _fake_runner(fail_times=1, stderr=FORBIDDEN)
    monkeypatch.setattr(download.subprocess, "run", fake_run)

    data, name = download_mp3("https://x", str(tmp_path), max_attempts=3, backoff_s=0)
    assert data == b"audio" and name == "song.mp3"
    assert state["calls"] == 2  # failed once, retried, succeeded


def test_does_not_retry_permanent_404(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    fake_run, state = _fake_runner(fail_times=99, stderr=NOT_FOUND)
    monkeypatch.setattr(download.subprocess, "run", fake_run)

    with pytest.raises(RuntimeError, match="404"):
        download_mp3("https://x", str(tmp_path), max_attempts=3, backoff_s=0)
    assert state["calls"] == 1  # permanent error -> no retry


def test_caps_retries_for_persistent_403(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    fake_run, state = _fake_runner(fail_times=99, stderr=FORBIDDEN)
    monkeypatch.setattr(download.subprocess, "run", fake_run)

    with pytest.raises(RuntimeError, match="403"):
        download_mp3("https://x", str(tmp_path), max_attempts=3, backoff_s=0)
    assert state["calls"] == 3  # capped at max_attempts, no infinite loop


def _session_file(tmp_path: Path) -> Path:
    path = tmp_path / "operator-cookies.txt"
    path.write_text(
        "# Netscape HTTP Cookie File\n"
        "#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t4102444800\tSID\tyoutube-secret\n"
        ".google.com\tTRUE\t/\tTRUE\t4102444800\tSID\tgoogle-secret\n"
        ".notyoutube.com\tTRUE\t/\tTRUE\t4102444800\tSID\tunrelated-secret\n"
    )
    path.chmod(0o440)
    return path


@pytest.mark.parametrize("succeeds", [True, False])
def test_authenticated_download_uses_private_scoped_copy_and_cleans_up(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, succeeds: bool
) -> None:
    source = _session_file(tmp_path)
    original = source.read_bytes()
    copies: list[Path] = []

    def run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess:
        private = Path(cmd[cmd.index("--cookies") + 1])
        copies.append(private)
        assert private != source and private.parent != tmp_path
        assert private.stat().st_mode & 0o777 == 0o600
        cookies = MozillaCookieJar(str(private))
        cookies.load(ignore_discard=True, ignore_expires=True)
        assert {(cookie.domain, cookie.value) for cookie in cookies} == {
            (".youtube.com", "youtube-secret")
        }
        assert "--ignore-config" in cmd
        private.write_text("rotated by yt-dlp")
        if not succeeds:
            return subprocess.CompletedProcess(
                cmd, 1, "", "ERROR: [youtube] x: Sign in to confirm you are not a bot."
            )
        (tmp_path / "song.mp3").write_bytes(b"downloaded public audio")
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr(download.subprocess, "run", run)
    if succeeds:
        assert download_mp3(
            "https://music.youtube.com/watch?v=abcdefghijk",
            str(tmp_path),
            cookies_file=source,
        ) == (b"downloaded public audio", "song.mp3")
    else:
        with pytest.raises(RuntimeError, match="requires an authorized session"):
            download_mp3(
                "https://music.youtube.com/watch?v=abcdefghijk",
                str(tmp_path),
                cookies_file=source,
                backoff_s=0,
            )
    assert len(copies) == 1
    assert not copies[0].exists()
    assert source.read_bytes() == original


@pytest.mark.parametrize(
    "availability", ["private", "needs_auth", "premium_only", "subscriber_only", None]
)
def test_server_session_cannot_download_nonpublic_recordings(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, availability: str | None
) -> None:
    source = _session_file(tmp_path)

    def run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess:
        selected = cmd[cmd.index("--match-filter") + 1]
        predicate = match_filter_func(selected)
        assert predicate({"availability": "public"}, incomplete=False) is None
        rejected = predicate({"availability": availability}, incomplete=False)
        if not rejected:
            (tmp_path / "private.mp3").write_bytes(b"account-only audio")
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr(download.subprocess, "run", run)
    with pytest.raises(RuntimeError, match="produced no public audio"):
        download_mp3(
            "https://www.youtube.com/watch?v=abcdefghijk",
            str(tmp_path),
            cookies_file=source,
        )
    assert not (tmp_path / "private.mp3").exists()


def test_non_youtube_download_does_not_read_or_forward_session(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    def run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess:
        assert "--cookies" not in cmd
        (tmp_path / "song.mp3").write_bytes(b"public audio")
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr(download.subprocess, "run", run)
    assert download_mp3(
        "https://notyoutube.com/audio",
        str(tmp_path),
        cookies_file=tmp_path / "does-not-exist",
    ) == (b"public audio", "song.mp3")


@pytest.mark.parametrize(
    "content",
    [
        "malformed-sensitive-cookie",
        "# Netscape HTTP Cookie File\n"
        ".youtube.com\tTRUE\t/\tTRUE\t1\tSID\texpired-sensitive-cookie\n",
    ],
)
def test_unusable_session_fails_without_exposing_credentials(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, content: str
) -> None:
    source = tmp_path / "cookies.txt"
    source.write_text(content)
    run, state = _fake_runner(fail_times=0, stderr="")
    monkeypatch.setattr(download.subprocess, "run", run)
    with pytest.raises(RuntimeError, match="YouTube authentication") as failure:
        download_mp3("https://youtu.be/abcdefghijk", str(tmp_path), cookies_file=source)
    assert "sensitive-cookie" not in str(failure.value)
    assert str(source) not in str(failure.value)
    assert state["calls"] == 0


def test_youtube_sign_in_challenge_is_actionable_and_not_retried(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    run, state = _fake_runner(
        fail_times=99,
        stderr=(
            "ERROR: [youtube] kAPj9oP4q_w: Sign in to confirm you\u2019re not a bot. "
            "HTTP Error 403. Use --cookies-from-browser or --cookies.\n"
        ),
    )
    monkeypatch.setattr(download.subprocess, "run", run)
    with pytest.raises(RuntimeError, match="Upload the audio file instead") as failure:
        download_mp3(
            "https://www.youtube.com/watch?v=kAPj9oP4q_w",
            str(tmp_path),
            max_attempts=3,
            backoff_s=0,
        )
    assert "--cookies" not in str(failure.value)
    assert state["calls"] == 1
