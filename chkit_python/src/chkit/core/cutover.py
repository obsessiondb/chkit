"""Zero-downtime cutover of a structural table change (``chkit generate --cutover``).

Port of TS ``packages/core/src/cutover.ts``. Writers keep inserting into the
table the whole time:

1. Create a shadow table with the new definition and a mirror materialized
   view ``FROM <table> TO <shadow>``, so every INSERT that starts from now on
   is written to both tables.
2. Wait until every INSERT that was already running has finished: those built
   their pipeline before the mirror existed and are not mirrored.
3. Snapshot the table's parts into a frozen copy (``ATTACH PARTITION ALL``,
   hard links) and wait for the INSERTs running at that moment, so every
   mirrored row of the snapshot has reached the shadow.
4. Copy the snapshot rows whose unique key is not in the shadow yet.
5. Verify per key that the shadow holds exactly the snapshot's rows.
6. ``EXCHANGE TABLES`` the table and the shadow, then drop the mirror.
7. Reconcile: an INSERT builds its pipeline a few names at a time, so one
   that starts at the instant of the swap can resolve the table before it and
   the rest after it. It then writes its rows only to the old table: once,
   without running any view, or twice, with the views having run (the mirror
   wrote the second copy back to the old table). Once no INSERT runs that
   could still do that, the rows of the old table whose key the new one lacks
   are added to it: rows held once by an INSERT, which runs the table's
   materialized views; rows held twice by ATTACH PARTITION from a staging
   table, which does not run them a second time.
8. The old table is kept as ``<table>_previous`` or dropped; the snapshot is
   dropped.

The unique key is the boundary between mirrored and copied rows, so the
cutover requires it: no INSERT may reuse a key that already exists.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Final, Literal, TypeAlias

from chkit.core.canonical import canonicalize_definition
from chkit.core.engine import engine_name
from chkit.core.identifier import quote_identifier, render_qualified_name
from chkit.core.kafka import is_kafka_engine
from chkit.core.key_clause import split_top_level_comma
from chkit.core.model import (
    ChxValidationError,
    ColumnDefinition,
    MigrationOperation,
    SchemaDefinition,
    SettingValue,
    TableDefinition,
    TableRetainedBy,
    ValidationIssue,
)
from chkit.core.read_settings import STRICT_READ_SETTINGS
from chkit.core.sql import (
    column_type_fingerprint,
    key_fingerprint,
    render_column_type,
    to_create_sql,
)
from chkit.core.sql_lexer import (
    SQLToken,
    identifier_name,
    is_js_space,
    is_trivia,
    iter_sql_tokens,
    js_trim,
    tokenize_sql,
)
from chkit.core.table_settings import (
    DEFAULT_INDEX_GRANULARITY,
    declared_readonly_settings,
    readonly_settings_expected_sql,
    readonly_settings_fingerprint,
    readonly_settings_layout_sql,
    render_setting_value,
)
from chkit.core.validate import assert_snapshot_setting_keys

CutoverCopyMode: TypeAlias = Literal["migration", "backfill"]
CutoverOldTableMode: TypeAlias = Literal["keep", "drop"]

CUTOVER_COPY_MODES: Final[tuple[CutoverCopyMode, ...]] = ("migration", "backfill")
CUTOVER_OLD_TABLE_MODES: Final[tuple[CutoverOldTableMode, ...]] = ("keep", "drop")

_PLAIN_MERGE_TREE_ENGINES: Final = frozenset(
    {"MergeTree", "ReplicatedMergeTree", "SharedMergeTree"}
)
# Engines whose writers stream batches from a background thread, not from a
# query in system.processes, so the insert barrier cannot see them.
_STREAMING_ENGINES: Final = frozenset(
    {
        "Kafka",
        "RabbitMQ",
        "NATS",
        "FileLog",
        "S3Queue",
        "AzureQueue",
        "ObjectStorageQueue",
        "Redis",
    }
)
_COMMENT_PREFIX: Final = "chkit cutover "
_CLICKHOUSE_EXTRA_SPACE: Final = frozenset("\u0085\u180e\u200b\u200c\u200d\u2060")
_REPLICATED_PATH: Final = re.compile(r"^\s*\w+\s*\(\s*'((?:[^'\\]|\\.)*)'")

@dataclass(frozen=True)
class CutoverRequest:
    database: str
    table: str
    # Columns that identify a row; no two rows ever share them.
    key: list[str]


@dataclass(frozen=True)
class CutoverOptions:
    copy: CutoverCopyMode
    old_table: CutoverOldTableMode
    # YYYYMMDDHHMMSS, makes the temporary object names unique per cutover.
    stamp: str
    # clickhouse.cluster: DDL runs ON CLUSTER and data steps run on every shard.
    cluster: str | None = None
    # clickhouse.indexGranularity: what a table without index_granularity
    # stores. 8192 when None.
    index_granularity: int | None = None


@dataclass(frozen=True)
class CutoverNames:
    # Created with the new definition; after the swap it holds the old table.
    shadow: str
    mirror: str
    snapshot: str
    # Holds the rows the swap left behind in the old table, until they are
    # attached to the new one.
    reconcile: str
    # Final name of the old table with --cutover-old keep.
    previous: str


@dataclass(frozen=True)
class CutoverMetadata:
    """Stored as the snapshot table's comment; ``plugin backfill --cutover`` reads it."""

    database: str
    table: str
    shadow: str
    snapshot: str
    key: list[str]
    columns: list[str]


@dataclass(frozen=True)
class PlannedCutover:
    request: CutoverRequest
    options: CutoverOptions
    names: CutoverNames
    # Columns copied and mirrored, with Nested columns listed as their flattened leaves.
    columns: list[str]
    operations: list[MigrationOperation]
    # With --cutover-old keep, the old definition as <table>_previous.
    retained: TableDefinition | None


def cutover_names(table: str, stamp: str) -> CutoverNames:
    shadow = f"{table}__cutover_{stamp}"
    return CutoverNames(
        shadow=shadow,
        mirror=f"{shadow}_mirror",
        snapshot=f"{shadow}_snapshot",
        reconcile=f"{shadow}_reconcile",
        previous=f"{table}_previous",
    )


def parse_cutover_request(value: str) -> CutoverRequest:
    """Parses ``db.table=col[,col...]`` from ``--cutover``."""
    eq = value.find("=")
    target = js_trim(value if eq == -1 else value[:eq])
    key_part = "" if eq == -1 else value[eq + 1 :]
    dot = target.find(".")
    database = "" if dot == -1 else js_trim(target[:dot])
    table = "" if dot == -1 else js_trim(target[dot + 1 :])
    if not database or not table:
        msg = (
            f'Invalid --cutover "{value}". '
            "Expected <database>.<table>=<key column>[,<key column>...]."
        )
        raise ValueError(msg)
    key = [column for column in (js_trim(part) for part in key_part.split(",")) if column]
    if not key:
        msg = (
            f"--cutover {target} needs the columns that identify a row: "
            f"--cutover {target}=<column>[,<column>...]. "
            "A zero-downtime cutover tells copied rows from mirrored rows by that key, "
            "so no two rows may share it."
        )
        raise ValueError(msg)
    return CutoverRequest(database=database, table=table, key=key)


def format_cutover_metadata(metadata: CutoverMetadata) -> str:
    payload = {
        "chkitCutover": 1,
        "database": metadata.database,
        "table": metadata.table,
        "shadow": metadata.shadow,
        "snapshot": metadata.snapshot,
        "key": metadata.key,
        "columns": metadata.columns,
    }
    return _COMMENT_PREFIX + json.dumps(payload, separators=(",", ":"), ensure_ascii=False)


def parse_cutover_metadata(comment: str) -> CutoverMetadata | None:
    """Reads the metadata a cutover stores as its snapshot table's comment, if it is one."""
    if not comment.startswith(_COMMENT_PREFIX):
        return None
    try:
        parsed = json.loads(comment[len(_COMMENT_PREFIX) :])
    except ValueError:
        return None
    if not isinstance(parsed, dict) or parsed.get("chkitCutover") != 1:
        return None
    strings = ("database", "table", "shadow", "snapshot")
    if not all(isinstance(parsed.get(field), str) for field in strings):
        return None
    if not isinstance(parsed.get("key"), list) or not isinstance(parsed.get("columns"), list):
        return None
    return CutoverMetadata(
        database=parsed["database"],
        table=parsed["table"],
        shadow=parsed["shadow"],
        snapshot=parsed["snapshot"],
        key=[str(column) for column in parsed["key"]],
        columns=[str(column) for column in parsed["columns"]],
    )


def plan_cutover(
    *,
    old_def: TableDefinition,
    new_def: TableDefinition,
    request: CutoverRequest,
    options: CutoverOptions,
    definitions: list[SchemaDefinition],
) -> PlannedCutover:
    """Plans the cutover of ``request`` from ``old_def`` to ``new_def``.

    ``definitions`` is the full new schema, read for writers of the table the
    cutover cannot cover. Raises ``ChxValidationError`` (``cutover_unsupported``)
    when the change cannot be cut over safely.
    """
    index_granularity = options.index_granularity or DEFAULT_INDEX_GRANULARITY
    assert_snapshot_setting_keys(old_def)
    # Canonical: a MergeTree table has its index_granularity filled in.
    old_canonical = _canonical_table(old_def, index_granularity)
    new_canonical = _canonical_table(new_def, index_granularity)
    names = cutover_names(request.table, options.stamp)
    declared_columns = _assert_cutover_supported(
        old_def=old_canonical,
        new_def=new_canonical,
        input_columns=[*old_def.columns, *new_def.columns],
        request=request,
        options=options,
        definitions=definitions,
        names=names,
    )
    copied = [column for column in old_canonical.columns if column.name in declared_columns]
    columns = [name for column in copied for name, _ in _column_leaves(column)]
    snapshot_from_schema = _snapshot_from_definition(old_canonical)
    sql = _create_cutover_sql(
        database=request.database,
        table=request.table,
        names=names,
        columns=columns,
        copied_columns=declared_columns,
        old_columns=old_canonical.columns,
        old_engine=engine_name(old_canonical.engine),
        snapshot_from_definition=snapshot_from_schema,
        flatten_nested_version_reason=_flatten_nested_version_reason(
            old_canonical, new_canonical, snapshot_from_schema
        ),
        key=request.key,
        cluster=options.cluster,
        readonly_settings=declared_readonly_settings(
            old_canonical.settings, new_canonical.settings
        ),
        old_settings=old_canonical.settings,
        index_granularity=index_granularity,
    )
    metadata = CutoverMetadata(
        database=request.database,
        table=request.table,
        shadow=names.shadow,
        snapshot=names.snapshot,
        key=list(request.key),
        columns=columns,
    )
    operations = _build_operations(
        old_def=old_canonical,
        new_def=new_canonical,
        request=request,
        options=options,
        names=names,
        sql=sql,
        metadata=metadata,
    )
    retained = (
        old_def.model_copy(
            update={
                "name": names.previous,
                "renamed_from": None,
                "retained_by": TableRetainedBy(cutover=f"{request.database}.{request.table}"),
            }
        )
        if options.old_table == "keep"
        else None
    )
    return PlannedCutover(
        request=request,
        options=options,
        names=names,
        columns=columns,
        operations=operations,
        retained=retained,
    )


def _op(
    type_: str,
    key: str,
    risk: str,
    sql: str,
    *,
    mode: str | None = None,
    before_retry: str | None = None,
    warning: str | None = None,
) -> MigrationOperation:
    return MigrationOperation.model_validate(
        {
            "type": type_,
            "key": key,
            "risk": risk,
            "sql": sql,
            "mode": mode,
            "beforeRetry": before_retry,
            "warning": warning,
        }
    )


def _build_operations(
    *,
    old_def: TableDefinition,
    new_def: TableDefinition,
    request: CutoverRequest,
    options: CutoverOptions,
    names: CutoverNames,
    sql: _CutoverSql,
    metadata: CutoverMetadata,
) -> list[MigrationOperation]:
    database = request.database
    table_key = f"table:{database}.{request.table}"

    def step_key(step: str) -> str:
        return f"{table_key}:cutover:{step}"

    shadow_def = _without_rename(new_def).model_copy(update={"name": names.shadow})
    operations = [
        _op("cutover_validate", step_key("start"), "caution", sql.validate_start),
        _op(
            "create_table",
            f"table:{database}.{names.shadow}",
            "safe",
            _create_cutover_table_sql(shadow_def),
        ),
        _op(
            "create_materialized_view",
            f"materialized_view:{database}.{names.mirror}",
            "caution",
            sql.create_mirror,
            warning=(
                f"From here on every INSERT into {database}.{request.table} is also "
                f"written to {database}.{names.shadow}. No INSERT may reuse a key "
                f"({', '.join(request.key)}) that already exists, and no mutation "
                "(ALTER UPDATE/DELETE, lightweight DELETE, TRUNCATE, partition operations) "
                f"may run on {database}.{request.table} until the cutover migration completes."
            ),
        ),
        _op(
            "cutover_wait_for_inserts",
            step_key("mirror_barrier"),
            "safe",
            sql.insert_barrier,
            mode="barrier",
        ),
        _op(
            "create_table",
            f"table:{database}.{names.snapshot}",
            "safe",
            _create_snapshot_sql(
                old_def=old_def,
                request=request,
                names=names,
                metadata=metadata,
            ),
        ),
        _op(
            "cutover_snapshot",
            step_key("snapshot"),
            "caution",
            sql.attach_snapshot,
            before_retry=sql.truncate_snapshot,
        ),
        _op(
            "cutover_wait_for_inserts",
            step_key("snapshot_barrier"),
            "safe",
            sql.insert_barrier,
            mode="barrier",
        ),
    ]

    # Replicated tables apply parts asynchronously on the other replicas: the
    # copy and the verification read whichever replica cluster() picks.
    def sync_replicas(step: str) -> list[MigrationOperation]:
        return [
            _op(
                "cutover_sync_replicas",
                step_key(f"{step}_{'snapshot' if index == 0 else 'shadow'}"),
                "safe",
                statement,
            )
            for index, statement in enumerate(sql.sync_replicas)
        ]

    operations.extend(sync_replicas("sync_before_copy"))
    if options.copy == "migration":
        operations.append(
            _op("cutover_copy", step_key("copy"), "caution", sql.copy, mode="async")
        )
        operations.extend(sync_replicas("sync_before_verify"))
    operations.extend(
        [
            _op(
                "cutover_verify",
                step_key("verify"),
                "caution",
                sql.verify_after_copy if options.copy == "migration" else sql.verify_backfill,
            ),
            _op(
                "cutover_validate",
                step_key("before_exchange"),
                "caution",
                sql.validate_before_exchange,
            ),
            _op(
                "exchange_tables",
                table_key,
                "caution",
                f"EXCHANGE TABLES {render_qualified_name(database, request.table)} AND "
                f"{render_qualified_name(database, names.shadow)};",
                before_retry=sql.unswapped_guard,
            ),
            _op(
                "drop_materialized_view",
                f"materialized_view:{database}.{names.mirror}",
                "caution",
                f"DROP TABLE IF EXISTS {render_qualified_name(database, names.mirror)} SYNC;",
            ),
            _op(
                "cutover_validate",
                step_key("after_exchange"),
                "caution",
                sql.validate_after_exchange,
            ),
            _op(
                "cutover_wait_for_inserts",
                step_key("exchange_barrier"),
                "safe",
                sql.insert_barrier,
                mode="barrier",
            ),
            *(
                _op(
                    "cutover_sync_replicas",
                    step_key(f"sync_before_reconcile_{'old' if index == 0 else 'new'}"),
                    "safe",
                    statement,
                )
                for index, statement in enumerate(sql.sync_after_exchange)
            ),
            _op(
                "cutover_reconcile",
                step_key("reconcile_unmirrored"),
                "caution",
                sql.reconcile_unmirrored,
                mode="async",
            ),
            _op(
                "create_table",
                f"table:{database}.{names.reconcile}",
                "safe",
                _create_cutover_table_sql(
                    _without_rename(new_def).model_copy(update={"name": names.reconcile}),
                ),
            ),
            _op(
                "cutover_reconcile",
                step_key("reconcile"),
                "caution",
                sql.reconcile,
                mode="async",
                before_retry=sql.truncate_reconcile,
            ),
            _op(
                "cutover_attach",
                step_key("attach_reconciled"),
                "caution",
                sql.attach_reconciled,
                before_retry=sql.not_attached_guard,
            ),
            _op(
                "drop_table",
                f"table:{database}.{names.reconcile}",
                "caution",
                f"DROP TABLE IF EXISTS {render_qualified_name(database, names.reconcile)} SYNC;",
            ),
        ]
    )
    if options.old_table == "keep":
        operations.append(
            _op(
                "alter_table_rename_table",
                f"table:{database}.{names.previous}:rename_table",
                "caution",
                f"RENAME TABLE IF EXISTS {render_qualified_name(database, names.shadow)} TO "
                f"{render_qualified_name(database, names.previous)};",
            )
        )
    else:
        operations.append(
            _op(
                "drop_table",
                f"table:{database}.{names.shadow}",
                "danger",
                f"DROP TABLE IF EXISTS {render_qualified_name(database, names.shadow)} SYNC;",
                before_retry=sql.swapped_guard,
                warning=(
                    f"Drops the pre-cutover table {database}.{names.shadow} (the old "
                    f"{database}.{request.table}). Use --cutover-old keep to retain it as "
                    f"{database}.{names.previous}."
                ),
            )
        )
    operations.append(
        _op(
            "drop_table",
            f"table:{database}.{names.snapshot}",
            "caution",
            f"DROP TABLE IF EXISTS {render_qualified_name(database, names.snapshot)} SYNC;",
        )
    )
    return operations


def _create_cutover_table_sql(definition: TableDefinition) -> str:
    if not _has_nested_columns(definition):
        return to_create_sql(definition)
    columns = []
    for column in definition.columns:
        parts: list[str] = []
        offset = 0
        # Backticks protect delimiters and comments in these names in the migration splitter.
        for field in _nested_fields(column) or []:
            if field.name_span is None:
                continue
            start, end = field.name_span
            # `x``UInt8` would read as one name: keep a backtick type apart.
            gap = " " if column.type[end : end + 1] == "`" else ""
            parts.extend((column.type[offset:start], quote_identifier(field.name), gap))
            offset = end
        if offset:
            parts.append(column.type[offset:])
            columns.append(column.model_copy(update={"type": "".join(parts)}))
        else:
            columns.append(column)
    return to_create_sql(
        definition.model_copy(
            update={
                "columns": columns,
                "settings": {**(definition.settings or {}), "flatten_nested": 1},
            }
        )
    )


def _create_snapshot_sql(
    *,
    old_def: TableDefinition,
    request: CutoverRequest,
    names: CutoverNames,
    metadata: CutoverMetadata,
) -> str:
    """The snapshot is created AS the table, so it gets the table's definition as
    the server stores it. ATTACH PARTITION compares the keys as they are
    written, so before ClickHouse 26.7 a table created with only ORDER BY does
    not attach to one that declares PRIMARY KEY (#524). A Replicated table
    keeps the old definition unless its path in the schema has {uuid}: ClickHouse
    expands {table} when it creates a table, also in a default_replica_path that
    chkit cannot see, so a copy could register at the table's own path. The
    first statement checks that the path the server stores has {uuid} too. TS
    ``createSnapshotSQL``."""
    comment = format_cutover_metadata(metadata)
    if _snapshot_from_definition(old_def):
        return _create_cutover_table_sql(
            _without_rename(old_def).model_copy(
                update={"name": names.snapshot, "comment": comment}
            ),
        )
    return (
        f"CREATE TABLE IF NOT EXISTS {render_qualified_name(request.database, names.snapshot)} "
        f"AS {render_qualified_name(request.database, request.table)}\n"
        f"COMMENT {_string_literal(comment)};"
    )


def _snapshot_from_definition(old_def: TableDefinition) -> bool:
    path = _replicated_path(old_def.engine) or ""
    return engine_name(old_def.engine).startswith("Replicated") and "{uuid}" not in path


@dataclass(frozen=True)
class _CutoverSql:
    validate_start: str
    create_mirror: str
    insert_barrier: str
    attach_snapshot: str
    truncate_snapshot: str
    reconcile: str
    reconcile_unmirrored: str
    truncate_reconcile: str
    attach_reconciled: str
    not_attached_guard: str
    # Empty without a cluster.
    sync_after_exchange: list[str]
    # Empty without a cluster.
    sync_replicas: list[str]
    copy: str
    verify_after_copy: str
    verify_backfill: str
    validate_before_exchange: str
    unswapped_guard: str
    validate_after_exchange: str
    swapped_guard: str


def _create_cutover_sql(
    *,
    database: str,
    table: str,
    names: CutoverNames,
    columns: list[str],
    copied_columns: list[str],
    old_columns: list[ColumnDefinition],
    old_engine: str,
    snapshot_from_definition: bool,
    flatten_nested_version_reason: str | None,
    key: list[str],
    cluster: str | None,
    readonly_settings: list[str],
    old_settings: dict[str, SettingValue] | None,
    index_granularity: int,
) -> _CutoverSql:
    def q(name: str) -> str:
        return render_qualified_name(database, name)

    target = f"{database}.{table}"
    column_list = ", ".join(quote_identifier(column) for column in columns)
    key_list = ", ".join(quote_identifier(column) for column in key)

    def every_replica(query: str) -> str:
        if cluster:
            return f"clusterAllReplicas({_string_literal(cluster)}, view({query}))"
        return f"({query})"

    def table_count(name: str) -> str:
        return (
            f"(SELECT count() FROM system.tables WHERE database = {_string_literal(database)} "
            f"AND name = {_string_literal(name)})"
        )

    settings_layout = (
        f", {readonly_settings_layout_sql(readonly_settings, index_granularity)}"
        if readonly_settings
        else ""
    )
    # The EXCHANGE guards tell the old table from the new one by layout, so the
    # old table must store the read-only settings the migration expects, or
    # the guard stops the cutover after the copy. Check before anything is
    # created: the old table stores what it was created with, and a missing
    # index_granularity is the server's default, which chkit only assumes
    # (clickhouse.indexGranularity).
    settings_match = (
        f"({table_count(table)} = 0 OR (SELECT any("
        f"{readonly_settings_layout_sql(readonly_settings, index_granularity)}) "
        f"FROM system.tables WHERE database = {_string_literal(database)} "
        f"AND name = {_string_literal(table)}) = "
        f"{readonly_settings_expected_sql(readonly_settings, old_settings)}) AS settings"
        if readonly_settings
        else None
    )
    expected_settings = ", ".join(
        f"{setting} unset"
        if old_settings is None or old_settings.get(setting) is None
        else f"{setting} = {render_setting_value(old_settings[setting])}"
        for setting in readonly_settings
    )

    def layout(name: str) -> str:
        return (
            f"(SELECT any(tuple(engine, sorting_key, primary_key, partition_key{settings_layout})) "
            f"FROM system.tables WHERE database = {_string_literal(database)} "
            f"AND name = {_string_literal(name)})"
        )

    (
        unflattened_nested,
        undeclared_columns,
        declared_columns,
        column_kinds,
        mistyped_columns,
    ) = _column_checks(
        database=database,
        table=table,
        old_columns=old_columns,
        columns=copied_columns,
        table_present=table_count(table),
    )

    def stored_table(condition: str, alias: str, settings: str = "") -> str:
        return (
            f"({table_count(table)} = 0 OR (SELECT any({condition}) FROM system.tables "
            f"WHERE database = {_string_literal(database)} AND name = {_string_literal(table)}"
            f"{settings})) AS {alias}"
        )

    # AS copies the table's engine, which can differ from the schema's. An
    # engine such as SummingMergeTree or ReplacingMergeTree would merge rows of
    # the snapshot away before the copy, and the EXCHANGE guard would pass, as
    # both tables have it. engine_full names it: on ObsessionDB, engine is
    # SharedMergeTree for every Shared engine, and every table is Shared.
    stored_engine = stored_table(
        f"extract(engine_full, {_string_literal(_ENGINE_NAME_SQL_REGEX)}) IN "
        f"({_string_literal(old_engine)}, 'SharedMergeTree')",
        "stored_engine",
    )

    # AS copies the replication path the server stores, which can differ from
    # the schema's. Without {uuid} the snapshot would register at the table's
    # own path, and ClickHouse refuses that only after the mirror exists. The
    # path is the engine's first argument: {uuid} in a key or setting does not count.
    uuid_path = (
        None
        if snapshot_from_definition
        else stored_table(
            "NOT startsWith(engine, 'Replicated') OR position(extract(engine_full, "
            f"{_string_literal(_REPLICATED_PATH_SQL_REGEX)}), '{{uuid}}') > 0",
            "uuid_path",
        )
    )
    # AS also copies the table's TTLs. A TTL merge on the snapshot could change
    # rows before the copy, and the verify would compare the changed rows on
    # both sides. The query is read with every identifier quoted, then without
    # its strings, quoted names and comments: a column named TTL is not a TTL.
    stored_ttl = (
        None
        if snapshot_from_definition
        else stored_table(
            f"NOT match(replaceRegexpAll(create_table_query, {_string_literal(_SQL_QUOTED_REGEX)}, "
            f"' '), {_string_literal(_TTL_WORD_REGEX)})",
            "no_ttl",
            " SETTINGS show_create_query_identifier_quoting_rule = 'always'",
        )
    )
    # A snapshot rendered from the old definition always declares PRIMARY KEY.
    # Before ClickHouse 26.7 parts attach only between tables that both declare
    # it or both leave it out; 26.7 compares the key by value.
    server_version = (
        "toUInt32OrZero(splitByChar('.', version())[1]) "
        "* 100 + toUInt32OrZero(splitByChar('.', version())[2])"
    )
    declared_key = (
        f"({table_count(table)} = 0 OR (SELECT any(position(engine_full, ' PRIMARY KEY ') > 0) "
        f"FROM system.tables WHERE database = {_string_literal(database)} "
        f"AND name = {_string_literal(table)}) OR {server_version} >= 2607) AS declared_key"
        if snapshot_from_definition
        else None
    )
    flatten_nested_version = (
        f"({server_version} >= 2501) AS flatten_nested_version"
        if flatten_nested_version_reason
        else None
    )

    # Per replica: 1 when the condition holds. A guard throws unless every replica reports 1.
    def guard(condition: str, message: str) -> str:
        return (
            "SELECT throwIf(countIf(ok = 0) > 0 OR count() = 0, "
            f"{_string_literal(message)}) FROM "
            f"{every_replica(f'SELECT toUInt8({condition}) AS ok')}"
        )

    unswapped = (
        f"{table_count(table)} = 1 AND {table_count(names.snapshot)} = 1 AND "
        f"{table_count(names.shadow)} = 1 AND {layout(table)} = {layout(names.snapshot)} AND "
        f"{layout(names.shadow)} != {layout(names.snapshot)}"
    )
    swapped = (
        f"{table_count(names.shadow)} = 0 OR ({table_count(names.snapshot)} = 1 AND "
        f"{layout(names.shadow)} = {layout(names.snapshot)} AND "
        f"{layout(table)} != {layout(names.snapshot)})"
    )
    unswapped_guard = guard(
        unswapped,
        f"{target} no longer has its original layout next to {names.snapshot}: the "
        "EXCHANGE may already have run. Compare both tables in system.tables before you "
        "retry; never exchange them again blindly.",
    )
    pending_mutations = (
        f"(SELECT count() FROM system.mutations WHERE database = {_string_literal(database)} "
        f"AND table = {_string_literal(table)} AND NOT is_done)"
    )

    settings = "" if cluster else " SETTINGS select_sequential_consistency = 1"
    # Hash a tuple: cityHash64 returns NULL when one of its arguments is NULL,
    # and sumIf skips NULLs, so a row with a NULL column would not be compared.
    verify_query = " ".join(
        [
            "SELECT count() AS bad FROM (",
            f"SELECT {key_list}, sum(src) AS snapshot_rows, sum(1 - src) AS shadow_rows, "
            "sumIf(h, src = 1) AS snapshot_hash, sumIf(h, src = 0) AS shadow_hash",
            f"FROM (SELECT {key_list}, toUInt8(1) AS src, cityHash64(tuple({column_list})) AS h "
            f"FROM {q(names.snapshot)}",
            f"UNION ALL SELECT {key_list}, toUInt8(0) AS src, "
            f"cityHash64(tuple({column_list})) AS h FROM {q(names.shadow)})",
            f"GROUP BY {key_list} HAVING snapshot_rows > 0 AND "
            "(snapshot_rows != shadow_rows OR snapshot_hash != shadow_hash))",
        ]
    )

    def verify(message: str) -> str:
        if cluster:
            return (
                f"SELECT throwIf(sum(bad) > 0, {_string_literal(message)}) FROM "
                f"cluster({_string_literal(cluster)}, view({verify_query}));"
            )
        return (
            f"SELECT throwIf(bad > 0, {_string_literal(message)}) FROM ({verify_query})"
            f"{settings};"
        )

    if cluster:
        copy = "\n".join(
            [
                f"INSERT INTO FUNCTION cluster({_string_literal(cluster)}, "
                f"{_string_literal(database)}, {_string_literal(names.shadow)}) ({column_list})",
                f"SELECT {column_list} FROM cluster({_string_literal(cluster)}, "
                f"{_string_literal(database)}, {_string_literal(names.snapshot)})",
                f"WHERE ({key_list}) NOT IN (SELECT {key_list} FROM {q(names.shadow)})",
                "SETTINGS parallel_distributed_insert_select = 2, insert_deduplicate = 0;",
            ]
        )
    else:
        copy = "\n".join(
            [
                f"INSERT INTO {q(names.shadow)} ({column_list})",
                f"SELECT {column_list} FROM {q(names.snapshot)}",
                f"WHERE ({key_list}) NOT IN (SELECT {key_list} FROM {q(names.shadow)})",
                "SETTINGS insert_deduplicate = 0, select_sequential_consistency = 1;",
            ]
        )

    # Keys of the old table that the new one lacks. GROUP BY spills to disk on
    # a large table; the IN set only holds the few rows left behind.
    # ``copies`` tells the two straddles apart: one copy in the old table means
    # the INSERT ran no views (inserted again, so they run once); several mean
    # it ran them, mirrored into the old table (staged and attached).
    def missing_keys(copies: str) -> str:
        return (
            f"SELECT {key_list} FROM (SELECT {key_list}, toUInt8(1) AS old FROM "
            f"{q(names.shadow)} UNION ALL SELECT {key_list}, toUInt8(0) AS old FROM {q(table)}) "
            f"GROUP BY {key_list} HAVING min(old) = 1 AND sum(old) {copies}"
        )

    def copy_missing(into: str, copies: str) -> str:
        if cluster:
            return "\n".join(
                [
                    f"INSERT INTO FUNCTION cluster({_string_literal(cluster)}, "
                    f"{_string_literal(database)}, {_string_literal(into)}) ({column_list})",
                    f"SELECT {column_list} FROM cluster({_string_literal(cluster)}, "
                    f"{_string_literal(database)}, {_string_literal(names.shadow)})",
                    f"WHERE ({key_list}) IN ({missing_keys(copies)})",
                    f"LIMIT 1 BY {key_list}",
                    "SETTINGS parallel_distributed_insert_select = 2, insert_deduplicate = 0;",
                ]
            )
        return "\n".join(
            [
                f"INSERT INTO {q(into)} ({column_list})",
                f"SELECT {column_list} FROM {q(names.shadow)}",
                f"WHERE ({key_list}) IN ({missing_keys(copies)})",
                f"LIMIT 1 BY {key_list}",
                "SETTINGS insert_deduplicate = 0, select_sequential_consistency = 1;",
            ]
        )

    reconcile = copy_missing(names.reconcile, "> 1")
    reconcile_unmirrored = copy_missing(table, "= 1")
    attached_keys = (
        f"SELECT count() AS attached FROM {q(table)} WHERE ({key_list}) IN "
        f"(SELECT {key_list} FROM {q(names.reconcile)})"
    )
    attached_message = _string_literal(
        f"Rows of {names.reconcile} are already in {target}: the ATTACH may already have run. "
        "Inspect before you retry."
    )
    not_attached_guard = (
        f"SELECT throwIf(sum(attached) > 0, {attached_message}) FROM "
        f"cluster({_string_literal(cluster)}, view({attached_keys}))"
        if cluster
        else (
            f"SELECT throwIf(attached > 0, {attached_message}) FROM ({attached_keys}) "
            "SETTINGS select_sequential_consistency = 1"
        )
    )

    validate_start_query = " ".join(
        [
            # Both snapshot paths use ATTACH PARTITION ALL FROM, which needs ClickHouse 24.9.
            f"SELECT {server_version} >= 2409 AS supported_version,",
            f"(SELECT count() FROM system.databases WHERE name = "
            f"{_string_literal(database)} AND engine IN ('Atomic', 'Replicated')) AS atomic,",
            f"{table_count(table)} AS present,",
            f"{stored_engine},",
            *([f"{unflattened_nested},"] if unflattened_nested else []),
            *([f"{flatten_nested_version},"] if flatten_nested_version else []),
            f"{undeclared_columns},",
            f"{declared_columns},",
            f"{column_kinds},",
            f"{mistyped_columns},",
            *([f"{uuid_path},"] if uuid_path else []),
            *([f"{stored_ttl},"] if stored_ttl else []),
            *([f"{declared_key},"] if declared_key else []),
            f"{table_count(names.shadow)} + {table_count(names.mirror)} + "
            f"{table_count(names.snapshot)} + {table_count(names.reconcile)} AS leftovers,",
            f"{pending_mutations} AS mutations{',' if settings_match else ''}",
            *([settings_match] if settings_match else []),
        ]
    )
    validate_start = "\n".join(
        [
            "SELECT",
            "  throwIf(min(supported_version) = 0, "
            + _string_literal(
                "A cutover needs ClickHouse 24.9 or later on every replica: an older server "
                "cannot attach the table's parts to the snapshot (ATTACH PARTITION ALL FROM). "
                "Nothing was created or copied."
            )
            + "),",
            "  throwIf(min(atomic) = 0, "
            + _string_literal(
                f"Database {database} must use the Atomic or Replicated engine: "
                "EXCHANGE TABLES needs it."
            )
            + "),",
            "  throwIf(min(present) = 0, "
            + _string_literal(f"Table {target} does not exist.")
            + "),",
            "  throwIf(min(stored_engine) = 0, "
            + _string_literal(
                f"{target} does not use the engine the schema declares ({old_engine}). The "
                "cutover's snapshot, created AS the table, would take its engine, and an engine "
                "such as SummingMergeTree or ReplacingMergeTree merges rows away before they are "
                "copied. Nothing was created or copied. Run chkit drift, change the schema to "
                "match the table, and generate the cutover again."
            )
            + "),",
            *(
                [
                    "  throwIf(max(unflattened_nested) > 0, "
                    + _string_literal(
                        f"{target} stores a Nested column as one column (created with "
                        "flatten_nested = 0). The cutover creates the new table with "
                        "flatten_nested = 1, which stores each field as its own Array column, "
                        "so writers that insert the Nested column would fail after the swap. "
                        "Nothing was created or copied. A cutover supports only Nested columns "
                        "stored flattened."
                    )
                    + "),"
                ]
                if unflattened_nested
                else []
            ),
            *(
                [
                    "  throwIf(min(flatten_nested_version) = 0, "
                    + _string_literal(
                        f"{target}: {flatten_nested_version_reason}, which ClickHouse accepts in "
                        "CREATE TABLE from version 25.1. Nothing was created or copied. "
                        "Upgrade ClickHouse, or cut the table over by hand."
                    )
                    + "),"
                ]
                if flatten_nested_version
                else []
            ),
            "  throwIf(max(undeclared_columns) > 0, "
            + _string_literal(
                f"{target} stores a column that the schema does not declare, so its values "
                "would not reach the new table. Nothing was created or copied. Run chkit drift, "
                "change the schema to match the table, and generate the cutover again."
            )
            + "),",
            "  throwIf(min(declared_columns) = 0, "
            + _string_literal(
                f"{target} lacks a column that the schema declares, so the mirror cannot read "
                "it. Nothing was created or copied. Run chkit drift, change the schema to match "
                "the table, and generate the cutover again."
            )
            + "),",
            "  throwIf(max(column_kinds) > 0, "
            + _string_literal(
                f"{target} stores a column that the schema declares ALIAS or EPHEMERAL, or "
                "computes a column that the schema stores, so the cutover would not copy its "
                "values. Nothing was created or copied. Run chkit drift, change the schema to "
                "match the table, and generate the cutover again."
            )
            + "),",
            "  throwIf(max(mistyped_columns) > 0, "
            + _string_literal(
                f"{target} stores a column with another type than the schema declares, so the "
                "copy would convert its values. Nothing was created or copied. Run chkit drift, "
                "change the schema to match the table, and generate the cutover again."
            )
            + "),",
            *(
                [
                    "  throwIf(min(uuid_path) = 0, "
                    + _string_literal(
                        f"The replication path that {target} stores has no {{uuid}}, so a "
                        "snapshot created AS the table would register at the same path. Nothing "
                        "was created or copied. Set the replication path in the schema to the one "
                        "the table was created with, and generate the cutover again."
                    )
                    + "),"
                ]
                if uuid_path
                else []
            ),
            *(
                [
                    "  throwIf(min(no_ttl) = 0, "
                    + _string_literal(
                        f"{target} has a TTL, and the cutover's snapshot, created AS the table, "
                        "would keep it: a TTL merge could change rows before they are copied. "
                        "Nothing was created or copied. Remove the TTL from the table for the "
                        "cutover and add it back in a separate migration."
                    )
                    + "),"
                ]
                if stored_ttl
                else []
            ),
            *(
                [
                    "  throwIf(min(declared_key) = 0, "
                    + _string_literal(
                        f"{target} was created without PRIMARY KEY. Its replication path in the "
                        "schema has no {uuid}, so the cutover's snapshot is created from the "
                        "schema with PRIMARY KEY, and before ClickHouse 26.7 the table's parts do "
                        "not attach to it. Nothing was created or copied. Recreate the table with "
                        'PRIMARY KEY, or cut it over by hand: see "When a cutover does not fit" at '
                        "https://chkit.obsessiondb.com/cli/generate/#when-a-cutover-does-not-fit."
                    )
                    + "),"
                ]
                if declared_key
                else []
            ),
            "  throwIf(max(leftovers) > 0, "
            + _string_literal(
                f"Objects of an earlier attempt of this cutover exist ({names.shadow}, "
                f"{names.mirror}, {names.snapshot} or {names.reconcile}). If the tables were "
                f"already swapped, {names.shadow} is the pre-cutover table and may hold rows "
                f"not yet reconciled into {table}: do not drop it. Inspect them before you run "
                "the migration again."
            )
            + "),",
            "  throwIf(max(mutations) > 0, "
            + _string_literal(
                f"{target} has unfinished mutations. Wait for them to finish: rows they "
                "change would not reach the new table."
            )
            + ("),", ")")[settings_match is None],
            *(
                [
                    "  throwIf(min(settings) = 0, "
                    + _string_literal(
                        f"{target} does not store the read-only settings this migration expects "
                        f"({expected_settings}), so the cutover would stop at the EXCHANGE. "
                        "Nothing was created or copied. A table that does not declare "
                        "index_granularity stores the server's MergeTree default, which chkit "
                        f"takes as {index_granularity}: check it with SELECT value FROM "
                        "system.merge_tree_settings WHERE name = 'index_granularity', set "
                        "clickhouse.indexGranularity to it, run chkit drift, and generate the "
                        "cutover again."
                    )
                    + ")"
                ]
                if settings_match
                else []
            ),
            # Apply strict settings to the outer query so inherited settings cannot
            # skip a replica, serve a cached pass, or return a partial result (#866).
            f"FROM {every_replica(validate_start_query)} SETTINGS {STRICT_READ_SETTINGS}, "
            "input_format_force_null_for_omitted_fields = 0, data_type_default_nullable = 0;",
        ]
    )
    sync_replicas = (
        [
            f"SYSTEM SYNC REPLICA ON CLUSTER {_string_literal(cluster)} {q(name)} LIGHTWEIGHT;"
            for name in (names.snapshot, names.shadow)
        ]
        if cluster
        else []
    )
    return _CutoverSql(
        validate_start=validate_start,
        create_mirror=(
            f"CREATE MATERIALIZED VIEW IF NOT EXISTS {q(names.mirror)} TO {q(names.shadow)} AS\n"
            f"SELECT {column_list} FROM {q(table)};"
        ),
        insert_barrier=(
            "SELECT query_id FROM system.processes WHERE query_kind IN "
            "('Insert', 'AsyncInsertFlush');"
        ),
        attach_snapshot=f"ALTER TABLE {q(names.snapshot)} ATTACH PARTITION ALL FROM {q(table)};",
        truncate_snapshot=f"TRUNCATE TABLE IF EXISTS {q(names.snapshot)} SYNC",
        reconcile=reconcile,
        reconcile_unmirrored=reconcile_unmirrored,
        truncate_reconcile=f"TRUNCATE TABLE IF EXISTS {q(names.reconcile)} SYNC",
        attach_reconciled=(
            f"ALTER TABLE {q(table)} ATTACH PARTITION ALL FROM {q(names.reconcile)};"
        ),
        not_attached_guard=not_attached_guard,
        sync_after_exchange=(
            [
                f"SYSTEM SYNC REPLICA ON CLUSTER {_string_literal(cluster)} {q(name)} LIGHTWEIGHT;"
                for name in (names.shadow, table)
            ]
            if cluster
            else []
        ),
        sync_replicas=sync_replicas,
        copy=copy,
        verify_after_copy=verify(
            f"The copy into {database}.{names.shadow} does not match {names.snapshot}: a key "
            "was inserted again or the table was mutated during the cutover. The table was "
            "not swapped."
        ),
        verify_backfill=verify(
            f"{database}.{names.shadow} does not hold the rows of {names.snapshot} yet. Copy "
            f"them with: chkit plugin backfill plan --cutover {target} (then run or submit "
            "the plan), and run chkit migrate --apply again."
        ),
        validate_before_exchange=f"{unswapped_guard};",
        unswapped_guard=unswapped_guard,
        validate_after_exchange=guard(
            f"{table_count(names.shadow)} = 1 AND {table_count(names.snapshot)} = 1 AND "
            f"{layout(names.shadow)} = {layout(names.snapshot)} AND "
            f"{layout(table)} != {layout(names.snapshot)}",
            f"{target} does not have its new layout on every replica after the EXCHANGE. "
            "Inspect both tables before you continue.",
        )
        + ";",
        swapped_guard=guard(
            swapped,
            f"{database}.{names.shadow} is not the pre-cutover table on every replica, so it "
            "is not dropped. Inspect both tables before you retry.",
        ),
    )


def _assert_cutover_supported(  # noqa: PLR0912, PLR0915
    *,
    old_def: TableDefinition,
    new_def: TableDefinition,
    input_columns: list[ColumnDefinition],
    request: CutoverRequest,
    options: CutoverOptions,
    definitions: list[SchemaDefinition],
    names: CutoverNames,
) -> list[str]:
    target = f"{request.database}.{request.table}"
    problems: list[str] = []

    for side in (old_def, new_def):
        engine = engine_name(side.engine)
        if engine not in _PLAIN_MERGE_TREE_ENGINES:
            problems.append(
                f"engine {side.engine} is not supported: a cutover covers MergeTree, "
                "ReplicatedMergeTree and SharedMergeTree tables, whose rows are never merged "
                "away, so the copy can be verified row by row."
            )
        elif options.cluster and engine == "MergeTree":
            problems.append(
                f"engine {side.engine} with clickhouse.cluster: each node would hold "
                "its own data. Use ReplicatedMergeTree so one replica per shard can copy it."
            )
        path = _replicated_path(side.engine)
        if path is not None and "{uuid}" not in path and "{table}" not in path:
            problems.append(
                f"the replication path {path} names no {{table}} or {{uuid}} macro, so the "
                f"shadow table would register at the same path as {target}."
            )
        if side.unique_key:
            problems.append("a UNIQUE KEY table cannot be cut over.")
        if not options.cluster and engine.startswith("Replicated"):
            problems.append(
                f"engine {side.engine} without clickhouse.cluster: the shadow table would exist "
                "on one replica only. Set clickhouse.cluster so every statement runs ON CLUSTER."
            )
        if side.ttl:
            problems.append(
                f"TTL {side.ttl} deletes rows in the background, at different times in the old "
                "and the new table, so the copy cannot be verified and the reconcile would insert "
                "expired rows again. Remove the TTL for the cutover and add it back in a separate "
                "migration."
            )
    if any(
        _sets_flatten_nested(side) and _has_nested_columns(side)
        for side in (old_def, new_def)
    ):
        problems.append(
            "settings.flatten_nested is set on a table with Nested columns: "
            "the cutover creates its tables with flatten_nested = 1."
        )

    if new_def.renamed_from:
        problems.append("the table is also renamed. Rename it in a separate migration.")
    problems.extend(
        f"column {column.renamed_from} is renamed to {column.name}: the copy matches columns "
        f"by name and would leave {column.name} empty. Rename the column in a separate migration."
        for column in new_def.columns
        if column.renamed_from
    )
    old_checks = {
        f"{constraint.name}:{constraint.check}"
        for constraint in old_def.constraints or []
        if constraint.check
    }
    problems.extend(
        f"CHECK constraint {constraint.name} is new: rows the old table accepts would fail the "
        "mirror, and with it the writers' INSERTs. Add the constraint in a separate migration."
        for constraint in new_def.constraints or []
        if constraint.check and f"{constraint.name}:{constraint.check}" not in old_checks
    )

    def readonly_settings(definition: TableDefinition) -> str:
        return readonly_settings_fingerprint(definition.settings)

    layout_changed = (
        engine_name(old_def.engine) != engine_name(new_def.engine)
        or key_fingerprint(old_def, old_def.order_by) != key_fingerprint(new_def, new_def.order_by)
        or key_fingerprint(old_def, old_def.primary_key)
        != key_fingerprint(new_def, new_def.primary_key)
        or (old_def.partition_by or "") != (new_def.partition_by or "")
        or readonly_settings(old_def) != readonly_settings(new_def)
    )
    if not layout_changed:
        problems.append(
            "only the engine arguments change. The cutover tells the old table from the new "
            "one by engine name, sorting key, primary key, partition key and read-only "
            "settings (such as index_granularity), so at least one of them must change."
        )

    # Canonicalization removes an explicit DEFAULT kind.
    defaulted_nested = dict.fromkeys(
        js_trim(column.name)
        for column in input_columns
        if (column.default_kind is not None or column.default is not None)
        and _is_nested_type(column.type)
    )
    problems.extend(
        f"column {name} is Nested with a DEFAULT, MATERIALIZED, ALIAS or EPHEMERAL expression; "
        "a cutover copies only plain Nested columns."
        for name in defaulted_nested
    )

    unreadable_nested = dict.fromkeys(
        column.name
        for column in [*old_def.columns, *new_def.columns]
        if _is_nested_type(column.type) and _nested_fields(column) is None
    )
    problems.extend(
        f"column {name} is Nested, but chkit cannot read its fields, so the mirror "
        "could not list its columns."
        for name in unreadable_nested
    )

    columns = _copied_columns(old_def, new_def, problems)
    old_stored = [column for column in old_def.columns if _is_stored(column)]
    old_leaf_owners = {
        name: column.name for column in old_stored for name, _ in _column_leaves(column)
    }
    copied_leaves = {
        name
        for column in old_stored
        if column.name in columns
        for name, _ in _column_leaves(column)
    }
    problems.extend(
        f"column {name} is stored in both the old and the new table, but declared differently, "
        "so the cutover would not copy it. Declare it the same way in both."
        for column in new_def.columns
        if _is_insertable(column)
        for name, _ in _column_leaves(column)
        if name in old_leaf_owners
        and old_leaf_owners[name] != column.name
        and name not in copied_leaves
    )
    old_columns = {column.name: column for column in old_def.columns}
    for name in request.key:
        column = old_columns.get(name)
        if column is None:
            problems.append(f"key column {name} does not exist in {target}.")
            continue
        if _is_nested_type(column.type):
            problems.append(
                f"key column {name} is Nested; a key must be a column whose values identify a row."
            )
            continue
        if name not in columns:
            problems.append(
                f"key column {name} must be a stored column of both the old and the new table."
            )
            continue
        if column.nullable or _is_nullable_type(column.type):
            problems.append(
                f"key column {name} is Nullable; NOT IN never matches NULL, so such rows could "
                "not be told apart."
            )

    for definition in definitions:
        if (
            options.old_table == "keep"
            and definition.kind == "table"
            and definition.database == request.database
            and definition.name == names.previous
        ):
            problems.append(
                f"{request.database}.{names.previous} already exists in the schema; the old "
                "table is kept under that name. Drop it first (chkit generate --drop-retained "
                f"{request.database}.{names.previous}) or use --cutover-old drop."
            )
        if definition.kind == "table" and _is_buffer_into(definition.engine, request):
            problems.append(
                f"Buffer table {definition.database}.{definition.name} flushes into {target} "
                "from a background thread, which the insert barrier cannot see. Drop it for the "
                "cutover and recreate it afterwards."
            )
        if (
            definition.kind != "materialized_view"
            or definition.to.database != request.database
            or definition.to.name != request.table
        ):
            continue
        if definition.refresh is not None:
            problems.append(
                f"refreshable materialized view {definition.database}.{definition.name} writes "
                f"into {target} outside any INSERT query, which the cutover cannot follow. "
                "Drop it for the cutover and recreate it afterwards."
            )
            continue
        source = _streaming_source(definition.as_, definitions, definition.database)
        if source:
            problems.append(
                f"materialized view {definition.database}.{definition.name} feeds {target} "
                f"from the {source} table, whose consumer is invisible to the insert barrier. "
                "Detach the consumer view for the cutover and attach it afterwards."
            )

    if options.copy == "backfill" and options.cluster:
        problems.append(
            "--cutover-copy backfill is not supported with clickhouse.cluster: the backfill "
            "plugin plans chunks from one node. Use --cutover-copy migration, which copies "
            "on every shard."
        )

    if problems:
        raise ChxValidationError(
            [
                ValidationIssue(
                    code="cutover_unsupported",
                    kind="table",
                    database=request.database,
                    name=request.table,
                    message=f"Cannot cut over {target}: {problem}",
                )
                for problem in problems
            ]
        )
    return columns


def _copied_columns(
    old_def: TableDefinition, new_def: TableDefinition, problems: list[str]
) -> list[str]:
    """Stored in the old table and insertable in the new one; a type change is refused."""
    new_columns = {column.name: column for column in new_def.columns}
    columns: list[str] = []
    for old_column in old_def.columns:
        new_column = new_columns.get(old_column.name)
        if new_column is None:
            continue
        if not _is_stored(old_column) or not _is_insertable(new_column):
            continue
        old_fields = _nested_fields(old_column)
        new_fields = _nested_fields(new_column)
        # Delimiters inside curly names can hide a field from the whole-column fingerprint.
        nested_type_changed = old_fields is not None and new_fields is not None and (
            len(old_fields) != len(new_fields)
            or any(
                field.name != next_field.name
                or column_type_fingerprint(ColumnDefinition(name=field.name, type=field.type))
                != column_type_fingerprint(
                    ColumnDefinition(name=next_field.name, type=next_field.type)
                )
                for field, next_field in zip(old_fields, new_fields, strict=True)
            )
        )
        if nested_type_changed or (
            column_type_fingerprint(old_column) != column_type_fingerprint(new_column)
        ):
            problems.append(
                f"column {old_column.name} changes type ({render_column_type(old_column)} to "
                f"{render_column_type(new_column)}). Change column types in a separate migration."
            )
            continue
        columns.append(old_column.name)
    return columns


def _is_clickhouse_space(char: str) -> bool:
    """One character ClickHouse skips as whitespace (skipWhitespacesUTF8).

    JavaScript's whitespace plus the ones it lacks. A character only JavaScript reads
    as whitespace makes a type ClickHouse rejects anyway.
    """
    return is_js_space(char) or char in _CLICKHOUSE_EXTRA_SPACE


def _is_nullable_type(type_: str) -> bool:
    """Whether a column type is ``Nullable(T)`` or ``LowCardinality(Nullable(T))``.

    ClickHouse skips comments and Unicode whitespace, and reads type names quoted in
    backticks, double quotes or ``“…”``, so a type with a comment before ``Nullable``
    or ```Nullable`(UInt64)`` is Nullable too (#699). The shared lexer reads Unicode
    whitespace and ``“``, ``”`` as punctuation, so they are handled here. Type names
    are case-sensitive.
    """
    tokens = _type_tokens(type_)

    def is_open(index: int) -> bool:
        return (
            index < len(tokens)
            and tokens[index].kind == "punctuation"
            and tokens[index].text == "("
        )

    name, after = _type_name_at(tokens, 0)
    if name == "LowCardinality" and is_open(after):
        name, after = _type_name_at(tokens, after + 1)
    return name == "Nullable" and is_open(after)


def _type_tokens(type_: str) -> list[SQLToken]:
    return [
        token
        for token in tokenize_sql(type_)
        if not is_trivia(token) and not _is_clickhouse_space(token.text)
    ]


def _type_name_at(tokens: list[SQLToken], index: int) -> tuple[str | None, int]:
    if index >= len(tokens):
        return None, index
    token = tokens[index]
    closed = index + 2 < len(tokens) and tokens[index + 2].text == "\u201d"
    if token.text == "\u201c" and closed:
        inner = tokens[index + 1]
        return (inner.text if inner.kind == "identifier" else None), index + 3
    return identifier_name(token), index + 1


def _is_stored(column: ColumnDefinition) -> bool:
    return column.default_kind not in ("ALIAS", "EPHEMERAL")


def _is_insertable(column: ColumnDefinition) -> bool:
    return column.default_kind in (None, "DEFAULT")


def _column_checks(
    *,
    database: str,
    table: str,
    old_columns: list[ColumnDefinition],
    columns: list[str],
    table_present: str,
) -> tuple[str | None, str, str, str, str]:
    """The first statement's checks for column names, kinds and types."""
    # The snapshot holds every column the table stores, but the mirror and the
    # copy move only the columns of the old definition: a column only the server
    # has would not reach the new table, and a copied column it lacks stops the
    # mirror. Stored Nested columns must use flattened leaves.
    def literals(values: list[str]) -> str:
        return "[" + ", ".join(_string_literal(value) for value in values) + "]"

    leaves = [
        (leaf_name, leaf_type, column.name, _is_stored(column))
        for column in old_columns
        for leaf_name, leaf_type in _column_leaves(column)
    ]
    nested = [
        (column.name, fields, _is_stored(column))
        for column in old_columns
        if (fields := _nested_fields(column)) is not None
    ]
    stored = [leaf for leaf in leaves if leaf[3]]
    leaf_name_match = f"has({literals([leaf[0] for leaf in leaves])}, name)"
    declared_column = (
        f"({leaf_name_match} OR (has({literals([column[0] for column in nested])}, name) "
        "AND startsWith(type, 'Nested(')))"
        if nested
        else leaf_name_match
    )
    live_columns = (
        f"FROM system.columns WHERE database = {_string_literal(database)} "
        f"AND table = {_string_literal(table)}"
    )
    stored_columns = f"{live_columns} AND default_kind NOT IN ('ALIAS', 'EPHEMERAL')"
    undeclared_columns = (
        f"(SELECT countIf(NOT {declared_column}) "
        f"{stored_columns}) AS undeclared_columns"
    )
    stored_nested = [column for column in nested if column[2]]
    copied_nested = [column for column in stored_nested if column[0] in columns]
    copied_nested_names = [column[0] for column in copied_nested]
    unflattened_nested = (
        f"(SELECT countIf(has({literals([column[0] for column in stored_nested])}, name) "
        "AND startsWith(type, 'Nested(')) "
        f"{stored_columns}) AS unflattened_nested"
        if stored_nested
        else None
    )
    has_nested = "".join(
        f" AND (hasAll(groupArray(name), "
        f"{literals([f'{name}.{field.name}' for field in fields])}) OR "
        f"countIf(name = {_string_literal(name)} AND startsWith(type, 'Nested(')) > 0)"
        for name, fields, _ in copied_nested
    )
    plain_leaves = [
        leaf[0] for leaf in stored if leaf[2] in columns and leaf[2] not in copied_nested_names
    ]
    declared_columns = (
        f"({table_present} = 0 OR (SELECT hasAll(groupArray(name), "
        f"{literals(plain_leaves)}){has_nested} "
        f"{stored_columns})) AS declared_columns"
    )
    # The mirror, the copy and the verify skip a column the schema declares
    # ALIAS or EPHEMERAL. If the table stores that column, its values would not
    # reach the new table, so the kinds must match too.
    kind_pairs = (
        "["
        + ", ".join(
            f"({_string_literal(name)}, {1 if is_stored else 0})"
            for name, is_stored in [(leaf[0], leaf[3]) for leaf in leaves]
            + [(column[0], column[2]) for column in nested]
        )
        + "]"
    )
    column_kinds = (
        f"(SELECT countIf({declared_column} AND NOT "
        f"has({kind_pairs}, (name, toUInt8(default_kind NOT IN ('ALIAS', 'EPHEMERAL'))))) "
        f"{live_columns}) AS column_kinds"
    )
    # The snapshot takes the column types the server stores, and the copy then
    # converts each value to the new type. The verify hash does not see every
    # change: cityHash64 is the same for UInt32 and UInt64. ClickHouse stores
    # some types in another spelling (`Decimal64(2)` as `Decimal(18, 2)`), so the
    # server gives the schema's type in its stored form too. It reads the type
    # from a one-row format() table, without building a value of it:
    # defaultValueOfTypeName fails for some types before ClickHouse 26.4, such
    # as AggregateFunction(argMax, LowCardinality(String), DateTime). The row
    # omits the column, which input_format_force_null_for_omitted_fields would
    # refuse for a type that is not Nullable, and data_type_default_nullable
    # would make the type Nullable. Both are set on the outer query: format()
    # ignores them in its subquery on ClickHouse 24.9 to 26.1 (26.2 reads them).
    # toTypeName prints a named Tuple over several lines, and system.columns
    # on one: the line breaks go. A newline in an Enum label is escaped, so no
    # label changes.
    def stored_type(type_: str) -> str:
        return (
            "replaceRegexpAll(replaceRegexpAll((SELECT toTypeName(c) FROM format(JSONEachRow, "
            f"{_string_literal(f'c {type_}')}, '{{}}')), "
            "',\\n *', ', '), '\\n *', '')"
        )

    type_pairs = (
        "["
        + ", ".join(f"({_string_literal(leaf[0])}, {stored_type(leaf[1])})" for leaf in stored)
        + "]"
    )
    stored_names = [leaf[0] for leaf in stored]
    mistyped_columns = (
        f"(SELECT countIf(has({literals(stored_names)}, name) AND NOT "
        f"has({type_pairs}, (name, type))) {stored_columns}) AS mistyped_columns"
    )
    return unflattened_nested, undeclared_columns, declared_columns, column_kinds, mistyped_columns


# The first argument of a stored Replicated*MergeTree engine: its replication path.
_REPLICATED_PATH_SQL_REGEX: Final = r"^Replicated\w*MergeTree\(\s*'((?:[^'\\]|\\.)*)'"

# A string, quoted name or comment in a query ClickHouse stores.
_SQL_QUOTED_REGEX: Final = (
    r"""'(?:[^'\\]|\\.)*'|\`(?:[^\`\\]|\\.)*\`|"(?:[^"\\]|\\.)*"|--[^\n]*|/\*[\s\S]*?\*/"""
)

_TTL_WORD_REGEX: Final = r"\bTTL\b"

# The name a stored engine_full starts with.
_ENGINE_NAME_SQL_REGEX: Final = r"^\w+"

def _nested_open(type_: str) -> SQLToken | None:
    tokens = []
    for token in iter_sql_tokens(type_):
        if is_trivia(token) or _is_clickhouse_space(token.text):
            continue
        tokens.append(token)
        if len(tokens) == (4 if tokens[0].text == "“" else 2):
            break
    name, after = _type_name_at(tokens, 0)
    if name != "Nested" or after >= len(tokens):
        return None
    opening = tokens[after]
    return opening if opening.kind == "punctuation" and opening.text == "(" else None


def _is_nested_type(type_: str) -> bool:
    return _nested_open(type_) is not None


def _sets_flatten_nested(definition: TableDefinition) -> bool:
    """Settings keys are rendered verbatim. Read a single name as ClickHouse does,
    including quoted escapes and ignoring surrounding whitespace and comments.
    """
    for key in definition.settings or {}:
        tokens = _type_tokens(key)
        name, after = _type_name_at(tokens, 0)
        if name == "flatten_nested" and after == len(tokens):
            return True
    return False


def _has_nested_columns(definition: TableDefinition) -> bool:
    return any(_is_nested_type(column.type) for column in definition.columns)


def _flatten_nested_version_reason(
    old: TableDefinition, new: TableDefinition, snapshot_from_schema: bool
) -> str | None:
    if _has_nested_columns(new) or (snapshot_from_schema and _has_nested_columns(old)):
        return (
            "the cutover of a table with Nested columns creates its tables with flatten_nested = 1"
        )
    if _sets_flatten_nested(new) or (snapshot_from_schema and _sets_flatten_nested(old)):
        return (
            "the schema sets flatten_nested, and the cutover creates its tables with that setting"
        )
    return None


def _column_leaves(column: ColumnDefinition) -> list[tuple[str, str]]:
    """The columns ClickHouse stores for a declared column, with their types.

    With the default flatten_nested = 1, ``n Nested(x T)`` is stored as
    ``n.x Array(T)``.
    """
    fields = _nested_fields(column)
    if fields is None:
        return [(column.name, render_column_type(column))]
    return [(f"{column.name}.{field.name}", f"Array({field.type})") for field in fields]


@dataclass(frozen=True)
class _NestedField:
    name: str
    type: str
    name_span: tuple[int, int] | None


def _nested_fields(  # noqa: PLR0911, PLR0912, PLR0915
    column: ColumnDefinition,
) -> list[_NestedField] | None:
    """The fields of a ``Nested(...)`` column, or None for another type or a
    field chkit cannot read."""
    type_ = column.type
    opening = _nested_open(type_)
    if opening is None:
        return None
    fields: list[_NestedField] = []
    offset = opening.end
    tokens = iter_sql_tokens(type_[offset:])
    field_start = offset
    depth = 0
    name: str | None = None
    name_end = offset
    name_span: tuple[int, int] | None = None
    has_type = False

    while (token := next(tokens, None)) is not None:
        if not token.terminated:
            return None
        if is_trivia(token) or _is_clickhouse_space(token.text):
            continue
        start = offset + token.start
        end = offset + token.end
        punctuation = token.text if token.kind == "punctuation" else None

        if depth == 0 and punctuation in (",", ")"):
            if name_span is not None and not has_type:
                return None
            parts = split_top_level_comma(type_[field_start if name is None else name_end : start])
            if len(parts) > (0 if name is None else 1):
                return None
            if name is not None:
                fields.append(_NestedField(name, parts[0] if parts else "", name_span))
            if punctuation == ")":
                for trailing in tokens:
                    if (
                        not trailing.terminated
                        or trailing.kind == "line_comment"
                        or (not is_trivia(trailing) and not _is_clickhouse_space(trailing.text))
                    ):
                        return None
                return fields or None
            field_start = end
            name = None
            name_span = None
            has_type = False
            continue

        # ClickHouse reads no type from a curly single-quoted string right after a curly name.
        if name_span is not None and not has_type and punctuation == "\u2018":
            return None
        if name is not None:
            has_type = True
        if punctuation in ("“", "\u2018"):
            # ClickHouse takes the first closing quote verbatim. Resume after it so
            # SQL punctuation, comments and quotes inside the span stay literal.
            close = type_.find("”" if punctuation == "“" else "\u2019", end)
            if close == -1:
                return None
            content = type_[end:close]
            if name is None:
                if punctuation == "\u2018" or not content:
                    return None
                name = content
                name_end = close + 1
                name_span = (start, name_end)
            elif not re.fullmatch(r"[A-Za-z0-9_ ]+", content):
                return None
            offset = close + 1
            tokens = iter_sql_tokens(type_[offset:])
        elif name is None:
            name = identifier_name(token)
            if name is None:
                return None
            name_end = end
        elif punctuation == "(":
            depth += 1
        elif punctuation == ")":
            depth -= 1
    return None


def _replicated_path(engine: str) -> str | None:
    """The first argument of a Replicated*MergeTree engine with explicit arguments."""
    if not engine_name(engine).startswith("Replicated"):
        return None
    match = _REPLICATED_PATH.match(engine)
    return match.group(1) if match else None


def _streaming_source(
    query: str,
    definitions: list[SchemaDefinition],
    default_database: str,
    visited: set[str] | None = None,
) -> str | None:
    """The streaming table a materialized view's query reads, directly or through
    tables that other materialized views fill from one (Kafka -> Null -> view)."""
    if visited is None:
        visited = set()
    for definition in definitions:
        if definition.kind != "table" or not reads_table(
            query, (definition.database, definition.name), default_database
        ):
            continue
        engine = engine_name(definition.engine)
        if engine in _STREAMING_ENGINES or is_kafka_engine(definition.engine):
            return f"{definition.database}.{definition.name} ({engine})"
        key = f"{definition.database}.{definition.name}"
        if key in visited:
            continue
        visited.add(key)
        for feeder in definitions:
            if (
                feeder.kind != "materialized_view"
                or feeder.to.database != definition.database
                or feeder.to.name != definition.name
            ):
                continue
            source = _streaming_source(feeder.as_, definitions, feeder.database, visited)
            if source:
                return source
    return None


def reads_table(query: str, table: tuple[str, str], default_database: str) -> bool:
    """Whether a view's query reads ``table`` (database, name), qualified or (in its
    own database) bare."""
    database, name = table
    qualified = re.compile(rf"\b{re.escape(database)}\s*\.\s*`?{re.escape(name)}\b")
    bare = (
        re.compile(rf"\bFROM\s+`?{re.escape(name)}\b", re.IGNORECASE)
        if database == default_database
        else None
    )
    return bool(qualified.search(query)) or (bare is not None and bool(bare.search(query)))


def _is_buffer_into(engine: str, request: CutoverRequest) -> bool:
    """A ``Buffer(database, table, ...)`` engine that flushes into the cutover table."""
    if engine_name(engine) != "Buffer":
        return False
    # Split instead of matching with a regex: the arguments are user input.
    arguments = engine[engine.find("(") + 1 :].split(",", 2)
    if len(arguments) < 3:  # noqa: PLR2004 - database, table, then the flush settings
        return False
    database, table = (_unquote_argument(argument) for argument in arguments[:2])
    return database == request.database and table == request.table


def _unquote_argument(value: str) -> str:
    return re.sub(r"^['\"`]|['\"`]$", "", js_trim(value))


def _canonical_table(definition: TableDefinition, index_granularity: int) -> TableDefinition:
    canonical = canonicalize_definition(definition, index_granularity=index_granularity)
    if not isinstance(canonical, TableDefinition):
        msg = f"Expected a table definition for {definition.database}.{definition.name}."
        raise TypeError(msg)
    return canonical


def _without_rename(definition: TableDefinition) -> TableDefinition:
    return definition.model_copy(update={"renamed_from": None, "retained_by": None})


def _string_literal(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace("'", "\\'")
    return f"'{escaped}'"


__all__ = [
    "CUTOVER_COPY_MODES",
    "CUTOVER_OLD_TABLE_MODES",
    "CutoverCopyMode",
    "CutoverMetadata",
    "CutoverNames",
    "CutoverOldTableMode",
    "CutoverOptions",
    "CutoverRequest",
    "PlannedCutover",
    "cutover_names",
    "format_cutover_metadata",
    "parse_cutover_metadata",
    "parse_cutover_request",
    "plan_cutover",
    "reads_table",
]
