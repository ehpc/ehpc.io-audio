"""Explicit, operator-invoked producer dependency build; never a deployment import.

Run intentionally with an existing, lookup-addressable isolated admin app as
build context (never a production inference app)::

    python -m separator.build_image --app isolated-admin --environment ehpc-audio

This invokes a real Modal image build and may incur charges. Importing this module
never builds or resolves an image. Normal deployments must use the captured
manifest's immutable image_id and attach current application source separately.

The recipe preserves the producer's existing dependency pins. Resolving its
remaining transitive dependencies is an intentional producer update, not proof
of reproducing an old runtime. After building, explicitly capture a NEW producer
manifest inside that exact image, including its actual packages, decoder, and
prepared/image-bundled asset hashes, before selecting it for deployment. Do not
invent old provenance or bump audio cache identities for UI-only changes.
"""

import argparse

import modal

from separator.cache_versions import PITCH_SOURCE_REVISION


def build_producer_image(app: modal.App) -> modal.Image:
    """Build only the isolated pitch environment atop the retained producer."""
    return (
        modal.Image.from_id("im-tEk6TkOniS4zbFSdqBQsLv")
        .run_commands(
            "/opt/lyrics-structure/bin/pip uninstall -y torchcrepe",
            "python3.12 -m venv /opt/muscriptor",
            "/opt/muscriptor/bin/pip install torch==2.8.0 torchaudio==2.8.0 "
            "--index-url https://download.pytorch.org/whl/cu128",
            "/opt/muscriptor/bin/pip install torch==2.8.0 torchaudio==2.8.0 "
            f"'https://github.com/muscriptor/muscriptor/archive/{PITCH_SOURCE_REVISION}.tar.gz'",
        )
        .build(app)
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--app", required=True, help="Existing app used only as image-build context"
    )
    parser.add_argument(
        "--environment",
        required=True,
        help="Explicit Modal environment containing the app",
    )
    arguments = parser.parse_args()
    # Never create or deploy a standalone service/App as a side effect of a build.
    app = modal.App.lookup(
        arguments.app, environment_name=arguments.environment, create_if_missing=False
    )
    with modal.enable_output():
        image = build_producer_image(app)
    print(image.object_id)


if __name__ == "__main__":
    main()
