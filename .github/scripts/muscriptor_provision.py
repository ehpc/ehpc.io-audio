#!/usr/bin/env python3
"""One-run CPU-only MuScriptor fetch/upload; never run before Root GO."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
from pathlib import Path, PurePosixPath
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

MODEL_ID = "MuScriptor/muscriptor-large"
REVISION = "8809fdfbed2affa7ade94a7059e746e3880720e7"
EXPECTED_CONFIG_SHA256 = "16bedd02b18770e43740419b0d5777f231047e96e8987f498e8a1123c39c9852"
EXPECTED_CONFIG_BYTES = 125
EXPECTED_WEIGHT_BYTES = 5_465_642_136
EXPECTED_SHAPE = {
    "model_type": "muscriptor",
    "variant": "large",
    "dim": 1536,
    "num_heads": 24,
    "num_layers": 48,
}
VOLUME_NAME = "audio-separator-models"
MODAL_ENVIRONMENT = "ehpc-audio"
REMOTE_DIR = f"muscriptor/{REVISION}"
REMOTE_FILES = ("config.json", "model.safetensors")
CHUNK_BYTES = 8 * 1024 * 1024
MIN_FREE_BYTES = EXPECTED_WEIGHT_BYTES + 1_073_741_824
_HEX_SHA256 = re.compile(r"^[0-9a-f]{64}$")


class SafeFailure(Exception):
    """An explicitly sanitized, metadata-only diagnostic."""


class _SafeRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if urlsplit(newurl).scheme != "https":
            raise URLError("Rejected non-HTTPS redirect")
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is None:
            return None
        if urlsplit(req.full_url).netloc != urlsplit(newurl).netloc:
            redirected.remove_header("Authorization")
            redirected.remove_header("authorization")
        return redirected


def _opener():
    return build_opener(_SafeRedirect())


def _request(opener, url: str, method: str, token: str):
    request = Request(
        url,
        headers={"Authorization": f"Bearer {token}"},
        method=method,
    )
    try:
        return opener.open(request, timeout=90)
    except HTTPError as error:
        raise SafeFailure(f"Hugging Face {method} returned HTTP {error.code}") from None
    except (URLError, TimeoutError, OSError):
        raise SafeFailure(f"Hugging Face {method} request failed") from None


def _runner_temp() -> Path:
    return Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)


def _stage_root(*, create: bool) -> Path:
    root = _runner_temp() / "muscriptor-stage"
    if root.is_symlink():
        raise SafeFailure("Runner staging directory must not be a symlink")
    if not root.exists():
        if not create:
            raise SafeFailure("Runner staging directory is missing")
        root.mkdir(mode=0o700)
    if not root.is_dir():
        raise SafeFailure("Runner staging path is not a directory")
    os.chmod(root, 0o700)
    return root


def _hf_home() -> None:
    runner_temp = _runner_temp()
    path = Path(os.environ["HF_HOME"])
    if not path.is_absolute():
        raise SafeFailure("HF_HOME must be an absolute private runner path")
    resolved = path.resolve()
    if resolved == runner_temp or runner_temp not in resolved.parents:
        raise SafeFailure("HF_HOME must be private under RUNNER_TEMP")
    if path.is_symlink():
        raise SafeFailure("HF_HOME must not be a symlink")
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(path, 0o700)


def _modal_volume():
    import modal

    try:
        volume = modal.Volume.from_name(
            VOLUME_NAME,
            environment_name=MODAL_ENVIRONMENT,
            create_if_missing=False,
        )
        volume.hydrate()
    except Exception:
        raise SafeFailure("Could not resolve the existing authorized Modal model volume") from None
    if not volume.object_id:
        raise SafeFailure("Modal model volume returned no immutable object id")
    return volume


def _revision_present(volume) -> bool:
    try:
        root_entries = list(volume.listdir("/"))
        has_namespace = any(
            PurePosixPath(entry.path).name == "muscriptor" for entry in root_entries
        )
        if not has_namespace:
            return False
        entries = list(volume.listdir("/muscriptor"))
    except Exception:
        raise SafeFailure("Could not inspect the bounded MuScriptor volume namespace") from None
    for entry in entries:
        parts = PurePosixPath(entry.path).parts
        if REVISION in parts:
            return True
    return False


def preflight() -> None:
    root = _stage_root(create=True)
    volume = _modal_volume()
    if _revision_present(volume):
        raise SafeFailure("Pinned MuScriptor volume revision already exists; refusing overwrite")
    receipt = {
        "volume": VOLUME_NAME,
        "environment": MODAL_ENVIRONMENT,
        "volume_id": volume.object_id,
        "remote_directory": REMOTE_DIR,
        "target_revision_absent": True,
    }
    path = root / "preflight-receipt.json"
    with path.open("x", encoding="utf-8") as output:
        os.chmod(path, 0o600)
        json.dump(receipt, output, sort_keys=True)
        output.write("\n")
    print(json.dumps(receipt, sort_keys=True))


def _weight_metadata(opener, token: str) -> tuple[str | None, int | None]:
    url = f"https://huggingface.co/api/models/{MODEL_ID}/revision/{REVISION}?blobs=true"
    with _request(opener, url, "GET", token) as response:
        payload = response.read(2 * 1024 * 1024 + 1)
    if len(payload) > 2 * 1024 * 1024:
        raise SafeFailure("HF model metadata exceeded the bounded response size")
    try:
        metadata = json.loads(payload)
        entry = next(
            item
            for item in metadata["siblings"]
            if item.get("rfilename") == "model.safetensors"
        )
    except (json.JSONDecodeError, KeyError, StopIteration, TypeError):
        raise SafeFailure("Pinned HF metadata omitted model.safetensors") from None
    lfs = entry.get("lfs")
    if not isinstance(lfs, dict):
        return None, None
    digests = set()
    for field in ("sha256", "oid"):
        value = lfs.get(field)
        if value is None:
            continue
        digest = str(value).removeprefix("sha256:").lower()
        if not _HEX_SHA256.fullmatch(digest):
            raise SafeFailure(f"HF metadata supplied a non-SHA256 LFS {field}")
        digests.add(digest)
    if len(digests) > 1:
        raise SafeFailure("HF metadata LFS SHA256 fields disagree")
    digest = next(iter(digests), None)
    size = lfs.get("size")
    if size is not None and (type(size) is not int or size <= 0):
        raise SafeFailure("HF metadata supplied an invalid LFS object size")
    return digest, size


def _download_config(opener, token: str, root: Path) -> dict:
    url = f"https://huggingface.co/{MODEL_ID}/resolve/{REVISION}/config.json"
    with _request(opener, url, "GET", token) as response:
        content = response.read(EXPECTED_CONFIG_BYTES + 1)
    if len(content) != EXPECTED_CONFIG_BYTES:
        raise SafeFailure("Pinned config byte count differs from the authorized probe")
    actual_sha = hashlib.sha256(content).hexdigest()
    if actual_sha != EXPECTED_CONFIG_SHA256:
        raise SafeFailure("Pinned config SHA256 differs from the authorized probe")
    try:
        config = json.loads(content)
    except json.JSONDecodeError:
        raise SafeFailure("Pinned config is not valid JSON") from None
    if any(config.get(key) != value for key, value in EXPECTED_SHAPE.items()):
        raise SafeFailure("Pinned config architecture differs from MuScriptor large")
    path = root / "config.json"
    with path.open("xb") as output:
        output.write(content)
    os.chmod(path, 0o600)
    return {**EXPECTED_SHAPE, "bytes": len(content), "sha256": actual_sha}


def _download_weights(
    opener,
    token: str,
    root: Path,
    expected_lfs_sha: str | None,
    expected_lfs_size: int | None,
) -> dict:
    url = f"https://huggingface.co/{MODEL_ID}/resolve/{REVISION}/model.safetensors"
    with _request(opener, url, "HEAD", token) as response:
        size_header = response.headers.get("x-linked-size") or response.headers.get("content-length")
        if not size_header or not size_header.isdecimal():
            raise SafeFailure("Authorized weight HEAD omitted a valid byte size")
        head_size = int(size_header)
        if response.status != 200 or head_size != EXPECTED_WEIGHT_BYTES:
            raise SafeFailure("Authorized weight HEAD differs from the pinned probe")
    if expected_lfs_size is not None and expected_lfs_size != head_size:
        raise SafeFailure("HF metadata LFS size disagrees with the authorized weight HEAD")

    partial = root / "model.safetensors.partial"
    final_path = root / "model.safetensors"
    digest = hashlib.sha256()
    count = 0
    with _request(opener, url, "GET", token) as response, partial.open("xb") as output:
        if response.status != 200:
            raise SafeFailure("Authorized weight GET did not return HTTP 200")
        os.chmod(partial, 0o600)
        while chunk := response.read(CHUNK_BYTES):
            count += len(chunk)
            if count > head_size:
                raise SafeFailure("Weight stream exceeded its declared byte size")
            digest.update(chunk)
            output.write(chunk)
        output.flush()
        os.fsync(output.fileno())
    actual_sha = digest.hexdigest()
    if count != head_size:
        partial.unlink(missing_ok=True)
        raise SafeFailure("Weight stream was shorter than its declared byte size")
    if expected_lfs_sha is not None and actual_sha != expected_lfs_sha:
        partial.unlink(missing_ok=True)
        raise SafeFailure("Downloaded SHA256 disagrees with authenticated HF LFS metadata")
    os.replace(partial, final_path)
    return {
        "bytes": count,
        "sha256": actual_sha,
        "hf_lfs_sha256": expected_lfs_sha,
        "hf_lfs_size_bytes": expected_lfs_size,
        "hf_lfs_digest_matched": expected_lfs_sha is not None,
        "head_http_status": 200,
    }


def download() -> None:
    token = os.environ.pop("HF_TOKEN", None)
    if not token:
        raise SafeFailure("HF_TOKEN is unavailable to the authorized download step")
    _hf_home()
    runner_temp = _runner_temp()
    if shutil.disk_usage(runner_temp).free < MIN_FREE_BYTES:
        raise SafeFailure("Insufficient runner disk headroom for one bounded model download")
    root = _stage_root(create=False)
    if any((root / name).exists() for name in (*REMOTE_FILES, "download-receipt.json")):
        raise SafeFailure("Staged assets already exist; refusing a duplicate model download")
    opener = _opener()
    lfs_sha, lfs_size = _weight_metadata(opener, token)
    config = _download_config(opener, token, root)
    weights = _download_weights(opener, token, root, lfs_sha, lfs_size)
    del token
    receipt = {
        "model": MODEL_ID,
        "revision": REVISION,
        "volume": VOLUME_NAME,
        "environment": MODAL_ENVIRONMENT,
        "remote_directory": REMOTE_DIR,
        "config": config,
        "weights": weights,
        "whole_file_sha256_verified_locally": True,
        "post_upload_full_byte_verification": "pending exact-image CPU capture",
    }
    path = root / "download-receipt.json"
    with path.open("x", encoding="utf-8") as output:
        os.chmod(path, 0o600)
        json.dump(receipt, output, sort_keys=True)
        output.write("\n")
    text = json.dumps(receipt, sort_keys=True)
    print(f"::notice file=.github/workflows/muscriptor-provision.yml,line=1,title=Sanitized MuScriptor download receipt::{text}")
    print(text)


def upload() -> None:
    if os.environ.get("HF_TOKEN"):
        raise SafeFailure("HF_TOKEN must not be present in the Modal upload step")
    root = _stage_root(create=False)
    preflight_receipt = json.loads((root / "preflight-receipt.json").read_text("utf-8"))
    receipt = json.loads((root / "download-receipt.json").read_text("utf-8"))
    if receipt.get("model") != MODEL_ID or receipt.get("revision") != REVISION:
        raise SafeFailure("Download receipt does not match the pinned model")
    if receipt.get("whole_file_sha256_verified_locally") is not True:
        raise SafeFailure("Refusing upload without locally verified full-file SHA256")
    if receipt.get("weights", {}).get("bytes") != EXPECTED_WEIGHT_BYTES:
        raise SafeFailure("Staged model size differs from the authorized probe")
    local_files = {name: root / name for name in REMOTE_FILES}
    asset_receipts = {"config.json": receipt["config"], "model.safetensors": receipt["weights"]}
    for name, path in local_files.items():
        if path.is_symlink() or not path.is_file():
            raise SafeFailure(f"Staged asset is missing or not a regular file: {name}")
        if path.stat().st_size != asset_receipts[name]["bytes"]:
            raise SafeFailure(f"Staged asset size changed before upload: {name}")

    volume = _modal_volume()
    if volume.object_id != preflight_receipt.get("volume_id"):
        raise SafeFailure("Modal volume identity changed after preflight")
    if _revision_present(volume):
        raise SafeFailure("Pinned revision appeared after preflight; refusing overwrite")
    destination = f"/{REMOTE_DIR}"
    try:
        with volume.batch_upload(force=False) as batch:
            batch.put_file(str(local_files["config.json"]), f"{destination}/config.json")
            batch.put_file(
                str(local_files["model.safetensors"]),
                f"{destination}/model.safetensors",
            )
    except Exception:
        raise SafeFailure("Modal batch upload failed; inspect the new path before any retry") from None
    try:
        visible = list(volume.listdir(destination))
    except Exception:
        raise SafeFailure("Upload returned but target listing failed; do not retry before inspection") from None
    visible_names = {PurePosixPath(entry.path).name for entry in visible}
    if not set(REMOTE_FILES) <= visible_names:
        raise SafeFailure("Upload batch returned but both files are not visible; do not retry")

    report = {
        "model": MODEL_ID,
        "revision": REVISION,
        "volume": VOLUME_NAME,
        "volume_id": volume.object_id,
        "environment": MODAL_ENVIRONMENT,
        "assets": [
            {"path": f"{REMOTE_DIR}/{name}", **asset_receipts[name]}
            for name in REMOTE_FILES
        ],
        "upload_batch_completed": True,
        "target_paths_visible": True,
        "post_upload_content_sha256_verified": False,
        "post_upload_full_byte_verification": "pending exact-image CPU capture",
    }
    text = json.dumps(report, sort_keys=True)
    print(f"::notice file=.github/workflows/muscriptor-provision.yml,line=1,title=Sanitized MuScriptor upload receipt::{text}")
    print(text)


def main() -> None:
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("preflight", "download", "upload"))
    command = parser.parse_args().command
    try:
        if command == "preflight":
            preflight()
        elif command == "download":
            download()
        else:
            upload()
    except SafeFailure as error:
        raise SystemExit(f"MuScriptor {command} failed: {error}") from None
    except Exception as error:
        raise SystemExit(
            f"MuScriptor {command} failed: unexpected {type(error).__name__}; details withheld"
        ) from None


if __name__ == "__main__":
    main()
