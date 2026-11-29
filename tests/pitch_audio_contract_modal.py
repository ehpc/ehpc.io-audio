"""Run the pitch input contract in the captured image without GPU or weights."""

import json
import os
import subprocess
import sys
from pathlib import Path
from uuid import uuid4

import modal

ROOT = Path(__file__).resolve().parent.parent
if modal.is_local():
    sys.path.insert(0, str(ROOT))
    image_id = json.loads((ROOT / "separator/model_manifest.json").read_text())[
        "image_id"
    ]
else:
    image_id = os.environ["PITCH_AUDIO_CONTRACT_IMAGE_ID"]
image = modal.Image.from_id(image_id)
if modal.is_local():
    image = image.add_local_python_source("separator").add_local_file(
        ROOT / "tests/pitch_audio_contract.py", "/tmp/pitch-audio-contract.py"
    )
app = modal.App(f"audio-pitch-contract-{uuid4().hex[:12]}")


@app.function(
    image=image,
    env={"PITCH_AUDIO_CONTRACT_IMAGE_ID": image_id},
    timeout=180,
    startup_timeout=180,
    min_containers=0,
    max_containers=1,
    retries=0,
    cpu=2,
    memory=4096,
    block_network=True,
)
def contract() -> str:
    result = subprocess.run(
        ["/opt/muscriptor/bin/python", "/tmp/pitch-audio-contract.py"],
        capture_output=True,
        text=True,
        timeout=150,
    )
    if result.returncode:
        raise RuntimeError(f"Pitch audio contract failed: {result.stderr[-2000:]}")
    return result.stdout


def main() -> None:
    with app.run(environment_name="ehpc-audio"):
        print(f"Pitch audio contract app: {app.app_id}", flush=True)
        call = contract.spawn()
        try:
            print(call.get(timeout=180), end="")
        except TimeoutError:
            call.cancel(terminate_containers=True)
            raise


if __name__ == "__main__":
    main()
