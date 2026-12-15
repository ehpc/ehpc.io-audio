"""Real isolated GPU calls with shared read-only weights and private CPU outputs."""

import logging
import os
import time
from pathlib import Path
from uuid import uuid4

from backend import config, modal_client
from separator.inference import PRODUCTION_APP_NAME, InferenceRequest
from separator.inference_transport import InferenceTransferError
from separator.modal_app import GPU_POOL_SELECTOR, TIMEOUT
from separator.prepare_models import ensure_prepared
from separator.processing import ProcessingContext
from separator.producer_manifest import load_manifest

logger = logging.getLogger(__name__)
SMOKE_RESULT_TIMEOUT_S = TIMEOUT + 60
FIRST_RESULT_TIMEOUT_S = 300


def gpu_context(root: Path) -> ProcessingContext:
    """Use the deployed test pool, never a second function or production app."""
    if (
        not os.environ.get("MODAL_APP_NAME")
        or config.MODAL_APP_NAME
        in {
            "audio-separator",
            "audio-separator-v2",
            "audio-inference-v3",
            "audio-inference-v4",
            "audio-inference-v5",
            "audio-inference-v6",
            PRODUCTION_APP_NAME,
        }
        or os.environ.get("MODAL_APP_NAME") != config.MODAL_APP_NAME
        or os.environ.get("MODAL_TEST_GPU") not in {"L4", "L40S", GPU_POOL_SELECTOR}
    ):
        raise RuntimeError(
            "GPU smoke requires an explicit isolated app and supported MODAL_TEST_GPU"
        )
    manifest = load_manifest(config.PRODUCER_MANIFEST)
    pending: dict[str, str] = {}
    first_result = True

    def infer(request: InferenceRequest, key: str) -> bytes:
        nonlocal first_result
        ensure_prepared(
            manifest,
            request,
            config.prepared_models_root(),
            config.MODEL_VOLUME_NAME,
            config.MODAL_ENVIRONMENT,
        )
        output_id = uuid4().hex
        pending[key] = output_id
        budget = FIRST_RESULT_TIMEOUT_S if first_result else SMOKE_RESULT_TIMEOUT_S
        deadline = time.monotonic() + budget
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("Inference stage timed out before dispatch")
        modal_client.stage_input(
            request,
            output_id,
            timeout=min(config.MODAL_INPUT_UPLOAD_TIMEOUT_S, remaining),
        )
        if time.monotonic() >= deadline:
            raise TimeoutError("Inference stage timed out before dispatch")
        failure: InferenceTransferError | None = None
        call = modal_client.spawn(
            output_id,
            operation=request.operation,
            producer_digest=request.producer_digest,
        )
        try:
            returned_id = call.get(timeout=max(0, deadline - time.monotonic()))
        except InferenceTransferError as error:
            if error.output_id != output_id:
                raise ValueError(
                    "Inference failure belongs to another transfer"
                ) from error
            failure = error
        except BaseException:
            # Only isolated smoke calls are cancelled; keep staged inputs and
            # diagnostics for investigation even if cancellation itself fails.
            try:
                call.cancel()
            except BaseException as error:
                logger.warning(
                    "Could not cancel isolated test inference (%s)",
                    type(error).__name__,
                )
            raise
        else:
            if returned_id != output_id:
                raise ValueError("Inference returned another transport identity")
        try:
            result = modal_client.read_result(
                output_id,
                request.fingerprint(),
                diagnostics_root=root / "diagnostics",
            )
            first_result = False
            return result
        except FileNotFoundError:
            if failure is not None:
                raise failure from None
            raise

    def on_committed(key: str, _artifact_path: Path) -> None:
        output_id = pending.get(key)
        if output_id is not None:
            try:
                modal_client.cleanup(output_id)
            except Exception as error:
                logger.warning(
                    "Deferred cleanup of test transfer %s (%s)",
                    output_id,
                    type(error).__name__,
                )
            else:
                del pending[key]

    root.mkdir(parents=True, exist_ok=True)
    return ProcessingContext(root, manifest, infer, on_committed=on_committed)
