from __future__ import annotations

import json
import re
from collections.abc import Set
from typing import Final

from chkit.core.sql_lexer import (
    SQLToken,
    is_trivia,
    iter_sql_tokens,
    js_trim,
    string_literal_value,
)
from chkit.core.text_index_sql import string_literal

_PLAIN_COLUMN_REFERENCE: Final[re.Pattern[str]] = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


def is_plain_column_reference(token: str) -> bool:
    return _PLAIN_COLUMN_REFERENCE.fullmatch(token) is not None


def split_top_level_comma(text: str) -> list[str]:
    # Callers rejoin the parts on one line, where a kept `--` comment would swallow the rest.
    out: list[str] = []
    current: list[str] = []
    depth = 0
    for token in iter_sql_tokens(text):
        if token.kind == "line_comment" or (token.kind == "block_comment" and token.terminated):
            current.append(" ")
            continue
        if token.kind == "punctuation":
            if token.text in ("(", "["):
                depth += 1
            elif token.text in (")", "]"):
                depth = max(0, depth - 1)
            elif token.text == "," and depth == 0:
                part = js_trim("".join(current))
                if part:
                    out.append(part)
                current = []
                continue
        current.append(token.text)

    tail = js_trim("".join(current))
    if tail:
        out.append(tail)
    return out


def normalize_key_columns(
    values: list[str], declared_columns: Set[str] = frozenset()
) -> list[str]:
    # A declared column's name can contain a comma.
    out: list[str] = []
    for value in values:
        trimmed = js_trim(value)
        if trimmed in declared_columns:
            out.append(trimmed)
        else:
            out.extend(split_top_level_comma(trimmed))
    return out


def key_clause_fingerprint(sql: str, *, literal_values: bool = False) -> str:
    # Pass the clause as rendered: an unquoted `user-id` reads as `user - id`.
    parts: list[str] = []
    for token in iter_sql_tokens(sql):
        if is_trivia(token):
            continue
        name = _name_fingerprint(token, qualified=bool(parts) and parts[-1] == ".")
        value = string_literal_value(token, preserve_bytes=True) if literal_values else None
        if value is not None:
            parts.append(f"'{json.dumps(value)}")
        else:
            parts.append(token.text if name is None else name)
    return " ".join(parts)


def _name_fingerprint(token: SQLToken, *, qualified: bool) -> str | None:
    # ClickHouse always quotes a column named `null`, but not one named true, false, inf or nan.
    if token.kind == "identifier":
        if token.text.lower() == "null" and not qualified:
            return None
        return "`" + string_literal(token.text)
    if token.kind != "quoted_identifier" or not token.terminated:
        return None
    quote = token.text[0]
    body = token.text[1:-1]
    # ClickHouse reads a “…” name as written, without escapes.
    if quote == "“":
        return "`" + string_literal(re.sub(r"['\\]", r"\\\g<0>", body))
    # A bare `'` is escaped so it is never read as half of a doubled `''`.
    literal: list[str] = []
    i = 0
    while i < len(body):
        char = body[i]
        if char == "\\":
            literal.append(body[i : i + 2])
            i += 2
        elif char == quote and body[i + 1 : i + 2] == quote:
            literal.append("\\" + quote)
            i += 2
        else:
            literal.append("\\'" if char == "'" else char)
            i += 1
    try:
        return "`" + string_literal("".join(literal))
    except ValueError:
        return None
