import math

import pytest

from separator.pitch import PitchContourPoint, PitchNote
from separator.vocal_notes import refine_vocal_notes


def proposal(start=0.0, end=1.0, midi=69):
    return PitchNote(start, end, midi, 440 * 2 ** ((midi - 69) / 12), None)


def contour(duration, pitch, confidence=0.95):
    return [
        PitchContourPoint(
            t := round(i * 0.02, 5),
            None if (midi := pitch(t)) is None else 440 * 2 ** ((midi - 69) / 12),
            confidence,
        )
        for i in range(round(duration / 0.02))
    ]


def test_detuned_evidence_corrects_wrong_nominal_pitch():
    points = contour(1, lambda _: 70.23)
    result = refine_vocal_notes([proposal(midi=69)], points)
    assert len(result) == 1
    assert result[0].midi == pytest.approx(70.23)
    assert result[0].frequency_hz == pytest.approx(440 * 2 ** (1.23 / 12))
    assert result[0].cents == pytest.approx(23)
    assert result[0].confidence is not None
    assert 0 < result[0].confidence <= 1
    assert points[0].frequency_hz == pytest.approx(result[0].frequency_hz)


def test_vibrato_is_one_center_not_fragments():
    points = contour(1, lambda t: 69.2 + 0.35 * math.sin(2 * math.pi * 5 * t))
    result = refine_vocal_notes([proposal()], points)
    assert len(result) == 1
    assert result[0].midi == pytest.approx(69.2, abs=0.04)
    assert result[0].confidence is not None


def test_two_sustained_pitches_split_and_adjacent_fragments_merge():
    points = contour(1, lambda t: 69.15 if t < 0.5 else 71.1)
    result = refine_vocal_notes([proposal()], points)
    assert len(result) == 2
    assert [n.midi for n in result] == pytest.approx([69.15, 71.1])
    assert result[0].end_s <= result[1].start_s
    merged = refine_vocal_notes(
        [proposal(0, 0.5), proposal(0.5, 1)], contour(1, lambda _: 69.15)
    )
    assert len(merged) == 1
    assert merged[0].midi == pytest.approx(69.15)
    assert merged[0].end_s > 0.95


def test_smooth_transition_keeps_two_plateaus_and_marks_transition_unverified():
    def pitch(t):
        if t < 0.4:
            return 69.15
        if t < 0.52:
            return 69.15 + (71.1 - 69.15) * (t - 0.4) / 0.12
        return 71.1

    result = refine_vocal_notes([proposal()], contour(1, pitch))
    assert len(result) == 3
    assert result[0].midi == pytest.approx(69.15, abs=0.03)
    assert result[2].midi == pytest.approx(71.1, abs=0.03)
    assert result[0].confidence is not None
    assert result[1].confidence is None
    assert result[1].cents is None
    assert result[2].confidence is not None
    assert 0.39 <= result[1].start_s < result[1].end_s <= 0.53


def test_slow_continuous_drift_is_not_a_stable_center():
    result = refine_vocal_notes([proposal()], contour(1, lambda t: 69 + 0.6 * t))
    assert len(result) == 1
    assert result[0].midi == 69
    assert result[0].confidence is None


def test_glide_is_unverified_not_a_staircase():
    result = refine_vocal_notes([proposal()], contour(1, lambda t: 69 + 3 * t))
    assert len(result) == 1
    assert result[0].midi == 69
    assert result[0].confidence is None
    assert result[0].cents is None


def test_short_ornament_proposal_is_preserved():
    notes = [proposal(0, 0.4), proposal(0.4, 0.5, 72), proposal(0.5, 1)]
    result = refine_vocal_notes(notes, contour(1, lambda _: 69))
    assert len(result) == 3
    assert (result[1].start_s, result[1].end_s, result[1].midi) == (0.4, 0.5, 72)
    assert result[1].confidence is None


def test_octave_outlier_is_ignored_but_sustained_octave_is_split():
    outlier = contour(1, lambda t: 81 if 0.4 <= t < 0.46 else 69)
    result = refine_vocal_notes([proposal()], outlier)
    assert len(result) == 1
    assert result[0].midi == pytest.approx(69)
    assert result[0].confidence is not None
    change = contour(1, lambda t: 69 if t < 0.5 else 81)
    result = refine_vocal_notes([proposal()], change)
    assert len(result) == 2
    assert [n.midi for n in result] == pytest.approx([69, 81])


def test_silence_and_low_confidence_never_join_fragments():
    points = contour(1, lambda t: None if 0.46 <= t < 0.54 else 69)
    result = refine_vocal_notes([proposal()], points)
    assert len(result) == 2
    assert result[0].end_s < result[1].start_s
    low = [
        PitchContourPoint(p.time_s, 440, 0.2 if 0.46 <= p.time_s < 0.54 else 0.95)
        for p in points
    ]
    fragments = refine_vocal_notes([proposal(0, 0.5), proposal(0.5, 1)], low)
    assert len(fragments) == 2
    assert fragments[0].end_s < fragments[1].start_s


def test_insufficient_and_broad_evidence_remain_nominal():
    notes = [proposal()]
    cases = (
        [],
        contour(1, lambda _: 72, confidence=0.5),
        contour(0.1, lambda _: 72),
        contour(1, lambda t: 69 + 0.7 * math.sin(2 * math.pi * 5 * t)),
    )
    for points in cases:
        result = refine_vocal_notes(notes, points)
        assert len(result) == 1
        assert result[0].midi == 69
        assert result[0].confidence is None
        assert result[0].cents is None


def test_overlapping_proposals_are_not_assigned_a_single_voice():
    notes = [proposal(0, 0.7, 69), proposal(0.3, 0.6, 72), proposal(0.6, 1, 74)]
    result = refine_vocal_notes(notes, contour(1, lambda _: 71))
    assert [(n.start_s, n.end_s, n.midi) for n in result] == [
        (n.start_s, n.end_s, n.midi) for n in notes
    ]
    assert all(n.confidence is None for n in result)


def test_short_level_semitone_transition_keeps_source_clock_and_contour():
    points = [
        PitchContourPoint(p.time_s + 87, p.frequency_hz, p.confidence)
        for p in contour(0.6, lambda t: 70.98 if t < 0.1 else 70.02)
    ]
    original = list(points)
    result = refine_vocal_notes([proposal(87, 87.6, 70)], points)
    assert [n.midi for n in result] == pytest.approx([70.98, 70.02])
    assert all(n.confidence is not None for n in result)
    assert result[0].start_s == 87
    assert result[0].end_s <= result[1].start_s
    assert result[1].end_s <= 87.6
    assert points == original


def test_short_excursion_requires_context_and_rejects_vibrato_and_noise():
    cases = [
        contour(1, lambda t: 70 if 0.4 <= t < 0.5 else 69),
        contour(1, lambda t: 70 if t < 0.06 else 69),
        contour(1, lambda t: 70 + 0.12 * math.sin(70 * t) if t < 0.1 else 69),
        contour(1, lambda t: 81 if t < 0.1 else 69),
        contour(1, lambda t: 70 if t < 0.1 else 69, confidence=0.85),
    ]
    for points in cases:
        result = refine_vocal_notes([proposal()], points)
        assert not any(
            n.confidence is not None and abs(n.midi - 70) < 0.25 for n in result
        )
    overlaps = [proposal(0, 0.7), proposal(0.5, 1, 72)]
    result = refine_vocal_notes(overlaps, contour(1, lambda t: 70 if t < 0.1 else 69))
    assert [(n.start_s, n.end_s, n.confidence) for n in result] == [
        (n.start_s, n.end_s, None) for n in overlaps
    ]


def test_observed_rising_peak_is_a_measured_brief_excursion():
    # Source F0 excerpt from 87.24-87.76 s: the high point is not a plateau.
    midi = [
        69.438,
        69.559,
        69.623,
        69.665,
        69.762,
        69.842,
        69.947,
        70.036,
        70.050,
        70.088,
        70.157,
        70.236,
        70.331,
        70.418,
        70.486,
        70.565,
        70.653,
        70.765,
        70.825,
        70.840,
        70.730,
        70.539,
        70.334,
        70.236,
        70.180,
        70.230,
        70.310,
    ]
    confidence = [
        0.805,
        0.881,
        0.902,
        0.891,
        0.873,
        0.847,
        0.834,
        0.873,
        0.873,
        0.855,
        0.844,
        0.847,
        0.862,
        0.876,
        0.904,
        0.921,
        0.930,
        0.926,
        0.932,
        0.943,
        0.928,
        0.874,
        0.891,
        0.944,
        0.964,
        0.933,
        0.817,
    ]
    points = [
        PitchContourPoint(87.24 + i * 0.02, 440 * 2 ** ((value - 69) / 12), conf)
        for i, (value, conf) in enumerate(zip(midi, confidence, strict=True))
    ]
    original = list(points)
    result = refine_vocal_notes([proposal(87.24, 87.78, 70)], points)
    assert len(result) == 3
    assert result[0].midi == result[2].midi == 70
    peak = result[1]
    assert peak.start_s == pytest.approx(87.53)
    assert peak.end_s == pytest.approx(87.67)
    assert peak.midi == pytest.approx(70.730, abs=0.001)
    assert peak.cents == pytest.approx(-27, abs=0.1)
    assert peak.confidence is not None
    assert points == original


def test_moving_bin_excursion_rejects_glides_vibrato_and_low_confidence():
    cases = [
        contour(1, lambda t: 69.5 + 2 * t),
        contour(1, lambda t: 70 + 0.85 * math.sin(2 * math.pi * 5 * t)),
        contour(1, lambda t: 70 + 0.85 * math.sin(2 * math.pi * 2 * t)),
        contour(1, lambda t: 70 + 0.85 * math.sin(2 * math.pi * 2 * t), 0.84),
    ]
    for points in cases:
        result = refine_vocal_notes([proposal(midi=70)], points)
        assert not any(n.confidence is not None and round(n.midi) == 71 for n in result)
