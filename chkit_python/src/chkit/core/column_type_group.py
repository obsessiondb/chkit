"""Set changed expressions in the ALTER that changes the type they read (TS column-type-group)."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from itertools import pairwise

from chkit.core.column_default import parse_column_default, render_default
from chkit.core.column_reads import (
    _cast_column_reads,
    _column_object_id,
    _object_table,
    _ttl_object_id,
)
from chkit.core.column_shape import _normalized_column
from chkit.core.cutover import _is_nullable_type
from chkit.core.model import (
    ColumnDefinition,
    MigrationOperation,
    SchemaDefinition,
    TableDefinition,
)
from chkit.core.object_dependencies import order_by_dependencies
from chkit.core.sql import render_alter_modify_column, render_column_type

_Reads = Mapping[str, set[str]]


def _group_type_changes(
    order: Sequence[int],
    statements: list[MigrationOperation],
    ids: Sequence[str],
    *,
    required: Sequence[Sequence[int]],
    slot_runs: Sequence[int],
    previous: Sequence[SchemaDefinition],
    next_: Sequence[SchemaDefinition],
    changed: Sequence[Sequence[str]],
    reads: _Reads,
    old_reads: _Reads,
    ttl_reads: tuple[_Reads, _Reads],
    closes_cycle: Callable[[Sequence[int], Mapping[int, Sequence[str]]], bool],
) -> list[int]:
    """Set the changed expressions that read a column X in the ALTER that changes the type
    of X, where the order alone may not fit (#927, TS ``groupTypeChanges``).

    The old expression may reject the new type and the new expression the old
    type, and nothing here can tell. One ALTER replaces both at once, so inserts
    never see a missing default. ClickHouse 26.3 checks its new expressions
    against the new type of a column that the ALTER gives an expression, and
    against the old type of any other. They read the latter through a cast to
    the new type: the cast the type change itself needs, and no change once it
    ran. The column's own MODIFY then runs after every type change it reads and
    sets the expression as declared.

    An expression whose reads are not certain (``_cast_column_reads``) stays out.
    A table keeps its ``order`` when the group would break a prerequisite, close
    a default cycle, reorder ADDs and DROPs, move past another operation, or put
    any other reader on the other side of a type change.

    ``statements`` are in key order, and a type change that takes other columns
    gets its new SQL there. ``required`` holds the statements that must run
    before each one, without the type-change order, ``slot_runs`` the run of
    each statement slot between the other operations, and ``changed`` the ids of
    the columns whose type changes, per table.
    """
    result = list(order)
    tables = _tables_by_id(next_)
    old_tables = _tables_by_id(previous)
    slots: dict[str, list[int]] = {}
    for slot, index in enumerate(order):
        slots.setdefault(_object_table(ids[index]), []).append(slot)
    all_reads = {**reads, **ttl_reads[0]}
    all_old_reads = {**old_reads, **ttl_reads[1]}
    for columns in changed:
        if not columns:
            continue
        table = _object_table(columns[0])
        if table in tables and table in old_tables:
            _group_table(
                result,
                statements,
                ids,
                slots=slots.get(table, []),
                changed=columns,
                definition=tables[table],
                old_definition=old_tables[table],
                required=required,
                slot_runs=slot_runs,
                reads=all_reads,
                old_reads=all_old_reads,
                closes_cycle=closes_cycle,
            )
    return result


def _tables_by_id(definitions: Sequence[SchemaDefinition]) -> dict[str, TableDefinition]:
    return {
        _object_table(_column_object_id(definition.database, definition.name, "")): definition
        for definition in definitions
        if isinstance(definition, TableDefinition)
    }


def _group_table(  # noqa: PLR0912, PLR0915 — mirrors TS groupTable
    order: list[int],
    statements: list[MigrationOperation],
    ids: Sequence[str],
    *,
    slots: Sequence[int],
    changed: Sequence[str],
    definition: TableDefinition,
    old_definition: TableDefinition,
    required: Sequence[Sequence[int]],
    slot_runs: Sequence[int],
    reads: _Reads,
    old_reads: _Reads,
    closes_cycle: Callable[[Sequence[int], Mapping[int, Sequence[str]]], bool],
) -> None:
    own = [order[slot] for slot in slots]
    at = {index: position for position, index in enumerate(own)}

    def by_id(table: TableDefinition) -> dict[str, ColumnDefinition]:
        return {
            _column_object_id(definition.database, definition.name, column.name): column
            for column in table.columns
        }

    columns = by_id(definition)
    old_columns = by_id(old_definition)
    # Each column's MODIFY of its whole definition, the last of its statements.
    modifies = {
        ids[index]: index
        for index in own
        if ids[index] in columns
        and statements[index].sql == render_alter_modify_column(definition, columns[ids[index]])
    }
    types = {id_: columns[id_] for id_ in changed if id_ in modifies}

    def types_read(id_: str) -> list[str]:
        found = old_reads.get(id_, set()) | reads.get(id_, set())
        return sorted(read for read in found if read in types)

    # Column -> the type change whose ALTER also sets it.
    group_of: dict[str, int] = {}

    def type_change(id_: str) -> int:
        return group_of.get(id_, modifies[id_])

    def default_changes(id_: str) -> bool:
        old, new = _normalized_column(old_columns[id_]), _normalized_column(columns[id_])
        return bool(old["default"] != new["default"])

    def unordered(id_: str, index: int, read: str) -> bool:
        before = read in old_reads.get(id_, ())
        if before and read in reads.get(id_, ()):
            return default_changes(id_)
        change = at[type_change(read)]
        return change < at[index] if before else at[index] < change

    add_or_drop = ("alter_table_add_column", "alter_table_drop_column")
    adds_and_drops = [index for index in own if statements[index].type in add_or_drop]
    previous_add_or_drop = {second: first for first, second in pairwise(adds_and_drops)}

    def needs_later_add(index: int, change: int) -> bool:
        """Whether ``index`` needs an ADD that itself reads a type this ``change`` sets, so it
        can't join that ALTER."""
        seen = {index}
        pending = [index]
        while pending:
            statement = pending.pop()
            if statements[statement].type == "alter_table_add_column" and any(
                type_change(type_) == change and at[modifies[type_]] < at[statement]
                for type_ in types_read(ids[statement])
            ):
                return True
            before_it = [*required[statement]]
            if statement in previous_add_or_drop:
                before_it.append(previous_add_or_drop[statement])
            added = [other for other in before_it if other not in seen]
            seen.update(added)
            pending.extend(added)
        return False

    def castable(id_: str) -> bool:
        """Whether a cast reads what the type change stores.

        A default gets in the way: ClickHouse evaluates the cast on a constant one (an
        EPHEMERAL column always has one), and omitted values or NULL become the new one.
        """
        return all(
            column.default is None and column.default_kind != "EPHEMERAL"
            for column in (old_columns[id_], columns[id_])
        )

    names = {column.name for column in definition.columns}
    casted: dict[str, ColumnDefinition] = {}
    readers = [id_ for id_ in modifies if types_read(id_)]
    for id_ in order_by_dependencies(readers, str, types_read):
        read = types_read(id_)
        if not any(unordered(id_, modifies[id_], type_) for type_ in read):
            continue
        change = min((type_change(type_) for type_ in read), key=lambda index: at[index])
        if needs_later_add(modifies[id_], change):
            continue
        if any(
            type_change(type_) != change and type_ in reads.get(id_, ()) and not castable(type_)
            for type_ in read
        ):
            continue
        casts = {
            types[type_].name: render_column_type(types[type_])
            if types[type_].default is None or type_change(type_) != change
            else None
            for type_ in read
        }
        cast = _cast_types(columns[id_], casts, names)
        if cast is None:
            continue
        casted[id_] = cast
        group_of[id_] = change
    if not group_of:
        return

    before: dict[int, list[int]] = {index: [] for index in own}

    def run(first: int, second: int) -> None:
        if first != second:
            before[second].append(first)

    for index in own:
        for other in required[index]:
            if at[other] < at[index]:
                run(other, index)
    for first, second in pairwise(adds_and_drops):
        run(first, second)
    # Every other expression keeps its side of each type change it reads, and their order.
    ttl = _ttl_object_id(definition.database, definition.name)
    statements_of: dict[str, list[int]] = {}
    for index in own:
        statements_of.setdefault(ids[index], []).append(index)
    for id_ in dict.fromkeys([*columns, *old_columns, ttl]):
        if id_ in group_of:
            continue
        read = sorted(types_read(id_), key=lambda type_: at[modifies[type_]])
        for earlier, later in pairwise(read):
            run(type_change(earlier), type_change(later))
        for index in statements_of.get(id_, []):
            for type_ in read:
                if at[index] < at[modifies[type_]]:
                    run(index, type_change(type_))
                else:
                    run(type_change(type_), index)
    # Every expression, old or new, keeps its side of each statement that changes or removes
    # a default it reads: it may not accept the other one. An omitted column is filled from
    # its own default, so what that reads counts too, and so does its type: an omitted
    # number is 0, an omitted String ''.
    def default_statements(id_: str, *, direct: bool) -> list[int]:
        nullable = id_ in old_columns and _is_nullable_type(render_column_type(old_columns[id_]))
        changes = not direct if id_ in types else id_ in modifies and default_changes(id_)
        return [
            index
            for index in statements_of.get(id_, [])
            if nullable or changes or index != modifies.get(id_)
        ]

    def statement_of(id_: str, index: int) -> int:
        return type_change(id_) if index == modifies.get(id_) else index

    def reached(direct: set[str]) -> dict[str, None]:
        seen = dict.fromkeys(direct)
        pending = list(direct)
        while pending:
            read = pending.pop()
            for other in (*old_reads.get(read, ()), *reads.get(read, ())):
                if other not in seen:
                    seen[other] = None
                    pending.append(other)
        return seen

    for id_ in dict.fromkeys([*columns, *old_columns, ttl]):
        for graph, after in ((reads, True), (old_reads, False)):
            direct = graph.get(id_, set())
            for column in reached(direct):
                for other in default_statements(column, direct=column in direct):
                    for index in statements_of.get(id_, []):
                        if after and at[other] < at[index]:
                            run(statement_of(column, other), statement_of(id_, index))
                        if not after and at[index] < at[other]:
                            run(statement_of(id_, index), statement_of(column, other))
    grouped: dict[int, list[str]] = {}
    for id_, change in group_of.items():
        grouped.setdefault(change, []).append(id_)
        run(change, modifies[id_])
        for type_ in types_read(id_):
            if type_ in old_reads.get(id_, ()):
                run(change, type_change(type_))
            if type_ in reads.get(id_, ()):
                run(type_change(type_), modifies[id_])
        for other in required[modifies[id_]]:
            run(other, change)

    ordered = order_by_dependencies(
        own, str, lambda key: [str(other) for other in before[int(key)]]
    )
    ordered_at = {index: position for position, index in enumerate(ordered)}
    valid = all(
        slot_runs[slots[position]] == slot_runs[slots[at[index]]]
        and all(ordered_at[other] < position for other in before[index])
        for position, index in enumerate(ordered)
    )
    if not valid or closes_cycle(ordered, grouped):
        return
    for slot, index in zip(slots, ordered, strict=True):
        order[slot] = index
    for change, members in grouped.items():
        sql = render_alter_modify_column(
            definition, columns[ids[change]], *(casted[id_] for id_ in members)
        )
        statements[change] = statements[change].model_copy(update={"sql": sql})


def _cast_types(
    column: ColumnDefinition, casts: Mapping[str, str | None], names: set[str]
) -> ColumnDefinition | None:
    """``column`` with its expression reading the columns of ``casts`` through a cast to
    their type, if they have one, or None when it may not read one of them at all."""
    # MODIFY COLUMN without an expression keeps the old one.
    if column.default is None:
        return None
    if parse_column_default(column.default).kind == "literal":
        return column
    expression = _cast_column_reads(render_default(column.default), casts, names)
    return None if expression is None else column.model_copy(update={"default": f"fn:{expression}"})


def _without_grouped_columns(
    statements: list[MigrationOperation], ids: Sequence[str], next_: Sequence[SchemaDefinition]
) -> None:
    """Undo ``_group_type_changes`` in ``statements`` that are ordered again (TS
    ``withoutGroupedColumns``): the CLI adds renames after planning."""
    grouped = {
        ids[index]: index
        for index, op in enumerate(statements)
        if op.type == "alter_table_modify_column" and ", MODIFY COLUMN " in op.sql
    }
    if not grouped:
        return
    for definition in next_:
        if not isinstance(definition, TableDefinition):
            continue
        for column in definition.columns:
            index = grouped.get(
                _column_object_id(definition.database, definition.name, column.name)
            )
            if index is None:
                continue
            sql = render_alter_modify_column(definition, column)
            if statements[index].sql.startswith(f"{sql[:-1]}, MODIFY COLUMN "):
                statements[index] = statements[index].model_copy(update={"sql": sql})
