"""CPU-only analysis of originals and postprocessing of completed stems."""

import json
import os
import re
import subprocess
import tempfile
from decimal import ROUND_HALF_UP, Decimal, localcontext
from pathlib import Path

from separator import cache_versions
from separator.artifact_cache import cache_key, cached_bytes, digest
from separator.options import SeparationOptions

_NOTES = ("C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B")
_PITCH_CLASSES = {note: index for index, note in enumerate(_NOTES)}
_PITCH_CLASSES.update({"C#": 1, "D#": 3, "F#": 6, "G#": 8, "A#": 10})


def _number(value: float) -> str:
    """Shortest roundtrip-safe spelling without a redundant decimal point."""
    text = repr(float(value))
    return text.removesuffix(".0")


def _run(command: list[str]) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(command, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as exc:
        detail = exc.stderr.strip() or exc.stdout.strip() or "no diagnostic output"
        raise RuntimeError(f"{command[0]} failed ({exc.returncode}): {detail}") from exc
    except FileNotFoundError as exc:
        raise RuntimeError(f"Required audio tool not found: {command[0]}") from exc


def transform_audio(
    audio_bytes: bytes,
    options: SeparationOptions,
    cache_dir: Path | None = None,
) -> bytes:
    if options.pitch_semitones == 0 and options.tempo_percent == 100:
        return audio_bytes
    root = (
        cache_dir or Path(os.environ.get("DATA_DIR", "/data")) / "artifacts"
    ) / "transforms"
    key = cache_key(
        cache_versions.TRANSFORM,
        digest(audio_bytes),
        cache_versions.binary_revision("ffmpeg"),
        cache_versions.binary_revision("rubberband"),
        options.pitch_semitones,
        options.tempo_percent,
    )
    return cached_bytes(root, key, lambda: _transform_audio(audio_bytes, options))


def _transform_audio(audio_bytes: bytes, options: SeparationOptions) -> bytes:
    """Apply independent pitch and tempo adjustments in one offline R3 pass."""

    with tempfile.TemporaryDirectory(prefix="vocals-transform-") as directory:
        root = Path(directory)
        source = root / "source.mp3"
        decoded = root / "decoded.wav"
        transformed = root / "transformed.wav"
        output = root / "output.mp3"
        source.write_bytes(audio_bytes)
        _run(
            [
                "ffmpeg",
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-i",
                str(source),
                "-map",
                "0:a:0",
                "-vn",
                "-c:a",
                "pcm_f32le",
                str(decoded),
            ]
        )
        _run(
            [
                "rubberband",
                "--fine",
                "--formant",
                "--pitch",
                _number(options.pitch_semitones),
                "--tempo",
                f"100:{_number(options.tempo_percent)}",
                str(decoded),
                str(transformed),
            ]
        )
        _run(
            [
                "ffmpeg",
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-i",
                str(transformed),
                "-map",
                "0:a:0",
                "-vn",
                "-c:a",
                "libmp3lame",
                "-q:a",
                "0",
                str(output),
            ]
        )
        return output.read_bytes()


def mix_audio(inputs: list[Path], output: Path) -> None:
    """Time-align and sum at unity gain, limiting only peaks (no auto makeup).

    A 0.89 ceiling leaves about 1 dB of headroom for MP3 reconstruction peaks.
    Unlike amix's default normalization, quiet passages retain their level.
    """
    if len(inputs) < 2 or len(set(inputs)) != len(inputs):
        raise ValueError("mix_audio requires at least two distinct input paths")
    filters = [
        f"[{index}:a:0]aresample=48000:first_pts=0,"
        f"aformat=sample_fmts=fltp:channel_layouts=stereo[in{index}]"
        for index in range(len(inputs))
    ]
    filters.append(
        "".join(f"[in{index}]" for index in range(len(inputs)))
        + f"amix=inputs={len(inputs)}:duration=longest:"
        "dropout_transition=0:normalize=0,"
        "alimiter=limit=0.89:attack=5:release=50:level=false:latency=true[out]"
    )
    _run(
        [
            "ffmpeg",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            *(argument for path in inputs for argument in ("-i", str(path))),
            "-filter_complex",
            ";".join(filters),
            "-map",
            "[out]",
            "-c:a",
            "libmp3lame",
            "-q:a",
            "0",
            str(output),
        ]
    )


def detect_key(
    audio_bytes: bytes,
    filename: str,
    cache_dir: Path | None = None,
) -> str | None:
    """Share decoded-source analysis across preview, jobs and sessions."""
    root = cache_dir or Path(os.environ.get("DATA_DIR", "/data")) / "artifacts"
    decoder = cache_versions.binary_revision("ffmpeg")
    decoded = cached_bytes(
        root / "key-decode",
        cache_key(cache_versions.DECODE, decoder, digest(audio_bytes)),
        lambda: _decode_key_audio(audio_bytes, filename),
    )
    value = cached_bytes(
        root / "keys",
        cache_key(
            cache_versions.KEY,
            cache_versions.DECODE,
            decoder,
            cache_versions.binary_revision("keyfinder-cli"),
            digest(decoded),
        ),
        lambda: json.dumps(_detect_decoded_key(decoded)).encode(),
    )
    return json.loads(value)


def _decode_key_audio(audio_bytes: bytes, filename: str) -> bytes:
    with tempfile.TemporaryDirectory(prefix="vocals-key-") as directory:
        # The absolute, fixed basename cannot be interpreted as a CLI option or
        # escape the temporary directory, even for hostile upload filenames.
        suffix = Path(filename).suffix
        if not re.fullmatch(r"\.[A-Za-z0-9]{1,10}", suffix):
            suffix = ".audio"
        source = Path(directory) / f"original{suffix}"
        source.write_bytes(audio_bytes)
        analysis = Path(directory) / "analysis.wav"
        # keyfinder-cli retains decoded samples and libkeyfinder copies them.
        # Full-rate stereo exceeds 512 MiB for ordinary six-minute songs.
        # libkeyfinder itself averages channels and low-passes below 2 kHz;
        # mono 11025 Hz preserves that band while avoiding full-rate allocation.
        # Decode every frame: no excerpt, duration limit, or original-file change.
        _run(
            [
                "ffmpeg",
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(source),
                "-map",
                "0:a:0",
                "-vn",
                "-map_metadata",
                "-1",
                "-ac",
                "1",
                "-ar",
                "11025",
                "-c:a",
                "pcm_s16le",
                str(analysis),
            ]
        )
        return analysis.read_bytes()


def _detect_decoded_key(decoded: bytes) -> str | None:
    with tempfile.TemporaryDirectory(prefix="vocals-key-") as directory:
        analysis = Path(directory) / "analysis.wav"
        analysis.write_bytes(decoded)
        result = _run(["keyfinder-cli", "-n", "standard", str(analysis)])
    key = result.stdout.strip()
    if not key:
        return None
    match = re.fullmatch(r"([A-G](?:b|#)?)(m?)", key)
    if match is None or match[1] not in _PITCH_CLASSES:
        raise RuntimeError(f"Unexpected keyfinder-cli output: {key!r}")
    note = _NOTES[_PITCH_CLASSES[match[1]]]
    mode = "minor" if match[2] else "major"
    return f"{note} {mode}"


def transposed_key(original_key: str | None, pitch_semitones: float) -> str | None:
    if original_key is None:
        return None
    match = re.fullmatch(
        r"([A-G])([b#♭♯]?) (major|minor)(?: \(([+-][\d.]+) cents\))?", original_key
    )
    if not match:
        raise ValueError(f"Invalid original key: {original_key!r}")
    letter, accidental, mode, prior_cents = match.groups()
    note = letter + accidental.replace("♭", "b").replace("♯", "#")
    tonic = "CDEFGAB".index(letter)
    pitch_class = (
        (0, 2, 4, 5, 7, 9, 11)[tonic] + {"b": -1, "#": 1}.get(note[1:], 0)
    ) % 12
    # Decimal avoids showing binary arithmetic artifacts in residual cents.
    # Precision also covers the full range of finite binary64 input values.
    with localcontext() as context:
        context.prec = 330
        pitch = Decimal(str(pitch_semitones)) + Decimal(prior_cents or "0") / 100
        semitones = pitch.to_integral_value(rounding=ROUND_HALF_UP)
        cents = (pitch - semitones) * 100
        minor_notes = ("C", "C#", "D", "Eb", "E", "F", "F#", "G", "G#", "A", "Bb", "B")
        output_note = (
            note
            if int(semitones) % 12 == 0
            else (minor_notes if mode == "minor" else _NOTES)[
                (pitch_class + int(semitones)) % 12
            ]
        )
        output = f"{output_note} {mode}"
        if cents:
            amount = format(cents, "+f")
            if "." in amount:
                amount = amount.rstrip("0").rstrip(".")
            output += f" ({amount} cents)"
    return output


def modification_suffix(options: SeparationOptions) -> str:
    suffix = ""
    if options.pitch_semitones != 0:
        sign = "+" if options.pitch_semitones > 0 else ""
        suffix += f" - pitch{sign}{_number(options.pitch_semitones)}st"
    if options.tempo_percent != 100:
        suffix += f" - tempo{_number(options.tempo_percent)}pct"
    return suffix
