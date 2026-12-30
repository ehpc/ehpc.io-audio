"""One-off target-GPU inspection for an additive Beat This producer and model volume.

Run through ``modal run`` in an isolated admin environment after uploading the
pinned checkpoint. No existing asset or production deployment is modified.
The target GPU runtime is required to attest the decoder's shared libraries.
"""

import hashlib
import json
import os
from dataclasses import asdict, replace
from pathlib import Path

import modal

from separator import cache_versions
from separator.producer_manifest import Asset, load_manifest, verify_runtime

IMAGE_ID = os.environ["BEAT_IMAGE_ID"]
VOLUME = os.environ.get("MODEL_VOLUME_NAME", "audio-separator-models")
BASELINE = os.environ.get("BEAT_BASELINE_MANIFEST", "separator/model_manifest.json")
app = modal.App("audio-beat-producer-inspection")
volume = modal.Volume.from_name(VOLUME)
image = (
    modal.Image.from_id(IMAGE_ID)
    .add_local_python_source("separator")
    .add_local_file(BASELINE, "/baseline-manifest.json")
)


@app.function(
    image=image,
    env={"BEAT_IMAGE_ID": IMAGE_ID, "MODEL_VOLUME_NAME": VOLUME},
    volumes={"/model-cache": volume},
    timeout=3600,
    gpu="L40S",
)
def inspect_producer() -> dict:
    root = Path("/model-cache")
    old = load_manifest("/baseline-manifest.json")
    # Attest the retained producers against the actual new image before reusing
    # their signed identities. Never silently bless changed package versions.
    for operation in ("recognition", "alignment", "structure", "pitch"):
        verify_runtime(
            old,
            operation,
            asr_python="/opt/lyrics-reference/bin/python",
            structure_python="/opt/lyrics-structure/bin/python",
            pitch_python="/opt/muscriptor/bin/python",
        )
    for model in old.models:
        verify_runtime(
            old,
            "separation",
            model,
            asr_python="/opt/lyrics-reference/bin/python",
            structure_python="/opt/lyrics-structure/bin/python",
            pitch_python="/opt/muscriptor/bin/python",
        )
    old.verify_assets(root)
    checkpoint = root / cache_versions.BEAT_ASSET
    size = checkpoint.stat().st_size
    with checkpoint.open("rb") as stream:
        revision = hashlib.file_digest(stream, "sha256").hexdigest()
    if revision != cache_versions.BEAT_SHA256 or size != 81058141:
        raise ValueError("Beat This checkpoint digest or size mismatch")
    asset = Asset(cache_versions.BEAT_ASSET, revision, size)
    if any(item.path == asset.path for item in old.assets):
        raise ValueError("Beat asset already present in baseline")
    packages = cache_versions.environment_revisions(
        "/opt/muscriptor/bin/python", cache_versions.BEAT_PACKAGES
    )
    structure = replace(
        old.structure, pitch_packages={**old.structure.pitch_packages, **packages}
    )
    manifest = replace(
        old,
        image_id=IMAGE_ID,
        structure=structure,
        versions={
            **old.versions,
            "BEAT": cache_versions.BEAT,
            "BEAT_SOURCE_REVISION": cache_versions.BEAT_SOURCE_REVISION,
            "BEAT_SHA256": revision,
        },
        assets=(*old.assets, asset),
        operation_assets={**old.operation_assets, "beat": (asset.path,)},
    )
    manifest.operation_identity("beat")
    verify_runtime(
        manifest,
        "beat",
        asr_python="/opt/lyrics-reference/bin/python",
        structure_python="/opt/lyrics-structure/bin/python",
        pitch_python="/opt/muscriptor/bin/python",
    )
    for operation in ("recognition", "alignment", "structure", "pitch"):
        if old.operation_identity(operation) != manifest.operation_identity(operation):
            raise ValueError(f"Existing producer identity changed: {operation}")
    return {
        "manifest": manifest.to_dict(),
        "assets": [asdict(a) for a in manifest.assets],
    }


@app.local_entrypoint()
def main(output: str, receipt: str):
    result = inspect_producer.remote()
    Path(output).write_text(json.dumps(result["manifest"], indent=2) + "\n")
    receipt_value = {
        "complete": True,
        "image_id": IMAGE_ID,
        "volume_id": volume.object_id,
        "fingerprint_source_sha256": hashlib.sha256(
            Path(__file__).read_bytes()
        ).hexdigest(),
        "assets": result["assets"],
        "image_assets": [],
    }
    Path(receipt).write_text(json.dumps(receipt_value, indent=2) + "\n")
