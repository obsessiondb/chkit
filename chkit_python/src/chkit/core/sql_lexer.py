"""Lossless: the tokens' ``text`` joined together is the input."""

from __future__ import annotations

import re
from bisect import bisect_left
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import Final, Literal, TypeAlias

SQLTokenKind: TypeAlias = Literal[
    "whitespace",
    "line_comment",
    "block_comment",
    "string",
    "quoted_identifier",
    "identifier",
    "number",
    "punctuation",
]


@dataclass(frozen=True, slots=True)
class SQLToken:
    kind: SQLTokenKind
    text: str
    start: int
    end: int
    # False only for a quote or block comment that is never closed.
    terminated: bool


# JavaScript's whitespace, which chkit (TS) uses; str.isspace differs on \x1c-\x1f, \x85, \ufeff.
JS_WHITESPACE: Final[str] = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006"
    "\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)
JS_WHITESPACE_RUN: Final[re.Pattern[str]] = re.compile(f"[{JS_WHITESPACE}]+")
_JS_SPACE_ESCAPES: Final[str] = (
    r"\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_ANY_CHAR: Final[str] = r"[\s\S]"

# ClickHouse's skipWhitespacesUTF8, plus U+1680, which only JavaScript has.
WHITESPACE: Final[frozenset[str]] = frozenset(
    JS_WHITESPACE + "\u0085\u180e\u200b\u200c\u200d\u2060"
)
# ClickHouse also reads single curly quotes as a string and double ones as a name, without escapes.
UNICODE_CLOSING_QUOTE: Final[dict[str, str]] = {"\u2018": "\u2019", "“": "”"}
_ASCII_LETTERS: Final[str] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
_DIGITS: Final[frozenset[str]] = frozenset("0123456789")
_HEX_DIGITS: Final[frozenset[str]] = frozenset("0123456789ABCDEFabcdef")
_IDENTIFIER_START: Final[frozenset[str]] = frozenset(_ASCII_LETTERS + "_")
_WORD_CHAR: Final[frozenset[str]] = frozenset(_ASCII_LETTERS + "0123456789_")
_IDENTIFIER_PART: Final[frozenset[str]] = _WORD_CHAR | {"$"}
_HEREDOC_TAG: Final[frozenset[str]] = _WORD_CHAR
_WORD: Final[re.Pattern[str]] = re.compile(r"[A-Za-z0-9_]+")
_EXPONENT: Final[re.Pattern[str]] = re.compile(r"[eE][+-]?[0-9]")
_HEX_EXPONENT: Final[re.Pattern[str]] = re.compile(r"[pP][+-]?[0-9]")
_HEX_PREFIX: Final[re.Pattern[str]] = re.compile(r"0[xX][0-9A-Fa-f]")
_BIN_PREFIX: Final[re.Pattern[str]] = re.compile(r"0[bB][01]")
_HEX_BYTE: Final[re.Pattern[str]] = re.compile(r"[0-9A-Fa-f]{2}")
_LAST_CONTROL_ASCII: Final[int] = 0x1F
# ClickHouse's parseEscapeSequence.
_CONTROL_ESCAPES: Final[dict[str, str]] = {
    "0": "\0",
    "a": "\x07",
    "b": "\b",
    "e": "\x1b",
    "f": "\f",
    "n": "\n",
    "r": "\r",
    "t": "\t",
    "v": "\v",
}
# Any other escape keeps its backslash, so a LIKE pattern's `\%` stays `\%`.
_PLAIN_ESCAPES: Final[frozenset[str]] = frozenset("\\'\"`/=")


def tokenize_sql(sql: str) -> list[SQLToken]:
    tokens: list[SQLToken] = []
    heredoc_end = _heredoc_reader(sql)
    previous: SQLToken | None = None
    i = 0
    while i < len(sql):
        kind, end, terminated = _read_token(sql, i, previous, heredoc_end)
        token = SQLToken(kind=kind, text=sql[i:end], start=i, end=end, terminated=terminated)
        tokens.append(token)
        if not is_trivia(token):
            previous = token
        i = end
    return tokens


def iter_sql_tokens(sql: str, *, unicode_quotes: bool = True) -> Iterator[SQLToken]:
    heredoc_end = _heredoc_reader(sql)
    previous: SQLToken | None = None
    i = 0
    while i < len(sql):
        kind, end, terminated = _read_token(
            sql, i, previous, heredoc_end, unicode_quotes=unicode_quotes
        )
        token = SQLToken(kind=kind, text=sql[i:end], start=i, end=end, terminated=terminated)
        yield token
        if not is_trivia(token):
            previous = token
        i = end


def is_trivia(token: SQLToken) -> bool:
    return token.kind in ("whitespace", "line_comment", "block_comment")


def identifier_name(token: SQLToken, *, preserve_bytes: bool = False) -> str | None:
    if token.kind == "identifier":
        return token.text
    if token.kind != "quoted_identifier" or not token.terminated:
        return None
    body = token.text[1:-1]
    if token.text[0] == "“":
        return body
    return unescape_quoted(body, token.text[0], preserve_bytes=preserve_bytes)


def string_literal_value(token: SQLToken, *, preserve_bytes: bool = False) -> str | None:
    if token.kind != "string" or not token.terminated:
        return None
    if token.text.startswith("$"):
        tag_length = token.text.index("$", 1) + 1
        return token.text[tag_length : len(token.text) - tag_length]
    body = token.text[1:-1]
    if token.text[0] == "\u2018":
        return body
    return unescape_quoted(body, "'", preserve_bytes=preserve_bytes)


def unescape_quoted(body: str, quote: str = "`", *, preserve_bytes: bool = False) -> str:
    # As ClickHouse's readQuotedString, except that an invalid `\xZZ` stays as written.
    out: list[str] = []
    pending = bytearray()
    errors = "surrogateescape" if preserve_bytes else "replace"
    i = 0
    while i < len(body):
        char = body[i]
        nxt = _at(body, i + 1)
        hex_byte = body[i + 2 : i + 4]
        if char == "\\" and nxt == "x" and _HEX_BYTE.fullmatch(hex_byte):
            pending.append(int(hex_byte, 16))
            i += 4
            continue
        if preserve_bytes and char == "\\" and nxt == "x":
            raise ValueError("Invalid hexadecimal SQL escape")
        # `\N` adds no byte, so `\xC3\N\xA9` is still `é`.
        if char == "\\" and nxt == "N":
            i += 2
            continue
        if pending:
            out.append(pending.decode("utf-8", errors))
            pending.clear()
        if char == "\\" and nxt:
            i += 2
            decoded = _CONTROL_ESCAPES.get(nxt, nxt)
            # A raw control character after a backslash drops it too (isControlASCII).
            if decoded not in _PLAIN_ESCAPES and ord(decoded) > _LAST_CONTROL_ASCII:
                out.append("\\")
            out.append(decoded)
            continue
        if char == quote and nxt == quote:
            out.append(quote)
            i += 2
            continue
        out.append(char)
        i += 1
    if pending:
        out.append(pending.decode("utf-8", errors))
    return "".join(out)


def is_js_space(char: str) -> bool:
    return len(char) == 1 and char in JS_WHITESPACE


def js_trim(value: str) -> str:
    return value.strip(JS_WHITESPACE)


def js_regex(pattern: str) -> str:
    # Python's `\s` also matches \x1c-\x1f and \x85, and misses the BOM.
    out: list[str] = []
    in_class = False
    i = 0
    while i < len(pattern):
        if not in_class and pattern.startswith(_ANY_CHAR, i):
            out.append(_ANY_CHAR)
            i += len(_ANY_CHAR)
            continue
        char = pattern[i]
        if char == "\\" and i + 1 < len(pattern):
            escape = pattern[i : i + 2]
            if escape == r"\s":
                out.append(_JS_SPACE_ESCAPES if in_class else f"[{_JS_SPACE_ESCAPES}]")
            elif escape == r"\S":
                if in_class:
                    raise ValueError(rf"js_regex: \S inside a character class: {pattern!r}")
                out.append(f"[^{_JS_SPACE_ESCAPES}]")
            else:
                out.append(escape)
            i += 2
            continue
        out.append(char)
        i += 1
        if char == "[" and not in_class:
            in_class = True
            # A ']' first in a class (after an optional '^') is literal.
            for literal in ("^", "]"):
                if pattern.startswith(literal, i):
                    out.append(literal)
                    i += 1
        elif char == "]" and in_class:
            in_class = False
    return "".join(out)


_TokenEnd: TypeAlias = tuple[SQLTokenKind, int, bool]
_HeredocReader: TypeAlias = Callable[[int], int | None]


def _read_token(  # noqa: PLR0911
    sql: str,
    i: int,
    previous: SQLToken | None,
    read_heredoc: _HeredocReader,
    *,
    unicode_quotes: bool = True,
) -> _TokenEnd:
    char = _at(sql, i)
    nxt = _at(sql, i + 1)
    if char in WHITESPACE:
        return ("whitespace", _skip_while(sql, i, WHITESPACE), True)
    # `#x` is not a comment: ClickHouse rejects it.
    if (
        (char == "-" and nxt == "-")
        or (char == "/" and nxt == "/")
        or (char == "#" and nxt in (" ", "!"))
    ):
        return ("line_comment", _line_end(sql, i), True)
    if char == "/" and nxt == "*":
        return _read_block_comment(sql, i)
    if char == "'":
        end, terminated = _read_quoted(sql, i, "'")
        return ("string", end, terminated)
    if char in ("`", '"'):
        end, terminated = _read_quoted(sql, i, char)
        return ("quoted_identifier", end, terminated)
    closing_quote = UNICODE_CLOSING_QUOTE.get(char) if unicode_quotes else None
    if closing_quote is not None:
        close = sql.find(closing_quote, i + 1)
        return (
            "string" if char == "\u2018" else "quoted_identifier",
            len(sql) if close == -1 else close + 1,
            close != -1,
        )
    if char == "$":
        heredoc_end = read_heredoc(i)
        if heredoc_end is not None:
            return ("string", heredoc_end, True)
        if nxt in _WORD_CHAR:
            return ("identifier", _skip_while(sql, i, _IDENTIFIER_PART), True)
    if char in _DIGITS:
        return _read_number_or_word(sql, i, previous is not None and previous.text == ".")
    if char == "." and nxt in _DIGITS and not _ends_operand(previous):
        return ("number", _fraction_end(sql, i), True)
    if char in _IDENTIFIER_START:
        return ("identifier", _skip_while(sql, i, _IDENTIFIER_PART), True)
    return ("punctuation", i + 1, True)


def _read_number_or_word(sql: str, i: int, after_dot: bool) -> _TokenEnd:
    # ClickHouse reads `1m_rollup` and `2024db` as names. After a `.` only digits form a number:
    # `t.1.2` is tuple access and `db.1e5` is a name.
    literal_end = _digits_end(sql, i, _DIGITS) if after_dot else _numeric_literal_end(sql, i)
    end = _skip_while(sql, literal_end, _WORD_CHAR)
    is_name = end > literal_end and _WORD.fullmatch(sql[i:end]) is not None
    return ("identifier" if is_name else "number", end, True)


def _numeric_literal_end(sql: str, i: int) -> int:
    # A `.` joins the literal only before a digit, so `1.x` keeps its dot.
    prefix = sql[i : i + 3]
    is_hex = _HEX_PREFIX.match(prefix) is not None
    digit = _HEX_DIGITS if is_hex else _DIGITS
    start = i + 2 if is_hex or _BIN_PREFIX.match(prefix) is not None else i
    j = _digits_end(sql, start, digit)
    if _at(sql, j) == "." and _at(sql, j + 1) in _DIGITS:
        j = _digits_end(sql, j + 1, digit)
    exponent = (_HEX_EXPONENT if is_hex else _EXPONENT).match(sql[j : j + 3])
    return _digits_end(sql, j + len(exponent.group(0)) - 1, _DIGITS) if exponent else j


def _digits_end(sql: str, i: int, digit: frozenset[str]) -> int:
    j = i
    while j < len(sql):
        char = sql[j]
        separator = char == "_" and j > i and _at(sql, j + 1) in digit
        if char not in digit and not separator:
            break
        j += 1
    return j


def _fraction_end(sql: str, i: int) -> int:
    j = _skip_while(sql, i + 1, _DIGITS)
    exponent = _EXPONENT.match(sql[j : j + 3])
    return _skip_while(sql, j + len(exponent.group(0)) - 1, _DIGITS) if exponent else j


def _ends_operand(token: SQLToken | None) -> bool:
    if token is None:
        return False
    return token.kind in ("identifier", "quoted_identifier", "number") or token.text in (")", "]")


def _read_block_comment(sql: str, i: int) -> _TokenEnd:
    # ClickHouse block comments nest.
    depth = 0
    j = i
    while j < len(sql):
        if sql.startswith("/*", j):
            depth += 1
            j += 2
        elif sql.startswith("*/", j):
            depth -= 1
            j += 2
            if depth == 0:
                return ("block_comment", j, True)
        else:
            j += 1
    return ("block_comment", len(sql), False)


def _read_quoted(sql: str, i: int, quote: str) -> tuple[int, bool]:
    j = i + 1
    while j < len(sql):
        char = sql[j]
        if char == "\\":
            j += 2
            continue
        if char == quote:
            if _at(sql, j + 1) == quote:
                j += 2
                continue
            return (j + 1, True)
        j += 1
    return (len(sql), False)


def _heredoc_reader(sql: str) -> _HeredocReader:
    # Without a closing tag, ClickHouse reads the `$` as part of a name or as punctuation. The index
    # avoids a search per opener, which is quadratic.
    tag_starts: dict[str, list[int]] | None = None

    def read(i: int) -> int | None:
        nonlocal tag_starts
        tag_end = _skip_while(sql, i + 1, _HEREDOC_TAG)
        if _at(sql, tag_end) != "$":
            return None
        if tag_starts is None:
            tag_starts = _index_heredoc_tags(sql)
        offsets = tag_starts.get(sql[i + 1 : tag_end], [])
        k = bisect_left(offsets, tag_end + 1)
        return None if k == len(offsets) else offsets[k] + tag_end + 1 - i

    return read


def _index_heredoc_tags(sql: str) -> dict[str, list[int]]:
    starts: dict[str, list[int]] = {}
    i = sql.find("$")
    while i != -1:
        tag_end = _skip_while(sql, i + 1, _HEREDOC_TAG)
        if _at(sql, tag_end) == "$":
            starts.setdefault(sql[i + 1 : tag_end], []).append(i)
        i = sql.find("$", i + 1)
    return starts


def _at(sql: str, i: int) -> str:
    return sql[i] if 0 <= i < len(sql) else ""


def _skip_while(sql: str, i: int, chars: frozenset[str]) -> int:
    j = i
    while j < len(sql) and sql[j] in chars:
        j += 1
    return j


def _line_end(sql: str, i: int) -> int:
    newline = sql.find("\n", i)
    return len(sql) if newline == -1 else newline
