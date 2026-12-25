"""Whitespace + engine normalization helpers used during canonicalization."""

from __future__ import annotations

import json
import re
from typing import Final

from chkit.core.engine import is_distributed_engine, normalize_distributed_engine
from chkit.core.kafka import is_kafka_engine, normalize_kafka_engine
from chkit.core.sql_lexer import (
    JS_WHITESPACE_RUN,
    SQLToken,
    identifier_name,
    iter_sql_tokens,
    js_regex,
    js_trim,
    string_literal_value,
    tokenize_sql,
)
from chkit.core.sql_scan import is_quote_char
from chkit.core.text_index_sql import (
    text_expression_fingerprint,
    text_sql_fingerprint,
    text_sql_tokens,
)

_SYNTHETIC_EPHEMERAL_DEFAULT: Final[re.Pattern[str]] = re.compile(
    js_regex(r"defaultValueOfTypeName\s*\(\s*'(?:[^'\\]|\\.|'')*'\s*\)"), re.DOTALL
)

_ESCAPED_WHITESPACE: Final[re.Pattern[str]] = re.compile(
    js_regex(r" {2,}|(?! )\s|[\x00-\x1f\x7f-\x9f]")
)


def sql_expression_fingerprint(value: str) -> str:
    """Compare expression tokens while preserving quoted values and identifier case.

    SQL the lexer cannot read (e.g. an unterminated quote) falls back to its
    ``normalize_sql_fragment`` form, encoded as a JSON string so it never
    equals a token list.
    """
    try:
        tokens = text_sql_fingerprint(text_expression_fingerprint(value))
    except ValueError:
        return json.dumps(normalize_sql_fragment(value))
    return json.dumps(tokens)


def view_query_fingerprint(query: str) -> list[tuple[str, str]] | str:
    """Compare view literals by byte value without changing the SQL we emit."""
    parts: list[tuple[str, str]] = []
    previous: SQLToken | None = None
    for token in iter_sql_tokens(query):
        # A shorthand cast can use the source spelling itself, e.g. [1, 2]::String.
        if not token.terminated or (token.text == ":" and query.startswith(":", token.end)):
            return query
        if token.kind == "whitespace":
            continue
        if previous is not None:
            if previous.end == token.start:
                # Joined literals like x'41' do not have ordinary string semantics.
                kinds = (previous.kind, token.kind)
                if "string" in kinds and "punctuation" not in kinds:
                    return query
            elif _view_spacing_matters(previous, token):
                parts.append(("whitespace", " "))
        previous = token
        try:
            if token.kind == "quoted_identifier":
                value = identifier_name(token, preserve_bytes=True)
            else:
                value = string_literal_value(token, preserve_bytes=True)
        except ValueError:
            return query
        parts.append((token.kind, token.text if value is None else value))
    return parts


def _view_spacing_matters(left: SQLToken, right: SQLToken) -> bool:
    if left.text in "()[]{}," or right.text in "()[]{},":
        return False
    if left.kind == "number" and right.text == ".":
        return True
    if left.kind == right.kind == "punctuation":
        return right.text != "-"
    return left.kind != "punctuation" and right.kind != "punctuation"


def is_synthetic_ephemeral_default(expression: str) -> bool:
    """Whether ``expression`` is the default ClickHouse stores for a bare EPHEMERAL column.

    ClickHouse synthesizes ``defaultValueOfTypeName('<type as written>')``; the
    literal keeps alias spellings (BIGINT, TEXT) that ``system.columns.type``
    canonicalizes, so any single string literal counts.
    """
    return _SYNTHETIC_EPHEMERAL_DEFAULT.fullmatch(js_trim(expression)) is not None


def escape_quoted_whitespace(value: str) -> str:
    """Spell whitespace in quotes as ClickHouse escapes, as TS ``escapeWhitespace`` does."""
    return "".join(
        _ESCAPED_WHITESPACE.sub(
            lambda run: "".join(f"\\x{byte:02x}" for byte in run[0].encode()), token.text
        )
        if is_quote_char(token.text[0])
        else token.text
        for token in tokenize_sql(value)
    )


def normalize_sql_fragment(
    value: str, *, preserve_quoted: bool = False, encode_cr: bool = True
) -> str:
    """Canonical form of a SQL fragment.

    A view or materialized view ``as``, ``partition_by``, ``ttl``, a skip index
    expression, a projection, a dictionary ``source``/``layout``/``lifetime``,
    or the same clauses read back from ClickHouse.

    Comments are dropped and runs of whitespace become one space. Views, keys,
    partitions and TTLs set ``preserve_quoted`` to keep literals and quoted
    identifiers intact. A quoted CR is still escaped for the SQL file unless
    ``encode_cr`` is off.
    Comments must go before the newlines do: a ``--``,
    ``//``, ``# `` or ``#!`` comment ends at its newline, so on a single line
    it would swallow the rest of the fragment and the ``;`` the renderer
    appends after it (#232). Comment syntax is ClickHouse's, from the shared
    lexer: markers inside string literals, quoted identifiers and heredocs are
    text, and an unterminated block comment or string is kept as written for
    ClickHouse to report.

    A dropped comment leaves one space, so the tokens around it never fuse: a
    minus, an empty block comment and a minus become ``- -``, not a ``--``
    comment. By default, text without comments or a stray ``#`` normalizes as
    a plain whitespace collapse would. Normalizing it again changes nothing.
    """
    out = ""
    separator = ""
    after_bare_hash = False
    for token in tokenize_sql(value):
        if _separates_tokens(token):
            # `#` not followed by a space or `!` is a syntax error in ClickHouse.
            # A space after it would turn it into a `# ` comment that hides the
            # rest of the fragment, so keep the error visible with a newline.
            separator = "\n" if after_bare_hash else " "
            continue
        if out != "":
            out += separator
        if not preserve_quoted:
            out += JS_WHITESPACE_RUN.sub(" ", token.text)
        else:
            out += _view_token_sql(token) if encode_cr else token.text
        separator = ""
        after_bare_hash = token.kind == "punctuation" and token.text == "#"
    # An unterminated string or block comment at the end can still end in a space.
    return js_trim(out)


def escape_quoted_cr(sql: str) -> str:
    """Keep a CR in quotes when migrate reads the SQL file; other text is unchanged."""
    if "\r" not in sql:
        return sql
    return "".join(_view_token_sql(token) for token in tokenize_sql(sql))


def _view_token_sql(token: SQLToken) -> str:
    """Avoid universal newline conversion when migrate reads the SQL file."""
    if "\r" not in token.text or not token.terminated:
        return token.text
    if token.kind not in ("string", "quoted_identifier"):
        return token.text
    if not is_quote_char(token.text[0]):
        return text_sql_tokens(token.text)[0].replace("\r", r"\r").replace("\n", r"\n")
    # A lone backslash before CR is consumed. A pair is a literal backslash.
    return re.sub(r"\\\\|\\?\r", lambda m: r"\r" if m[0].endswith("\r") else m[0], token.text)


def strip_sql_comments(value: str) -> str:
    """SQL text without its comments, trimmed.

    Unlike ``normalize_sql_fragment``, all other text stays as written,
    including whitespace inside string literals. chkit renders a column default
    expression on one line of a CREATE or ALTER statement, where a ``--``
    comment would swallow the ``,``, ``COMMENT``, ``CODEC`` or ``;`` after it
    (#234).

    A run of whitespace and comments that holds a comment becomes one space,
    so the tokens around it never fuse, or a newline after a stray ``#``, for
    the reason ``normalize_sql_fragment`` gives. A stray ``#`` at the end is
    followed by a newline too: the `` COMMENT`` or `` CODEC`` rendered after it
    would otherwise turn it into a ``# `` comment that hides them. An
    unterminated block comment or string is kept as written for ClickHouse to
    report.
    """
    out = ""
    gap = ""
    gap_has_comment = False
    after_bare_hash = False
    for token in tokenize_sql(value):
        comment = _is_closed_comment(token)
        if comment or token.kind == "whitespace":
            gap += token.text
            gap_has_comment = gap_has_comment or comment
            continue
        if gap_has_comment:
            out += "\n" if after_bare_hash else " "
        else:
            out += gap
        out += token.text
        gap = ""
        gap_has_comment = False
        after_bare_hash = token.kind == "punctuation" and token.text == "#"
    return f"{js_trim(out)}\n" if after_bare_hash else js_trim(out)


def normalize_engine(engine: str) -> str:
    if is_kafka_engine(engine):
        return normalize_kafka_engine(engine)
    if is_distributed_engine(engine):
        return normalize_distributed_engine(engine)
    normalized = js_trim(engine)
    if normalized.startswith("Shared"):
        normalized = normalized[len("Shared") :]
    if "(" not in normalized:
        normalized += "()"
    return normalized


def _separates_tokens(token: SQLToken) -> bool:
    return token.kind == "whitespace" or _is_closed_comment(token)


def _is_closed_comment(token: SQLToken) -> bool:
    return token.kind in ("line_comment", "block_comment") and token.terminated
