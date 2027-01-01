from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Final, Literal, TypeAlias

from chkit.core.jsnum import js_number_to_string
from chkit.core.key_clause import split_top_level_comma
from chkit.core.model import ColumnDefaultValue, SQLExpression
from chkit.core.sql_lexer import (
    JS_WHITESPACE,
    JS_WHITESPACE_RUN,
    SQLToken,
    js_regex,
    js_trim,
    tokenize_sql,
)
from chkit.core.sql_normalizer import strip_sql_comments
from chkit.core.sql_scan import strip_wrapping_parens
from chkit.core.table_settings import setting_value_fingerprint

_STRING_LITERAL_RE: Final[re.Pattern[str]] = re.compile(r"'((?:[^'\\]|\\.|'')*)'", re.DOTALL)
_HEREDOC_RE: Final[re.Pattern[str]] = re.compile(r"\$([A-Za-z0-9_]*)\$(.*)\$\1\$", re.DOTALL)
_NUMBER_LITERAL_RE: Final[re.Pattern[str]] = re.compile(
    r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?", re.IGNORECASE | re.ASCII
)
_ASCII_HEX_ESCAPE_RE: Final[re.Pattern[str]] = re.compile(r"x([0-7][0-9a-fA-F])")
# As ClickHouse 26.3 decodes them. \xHH is a byte, so only ASCII values are decoded; other
# escapes, such as \N, compare as text.
_STRING_ESCAPES: Final[dict[str, str]] = {
    "n": "\n", "t": "\t", "r": "\r", "b": "\b", "f": "\f", "0": "\0", "a": "\x07", "v": "\v",
    "e": "\x1b", "\\": "\\", "'": "'", '"': '"', "`": "`", "/": "/", "=": "=",
}

LEGACY_EXPRESSION_PREFIX: Final[str] = "fn:"

# Found on ClickHouse 26.3 by creating `c <type> DEFAULT 'now()'` for every type family.
_STRING_LITERAL_TYPE_FAMILIES: Final[frozenset[str]] = frozenset({
    "STRING", "FIXEDSTRING", "ENUM", "ENUM8", "ENUM16", "DYNAMIC",
    "BINARY",
    "BINARY LARGE OBJECT", "BINARY VARYING", "BLOB", "BYTEA", "CHAR", "CHAR LARGE OBJECT",
    "CHAR VARYING", "CHARACTER", "CHARACTER LARGE OBJECT", "CHARACTER VARYING", "CLOB",
    "LONGBLOB", "LONGTEXT", "MEDIUMBLOB", "MEDIUMTEXT", "NATIONAL CHAR", "NATIONAL CHAR VARYING",
    "NATIONAL CHARACTER", "NATIONAL CHARACTER LARGE OBJECT", "NATIONAL CHARACTER VARYING",
    "NCHAR", "NCHAR LARGE OBJECT", "NCHAR VARYING", "NVARCHAR", "TEXT", "TINYBLOB", "TINYTEXT",
    "VARBINARY", "VARCHAR", "VARCHAR2",
})

# Found on ClickHouse 26.3: a Nullable column of these types stores NULL for text that does not
# parse. Bool rejects the text even inside Nullable.
_NULL_ON_UNPARSABLE_LITERAL_FAMILIES: Final[frozenset[str]] = frozenset({
    "INT8", "INT16", "INT32", "INT64", "INT128", "INT256",
    "UINT8", "UINT16", "UINT32", "UINT64", "UINT128", "UINT256",
    "BFLOAT16", "FLOAT32", "FLOAT64",
    "DECIMAL", "DECIMAL32", "DECIMAL64", "DECIMAL128", "DECIMAL256",
    "DATE", "DATE32", "DATETIME", "DATETIME32", "DATETIME64", "TIME", "TIME64",
    "UUID", "IPV4", "IPV6",
    "BIGINT", "BIGINT SIGNED", "BIGINT UNSIGNED", "BIT", "BYTE", "INT", "INT SIGNED",
    "INT UNSIGNED", "INT1", "INT1 SIGNED", "INT1 UNSIGNED", "INTEGER", "INTEGER SIGNED",
    "INTEGER UNSIGNED", "MEDIUMINT", "MEDIUMINT SIGNED", "MEDIUMINT UNSIGNED", "SET", "SIGNED",
    "SMALLINT", "SMALLINT SIGNED", "SMALLINT UNSIGNED", "TINYINT", "TINYINT SIGNED",
    "TINYINT UNSIGNED", "UNSIGNED", "YEAR",
    "DOUBLE", "DOUBLE PRECISION", "FLOAT", "REAL", "SINGLE", "DEC", "FIXED", "NUMERIC",
    "TIMESTAMP", "INET4", "INET6",
})

# Found on ClickHouse 26.3: LowCardinality rejects these types.
_LOW_CARDINALITY_REJECTED_FAMILIES: Final[frozenset[str]] = frozenset({
    "DECIMAL", "DECIMAL32", "DECIMAL64", "DECIMAL128", "DECIMAL256", "DEC", "FIXED", "NUMERIC",
    "DATETIME64", "TIME64",
})

_FUNCTION_CALL_START: Final[re.Pattern[str]] = re.compile(
    js_regex(r"[A-Za-z_][A-Za-z0-9_]*\s*\(")
)
_BLANK_HASH_COMMENT: Final[re.Pattern[str]] = re.compile(f"#[{JS_WHITESPACE}]*")
_LOW_CARDINALITY: Final[re.Pattern[str]] = re.compile(js_regex(r"LowCardinality\s*\(([\s\S]*)\)"))


@dataclass(frozen=True, slots=True)
class ExpressionDefault:
    sql: str
    kind: Literal["expression"] = "expression"


@dataclass(frozen=True, slots=True)
class LiteralDefault:
    value: str | int | float | bool
    kind: Literal["literal"] = "literal"


ParsedColumnDefault: TypeAlias = ExpressionDefault | LiteralDefault


def parse_column_default(value: ColumnDefaultValue) -> ParsedColumnDefault:
    """Use this instead of the raw value: an expression can also be a legacy ``'fn:'`` string."""
    if isinstance(value, SQLExpression):
        return ExpressionDefault(sql=trim_expression(value.expression))
    if isinstance(value, str) and value.startswith(LEGACY_EXPRESSION_PREFIX):
        return ExpressionDefault(sql=trim_expression(value[len(LEGACY_EXPRESSION_PREFIX) :]))
    return LiteralDefault(value=value)


def canonicalize_column_default(value: ColumnDefaultValue) -> str | int | float | bool:
    parsed = parse_column_default(value)
    if parsed.kind == "expression":
        return f"{LEGACY_EXPRESSION_PREFIX}{parsed.sql}"
    return parsed.value


def render_default(value: ColumnDefaultValue) -> str:
    """Comments are left out: a ``--`` comment would swallow the rest of the column's line."""
    parsed = parse_column_default(value)
    if parsed.kind == "expression":
        return strip_sql_comments(parsed.sql)
    literal = parsed.value
    if isinstance(literal, str):
        escaped = literal.replace("\\", "\\\\").replace("'", "''")
        return f"'{escaped}'"
    if isinstance(literal, bool):
        return "true" if literal else "false"
    if isinstance(literal, float):
        return js_number_to_string(literal)
    return str(literal)


def literal_default_fingerprint(sql: str) -> str | None:
    # An unchecked escape returns None, so it can add a change but never hide one.
    text = js_trim(sql)
    inner = strip_wrapping_parens(text)
    while inner != text:
        text = inner
        inner = strip_wrapping_parens(text)
    if _NUMBER_LITERAL_RE.fullmatch(text):
        return f"number:{setting_value_fingerprint(text)}"
    # ClickHouse stores a heredoc as a quoted literal.
    heredoc = _HEREDOC_RE.fullmatch(text)
    if heredoc is not None and f"${heredoc.group(1)}$" not in heredoc.group(2):
        return f"string:{json.dumps(heredoc.group(2), ensure_ascii=False)}"
    match = _STRING_LITERAL_RE.fullmatch(text)
    if match is None:
        return None
    body = match.group(1)
    value: list[str] = []
    i = 0
    while i < len(body):
        char = body[i]
        if char == "'":
            value.append("'")
            i += 2
            continue
        if char != "\\":
            value.append(char)
            i += 1
            continue
        hex_match = _ASCII_HEX_ESCAPE_RE.match(body, i + 1)
        if hex_match is not None:
            value.append(chr(int(hex_match.group(1), 16)))
            i += 4
            continue
        decoded = _STRING_ESCAPES.get(body[i + 1] if i + 1 < len(body) else "")
        if decoded is None:
            return None
        value.append(decoded)
        i += 2
    return f"string:{json.dumps(''.join(value), ensure_ascii=False)}"


def nullable_column_type(type_: str) -> str:
    # ClickHouse rejects Nullable(LowCardinality(T)).
    low_cardinality = _LOW_CARDINALITY.fullmatch(type_)
    if low_cardinality is None:
        return f"Nullable({type_})"
    return f"LowCardinality(Nullable({js_trim(low_cardinality.group(1))}))"


def column_type_accepts_string_literal(type_: str) -> bool:
    family, args = _parse_type_family(_unwrap_column_type(type_))
    if family == "SIMPLEAGGREGATEFUNCTION":
        return len(args) >= 2 and column_type_accepts_string_literal(args[-1])  # noqa: PLR2004
    if family == "VARIANT":
        return any(column_type_accepts_string_literal(member) for member in args)
    return family in _STRING_LITERAL_TYPE_FAMILIES


def stores_unparsable_literal_as_null(type_: str) -> bool:
    return _literal_falls_back_to_null(type_, inside_nullable=False)


def reads_unparsable_ephemeral_literal_as_null(type_: str) -> bool:
    # ClickHouse never stores an EPHEMERAL default, so it skips the checks for stored column types.
    family, args = _parse_type_family(type_)
    if family != "LOWCARDINALITY" or len(args) != 1:
        return stores_unparsable_literal_as_null(type_)
    inner = args[0]
    nullable_family, nullable_args = _parse_type_family(inner)
    if nullable_family != "NULLABLE" or len(nullable_args) == 0:
        return False
    base_family, _ = _parse_type_family(nullable_args[0])
    return (
        base_family not in _LOW_CARDINALITY_REJECTED_FAMILIES
        and stores_unparsable_literal_as_null(inner)
    )


def starts_with_function_call(value: str) -> bool:
    return _FUNCTION_CALL_START.match(js_trim(value)) is not None


def trim_expression(sql: str) -> str:
    # ClickHouse reads `#` as a comment only before a space or `!`, so `# ` must not be cut to `#`.
    end = len(sql)
    for token in reversed(tokenize_sql(sql)):
        if not _is_blank_at_end(token):
            break
        end = token.start
    return js_trim(sql[:end])


def _is_blank_at_end(token: SQLToken) -> bool:
    if token.kind == "whitespace":
        return True
    return token.kind == "line_comment" and _BLANK_HASH_COMMENT.fullmatch(token.text) is not None


def _literal_falls_back_to_null(type_: str, *, inside_nullable: bool) -> bool:
    family, args = _parse_type_family(type_)
    if family == "SIMPLEAGGREGATEFUNCTION":
        return len(args) >= 2 and _literal_falls_back_to_null(  # noqa: PLR2004
            args[-1], inside_nullable=inside_nullable
        )
    # ClickHouse rejects Nullable(Nullable(...)) and Nullable(LowCardinality(...)).
    if family == "NULLABLE":
        return (
            not inside_nullable
            and len(args) == 1
            and _literal_falls_back_to_null(args[0], inside_nullable=True)
        )
    return inside_nullable and family in _NULL_ON_UNPARSABLE_LITERAL_FAMILIES


def _unwrap_column_type(type_: str) -> str:
    base = js_trim(type_)
    while True:
        family, args = _parse_type_family(base)
        if len(args) != 1 or family not in ("NULLABLE", "LOWCARDINALITY"):
            return base
        base = args[0]


def _parse_type_family(type_: str) -> tuple[str, list[str]]:
    trimmed = js_trim(type_)
    open_at = trimmed.find("(")
    if open_at == -1 or not trimmed.endswith(")"):
        return _normalize_type_family(trimmed), []
    return (
        _normalize_type_family(trimmed[:open_at]),
        split_top_level_comma(trimmed[open_at + 1 : -1]),
    )


def _normalize_type_family(name: str) -> str:
    return JS_WHITESPACE_RUN.sub(" ", js_trim(name)).upper()
