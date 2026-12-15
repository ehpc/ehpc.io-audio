"""Display-only lyric conversions; never replace saved recognition or timing."""

import json
from dataclasses import dataclass
from typing import Literal

from pydantic import BaseModel, ConfigDict

from separator.pitched_lyrics import PitchedLyricsTrack

LYRIC_VIEW_MODEL = "openai/gpt-5.4-mini"
type LyricViewMode = Literal["romaji", "pinyin", "revised", "english"]


def display_key(text: str, context: str | None = None) -> str:
    return json.dumps(
        [text if context is None else context, text],
        ensure_ascii=False,
        separators=(",", ":"),
    )


@dataclass(frozen=True)
class LyricViewUnit:
    key: str
    text: str
    context: str


@dataclass(frozen=True)
class LyricViewDocument:
    language: str | None
    context: str
    units: list[LyricViewUnit]


class LyricViewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: LyricViewMode
    revision: str | None


class LyricViewRow(BaseModel):
    source: str
    prefix: str = ""
    key: str | None = None
    text: str


class LyricViewResult(BaseModel):
    work_id: int
    revision: str | None
    mode: LyricViewMode
    model: str = LYRIC_VIEW_MODEL
    language: str | None
    values: dict[str, str]
    rows: list[LyricViewRow]
    pitched_lyrics: list[PitchedLyricsTrack]


class LyricViewStatus(BaseModel):
    request_id: str
    status: Literal["pending", "done", "failed"]
    result: LyricViewResult | None = None
    error: str | None = None
