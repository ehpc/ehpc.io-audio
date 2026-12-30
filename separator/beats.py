"""Beat This output contract; confidence is an uncalibrated model activation."""

import json
from dataclasses import dataclass
from math import isfinite

MODEL = "CPJKU/beat_this-final0"


@dataclass(frozen=True)
class Beat:
    time_s: float
    is_downbeat: bool
    confidence: float | None

    def __post_init__(self) -> None:
        if (
            isinstance(self.time_s, bool)
            or not isinstance(self.time_s, (int, float))
            or not isfinite(self.time_s)
            or self.time_s < 0
            or type(self.is_downbeat) is not bool
        ):
            raise ValueError("Invalid beat event")
        if self.confidence is not None and (
            isinstance(self.confidence, bool)
            or not isinstance(self.confidence, (int, float))
            or not isfinite(self.confidence)
            or not 0 <= self.confidence <= 1
        ):
            raise ValueError("Invalid beat activation")


@dataclass(frozen=True)
class BeatGrid:
    model: str
    beats: tuple[Beat, ...]

    def __post_init__(self) -> None:
        if not isinstance(self.model, str) or not self.model.strip():
            raise ValueError("Invalid beat model")
        object.__setattr__(self, "beats", tuple(self.beats))
        if any(not isinstance(beat, Beat) for beat in self.beats):
            raise ValueError("Invalid beat events")
        if any(
            a.time_s >= b.time_s
            for a, b in zip(self.beats, self.beats[1:], strict=False)
        ):
            raise ValueError("Beat events must be strictly ordered")


def beat_grid_from_json(data: bytes | str) -> BeatGrid:
    value = json.loads(data)
    if (
        not isinstance(value, dict)
        or set(value) != {"model", "beats"}
        or not isinstance(value["beats"], list)
    ):
        raise ValueError("Invalid beat grid")
    try:
        return BeatGrid(
            value["model"], tuple(Beat(**event) for event in value["beats"])
        )
    except (TypeError, KeyError) as exc:
        raise ValueError("Invalid beat grid") from exc
