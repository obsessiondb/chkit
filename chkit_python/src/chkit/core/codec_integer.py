from __future__ import annotations

import re
from typing import Final

_UINT64_SIGN: Final[int] = 2**63
_UINT64_RANGE: Final[int] = 2**64
_MAX_SAFE: Final[int] = 2**53 - 1
_UINT64_DECIMAL_DIGITS: Final[int] = 20


# Beyond ±(2^53 - 1) the argument stays unparsed, because chkit (TS) cannot hold it exactly.
_INTEGER_ARG: Final[re.Pattern[str]] = re.compile(
    r"[+-]?(?:0[xX][0-9a-fA-F]+(?:_[0-9a-fA-F]+)*|0b[01]+(?:_[01]+)*|[0-9]+(?:_[0-9]+)*)"
)


def parse_integer_arg(raw: str) -> int | None:
    # ClickHouse prints a negative level unsigned: ZSTD(-1) as ZSTD(18446744073709551615).
    signed = parse_integer_literal(raw)
    if signed is None:
        return None
    value = signed - _UINT64_RANGE if signed >= _UINT64_SIGN else signed
    return value if -_MAX_SAFE <= value <= _MAX_SAFE else None


def parse_integer_literal(raw: str) -> int | None:
    if _INTEGER_ARG.fullmatch(raw) is None:
        return None
    digits = raw.lstrip("+-").replace("_", "")
    if digits[:2] in ("0x", "0X"):
        magnitude = int(digits[2:], 16)
    elif digits[:2] == "0b":
        magnitude = int(digits[2:], 2)
    else:
        # int() refuses very long strings.
        decimal = digits.lstrip("0") or "0"
        if len(decimal) > _UINT64_DECIMAL_DIGITS:
            return None
        magnitude = int(decimal, 10)
    if magnitude >= _UINT64_RANGE:
        return None
    return -magnitude if raw.startswith("-") else magnitude
