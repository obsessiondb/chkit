from __future__ import annotations

from dataclasses import dataclass
from typing import Final

from chkit.core.sql_lexer import (
    SQLToken,
    identifier_name,
    is_trivia,
    string_literal_value,
    tokenize_sql,
)

_DEFAULT_KINDS: Final[frozenset[str]] = frozenset(
    {"DEFAULT", "MATERIALIZED", "ALIAS", "EPHEMERAL"}
)
_TRAILING_CLAUSES: Final[frozenset[str]] = frozenset(
    {"TTL", "SETTINGS", "FIRST", "AFTER", "STATISTICS", "PRIMARY"}
)


@dataclass(frozen=True)
class ColumnIntent:
    # Unset fields are left out: ClickHouse keeps the default, comment and codec MODIFY omits.
    default_kind: str | None = None
    default_expression: str | None = None
    # ClickHouse stores defaultValueOfTypeName(<type>) for EPHEMERAL without an expression.
    type_default: bool = False
    comment: str | None = None
    codec_removed: bool = False


def parse_modify_column_intent(statement: str, column: str) -> ColumnIntent:  # noqa: PLR0911, PLR0912
    tokens = _significant_tokens(statement)
    i = _find_top_level(tokens, ("MODIFY", "COLUMN"))
    if i < 0:
        return _parse_comment_column_intent(tokens, column)
    if _word(tokens, i) == "IF" and _word(tokens, i + 1) == "EXISTS":
        i += 2
    if i >= len(tokens) or identifier_name(tokens[i]) != column:
        return ColumnIntent()
    i += 1

    if _word(tokens, i) == "REMOVE":
        removed = _word(tokens, i + 1)
        if removed in _DEFAULT_KINDS:
            return ColumnIntent(default_kind="")
        if removed == "CODEC":
            return ColumnIntent(codec_removed=True)
        if removed == "COMMENT":
            return ColumnIntent(comment="")
        return ColumnIntent()

    default_kind: str | None = None
    default_expression: str | None = None
    type_default = False
    i = _skip_to_clause(tokens, i)
    kind = _word(tokens, i)
    if kind in _DEFAULT_KINDS:
        start = i + 1
        i = _skip_to_clause(tokens, start)
        default_kind = kind
        if i > start:
            default_expression = statement[tokens[start].start : tokens[i - 1].end]
        elif kind == "EPHEMERAL":
            type_default = True
        else:
            return ColumnIntent()
    comment: str | None = None
    while True:
        clause = _word(tokens, i)
        if clause == "COMMENT":
            value = string_literal_value(tokens[i + 1]) if i + 1 < len(tokens) else None
            if value is None:
                break
            comment = value
            i += 2
        elif clause == "CODEC":
            i = _skip_to_clause(tokens, i + 1)
        else:
            break
    return ColumnIntent(
        default_kind=default_kind,
        default_expression=default_expression,
        type_default=type_default,
        comment=comment,
    )


def _parse_comment_column_intent(tokens: list[SQLToken], column: str) -> ColumnIntent:
    i = _find_top_level(tokens, ("COMMENT", "COLUMN"))
    if i < 0:
        return ColumnIntent()
    if _word(tokens, i) == "IF" and _word(tokens, i + 1) == "EXISTS":
        i += 2
    if i + 1 >= len(tokens) or identifier_name(tokens[i]) != column:
        return ColumnIntent()
    value = string_literal_value(tokens[i + 1])
    return ColumnIntent() if value is None else ColumnIntent(comment=value)


def parse_rename_column(statement: str) -> tuple[str, str] | None:
    # Names may contain ':', so an operation key cannot tell where the old name ends.
    tokens = _significant_tokens(statement)
    i = _find_top_level(tokens, ("RENAME", "COLUMN"))
    if i < 0:
        return None
    if _word(tokens, i) == "IF" and _word(tokens, i + 1) == "EXISTS":
        i += 2
    if i + 2 >= len(tokens) or _word(tokens, i + 1) != "TO":
        return None
    from_ = identifier_name(tokens[i])
    to = identifier_name(tokens[i + 2])
    if from_ is None or to is None:
        return None
    return from_, to


def _significant_tokens(statement: str) -> list[SQLToken]:
    return [token for token in tokenize_sql(statement) if not is_trivia(token)]


def _find_top_level(tokens: list[SQLToken], keywords: tuple[str, ...]) -> int:
    depth = 0
    for i, token in enumerate(tokens):
        depth += _nesting(token)
        if depth == 0 and all(
            _word(tokens, i + offset) == keyword for offset, keyword in enumerate(keywords)
        ):
            return i + len(keywords)
    return -1


def _skip_to_clause(tokens: list[SQLToken], start: int) -> int:
    depth = 0
    for i in range(start, len(tokens)):
        if depth == 0 and _is_clause_start(tokens, i):
            return i
        depth += _nesting(tokens[i])
    return len(tokens)


def _is_clause_start(tokens: list[SQLToken], i: int) -> bool:
    token = tokens[i]
    if token.text in (",", ";"):
        return True
    keyword = _word(tokens, i)
    if keyword in _DEFAULT_KINDS or keyword in _TRAILING_CLAUSES:
        return True
    following = tokens[i + 1] if i + 1 < len(tokens) else None
    if keyword == "COMMENT":
        return following is not None and following.kind == "string"
    if keyword == "CODEC":
        return following is not None and following.text == "("
    return False


def _nesting(token: SQLToken) -> int:
    if token.kind != "punctuation":
        return 0
    if token.text in ("(", "["):
        return 1
    if token.text in (")", "]"):
        return -1
    return 0


def _word(tokens: list[SQLToken], i: int) -> str:
    if i >= len(tokens) or tokens[i].kind != "identifier":
        return ""
    return tokens[i].text.upper()
