"""Parse `-- operation:` markers and scan SQL for destructive statements.

1:1 port of ``packages/cli/src/runtime/safety-markers.ts``.

Two layers:

1. ``extract_migration_operation_summaries`` — structured parse of the
   ``-- operation: <type> key=<key> risk=<risk>`` lines emitted by
   ``write_migration``. Each summary also carries any ``-- before-retry:``
   SQL associated with it (run before each retry).

2. ``collect_destructive_operations`` — list the destructive statements of a
   migration. A statement's own planner marker decides when it describes the
   statement; any other statement is classified by its SQL (comments
   stripped), so a hand-written one still requires ``--allow-destructive``.
   A table recreate (drop+create same key in one migration) gets a louder
   warning.

Re-exports ``extract_executable_statements`` for callers that need both
the parser and the splitter together.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Literal

from chkit.core.identifier import quote_identifier
from chkit.core.sql_lexer import (
    SQLToken,
    identifier_name,
    is_trivia,
    js_regex,
    js_trim,
    tokenize_sql,
)
from chkit.core.sql_splitter import (
    extract_executable_statements,
    extract_executable_statements_with_comments,
)

__all__ = [
    "DestructiveOperationMarker",
    "MigrationOperationMode",
    "MigrationOperationSummary",
    "NonSelectBarrier",
    "collect_destructive_operations",
    "extract_executable_statements",
    "extract_migration_operation_summaries",
    "extract_statement_operations",
    "find_non_select_barriers",
    "is_select_statement",
]


MigrationOperationMode = Literal["sync", "async", "barrier"]

_PREVIEW_MAX_LEN = 120
_PREVIEW_TRUNCATE_LEN = 117

_BEFORE_RETRY_PREFIX = "-- before-retry:"

# JavaScript's ``\s`` and trim, so both ports read the same markers (#831).
_OPERATION_LINE = re.compile(
    js_regex(r"^([a-z_]+)\s+key=(.+?)\s+risk=([a-z_]+)(?:\s+mode=([a-z_]+))?$")
)
_OPERATION_PREFIX = re.compile(js_regex(r"^-- operation:\s*"))
_TRAILING_SEMICOLON = re.compile(js_regex(r";\s*$"))

# Destructive SQL keyword rules. Each requires the noun keyword that
# follows the verb, so a `truncate(x)` function call is NOT mistaken for
# `TRUNCATE TABLE`. They match the statement as read through the lexer
# (#642): every comment form ClickHouse reads (`--`, `//`, `# `, `#!`,
# `/* */`) only separates tokens, and text inside a string or quoted name is
# never a keyword. So a commented-out `DROP TABLE` is not flagged, while
# `DROP /* x */ TABLE t` is.
_DESTRUCTIVE_SQL_RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("drop_database", re.compile(r"\bDROP\s+DATABASE\b", re.IGNORECASE)),
    (
        "drop_materialized_view",
        re.compile(r"\bDROP\s+MATERIALIZED\s+VIEW\b", re.IGNORECASE),
    ),
    ("drop_view", re.compile(r"\bDROP\s+VIEW\b", re.IGNORECASE)),
    ("drop_table", re.compile(r"\bDROP\s+(?:TEMPORARY\s+)?TABLE\b", re.IGNORECASE)),
    ("drop_dictionary", re.compile(r"\bDROP\s+DICTIONARY\b", re.IGNORECASE)),
    ("alter_table_drop_column", re.compile(r"\bDROP\s+COLUMN\b", re.IGNORECASE)),
    (
        "truncate_table",
        re.compile(r"\bTRUNCATE\s+(?:TABLE|DATABASE|ALL\s+TABLES)\b", re.IGNORECASE),
    ),
    (
        "detach",
        re.compile(
            r"\bDETACH\s+(?:TABLE|VIEW|DICTIONARY|DATABASE|PARTITION|PART)\b",
            re.IGNORECASE,
        ),
    ),
)


@dataclass(frozen=True, slots=True)
class DestructiveOperationMarker:
    migration: str
    type: str
    key: str
    risk: str
    warning_code: str
    reason: str
    impact: str
    recommendation: str
    summary: str


@dataclass(frozen=True, slots=True)
class MigrationOperationSummary:
    type: str
    key: str
    risk: str
    mode: MigrationOperationMode
    before_retry: str | None
    summary: str


@dataclass(frozen=True, slots=True)
class _OperationDetail:
    warning_code: str
    reason: str
    impact: str
    recommendation: str


def _parse_operation_line(
    summary: str, before_retry: str | None
) -> MigrationOperationSummary | None:
    match = _OPERATION_LINE.match(summary)
    if match is None:
        return None
    raw_mode = match.group(4)
    mode: MigrationOperationMode = (
        "async" if raw_mode == "async" else "barrier" if raw_mode == "barrier" else "sync"
    )
    return MigrationOperationSummary(
        type=match.group(1),
        key=match.group(2),
        risk=match.group(3),
        mode=mode,
        before_retry=before_retry,
        summary=summary,
    )


def _strip_trailing_semicolon(value: str) -> str:
    return js_trim(_TRAILING_SEMICOLON.sub("", value))


def extract_migration_operation_summaries(sql: str) -> list[MigrationOperationSummary]:
    """Parse every ``-- operation:`` block in ``sql`` with its before-retry SQL."""
    lines = [js_trim(line) for line in sql.split("\n")]
    summaries: list[MigrationOperationSummary] = []
    for i, line in enumerate(lines):
        if not line.startswith("-- operation:"):
            continue
        summary = _OPERATION_PREFIX.sub("", line)

        before_retry: str | None = None
        for j in range(i + 1, len(lines)):
            nxt = lines[j]
            if nxt == "":
                continue
            if not nxt.startswith("--"):
                break
            if nxt.startswith(_BEFORE_RETRY_PREFIX):
                before_retry = _strip_trailing_semicolon(
                    js_trim(nxt[len(_BEFORE_RETRY_PREFIX) :])
                )
                if before_retry == "":
                    before_retry = None
                break

        parsed = _parse_operation_line(summary, before_retry)
        if parsed is not None:
            summaries.append(parsed)
    return summaries


def extract_statement_operations(sql: str) -> list[MigrationOperationSummary | None]:
    """The ``-- operation:`` marker of each statement of ``sql`` (#831).

    One entry per statement of ``extract_executable_statements(sql)``, None
    for a statement without one. A marker belongs to the statement after it,
    so a statement without a marker leaves the markers of the others where
    they are. Where several markers come before one statement, as when a
    statement above it was commented out, the last one counts; a marker after
    the last statement, or one that does not parse, marks nothing. The
    marker's ``-- before-retry:`` line follows it in the same run of comment
    lines.
    """
    return [
        _statement_operation(statement.comment_blocks)
        for statement in extract_executable_statements_with_comments(sql)
    ]


def _statement_operation(comment_blocks: list[list[str]]) -> MigrationOperationSummary | None:
    for block in reversed(comment_blocks):
        at = next(
            (i for i in range(len(block) - 1, -1, -1) if block[i].startswith("-- operation:")),
            None,
        )
        if at is None:
            continue
        before_retry: str | None = None
        line = next((x for x in block[at + 1 :] if x.startswith(_BEFORE_RETRY_PREFIX)), None)
        if line is not None:
            value = _strip_trailing_semicolon(js_trim(line[len(_BEFORE_RETRY_PREFIX) :]))
            before_retry = value or None
        return _parse_operation_line(_OPERATION_PREFIX.sub("", block[at]), before_retry)
    return None


@dataclass(frozen=True, slots=True)
class NonSelectBarrier:
    # 0-based position among the statements.
    index: int
    statement: str
    # The ``-- operation:`` marker text after the prefix.
    summary: str


def find_non_select_barriers(
    statements: Sequence[str], operations: Sequence[MigrationOperationSummary | None]
) -> list[NonSelectBarrier]:
    """The statements marked ``mode=barrier`` that are not a SELECT (#634);
    ``operations`` has the marker of each statement, as
    ``extract_statement_operations`` returns them.

    The barrier read runs its statement as a query, once and then every
    second, and nothing waits for a change it makes to reach the other
    replicas, so migrate refuses any other statement there.
    """
    found: list[NonSelectBarrier] = []
    for index, statement in enumerate(statements):
        operation = operations[index] if index < len(operations) else None
        if operation is None or operation.mode != "barrier" or is_select_statement(statement):
            continue
        found.append(NonSelectBarrier(index=index, statement=statement, summary=operation.summary))
    return found


def is_select_statement(statement: str) -> bool:
    """A SELECT, possibly in parentheses, a ``WITH ... SELECT`` or a FROM-first
    ``FROM ... SELECT``.

    ClickHouse also reads ``WITH ... INSERT INTO``, and runs the statements
    joined by ``PARALLEL WITH`` even when it then rejects a SELECT among them,
    so an ``INSERT INTO`` or a ``PARALLEL WITH`` outside a subquery makes it
    something else. A column or alias named ``parallel`` followed by a WITH
    modifier (``GROUP BY parallel WITH TOTALS``) there has to be quoted.
    """
    tokens = [token for token in tokenize_sql(statement) if not is_trivia(token)]
    start = 0
    while start < len(tokens) and _is_punctuation(tokens[start], "("):
        start += 1
    first = _keyword(tokens[start]) if start < len(tokens) else None
    if first not in ("SELECT", "WITH", "FROM"):
        return False
    depth = 0
    for index, token in enumerate(tokens):
        if _is_punctuation(token, "("):
            depth += 1
        elif _is_punctuation(token, ")"):
            depth -= 1
        elif depth <= start and _is_other_statement_keyword(
            token, tokens[index + 1] if index + 1 < len(tokens) else None
        ):
            return False
    return True


def rejection_runs_nothing(statement: str) -> bool:
    """Whether an ``ExceptionBeforeStart`` of the statement shows it applied nothing (#767).

    Only a SELECT and an INSERT build their whole pipeline first: other
    statements can apply effects before that, such as an ALTER's mutation,
    which keeps running when the statement waiting for it is killed, or a
    mutation that applied to some partitions before one failed. Anything not
    certainly a SELECT or an INSERT (``INSERT INTO ...``, ``WITH ... INSERT
    INTO``) counts as one that may have applied effects; ``PARALLEL WITH``
    runs several statements.
    """
    if is_select_statement(statement):
        return True
    tokens = [token for token in tokenize_sql(statement) if not is_trivia(token)]

    def word(index: int) -> str | None:
        return _keyword(tokens[index]) if index < len(tokens) else None

    first = word(0)
    insert = first == "INSERT" and word(1) == "INTO"
    depth = 0
    for index, token in enumerate(tokens):
        if _is_punctuation(token, "("):
            depth += 1
        elif _is_punctuation(token, ")"):
            depth -= 1
        elif depth == 0:
            pair = (word(index), word(index + 1))
            if pair == ("PARALLEL", "WITH"):
                return False
            if first == "WITH" and pair == ("INSERT", "INTO"):
                insert = True
    return insert


def _is_other_statement_keyword(token: SQLToken, following: SQLToken | None) -> bool:
    pair = (_keyword(token), _keyword(following) if following is not None else None)
    return pair in (("INSERT", "INTO"), ("PARALLEL", "WITH"))


def _is_punctuation(token: SQLToken, text: str) -> bool:
    return token.kind == "punctuation" and token.text == text


def _keyword(token: SQLToken) -> str | None:
    return token.text.upper() if token.kind == "identifier" else None


def _describe_destructive_operation(
    type_: str, *, recreate: bool = False
) -> _OperationDetail:
    if type_ == "drop_table" and recreate:
        return _OperationDetail(
            warning_code="table_recreate_data_loss",
            reason=(
                "A change to engine, ORDER BY, PRIMARY KEY, PARTITION BY, or "
                "UNIQUE KEY can only be applied by dropping and recreating "
                "this table."
            ),
            impact=(
                "ALL ROWS are permanently deleted — the table is recreated "
                "empty and existing data is NOT copied over."
            ),
            recommendation=(
                "Back up the data first, or migrate via a temporary table "
                "(rename, INSERT ... SELECT, then drop) before approving."
            ),
        )
    if type_ == "drop_table":
        return _OperationDetail(
            warning_code="drop_table_data_loss",
            reason=(
                "Dropping a table removes table data and metadata from the "
                "target database."
            ),
            impact=(
                "Queries that depend on this table will fail until it is "
                "recreated and repopulated."
            ),
            recommendation="Verify backups and downstream dependencies before approving.",
        )
    if type_ == "alter_table_drop_column":
        return _OperationDetail(
            warning_code="drop_column_irreversible",
            reason=(
                "Dropping a column permanently removes stored values for that column."
            ),
            impact=(
                "Applications or analytics depending on the column will break "
                "or return incomplete data."
            ),
            recommendation="Confirm the column is deprecated and no readers still require it.",
        )
    if type_ in {"drop_view", "drop_materialized_view"}:
        return _OperationDetail(
            warning_code="drop_view_dependency_break",
            reason=(
                "Dropping a view removes a query interface used by clients and pipelines."
            ),
            impact=(
                "Dependent workloads may fail until compatible replacements are in place."
            ),
            recommendation="Confirm replacement view rollout and dependency readiness.",
        )
    if type_ == "drop_dictionary":
        return _OperationDetail(
            warning_code="drop_dictionary_dependency_break",
            reason=(
                "Dropping a dictionary removes a lookup source used by "
                "dictGet() calls and joins."
            ),
            impact=(
                "Queries and materialized views that call dictGet() against "
                "this dictionary will fail."
            ),
            recommendation=(
                "Confirm no queries or views still reference this dictionary "
                "before approving."
            ),
        )
    return _OperationDetail(
        warning_code="destructive_operation_review_required",
        reason="This operation is marked destructive by planner risk classification.",
        impact="Execution may cause irreversible schema or data changes.",
        recommendation="Review SQL and dependency impact before approving.",
    )


# ClickHouse also quotes with U+2018/U+2019 (a string) and U+201C/U+201D (a
# name), which the lexer does not know: it can read an ASCII quote or comment
# opener inside one as live and so hide real SQL. Where one of these characters
# appears outside an ASCII string, the raw text is matched too.
_UNICODE_QUOTE = re.compile("[\u2018\u2019\u201c\u201d]")


def _classify_destructive_statement(statement: str) -> str | None:
    code = _code_text(statement)
    texts = [code, statement] if _UNICODE_QUOTE.search(code) else [code]
    for type_, pattern in _DESTRUCTIVE_SQL_RULES:
        if any(pattern.search(text) for text in texts):
            return type_
    return None


def _code_text(statement: str) -> str:
    """The statement as ClickHouse reads it: each comment becomes one space.

    A comment separates tokens (``DROP/**/TABLE`` is ``DROP TABLE``). Every
    string literal and quoted name becomes ``''``, so the text inside one is
    not read as a keyword.
    """
    parts: list[str] = []
    for token in tokenize_sql(statement):
        if is_trivia(token):
            parts.append(" ")
        elif token.kind in {"string", "quoted_identifier"}:
            parts.append("''")
        else:
            parts.append(token.text)
    return "".join(parts)


_OBJECT_KEYWORDS = frozenset({"TABLE", "VIEW", "DATABASE", "DICTIONARY"})


def _object_names(statement: str) -> str:
    """The objects a destructive statement names, unquoted.

    ``db.name``, or ``db.a, db.b`` for ``DROP TABLE db.a, db.b`` and for
    statements joined by PARALLEL WITH. A table ``db.name`` without its
    database keeps its quotes (#936).
    """
    tokens = [token for token in tokenize_sql(statement) if not is_trivia(token)]
    return ", ".join(_object_name(part) or "unknown" for part in _parallel_statements(tokens))


def _object_name(tokens: Sequence[SQLToken], *, for_marker: bool = False) -> str | None:
    return _name_after(tokens, lambda word, _: word in _OBJECT_KEYWORDS, for_marker=for_marker)


def _parallel_statements(tokens: Sequence[SQLToken]) -> list[Sequence[SQLToken]]:
    """The tokens of each statement that PARALLEL WITH joins."""
    words = [_keyword(token) for token in tokens]
    joins = [i for i in range(len(words)) if words[i : i + 2] == ["PARALLEL", "WITH"]]
    return [tokens[a:b] for a, b in zip([0, *joins], [*joins, None], strict=True)]


def _name_after(
    tokens: Sequence[SQLToken],
    matches: Callable[[str | None, str | None], bool],
    *,
    for_marker: bool = False,
) -> str | None:
    """The dotted name, or comma-separated names, after the first keyword ``matches``
    accepts and an optional IF EXISTS.

    A marker key separates database and table with a dot, so no key names a
    table written alone with a dot in its name (``for_marker``). ClickHouse
    itself joins the parts of a column name with dots.
    """
    words = [_keyword(token) for token in tokens]
    pairs = zip(words, [None, *words], strict=False)
    at = next((i for i, pair in enumerate(pairs) if matches(*pair)), None)
    if at is None:
        return None
    i = at + (3 if words[at + 1 : at + 3] == ["IF", "EXISTS"] else 1)
    names: list[str] = []
    name = ""
    while True:
        part = identifier_name(tokens[i]) if i < len(tokens) else None
        if part is None:
            return ", ".join([*names, "unknown"]) if names else None
        name += part
        after = tokens[i + 1] if i + 1 < len(tokens) else None
        i += 2
        if after is not None and _is_punctuation(after, "."):
            name += "."
            continue
        dotted_alone = part == name and "." in part and words[at] not in {"DATABASE", "COLUMN"}
        if dotted_alone and for_marker:
            return None
        names.append(quote_identifier(name) if dotted_alone else name)
        if after is None or not _is_punctuation(after, ","):
            return ", ".join(names)
        name = ""


_PLANNER_RISKS = frozenset({"safe", "caution", "danger"})
# A list (`DROP TABLE a, b`), several ALTER actions or joined statements.
_SEVERAL_OBJECTS = re.compile(js_regex(r",|\bPARALLEL\s+WITH\b"), re.IGNORECASE)


def _describes_statement(
    marker: MigrationOperationSummary, type_: str | None, statement: str
) -> bool:
    """Whether a marker describes the statement it is paired with (#888).

    The marker of a commented-out statement, or one moved after its own, is
    paired with the next statement. ``type_`` is what the SQL itself does;
    where the scan finds nothing destructive, the marker stands, so a danger
    marker still blocks. A marker names one object, so it does not describe a
    statement that names several, or whose quotes the lexer cannot read, nor
    does one with a mistyped risk describe any (#929).
    """
    if type_ is None:
        return True
    # The planner drops a materialized view with DROP TABLE; DROP VIEW does it too.
    drops_view = marker.type == "drop_materialized_view" and type_ in {"drop_table", "drop_view"}
    if marker.type != type_ and not drops_view:
        return False
    if marker.risk not in _PLANNER_RISKS:
        return False
    code = _code_text(statement)
    if _SEVERAL_OBJECTS.search(code) or _UNICODE_QUOTE.search(code):
        return False
    tokens = [token for token in tokenize_sql(statement) if not is_trivia(token)]
    key = marker.key[marker.key.find(":") + 1 :]
    object_ = _object_name(tokens, for_marker=True)
    if type_ != "alter_table_drop_column":
        return key == object_
    column = _name_after(tokens, lambda word, previous: (previous, word) == ("DROP", "COLUMN"))
    return object_ is not None and key == f"{object_}:column:{column}"


def collect_destructive_operations(migration: str, sql: str) -> list[DestructiveOperationMarker]:
    """The destructive statements of a migration, each once and in order.

    A statement's own planner marker decides, so a generated
    materialized-view recreate is not listed; any other statement, such as a
    hand-written one, is read from its SQL and listed under its own name.
    """
    statements: list[tuple[str, str | None, MigrationOperationSummary | None]] = []
    for statement, marker in zip(
        extract_executable_statements(sql), extract_statement_operations(sql), strict=True
    ):
        type_ = _classify_destructive_statement(statement)
        own = marker is not None and _describes_statement(marker, type_, statement)
        statements.append((statement, type_, marker if own else None))
    # A drop_table whose key is ALSO re-created in the same migration gets the
    # louder ``table_recreate_data_loss`` warning (#23).
    created_table_keys = {
        marker.key
        for _, _, marker in statements
        if marker is not None and marker.type == "create_table"
    }

    operations: list[DestructiveOperationMarker] = []
    for statement, sql_type, marker in statements:
        if marker is not None:
            if not marker.risk.startswith("danger"):
                continue
            recreate = marker.type == "drop_table" and marker.key in created_table_keys
            detail = _describe_destructive_operation(marker.type, recreate=recreate)
            type_, key, risk, summary = marker.type, marker.key, marker.risk, marker.summary
        elif sql_type is not None:
            detail = _describe_destructive_operation(sql_type)
            preview = (
                statement
                if len(statement) <= _PREVIEW_MAX_LEN
                else f"{statement[:_PREVIEW_TRUNCATE_LEN]}..."
            )
            type_, key, risk = sql_type, _object_names(statement), "danger"
            summary = f"unmarked destructive SQL: {preview}"
        else:
            continue
        operations.append(
            DestructiveOperationMarker(
                migration=migration,
                type=type_,
                key=key,
                risk=risk,
                warning_code=detail.warning_code,
                reason=detail.reason,
                impact=detail.impact,
                recommendation=detail.recommendation,
                summary=summary,
            )
        )
    return operations
