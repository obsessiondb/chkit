from __future__ import annotations

import re
from collections.abc import Callable, Mapping

from chkit.core.jsnum import js_number_to_string
from chkit_plugin_backfill.chunking.types import (
    Chunk,
    ChunkRange,
    EstimateFilter,
    PlannerContext,
    RowProbeStrategy,
    SortKey,
    SortKeyCategory,
    TableProfile,
)
from chkit_plugin_backfill.chunking.utils.binary_string import latin1_bytes
from chkit_plugin_backfill.errors import BackfillConfigError

_TRAILING_CLAUSE_KEYWORDS = (
    "WHERE",
    "GROUP BY",
    "HAVING",
    "ORDER BY",
    "QUALIFY",
    "LIMIT",
    "SETTINGS",
)

# A profile can widen SELECT * with MATERIALIZED and ALIAS columns, which shifts the values.
_FIXED_INSERT_SETTINGS: dict[str, str] = {
    "async_insert": "0",
    "asterisk_include_materialized_columns": "0",
    "asterisk_include_alias_columns": "0",
}

_CUTOVER_INSERT_SETTINGS: dict[str, str] = {
    "insert_deduplicate": "0",
    "select_sequential_consistency": "1",
}

_TOKEN_SETTING = "insert_deduplication_token"

PREFLIGHT_TOKEN = "chkit_preflight"

_JS_WS_CLASS = (
    "\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a"
    "\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff"
)
_JS_WS_RE = re.compile(f"[{_JS_WS_CLASS}]")


def _is_js_space(char: str) -> bool:
    return _JS_WS_RE.match(char) is not None


def _js_trim_end(value: str) -> str:
    end = len(value)
    while end > 0 and _is_js_space(value[end - 1]):
        end -= 1
    return value[:end]


def _js_trim(value: str) -> str:
    start = 0
    while start < len(value) and _is_js_space(value[start]):
        start += 1
    return _js_trim_end(value[start:])


# Secondary queries write rows that written_rows may not count, and a resume relies on it.
# The last two stop a chunk from being recorded as done before its rows are delivered.
PINNED_INSERT_SETTINGS: dict[str, str] = {
    "allow_experimental_parallel_reading_from_replicas": "0",
    "parallel_distributed_insert_select": "0",
    "distributed_foreground_insert": "1",
    "materialized_views_ignore_errors": "0",
    "log_queries": "1",
    "log_queries_min_type": "'QUERY_START'",
    "log_queries_min_query_duration_ms": "0",
    "log_queries_probability": "1",
}

PINNED_INSERT_SETTINGS_SQL = ", ".join(
    f"{name}={value}" for name, value in PINNED_INSERT_SETTINGS.items()
)

# Only these may be overridden; with other pins changed, a replay could write rows twice.
DELIVERY_PINS: dict[str, str] = {
    "distributed_foreground_insert": (
        "a chunk can be recorded done before its rows reach a Distributed table's shards"
    ),
    "materialized_views_ignore_errors": (
        "a materialized view's failed write is dropped and the chunk is still recorded done"
    ),
}

_PROOF_PINS_SQL = ", ".join(
    f"{name}={value}"
    for name, value in PINNED_INSERT_SETTINGS.items()
    if name not in DELIVERY_PINS
)


# For servers that do not list them in system.settings.alias_for.
PINNED_SETTING_ALIASES: dict[str, str] = {
    "enable_parallel_replicas": "allow_experimental_parallel_reading_from_replicas",
    "insert_distributed_sync": "distributed_foreground_insert",
}


# Any other key could smuggle text into the SETTINGS clause.
_SETTING_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


def _fixed_settings(*, cutover: bool) -> dict[str, str]:
    return {**_FIXED_INSERT_SETTINGS, **(_CUTOVER_INSERT_SETTINGS if cutover else {})}


def _compulsory_name(
    key: str, aliases: Mapping[str, str] | None, *, cutover: bool
) -> str | None:
    names = {*PINNED_INSERT_SETTINGS, *_fixed_settings(cutover=cutover), _TOKEN_SETTING}
    name = key if key in names else {**PINNED_SETTING_ALIASES, **(aliases or {})}.get(key)
    return name if name in names else None


def compulsory_setting_names() -> list[str]:
    return [
        *PINNED_INSERT_SETTINGS,
        *_FIXED_INSERT_SETTINGS,
        *_CUTOVER_INSERT_SETTINGS,
        _TOKEN_SETTING,
    ]


def assert_insert_settings_keep_pinned(
    insert_settings: Mapping[str, str | int | float | bool] | None,
    aliases: Mapping[str, str] | None = None,
    *,
    cutover: bool = False,
) -> None:
    invalid = [key for key in insert_settings or {} if not _SETTING_NAME.fullmatch(key)]
    if invalid:
        names = ", ".join(f"'{key}'" for key in invalid)
        msg = (
            f"insertSettings has a key that is not a setting name: {names}. A setting name "
            "is letters, digits and underscores, not starting with a digit."
        )
        raise BackfillConfigError(msg)
    named: list[str] = []
    delivery: dict[str, list[str]] = {}
    for key in insert_settings or {}:
        name = _compulsory_name(key, aliases, cutover=cutover)
        if name is None:
            continue
        if name in DELIVERY_PINS:
            delivery.setdefault(name, []).append(key)
        else:
            named.append(key if name == key else f"{key} (an alias of {name})")
    if named:
        written = ", ".join(
            [
                *(f"{name}={value}" for name, value in _fixed_settings(cutover=cutover).items()),
                f"{_TOKEN_SETTING} per chunk",
                _PROOF_PINS_SQL,
            ]
        )
        msg = (
            f"insertSettings sets {', '.join(named)}, which chkit sets itself on every "
            f"backfill chunk INSERT ({written}): remove it from insertSettings."
        )
        raise BackfillConfigError(msg)
    for name, keys in delivery.items():
        if len(keys) > 1:
            msg = (
                f"insertSettings sets {name} more than once ({', '.join(keys)}). "
                "Keep one of them."
            )
            raise BackfillConfigError(msg)


def effective_insert_settings(
    insert_settings: Mapping[str, str | int | float | bool] | None,
    aliases: Mapping[str, str] | None = None,
) -> dict[str, str | int | float | bool]:
    effective: dict[str, str | int | float | bool] = {}
    for key, value in (insert_settings or {}).items():
        name = {**PINNED_SETTING_ALIASES, **(aliases or {})}.get(key, key)
        effective[name if name in DELIVERY_PINS else key] = value
    return effective


_DELIVERY_DEFAULTS: dict[str, tuple[str, ...]] = {
    "distributed_foreground_insert": ("1", "true"),
    "materialized_views_ignore_errors": ("0", "false"),
}


def _is_delivery_default(name: str, value: str | int | float | bool) -> bool:
    text = value.lower() if isinstance(value, str) else _render_insert_setting_value(value)
    return text in _DELIVERY_DEFAULTS[name]


def chunk_insert_settings_sql(
    insert_settings: Mapping[str, str | int | float | bool] | None = None,
    *,
    token: str = "",
    cutover: bool = False,
) -> str:
    # A later setting wins, so chkit's required ones come last.
    assert_insert_settings_keep_pinned(insert_settings, cutover=cutover)
    effective = effective_insert_settings(insert_settings)
    parts = [
        f"{key}={_render_insert_setting_value(value)}"
        for key, value in effective.items()
        if key not in DELIVERY_PINS
    ]
    parts.extend(
        f"{name}={_render_insert_setting_value(effective[name]) if name in effective else value}"
        for name, value in PINNED_INSERT_SETTINGS.items()
        if name in DELIVERY_PINS
    )
    parts.extend(f"{name}={value}" for name, value in _fixed_settings(cutover=cutover).items())
    if token:
        parts.append(f"{_TOKEN_SETTING}='{token}'")
    parts.append(_PROOF_PINS_SQL)
    return ", ".join(parts)


def delivery_override_warning(
    insert_settings: Mapping[str, str | int | float | bool] | None,
) -> str | None:
    overridden = [
        f"{name}={_render_insert_setting_value(value)} ({DELIVERY_PINS[name]})"
        for name, value in effective_insert_settings(insert_settings).items()
        if name in DELIVERY_PINS and not _is_delivery_default(name, value)
    ]
    if not overridden:
        return None
    return (
        "Warning: insertSettings overrides what every backfill chunk INSERT sets by "
        f"default: {'; '.join(overridden)}."
    )


def build_chunk_execution_sql(
    *,
    plan_id: str,
    chunk: Chunk,
    target: str,
    table: TableProfile,
    source_target: str | None = None,
    mv_replay_queries: list[str] | None = None,
    target_columns: list[str] | None = None,
    idempotency_token: str | None = None,
    insert_settings: Mapping[str, str | int | float | bool] | None = None,
    cutover_key: list[str] | None = None,
) -> str:
    resolved_source = source_target if source_target is not None else target
    token = idempotency_token if idempotency_token is not None else ""
    header = f"/* chkit backfill plan={plan_id} chunk={chunk.id} token={token} */"
    settings = _build_settings_clause(token, insert_settings)
    chunk_conditions = _build_chunk_conditions(chunk, table.sort_keys)

    if cutover_key and target_columns:
        return _build_cutover_chunk_sql(
            chunk=chunk,
            target=target,
            table=table,
            source_target=resolved_source,
            target_columns=target_columns,
            cutover_key=cutover_key,
            header=header,
            chunk_conditions=chunk_conditions,
            insert_settings=insert_settings,
        )

    if mv_replay_queries:
        # One INSERT, so a single query_id and dedup token cover the chunk.
        columns = (
            ", ".join(_quote_identifier(name) for name in target_columns)
            if target_columns
            else None
        )
        selects: list[str] = []
        for query in mv_replay_queries:
            filtered = _inject_partition_filter(query, chunk.partition_id)
            for condition in chunk_conditions:
                filtered = _inject_where_condition(filtered, condition)
            selects.append(f"SELECT {columns}\nFROM (\n{filtered}\n)" if columns else filtered)
        insert = f"INSERT INTO {target} ({columns})" if columns else f"INSERT INTO {target}"
        return "\n".join([header, insert, "\nUNION ALL\n".join(selects), settings])

    lines = [
        header,
        f"INSERT INTO {target}",
        "SELECT *",
        f"FROM {resolved_source}",
        f"WHERE _partition_id = {_quote_sql_string(chunk.partition_id)}",
    ]

    lines.extend(f"  AND {condition}" for condition in chunk_conditions)

    lines.append(settings)
    return "\n".join(lines)


def _build_cutover_chunk_sql(
    *,
    chunk: Chunk,
    target: str,
    table: TableProfile,
    source_target: str,
    target_columns: list[str],
    cutover_key: list[str],
    header: str,
    chunk_conditions: list[str],
    insert_settings: Mapping[str, str | int | float | bool] | None,
) -> str:
    # Skips keys the shadow holds, so a retry never duplicates rows; select_sequential_consistency
    # makes a SharedMergeTree replica see the rows other replicas committed.
    columns = ", ".join(_quote_identifier(name) for name in target_columns)
    key = ", ".join(_quote_identifier(name) for name in cutover_key)
    copied = set(target_columns)
    shadow_conditions: list[str] = []
    for range_ in chunk.ranges:
        sort_key = _sort_key_at(table.sort_keys, range_.dimension_index)
        if sort_key is None or sort_key.name.strip("`") not in copied:
            continue
        shadow_conditions.extend(_build_range_bound_conditions(range_, sort_key))
    narrowed = f" WHERE {' AND '.join(shadow_conditions)}" if shadow_conditions else ""
    lines = [
        header,
        f"INSERT INTO {target} ({columns})",
        f"SELECT {columns}",
        f"FROM {source_target}",
        f"WHERE _partition_id = {_quote_sql_string(chunk.partition_id)}",
        *(f"  AND {condition}" for condition in chunk_conditions),
        f"  AND ({key}) NOT IN (SELECT {key} FROM {target}{narrowed})",
        f"SETTINGS {chunk_insert_settings_sql(insert_settings, cutover=True)}",
    ]
    return "\n".join(lines)


def build_where_clause_from_ranges(
    partition_id: str,
    ranges: list[ChunkRange],
    sort_keys: list[SortKey],
) -> str:
    conditions = [f"_partition_id = {_quote_sql_string(partition_id)}"]

    for range_ in ranges:
        sort_key = _sort_key_at(sort_keys, range_.dimension_index)
        if sort_key is None:
            continue
        conditions.extend(_build_range_bound_conditions(range_, sort_key))

    return "\n  AND ".join(conditions)


def build_where_clause_from_chunk(chunk: Chunk, table: TableProfile) -> str:
    return build_where_clause_from_ranges(
        chunk.partition_id, chunk.ranges, table.sort_keys
    )


def build_estimate_sql(
    filter_: EstimateFilter,
    sort_keys: list[SortKey],
    context: PlannerContext,
    row_probe_strategy: RowProbeStrategy,
) -> str:
    where_clause = _build_where_clause_from_filter(filter_, sort_keys)
    if row_probe_strategy == "count":
        return (
            f"SELECT count() AS cnt FROM {context.database}.{context.table} "
            f"WHERE {where_clause}"
        )
    return (
        f"EXPLAIN ESTIMATE SELECT count() FROM {context.database}.{context.table} "
        f"WHERE {where_clause}"
    )


def build_count_sql(
    filter_: EstimateFilter,
    sort_keys: list[SortKey],
    *,
    database: str,
    table: str,
) -> str:
    where_clause = _build_where_clause_from_filter(filter_, sort_keys)
    return f"SELECT count() AS cnt FROM {database}.{table} WHERE {where_clause}"


def rewrite_select_columns(query: str, target_columns: list[str]) -> str:
    trimmed = _js_trim_end(query)

    bounds = _find_select_projection_bounds(trimmed)
    if bounds is None:
        return query
    select_pos, from_pos = bounds

    projection_start = select_pos + len("SELECT")
    raw_projection = _js_trim(trimmed[projection_start:from_pos])
    prefix, projection = _split_projection_prefix(raw_projection)

    items = [_js_trim(item) for item in split_top_level(projection, ",")]
    alias_map = _build_alias_map(items)

    rewritten = [alias_map.get(column, column) for column in target_columns]
    return (
        f"{trimmed[:projection_start]} {prefix}{', '.join(rewritten)}"
        f"\n{trimmed[from_pos:]}"
    )


def extract_source_table_ref(query: str) -> dict[str, str] | None:
    from_hit = next(
        (hit for hit in find_top_level_keywords(query, ["FROM"]) if hit[0] == "FROM"),
        None,
    )
    if from_hit is None:
        return None

    token = _read_first_table_token(query[from_hit[1] + len("FROM") :])
    if token is None:
        return None

    return _parse_table_identifier(token)


def _read_first_table_token(text: str) -> str | None:
    index = 0
    while index < len(text) and _is_js_space(text[index]):
        index += 1
    if index >= len(text) or text[index] == "(":
        return None

    token = ""
    in_backtick = False
    while index < len(text):
        char = text[index]
        if char == "`":
            in_backtick = not in_backtick
            token += char
            index += 1
            continue
        if in_backtick:
            token += char
            index += 1
            continue
        if char == "(":
            return None
        if _is_js_space(char) or char in {",", ")"}:
            break
        token += char
        index += 1

    return token if len(token) > 0 else None


def _parse_table_identifier(ref: str) -> dict[str, str] | None:
    segments: list[str] = []
    current = ""
    in_backtick = False
    for char in ref:
        if char == "`":
            in_backtick = not in_backtick
            continue
        if char == "." and not in_backtick:
            segments.append(current)
            current = ""
            continue
        current += char
    segments.append(current)

    if len(segments) == 1:
        table = segments[0]
        return {"table": table} if table else None
    if len(segments) == 2:  # noqa: PLR2004 — db.table
        database, table = segments
        return {"database": database, "table": table} if database and table else None
    return None


def inject_sort_key_filter(
    query: str,
    sort_key_column: str,
    category: SortKeyCategory,
    from_: str,
    to: str,
) -> str:
    if category == "datetime":
        condition = (
            f"{sort_key_column} >= parseDateTimeBestEffort({_quote_sql_string(from_)})\n"
            f"  AND {sort_key_column} < parseDateTimeBestEffort({_quote_sql_string(to)})"
        )
    elif category == "string":
        condition = (
            f"{sort_key_column} >= unhex('{latin1_bytes(from_).hex()}')\n"
            f"  AND {sort_key_column} < unhex('{latin1_bytes(to).hex()}')"
        )
    else:
        condition = (
            f"{sort_key_column} >= {_quote_sql_string(from_)}\n"
            f"  AND {sort_key_column} < {_quote_sql_string(to)}"
        )

    return _inject_where_condition(query, condition)


def _find_select_projection_bounds(sql: str) -> tuple[int, int] | None:
    hits = find_top_level_keywords(sql, ["SELECT", "FROM"])

    select_pos = next((hit[1] for hit in hits if hit[0] == "SELECT"), -1)
    if select_pos == -1:
        return None

    from_pos = next(
        (hit[1] for hit in hits if hit[0] == "FROM" and hit[1] > select_pos), -1
    )
    if from_pos == -1:
        return None

    return select_pos, from_pos


_DISTINCT_RE = re.compile(
    f"^DISTINCT(?![0-9A-Za-z_])[{_JS_WS_CLASS}]*", re.IGNORECASE
)


def _split_projection_prefix(raw_projection: str) -> tuple[str, str]:
    distinct_match = _DISTINCT_RE.match(raw_projection)
    if distinct_match is None:
        return "", raw_projection

    prefix = distinct_match.group(0)
    return prefix, _js_trim(raw_projection[len(prefix) :])


def _build_alias_map(items: list[str]) -> dict[str, str]:
    alias_map: dict[str, str] = {}

    for item in items:
        if item == "*":
            continue
        alias = _find_column_alias(item)
        if alias is not None:
            alias_map[alias] = item

    return alias_map


def _find_column_alias(item: str) -> str | None:
    hits = find_top_level_keywords(item, ["AS"])
    if not hits:
        return None
    as_hit = hits[-1]
    return _js_trim(item[as_hit[1] + len("AS") :])


def _inject_partition_filter(query: str, partition_id: str) -> str:
    return _inject_where_condition(
        query, f"_partition_id = {_quote_sql_string(partition_id)}"
    )


def _inject_where_condition(query: str, condition: str) -> str:
    trimmed = _js_trim_end(query)
    hits = find_top_level_keywords(trimmed, _TRAILING_CLAUSE_KEYWORDS)

    where_hit = next((hit for hit in hits if hit[0] == "WHERE"), None)
    trailing = [
        hit
        for hit in hits
        if hit[0] != "WHERE" and (where_hit is None or hit[1] > where_hit[1])
    ]
    first_trailing = trailing[0] if trailing else None

    insert_at = first_trailing[1] if first_trailing is not None else len(trimmed)
    before = _js_trim_end(trimmed[:insert_at])
    after = trimmed[insert_at:]

    if where_hit is not None:
        return f"{before}\n  AND {condition}" + (f"\n{after}" if after else "")

    return f"{before}\nWHERE {condition}" + (f"\n{after}" if after else "")


KeywordHit = tuple[str, int]


def _scan_sql_tokens(
    sql: str,
    visit: Callable[[str, int, int], None],
) -> None:
    depth = 0
    index = 0

    while index < len(sql):
        char = sql[index]
        if char == "(":
            depth += 1
            index += 1
            continue
        if char == ")":
            depth -= 1
            index += 1
            continue
        if char == "'":
            index += 1
            while index < len(sql) and sql[index] != "'":
                if sql[index] == "\\":
                    index += 1
                index += 1
            index += 1
            continue
        visit(char, index, depth)
        index += 1


def find_top_level_keywords(
    sql: str, keywords: tuple[str, ...] | list[str]
) -> list[KeywordHit]:
    upper = sql.upper()
    hits: list[KeywordHit] = []

    def visit(_char: str, index: int, depth: int) -> None:
        if depth != 0:
            return
        if index > 0 and not _is_js_space(sql[index - 1]):
            return

        keyword = next(
            (
                candidate
                for candidate in keywords
                if _keyword_starts_at(sql, upper, index, candidate)
            ),
            None,
        )
        if keyword is not None:
            hits.append((keyword, index))

    _scan_sql_tokens(sql, visit)

    return hits


def _keyword_starts_at(sql: str, upper: str, index: int, keyword: str) -> bool:
    if not upper.startswith(keyword, index):
        return False
    after = index + len(keyword)
    return after >= len(sql) or _is_js_space(sql[after])


def split_top_level(sql: str, delimiter: str) -> list[str]:
    segments: list[str] = []
    state = {"start": 0}

    def visit(char: str, index: int, depth: int) -> None:
        if depth == 0 and char == delimiter:
            segments.append(sql[state["start"] : index])
            state["start"] = index + 1

    _scan_sql_tokens(sql, visit)
    segments.append(sql[state["start"] :])

    return segments


def _quote_identifier(name: str) -> str:
    escaped = name.replace("\\", "\\\\").replace("`", "\\`")
    return f"`{escaped}`"


def _quote_sql_string(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace("'", "\\'")
    return f"'{escaped}'"


def _format_bound(value: str, sort_key: SortKey) -> str:
    if sort_key.category == "datetime":
        return f"parseDateTimeBestEffort({_quote_sql_string(value)})"

    if sort_key.category == "string":
        return f"unhex('{latin1_bytes(value).hex()}')"

    # A bare literal equal to the _partition_id makes the analyzer compare the two as strings,
    # and the filter then matches nothing.
    return f"CAST({_quote_sql_string(value)}, {_quote_sql_string(sort_key.type)})"


def _build_range_bound_conditions(range_: ChunkRange, sort_key: SortKey) -> list[str]:
    conditions: list[str] = []

    if range_.from_ is not None:
        conditions.append(f"{sort_key.name} >= {_format_bound(range_.from_, sort_key)}")
    if range_.to is not None:
        conditions.append(f"{sort_key.name} < {_format_bound(range_.to, sort_key)}")

    return conditions


def _build_settings_clause(
    token: str,
    insert_settings: Mapping[str, str | int | float | bool] | None = None,
) -> str:
    return f"SETTINGS {chunk_insert_settings_sql(insert_settings, token=token)}"


def _render_insert_setting_value(value: str | int | float | bool) -> str:
    # Escaped so a value cannot close its quote.
    if isinstance(value, str):
        escaped = value.replace("\\", "\\\\").replace("'", "\\'")
        return f"'{escaped}'"
    if isinstance(value, bool):
        return "true" if value else "false"
    return js_number_to_string(float(value)) if isinstance(value, float) else str(value)


def _sort_key_at(sort_keys: list[SortKey], index: int) -> SortKey | None:
    if 0 <= index < len(sort_keys):
        return sort_keys[index]
    return None


def _build_chunk_conditions(chunk: Chunk, sort_keys: list[SortKey]) -> list[str]:
    conditions: list[str] = []
    for range_ in chunk.ranges:
        sort_key = _sort_key_at(sort_keys, range_.dimension_index)
        if sort_key is None:
            continue
        conditions.extend(_build_range_bound_conditions(range_, sort_key))
    return conditions


def _build_where_clause_from_filter(
    filter_: EstimateFilter, sort_keys: list[SortKey]
) -> str:
    conditions = [f"_partition_id = {_quote_sql_string(filter_.partition_id)}"]

    for range_ in filter_.ranges:
        sort_key = _sort_key_at(sort_keys, range_.dimension_index)
        if sort_key is None:
            continue

        if (
            filter_.exact_dimension_index == range_.dimension_index
            and filter_.exact_value is not None
        ):
            conditions.append(
                f"{sort_key.name} = {_format_bound(filter_.exact_value, sort_key)}"
            )
            continue

        conditions.extend(_build_range_bound_conditions(range_, sort_key))

    return " AND ".join(conditions)


__all__ = [
    "build_chunk_execution_sql",
    "build_count_sql",
    "build_estimate_sql",
    "build_where_clause_from_chunk",
    "build_where_clause_from_ranges",
    "extract_source_table_ref",
    "find_top_level_keywords",
    "inject_sort_key_filter",
    "rewrite_select_columns",
    "split_top_level",
]
