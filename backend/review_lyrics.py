"""Validate and publish a reviewed correction for a saved LRCLIB reference."""

import argparse
import fcntl
import hashlib
import json
import os
import re
import secrets
import stat
from contextlib import contextmanager, suppress
from pathlib import Path
from urllib.parse import urlsplit

from backend import config, db
from backend.models import JobStatus
from separator.lyrics_reference import ReferenceRecord
from separator.reviewed_lyrics import build_review


def _open_directory(path: Path) -> int:
    """Walk every component without following links, retaining a directory handle."""
    path = path.absolute()
    fd = os.open(path.anchor, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in path.parts[1:]:
            if part in (".", ".."):
                raise ValueError("Unsafe cache path")
            next_fd = os.open(
                part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd
            )
            os.close(fd)
            fd = next_fd
        return fd
    except BaseException:
        os.close(fd)
        raise


def _read_regular(directory: int, name: str) -> bytes:
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("Unsafe cache file")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            return stream.read()
    finally:
        os.close(fd)


@contextmanager
def _lock(directory: int, name: str, *, create: bool):
    flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
    if create:
        flags |= os.O_CREAT
    try:
        fd = os.open(name, flags, 0o600, dir_fd=directory)
    except FileNotFoundError:
        if create:
            raise
        # Dry runs never create files. The record is revalidated on publication.
        yield
        return
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("Unsafe cache lock")
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def _matching_record(value: bytes, review) -> ReferenceRecord | None:
    try:
        cached = json.loads(value)
        record = ReferenceRecord(**cached["record"])
        if (
            record.record_id != review.record_id
            or record.artist != review.artist
            or record.title != review.title
            or record.album != review.album
            or record.duration_s != review.duration_s
            or cached["fetched_at"] != review.fetched_at
            or not record.plain_lyrics
            or record.instrumental
        ):
            return None
        if review.synced_lyrics_sha256 is not None and (
            record.synced_lyrics is None
            or hashlib.sha256(record.synced_lyrics.encode()).hexdigest()
            != review.synced_lyrics_sha256
        ):
            return None
        return record
    except (ValueError, TypeError, KeyError):
        return None


def review_lyrics(
    work_id: int,
    before: str,
    after: str,
    expected_count: int,
    source_url: str,
    reason: str,
    *,
    apply: bool = False,
    replace: bool = False,
) -> dict:
    parsed_url = urlsplit(source_url)
    if (
        parsed_url.username is not None
        or parsed_url.password is not None
        or parsed_url.query
    ):
        raise ValueError("Source URL must not contain credentials or query parameters")
    job = db.get_job(work_id)
    if (
        job is None
        or not job.session_id
        or job.status != JobStatus.DONE
        or job.transcript is None
    ):
        raise ValueError("Work must be an owned completed job with a transcript")
    review = job.transcript.reference
    if (
        review is None
        or review.provider != "LRCLIB"
        or type(review.record_id) is not int
        or review.record_id <= 0
        or review.source_url != f"https://lrclib.net/api/get/{review.record_id}"
        or not review.fetched_at
    ):
        raise ValueError("Work has no identifiable saved LRCLIB reference")
    cache = config.DATA_DIR / "artifacts" / "lyrics-references"
    root = _open_directory(cache)
    try:
        matches = []
        for name in os.listdir(root):  # noqa: PTH208 — iterate the pinned directory fd
            if not re.fullmatch(r"[0-9a-f]{64}\.json", name):
                continue
            record = _matching_record(_read_regular(root, name), review)
            if record is not None:
                matches.append(name)
        if len(matches) != 1:
            raise ValueError("Saved reference cache record is missing or ambiguous")
        name = matches[0]
        with _lock(root, name.removesuffix(".json") + ".lock", create=apply):
            record = _matching_record(_read_regular(root, name), review)
            if record is None:
                raise ValueError("Saved reference cache record changed")
            manifest = build_review(
                record, [(before, after, expected_count)], source_url, reason
            )
            digest = hashlib.sha256(manifest).hexdigest()
            review_name = f"{record.record_id}.json"
            try:
                reviewed = os.open(
                    "reviewed",
                    os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                    dir_fd=root,
                )
            except FileNotFoundError:
                if apply:
                    with suppress(FileExistsError):
                        os.mkdir("reviewed", 0o700, dir_fd=root)
                    reviewed = os.open(
                        "reviewed",
                        os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                        dir_fd=root,
                    )
                else:
                    reviewed = None
            if reviewed is not None:
                try:
                    with _lock(reviewed, f"{record.record_id}.lock", create=apply):
                        try:
                            existing = _read_regular(reviewed, review_name)
                        except FileNotFoundError:
                            existing = None
                        if (
                            existing is not None
                            and existing != manifest
                            and not replace
                        ):
                            raise ValueError(
                                "A different review already exists; use --replace"
                            )
                        if apply and existing != manifest:
                            temporary = f".pending-{secrets.token_hex(16)}"
                            fd = os.open(
                                temporary,
                                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                                0o600,
                                dir_fd=reviewed,
                            )
                            try:
                                with os.fdopen(fd, "wb") as stream:
                                    stream.write(manifest)
                                    stream.flush()
                                    os.fsync(stream.fileno())
                                os.replace(
                                    temporary,
                                    review_name,
                                    src_dir_fd=reviewed,
                                    dst_dir_fd=reviewed,
                                )
                                os.fsync(reviewed)
                            finally:
                                with suppress(FileNotFoundError):
                                    os.unlink(temporary, dir_fd=reviewed)
                finally:
                    os.close(reviewed)
            return {
                "record_id": record.record_id,
                "manifest_sha256": digest,
                "review_path": str(cache / "reviewed" / review_name),
                "source_url": source_url,
                "expected_count": expected_count,
                "applied": apply,
            }
    finally:
        os.close(root)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work-id", type=int, required=True)
    parser.add_argument("--before", required=True)
    parser.add_argument("--after", required=True)
    parser.add_argument("--expected-count", type=int, required=True)
    parser.add_argument("--source-url", required=True)
    parser.add_argument("--reason", required=True)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--replace", action="store_true")
    args = parser.parse_args()
    try:
        receipt = review_lyrics(
            args.work_id,
            args.before,
            args.after,
            args.expected_count,
            args.source_url,
            args.reason,
            apply=args.apply,
            replace=args.replace,
        )
    except (ValueError, OSError) as exc:
        parser.exit(1, f"Review rejected: {exc}\n")
    print(json.dumps(receipt))


if __name__ == "__main__":
    main()
