from __future__ import annotations

import re
from collections.abc import Iterable, Mapping, Sequence
from typing import Any, TypedDict

from chkit.core.sql_lexer import is_trivia, js_regex, js_trim, tokenize_sql

from .sql_udf import SQLUDF, expand_sql_udfs, parse_sql_udf
from .with_alias import fold_with_aliases

# Stays well under ClickHouse's default max_query_size of 262144 bytes.
MAX_BATCH_LITERAL_BYTES = 128_000

_SELECT_LIST_PREFIX_RE = re.compile(js_regex(r"^SELECT\s+0,\s*(.+)$"), re.IGNORECASE | re.DOTALL)
_SELECT_PREFIX_RE = re.compile(js_regex(r"^SELECT\s+(.+)$"), re.IGNORECASE | re.DOTALL)


class FunctionRegistry(TypedDict):
    sql_udfs: dict[str, SQLUDF]
    exact: dict[str, str]
    insensitive: dict[str, str]


def build_function_registry(rows: Sequence[Mapping[str, Any]]) -> FunctionRegistry:
    sql_udfs: dict[str, SQLUDF] = {}
    exact: dict[str, str] = {}
    insensitive: dict[str, str] = {}
    for row in rows:
        name = str(row["name"])
        definition = parse_sql_udf(str(row.get("create_query") or ""))
        if definition is not None:
            sql_udfs[name] = definition
        canonical = str(row["alias_to"]) or name
        exact[name] = canonical
        if row["case_insensitive"]:
            insensitive[name.lower()] = canonical
    return {"exact": exact, "insensitive": insensitive, "sql_udfs": sql_udfs}


def _load_function_registry(client: Any, on_unavailable: Any = None) -> FunctionRegistry:
    try:
        rows = client.query(
            "SELECT name, case_insensitive, alias_to, "
            "if(isValidUTF8(create_query), create_query, '') AS create_query FROM system.functions"
        ).rows
    except Exception as error:
        if on_unavailable is not None:
            on_unavailable(error)
        rows = []
    return build_function_registry(rows)


def normalize_function_names(sql: str, registry: FunctionRegistry) -> str:
    # ClickHouse normalizes the whole name of a dotted call like analytics.FLOOR, so leave it as is.
    tokens = tokenize_sql(sql)
    out: list[str] = []
    for i, token in enumerate(tokens):
        if token.kind == "identifier":
            prv = i - 1
            while prv >= 0 and is_trivia(tokens[prv]):
                prv -= 1
            nxt = i + 1
            while nxt < len(tokens) and is_trivia(tokens[nxt]):
                nxt += 1
            qualified = prv >= 0 and tokens[prv].text == "."
            if not qualified and nxt < len(tokens) and tokens[nxt].text == "(":
                text = token.text
                out.append(
                    registry["exact"].get(text) or registry["insensitive"].get(text.lower()) or text
                )
                continue
        out.append(token.text)
    return "".join(out)


def canonicalize_sql_fragments(
    client: Any,
    fragments: Sequence[str],
    *,
    wrap: bool,
    stored_query_pairs: Sequence[tuple[str, str]] = (),
    on_registry_unavailable: Any = None,
) -> dict[str, str]:
    # A scalar is formatted after "0," because a leading all or distinct is a SELECT modifier.
    unique = list(dict.fromkeys(t for t in (js_trim(f) for f in fragments) if t))
    if not unique:
        return {}

    registry = _load_function_registry(client, on_registry_unavailable)
    if not wrap:
        result = _format_fragments(
            client, unique, "formatQuerySingleLineOrNull(fragment)", None, registry
        )
        _normalize_stored_query_pairs(client, stored_query_pairs, result, registry)
        return result

    result = _format_fragments(
        client,
        unique,
        "formatQuerySingleLineOrNull('SELECT 0, ' || fragment)",
        _SELECT_LIST_PREFIX_RE,
        registry,
    )
    rest = [
        fragment
        for fragment in unique
        if fragment not in result and not _starts_with_select_modifier(fragment)
    ]
    result.update(
        _format_fragments(
            client,
            rest,
            "formatQuerySingleLineOrNull('SELECT ' || fragment)",
            _SELECT_PREFIX_RE,
            registry,
        )
    )
    return result


def _starts_with_select_modifier(fragment: str) -> bool:
    # ClickHouse would read a leading all or distinct as the SELECT modifier and drop it.
    first = next((token for token in tokenize_sql(fragment) if not is_trivia(token)), None)
    return (
        first is not None
        and first.kind == "identifier"
        and first.text.lower() in ("all", "distinct")
    )


def _format_fragments(
    client: Any,
    unique: Sequence[str],
    format_call: str,
    prefix: re.Pattern[str] | None,
    registry: FunctionRegistry,
) -> dict[str, str]:
    result: dict[str, str] = {}
    for batch in _batch_fragments(unique):
        array_literal = ", ".join(_quote_literal(fragment) for fragment in batch)
        rows = client.query(
            "SELECT arrayMap(f -> if(isValidUTF8(f), f, NULL), "
            f"arrayMap(fragment -> {format_call}, [{array_literal}])) AS formatted"
        ).rows
        formatted: list[str | None] = list(rows[0]["formatted"]) if rows else []
        for raw, value in zip(batch, formatted, strict=False):
            if value is None:
                continue
            canonical = js_trim(value) if prefix is None else _strip_prefix(value, prefix)
            if canonical:
                result[raw] = normalize_function_names(canonical, registry)
    return result


def _batch_fragments(fragments: Sequence[str]) -> list[list[str]]:
    batches: list[list[str]] = []
    current: list[str] = []
    size = 0
    for fragment in fragments:
        cost = len(_quote_literal(fragment)) + 2
        if current and size + cost > MAX_BATCH_LITERAL_BYTES:
            batches.append(current)
            current = []
            size = 0
        current.append(fragment)
        size += cost
    if current:
        batches.append(current)
    return batches


def _quote_literal(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace("'", "''")
    return f"'{escaped}'"


def _strip_prefix(formatted: str, prefix: re.Pattern[str]) -> str | None:
    match = prefix.match(formatted)
    return js_trim(match.group(1)) if match else None


def _normalize_stored_query_pairs(
    client: Any,
    pairs: Sequence[tuple[str, str]],
    result: dict[str, str],
    registry: FunctionRegistry,
) -> None:
    # A query shared by several pairs must get one rewrite, whatever its position.
    original = dict(result)
    candidates: dict[str, str] = {}
    for pair in pairs:
        for query in pair:
            canonical = original.get(js_trim(query))
            if not canonical or canonical in candidates:
                continue
            expanded = expand_sql_udfs(canonical, registry["sql_udfs"])
            if expanded is not None and (expanded != canonical or _has_with_clause(canonical)):
                candidates[canonical] = expanded
    if not candidates:
        return
    try:
        formatted = _format_fragments(
            client, list(dict.fromkeys(candidates.values())),
            "formatQuerySingleLineOrNull(fragment)", None, registry
        )
        normalized: dict[str, str] = {}
        for canonical, expanded in candidates.items():
            value = formatted.get(expanded)
            if value:
                normalized[canonical] = fold_with_aliases(value)
        explained = _explain_with_queries(client, normalized.values())
        syntax = _format_fragments(
            client, list(dict.fromkeys(explained.values())),
            "formatQuerySingleLineOrNull(fragment)", None, registry
        )
        for canonical, value in normalized.items():
            explanation = explained.get(value)
            if explanation:
                normalized[canonical] = syntax.get(explanation, value)
        for raw, canonical in original.items():
            if canonical in normalized:
                result[raw] = normalized[canonical]
    except Exception:
        pass


def _explain_with_queries(client: Any, queries: Iterable[str]) -> dict[str, str]:
    explained: dict[str, str] = {}
    for query in queries:
        if not _has_with_clause(query) or query in explained:
            continue
        try:
            rows = client.query("EXPLAIN SYNTAX oneline=1 " + query).rows
            text = js_trim("\n".join(str(row["explain"]) for row in rows))
            if text and "\ufffd" not in text:
                explained[query] = text
        except Exception:
            pass
    return explained


def _has_with_clause(sql: str) -> bool:
    return any(
        token.kind == "identifier" and token.text.upper() == "WITH"
        for token in tokenize_sql(sql)
    )
