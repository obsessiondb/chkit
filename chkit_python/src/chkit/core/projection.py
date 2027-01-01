from __future__ import annotations

from chkit.core.key_clause import split_top_level_comma
from chkit.core.model import ProjectionDefinition
from chkit.core.sql_lexer import iter_sql_tokens, js_trim
from chkit.core.sql_normalizer import normalize_sql_fragment
from chkit.core.sql_scan import strip_wrapping_parens


def is_index_projection(projection: ProjectionDefinition) -> bool:
    return projection.index is not None


def _space_after_commas(text: str) -> str:
    out: list[str] = []
    after_comma = False
    for token in iter_sql_tokens(text):
        piece = token.text
        if after_comma and token.kind == "whitespace" and piece.startswith(" "):
            piece = piece[1:]
        after_comma = token.kind == "punctuation" and token.text == ","
        out.append(", " if after_comma else piece)
    return "".join(out)


def normalize_projection_index(index: str) -> str:
    # ClickHouse stores INDEX (b) as INDEX b and rejects INDEX a, b. Must be idempotent.
    # ClickHouse reports ((a, b)) as (a, b).
    expression = normalize_sql_fragment(index)
    stripped = strip_wrapping_parens(expression)
    while stripped != expression:
        expression = stripped
        stripped = strip_wrapping_parens(expression)

    parts = split_top_level_comma(expression)
    if len(parts) == 0:
        return ""
    if len(parts) == 1:
        return _space_after_commas(expression)
    # ClickHouse reports (a, (b)) as (a, b), but keeps (a, (b, c)).
    return f"({', '.join(normalize_projection_index(part) for part in parts)})"


def canonicalize_projection(projection: ProjectionDefinition) -> ProjectionDefinition:
    if is_index_projection(projection):
        index = projection.index if projection.index is not None else ""
        return ProjectionDefinition(
            name=projection.name,
            index=normalize_projection_index(index),
            type=js_trim(projection.type) if projection.type is not None else None,
        )
    return ProjectionDefinition(
        name=projection.name,
        query=normalize_sql_fragment(projection.query)
        if projection.query is not None
        else None,
    )


def render_projection_body(projection: ProjectionDefinition) -> str:
    if is_index_projection(projection):
        index = projection.index if projection.index is not None else ""
        type_text = js_trim(projection.type) if projection.type is not None else ""
        return f"INDEX {normalize_projection_index(index)} TYPE {type_text}"
    return f"({projection.query})"
