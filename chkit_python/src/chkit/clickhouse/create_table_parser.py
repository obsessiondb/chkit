"""Extract clauses from raw ``CREATE TABLE`` DDL strings.

1:1 port of ``packages/clickhouse/src/create-table-parser.ts``.

Used by ``listTableDetails`` (live ClickHouse introspection) and by
the future ``pull`` plugin to reconstruct a chkit schema from existing
tables. Pure parser — no I/O, no Pydantic models, no side effects.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Final

from chkit.core.identifier import unquote_identifiers
from chkit.core.key_clause import split_top_level_comma
from chkit.core.model import TableConstraintDefinition
from chkit.core.projection import normalize_projection_index
from chkit.core.sql_lexer import SQLToken, is_trivia, js_regex, js_trim, tokenize_sql
from chkit.core.sql_normalizer import normalize_sql_fragment
from chkit.core.sql_scan import find_quote_end, is_quote_char

__all__ = [
    "ProjectionDefinitionShape",
    "TableClauses",
    "parse_constraints_from_create_table_query",
    "parse_engine_from_create_table_query",
    "parse_order_by_from_create_table_query",
    "parse_partition_by_from_create_table_query",
    "parse_primary_key_from_create_table_query",
    "parse_projections_from_create_table_query",
    "parse_settings_from_create_table_query",
    "parse_table_clauses",
    "parse_ttl_from_create_table_query",
    "parse_unique_key_from_create_table_query",
]


@dataclass(frozen=True, slots=True)
class ProjectionDefinitionShape:
    """A SELECT projection (``query``) or an index-only projection (``index``/``type``)."""

    name: str
    query: str | None = None
    index: str | None = None
    type: str | None = None


_ENGINE_AFTER_BODY_RE = re.compile(js_regex(r"\s*ENGINE\s*="), re.IGNORECASE)

_PROJECTION_RE = re.compile(
    js_regex(
        r"^\s*PROJECTION\s+(`(?:[^`\\]|\\.|``)+`|[A-Za-z_][A-Za-z0-9_]*)\s*\((.*)\)\s*$"
    ),
    re.IGNORECASE | re.DOTALL,
)

_CONSTRAINT_RE = re.compile(
    js_regex(
        r"^\s*CONSTRAINT\s+(`(?:[^`\\]|\\.|``)+`|[A-Za-z_][A-Za-z0-9_]*)\s+(CHECK|ASSUME)\s+(.+?)\s*$"
    ),
    re.IGNORECASE | re.DOTALL,
)

# Index-only projections have no SELECT body, so they must be matched before
# the parenthesized SELECT form.
_INDEX_PROJECTION_RE = re.compile(
    js_regex(
        r"^\s*PROJECTION\s+(`(?:[^`\\]|\\.|``)+`|[A-Za-z_][A-Za-z0-9_]*)"
        r"\s+INDEX\s+(.+?)\s+TYPE\s+([A-Za-z_][A-Za-z0-9_]*)\s*$"
    ),
    re.IGNORECASE | re.DOTALL,
)

_TWO_WORD_CLAUSES: Final = frozenset(
    {"PRIMARY KEY", "ORDER BY", "PARTITION BY", "UNIQUE KEY", "SAMPLE BY"}
)
_NESTING: Final = {"(": 1, "[": 1, ")": -1, "]": -1}
_OPERATOR_WORDS: Final = frozenset({"AND", "OR", "LIKE", "ILIKE", "FROM"})


def _clause_header(
    tokens: list[SQLToken], i: int, current: str, operand_due: bool
) -> tuple[str, int] | None:
    """The clause that starts at token ``i``, and where its body starts.

    ClickHouse prints a column named like a keyword bare (``ORDER BY settings``),
    so a keyword counts only with what must accompany its clause: the second
    word, ``SETTINGS name =``, ``COMMENT 'text'``, or the leading ``ENGINE =``.
    ``TTL`` has no such mark; it starts a clause only right after a complete
    expression, and only once (#918).
    """
    token = tokens[i]
    if token.kind != "identifier" or i + 1 >= len(tokens):
        return None
    nxt = tokens[i + 1]
    after = tokens[i + 2].text if i + 2 < len(tokens) else ""
    word = token.text.upper()
    pair = f"{word} {nxt.text.upper()}"
    if pair in _TWO_WORD_CLAUSES:
        return pair, nxt.end
    if pair == "ENGINE =" and not current:
        return word, nxt.end
    starts = (
        (word == "SETTINGS" and nxt.kind != "punctuation" and after in ("=", "."))
        or (word == "COMMENT" and nxt.kind == "string")
        or (word == "TTL" and current not in ("", "TTL") and not operand_due)
    )
    return (word, token.end) if starts else None


def _read_table_clauses(options: str) -> dict[str, str]:
    """The first top-level clause of each kind in the text after the column list."""
    tokens = [token for token in tokenize_sql(options) if not is_trivia(token)]
    clauses: dict[str, str] = {}
    clause = ""
    body_start = 0
    depth = 0
    operand_due = False
    end = len(options)
    for i, token in enumerate(tokens):
        if token.kind == "punctuation":
            if token.text == ";" and depth == 0:
                end = token.start
                break
            step = _NESTING.get(token.text, 0)
            depth = max(0, depth + step)
            operand_due = step != -1
            continue
        # The second word of a header is part of it.
        if depth > 0 or token.start < body_start:
            continue
        header = _clause_header(tokens, i, clause, operand_due)
        if header is not None:
            if clause:
                clauses.setdefault(clause, js_trim(options[body_start : token.start]))
            clause, body_start = header
            operand_due = True
        else:
            word = token.text.upper() if token.kind == "identifier" else ""
            operand_due = word == "NOT" if operand_due else word in _OPERATOR_WORDS
    if clause:
        clauses.setdefault(clause, js_trim(options[body_start:end]))
    return clauses


@dataclass(frozen=True, slots=True)
class TableClauses:
    engine: str | None
    primary_key: str | None
    order_by: str | None
    unique_key: str | None
    partition_by: str | None
    ttl: str | None
    settings: dict[str, str]


def parse_table_clauses(query: str | None) -> TableClauses:
    """Every table-level clause of a ``CREATE TABLE``, read in one scan."""
    # Table-level clauses (ENGINE, ORDER BY, PRIMARY KEY, ...) only appear
    # after the column list. Searching the whole query would match a keyword
    # inside the body — e.g. the `ORDER BY` of a projection's SELECT — and
    # swallow the real clause plus everything up to the next clause
    # (issue #190).
    clauses = _read_table_clauses(_extract_table_options(query)) if query else {}

    def fragment(clause: str) -> str | None:
        return normalize_sql_fragment(clauses.get(clause, ""), preserve_quoted=True) or None

    return TableClauses(
        engine=clauses.get("ENGINE") or None,
        primary_key=fragment("PRIMARY KEY"),
        order_by=fragment("ORDER BY"),
        unique_key=fragment("UNIQUE KEY"),
        partition_by=fragment("PARTITION BY"),
        ttl=fragment("TTL"),
        settings=_parse_settings(clauses.get("SETTINGS", "")),
    )


def _find_column_list_bounds(query: str) -> tuple[int, int] | None:
    """Positions of the parens that open and close the column list.

    The close is the one right before the table-level ``ENGINE =``. Returns
    ``None`` when there is no balanced column list (e.g. a view, or a query we
    can't parse). Quoted strings and identifiers are skipped, so parens or
    commas inside a quoted table or column name never count.
    """
    depth = 0
    open_index = -1
    i = 0
    while i < len(query):
        char = query[i]
        if is_quote_char(char):
            i = find_quote_end(query, i, char) + 1
            continue
        if char == "(":
            if depth == 0:
                open_index = i
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                if _ENGINE_AFTER_BODY_RE.match(query, i + 1):
                    return (open_index, i)
                return None
        i += 1
    return None


def _extract_create_table_body(query: str | None) -> str | None:
    """Return the body between the opening ``(`` and matching ``)`` before ENGINE."""
    if not query:
        return None
    bounds = _find_column_list_bounds(query)
    if bounds is None:
        return None
    body = js_trim(query[bounds[0] + 1 : bounds[1]])
    return body or None


def _extract_table_options(query: str) -> str:
    """Everything after the column list: ``ENGINE = ... ORDER BY ...``.

    This is where table-level clauses live. Falls back to the whole query when
    the column list can't be located, preserving behaviour for unparseable
    inputs.
    """
    bounds = _find_column_list_bounds(query)
    return query[bounds[1] + 1 :] if bounds is not None else query


def _parse_settings(raw: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for item in split_top_level_comma(raw):
        eq = item.find("=")
        if eq == -1:
            continue
        key = js_trim(item[:eq])
        value = js_trim(item[eq + 1 :])
        if not key:
            continue
        out[key] = value
    return out


def parse_settings_from_create_table_query(query: str | None) -> dict[str, str]:
    """Extract ``SETTINGS k=v, k=v`` as a dict (last write wins)."""
    return parse_table_clauses(query).settings


def parse_ttl_from_create_table_query(query: str | None) -> str | None:
    return parse_table_clauses(query).ttl


def parse_engine_from_create_table_query(query: str | None) -> str | None:
    return parse_table_clauses(query).engine


def parse_primary_key_from_create_table_query(query: str | None) -> str | None:
    return parse_table_clauses(query).primary_key


def parse_order_by_from_create_table_query(query: str | None) -> str | None:
    return parse_table_clauses(query).order_by


def parse_partition_by_from_create_table_query(query: str | None) -> str | None:
    return parse_table_clauses(query).partition_by


def parse_unique_key_from_create_table_query(query: str | None) -> str | None:
    return parse_table_clauses(query).unique_key


def parse_projections_from_create_table_query(
    query: str | None,
) -> list[ProjectionDefinitionShape]:
    body = _extract_create_table_body(query)
    if body is None:
        return []
    projections: list[ProjectionDefinitionShape] = []
    for part in split_top_level_comma(body):
        index_match = _INDEX_PROJECTION_RE.match(part)
        if index_match is not None:
            name = js_trim(unquote_identifiers(index_match.group(1) or ""))
            index = normalize_projection_index(index_match.group(2) or "")
            type_text = js_trim(index_match.group(3) or "")
            if not name or not index or not type_text:
                continue
            projections.append(
                ProjectionDefinitionShape(name=name, index=index, type=type_text)
            )
            continue

        match = _PROJECTION_RE.match(part)
        if match is None:
            continue
        name = js_trim(unquote_identifiers(match.group(1) or ""))
        query_text = normalize_sql_fragment(js_trim(match.group(2) or ""))
        if not name or not query_text:
            continue
        projections.append(ProjectionDefinitionShape(name=name, query=query_text))
    return projections


def parse_constraints_from_create_table_query(
    query: str | None,
) -> list[TableConstraintDefinition]:
    """``CONSTRAINT name CHECK|ASSUME expr`` entries of the column list."""
    body = _extract_create_table_body(query)
    if body is None:
        return []
    constraints: list[TableConstraintDefinition] = []
    for part in split_top_level_comma(body):
        match = _CONSTRAINT_RE.match(part)
        if match is None:
            continue
        name = js_trim(unquote_identifiers(match.group(1) or ""))
        expression = normalize_sql_fragment(match.group(3) or "")
        if not name or not expression:
            continue
        if (match.group(2) or "").upper() == "CHECK":
            constraints.append(TableConstraintDefinition(name=name, check=expression))
        else:
            constraints.append(TableConstraintDefinition(name=name, assume=expression))
    return constraints
