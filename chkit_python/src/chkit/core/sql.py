"""Render canonical schema definitions to ClickHouse DDL."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, TypeAlias

from pydantic import TypeAdapter

from chkit.core.codec import codec_fingerprint, render_codec
from chkit.core.column_default import nullable_column_type, render_default
from chkit.core.constraint import constraint_expression, constraint_kind, render_constraint
from chkit.core.engine import is_merge_tree_engine, supports_sort_order
from chkit.core.identifier import quote_identifier, render_qualified_name
from chkit.core.kafka import is_kafka_engine, render_kafka_setting
from chkit.core.key_clause import (
    is_plain_column_reference,
    key_clause_fingerprint,
    normalize_key_columns,
)
from chkit.core.model import (
    ColumnDefinition,
    DictionaryAttribute,
    DictionaryDefinition,
    MaterializedViewDefinition,
    MaterializedViewRefresh,
    ProjectionDefinition,
    SchemaDefinition,
    SkipIndexBloomFilter,
    SkipIndexDefinition,
    SkipIndexMinmax,
    SkipIndexRaw,
    SkipIndexSet,
    SkipIndexTokenBF,
    SkipIndexVectorSimilarity,
    TableConstraintDefinition,
    TableDefinition,
    TableRef,
    ViewDefinition,
)
from chkit.core.projection import render_projection_body
from chkit.core.sql_lexer import js_trim
from chkit.core.sql_normalizer import (
    escape_quoted_cr,
    normalize_sql_fragment,
    sql_expression_fingerprint,
    view_query_fingerprint,
)
from chkit.core.table_settings import render_setting_value
from chkit.core.text_index import TEXT_INDEX_GRANULARITY, render_text_index_type
from chkit.core.validate import assert_valid_definitions
from chkit.core.vector_index import render_vector_index_type

_COLUMN_ADAPTER: TypeAdapter[ColumnDefinition] = TypeAdapter(ColumnDefinition)
_INDEX_ADAPTER: TypeAdapter[SkipIndexDefinition] = TypeAdapter(SkipIndexDefinition)
_PROJECTION_ADAPTER: TypeAdapter[ProjectionDefinition] = TypeAdapter(ProjectionDefinition)

ColumnInput: TypeAlias = ColumnDefinition | Mapping[str, Any]
IndexInput: TypeAlias = SkipIndexDefinition | Mapping[str, Any]
ProjectionInput: TypeAlias = ProjectionDefinition | Mapping[str, Any]


def _normalize_column(column: ColumnInput) -> ColumnDefinition:
    if isinstance(column, Mapping):
        return _COLUMN_ADAPTER.validate_python(dict(column))
    return column


def _normalize_index(index: IndexInput) -> SkipIndexDefinition:
    if isinstance(index, Mapping):
        return _INDEX_ADAPTER.validate_python(dict(index))
    return index


def _normalize_projection(projection: ProjectionInput) -> ProjectionDefinition:
    if isinstance(projection, Mapping):
        return _PROJECTION_ADAPTER.validate_python(dict(projection))
    return projection


def _comment_literal(comment: str) -> str:
    """A comment as a ClickHouse string literal.

    ClickHouse reads backslash escapes in string literals, so a backslash is
    doubled as well as a quote; the server then stores exactly the schema's text.
    """
    escaped = comment.replace("\\", "\\\\").replace("'", "''")
    return f"'{escaped}'"


def _render_column(col: ColumnDefinition) -> str:
    out = f"{quote_identifier(col.name)} {render_column_type(col)}"
    if col.default is not None:
        out += f" {col.default_kind or 'DEFAULT'} {render_default(col.default)}"
    elif col.default_kind == "EPHEMERAL":
        out += " EPHEMERAL"
    if col.comment is not None and len(col.comment) > 0:
        out += f" COMMENT {_comment_literal(col.comment)}"
    if col.codec is not None:
        out += f" {render_codec(col.codec)}"
    return out


def render_column_type(column: ColumnDefinition) -> str:
    """A column's type as chkit renders it in DDL (TS ``renderColumnType``)."""
    type_ = js_trim(str(column.type))
    return nullable_column_type(type_) if column.nullable else type_


def column_codec_fingerprint(column: ColumnInput) -> str:
    """A column codec compared using its rendered type, including Nullable."""
    col = _normalize_column(column)
    return codec_fingerprint(col.codec, render_column_type(col))


def column_type_fingerprint(column: ColumnDefinition) -> str:
    """A column type in comparison form (TS ``columnTypeFingerprint``): its
    tokens, so ``Decimal(10,2)`` equals the ``Decimal(10, 2)`` ClickHouse stores,
    while text inside quotes (an Enum label, a time zone) is compared as
    written. Only for comparing: chkit renders and stores the type as declared."""
    return sql_expression_fingerprint(render_column_type(column))


def render_key_clause_columns(columns: list[str], column_names: set[str]) -> str:
    """Key clause columns as chkit renders them in DDL (TS ``renderKeyClauseColumns``)."""
    # Quote a token when it names a declared column (including names that need
    # quoting like `user-id`) or is a bare identifier. Only true expressions
    # (e.g. `toStartOfHour(ts)`) are emitted verbatim.
    return ", ".join(
        quote_identifier(c) if c in column_names or is_plain_column_reference(c) else c
        for c in normalize_key_columns(columns, column_names)
    )


def key_fingerprint(definition: TableDefinition, keys: list[str] | None) -> str:
    """A key (``order_by``, ``primary_key``, ``unique_key``) in comparison form.

    Its tokens as chkit renders them, so whitespace, identifier quoting and how
    the parts are split across entries (``['cityHash64(a', 'b)']``) carry no
    meaning (#176, #178), while a declared column named ``a, b`` stays one name
    rather than reading as columns ``a`` and ``b`` (#558). String literals compare
    by value, since ClickHouse prints a raw tab as ``\\t``. The planner and the
    cutover compare keys through it, so they agree on whether a key changed.
    """
    column_names = {column.name for column in definition.columns}
    sql = escape_quoted_cr(render_key_clause_columns(keys or [], column_names))
    # A string here means the literals' spelling can matter, as in a `::` cast.
    literal_values = not isinstance(view_query_fingerprint(sql), str)
    return key_clause_fingerprint(sql, literal_values=literal_values)


def _render_index_type(idx: SkipIndexDefinition) -> str:  # noqa: PLR0911
    if idx.type == "text":
        return render_text_index_type(idx)
    if isinstance(idx, SkipIndexVectorSimilarity):
        return render_vector_index_type(idx)
    if isinstance(idx, SkipIndexRaw):
        return normalize_sql_fragment(idx.raw_type)
    if isinstance(idx, SkipIndexMinmax):
        return "minmax"
    if isinstance(idx, SkipIndexSet):
        return f"set({idx.max_rows})"
    if isinstance(idx, SkipIndexBloomFilter):
        rate = idx.false_positive_rate
        return "bloom_filter" if rate is None else f"bloom_filter({rate})"
    if isinstance(idx, SkipIndexTokenBF):
        return f"tokenbf_v1({idx.size_bytes}, {idx.hash_functions}, {idx.random_seed})"
    # SkipIndexNgramBF is the only remaining variant in the discriminated union.
    return (
        f"ngrambf_v1({idx.ngram_size}, {idx.size_bytes}, {idx.hash_functions}, "
        f"{idx.random_seed})"
    )


def _render_settings_clause(settings: dict[str, str | int | float | bool]) -> str:
    parts = [f"{k} = {render_setting_value(v)}" for k, v in settings.items()]
    return ", ".join(parts)


def _render_projection(p: ProjectionDefinition) -> str:
    return f"PROJECTION {quote_identifier(p.name)} {render_projection_body(p)}"


def _render_index_line(idx: SkipIndexDefinition) -> str:
    return (
        f"INDEX {quote_identifier(idx.name)} ({idx.expression}) "
        f"TYPE {_render_index_type(idx)} GRANULARITY "
        f"{TEXT_INDEX_GRANULARITY if idx.type == 'text' else idx.granularity}"
    )


def _render_table_sql(definition: TableDefinition) -> str:
    columns = [_render_column(c) for c in definition.columns]
    indexes_block = [_render_index_line(idx) for idx in (definition.indexes or [])]
    constraints_block = [render_constraint(c) for c in (definition.constraints or [])]
    projections_block = [_render_projection(p) for p in (definition.projections or [])]
    body = ",\n  ".join(columns + indexes_block + constraints_block + projections_block)

    column_names = {column.name for column in definition.columns}
    clauses: list[str] = []

    def key(columns: list[str] | None) -> str:
        return escape_quoted_cr(render_key_clause_columns(columns or [], column_names))

    # Only engines that support sort order take key clauses; ClickHouse rejects
    # them on Distributed, Memory, Null, Kafka and the like. MergeTree always
    # gets PRIMARY KEY/ORDER BY (an empty key is `()`), other engines only the
    # keys they set.
    if supports_sort_order(definition.engine):
        merge_tree = is_merge_tree_engine(definition.engine)
        if definition.partition_by is not None:
            clauses.append(f"PARTITION BY {definition.partition_by}")
        if merge_tree or definition.primary_key:
            clauses.append(f"PRIMARY KEY ({key(definition.primary_key)})")
        if merge_tree or definition.order_by:
            clauses.append(f"ORDER BY ({key(definition.order_by)})")
    if definition.unique_key is not None and len(definition.unique_key) > 0:
        clauses.append(f"UNIQUE KEY ({key(definition.unique_key)})")
    if definition.ttl is not None:
        clauses.append(f"TTL {escape_quoted_cr(definition.ttl)}")
    if definition.settings is not None and len(definition.settings) > 0:
        rendered_settings = (
            ", ".join(
                f"{key} = {render_kafka_setting(value)}"
                for key, value in definition.settings.items()
            )
            if is_kafka_engine(definition.engine)
            else _render_settings_clause(definition.settings)
        )
        clauses.append(f"SETTINGS {rendered_settings}")
    if definition.comment is not None and len(definition.comment) > 0:
        clauses.append(f"COMMENT {_comment_literal(definition.comment)}")

    return (
        f"CREATE TABLE IF NOT EXISTS "
        f"{render_qualified_name(definition.database, definition.name)}\n"
        f"(\n  {body}\n) ENGINE = {definition.engine}\n"
        f"{chr(10).join(clauses)};"
    )


# Before `AS`, where ClickHouse itself stores it: after the query, the parser
# would read `COMMENT` as an alias of a trailing `FROM <table>`.
def _render_view_comment(comment: str | None) -> str:
    if comment is None or len(comment) == 0:
        return ""
    return f" COMMENT {_comment_literal(comment)}"


def _render_view_security(definition: ViewDefinition | MaterializedViewDefinition) -> str:
    clause = ""
    if definition.definer is not None:
        user = definition.definer
        clause = f" DEFINER = {user if user == 'CURRENT_USER' else quote_identifier(user)}"
    if definition.sql_security is not None:
        clause += f" SQL SECURITY {definition.sql_security}"
    return clause


def _render_view_sql(definition: ViewDefinition) -> str:
    return (
        f"CREATE VIEW IF NOT EXISTS {render_qualified_name(definition.database, definition.name)}"
        f"{_render_view_security(definition)}{_render_view_comment(definition.comment)}"
        f" AS\n{definition.as_};"
    )


def _render_refresh_settings(settings: dict[str, str | int | float]) -> str:
    parts: list[str] = []
    for k, v in settings.items():
        if isinstance(v, str):
            escaped = v.replace("'", "''")
            parts.append(f"{k} = '{escaped}'")
        else:
            parts.append(f"{k} = {v}")
    return ", ".join(parts)


def _render_depends_on(depends_on: list[TableRef]) -> str:
    return ", ".join(render_qualified_name(d.database, d.name) for d in depends_on)


def _render_refresh_clause(refresh: MaterializedViewRefresh) -> str:
    parts: list[str] = []
    if refresh.every is not None:
        parts.append(f"REFRESH EVERY {refresh.every}")
    elif refresh.after is not None:
        parts.append(f"REFRESH AFTER {refresh.after}")
    if refresh.offset is not None:
        parts.append(f"OFFSET {refresh.offset}")
    if refresh.randomize is not None:
        parts.append(f"RANDOMIZE FOR {refresh.randomize}")
    if refresh.depends_on is not None and len(refresh.depends_on) > 0:
        parts.append(f"DEPENDS ON {_render_depends_on(refresh.depends_on)}")
    if refresh.settings is not None and len(refresh.settings) > 0:
        parts.append(f"SETTINGS {_render_refresh_settings(refresh.settings)}")
    if refresh.append:
        parts.append("APPEND")
    return " ".join(parts)


def _render_materialized_view_sql(definition: MaterializedViewDefinition) -> str:
    header = (
        f"CREATE MATERIALIZED VIEW IF NOT EXISTS "
        f"{render_qualified_name(definition.database, definition.name)}"
    )
    refresh_block = (
        f"\n{_render_refresh_clause(definition.refresh)}"
        if definition.refresh is not None
        else ""
    )
    to_clause = f" TO {render_qualified_name(definition.to.database, definition.to.name)}"
    empty_clause = " EMPTY" if (definition.refresh is not None and definition.refresh.empty) else ""
    return (
        f"{header}{refresh_block}{to_clause}{empty_clause}"
        f"{_render_view_security(definition)}{_render_view_comment(definition.comment)}"
        f" AS\n{definition.as_};"
    )


def render_alter_modify_refresh(definition: MaterializedViewDefinition) -> str:
    if definition.refresh is None:
        msg = (
            f"Cannot render MODIFY REFRESH for "
            f"{definition.database}.{definition.name}: refresh is not set"
        )
        raise ValueError(msg)
    clause = _render_refresh_clause(definition.refresh)
    name = render_qualified_name(definition.database, definition.name)
    return f"ALTER TABLE {name} MODIFY {clause};"


def render_alter_modify_query(definition: MaterializedViewDefinition) -> str:
    """Render ALTER TABLE ... MODIFY QUERY, which replaces a materialized view's query in place."""
    name = render_qualified_name(definition.database, definition.name)
    return f"ALTER TABLE {name} MODIFY QUERY\n{definition.as_};"


def _render_dictionary_attribute(attr: DictionaryAttribute) -> str:
    out = f"{quote_identifier(attr.name)} {attr.type}"
    if attr.expression is not None:
        out += f" EXPRESSION {attr.expression}"
    elif attr.default is not None:
        out += f" DEFAULT {render_default(attr.default)}"
    if attr.hierarchical:
        out += " HIERARCHICAL"
    if attr.bidirectional:
        out += " BIDIRECTIONAL"
    if attr.injective:
        out += " INJECTIVE"
    if attr.is_object_id:
        out += " IS_OBJECT_ID"
    return out


def _render_dictionary_range_column(column: str, column_names: set[str]) -> str:
    if column in column_names or is_plain_column_reference(column):
        return quote_identifier(column)
    return column


def _render_dictionary_settings(settings: dict[str, str | int | float]) -> str:
    parts: list[str] = []
    for key, value in settings.items():
        if isinstance(value, str):
            escaped = value.replace("'", "''")
            parts.append(f"{key} = '{escaped}'")
        else:
            parts.append(f"{key} = {value}")
    return ", ".join(parts)


def render_dictionary_sql(definition: DictionaryDefinition, replace: bool = False) -> str:
    verb = (
        "CREATE OR REPLACE DICTIONARY" if replace else "CREATE DICTIONARY IF NOT EXISTS"
    )
    attrs = ",\n  ".join(
        _render_dictionary_attribute(a) for a in definition.attributes
    )
    column_names = {attribute.name for attribute in definition.attributes}
    pk = render_key_clause_columns(definition.primary_key, column_names)
    clauses = [
        f"PRIMARY KEY {pk}",
        f"SOURCE({definition.source})",
        f"LAYOUT({definition.layout})",
        f"LIFETIME({definition.lifetime})",
    ]
    if definition.range is not None:
        min_col = _render_dictionary_range_column(definition.range.min, column_names)
        max_col = _render_dictionary_range_column(definition.range.max, column_names)
        clauses.append(f"RANGE(MIN {min_col} MAX {max_col})")
    if definition.settings is not None and len(definition.settings) > 0:
        clauses.append(f"SETTINGS({_render_dictionary_settings(definition.settings)})")
    if definition.comment:
        clauses.append(f"COMMENT {_comment_literal(definition.comment)}")
    return (
        f"{verb} {render_qualified_name(definition.database, definition.name)}\n"
        f"(\n  {attrs}\n)\n{chr(10).join(clauses)};"
    )


def to_create_sql(definition: SchemaDefinition) -> str:
    assert_valid_definitions([definition])
    if isinstance(definition, TableDefinition):
        return _render_table_sql(definition)
    if isinstance(definition, ViewDefinition):
        return _render_view_sql(definition)
    if isinstance(definition, DictionaryDefinition):
        return render_dictionary_sql(definition)
    return _render_materialized_view_sql(definition)


def render_alter_add_column(definition: TableDefinition, column: ColumnInput) -> str:
    normalized = _normalize_column(column)
    return (
        f"ALTER TABLE {render_qualified_name(definition.database, definition.name)} "
        f"ADD COLUMN IF NOT EXISTS {_render_column(normalized)};"
    )


def render_alter_modify_column(definition: TableDefinition, column: ColumnInput) -> str:
    normalized = _normalize_column(column)
    return (
        f"ALTER TABLE {render_qualified_name(definition.database, definition.name)} "
        f"MODIFY COLUMN {_render_column(normalized)};"
    )


def render_alter_comment_column(definition: TableDefinition, column: ColumnDefinition) -> str:
    """Set a column comment without restating the column's type."""
    return (
        f"ALTER TABLE {render_qualified_name(definition.database, definition.name)} "
        f"COMMENT COLUMN {quote_identifier(column.name)} {_comment_literal(column.comment or '')};"
    )


def render_alter_remove_column_comment(definition: TableDefinition, column_name: str) -> str:
    """MODIFY COLUMN without COMMENT keeps the old comment, so removing it is a statement."""
    return (
        f"ALTER TABLE {render_qualified_name(definition.database, definition.name)} "
        f"MODIFY COLUMN {quote_identifier(column_name)} REMOVE COMMENT;"
    )


def render_alter_modify_comment(definition: SchemaDefinition) -> str:
    """Set the comment of a table, view, materialized view or dictionary in place.

    ``''`` removes it, so a comment change never recreates the object.
    """
    return (
        f"ALTER TABLE {render_qualified_name(definition.database, definition.name)} "
        f"MODIFY COMMENT {_comment_literal(definition.comment or '')};"
    )


def render_alter_remove_column_expression(
    definition: TableDefinition, column: ColumnDefinition, previous: ColumnDefinition
) -> str | None:
    """MODIFY COLUMN without an expression keeps the old one, so dropping it needs a REMOVE.

    It must run before the MODIFY: in one statement ClickHouse casts the retained
    default to the new type first, so ``'abc'`` -> UInt64 fails.
    """
    if previous.default is None or column.default is not None or column.default_kind == "EPHEMERAL":
        return None
    return (
        f"ALTER TABLE {render_qualified_name(definition.database, definition.name)} "
        f"MODIFY COLUMN {quote_identifier(column.name)} "
        f"REMOVE {previous.default_kind or 'DEFAULT'};"
    )


def render_alter_drop_column(definition: TableDefinition, column_name: str) -> str:
    return (
        f"ALTER TABLE {render_qualified_name(definition.database, definition.name)} "
        f"DROP COLUMN IF EXISTS {quote_identifier(column_name)};"
    )


def render_alter_remove_codec(definition: TableDefinition, column_name: str) -> str:
    return (
        f"ALTER TABLE {render_qualified_name(definition.database, definition.name)} "
        f"MODIFY COLUMN {quote_identifier(column_name)} REMOVE CODEC;"
    )


def render_alter_add_index(definition: TableDefinition, index: IndexInput) -> str:
    normalized = _normalize_index(index)
    return (
        f"ALTER TABLE {render_qualified_name(definition.database, definition.name)} "
        f"ADD INDEX IF NOT EXISTS {quote_identifier(normalized.name)} ({normalized.expression}) "
        f"TYPE {_render_index_type(normalized)} GRANULARITY "
        f"{TEXT_INDEX_GRANULARITY if normalized.type == 'text' else normalized.granularity};"
    )


def render_alter_drop_index(definition: TableDefinition, index_name: str) -> str:
    return (
        f"ALTER TABLE {render_qualified_name(definition.database, definition.name)} "
        f"DROP INDEX IF EXISTS {quote_identifier(index_name)};"
    )


def render_alter_add_constraint(
    definition: TableDefinition, constraint: TableConstraintDefinition
) -> str:
    return (
        f"ALTER TABLE {render_qualified_name(definition.database, definition.name)} "
        f"ADD CONSTRAINT IF NOT EXISTS {quote_identifier(constraint.name)} "
        f"{constraint_kind(constraint)} {constraint_expression(constraint)};"
    )


def render_alter_drop_constraint(definition: TableDefinition, constraint_name: str) -> str:
    return (
        f"ALTER TABLE {render_qualified_name(definition.database, definition.name)} "
        f"DROP CONSTRAINT IF EXISTS {quote_identifier(constraint_name)};"
    )


def render_alter_add_projection(
    definition: TableDefinition, projection: ProjectionInput
) -> str:
    normalized = _normalize_projection(projection)
    return (
        f"ALTER TABLE {render_qualified_name(definition.database, definition.name)} "
        f"ADD PROJECTION IF NOT EXISTS {quote_identifier(normalized.name)} "
        f"{render_projection_body(normalized)};"
    )


def render_alter_drop_projection(definition: TableDefinition, projection_name: str) -> str:
    return (
        f"ALTER TABLE {render_qualified_name(definition.database, definition.name)} "
        f"DROP PROJECTION IF EXISTS {quote_identifier(projection_name)};"
    )


def render_alter_modify_setting(
    definition: TableDefinition, key: str, value: str | int | float | bool
) -> str:
    return (
        f"ALTER TABLE {render_qualified_name(definition.database, definition.name)} "
        f"MODIFY SETTING {key} = {render_setting_value(value)};"
    )


def render_alter_reset_setting(definition: TableDefinition, key: str) -> str:
    name = render_qualified_name(definition.database, definition.name)
    return f"ALTER TABLE {name} RESET SETTING {key};"


def render_alter_modify_ttl(definition: TableDefinition, ttl: str | None) -> str:
    name = render_qualified_name(definition.database, definition.name)
    if ttl is None:
        return f"ALTER TABLE {name} REMOVE TTL;"
    return f"ALTER TABLE {name} MODIFY TTL {escape_quoted_cr(ttl)};"
