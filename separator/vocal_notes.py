"""Refine vocal note proposals with source-clock dominant-voice F0 evidence.

Confidence is an evidence-quality score, not a probability. It is the median
contour confidence multiplied by duration saturation at 300 ms and by
``1 - (10th-to-90th percentile pitch spread in semitones) / 2``. It does not
identify individual singers. Ambiguous proposals retain their nominal pitch
without a confidence or cents value.
"""

from dataclasses import dataclass, replace
from itertools import pairwise
from math import isfinite, log2
from statistics import median

from separator.pitch import PitchContourPoint, PitchNote

REFINE_VERSION = "2"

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


def _quality(
    frames: list[_Frame], *, short: bool = False
) -> tuple[float, float] | None:
    duration = frames[-1].time - frames[0].time
    # Short runs need unusually clean, nearly stationary evidence. They are
    # admitted only with adjacent sustained-note context below.
    if (len(frames) < _MIN_FRAMES or duration < _MIN_DURATION) and not (
        short
        and len(frames) >= 5
        and duration >= 0.079
        and min(frame.confidence for frame in frames) >= 0.9
        and max(frame.midi for frame in frames) - min(frame.midi for frame in frames)
        <= 0.18
        and abs(frames[-1].midi - frames[0].midi) / duration <= _MAX_DRIFT
    ):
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


def _measured_excursion(note: PitchNote, runs: list[list[_Frame]]) -> list[PitchNote]:
    """Represent one nonrepeating, briefly occupied neighboring pitch bin.

    This is measured contour evidence, not a claim that the singer held a
    separate steady note. Long approaches and a reversal distinguish it from
    rapid vibrato and one-way glides; uncertain material stays unverified.
    """
    candidates: list[list[_Frame]] = []
    for run in runs:
        start = 0
        while start < len(run):
            pitch_bin = round(run[start].midi)
            end = start + 1
            while end < len(run) and round(run[end].midi) == pitch_bin:
                end += 1
            dwell = run[start:end]
            duration = dwell[-1].time - dwell[0].time
            if (
                0.099 <= duration <= 0.201
                and len(dwell) >= 6
                and min(frame.confidence for frame in dwell) >= 0.85
                and median(frame.confidence for frame in dwell) >= 0.9
                and start >= 9
                and end + 3 <= len(run)
            ):
                before = run[start - 9 : start]
                after = run[end : end + 3]
                neighbor = round(before[0].midi)
                direction = pitch_bin - neighbor
                if (
                    abs(direction) == 1
                    and all(round(frame.midi) == neighbor for frame in before + after)
                    and before[-1].time - before[0].time >= 0.159
                    and direction * (dwell[-1].midi - dwell[0].midi) < 0.1
                    and direction * (dwell[0].midi - before[0].midi) >= 0.5
                    and direction * (dwell[-1].midi - after[-1].midi) >= 0.2
                    and all(
                        direction * (right.midi - left.midi) >= -0.08
                        for left, right in pairwise(before)
                    )
                    and all(
                        direction * (right.midi - left.midi) <= 0.08
                        for left, right in pairwise(after)
                    )
                ):
                    candidates.append(dwell)
            start = end
    if len(candidates) != 1:
        return []
    dwell = candidates[0]
    # Recurring visits to the same bin suggest vibrato, even when only one
    # visit satisfies all of the candidate criteria.
    pitch_bin = round(dwell[0].midi)
    for run in runs:
        repeated = 0
        for frame in run:
            if (
                dwell[0].time <= frame.time <= dwell[-1].time
                or round(frame.midi) != pitch_bin
            ):
                repeated = 0
            else:
                repeated += 1
                if repeated >= 3:
                    return []
    center = median(frame.midi for frame in dwell)
    start = max(note.start_s, dwell[0].time - 0.01)
    end = min(note.end_s, dwell[-1].time + 0.01)
    measured = replace(
        note,
        start_s=start,
        end_s=end,
        midi=center,
        frequency_hz=440 * 2 ** ((center - 69) / 12),
        confidence=median(frame.confidence for frame in dwell)
        * min(1.0, (dwell[-1].time - dwell[0].time) / 0.3),
    )
    result = []
    if start > note.start_s:
        result.append(_nominal(replace(note, end_s=start)))
    result.append(measured)
    if end < note.end_s:
        result.append(_nominal(replace(note, start_s=end)))
    return result


def _note(evidence: _Evidence) -> PitchNote:
    quality = _quality(evidence.frames, short=True)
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
        qualities = [_quality(run) for run in runs]
        for run_index, run in enumerate(runs):
            quality = qualities[run_index]
            if quality is not None:
                stable.append(_StableRun(run, quality[0], False))
                continue
            # A brief plateau alone could be noise or a vibrato peak. Require
            # an uninterrupted neighboring held note at a nearby pitch, and
            # reject excursions that return to the same held pitch.
            short_quality = _quality(run, short=True)
            if short_quality is not None:
                neighbors = []
                for neighbor_index in (run_index - 1, run_index + 1):
                    neighbor_quality = (
                        qualities[neighbor_index]
                        if 0 <= neighbor_index < len(runs)
                        else None
                    )
                    if neighbor_quality is not None:
                        neighbor = runs[neighbor_index]
                        gap = (
                            run[0].time - neighbor[-1].time
                            if neighbor_index < run_index
                            else neighbor[0].time - run[-1].time
                        )
                        if gap <= _MAX_FRAME_GAP:
                            neighbors.append(neighbor_quality[0])
                if (
                    neighbors
                    and all(
                        _JUMP_SEMITONES <= abs(center - short_quality[0]) <= 2
                        for center in neighbors
                    )
                    and not (
                        len(neighbors) == 2
                        and abs(neighbors[0] - neighbors[1]) < _MERGE_DISTANCE
                    )
                ):
                    stable.append(_StableRun(run, short_quality[0], False))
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
            result.extend(_measured_excursion(note, runs) or [_nominal(note)])
            continue
        for segment in stable:
            run = segment.frames
            # Frame centers represent roughly a hop of audio, clipped to the
            # proposal; do not extend across gaps or into another proposal.
            start = max(note.start_s, run[0].time - 0.01)
            end = min(note.end_s, run[-1].time + 0.01)
            if (
                result
                and isinstance(result[-1], _Evidence)
                and result[-1].proposal is note
            ):
                start = max(start, result[-1].end)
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
