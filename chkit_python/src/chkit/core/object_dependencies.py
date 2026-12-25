"""Object dependencies between schema definitions, for ordering migration DDL.

1:1 port of ``packages/core/src/object-dependencies.ts`` (#231).
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable, Mapping, Sequence, Set
from dataclasses import dataclass, field
from typing import Final, Literal, TypeAlias, TypeVar

from chkit.core.canonical import definition_key
from chkit.core.column_default import parse_column_default
from chkit.core.model import (
    DictionaryDefinition,
    MaterializedViewDefinition,
    SchemaDefinition,
    TableDefinition,
    ViewDefinition,
)
from chkit.core.sql_lexer import (
    SQLToken,
    identifier_name,
    is_trivia,
    string_literal_value,
    tokenize_sql,
)

# Definition key -> keys of the other definitions in the same set it references.
DependencyGraph: TypeAlias = Mapping[str, Set[str]]

_T = TypeVar("_T")

# Functions whose first argument names a dictionary or Join table, plus the
# dictionary() table function.
_OBJECT_NAME_FUNCTION: Final[re.Pattern[str]] = re.compile(
    r"(dictGet\w*|dictHas|dictIsIn|joinGet|joinGetOrNull|dictionary)", re.IGNORECASE
)
# Table functions that find their tables by name or pattern.
_INDIRECT_TABLE_FUNCTION: Final[re.Pattern[str]] = re.compile(
    r"(merge|cluster(AllReplicas)?|remote(Secure)?)", re.IGNORECASE
)
_MEMBERSHIP_FUNCTION: Final[re.Pattern[str]] = re.compile(
    r"(global)?(not)?(null)?in", re.IGNORECASE
)
# The words a WITH list can follow, besides `(` and the start of the query.
_BEFORE_WITH_LIST: Final[frozenset[str]] = frozenset(
    {"(", "union", "except", "intersect", "all", "distinct"}
)
# After these words comes an operand or a name, never a clause.
_BEFORE_NAME: Final[frozenset[str]] = frozenset(
    {
        "as", "from", "join", "using", "on", "and", "or", "not", "in", "is", "like",
        "ilike", "between", "case", "when", "then", "else", "div", "mod",
    }
)
_LITERAL_SEQUENCE: Final[re.Pattern[str]] = re.compile(r"\( 1(?: , 1)* \)|\[ 1(?: , 1)* \]")
# `WITH TOTALS`, `WITH ROLLUP`, `WITH CUBE`, `WITH FILL` and `WITH TIES` are
# modifiers, not the start of a WITH list.
_WITH_MODIFIER: Final[frozenset[str]] = frozenset({"totals", "rollup", "cube", "fill", "ties"})


@dataclass(frozen=True, slots=True)
class _ObjectReference:
    database: str
    name: str
    unqualified: bool = False


@dataclass(slots=True)
class _PendingCte:
    name: str
    body_at: int


@dataclass(slots=True)
class _QueryScope:
    """One parenthesis level of a SQL text; the whole text is the outermost level."""

    # The level holds a query, so `FROM`/`JOIN` name tables here.
    query: bool
    in_from: bool = False
    # CTE names declared by this level's WITH list so far.
    cte_names: set[str] = field(default_factory=set[str])
    # Literal aliases (`WITH (1, 2) AS ids`) declared by this level's WITH list so far.
    literal_aliases: set[str] = field(default_factory=set[str])
    # The first token of the WITH entry being read.
    entry_at: int = 0
    # Open `[` at this level, whose commas separate array elements.
    brackets: int = 0
    # Inside `position(`, before its first `IN` or comma.
    position: bool = False
    # This level's WITH list, from `WITH` to its SELECT.
    with_list: Literal["none", "open", "recursive"] = "none"
    # A CTE whose body opens at token `body_at`; its name is declared when that body closes.
    pending_cte: _PendingCte | None = None
    # On a CTE body: the name the enclosing level declares when this body closes.
    declares_on_close: str | None = None


def build_dependency_graph(
    definitions: Sequence[SchemaDefinition], renamed: Mapping[str, str] | None = None
) -> dict[str, set[str]]:
    """Edges from every definition to the definitions it reads, restricted to the given set.

    Expects canonical definitions (``canonicalize_definitions``).
    ``renamed`` maps names from before a rename to the renamed definitions' keys.
    """
    keys_by_name: dict[str, list[str]] = {}
    for definition in definitions:
        keys_by_name.setdefault(f"{definition.database}.{definition.name}", []).append(
            definition_key(definition)
        )
    for name, key in (renamed or {}).items():
        keys_by_name.setdefault(name, []).append(key)

    graph: dict[str, set[str]] = {}
    for definition in definitions:
        key = definition_key(definition)
        edges: set[str] = set()
        for ref in _definition_references(definition):
            for target in keys_by_name.get(f"{ref.database}.{ref.name}", []):
                if target != key:
                    edges.add(target)
        graph[key] = edges
    return graph


def order_by_dependencies(
    items: Sequence[_T],
    key_of: Callable[[_T], str],
    prerequisites_of: Callable[[str], Iterable[str]],
) -> list[_T]:
    """Stable topological order.

    Items whose prerequisites are all placed keep their input order; an item
    moves behind every prerequisite found in ``items``. Members of a dependency
    cycle stay together in input order, and whatever depends on the cycle
    comes after all of them.
    """
    indexes_by_key: dict[str, list[int]] = {}
    for index, item in enumerate(items):
        indexes_by_key.setdefault(key_of(item), []).append(index)
    prerequisites: list[list[int]] = []
    for index, item in enumerate(items):
        found: dict[int, None] = {}
        for key in prerequisites_of(key_of(item)):
            for other in indexes_by_key.get(key, []):
                if other != index:
                    found[other] = None
        prerequisites.append(list(found))

    components = strongly_connected_components(prerequisites)
    component_of = [0] * len(items)
    for component, members in enumerate(components):
        for member in members:
            component_of[member] = component

    placed: set[int] = set()
    ordered: list[_T] = []
    # Components sorted by their earliest member keep cycle-free input order.
    pending = sorted(
        ((component, sorted(members)) for component, members in enumerate(components)),
        key=lambda entry: entry[1][0] if entry[1] else 0,
    )
    while pending:
        ready_at = next(
            (
                position
                for position, (component, members) in enumerate(pending)
                if all(
                    component_of[other] == component or component_of[other] in placed
                    for member in members
                    for other in prerequisites[member]
                )
            ),
            None,
        )
        if ready_at is None:
            msg = "order_by_dependencies: no component is ready, but the component graph is acyclic"
            raise RuntimeError(msg)
        component, members = pending.pop(ready_at)
        placed.add(component)
        ordered.extend(items[member] for member in members)
    return ordered


def invert_dependency_graph(graph: DependencyGraph) -> dict[str, set[str]]:
    """Reverses every edge: key -> keys of the definitions that reference it."""
    inverted: dict[str, set[str]] = {}
    for key, targets in graph.items():
        for target in targets:
            inverted.setdefault(target, set()).add(key)
    return inverted


def _definition_references(definition: SchemaDefinition) -> list[_ObjectReference]:
    if isinstance(definition, ViewDefinition):
        return _sql_references(definition.as_, definition.database)
    if isinstance(definition, MaterializedViewDefinition):
        depends_on = (definition.refresh.depends_on if definition.refresh else None) or []
        return [
            *_sql_references(definition.as_, definition.database),
            _ObjectReference(definition.to.database, definition.to.name),
            *(_ObjectReference(dep.database, dep.name) for dep in depends_on),
        ]
    if isinstance(definition, TableDefinition):
        return _table_references(definition)
    return _dictionary_source_references(definition)


def _table_references(definition: TableDefinition) -> list[_ObjectReference]:
    # Column default expressions, such as
    # `SQLExpression(expression="dictGet('db.dict', 'name', id)")`.
    references: list[_ObjectReference] = []
    for column in definition.columns:
        if column.default is None:
            continue
        parsed = parse_column_default(column.default)
        if parsed.kind == "expression":
            references.extend(_sql_references(parsed.sql, definition.database))
    return references


def _dictionary_source_references(definition: DictionaryDefinition) -> list[_ObjectReference]:
    # SOURCE(CLICKHOUSE(... TABLE 't' DB 'd' ...)) or SOURCE(CLICKHOUSE(... QUERY '...' ...)).
    tokens = _significant_tokens(definition.source)
    if len(tokens) < 2 or tokens[0].text.lower() != "clickhouse" or tokens[1].text != "(":  # noqa: PLR2004
        return []
    params: dict[str, str] = {}
    for i in range(2, len(tokens) - 1):
        key, value = tokens[i], tokens[i + 1]
        if key.kind != "identifier":
            continue
        text = string_literal_value(value)
        if text is not None:
            params[key.text.upper()] = text
    query = params.get("QUERY")
    if query is not None:
        return _sql_references(query, definition.database)
    table = params.get("TABLE")
    if table is None:
        return []
    return [_ObjectReference(params.get("DB", definition.database), table)]


def _sql_references(sql: str, own_database: str) -> list[_ObjectReference]:
    """Objects a SQL query or expression reads.

    Qualified ``db.name`` pairs anywhere, the name argument of
    dictGet-family/joinGet/dictionary(), and unqualified FROM/JOIN targets,
    resolved against ``own_database`` unless a CTE in scope has that name.
    """
    tokens = _significant_tokens(sql)
    root = _QueryScope(query=True)
    scopes = [root]
    references: list[_ObjectReference] = []
    for i, token in enumerate(tokens):
        text = token.text
        scope = scopes[-1]
        if text == "(":
            previous = _text_at(tokens, i - 1).lower()
            lists_tables = (
                scope.in_from
                and not scope.brackets
                and not _is_distinct_from(tokens, i - 1)
                and previous in ("from", "join", ",", "(")
            )
            query = _opens_tables(tokens, i + 1) or (
                _text_at(tokens, i + 1).lower() in ("select", "with")
                and not (lists_tables and _starts_with_table(tokens, i + 1))
            )
            # A CTE's column list is a parenthesis of its own; only the body declares.
            declares_on_close: str | None = None
            if scope.pending_cte is not None and scope.pending_cte.body_at == i:
                declares_on_close = scope.pending_cte.name
                scope.pending_cte = None
            # FROM (a JOIN b): the parenthesis holds tables, starting with its first name.
            table_list = not query and lists_tables
            scopes.append(
                _QueryScope(
                    query=query or table_list,
                    declares_on_close=declares_on_close,
                    position=previous == "position",
                    in_from=table_list,
                )
            )
            if table_list:
                first = _unqualified_table_target(tokens, i, own_database, scopes)
                references.extend([first] if first is not None else [])
            continue
        if text == ")":
            if len(scopes) == 1:
                continue
            scopes.pop()
            if scope.declares_on_close is not None:
                scopes[-1].cte_names.add(scope.declares_on_close)
            continue
        _track_with_list(tokens, i, scope)
        found = (
            _qualified_reference(tokens, i),
            _object_name_argument(tokens, i, own_database),
            _unqualified_table_target(tokens, i, own_database, scopes),
        )
        references.extend(reference for reference in found if reference is not None)
    return references


def _track_with_list(tokens: list[SQLToken], i: int, scope: _QueryScope) -> None:
    # `WITH a AS (…), b AS (…) SELECT …` declares the CTEs `a` and `b` for this
    # level and every level inside it. Each name takes effect when its body
    # closes: a CTE body that names its own CTE reads the real object, and only
    # `WITH RECURSIVE` lets a body see its own name. The list ends at the
    # level's SELECT, so a later `WINDOW w AS (…)` declares nothing.
    token = tokens[i]
    keyword = token.text.lower() if token.kind == "identifier" else ""
    nxt = _text_at(tokens, i + 1).lower()
    if token.text == "[":
        scope.brackets += 1
    if token.text == "]":
        scope.brackets -= 1
    if keyword == "with" or (token.text == "," and not scope.brackets):
        scope.entry_at = i + 1
    if keyword == "with":
        if nxt in _WITH_MODIFIER:
            scope.with_list = "none"
        # A column can be named `with`.
        elif i == 0 or _text_at(tokens, i - 1).lower() in _BEFORE_WITH_LIST:
            scope.with_list = "recursive" if nxt == "recursive" else "open"
        return
    if keyword == "select":
        scope.with_list = "none"
        return
    name = identifier_name(token)
    if name is None or scope.with_list == "none":
        return
    if (
        keyword == "as"
        and not scope.brackets
        and _text_at(tokens, i + 2).lower() in (",", "select")
        and _is_literal(tokens[scope.entry_at : i])
    ):
        scope.literal_aliases.add(identifier_name(tokens[i + 1]) or "")
        return
    previous = _text_at(tokens, i - 1).lower() if i > 0 else ""
    starts_entry = previous in ("with", "recursive", ",")
    body_at = _cte_body_start(tokens, i + 1) if starts_entry else None
    if body_at is None:
        return
    if scope.with_list == "recursive":
        scope.cte_names.add(name)
    else:
        scope.pending_cte = _PendingCte(name=name, body_at=body_at)


def _is_literal(tokens: list[SQLToken]) -> bool:
    # ClickHouse 26.3 substitutes only literal aliases before it binds an `IN`
    # operand to a table. A computed alias loses to a table there, but not on 26.12.
    shape = " ".join(
        "1"
        if token.kind in ("number", "string") or token.text.lower() == "null"
        else token.text
        for token in tokens
    )
    shape = re.sub(r"(^|[(\[,] )- 1", r"\g<1>1", shape)
    previous = ""
    while previous != shape:
        previous = shape
        shape = _LITERAL_SEQUENCE.sub("1", shape)
    return shape == "1"


def _cte_body_start(tokens: list[SQLToken], after_name: int) -> int | None:
    # The `(` that opens a CTE body, after the CTE name: an optional column list
    # `(a, b)`, `AS`, an optional `MATERIALIZED`, then the body. Anything else,
    # such as `lower(x) AS alias`, is an expression alias, not a CTE.
    i = (
        _closing_parenthesis(tokens, after_name) + 1
        if _text_at(tokens, after_name) == "("
        else after_name
    )
    if _text_at(tokens, i).lower() != "as":
        return None
    i += 1
    if _text_at(tokens, i).lower() == "materialized":
        i += 1
    return i if _text_at(tokens, i) == "(" else None


def _closing_parenthesis(tokens: list[SQLToken], open_at: int) -> int:
    # Index of the `)` matching the `(` at `open_at`, or past the end when unbalanced.
    depth = 0
    for i in range(open_at, len(tokens)):
        text = tokens[i].text
        if text == "(":
            depth += 1
        elif text == ")":
            depth -= 1
            if depth == 0:
                return i
    return len(tokens)


def _qualified_reference(tokens: list[SQLToken], i: int) -> _ObjectReference | None:
    # `db.name`, with bare or quoted parts and any comments around the dot. A
    # pair right after another dot is a column path (`db.t.col`), not an object.
    if i + 2 >= len(tokens) or tokens[i + 1].text != ".":
        return None
    if i > 0 and tokens[i - 1].text == ".":
        return None
    database = identifier_name(tokens[i])
    name = identifier_name(tokens[i + 2])
    if database is None or name is None:
        return None
    return _ObjectReference(database, name)


def _object_name_argument(
    tokens: list[SQLToken], i: int, own_database: str
) -> _ObjectReference | None:
    # The first argument of dictGet and the other _OBJECT_NAME_FUNCTION calls:
    # a string (`dictGet('db.dict', …)`) or a bare or quoted name
    # (`dictGet(dict, …)`). ClickHouse resolves an unqualified one against the
    # current database; a qualified `db.dict` is found as a pair.
    token = tokens[i]
    if token.kind != "identifier" or _OBJECT_NAME_FUNCTION.fullmatch(token.text) is None:
        return None
    if _text_at(tokens, i + 1) != "(" or i + 2 >= len(tokens):
        return None
    argument = tokens[i + 2]
    value = string_literal_value(argument)
    if value is not None:
        return _parse_object_name(value, own_database)
    name = identifier_name(argument)
    after = _text_at(tokens, i + 3)
    if name is not None and after in (",", ")"):
        return _ObjectReference(own_database, name, unqualified=True)
    return None


def _membership_target(tokens: list[SQLToken], at: int) -> int:
    # x IN ((t)) and in(x, t) can both read a table as a set.
    target = at + 1
    # The commas of x IN (SELECT a, b …) belong to the subquery. A column can be named `select`.
    first = tokens[at + 3] if at + 3 < len(tokens) else None
    subquery = (
        _text_at(tokens, at + 2).lower() in ("select", "with")
        and first is not None
        and (
            first.text == "("
            if first.kind == "punctuation"
            else first.text.lower() not in _BEFORE_NAME
        )
    )
    if _text_at(tokens, target) == "(" and not subquery:
        i = target + 1
        while i < len(tokens) and tokens[i].text != ")":
            if tokens[i].text == "(":
                i = _closing_parenthesis(tokens, i)
            elif tokens[i].text == ",":
                target = i + 1
                break
            i += 1
    while _text_at(tokens, target) == "(":
        target += 1
    return target


def _drops_columns(tokens: list[SQLToken], at: int) -> bool:
    # `* EXCEPT a` and `* EXCEPT (a, b)` drop columns, while a query follows the set
    # operator. `EXCEPT from` is a column only before a comma, the real FROM or another
    # such EXCEPT: `EXCEPT FROM except SELECT a` reads a table.
    following = _text_at(tokens, at + 1).lower()
    if following == "(":
        return _text_at(tokens, at + 3) in (",", ")")
    if following == "from":
        after = _text_at(tokens, at + 2).lower()
        return after in (",", "from") or (after == "except" and _drops_columns(tokens, at + 2))
    return (
        at + 1 < len(tokens)
        and tokens[at + 1].kind != "punctuation"
        and following
        not in ("select", "with", "all", "distinct", "union", "except", "intersect")
    )


def _is_selected_column(tokens: list[SQLToken], i: int) -> bool:
    # A query has one FROM and its JOINs come after it, so a `from` or `join` with
    # `FROM db.` or `FROM (` still to come at its level is a column of that name.
    if _text_at(tokens, i).lower() == "join" and _text_at(tokens, i - 1) == ",":
        return True
    at = i + 1
    while at < len(tokens):
        text = tokens[at].text.lower()
        if text == "except" and _drops_columns(tokens, at):
            at += _text_at(tokens, at + 1) != "("
        elif text in (")", "union", "except", "intersect"):
            return False
        elif text == "(":
            at = _closing_parenthesis(tokens, at)
        elif (
            text == "from"
            and (_text_at(tokens, at + 1) == "(" or _text_at(tokens, at + 2) == ".")
            and not _is_distinct_from(tokens, at)
        ):
            return True
        at += 1
    return False


def _has_parenthesis_after_comma(tokens: list[SQLToken], i: int) -> bool:
    # Whether `, (` follows `i` at the same level.
    at = i + 1
    while at < len(tokens) and tokens[at].text != ")":
        if tokens[at].text == "(":
            if tokens[at - 1].text == ",":
                return True
            at = _closing_parenthesis(tokens, at)
        at += 1
    return False


def _opens_tables(tokens: list[SQLToken], i: int) -> bool:
    # Whether `from` or `join` at `i` starts a list of tables, not a column of that name.
    return (
        _text_at(tokens, i).lower() in ("from", "join")
        # The dot of `1. FROM` belongs to the number.
        and (_text_at(tokens, i - 1) != "." or (i > 1 and tokens[i - 2].kind == "number"))
        and not _is_selected_column(tokens, i)
        and i + 1 < len(tokens)
        and (tokens[i + 1].kind != "punctuation" or tokens[i + 1].text in ("(", "{"))
    )


def _is_distinct_from(tokens: list[SQLToken], i: int) -> bool:
    # `x IS [NOT] DISTINCT FROM y`, with FROM at `i`.
    words = [token.text.lower() for token in tokens[max(0, i - 3) : i + 1]]
    return words[-3:] == ["is", "distinct", "from"] or words == ["is", "not", "distinct", "from"]


def _expects_name(tokens: list[SQLToken], i: int) -> bool:
    # Whether the token before `i` is followed by an operand or a name, not a clause.
    if i < 1:
        return False
    previous = tokens[i - 1]
    if previous.kind == "punctuation":
        return previous.text not in ("(", ")", "]", "}", "*")
    return previous.text.lower() in _BEFORE_NAME


def _starts_with_table(tokens: list[SQLToken], i: int) -> bool:
    # Whether `select` or `with` at `i`, first in a parenthesis that can hold tables,
    # is a table of that name. Tables reach a JOIN before any FROM; without either,
    # only a token that can follow a table name makes it one.
    following = tokens[i + 1] if i + 1 < len(tokens) else None
    if following is not None and (
        following.text not in (".", ",", ")")
        if following.kind == "punctuation"
        else following.kind in ("number", "string")
    ):
        return False
    at = i + 1
    while at < len(tokens) and tokens[at].text != ")":
        if tokens[at].text == "(":
            at = _closing_parenthesis(tokens, at)
        # `select ARRAY JOIN [1, 2]`: an array, not a table, follows this JOIN.
        if (
            _text_at(tokens, at).lower() == "array"
            and _text_at(tokens, at + 1).lower() == "join"
        ):
            return True
        if _opens_tables(tokens, at) and not _is_distinct_from(tokens, at):
            if tokens[at].text.lower() == "join":
                return True
            # In `select AS from JOIN t`, `from` is an alias. The word before a real
            # FROM can be a column called `from`.
            if (
                _text_at(tokens, at + 1) == "("
                or _text_at(tokens, at + 2) == "."
                or not _expects_name(tokens, at)
                or (
                    _text_at(tokens, at - 1).lower() == "from"
                    and not _opens_tables(tokens, at - 1)
                )
            ):
                return False
        at += 1
    return _text_at(tokens, i + 1).lower() in (".", ",", "as", "final", "sample")


def _ends_from(tokens: list[SQLToken], i: int) -> bool:
    # Whether the word at `i` starts a clause that ends the FROM list. ClickHouse
    # accepts most keywords as names (`app.settings`, `t AS group`), and missing a
    # bare table is worse than reading one too many, so anything doubtful is a name.
    if _expects_name(tokens, i):
        return False
    text = _text_at(tokens, i + 1).lower()
    after = _text_at(tokens, i + 2).lower()
    keyword = tokens[i].text.lower()
    if keyword == "limit":
        return text in ("(", "{", "-") or (
            i + 1 < len(tokens) and tokens[i + 1].kind == "number"
        )
    if keyword in ("union", "except", "intersect"):
        return text in ("all", "distinct", "select", "with", "from", "(")
    # USING a, b lists columns; after USING (a, b), or before (c JOIN d), a comma adds a table.
    if keyword == "using":
        return (
            i + 1 < len(tokens)
            and tokens[i + 1].kind != "punctuation"
            and not _has_parenthesis_after_comma(tokens, i)
        )
    return (
        (keyword == "select" and text not in ("", ".", ",", "=", ")"))
        or (keyword in ("group", "order") and text == "by")
        or (keyword == "settings" and after == "=")
        or (keyword == "window" and after == "as")
    )


def _unqualified_table_target(
    tokens: list[SQLToken], i: int, own_database: str, scopes: list[_QueryScope]
) -> _ObjectReference | None:
    # `FROM name` / `JOIN name` in query context. Skips `ARRAY JOIN expr`,
    # `x IS [NOT] DISTINCT FROM y`, qualified names (found as pairs), table
    # functions (`numbers(10)`) and CTE names declared at this level or above.
    # Comma joins and IN operands count only for an empty `own_database`.
    token = tokens[i]
    keyword = token.text.lower() if token.kind == "identifier" else ""
    previous = _text_at(tokens, i - 1).lower() if i > 0 else ""
    scope = scopes[-1]
    # position(needle IN haystack) is not a membership test.
    position_in = scope.position and keyword == "in"
    if keyword == "in" or token.text == ",":
        scope.position = False
    membership = not own_database and (
        keyword == "in"
        or (
            _text_at(tokens, i + 1) == "("
            and _MEMBERSHIP_FUNCTION.fullmatch(identifier_name(token) or "") is not None
        )
    )
    if position_in or (not scope.query and not membership):
        return None
    # In `USING array JOIN t` and `ON a = array JOIN t`, `array` is a column.
    array_join = (
        keyword == "join"
        and previous == "array"
        and not _expects_name(tokens, i - 1)
        and _text_at(tokens, i - 2) not in ("(", "*")
    )
    joined = _opens_tables(tokens, i) and not array_join and not _is_distinct_from(tokens, i)
    if not own_database:
        if joined or array_join:
            # On 26.3, a table can follow an ARRAY JOIN list as `, (c JOIN d)`.
            scope.in_from = joined or _has_parenthesis_after_comma(tokens, i)
        elif _ends_from(tokens, i):
            scope.in_from = False
    listed = scope.in_from and not scope.brackets and token.text in (",", "(")
    if not (membership or listed or joined):
        return None
    index = _membership_target(tokens, i) if membership else i + 1
    target = identifier_name(tokens[index]) if index < len(tokens) else None
    after = _text_at(tokens, index + 1)
    # In `(from JOIN (a …))` the table is `from`: there is no function `join(…)`.
    called = after == "(" and _text_at(tokens, index).lower() != "join"
    if target is None or after == "." or called:
        return None
    # A subquery, or a constant such as NULL or DATE '2024-01-01', is not a table.
    if membership and (
        _text_at(tokens, index).lower() in ("null", "true", "false")
        or (
            _text_at(tokens, index - 1) == "("
            and _text_at(tokens, index).lower() in ("select", "with", "from")
            and _text_at(tokens, index + 1) not in (")", ",")
        )
        or (index + 1 < len(tokens) and tokens[index + 1].kind == "string")
    ):
        return None
    if any(
        target in scope.cte_names or (membership and target in scope.literal_aliases)
        for scope in scopes
    ):
        return None
    return _ObjectReference(own_database, target, unqualified=True)


def _parse_object_name(value: str, own_database: str) -> _ObjectReference | None:
    # Mirrors ClickHouse's QualifiedTableName::tryParseFromString: one dot
    # splits database and name; no dot means the current database.
    parts = value.split(".")
    if any(len(part) == 0 for part in parts) or len(parts) > 2:  # noqa: PLR2004
        return None
    if len(parts) == 1:
        return _ObjectReference(own_database, parts[0], unqualified=True)
    return _ObjectReference(parts[0], parts[1])


def has_unqualified_reference(sql: str) -> bool:
    """Whether a materialized view query names an object without its database.

    CREATE binds such a name to the session's database, MODIFY QUERY to the
    view's. The table functions can resolve names of their own the same way.
    """
    if any(ref.unqualified for ref in _sql_references(sql, "")):
        return True
    tokens = _significant_tokens(sql)
    return any(
        _text_at(tokens, i + 1) == "("
        and _INDIRECT_TABLE_FUNCTION.fullmatch(identifier_name(token) or "") is not None
        for i, token in enumerate(tokens)
    )


def _significant_tokens(sql: str) -> list[SQLToken]:
    return [token for token in tokenize_sql(sql) if not is_trivia(token)]


def _text_at(tokens: list[SQLToken], i: int) -> str:
    return tokens[i].text if 0 <= i < len(tokens) else ""


def strongly_connected_components(edges: list[list[int]]) -> list[list[int]]:
    # Tarjan's algorithm over index-based edges (`edges[v]` = nodes v points to).
    counter = 0
    index: dict[int, int] = {}
    low_link: dict[int, int] = {}
    on_stack: set[int] = set()
    stack: list[int] = []
    components: list[list[int]] = []
    # The depth-first search keeps its own stack of [node, next edge position],
    # so a long chain (thousands of columns) can't exhaust Python's recursion limit.
    frames: list[list[int]] = []

    def enter(v: int) -> None:
        nonlocal counter
        index[v] = counter
        low_link[v] = counter
        counter += 1
        stack.append(v)
        on_stack.add(v)
        frames.append([v, 0])

    for root in range(len(edges)):
        if root in index:
            continue
        enter(root)
        while frames:
            frame = frames[-1]
            v = frame[0]
            if frame[1] < len(edges[v]):
                w = edges[v][frame[1]]
                frame[1] += 1
                if w not in index:
                    enter(w)
                elif w in on_stack:
                    low_link[v] = min(low_link[v], index[w])
                continue
            frames.pop()
            if frames:
                parent = frames[-1][0]
                low_link[parent] = min(low_link[parent], low_link[v])
            if low_link[v] != index[v]:
                continue
            component: list[int] = []
            while stack:
                w = stack.pop()
                on_stack.discard(w)
                component.append(w)
                if w == v:
                    break
            components.append(component)
    return components
