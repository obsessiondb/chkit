"""Migration planner: produce a ``MigrationPlan`` from old vs new definitions."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping, Sequence

from chkit.core.canonical import canonicalize_definitions, definition_key
from chkit.core.column_order import is_column_statement, order_column_statements
from chkit.core.column_shape import _column_identity, _columns_equal, _normalized_column
from chkit.core.column_type_group import group_type_changes
from chkit.core.constraint import constraint_kind
from chkit.core.diff_primitives import diff_by_name, diff_clauses, diff_settings
from chkit.core.engine import is_distributed_engine
from chkit.core.identifier import quote_identifier, render_identifier, render_qualified_name
from chkit.core.kafka import is_kafka_engine, kafka_setting_fingerprint
from chkit.core.model import (
    ChxValidationError,
    ColumnDefaultValue,
    ColumnDefinition,
    ColumnRenameSuggestion,
    DictionaryDefinition,
    MaterializedViewDefinition,
    MaterializedViewRefresh,
    MigrationOperation,
    MigrationPlan,
    RiskLevel,
    SchemaDefinition,
    SkipIndexDefinition,
    TableConstraintDefinition,
    TableDefinition,
    ValidationIssue,
    ViewDefinition,
    _RiskSummary,
)
from chkit.core.object_dependencies import (
    DependencyGraph,
    build_dependency_graph,
    has_unqualified_reference,
    invert_dependency_graph,
    order_by_dependencies,
)
from chkit.core.sql import (
    key_fingerprint,
    render_alter_add_column,
    render_alter_add_constraint,
    render_alter_add_index,
    render_alter_add_projection,
    render_alter_comment_column,
    render_alter_drop_column,
    render_alter_drop_constraint,
    render_alter_drop_index,
    render_alter_drop_projection,
    render_alter_modify_column,
    render_alter_modify_comment,
    render_alter_modify_query,
    render_alter_modify_refresh,
    render_alter_modify_setting,
    render_alter_modify_ttl,
    render_alter_remove_codec,
    render_alter_remove_column_comment,
    render_alter_remove_column_expression,
    render_alter_reset_setting,
    render_dictionary_sql,
    to_create_sql,
)
from chkit.core.sql_lexer import (
    js_regex,
    js_trim,
)
from chkit.core.sql_normalizer import sql_expression_fingerprint, view_query_fingerprint
from chkit.core.table_settings import readonly_settings_fingerprint
from chkit.core.text_index import text_index_fingerprint
from chkit.core.validate import assert_snapshot_setting_keys, assert_valid_definitions
from chkit.core.view_security import effective_view_security


def _map_by_key(definitions: list[SchemaDefinition]) -> dict[str, SchemaDefinition]:
    return {definition_key(definition): definition for definition in definitions}


def _push_drop(
    operations: list[MigrationOperation],
    definition: SchemaDefinition,
    risk: RiskLevel = "danger",
) -> None:
    name = render_qualified_name(definition.database, definition.name)
    if isinstance(definition, TableDefinition):
        operations.append(
            MigrationOperation(
                type="drop_table",
                key=definition_key(definition),
                risk=risk,
                sql=f"DROP TABLE IF EXISTS {name}"
                + (" SYNC;" if is_kafka_engine(definition.engine) else ";"),
            )
        )
        return
    if isinstance(definition, ViewDefinition):
        operations.append(
            MigrationOperation(
                type="drop_view",
                key=definition_key(definition),
                risk=risk,
                sql=f"DROP VIEW IF EXISTS {name};",
            )
        )
        return
    if isinstance(definition, DictionaryDefinition):
        operations.append(
            MigrationOperation(
                type="drop_dictionary",
                key=definition_key(definition),
                risk=risk,
                sql=f"DROP DICTIONARY IF EXISTS {name};",
            )
        )
        return
    operations.append(
        MigrationOperation(
            type="drop_materialized_view",
            key=definition_key(definition),
            risk=risk,
            sql=f"DROP TABLE IF EXISTS {name} SYNC;",
        )
    )


def _push_create(
    operations: list[MigrationOperation],
    definition: SchemaDefinition,
    risk: RiskLevel = "safe",
) -> None:
    sql = to_create_sql(definition)
    if isinstance(definition, TableDefinition):
        operations.append(
            MigrationOperation(
                type="create_table",
                key=definition_key(definition),
                risk=risk,
                sql=sql,
            )
        )
        return
    if isinstance(definition, ViewDefinition):
        operations.append(
            MigrationOperation(
                type="create_view",
                key=definition_key(definition),
                risk=risk,
                sql=sql,
            )
        )
        return
    if isinstance(definition, DictionaryDefinition):
        operations.append(
            MigrationOperation(
                type="create_dictionary",
                key=definition_key(definition),
                risk=risk,
                sql=sql,
            )
        )
        return
    operations.append(
        MigrationOperation(
            type="create_materialized_view",
            key=definition_key(definition),
            risk=risk,
            sql=sql,
        )
    )


def _push_create_database(
    operations: list[MigrationOperation], database: str, risk: RiskLevel = "safe"
) -> None:
    operations.append(
        MigrationOperation(
            type="create_database",
            key=f"database:{database}",
            risk=risk,
            sql=f"CREATE DATABASE IF NOT EXISTS {render_identifier(database)};",
        )
    )


def _clause_changed(old: str | None, new: str | None) -> bool:
    return (old or "") != (new or "") and (
        view_query_fingerprint(old or "") != view_query_fingerprint(new or "")
    )


def _requires_table_recreate(old: TableDefinition, new: TableDefinition) -> bool:
    if diff_clauses(
        [
            (old.engine, new.engine),
            # ClickHouse refuses to change or reset these on an existing table (#466).
            (
                readonly_settings_fingerprint(old.settings),
                readonly_settings_fingerprint(new.settings),
            ),
        ]
    ) or _clause_changed(old.partition_by, new.partition_by):
        return True
    # A key entry that names a declared column renders quoted, so equal keys can
    # still differ when the columns do.
    same_names = {c.name for c in old.columns} == {c.name for c in new.columns}
    return any(
        not (same_names and old_key == new_key)
        and key_fingerprint(old, old_key) != key_fingerprint(new, new_key)
        for old_key, new_key in (
            (old.primary_key, new.primary_key),
            (old.order_by, new.order_by),
            (old.unique_key, new.unique_key),
        )
    )


def _column_identity_after_removals(column: ColumnDefinition, remove_comment: bool) -> str:
    """A column without its codec, and without its comment.

    The comment is left out when the plan removes it in its own operation.
    """
    data = _normalized_column(column)
    data.pop("codec", None)
    if remove_comment:
        data.pop("comment", None)
    return json.dumps(data, sort_keys=True, default=str)


def _index_identity(index: SkipIndexDefinition) -> str:
    # chkit renders ``INDEX name (expr)``. Stock ClickHouse stores ``s`` for
    # ``(s)``, ObsessionDB keeps ``(s)``, so the parentheses around the whole
    # expression are not compared (#512). Inside the rendered parentheses
    # ``(a, b)`` and ``a, b`` are the same tuple, and ``((s))``, ``(s)`` and
    # ``s`` the same expression.
    data = index.model_dump(mode="json", by_alias=False)
    data["expression"] = sql_expression_fingerprint(index.expression)
    return json.dumps(data, sort_keys=True, default=str)


def _indexes_equal(left: SkipIndexDefinition, right: SkipIndexDefinition) -> bool:
    if left.type == "text" and right.type == "text":
        return text_index_fingerprint(left) == text_index_fingerprint(right)
    return _index_identity(left) == _index_identity(right)


def _is_comment_only_change(old: ColumnDefinition, new: ColumnDefinition) -> bool:
    old_data = _normalized_column(old)
    new_data = _normalized_column(new)
    old_data.pop("comment", None)
    new_data.pop("comment", None)
    return json.dumps(old_data, sort_keys=True, default=str) == json.dumps(
        new_data, sort_keys=True, default=str
    )


def _diff_comment(old: SchemaDefinition, new: SchemaDefinition) -> list[MigrationOperation]:
    """A comment change on a table, view, materialized view or dictionary.

    It is an ALTER of the object in place: recreating a materialized view would
    lose the rows its source receives in between.
    """
    if old.comment == new.comment:
        return []
    return [
        MigrationOperation(
            type="alter_table_modify_comment",
            key=f"{definition_key(new)}:comment",
            risk="safe",
            sql=render_alter_modify_comment(new),
        )
    ]


def _same_default(left: ColumnDefaultValue | None, right: ColumnDefaultValue | None) -> bool:
    """Mirror TS ``===``: Python treats ``0 == False`` and ``1 == True``."""
    return isinstance(left, bool) == isinstance(right, bool) and left == right


def _render_rename_column_suggestion_sql(
    table: TableDefinition, from_: str, to: str
) -> str:
    return (
        f"ALTER TABLE {render_qualified_name(table.database, table.name)} "
        f"RENAME COLUMN IF EXISTS {quote_identifier(from_)} TO {quote_identifier(to)};"
    )


def _infer_column_rename_suggestions(
    table: TableDefinition,
    added: list[ColumnDefinition],
    dropped: list[ColumnDefinition],
) -> list[ColumnRenameSuggestion]:
    if not added or not dropped:
        return []

    by_signature: dict[str, list[ColumnDefinition]] = {}
    for column in added:
        signature = _column_identity(column)
        by_signature.setdefault(signature, []).append(column)

    suggestions: list[ColumnRenameSuggestion] = []
    for old_column in dropped:
        signature = _column_identity(old_column)
        candidates = by_signature.get(signature)
        if candidates is None or len(candidates) != 1:
            continue
        candidate = candidates[0]
        del by_signature[signature]

        suggestions.append(
            ColumnRenameSuggestion.model_validate(
                {
                    "kind": "column",
                    "database": table.database,
                    "table": table.name,
                    "from": old_column.name,
                    "to": candidate.name,
                    "confidence": "high",
                    "reason": (
                        "Dropped and added columns have an identical non-name "
                        "definition (type, nullability, default, comment)."
                    ),
                    "dropOperationKey": (
                        f"table:{table.database}.{table.name}:column:{old_column.name}"
                    ),
                    "addOperationKey": (
                        f"table:{table.database}.{table.name}:column:{candidate.name}"
                    ),
                    "confirmationSQL": _render_rename_column_suggestion_sql(
                        table, old_column.name, candidate.name
                    ),
                }
            )
        )

    suggestions.sort(
        key=lambda s: (f"{s.database}.{s.table}", s.from_, s.to)
    )
    return suggestions


def _refresh_equal(
    old: MaterializedViewRefresh | None, new: MaterializedViewRefresh | None
) -> bool:
    a = old.model_dump(mode="json") if old is not None else None
    b = new.model_dump(mode="json") if new is not None else None
    return json.dumps(a, sort_keys=True, default=str) == json.dumps(b, sort_keys=True, default=str)


def _recreate_materialized_view(new: MaterializedViewDefinition) -> list[MigrationOperation]:
    return [
        MigrationOperation(
            type="drop_materialized_view",
            key=definition_key(new),
            risk="caution",
            sql=f"DROP TABLE IF EXISTS {render_qualified_name(new.database, new.name)} SYNC;",
        ),
        MigrationOperation(
            type="create_materialized_view",
            key=definition_key(new),
            risk="caution",
            sql=to_create_sql(new),
        ),
    ]


def _diff_materialized_view(
    old: MaterializedViewDefinition, new: MaterializedViewDefinition
) -> list[MigrationOperation]:
    """Plan a changed materialized view (TS diffMaterializedView).

    MODIFY QUERY keeps a view feeding its target, so a new query misses no
    INSERT. A query that names a table without its database could then read
    another one, so its view is recreated.
    """
    old_append = old.refresh is not None and old.refresh.append is True
    new_append = new.refresh is not None and new.refresh.append is True
    has_old_refresh = old.refresh is not None
    has_new_refresh = new.refresh is not None
    query_changed = view_query_fingerprint(new.as_) != view_query_fingerprint(old.as_)

    structural = (
        (
            query_changed
            and (
                has_new_refresh
                or has_unqualified_reference(old.as_)
                or has_unqualified_reference(new.as_)
            )
        )
        or new.to.database != old.to.database
        or new.to.name != old.to.name
        or effective_view_security(old) != effective_view_security(new)
        or has_old_refresh != has_new_refresh
        or old_append != new_append
    )

    if structural:
        return _recreate_materialized_view(new)

    query_ops = (
        [
            MigrationOperation(
                type="alter_materialized_view_modify_query",
                key=f"{definition_key(new)}:query",
                risk="caution",
                sql=render_alter_modify_query(new),
            )
        ]
        if query_changed
        else []
    )
    refresh_ops = (
        [
            MigrationOperation(
                type="alter_materialized_view_modify_refresh",
                key=f"materialized_view:{new.database}.{new.name}:refresh",
                risk="caution",
                sql=render_alter_modify_refresh(new),
            )
        ]
        if has_new_refresh and not _refresh_equal(old.refresh, new.refresh)
        else []
    )
    return [*query_ops, *refresh_ops, *_diff_comment(old, new)]


def _reachable(graph: DependencyGraph, start: str) -> set[str]:
    """Every key reachable from ``start`` along ``graph``'s edges."""
    seen: set[str] = set()
    pending = [start]
    while pending:
        found = graph.get(pending.pop(), set[str]()) - seen
        seen |= found
        pending.extend(found)
    return seen


def _diff_materialized_views(
    views: Sequence[tuple[MaterializedViewDefinition, MaterializedViewDefinition]],
    operations: Sequence[MigrationOperation],
    changed_objects: set[str],
    old_graph: DependencyGraph,
    new_graph: DependencyGraph,
) -> list[MigrationOperation]:
    """Plan changed materialized views once the other operations are known.

    A view is recreated when its new query is not valid until the migration
    has run, or its old query would break before that. ``changed_objects`` are
    renamed or have column statements, which affects both.
    """
    # CREATE OR REPLACE creates an object without dropping it, so old queries can keep reading it.
    created = changed_objects | {op.key for op in operations if op.type.startswith("create_")}
    dropped = changed_objects | {op.key for op in operations if op.type.startswith("drop_")}
    definitions = {definition_key(new): new for _, new in views}
    plans = {definition_key(new): _diff_materialized_view(old, new) for old, new in views}
    created.update(
        key
        for key, plan in plans.items()
        if any(op.type != "alter_table_modify_comment" for op in plan)
    )

    def recreate_readers(graph: DependencyGraph, changed: set[str]) -> None:
        for key, plan in plans.items():
            if any(
                op.type == "alter_materialized_view_modify_query" for op in plan
            ) and not changed.isdisjoint(_reachable(graph, key) - {key}):
                plans[key] = _recreate_materialized_view(definitions[key])

    recreate_readers(new_graph, created)
    dropped.update(
        key
        for key, plan in plans.items()
        if any(op.type == "drop_materialized_view" for op in plan)
    )
    # ``_reachable`` follows every dependency, so one pass finds every reader of a recreated view.
    recreate_readers(old_graph, dropped)
    return [op for plan in plans.values() for op in plan]


def _recreate_drop_risk(old: TableDefinition) -> RiskLevel:
    """Distributed stores no rows, and DROP sends the inserts it still queues
    to the shards (flush_on_detach, on by default), so recreating one to change
    its engine arguments loses no data. Every other table loses its rows."""
    if not is_distributed_engine(old.engine):
        return "danger"
    flush_on_detach = (old.settings or {}).get("flush_on_detach")
    disabled = flush_on_detach is not None and js_trim(str(flush_on_detach)).lower() in (
        "0",
        "false",
    )
    return "danger" if disabled else "caution"


def _diff_tables(  # noqa: PLR0915 — mirrors TS diffTables
    old: TableDefinition, new: TableDefinition
) -> tuple[list[MigrationOperation], list[ColumnRenameSuggestion]]:
    if is_kafka_engine(old.engine) or is_kafka_engine(new.engine):
        old_settings = {
            key: kafka_setting_fingerprint(value) for key, value in (old.settings or {}).items()
        }
        new_settings = {
            key: kafka_setting_fingerprint(value) for key, value in (new.settings or {}).items()
        }
        old_columns = [(column.name, _column_identity(column)) for column in old.columns]
        new_columns = [(column.name, _column_identity(column)) for column in new.columns]
        if (
            _requires_table_recreate(old, new)
            or old_columns != new_columns
            or old_settings != new_settings
            or (old.comment or "") != (new.comment or "")
        ):
            raise ChxValidationError(
                [
                    ValidationIssue(
                        code="kafka_change_requires_replacement",
                        kind="table",
                        database=new.database,
                        name=new.name,
                        message=f"Kafka table {new.database}.{new.name} requires an explicit "
                        "replacement; column, engine and setting ALTERs are not supported. "
                        "Remove the queue and its consuming materialized views from the "
                        "schema and generate a drop migration, then re-add the updated "
                        "definitions and generate a create migration. Review "
                        "both migrations and consumer-group/offset behavior before applying with "
                        "--allow-destructive.",
                    )
                ]
            )
        return [], []
    if _requires_table_recreate(old, new):
        return (
            [
                MigrationOperation(
                    type="drop_table",
                    key=definition_key(new),
                    risk=_recreate_drop_risk(old),
                    sql=f"DROP TABLE IF EXISTS {render_qualified_name(new.database, new.name)};",
                ),
                MigrationOperation(
                    type="create_table",
                    key=definition_key(new),
                    risk="safe",
                    sql=to_create_sql(new),
                ),
            ],
            [],
        )

    ops: list[MigrationOperation] = []
    column_diff = diff_by_name(
        list(old.columns),
        list(new.columns),
        lambda c: c.name,
        _columns_equal,
    )
    added_columns = column_diff.added
    dropped_columns = column_diff.removed
    # Report every blocked column of the table at once, not one per generate run.
    kind_change_issues: list[ValidationIssue] = []
    for column_change in column_diff.changed:
        old_kind = column_change.old_item.default_kind or "DEFAULT"
        new_kind = column_change.new_item.default_kind or "DEFAULT"
        if old_kind != new_kind and {old_kind, new_kind} & {"ALIAS", "EPHEMERAL"}:
            kind_change_issues.append(
                ValidationIssue(
                    code="column_kind_change_unsupported",
                    kind="table",
                    database=new.database,
                    name=new.name,
                    message=f"Cannot automatically change column {new.database}.{new.name}."
                    f"{column_change.name} from {old_kind} to {new_kind}; storage-kind "
                    "conversions involving ALIAS or EPHEMERAL are not supported. Keep the "
                    f"column declared as {old_kind} in the schema.",
                )
            )
    if kind_change_issues:
        raise ChxValidationError(kind_change_issues)
    for column in column_diff.added:
        ops.append(
            MigrationOperation(
                type="alter_table_add_column",
                key=f"table:{new.database}.{new.name}:column:{column.name}",
                risk="safe",
                sql=render_alter_add_column(new, column),
            )
        )
    for column_change in column_diff.changed:
        old_kind = column_change.old_item.default_kind or "DEFAULT"
        new_kind = column_change.new_item.default_kind or "DEFAULT"
        key = f"table:{new.database}.{new.name}:column:{column_change.name}"
        remove_comment = (
            column_change.old_item.comment is not None and column_change.new_item.comment is None
        )
        if _is_comment_only_change(column_change.old_item, column_change.new_item):
            ops.append(
                MigrationOperation(
                    type="alter_table_modify_column",
                    key=key,
                    risk="safe",
                    sql=render_alter_remove_column_comment(new, column_change.name)
                    if remove_comment
                    else render_alter_comment_column(new, column_change.new_item),
                )
            )
            continue
        remove_expression = render_alter_remove_column_expression(
            new, column_change.new_item, column_change.old_item
        )
        # Its own operation: migrate pairs each `-- operation:` marker with exactly one statement.
        if remove_expression is not None:
            ops.append(
                MigrationOperation(
                    type="alter_table_modify_column", key=key, risk="caution", sql=remove_expression
                )
            )
        # MODIFY COLUMN without COMMENT keeps the old comment.
        if remove_comment:
            ops.append(
                MigrationOperation(
                    type="alter_table_modify_column",
                    key=key,
                    risk="safe",
                    sql=render_alter_remove_column_comment(new, column_change.name),
                )
            )
        # MODIFY COLUMN without a codec keeps the stored one: a removal is always
        # REMOVE CODEC, its own operation before any other change (#465).
        codec_removed = (
            column_change.old_item.codec is not None and column_change.new_item.codec is None
        )
        if codec_removed:
            ops.append(
                MigrationOperation(
                    type="alter_table_modify_column",
                    key=key,
                    risk="caution",
                    sql=render_alter_remove_codec(new, column_change.name),
                )
            )
        # The removals above already reach the schema when nothing else changed.
        if codec_removed and _column_identity_after_removals(
            column_change.old_item, remove_comment
        ) == _column_identity_after_removals(column_change.new_item, remove_comment):
            continue
        ops.append(
            MigrationOperation(
                type="alter_table_modify_column",
                key=key,
                risk="caution",
                sql=render_alter_modify_column(new, column_change.new_item),
                warning=(
                    f"Changing the expression for {new.database}.{new.name}.{column_change.name} "
                    "does not rewrite stored historical values. "
                    "Review a separate MATERIALIZE COLUMN "
                    "migration if a rewrite is required; never reconstruct values "
                    "from discarded EPHEMERAL inputs."
                    if {old_kind, new_kind} & {"DEFAULT", "MATERIALIZED"}
                    and (
                        not _same_default(
                            column_change.old_item.default, column_change.new_item.default
                        )
                        or old_kind != new_kind
                    )
                    else None
                ),
            )
        )
    for column in column_diff.removed:
        ops.append(
            MigrationOperation(
                type="alter_table_drop_column",
                key=f"table:{new.database}.{new.name}:column:{column.name}",
                risk="danger",
                sql=render_alter_drop_column(new, column.name),
            )
        )

    index_diff = diff_by_name(
        list(old.indexes or []),
        list(new.indexes or []),
        lambda i: i.name,
        _indexes_equal,
    )
    for index in index_diff.added:
        ops.append(
            MigrationOperation(
                type="alter_table_add_index",
                key=f"table:{new.database}.{new.name}:index:{index.name}",
                risk="caution",
                sql=render_alter_add_index(new, index),
            )
        )
    for index_change in index_diff.changed:
        ops.append(
            MigrationOperation(
                type="alter_table_drop_index",
                key=f"table:{new.database}.{new.name}:index:{index_change.name}",
                risk="caution",
                sql=render_alter_drop_index(new, index_change.name),
            )
        )
        ops.append(
            MigrationOperation(
                type="alter_table_add_index",
                key=f"table:{new.database}.{new.name}:index:{index_change.name}",
                risk="caution",
                sql=render_alter_add_index(new, index_change.new_item),
            )
        )
    for index in index_diff.removed:
        ops.append(
            MigrationOperation(
                type="alter_table_drop_index",
                key=f"table:{new.database}.{new.name}:index:{index.name}",
                risk="caution",
                sql=render_alter_drop_index(new, index.name),
            )
        )

    ops.extend(_constraint_operations(old, new))

    projection_diff = diff_by_name(
        list(old.projections or []),
        list(new.projections or []),
        lambda p: p.name,
        lambda left, right: json.dumps(
            left.model_dump(mode="json"), sort_keys=True, default=str
        )
        == json.dumps(right.model_dump(mode="json"), sort_keys=True, default=str),
    )
    for projection in projection_diff.added:
        ops.append(
            MigrationOperation(
                type="alter_table_add_projection",
                key=f"table:{new.database}.{new.name}:projection:{projection.name}",
                risk="caution",
                sql=render_alter_add_projection(new, projection),
            )
        )
    for projection_change in projection_diff.changed:
        ops.append(
            MigrationOperation(
                type="alter_table_drop_projection",
                key=(
                    f"table:{new.database}.{new.name}:projection:"
                    f"{projection_change.name}"
                ),
                risk="caution",
                sql=render_alter_drop_projection(new, projection_change.name),
            )
        )
        ops.append(
            MigrationOperation(
                type="alter_table_add_projection",
                key=(
                    f"table:{new.database}.{new.name}:projection:"
                    f"{projection_change.name}"
                ),
                risk="caution",
                sql=render_alter_add_projection(new, projection_change.new_item),
            )
        )
    for projection in projection_diff.removed:
        ops.append(
            MigrationOperation(
                type="alter_table_drop_projection",
                key=f"table:{new.database}.{new.name}:projection:{projection.name}",
                risk="caution",
                sql=render_alter_drop_projection(new, projection.name),
            )
        )

    setting_diff = diff_settings(old.settings or {}, new.settings or {})
    for setting_change in setting_diff.changes:
        if setting_change.kind == "reset":
            ops.append(
                MigrationOperation(
                    type="alter_table_reset_setting",
                    key=(
                        f"table:{new.database}.{new.name}:setting:"
                        f"{setting_change.key}"
                    ),
                    risk="caution",
                    sql=render_alter_reset_setting(new, setting_change.key),
                )
            )
            continue
        ops.append(
            MigrationOperation(
                type="alter_table_modify_setting",
                key=(
                    f"table:{new.database}.{new.name}:setting:"
                    f"{setting_change.key}"
                ),
                risk="caution",
                sql=render_alter_modify_setting(
                    new, setting_change.key, setting_change.value
                ),
            )
        )

    if _clause_changed(old.ttl, new.ttl):
        ops.append(
            MigrationOperation(
                type="alter_table_modify_ttl",
                key=f"table:{new.database}.{new.name}:ttl",
                risk="caution",
                sql=render_alter_modify_ttl(new, new.ttl),
            )
        )
    ops.extend(_diff_comment(old, new))

    rename_suggestions = _infer_column_rename_suggestions(new, added_columns, dropped_columns)
    return ops, rename_suggestions


def _constraint_operations(old: TableDefinition, new: TableDefinition) -> list[MigrationOperation]:
    def key(name: str) -> str:
        return f"table:{new.database}.{new.name}:constraint:{name}"

    def add(constraint: TableConstraintDefinition) -> MigrationOperation:
        return MigrationOperation(
            type="alter_table_add_constraint",
            key=key(constraint.name),
            risk="caution",
            sql=render_alter_add_constraint(new, constraint),
            warning=_constraint_warning(new, constraint),
        )

    def drop(name: str) -> MigrationOperation:
        return MigrationOperation(
            type="alter_table_drop_constraint",
            key=key(name),
            risk="caution",
            sql=render_alter_drop_constraint(new, name),
        )

    diff = diff_by_name(
        list(old.constraints or []),
        list(new.constraints or []),
        lambda c: c.name,
        lambda left, right: left == right,
    )
    ops = [add(constraint) for constraint in diff.added]
    for change in diff.changed:
        ops += [drop(change.name), add(change.new_item)]
    ops += [drop(constraint.name) for constraint in diff.removed]
    return ops


def _constraint_warning(definition: TableDefinition, constraint: TableConstraintDefinition) -> str:
    subject = f"Constraint {constraint.name} on {definition.database}.{definition.name}"
    if constraint_kind(constraint) == "CHECK":
        return (
            f"{subject} applies to new INSERTs only: ClickHouse does not validate existing "
            "rows, and INSERTs with a row that fails the CHECK are rejected. Make sure every "
            "writer produces valid rows before applying."
        )
    return (
        f"{subject} is an ASSUME constraint: ClickHouse never validates it, and queries "
        "optimized with optimize_using_constraints trust it, so an assumption that does "
        "not hold returns wrong results."
    )


# Skip indexes, constraints and projections that read a column block its DROP
# COLUMN (and a changed column's MODIFY), so their drops run before every other
# ALTER. Their adds keep key order, which puts them after the column ALTERs.
_DEPENDENT_DROPS = frozenset(
    {"alter_table_drop_index", "alter_table_drop_constraint", "alter_table_drop_projection"}
)


def _alter_rank(op: MigrationOperation) -> int:
    return 0 if op.type in _DEPENDENT_DROPS else 1


def _rank(op: MigrationOperation) -> int:
    # drop_* 0, alter_* 1, create_database 2, create_table 3, create_view 4, other creates 5.
    t = op.type
    if t.startswith("drop_"):
        return 0
    if t.startswith("alter_"):
        return 1
    if t == "create_database":
        return 2
    if t == "create_table":
        return 3
    if t == "create_view":
        return 4
    return 5


def _order_operations(
    ordered: list[MigrationOperation],
    *,
    drop: DependencyGraph,
    create: DependencyGraph,
    previous: Sequence[SchemaDefinition],
    next_: Sequence[SchemaDefinition],
) -> list[MigrationOperation]:
    """Reorder the drop and create segments of a (rank, key)-sorted plan by object dependencies.

    Drops run dependents first, creates run dependencies first (#231). Alters
    and create_database keep their place, except that the column statements
    of a table are ordered by the columns they read and remove.
    """
    drops = [op for op in ordered if _rank(op) == 0]
    middle = [op for op in ordered if _rank(op) in (1, 2)]
    creates = [op for op in ordered if _rank(op) >= 3]  # noqa: PLR2004
    return [
        *order_by_dependencies(drops, lambda op: op.key, lambda key: drop.get(key, ())),
        *order_column_statements(middle, previous=previous, next_=next_, renames=()),
        *order_by_dependencies(creates, lambda op: op.key, lambda key: create.get(key, ())),
    ]


def _dictionary_source_is_hidden(source: str) -> bool:
    # `chkit pull` writes ClickHouse's own introspection placeholder
    # (`password '[HIDDEN]'`) into `source` when it can't recover a
    # dictionary's real credential. That placeholder must never drive a diff —
    # rendering it would deploy the literal string "[HIDDEN]" as the password.
    # A real password value, by contrast, is fully known to chkit (it's a
    # plain string in the schema file) and a change to it is a genuine diff
    # like any other.
    return "[HIDDEN]" in source


def _dictionary_comparison_shape(
    definition: DictionaryDefinition, omit_source: bool
) -> dict[str, object]:
    shape = definition.model_dump(by_alias=True)
    shape["lifetime"] = _dictionary_lifetime_fingerprint(definition.lifetime)
    shape.pop("comment", None)
    if omit_source:
        shape.pop("source", None)
    return shape


_LIFETIME_RANGE_RE = re.compile(
    js_regex(r"^MIN\s+(\S+)\s+MAX\s+(\S+)$|^MAX\s+(\S+)\s+MIN\s+(\S+)$"), re.IGNORECASE
)


def _dictionary_lifetime_fingerprint(lifetime: str) -> str:
    """The stored form of a ``LIFETIME`` (TS ``dictionaryLifetimeFingerprint``).

    ClickHouse stores ``LIFETIME(300)`` as ``LIFETIME(MIN 0 MAX 300)`` and
    ``LIFETIME(MAX 300 MIN 10)`` as ``LIFETIME(MIN 10 MAX 300)``, so a
    dictionary pulled back compares by that stored form.
    """
    trimmed = js_trim(lifetime)
    if re.fullmatch(r"\d+", trimmed, re.ASCII):
        return f"MIN 0 MAX {trimmed}"
    match = _LIFETIME_RANGE_RE.match(trimmed)
    if match is None:
        return trimmed
    if match.group(1) is not None:
        return f"MIN {match.group(1)} MAX {match.group(2)}"
    return f"MIN {match.group(4)} MAX {match.group(3)}"


def _diff_dictionary(
    old: DictionaryDefinition, new: DictionaryDefinition
) -> list[MigrationOperation]:
    omit_source = _dictionary_source_is_hidden(new.source)
    if _dictionary_comparison_shape(old, omit_source) == _dictionary_comparison_shape(
        new, omit_source
    ):
        return _diff_comment(old, new)

    return [
        MigrationOperation(
            type="create_dictionary",
            key=definition_key(new),
            risk="caution",
            sql=render_dictionary_sql(new, replace=True),
        )
    ]


def plan_diff(  # noqa: PLR0915
    old_definitions: Sequence[SchemaDefinition],
    new_definitions: Sequence[SchemaDefinition],
    *,
    index_granularity: int | None = None,
    defer_type_change_groups: bool = False,
    renamed: Mapping[str, str] | None = None,
) -> MigrationPlan:
    """Plan a diff.

    ``renamed`` maps names from before each table or dictionary rename to the
    renamed definition's key.
    """
    for definition in old_definitions:
        assert_snapshot_setting_keys(definition)
    old_canonical = canonicalize_definitions(old_definitions, index_granularity=index_granularity)
    new_canonical = canonicalize_definitions(new_definitions, index_granularity=index_granularity)
    assert_valid_definitions(new_canonical)
    old_map = _map_by_key(old_canonical)
    new_map = _map_by_key(new_canonical)
    create_graph = build_dependency_graph(new_canonical)
    # Renamed objects and tables with column statements.
    changed_objects = set((renamed or {}).values())
    operations: list[MigrationOperation] = []
    rename_suggestions: list[ColumnRenameSuggestion] = []
    databases_to_create: set[str] = set()
    changed_views: list[tuple[MaterializedViewDefinition, MaterializedViewDefinition]] = []

    for old_def in old_canonical:
        if definition_key(old_def) in new_map:
            continue
        _push_drop(operations, old_def, "danger")

    for new_def in new_canonical:
        key = definition_key(new_def)
        matched = old_map.get(key)
        if matched is None:
            continue

        if isinstance(new_def, TableDefinition) and isinstance(matched, TableDefinition):
            ops, renames = _diff_tables(matched, new_def)
            if any(is_column_statement(op) and op.type != "alter_table_modify_ttl" for op in ops):
                changed_objects.add(key)
            operations.extend(ops)
            rename_suggestions.extend(renames)
            continue

        if isinstance(new_def, ViewDefinition) and isinstance(matched, ViewDefinition):
            if (
                view_query_fingerprint(new_def.as_) != view_query_fingerprint(matched.as_)
                or effective_view_security(new_def) != effective_view_security(matched)
            ):
                _push_drop(operations, matched, "caution")
                _push_create(operations, new_def, "caution")
            else:
                operations.extend(_diff_comment(matched, new_def))
            continue

        if isinstance(new_def, MaterializedViewDefinition) and isinstance(
            matched, MaterializedViewDefinition
        ):
            changed_views.append((matched, new_def))
            continue

        if isinstance(new_def, DictionaryDefinition) and isinstance(
            matched, DictionaryDefinition
        ):
            operations.extend(_diff_dictionary(matched, new_def))
            continue

        if type(new_def) is not type(matched):
            _push_drop(operations, matched, "danger")

    for new_def in new_canonical:
        key = definition_key(new_def)
        existing = old_map.get(key)
        if existing is not None and type(existing) is type(new_def):
            continue
        databases_to_create.add(new_def.database)
        _push_create(operations, new_def, "safe")

    if changed_views:
        old_graph = build_dependency_graph(old_canonical, renamed)
        operations.extend(
            _diff_materialized_views(
                changed_views, operations, changed_objects, old_graph, create_graph
            )
        )

    for database in sorted(databases_to_create):
        _push_create_database(operations, database, "safe")

    # The sort is stable, so operations that share a key keep the order
    # _diff_tables pushed them in: a column's REMOVE DEFAULT before its MODIFY COLUMN.
    operations.sort(key=lambda op: (_rank(op), _alter_rank(op), op.key))
    operations = _order_operations(
        operations,
        drop=invert_dependency_graph(build_dependency_graph(old_canonical)),
        create=create_graph,
        previous=old_canonical,
        next_=new_canonical,
    )
    # The CLI groups them after it adds renames, which change the order.
    if not defer_type_change_groups:
        operations = group_type_changes(operations, previous=old_canonical, next_=new_canonical)

    counts: dict[RiskLevel, int] = {"safe": 0, "caution": 0, "danger": 0}
    for op in operations:
        counts[op.risk] = counts[op.risk] + 1

    rename_suggestions.sort(key=lambda s: (f"{s.database}.{s.table}", s.from_, s.to))

    return MigrationPlan.model_validate(
        {
            "operations": [op.model_dump(by_alias=True) for op in operations],
            "riskSummary": _RiskSummary(
                safe=counts["safe"], caution=counts["caution"], danger=counts["danger"]
            ).model_dump(),
            "renameSuggestions": [s.model_dump(by_alias=True) for s in rename_suggestions],
        }
    )
