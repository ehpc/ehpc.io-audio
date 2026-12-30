"""Dependency-free pitch/word timeline contract shared by worker and web."""

import json
from dataclasses import asdict, dataclass, field, replace
from math import floor, isfinite
from typing import Literal

from separator.beats import Beat, BeatGrid
from separator.lyrics import TranscriptWord
from separator.music import LETTERS, NATURALS, diatonic_scale, spelled_note

NOTE_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
MODEL = "MuScriptor/muscriptor-large"


def note_name(midi: int, musical_key: str | None = None) -> str:
    """Spell scale tones diatonically; chromatic tones follow the key's bias."""
    scale = diatonic_scale(musical_key)
    if scale is None:
        return f"{NOTE_NAMES[midi % 12]}{midi // 12 - 1}"
    _, spellings = scale
    chosen = next((item for item in spellings if item[2] == midi % 12), None)
    if chosen is None:
        flat = sum(item[1] for item in spellings) < 0
        names = (
            ("C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B")
            if flat
            else NOTE_NAMES
        )
        return f"{names[midi % 12]}{midi // 12 - 1}"
    name, delta, _ = chosen
    octave = (midi - NATURALS[LETTERS.index(name)] - delta) // 12 - 1
    return f"{spelled_note(name, delta)}{octave}"


@dataclass(frozen=True)
class PitchNote:
    start_s: float
    end_s: float
    midi: float
    frequency_hz: float
    confidence: float | None
    note: str = field(init=False)
    cents: float | None = field(init=False)
    word_indices: list[int] = field(default_factory=list)

    def __post_init__(self) -> None:
        if (
            not all(
                isfinite(v)
                for v in (
                    self.start_s,
                    self.end_s,
                    self.midi,
                    self.frequency_hz,
                )
            )
            or self.start_s < 0
            or self.end_s <= self.start_s
            or self.frequency_hz <= 0
            or (
                self.confidence is not None
                and (not isfinite(self.confidence) or not 0 <= self.confidence <= 1)
            )
        ):
            raise ValueError("Invalid pitch note")
        nearest = floor(self.midi + 0.5)
        object.__setattr__(self, "note", note_name(nearest))
        object.__setattr__(
            self,
            "cents",
            round((self.midi - nearest) * 100, 1)
            if self.confidence is not None
            else None,
        )


@dataclass(frozen=True)
class PitchContourPoint:
    time_s: float
    frequency_hz: float | None
    confidence: float


@dataclass(frozen=True)
class PitchTrack:
    label: str
    notes: list[PitchNote]
    contour: list[PitchContourPoint] = field(default_factory=list)
    contour_model: str | None = None

    def __post_init__(self) -> None:
        if any(
            b.start_s < a.start_s
            for a, b in zip(self.notes, self.notes[1:], strict=False)
        ):
            raise ValueError("Pitch notes must be ordered by start time")


@dataclass(frozen=True)
class PitchAnalysis:
    source_duration_s: float
    duration_s: float
    tracks: list[PitchTrack]
    words: list[TranscriptWord] = field(default_factory=list)
    pitch_shift_semitones: float = 0.0
    tempo_percent: float = 100.0
    timestamp_reference: Literal["output"] = "output"
    pitch_reference: Literal["output"] = "output"
    model: str = MODEL
    word_alignment: str | None = None
    version: int = 2
    beat_grid: BeatGrid | None = None

    def __post_init__(self) -> None:
        if (
            not all(
                isfinite(v)
                for v in (
                    self.source_duration_s,
                    self.duration_s,
                    self.pitch_shift_semitones,
                    self.tempo_percent,
                )
            )
            or self.source_duration_s <= 0
            or self.duration_s <= 0
            or self.tempo_percent <= 0
        ):
            raise ValueError("Invalid pitch analysis duration or transformation")
        for track in self.tracks:
            if any(note.end_s > self.duration_s + 0.001 for note in track.notes):
                raise ValueError("Pitch notes exceed the audio duration")
            if any(
                index < 0 or index >= len(self.words)
                for note in track.notes
                for index in note.word_indices
            ):
                raise ValueError("Invalid pitch word association")
        if self.beat_grid is not None and any(
            beat.time_s > self.duration_s for beat in self.beat_grid.beats
        ):
            raise ValueError("Beat events exceed the audio duration")


def pitch_to_json(analysis: PitchAnalysis) -> str:
    return json.dumps(asdict(analysis), ensure_ascii=False, allow_nan=False)


def pitch_from_json(data: str) -> PitchAnalysis:
    value = json.loads(data)
    value["tracks"] = [
        PitchTrack(
            label=track["label"],
            notes=[
                PitchNote(
                    **{k: v for k, v in note.items() if k not in {"note", "cents"}}
                )
                for note in track["notes"]
            ],
            contour=[PitchContourPoint(**point) for point in track.get("contour", [])],
            contour_model=track.get("contour_model"),
        )
        for track in value["tracks"]
    ]
    value["words"] = [TranscriptWord(**word) for word in value.get("words", [])]
    if value.get("beat_grid") is not None:
        grid = value["beat_grid"]
        value["beat_grid"] = BeatGrid(
            grid["model"], tuple(Beat(**b) for b in grid["beats"])
        )
    return PitchAnalysis(**value)


def assemble_pitch_prediction(payload: bytes, label: str = "vocals") -> PitchAnalysis:
    """Assemble model note events on the original source clock."""
    value = json.loads(payload)
    duration = value["duration_s"]
    notes = []
    for item in value["notes"]:
        midi = item["midi"]
        if type(midi) is not int or not 0 <= midi <= 127:
            raise ValueError("Invalid model MIDI pitch")
        notes.append(
            PitchNote(
                item["start_s"],
                item["end_s"],
                midi,
                440 * 2 ** ((midi - 69) / 12),
                None,
            )
        )
    notes.sort(key=lambda note: note.start_s)
    return PitchAnalysis(duration, duration, [PitchTrack(label, notes)])


def respell_analysis(analysis: PitchAnalysis, musical_key: str | None) -> PitchAnalysis:
    """Return a display projection without modifying persisted acoustic data."""
    if not musical_key:
        return analysis
    tracks = []
    for track in analysis.tracks:
        notes = []
        for note in track.notes:
            projected = replace(note)
            object.__setattr__(
                projected, "note", note_name(floor(note.midi + 0.5), musical_key)
            )
            notes.append(projected)
        tracks.append(replace(track, notes=notes))
    return replace(analysis, tracks=tracks)


def transform_analysis(
    source: PitchAnalysis,
    pitch_semitones: float,
    tempo_percent: float,
    words: list[TranscriptWord] | None = None,
    word_alignment: str | None = None,
) -> PitchAnalysis:
    """Project source detections onto the same pitch/tempo as generated audio.

    Word intervals come from full-vocal acoustic alignment, not segment
    interpolation. A word may overlap multiple notes (melisma); no syllable
    boundaries or split-voice recognition are inferred.
    """
    rate = tempo_percent / 100
    frequency_ratio = 2 ** (pitch_semitones / 12)
    aligned = [
        replace(w, start_s=w.start_s / rate, end_s=w.end_s / rate)
        for w in (words or [])
    ]
    tracks = []
    for track in source.tracks:
        notes = []
        first = 0
        for note in track.notes:
            start, end = note.start_s / rate, note.end_s / rate
            while first < len(aligned) and aligned[first].end_s <= start:
                first += 1
            indices = []
            if track.label != "bass":
                for index in range(first, len(aligned)):
                    word = aligned[index]
                    if word.start_s >= end:
                        break
                    if min(end, word.end_s) - max(start, word.start_s) >= 0.02 / rate:
                        indices.append(index)
            notes.append(
                replace(
                    note,
                    start_s=start,
                    end_s=end,
                    midi=note.midi + pitch_semitones,
                    frequency_hz=note.frequency_hz * frequency_ratio,
                    word_indices=indices,
                )
            )
        tracks.append(
            replace(
                track,
                notes=notes,
                contour=[
                    replace(
                        point,
                        time_s=point.time_s / rate,
                        frequency_hz=point.frequency_hz * frequency_ratio
                        if point.frequency_hz is not None
                        else None,
                    )
                    for point in track.contour
                ],
            )
        )
    return replace(
        source,
        duration_s=source.source_duration_s / rate,
        tracks=tracks,
        beat_grid=replace(
            source.beat_grid,
            beats=tuple(
                replace(beat, time_s=beat.time_s / rate)
                for beat in source.beat_grid.beats
            ),
        )
        if source.beat_grid is not None
        else None,
        words=aligned,
        pitch_shift_semitones=pitch_semitones,
        tempo_percent=tempo_percent,
        word_alignment=word_alignment if words is not None else None,
    )


def restore_source_analysis(analysis: PitchAnalysis) -> PitchAnalysis:
    """Recover original-clock notes and words from a saved output projection."""
    if analysis.pitch_shift_semitones == 0 and analysis.tempo_percent == 100:
        return analysis
    rate = analysis.tempo_percent / 100
    frequency_ratio = 2 ** (analysis.pitch_shift_semitones / 12)
    return replace(
        analysis,
        duration_s=analysis.source_duration_s,
        pitch_shift_semitones=0,
        tempo_percent=100,
        beat_grid=replace(
            analysis.beat_grid,
            beats=tuple(
                replace(beat, time_s=beat.time_s * rate)
                for beat in analysis.beat_grid.beats
            ),
        )
        if analysis.beat_grid is not None
        else None,
        words=[
            replace(word, start_s=word.start_s * rate, end_s=word.end_s * rate)
            for word in analysis.words
        ],
        tracks=[
            replace(
                track,
                notes=[
                    replace(
                        note,
                        start_s=note.start_s * rate,
                        end_s=note.end_s * rate,
                        midi=note.midi - analysis.pitch_shift_semitones,
                        frequency_hz=note.frequency_hz / frequency_ratio,
                    )
                    for note in track.notes
                ],
                contour=[
                    replace(
                        point,
                        time_s=point.time_s * rate,
                        frequency_hz=point.frequency_hz / frequency_ratio
                        if point.frequency_hz is not None
                        else None,
                    )
                    for point in track.contour
                ],
            )
            for track in analysis.tracks
        ],
    )
