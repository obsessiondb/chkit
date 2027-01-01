from __future__ import annotations

import json
from collections.abc import Callable, Sequence

from chkit.core.column_default import parse_column_default
from chkit.core.model import ColumnRenameSuggestion, SchemaDefinition, TableDefinition
from chkit.core.sql_lexer import SQLToken, identifier_name, is_trivia, tokenize_sql

_BINARY_OPERATORS = frozenset(["+", "-", "*", "/", "%", "=", "<", ">"])
_PAIRED_OPERATORS = frozenset(["<=", ">=", "!=", "<>", "==", "||"])
# ClickHouse reads these bare words as literals in any case, even when a column has that name.
_LITERAL_WORDS = frozenset(["false", "inf", "infinity", "nan", "null", "true"])
_NOT_FUNCTIONS = frozenset(["exists", "lambda", "select", "with"])
# Clause words such as left, format and offset are not here: ClickHouse reads them as columns.
# From 26.4, (values(c)) is a subquery.
_EXPRESSION_KEYWORDS = frozenset(
    [
        "all", "and", "any", "array", "as", "asc", "ascending", "between", "both", "by",
        "case", "cast", "collate", "columns", "current", "date", "desc", "descending",
        "distinct", "div", "else", "end", "escape", "except", "exists", "extract", "filter",
        "first", "following", "for", "from", "global", "ignore", "ilike", "in", "interval",
        "is", "lambda", "last", "leading", "like", "mod", "not", "nulls", "or", "order",
        "over", "partition", "position", "preceding", "range", "regexp", "replace",
        "respect", "row", "rows", "select", "substring", "then", "ties", "timestamp",
        "trailing", "trim", "unbounded", "values", "when", "where", "window", "with", "within",
    ]
)
_KEYWORD_FUNCTIONS = frozenset(
    ["array", "ilike", "like", "mod", "not", "position", "range", "replace", "substring", "trim"]
)
_SPECIAL_ARGUMENT_FUNCTIONS = frozenset(
    [
        "date_add", "date_diff", "date_part", "date_sub", "date_trunc", "dateadd", "datediff",
        "datepart", "datesub", "datetrunc", "extract", "timestamp_add", "timestamp_diff",
        "timestamp_sub", "timestampadd", "timestampdiff", "timestampsub",
    ]
)
_TYPE_DEPTH = 32
# After an operand these are keywords; where an operand is expected, ClickHouse reads a column.
_INFIX_KEYWORDS = frozenset(
    {
        "and", "as", "between", "div", "else", "end", "for", "from", "ilike", "in", "is", "like",
        "mod", "or", "then", "when",
    }
)  # fmt: skip
_PREFIX_KEYWORDS = frozenset(
    {
        "all", "any", "array", "asc", "ascending", "both", "by", "case", "cast", "columns", "date",
        "delete", "desc", "descending", "disk", "distinct", "escape", "except", "exists",
        "extract", "global", "group", "interval", "lambda", "leading", "not", "over", "partition",
        "position", "recompress", "regexp", "select", "set", "substring", "timestamp", "to",
        "trailing", "trim", "volume", "where", "with",
    }
)  # fmt: skip
_EXTRACT_UNITS = frozenset(
    {
        "nanosecond", "microsecond", "millisecond", "second", "minute", "hour", "day", "week",
        "month", "quarter", "year",
    }
)  # fmt: skip


def _column_default_reads(
    definitions: Sequence[SchemaDefinition],
    lambdas: bool = False,
    column_key_of: Callable[[str, str, str], str] | None = None,
) -> dict[str, set[str]]:
    key_of = _column_key if column_key_of is None else column_key_of
    graph: dict[str, set[str]] = {}
    for definition in definitions:
        if not isinstance(definition, TableDefinition):
            continue
        database, table_name = definition.database, definition.name
        names = {column.name for column in definition.columns}
        for column in definition.columns:
            if column.default is None:
                continue
            parsed = parse_column_default(column.default)
            if parsed.kind != "expression":
                continue
            read: set[str] = set()
            found = _dotted_names(parsed.sql, names)
            for name in [*found, *_lambda_reads(parsed.sql, names)] if lambdas else found:
                if name != column.name:
                    read.add(key_of(database, table_name, name))
            graph[key_of(database, table_name, column.name)] = read
    return graph


def _plain_facts(
    definitions: Sequence[SchemaDefinition], tables: dict[str, None]
) -> tuple[dict[str, dict[str, set[str]]], set[str]]:
    plain: dict[str, dict[str, set[str]]] = {}
    uncertain: set[str] = set()
    for definition in definitions:
        if not isinstance(definition, TableDefinition):
            continue
        table = _table_id(definition.database, definition.name)
        if table not in tables:
            continue
        table_plain = plain.setdefault(table, {})
        names = {column.name for column in definition.columns}
        for column in definition.columns:
            if column.default is None:
                continue
            parsed = parse_column_default(column.default)
            if parsed.kind != "expression":
                continue
            certain = _plain_reads(
                [token for token in tokenize_sql(parsed.sql) if not is_trivia(token)], names
            )
            if certain is None:
                uncertain.add(table)
                continue
            table_plain[f"{table}\x00{column.name}"] = {
                f"{table}\x00{name}" for name in certain if name != column.name
            }
    return plain, uncertain


def _table_ttl_reads(definitions: Sequence[SchemaDefinition]) -> dict[str, set[str]]:
    graph: dict[str, set[str]] = {}
    for definition in definitions:
        if not isinstance(definition, TableDefinition) or definition.ttl is None:
            continue
        names = {column.name for column in definition.columns}
        graph[_ttl_object_id(definition.database, definition.name)] = {
            _column_object_id(definition.database, definition.name, name)
            for name in _dotted_names(definition.ttl, names)
        }
    return graph


def _plain_reads(tokens: list[SQLToken], columns: set[str]) -> list[str] | None:  # noqa: PLR0915
    count = len(tokens)
    reads: list[str] = []
    frames: list[str] = []

    def text_at(i: int) -> str | None:
        return tokens[i].text if 0 <= i < count else None

    def adjacent(i: int, text: str | None = None) -> bool:
        if i + 1 >= count or tokens[i + 1].start != tokens[i].end:
            return False
        return text is None or tokens[i + 1].text == text

    operand = True
    i = 0
    while i < count:
        token = tokens[i]
        text = token.text
        word = text.lower() if token.kind == "identifier" else None
        if operand:
            if token.kind in ("number", "string"):
                operand = False
            elif (
                word in ("x", "b")
                and i + 1 < count
                and tokens[i + 1].kind == "string"
                and adjacent(i)
            ):
                i += 1
                operand = False
            elif word is not None and word in _LITERAL_WORDS:
                operand = False
            elif word is not None and text_at(i + 1) == "(":
                if word in _NOT_FUNCTIONS or word in _SPECIAL_ARGUMENT_FUNCTIONS:
                    return None
                if (
                    word in _EXPRESSION_KEYWORDS
                    and word != "cast"
                    and word not in _KEYWORD_FUNCTIONS
                ):
                    return None
                i += 1
                if text_at(i + 1) == ")":
                    i += 1
                    operand = False
                else:
                    frames.append("cast" if word == "cast" else "call")
            elif word == "not" and text not in columns:
                pass
            elif word is not None and word in _EXPRESSION_KEYWORDS:
                return None
            elif token.kind in ("identifier", "quoted_identifier"):
                name = identifier_name(token)
                if name is None or name not in columns:
                    return None
                # ALTER's cycle check reads these quoted words as literals, but the computed
                # default reads the column. Only `null` reads its column in both.
                lower = name.lower()
                if lower == "not" or (lower != "null" and lower in _LITERAL_WORDS):
                    return None
                reads.append(name)
                operand = False
            elif text == "(":
                frames.append("group")
            elif text not in ("-", "+"):
                return None
            i += 1
            continue
        if text == ")":
            if not frames:
                return None
            frames.pop()
        elif text == ",":
            if not frames or frames[-1] == "group":
                return None
            frames[-1] = "call"
            operand = True
        elif word == "as" and frames and frames[-1] == "cast":
            end = _parse_type(tokens, i + 1)
            if end == -1 or text_at(end) != ")":
                return None
            i = end
            frames.pop()
        elif word in ("and", "or") and text not in columns:
            operand = True
        elif text == ":" and adjacent(i, ":"):
            end = _parse_type(tokens, i + 2)
            if end == -1:
                return None
            i = end - 1
        elif (
            token.kind == "punctuation"
            and text + (text_at(i + 1) or "") in _PAIRED_OPERATORS
            and adjacent(i)
        ):
            i += 1
            operand = True
        elif text == "-" and adjacent(i, ">"):
            return None
        elif token.kind == "punctuation" and text in _BINARY_OPERATORS:
            operand = True
        else:
            return None
        i += 1
    return reads if not operand and not frames else None


def _parse_type(tokens: list[SQLToken], at: int, depth: int = 0) -> int:
    count = len(tokens)
    if depth > _TYPE_DEPTH or at >= count or tokens[at].kind != "identifier":
        return -1
    if at + 1 >= count or tokens[at + 1].text != "(":
        return at + 1
    j = at + 2
    while True:
        token = tokens[j] if j < count else None
        if token is not None and token.kind == "number":
            j += 1
        elif (
            token is not None
            and token.text == "-"
            and j + 1 < count
            and tokens[j + 1].kind == "number"
        ):
            j += 2
        elif token is not None and token.kind == "string":
            j += 1
            if j < count and tokens[j].text == "=":
                j += 1
                if j < count and tokens[j].text == "-":
                    j += 1
                if j >= count or tokens[j].kind != "number":
                    return -1
                j += 1
        elif (
            token is not None
            and token.kind == "quoted_identifier"
            and j + 1 < count
            and tokens[j + 1].kind == "identifier"
        ):
            j = _parse_type(tokens, j + 1, depth + 1)
            if j == -1:
                return -1
        else:
            j = _parse_type(tokens, j, depth + 1)
            if j == -1:
                return -1
            if j < count and tokens[j].kind == "identifier":
                j = _parse_type(tokens, j, depth + 1)
            if j == -1:
                return -1
        if j < count and tokens[j].text == ")":
            return j + 1
        if j >= count or tokens[j].text != ",":
            return -1
        j += 1


def _dotted_names(sql: str, columns: set[str]) -> list[str]:
    # ClickHouse reads the longest leading part that is a column: n.x is the column n.x if it
    # exists, else a subcolumn of n.
    return _names_read([token for token in tokenize_sql(sql) if not is_trivia(token)], columns)


def _names_read(tokens: list[SQLToken], columns: set[str]) -> list[str]:
    skipped = _not_column_names(tokens)
    found: list[str] = []
    keywords = _keyword_names(tokens, columns, skipped)
    i = 0
    while i < len(tokens):
        first = i
        run: list[str] = []
        element = False
        name = identifier_name(tokens[i])
        while name is not None:
            if not element:
                run.append(name)
            i += 1
            if i >= len(tokens) or tokens[i].text != ".":
                break
            following = tokens[i + 1] if i + 1 < len(tokens) else None
            if following is not None and following.kind == "number":
                element = True
            if following is None:
                name = None
            elif following.kind == "number":
                name = following.text
            else:
                name = identifier_name(following)
            if name is not None:
                i += 1
        if not run:
            i += 1
        if (i < len(tokens) and tokens[i].text == "(") or first in skipped or first in keywords:
            continue
        for start in range(len(run)):
            match = _longest_column_prefix(run[start:], columns)
            if match is not None:
                found.append(match)
                break
    return found


def _longest_column_prefix(parts: list[str], columns: set[str]) -> str | None:
    for end in range(len(parts), 0, -1):
        name = ".".join(parts[:end])
        if name in columns:
            return name
    return None


def _not_column_names(tokens: list[SQLToken]) -> set[int]:
    skipped: set[int] = set()
    count = len(tokens)

    def text_at(i: int) -> str | None:
        return tokens[i].text if 0 <= i < count else None

    def is_pair(i: int, first: str, second: str) -> bool:
        return (
            text_at(i) == first
            and text_at(i + 1) == second
            and tokens[i].end == tokens[i + 1].start
        )

    def is_name(i: int) -> bool:
        return 0 <= i < count and identifier_name(tokens[i]) is not None

    for i, token in enumerate(tokens):
        if is_pair(i, "-", ">"):
            params = _lambda_parameters(tokens, i)
            if params is None:
                continue
            names, start = params
            skipped.update(range(start, i))
            end = _group_end(tokens, i + 2)
            j = i + 2
            while j < end:
                name = identifier_name(tokens[j])
                if name is not None and name in names and text_at(j - 1) != ".":
                    skipped.add(j)
                    while text_at(j + 1) == "." and is_name(j + 2):
                        j += 2
                        skipped.add(j)
                j += 1
        elif is_pair(i, ":", ":"):
            if not is_name(i + 2):
                continue
            stop = _closing_paren(tokens, i + 3) + 1 if text_at(i + 3) == "(" else i + 3
            skipped.update(range(i + 2, stop))
        elif token.kind == "identifier" and token.text.lower() == "cast" and text_at(i + 1) == "(":
            close = _closing_paren(tokens, i + 1)
            depth = 0
            for j in range(i + 2, close):
                inner = tokens[j]
                if inner.text in ("(", "[", "{"):
                    depth += 1
                elif inner.text in (")", "]", "}"):
                    depth -= 1
                elif depth == 0 and inner.kind == "identifier" and inner.text.lower() == "as":
                    skipped.update(range(j, close))
                    break
    return skipped


def _lambda_parameters(tokens: list[SQLToken], arrow: int) -> tuple[set[str], int] | None:
    if arrow < 1:
        return None
    before = tokens[arrow - 1]
    single = identifier_name(before)
    if single is not None:
        return {single}, arrow - 1
    if before.text != ")":
        return None
    names: set[str] = set()
    j = arrow - 2
    while j >= 0:
        name = identifier_name(tokens[j])
        if name is None:
            return None
        names.add(name)
        separator = tokens[j - 1].text if j >= 1 else None
        if separator == "(":
            return names, j - 1
        if separator != ",":
            return None
        j -= 2
    return None


def _lambda_reads(sql: str, columns: set[str]) -> list[str]:
    # ClickHouse's ALTER check for cyclic defaults reads even unused lambda parameters as columns.
    tokens = [token for token in tokenize_sql(sql) if not is_trivia(token)]
    found: list[str] = []
    count = len(tokens)
    for i, token in enumerate(tokens):
        following = tokens[i + 1] if i + 1 < len(tokens) else None
        if following is None or token.text != "-" or following.text != ">":
            continue
        if token.end != following.start:
            continue
        params = _lambda_parameters(tokens, i)
        if params is None:
            continue
        names = params[0]
        found.extend(name for name in sorted(names) if name in columns)
        end = _group_end(tokens, i + 2)
        j = i + 2
        while j < end:
            name = identifier_name(tokens[j])
            if name is not None and name in names and tokens[j - 1].text != ".":
                run = [name]
                while j + 2 < count and tokens[j + 1].text == ".":
                    part = identifier_name(tokens[j + 2])
                    if part is None:
                        break
                    run.append(part)
                    j += 2
                column = _longest_column_prefix(run, columns)
                if column is not None:
                    found.append(column)
            j += 1
    return found


def _group_end(tokens: list[SQLToken], start: int) -> int:
    depth = 0
    for j in range(start, len(tokens)):
        text = tokens[j].text
        if text in ("(", "[", "{"):
            depth += 1
        elif text in (")", "]", "}"):
            if depth == 0:
                return j
            depth -= 1
        elif text == "," and depth == 0:
            return j
    return len(tokens)


def _closing_paren(tokens: list[SQLToken], open_: int) -> int:
    depth = 0
    for j in range(open_, len(tokens)):
        text = tokens[j].text
        if text == "(":
            depth += 1
        elif text == ")":
            depth -= 1
            if depth == 0:
                return j
    return len(tokens)


def _keyword_names(  # noqa: PLR0915 — mirrors TS keywordNames
    tokens: list[SQLToken], columns: set[str], skipped: set[int]
) -> set[int]:
    """When the position of a word is unclear, its read stays."""
    keywords: set[int] = set()
    count = len(tokens)

    def text_at(i: int) -> str | None:
        return tokens[i].text if 0 <= i < count else None

    def assigned(i: int) -> bool:
        return text_at(i + 1) == "=" and text_at(i + 2) != "="

    def bare(i: int) -> str | None:
        return tokens[i].text.lower() if 0 <= i < count and tokens[i].kind == "identifier" else None

    state = "operand"
    i = 0
    while i < count:
        token = tokens[i]
        word = bare(i)
        name = identifier_name(token)
        if token.kind in ("number", "string"):
            state = "ended"
        elif token.kind == "punctuation":
            if token.text in (")", "]", "}"):
                state = "ended"
            elif token.text != ".":
                state = "operand"
        elif name is None:
            state = "unknown"
        elif i in skipped:
            # A lambda parameter or a cast type.
            state = "unknown"
        elif text_at(i + 1) == "(":
            pass
        elif text_at(i - 1) == "." or text_at(i + 1) == ".":
            state = "unknown"
        # A word before a single `=` may be the column that a TTL's SET assigns.
        elif word is not None and word in _LITERAL_WORDS and not assigned(i):
            keywords.add(i)
            state = "ended"
        elif word == "not" and not assigned(i):
            keywords.add(i)
        elif word == "case" and token.text not in columns:
            keywords.add(i)
            if bare(i + 1) == "when":
                i += 1
                keywords.add(i)
            state = "unknown"
        elif word is not None and word in _INFIX_KEYWORDS and state == "ended":
            keywords.add(i)
            state = "ended" if word == "end" else "operand"
            if (
                word == "as"
                and i + 1 < count
                and identifier_name(tokens[i + 1]) is not None
                and i + 1 not in skipped
                and text_at(i + 2) not in (".", "(")
            ):
                i += 1
                keywords.add(i)
                state = "ended"
        elif (
            text_at(i - 1) == "("
            and bare(i - 2) == "extract"
            and word in _EXTRACT_UNITS
            and bare(i + 1) == "from"
        ):
            state = "ended"
        else:
            ended = state == "operand" and name in columns and word not in _PREFIX_KEYWORDS
            state = "ended" if ended else "unknown"
        i += 1
    return keywords


def _column_key(database: str, table: str, column: str) -> str:
    return f"table:{database}.{table}:column:{column}"


# Operation keys of two tables can be the same: table `t:column:x` and column `x:column:a` of `t`.
def _column_object_id(database: str, table: str, column: str) -> str:
    return json.dumps(["column", database, table, column])


def _ttl_object_id(database: str, table: str) -> str:
    return json.dumps(["ttl", database, table])


def _rename_object_id(rename: ColumnRenameSuggestion) -> str:
    return json.dumps(["rename", rename.database, rename.table, rename.from_, rename.to])


def _object_table(id_: str) -> str:
    return json.dumps(json.loads(id_)[1:3])


def _table_id(database: str, table: str) -> str:
    return f"{database}\x00{table}"


def column_rename_key(rename: ColumnRenameSuggestion) -> str:
    return f"table:{rename.database}.{rename.table}:column_rename:{rename.from_}:{rename.to}"
