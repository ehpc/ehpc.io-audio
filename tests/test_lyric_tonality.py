import pytest

from separator.lyrics import Transcript, TranscriptSegment, transcript_export_text


@pytest.mark.parametrize(
    ("key", "notes"),
    [
        ("E minor", "Notes (natural minor): E · F# · G · A · B · C · D"),
        ("Bb minor", "Notes (natural minor): Bb · C · Db · Eb · F · Gb · Ab"),
        ("C# major", "Notes (major): C# · D# · E# · F# · G# · A# · B#"),
        ("Db major (+25 cents)", "Notes (major): Db · Eb · F · Gb · Ab · Bb · C"),
    ],
)
def test_export_includes_output_key_scale(key: str, notes: str) -> None:
    transcript = Transcript(segments=[TranscriptSegment(1, 2, "hello")])
    text = transcript_export_text(transcript, title="Song", output_key=key)
    assert text == f"Song\nTonality: {key}\n{notes}\n[00:01] hello\n"


@pytest.mark.parametrize("key", [None, "Unknown", "H minor"])
def test_unrecognized_key_does_not_invent_scale(key: str | None) -> None:
    transcript = Transcript(segments=[TranscriptSegment(1, 2, "hello")])
    text = transcript_export_text(transcript, output_key=key)
    expected_header = f"Tonality: {key}\n" if key is not None else ""
    assert text == f"{expected_header}[00:01] hello\n"
