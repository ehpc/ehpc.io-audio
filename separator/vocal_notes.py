"""Refine vocal note proposals with source-clock dominant-voice F0 evidence.

Confidence is an evidence-quality score, not a probability. It is the median
contour confidence multiplied by duration saturation at 300 ms and by
``1 - (10th-to-90th percentile pitch spread in semitones) / 2``. It does not
identify individual singers. Ambiguous proposals retain their nominal pitch
without a confidence or cents value.
"""

from dataclasses import dataclass, replace
from math import isfinite, log2

from separator.pitch import PitchContourPoint, PitchNote

REFINE_VERSION = "1"

# The contour normally has 20 ms hops.  A missing or untrusted frame is a
# break, not permission to interpolate through silence.
_MIN_CONFIDENCE = 0.8
_MAX_FRAME_GAP = 0.031
_MIN_DURATION = 0.16
_MIN_FRAMES = 7
_JUMP_SEMITONES = 0.8
_MAX_SPREAD = 0.9
_MAX_DRIFT = 0.9  # semitones/second
_MERGE_DISTANCE = 0.45
_PLATEAU_WINDOW = 7
_PLATEAU_SPREAD = 0.3
_MAX_TRANSITION = 0.22


@dataclass(frozen=True)
class _Frame:
    time: float
    midi: float
    confidence: float


@dataclass
class _Evidence:
    proposal: PitchNote
    start: float
    end: float
    frames: list[_Frame]
    center: float
    parts: list["_Evidence"]


@dataclass(frozen=True)
class _StableRun:
    frames: list[_Frame]
    center: float
    transition_before: bool


def _nominal(note: PitchNote) -> PitchNote:
    midi = round(note.midi)
    return replace(
        note, midi=midi, frequency_hz=440.0 * 2 ** ((midi - 69) / 12), confidence=None
    )


def _quality(frames: list[_Frame]) -> tuple[float, float] | None:
    duration = frames[-1].time - frames[0].time
    if len(frames) < _MIN_FRAMES or duration < _MIN_DURATION:
        return None
    # Metadata-only callers import the version without loading NumPy.
    import numpy as np  # noqa: PLC0415

    values = np.array([frame.midi for frame in frames])
    center = float(np.median(values))
    low, high = np.percentile(values, [10, 90])
    spread = float(high - low)
    if spread > _MAX_SPREAD:
        return None
    # A narrow moving window on a slow glide is not a held note. Regression
    # distinguishes drift from zero-centered vibrato without snapping either.
    if duration >= 0.3 and spread > 0.25:
        times = np.array([frame.time - frames[0].time for frame in frames])
        centered = times - times.mean()
        deviations = values - values.mean()
        covariance = float(np.dot(centered, deviations))
        time_variance = float(np.dot(centered, centered))
        pitch_variance = float(np.dot(deviations, deviations))
        slope = covariance / time_variance
        if (
            abs(slope) * duration > 0.3
            and covariance * covariance >= 0.75 * time_variance * pitch_variance
        ):
            return None
    confidence = float(np.median([frame.confidence for frame in frames]))
    score = confidence * min(1.0, duration / 0.3) * max(0.0, 1.0 - spread / 2)
    return center, score


def _runs(frames: list[_Frame]) -> list[list[_Frame]]:
    """Split at missing evidence and abrupt changes; bridge brief octave errors."""
    runs: list[list[_Frame]] = []
    for frame in frames:
        if not runs or (
            frame.time - runs[-1][-1].time > _MAX_FRAME_GAP
            or abs(frame.midi - runs[-1][-1].midi) > _JUMP_SEMITONES
        ):
            runs.append([frame])
        else:
            runs[-1].append(frame)

    # A short octave excursion surrounded by the same continuous pitch is an
    # estimator error, not a new note. Never bridge an actual missing frame.
    result: list[list[_Frame]] = []
    i = 0
    while i < len(runs):
        current = runs[i]
        while i + 2 < len(runs):
            transient, following = runs[i + 1], runs[i + 2]
            delta = abs(transient[0].midi - current[-1].midi)
            if not (
                transient[-1].time - transient[0].time < _MIN_DURATION
                and 10.5 <= delta <= 13.5
                and abs(following[0].midi - current[-1].midi) < _MERGE_DISTANCE
                and transient[0].time - current[-1].time <= _MAX_FRAME_GAP
                and following[0].time - transient[-1].time <= _MAX_FRAME_GAP
            ):
                break
            current.extend(following)
            i += 2
        result.append(current)
        i += 1
    return result


def _smooth_plateaus(frames: list[_Frame]) -> list[list[_Frame]]:
    """Find sustained plateaus around short transitions, never staircase glides.

    Called only when the complete run is unstable. Each fixed-size window must
    be narrow and nearly level; every resulting region must independently pass
    the held-note test. Unexplained long or edge regions reject the split.
    """
    width = _PLATEAU_WINDOW
    regions: list[tuple[int, int]] = []
    first: int | None = None
    for i in range(len(frames) - width + 1):
        window = frames[i : i + width]
        pitches = [frame.midi for frame in window]
        duration = window[-1].time - window[0].time
        level = (
            max(pitches) - min(pitches) <= _PLATEAU_SPREAD
            and duration > 0
            and abs(pitches[-1] - pitches[0]) / duration <= _MAX_DRIFT
        )
        if level and first is None:
            first = i
        elif not level and first is not None:
            regions.append((first, i + width - 2))
            first = None
    if first is not None:
        regions.append((first, len(frames) - 1))
    if len(regions) < 2:
        return []

    if regions[0][0] != 0 or regions[-1][1] != len(frames) - 1:
        return []
    plateaus: list[list[_Frame]] = []
    previous_end = -1
    previous_center: float | None = None
    for start, end in regions:
        if previous_end >= 0 and (
            start <= previous_end
            or frames[start].time - frames[previous_end].time > _MAX_TRANSITION
        ):
            return []
        plateau = frames[start : end + 1]
        quality = _quality(plateau)
        if quality is None or (
            previous_center is not None
            and abs(quality[0] - previous_center) < _JUMP_SEMITONES
        ):
            return []
        plateaus.append(plateau)
        previous_end = end
        previous_center = quality[0]
    return plateaus


def _note(evidence: _Evidence) -> PitchNote:
    quality = _quality(evidence.frames)
    assert quality is not None
    center, score = quality
    return replace(
        evidence.proposal,
        start_s=evidence.start,
        end_s=evidence.end,
        midi=center,
        frequency_hz=440.0 * 2 ** ((center - 69) / 12),
        confidence=score,
    )


def refine_vocal_notes(
    notes: list[PitchNote], contour: list[PitchContourPoint]
) -> list[PitchNote]:
    """Refine ordered source-clock proposals without modifying the F0 contour.

    Inputs must be ordered by start and source-clock time respectively. Only
    stable, sufficiently long voiced runs establish centers. Overlapping
    proposals and unstable or sparse evidence remain unverified. Short proposal
    ornaments are preserved; no inference is made about multiple singers.
    """
    if not notes:
        return []

    # Mark every member of an overlapping group, including nested intervals.
    overlapping = [False] * len(notes)
    furthest = 0
    for i in range(1, len(notes)):
        if notes[i].start_s < notes[furthest].end_s:
            overlapping[i] = overlapping[furthest] = True
        if notes[i].end_s > notes[furthest].end_s:
            furthest = i

    result: list[PitchNote | _Evidence] = []
    cursor = 0
    for index, note in enumerate(notes):
        while cursor < len(contour) and contour[cursor].time_s < note.start_s:
            cursor += 1
        if overlapping[index] or note.end_s - note.start_s < _MIN_DURATION:
            result.append(_nominal(note))
            continue
        frames: list[_Frame] = []
        while cursor < len(contour) and contour[cursor].time_s < note.end_s:
            point = contour[cursor]
            cursor += 1
            if (
                point.frequency_hz is not None
                and isfinite(point.frequency_hz)
                and point.frequency_hz > 0
                and isfinite(point.confidence)
                and point.confidence >= _MIN_CONFIDENCE
            ):
                frames.append(
                    _Frame(
                        point.time_s,
                        69 + 12 * log2(point.frequency_hz / 440),
                        point.confidence,
                    )
                )
        runs = _runs(frames)
        stable: list[_StableRun] = []
        ambiguous = not runs
        for run in runs:
            quality = _quality(run)
            if quality is not None:
                stable.append(_StableRun(run, quality[0], False))
                continue
            plateaus = _smooth_plateaus(run)
            if not plateaus:
                ambiguous = True
                break
            for index_in_run, plateau in enumerate(plateaus):
                plateau_quality = _quality(plateau)
                assert plateau_quality is not None
                stable.append(_StableRun(plateau, plateau_quality[0], index_in_run > 0))
        # Unsupported regions may be ornaments; preserve the original proposal
        # unverified rather than silently dropping them or inventing a center.
        if ambiguous:
            result.append(_nominal(note))
            continue
        for segment in stable:
            run = segment.frames
            # Frame centers represent roughly a hop of audio, clipped to the
            # proposal; do not extend across gaps or into another proposal.
            start = max(note.start_s, run[0].time - 0.01)
            end = min(note.end_s, run[-1].time + 0.01)
            if segment.transition_before:
                previous = result[-1]
                assert isinstance(previous, _Evidence)
                if start > previous.end:
                    result.append(
                        _nominal(replace(note, start_s=previous.end, end_s=start))
                    )
            evidence = _Evidence(note, start, end, run, segment.center, [])
            if result and isinstance(result[-1], _Evidence):
                previous = result[-1]
                if (
                    abs(previous.end - note.start_s) <= 0.03
                    and abs(previous.proposal.end_s - note.start_s) <= 0.001
                    and start <= note.start_s + 0.03
                    and run[0].time - previous.frames[-1].time <= _MAX_FRAME_GAP
                    and abs(previous.center - evidence.center) <= _MERGE_DISTANCE
                ):
                    if not previous.parts:
                        previous.parts.append(
                            _Evidence(
                                previous.proposal,
                                previous.start,
                                previous.end,
                                previous.frames.copy(),
                                previous.center,
                                [],
                            )
                        )
                    previous.parts.append(evidence)
                    previous.proposal = note
                    previous.end = end
                    previous.frames.extend(run)
                    continue
            result.append(evidence)

    refined: list[PitchNote] = []
    for item in result:
        if isinstance(item, PitchNote):
            refined.append(item)
        elif item.parts and _quality(item.frames) is None:
            refined.extend(_note(part) for part in item.parts)
        else:
            refined.append(_note(item))
    return refined
