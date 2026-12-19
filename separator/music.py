"""Pure helpers for spelling notes in a musical key."""

import re

LETTERS = "CDEFGAB"
NATURALS = (0, 2, 4, 5, 7, 9, 11)

type ScaleDegree = tuple[str, int, int]
type DiatonicScale = tuple[str, list[ScaleDegree]]


def diatonic_scale(
    musical_key: str | None,
) -> DiatonicScale | None:
    """Return the mode and letter, accidental, pitch class of each scale degree."""
    match = re.fullmatch(
        r"([A-G])([b#♭♯]?) (major|minor)(?: \([+-][\d.]+ cents\))?", musical_key or ""
    )
    if not match:
        return None
    letter = LETTERS.index(match[1])
    accidental = {"b": -1, "♭": -1, "#": 1, "♯": 1}.get(match[2], 0)
    tonic = (NATURALS[letter] + accidental) % 12
    intervals = (
        (0, 2, 3, 5, 7, 8, 10) if match[3] == "minor" else (0, 2, 4, 5, 7, 9, 11)
    )
    spellings = []
    for index, interval in enumerate(intervals):
        degree = (letter + index) % 7
        delta = (tonic + interval - NATURALS[degree]) % 12
        if delta > 6:
            delta -= 12
        spellings.append((LETTERS[degree], delta, (tonic + interval) % 12))
    return match[3], spellings


def spelled_note(letter: str, accidental: int) -> str:
    return f"{letter}{'b' * -accidental if accidental < 0 else '#' * accidental}"
