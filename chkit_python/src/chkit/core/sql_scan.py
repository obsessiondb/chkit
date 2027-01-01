from __future__ import annotations

import re

from chkit.core.sql_lexer import iter_sql_tokens, js_trim

_QUOTE_CHARS = frozenset({"'", '"', "`"})


def is_quote_char(char: str | None) -> bool:
    return char in _QUOTE_CHARS


def find_quote_end(sql: str, start: int, quote: str) -> int:
    """An unterminated quote ends at the end of the text."""
    i = start + 1
    while i < len(sql):
        if sql[i] == "\\":
            i += 1
        elif sql[i] == quote:
            if i + 1 < len(sql) and sql[i + 1] == quote:
                i += 1
            else:
                return i
        i += 1
    return len(sql)


def strip_wrapping_parens(text: str) -> str:
    """Peels one layer: ``(a, b)`` becomes ``a, b``, but ``(a), (b)`` is unchanged."""
    if not (text.startswith("(") and text.endswith(")")):
        return text
    close = find_matching_paren(text, 0)
    return js_trim(text[1:-1]) if close == len(text) - 1 else text


def find_matching_paren(text: str, open_index: int) -> int | None:
    depth = 0
    for token in iter_sql_tokens(text[open_index:]):
        if token.kind != "punctuation":
            continue
        if token.text == "(":
            depth += 1
        elif token.text == ")":
            depth -= 1
            if depth == 0:
                return open_index + token.start
    return None


def find_top_level_sql_pattern(sql: str, pattern: re.Pattern[str]) -> re.Match[str] | None:
    """Skips parentheses, strings, quoted names, heredocs and comments."""
    depth = 0
    for token in iter_sql_tokens(sql):
        if token.kind == "punctuation" and token.text == "(":
            depth += 1
        elif token.kind == "punctuation" and token.text == ")":
            depth -= 1
        elif depth == 0 and token.kind not in _TEXT_TOKEN_KINDS:
            for i in range(token.start, token.end):
                match = pattern.match(sql, i)
                if match is not None:
                    return match
    return None


_TEXT_TOKEN_KINDS = frozenset({"string", "quoted_identifier", "line_comment", "block_comment"})
