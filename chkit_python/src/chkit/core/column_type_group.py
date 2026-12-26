"""Put a type change and the expressions that read it into one ALTER (TS column-type-group)."""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Literal

from chkit.core.column_default import render_default
from chkit.core.column_order import _statement_object_ids
from chkit.core.column_reads import (
    _EXPRESSION_KEYWORDS,
    _LITERAL_WORDS,
    _SPECIAL_ARGUMENT_FUNCTIONS,
    _column_default_reads,
    _column_object_id,
    _longest_column_prefix,
    _not_column_names,
)
from chkit.core.column_shape import _normalized_column
from chkit.core.identifier import quote_identifier, render_qualified_name
from chkit.core.model import (
    ColumnDefinition,
    MigrationOperation,
    SchemaDefinition,
    SQLExpression,
    TableDefinition,
)
from chkit.core.sql import (
    column_type_fingerprint,
    render_alter_add_column,
    render_alter_modify_column,
    render_alter_remove_column_expression,
    render_column_type,
)
from chkit.core.sql_lexer import SQLToken, identifier_name, is_trivia, tokenize_sql
from chkit.core.table_settings import _string_literal

_NO_DEFAULT_VALUE = re.compile(r"^Nested\b|\bAggregateFunction\b")
_NULLABLE = re.compile(r"(LowCardinality\()?Nullable\(")
_REMOVE_EXPRESSION = re.compile(r" REMOVE (DEFAULT|MATERIALIZED);\Z")
_SCALAR_TYPE = re.compile(
    r"(LowCardinality\()?(Nullable\()?(String|Bool|U?Int[0-9]+|Float[0-9]+|Date(32)?"
    r"|DateTime(\('[^']*'\))?|UUID|IPv[46])\)*\Z"
)
_STRING_TYPE = re.compile(r"(LowCardinality\()?(Nullable\()?String\b")
_MAP_TYPE = re.compile(r"(SimpleAggregateFunction\(\w+, *)?Map\(")
_NUMBER_OR_TIME_TYPE = re.compile(
    r"(LowCardinality\()?(Nullable\()?(Bool|U?Int(8|16|32|64)|Float[0-9]+|Date(32|Time|Time64)?"
    r"|Decimal)\b"
)
_DATETIME64_OR_DECIMAL = re.compile(r"(Nullable\()?(DateTime64|Decimal)\b")
# The types whose parts getSubcolumn() reads as `a.b` does.
_SUBCOLUMN_TYPE = re.compile(r"(Array|Dynamic|JSON|Map|Nested|Nullable|Tuple|Variant)\b")
_UNIT_PREFIX = re.compile(r"([0-9]+|end)\Z", re.IGNORECASE)


@dataclass(frozen=True, slots=True)
class _TypeChangeTable:
    definition: TableDefinition
    # The columns whose type changes.
    types: list[str]
    columns: Mapping[str, ColumnDefinition]
    old_columns: Mapping[str, ColumnDefinition]
    reads: Mapping[str, set[str]]
    old_reads: Mapping[str, set[str]]


@dataclass(frozen=True, slots=True)
class _Statement:
    op: MigrationOperation
    id: str
    # ``set`` is a MODIFY of the whole definition, ``remove`` takes the expression
    # away before it, and ``clause`` removes its codec or changes its comment.
    kind: Literal["add", "drop", "set", "remove", "clause", "other"]


@dataclass(slots=True)
class _Run:
    first: int
    last: int
    conflict: bool = False


def group_type_changes(
    operations: Sequence[MigrationOperation],
    *,
    previous: Sequence[SchemaDefinition],
    next_: Sequence[SchemaDefinition],
) -> list[MigrationOperation]:
    """Merge the statements from a column's type change to a changed expression
    that reads it into one ALTER, where no order of the two may work (#927).

    The old expression may reject the new type, and the new expression the old
    type. The statements already ran one after the other, so a merge skips
    states of the table and, but for a DROP or an ADD that has to go first,
    adds none.

    The other statements stay after it, for their risk and propagation wait.
    They set the exact expressions, and each can run again if it could before.
    """
    result = list(operations)
    old_tables = {
        (definition.database, definition.name): definition
        for definition in previous
        if isinstance(definition, TableDefinition)
    }
    tables: list[_TypeChangeTable] = []
    for definition in next_:
        old = old_tables.get((definition.database, definition.name))
        if not isinstance(definition, TableDefinition) or old is None:
            continue
        columns, old_columns = _columns_by_id(definition), _columns_by_id(old)
        types = [
            id_
            for id_, column in columns.items()
            if id_ in old_columns
            and column_type_fingerprint(old_columns[id_]) != column_type_fingerprint(column)
        ]
        if types:
            reads, old_reads = (
                _column_default_reads([side], column_key_of=_column_object_id)
                for side in (definition, old)
            )
            tables.append(
                _TypeChangeTable(definition, types, columns, old_columns, reads, old_reads)
            )
    if not tables:
        return result
    ids = _statement_object_ids(operations, previous, next_, [])
    for table in tables:
        name = render_qualified_name(table.definition.database, table.definition.name)
        alter = f"ALTER TABLE {name} "
        if any(
            op.type == "alter_table_rename_column" and op.sql.startswith(alter)
            for op in operations
        ):
            continue
        statements = [
            _table_statement(op, id_, table) for op, id_ in zip(operations, ids, strict=True)
        ]
        for run in _conflicting_runs(statements, table):
            span = slice(run.first, run.last + 1)
            result[span] = _merge_statements(statements[span], table, alter)
    return result


def _columns_by_id(definition: TableDefinition) -> dict[str, ColumnDefinition]:
    return {
        _column_object_id(definition.database, definition.name, column.name): column
        for column in definition.columns
    }


def _table_statement(op: MigrationOperation, id_: str, table: _TypeChangeTable) -> _Statement:
    column = table.columns.get(id_)
    kind: Literal["add", "drop", "set", "remove", "clause", "other"] = "other"
    if op.type == "alter_table_drop_column" and id_ in table.old_columns:
        kind = "drop"
    elif column is None:
        pass
    elif op.type == "alter_table_add_column":
        # Not the ADD that also extends the sorting key.
        if op.sql == render_alter_add_column(table.definition, column):
            kind = "add"
    elif op.type == "alter_table_modify_column":
        if op.sql == render_alter_modify_column(table.definition, column):
            kind = "set"
        else:
            kind = "remove" if _REMOVE_EXPRESSION.search(op.sql) else "clause"
    return _Statement(op, id_, kind)


def _conflicting_runs(statements: Sequence[_Statement], table: _TypeChangeTable) -> list[_Run]:
    """The runs of statements in which an old or a new expression may meet a type
    it doesn't take."""
    sets = {item.id: index for index, item in enumerate(statements) if item.kind == "set"}
    removals = {item.id: index for index, item in enumerate(statements) if item.kind == "remove"}
    # A removed expression stays with its column's type change.
    spans = [_Run(index, sets.get(id_, index)) for id_, index in removals.items()]
    for id_, index in {**sets, **removals}.items():
        column, old = table.columns.get(id_), table.old_columns.get(id_)
        if column is None or old is None:
            continue
        if _normalized_column(old).get("default") == _normalized_column(column).get("default"):
            continue
        for type_ in table.types:
            change = sets.get(type_)
            if change is None:
                continue
            before = type_ in table.old_reads.get(id_, ())
            after = type_ in table.reads.get(id_, ())
            if (before and (after or change < index)) or (after and index < change):
                spans.append(_Run(min(index, change), max(index, change), conflict=True))
    runs: list[_Run] = []
    for span in sorted(spans, key=lambda span: span.first):
        if runs and span.first <= runs[-1].last:
            runs[-1].last = max(runs[-1].last, span.last)
            runs[-1].conflict = runs[-1].conflict or span.conflict
        else:
            runs.append(span)
    return [run for run in runs if run.conflict]


def _merge_statements(  # noqa: PLR0911, PLR0912, PLR0915
    run: Sequence[_Statement], table: _TypeChangeTable, alter: str
) -> list[MigrationOperation]:
    """The statements with the run's changes in one ALTER, or unchanged when they can't be."""
    definition, reads, old_reads = table.definition, table.reads, table.old_reads
    unchanged = [item.op for item in run]
    removed = {item.id for item in run if item.kind == "remove"}
    # ClickHouse checks a reader against the old type of a column without an expression,
    # and 26.8 to 26.10 of any column. It also puts a constant expression into the reader,
    # where its value can fail.
    casts = {
        item.id
        for item in run
        if (column := table.columns.get(item.id)) is not None
        and (
            (item.kind == "set" and item.id in table.types)
            or (
                not reads.get(item.id)
                and item.id not in removed
                and (
                    item.kind == "add"
                    or (
                        item.kind == "set"
                        and (column.default is not None or column.default_kind == "EPHEMERAL")
                    )
                )
            )
        )
    }
    # An ADD that no merged expression reads can stay where it is.
    needed: set[str] = set()
    for item in reversed(run):
        if item.kind != "add" or item.id in needed:
            needed |= reads.get(item.id, set())
    commands: list[str] = []
    front: list[MigrationOperation] = []
    rest: list[MigrationOperation] = []
    merged: list[str] = []
    carrier: int | None = None
    for item in run:
        op, id_ = item.op, item.id
        column, old = table.columns.get(id_), table.old_columns.get(id_)
        # A codec has to go before the type it may not take.
        if item.kind == "clause":
            front.append(op)
            continue
        if item.kind == "drop" and old is not None:
            # ClickHouse refuses to drop a column in the ALTER that changes its last reader.
            if not any(id_ in old_reads.get(other, ()) for other in merged):
                front.append(op)
                continue
            if any(other.id in old_reads.get(id_, ()) for other in run):
                unread = _with_implicit_default(old)
                if unread is None:
                    return unchanged
                sql = render_alter_modify_column(definition, unread)
                commands.append(
                    sql.replace(" MODIFY COLUMN ", " MODIFY COLUMN IF EXISTS ", 1)
                )
        elif column is None or item.kind == "other":
            return unchanged
        elif item.kind == "remove":
            implicit = _with_implicit_default(column.model_copy(update={"default_kind": "DEFAULT"}))
            if implicit is None:
                return unchanged
            commands.append(render_alter_modify_column(definition, implicit))
            sql = render_alter_remove_column_expression(definition, column, implicit) or op.sql
            rest.append(op.model_copy(update={"sql": sql}))
            merged.append(id_)
            continue
        elif item.kind != "add" or id_ in needed:
            read = [other for other in table.columns if other in reads.get(id_, ())]
            cast = column
            if any(
                other in casts
                and _may_refuse_cast(table.old_columns.get(other), table.columns[other])
                for other in read
            ):
                return unchanged
            if not casts.isdisjoint(read):
                with_casts = _with_casts(column, read, table.columns, casts)
                if with_casts is None:
                    return unchanged
                cast = with_casts
            if item.kind == "add":
                # ClickHouse converts a NULL to the default, which can't read a column
                # that the same ALTER adds.
                if any(
                    id_ in reads.get(other.id, ())
                    and _loses_null(table.old_columns.get(other.id), table.columns.get(other.id))
                    for other in run
                ):
                    if any(other in reads.get(id_, ()) for other in merged):
                        return unchanged
                    front.append(op)
                    casts.discard(id_)
                    continue
                # ClickHouse skips the ADD of `k` while `k.x` exists, and drops `k.x` with `k`.
                dropped = [
                    table.old_columns[other].name for other in merged if other not in table.columns
                ]
                if any(
                    name.startswith(f"{column.name}.") or column.name.startswith(f"{name}.")
                    for name in dropped
                ):
                    return unchanged
                commands.append(render_alter_add_column(definition, cast))
                if cast is not column:
                    exact = render_alter_modify_column(definition, column).removeprefix(alter)
                    rest.append(op.model_copy(update={"sql": f"{op.sql[:-1]}, {exact}"}))
                    merged.append(id_)
                    continue
            else:
                if id_ not in removed:
                    commands.append(render_alter_modify_column(definition, cast))
                if cast is column and carrier is None:
                    carrier = len(rest)
        rest.append(op)
        merged.append(id_)
    if carrier is None:
        # Every statement needs a cast. An ADD that reads nothing can run first, and its
        # readers then need none.
        adds = [item for item in run if item.kind == "add" and not reads.get(item.id)]
        if not adds or any(item.kind == "drop" for item in run):
            return unchanged
        others = _merge_statements([item for item in run if item not in adds], table, alter)
        if all(op in unchanged for op in others):
            return unchanged
        return [*(item.op for item in adds), *others]
    changes = ", ".join(sql.removeprefix(alter)[:-1] for sql in commands)
    carried = rest.pop(carrier).model_copy(update={"sql": f"{alter}{changes};"})
    return [*front, carried, *rest]


def _may_refuse_cast(old: ColumnDefinition | None, column: ColumnDefinition) -> bool:
    """ClickHouse can change a column it doesn't store to a type the old one can't be cast to.

    Every type has a cast to a scalar, a string to all but a Map, and a number or a time
    to DateTime64 and Decimal.
    """
    if old is None or column_type_fingerprint(old) == column_type_fingerprint(column):
        return False
    if not any(other.default_kind in ("ALIAS", "EPHEMERAL") for other in (old, column)):
        return False
    from_, to = render_column_type(old), render_column_type(column)
    return not (
        _SCALAR_TYPE.match(to)
        or (_STRING_TYPE.match(from_) and not _MAP_TYPE.match(to))
        or (_NUMBER_OR_TIME_TYPE.match(from_) and _DATETIME64_OR_DECIMAL.match(to))
    )


def _loses_null(old: ColumnDefinition | None, column: ColumnDefinition | None) -> bool:
    return (
        old is not None
        and column is not None
        and _NULLABLE.match(render_column_type(old)) is not None
        and _NULLABLE.match(render_column_type(column)) is None
    )


def _with_implicit_default(column: ColumnDefinition) -> ColumnDefinition | None:
    """None for a type without a default value in some releases."""
    type_ = render_column_type(column)
    if _NO_DEFAULT_VALUE.search(type_):
        return None
    expression = f"materialize(defaultValueOfTypeName({_string_literal(type_)}))"
    return column.model_copy(update={"default": SQLExpression(expression=expression)})


def _is_keyword(token: SQLToken) -> bool:
    return token.kind == "identifier" and token.text.lower() in _EXPRESSION_KEYWORDS


def _is_column_read(tokens: Sequence[SQLToken], start: int, end: int, names: set[str]) -> bool:
    """Whether the name can only be a column, so a cast can take its place."""
    if _is_keyword(tokens[start]) or (end + 1 < len(tokens) and tokens[end + 1].kind == "string"):
        return False
    if start == 0:
        return True
    before = tokens[start - 1]
    caller = tokens[start - 2].text.lower() if start > 1 else ""
    if before.text == "(" and caller in _SPECIAL_ARGUMENT_FUNCTIONS:
        return False
    if before.kind == "punctuation":
        return before.text not in (")", "]", "}")
    return _is_keyword(before) and before.text not in names


def _is_index(tokens: Sequence[SQLToken], i: int) -> bool:
    """Whether an index such as `.1` is at ``i``.

    It stays after the cast: a named tuple has no subcolumn `1`.
    """
    return i + 1 < len(tokens) and tokens[i].text == "." and tokens[i + 1].kind == "number"


def _ends_after_indexes(tokens: Sequence[SQLToken], i: int) -> bool:
    """Whether no further name and no `[]` follows the indexes at ``i``."""
    while _is_index(tokens, i):
        i += 2
    rest = [token.text for token in tokens[i : i + 2]]
    return rest[:1] != ["."] and rest != ["[", "]"]


def _with_casts(  # noqa: PLR0912
    column: ColumnDefinition,
    read: Sequence[str],
    columns: Mapping[str, ColumnDefinition],
    casts: set[str],
) -> ColumnDefinition | None:
    """Cast the reads of changed columns to their new types and keep the rest of the expression.

    None when a name may be an alias, a keyword or a unit instead, or for a part of a
    column that is more than names and then indexes, such as the `a.b[]`, `a.b.:UInt64`
    and `a.^b` of a JSON column.
    """
    expression = "" if column.default is None else render_default(column.default)
    names = {columns[id_].name for id_ in read}
    types = {columns[id_].name: render_column_type(columns[id_]) for id_ in read if id_ in casts}
    tokens = [token for token in tokenize_sql(expression) if not is_trivia(token)]
    skipped = _not_column_names(tokens)
    path: list[str] = []
    start = copied = 0
    result = ""
    for i, token in enumerate(tokens):
        if token.text == ".":
            continue
        name = identifier_name(token)
        before = tokens[i - 1].text if i > 0 else ""
        if name in types and i not in skipped and before.upper() == "AS":
            return None
        if before == ".":
            # A part of another expression, as in `f(x).a`, or of what an index gives.
            if token.kind == "number":
                path = []
            if not path:
                continue
            path.append(name or "")
        else:
            path, start = [] if name is None else [name], i
        after = tokens[i + 1].text if i + 1 < len(tokens) else ""
        if not path or start in skipped or i in skipped or (len(path) == 1 and after == "("):
            continue
        if after == "." and not _is_index(tokens, i + 1):
            continue
        prefix = _longest_column_prefix(path, names)
        if prefix is None and len(path) > 1:
            return None
        # A bare `true` is the literal, whatever the columns.
        literal = token.kind == "identifier" and token.text.lower() in _LITERAL_WORDS
        if prefix not in types or (literal and len(path) == 1):
            continue
        subcolumn = ".".join(path)[len(prefix) + 1 :]
        # The unit in `INTERVAL 1 hour` or `INTERVAL CASE … END hour`.
        if not subcolumn and start > 0 and _UNIT_PREFIX.match(tokens[start - 1].text):
            continue
        part = subcolumn != "" or _is_index(tokens, i + 1)
        if (
            "" in path
            or not _ends_after_indexes(tokens, i + 1)
            or (part and not _SUBCOLUMN_TYPE.match(types[prefix]))
            or not _is_column_read(tokens, start, i, names)
        ):
            return None
        cast = f"CAST({quote_identifier(prefix)}, {_string_literal(types[prefix])})"
        cast = f"materialize({cast})"
        if subcolumn:
            cast = f"getSubcolumn({cast}, {_string_literal(subcolumn)})"
        result += expression[copied : tokens[start].start] + cast
        copied = token.end
    if copied == 0:
        return column
    default = SQLExpression(expression=result + expression[copied:])
    return column.model_copy(update={"default": default})
