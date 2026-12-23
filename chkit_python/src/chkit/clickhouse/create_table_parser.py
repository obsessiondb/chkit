"""Extract clauses from raw ``CREATE TABLE`` DDL strings.

1:1 port of ``packages/clickhouse/src/create-table-parser.ts``.

Used by ``listTableDetails`` (live ClickHouse introspection) and by
the future ``pull`` plugin to reconstruct a chkit schema from existing
tables. Pure parser — no I/O, no Pydantic models, no side effects.

Clause boundaries come from the SQL lexer, not from regexes over the text:
a keyword starts a clause only where ClickHouse reads one, so a column named
``settings`` or ``ttl`` in ``ORDER BY settings`` stays a column (#918).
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
    "parse_constraints_from_create_table_query",
    "parse_engine_from_create_table_query",
    "parse_order_by_from_create_table_query",
    "parse_partition_by_from_create_table_query",
    "parse_primary_key_from_create_table_query",
    "parse_projections_from_create_table_query",
    "parse_settings_from_create_table_query",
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


@dataclass(slots=True)
class _TableClause:
    kind: str
    # Offset just past the clause keyword(s).
    body_start: int
    # Offset of the next clause keyword, the ``;``, or the end of the input.
    body_end: int


_TWO_WORD_CLAUSES: Final[dict[str, tuple[str, str]]] = {
    "PRIMARY": ("KEY", "PRIMARY KEY"),
    "ORDER": ("BY", "ORDER BY"),
    "PARTITION": ("BY", "PARTITION BY"),
    "UNIQUE": ("KEY", "UNIQUE KEY"),
    "SAMPLE": ("BY", "SAMPLE BY"),
}

# Words after which an operand must follow, so a clause keyword there is a
# column: ``ORDER BY a AND settings``.
_OPERAND_FOLLOWS: Final[frozenset[str]] = frozenset(
    {
        "AND", "OR", "NOT", "XOR", "IN", "GLOBAL", "LIKE", "ILIKE", "IS", "BETWEEN",
        "DIV", "MOD", "INTERVAL", "CASE", "WHEN", "THEN", "ELSE",
    }
)  # fmt: skip
# The same inside a TTL clause: ``TTL d + INTERVAL 1 DAY DELETE WHERE settings = 1``.
_TTL_OPERAND_FOLLOWS: Final[frozenset[str]] = frozenset({"WHERE", "SET", "TO", "DISK", "VOLUME"})


def _word(token: SQLToken | None) -> str:
    return token.text.upper() if token is not None and token.kind == "identifier" else ""


def _clause_start(
    word: str, token: SQLToken, nxt: SQLToken | None, has_clauses: bool
) -> tuple[str, int, int] | None:
    """The clause ``word`` opens as ``(kind, body start, extra tokens used)``, if any."""
    pair = _TWO_WORD_CLAUSES.get(word)
    if pair is not None and nxt is not None and _word(nxt) == pair[0]:
        return pair[1], nxt.end, 1
    if word == "ENGINE" and nxt is not None and nxt.text == "=":
        return "ENGINE", nxt.end, 1
    if word == "TTL" and has_clauses:
        return "TTL", token.end, 0
    if word == "SETTINGS" and nxt is not None and nxt.kind in ("identifier", "quoted_identifier"):
        return "SETTINGS", token.end, 0
    if word == "COMMENT" and nxt is not None and nxt.kind == "string":
        return "COMMENT", token.end, 0
    return None


def _scan_table_clauses(options: str) -> list[_TableClause]:
    """The table-level clauses of the text after the column list.

    Read with the SQL lexer. A keyword starts a clause only where ClickHouse
    reads one: at the top level, where an operand is not due (so ``ORDER BY
    settings`` and ``ORDER BY a, ttl`` name columns), ``ENGINE`` before ``=``, a
    two-word header with both words, ``SETTINGS`` before a name and ``COMMENT``
    before a string literal (#918). Strings, quoted names and comments are never
    keywords; a ``;`` ends the scan. Port of ``scanTableClauses`` in the TS.
    """
    # JavaScript whitespace the lexer reads as punctuation (U+FEFF) is not a token.
    tokens = [t for t in tokenize_sql(options) if not is_trivia(t) and js_trim(t.text) != ""]
    clauses: list[_TableClause] = []

    def open_clause(kind: str, at: int, body_start: int) -> None:
        if clauses:
            clauses[-1].body_end = at
        clauses.append(_TableClause(kind, body_start, len(options)))

    depth = 0
    operand_due = False
    previous_word = ""
    i = 0
    while i < len(tokens):
        token = tokens[i]
        i += 1
        if token.kind == "punctuation":
            if token.text in ("(", "["):
                depth += 1
            elif token.text in (")", "]"):
                depth = max(0, depth - 1)
                operand_due = depth != 0
            elif depth == 0:
                if token.text == ";":
                    if clauses:
                        clauses[-1].body_end = token.start
                    return clauses
                operand_due = True
            continue
        if depth != 0:
            continue
        word = _word(token)
        nxt = tokens[i] if i < len(tokens) else None
        if word and not operand_due:
            start = _clause_start(word, token, nxt, bool(clauses))
            if start is not None:
                kind, body_start, consumed = start
                open_clause(kind, token.start, body_start)
                operand_due = True
                i += consumed
                continue
        in_ttl = bool(clauses) and clauses[-1].kind == "TTL"
        operand_due = word in _OPERAND_FOLLOWS or (
            in_ttl
            and (word in _TTL_OPERAND_FOLLOWS or (word == "BY" and previous_word == "GROUP"))
        )
        previous_word = word
    return clauses


def _parse_clause(
    query: str | None,
    kind: str,
    preserve_whitespace: bool = False,
) -> str | None:
    """Slice the body of the first ``kind`` clause after the column list."""
    if not query:
        return None
    # Table-level clauses (ENGINE, ORDER BY, PRIMARY KEY, ...) only appear
    # after the column list. Searching the whole query would match a keyword
    # inside the body — e.g. the `ORDER BY` of a projection's SELECT — and
    # swallow the real clause plus everything up to the next clause
    # (issue #190).
    options = _extract_table_options(query)
    clause = next((c for c in _scan_table_clauses(options) if c.kind == kind), None)
    if clause is None:
        return None
    raw = js_trim(options[clause.body_start : clause.body_end])
    if not raw:
        return None
    return raw if preserve_whitespace else normalize_sql_fragment(raw)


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


def parse_settings_from_create_table_query(query: str | None) -> dict[str, str]:
    """Extract ``SETTINGS k=v, k=v`` as a dict (last write wins)."""
    raw = _parse_clause(query, "SETTINGS", preserve_whitespace=True)
    if not raw:
        return {}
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


def parse_ttl_from_create_table_query(query: str | None) -> str | None:
    return _parse_clause(query, "TTL")


def parse_engine_from_create_table_query(query: str | None) -> str | None:
    return _parse_clause(query, "ENGINE", preserve_whitespace=True)


def parse_primary_key_from_create_table_query(query: str | None) -> str | None:
    return _parse_clause(query, "PRIMARY KEY")


def parse_order_by_from_create_table_query(query: str | None) -> str | None:
    return _parse_clause(query, "ORDER BY")


def parse_partition_by_from_create_table_query(query: str | None) -> str | None:
    return _parse_clause(query, "PARTITION BY")


def parse_unique_key_from_create_table_query(query: str | None) -> str | None:
    return _parse_clause(query, "UNIQUE KEY")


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
