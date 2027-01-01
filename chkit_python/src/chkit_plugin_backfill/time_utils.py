from __future__ import annotations

from datetime import UTC, datetime


def parse_planner_datetime(value: str) -> int:
    normalized = value if "T" in value else value.replace(" ", "T", 1)
    if not normalized.endswith("Z"):
        normalized = f"{normalized}Z"
    parsed = datetime.fromisoformat(normalized.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    # Truncated, not rounded: rounding shifts DateTime64(>3) boundaries by 1 ms.
    seconds = int(parsed.replace(microsecond=0).timestamp())
    return seconds * 1000 + parsed.microsecond // 1000


def iso_from_epoch_ms(epoch_ms: float) -> str:
    ms = int(epoch_ms)
    # Split into integers, because a float rounds at millisecond boundaries.
    seconds, millis = divmod(ms, 1000)
    stamp = datetime.fromtimestamp(seconds, tz=UTC)
    return stamp.strftime("%Y-%m-%dT%H:%M:%S.") + f"{millis:03d}Z"


def parse_planner_datetime_to_iso(value: str) -> str:
    return iso_from_epoch_ms(parse_planner_datetime(value))


__all__ = [
    "iso_from_epoch_ms",
    "parse_planner_datetime",
    "parse_planner_datetime_to_iso",
]
