"""Backfill chunk boundaries and query output must match chkit (TS) byte for byte."""

from __future__ import annotations

import math
import re
from decimal import ROUND_FLOOR, ROUND_HALF_UP, Context, Decimal, InvalidOperation

# The grammar of JS Number(); re.ASCII because `\d` must not match Unicode digits.
_JS_WS = (
    "\t\n\v\f\r \u00a0\u1680\u2000-\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_TRIM_RE = re.compile(f"^[{_JS_WS}]+|[{_JS_WS}]+$")
_DECIMAL_RE = re.compile(
    r"^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$", re.ASCII
)
_HEX_RE = re.compile(r"^0[xX][0-9a-fA-F]+$", re.ASCII)
_OCT_RE = re.compile(r"^0[oO][0-7]+$", re.ASCII)
_BIN_RE = re.compile(r"^0[bB][01]+$", re.ASCII)

_JS_POSITIONAL_EXP_MIN = -7
_JS_POSITIONAL_EXP_MAX = 21
# User code can change the ambient decimal context. 60 digits hold any toFixed result below 1e21.
_ROUNDING_CONTEXT = Context(prec=60, rounding=ROUND_HALF_UP, traps=[InvalidOperation])
_HALF = Decimal("0.5")
_JS_TO_FIXED_LIMIT = 1e21
_JS_INTEGRAL_LIMIT = 2.0**52


def parse_js_number(raw: str) -> float:  # noqa: PLR0911 — Number() grammar arms
    value = _TRIM_RE.sub("", raw)
    if value == "":
        return 0.0
    if value in {"Infinity", "+Infinity"}:
        return math.inf
    if value == "-Infinity":
        return -math.inf
    if _HEX_RE.match(value):
        return float(int(value, 16))
    if _OCT_RE.match(value):
        return float(int(value, 8))
    if _BIN_RE.match(value):
        return float(int(value, 2))
    if _DECIMAL_RE.match(value):
        return float(value)
    return math.nan


def js_number_to_string(value: float) -> str:  # noqa: PLR0911 — String() grammar arms
    # JS prints the shortest round-trip digits, as repr does; str(int(v)) differs above 2^53.
    if math.isnan(value):
        return "NaN"
    if math.isinf(value):
        return "Infinity" if value > 0 else "-Infinity"
    if value == 0:
        return "0"
    text = repr(value)
    if "e" not in text and "E" not in text:
        return text[:-2] if text.endswith(".0") else text
    mantissa, _, exponent_text = text.partition("e")
    exponent = int(exponent_text)
    sign = "-" if mantissa.startswith("-") else ""
    digits = mantissa.lstrip("-").replace(".", "")
    if _JS_POSITIONAL_EXP_MIN < exponent < _JS_POSITIONAL_EXP_MAX:
        if exponent >= 0:
            int_len = exponent + 1
            if int_len >= len(digits):
                return sign + digits + "0" * (int_len - len(digits))
            return sign + digits[:int_len] + "." + digits[int_len:]
        return sign + "0." + "0" * (-exponent - 1) + digits
    js_mantissa = digits[0] + (f".{digits[1:]}" if len(digits) > 1 else "")
    exponent_sign = "+" if exponent >= 0 else "-"
    return f"{sign}{js_mantissa}e{exponent_sign}{abs(exponent)}"


def js_to_fixed(value: float, digits: int) -> str:
    # JS rounds the double's exact value and a tie up; an f-string rounds a tie to even.
    if not math.isfinite(value) or abs(value) >= _JS_TO_FIXED_LIMIT:
        return js_number_to_string(value)
    exact = Decimal.from_float(value if value != 0 else 0.0)
    step = Decimal((0, (1,), -digits))
    # str() switches to exponent form ("0E-7") for small results.
    return format(exact.quantize(step, rounding=ROUND_HALF_UP, context=_ROUNDING_CONTEXT), "f")


def js_math_round(value: float) -> float:
    if not math.isfinite(value) or abs(value) >= _JS_INTEGRAL_LIMIT:
        return value
    shifted = _ROUNDING_CONTEXT.add(Decimal.from_float(value), _HALF)
    rounded = float(shifted.to_integral_value(rounding=ROUND_FLOOR, context=_ROUNDING_CONTEXT))
    # JS keeps the sign on a zero result: Math.round(-0.2) is -0.
    return math.copysign(rounded, value) if rounded == 0 else rounded


__all__ = ["js_math_round", "js_number_to_string", "js_to_fixed", "parse_js_number"]
