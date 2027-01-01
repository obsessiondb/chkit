from __future__ import annotations

import re
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence, Set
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

DependencyGraph: TypeAlias = Mapping[str, Set[str]]

_T = TypeVar("_T")

_OBJECT_NAME_FUNCTION: Final[re.Pattern[str]] = re.compile(
    r"(dictGet\w*|dictHas|dictIsIn|joinGet|joinGetOrNull|dictionary)", re.IGNORECASE
)
_INDIRECT_TABLE_FUNCTION: Final[re.Pattern[str]] = re.compile(
    r"(merge|cluster(AllReplicas)?|remote(Secure)?)", re.IGNORECASE
)
_MEMBERSHIP_FUNCTION: Final[re.Pattern[str]] = re.compile(
    r"(global)?(not)?(null)?in", re.IGNORECASE
)
_BEFORE_WITH_LIST: Final[frozenset[str]] = frozenset(
    {"(", "union", "except", "intersect", "all", "distinct"}
)
_BEFORE_NAME: Final[re.Pattern[str]] = re.compile(
    r"as|from|join|using|on|and|or|not|in|is|like|ilike|between|case|when|then|else|div|mod"
)
# ClickHouse accepts most keywords as names (`app.settings`, `t AS group`). Missing a table is
# worse than reading one too many, so doubt keeps the list open.
_AFTER_FROM_LIST: Final[re.Pattern[str]] = re.compile(
    r"select (?![.,=)]? )|(group|order) by |settings .* =$|window .* as$|limit [\d({-]"
    r"|(union|except|intersect) (all|distinct|select|with|from|\() "
)
# `USING a, b`, not `USING (a, b)`.
_USING_COLUMN: Final[re.Pattern[str]] = re.compile(r'using [\w`"]')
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
    query: bool
    comma_adds: Literal["table", "column"] | None = None
    cte_names: set[str] = field(default_factory=set[str])
    literal_aliases: set[str] = field(default_factory=set[str])
    entry_at: int = 0
    position: bool = False
    with_list: Literal["none", "open", "recursive"] = "none"
    pending_cte: _PendingCte | None = None
    declares_on_close: str | None = None


def build_dependency_graph(
    definitions: Sequence[SchemaDefinition], renamed: Mapping[str, str] | None = None
) -> dict[str, set[str]]:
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
    # Members of a cycle stay together in input order; what depends on the cycle comes after them.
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
    references: list[_ObjectReference] = []
    for column in definition.columns:
        if column.default is None:
            continue
        parsed = parse_column_default(column.default)
        if parsed.kind == "expression":
            references.extend(_sql_references(parsed.sql, definition.database))
    return references


def _dictionary_source_references(definition: DictionaryDefinition) -> list[_ObjectReference]:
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
    tokens = _significant_tokens(sql)
    root = _QueryScope(query=True)
    scopes = [root]
    references: list[_ObjectReference] = []
    for i, token in enumerate(tokens):
        text = token.text
        scope = scopes[-1]
        if text == "[":
            scopes.append(_QueryScope(query=False))
            continue
        if text == "(":
            previous = _word(tokens, i - 1)
            # Only a comma leads back from USING or ARRAY JOIN: `USING a, (c JOIN d)`.
            lists_tables = (
                previous in (",", "(") or _opens_tables(tokens, i - 1)
                if scope.comma_adds == "table"
                else scope.comma_adds == "column" and previous == ","
            )
            query = _opens_tables(tokens, i + 1) or (
                _word(tokens, i + 1) in ("select", "with")
                and not (lists_tables and _starts_with_table(tokens, i + 1))
            )
            declares_on_close: str | None = None
            if scope.pending_cte is not None and scope.pending_cte.body_at == i:
                declares_on_close = scope.pending_cte.name
                scope.pending_cte = None
            table_list = not query and lists_tables
            if lists_tables:
                scope.comma_adds = "table"
            scopes.append(
                _QueryScope(
                    query=query or table_list,
                    declares_on_close=declares_on_close,
                    position=previous == "position",
                    comma_adds="table" if table_list else None,
                )
            )
            if table_list:
                first = _unqualified_table_target(tokens, i, own_database, scopes)
                references.extend([first] if first is not None else [])
            continue
        if text in (")", "]"):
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
    # A CTE body that names its own CTE reads the real object, unless it is WITH RECURSIVE.
    token = tokens[i]
    keyword = token.text.lower() if token.kind == "identifier" else ""
    nxt = _text_at(tokens, i + 1).lower()
    if keyword == "with" or token.text == ",":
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
    # ClickHouse 26.3 substitutes only literal aliases before it binds an `IN` operand to a table.
    # A computed alias loses to a table there, but not on 26.12.
    shape = "".join(
        "1" if kind in ("number", "string") or text.lower() == "null" else text
        for kind, text in ((token.kind, token.text) for token in tokens)
    )
    return bool(re.fullmatch(r"[-1,()\[\]]+", shape)) and not re.search(
        r"[1)\]][-1(\[]|-[^1]|[(\[,][,)\]]", shape
    )


def _cte_body_start(tokens: list[SQLToken], after_name: int) -> int | None:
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
    # A pair right after another dot is a column path (`db.t.col`).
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
    # ClickHouse resolves an unqualified name here against the current database.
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


def _rest_of_level(tokens: list[SQLToken], i: int) -> Iterator[int]:
    at = i + 1
    while at < len(tokens) and tokens[at].text != ")":
        yield at
        at = _closing_parenthesis(tokens, at) + 1 if tokens[at].text == "(" else at + 1


def _expects_name(tokens: list[SQLToken], i: int) -> bool:
    if _kind_at(tokens, i) == "punctuation":
        return tokens[i].text not in ("(", ")", "]", "}", "*")
    return _BEFORE_NAME.fullmatch(_word(tokens, i)) is not None


def _membership_target(tokens: list[SQLToken], at: int) -> int:
    # Both x IN ((t)) and in(x, t) can read a table as a set.
    target = at + 1
    # A column can be named `select`.
    subquery = _word(tokens, at + 2) in ("select", "with") and (
        _text_at(tokens, at + 3) == "("
        or not (_kind_at(tokens, at + 3) == "punctuation" or _expects_name(tokens, at + 3))
    )
    if _text_at(tokens, target) == "(" and not subquery:
        commas = (i + 1 for i in _rest_of_level(tokens, target) if tokens[i].text == ",")
        target = next(commas, target)
    while _text_at(tokens, target) == "(":
        target += 1
    return target


def _drops_columns(tokens: list[SQLToken], at: int) -> bool:
    # `* EXCEPT a` drops a column, but `EXCEPT FROM except SELECT a` reads a table.
    following = _word(tokens, at + 1)
    after = _word(tokens, at + 2)
    if following == "(":
        return _text_at(tokens, at + 3) in (",", ")")
    if following == "from":
        return after in (",", "from") or (after == "except" and _drops_columns(tokens, at + 2))
    return _kind_at(tokens, at + 1) not in (None, "punctuation") and following not in (
        "select", "with", "all", "distinct", "union", "except", "intersect",
    )


def _is_selected_column(tokens: list[SQLToken], i: int) -> bool:
    # A query has one FROM, before its JOINs, so an earlier `from` or `join` is a column.
    if _word(tokens, i) == "join" and _text_at(tokens, i - 1) == ",":
        return True
    for at in _rest_of_level(tokens, i):
        text = _word(tokens, at)
        if text in ("union", "intersect") or (text == "except" and not _drops_columns(tokens, at)):
            return False
        if text == "from" and _word(tokens, at - 1) != "except" and (
            _text_at(tokens, at + 1) == "(" or _text_at(tokens, at + 2) == "."
        ) and not _is_distinct_from(tokens, at):
            return True
    return False


def _is_distinct_from(tokens: list[SQLToken], i: int) -> bool:
    words = " ".join(_word(tokens, at) for at in range(i - 3, i + 1))
    return re.search(r"(^| )is (not )?distinct from$", words) is not None


def _opens_tables(tokens: list[SQLToken], i: int) -> bool:
    return (
        _word(tokens, i) in ("from", "join")
        # The dot of `1. FROM` belongs to the number.
        and (_text_at(tokens, i - 1) != "." or _kind_at(tokens, i - 2) == "number")
        and (
            _kind_at(tokens, i + 1) not in (None, "punctuation")
            or _text_at(tokens, i + 1) in ("(", "{")
        )
        and not _is_distinct_from(tokens, i)
        and not _is_selected_column(tokens, i)
    )


def _starts_with_table(tokens: list[SQLToken], i: int) -> bool:
    following = _word(tokens, i + 1)
    kind = _kind_at(tokens, i + 1)
    if kind in ("number", "string") or (kind == "punctuation" and following not in (".", ",", ")")):
        return False
    for at in _rest_of_level(tokens, i):
        if _word(tokens, at) == "array" and _word(tokens, at + 1) == "join":
            return True
        if _opens_tables(tokens, at):
            return _word(tokens, at) == "join"
    return following in (".", ",", "as", "final", "sample")


def _is_clause(tokens: list[SQLToken], i: int, clause: re.Pattern[str]) -> bool:
    words = " ".join(_word(tokens, at) for at in range(i, i + 3))
    return not _expects_name(tokens, i - 1) and clause.match(words) is not None


def _unqualified_table_target(
    tokens: list[SQLToken], i: int, own_database: str, scopes: list[_QueryScope]
) -> _ObjectReference | None:
    scope = scopes[-1]
    keyword = _word(tokens, i)
    # position(needle IN haystack) is not a membership test.
    position_in = scope.position and keyword == "in"
    if keyword in ("in", ","):
        scope.position = False
    called = _text_at(tokens, i + 1) == "(" and identifier_name(tokens[i])
    membership = (not own_database and not position_in) and (
        keyword == "in" or bool(called and _MEMBERSHIP_FUNCTION.fullmatch(called))
    )
    if not membership and (position_in or not scope.query):
        return None
    # In `USING array JOIN t` and `ON a = array JOIN t`, `array` is a column.
    array_join = (
        keyword == "join"
        and _word(tokens, i - 1) == "array"
        and not _expects_name(tokens, i - 2)
        and _text_at(tokens, i - 2) != "*"
    )
    joined = not array_join and _opens_tables(tokens, i)
    if not own_database:
        if joined:
            scope.comma_adds = "table"
        elif array_join or (scope.comma_adds and _is_clause(tokens, i, _USING_COLUMN)):
            scope.comma_adds = "column"
        elif _is_clause(tokens, i, _AFTER_FROM_LIST):
            scope.comma_adds = None
    if not (membership or joined or (scope.comma_adds == "table" and keyword in (",", "("))):
        return None
    index = _membership_target(tokens, i) if membership else i + 1
    target = identifier_name(tokens[index]) if index < len(tokens) else None
    word = _word(tokens, index)
    after = _text_at(tokens, index + 1)
    # In `(from JOIN (a …))` the table is `from`: there is no function `join(…)`.
    if target is None or after == "." or (after == "(" and word != "join"):
        return None
    subquery = (
        word in ("select", "with", "from")
        and _text_at(tokens, index - 1) == "("
        and after not in (")", ",")
    )
    constant = word in ("null", "true", "false") or _kind_at(tokens, index + 1) == "string"
    if membership and (subquery or constant):
        return None
    if any(target in s.cte_names or (membership and target in s.literal_aliases) for s in scopes):
        return None
    return _ObjectReference(own_database, target, unqualified=True)


def _parse_object_name(value: str, own_database: str) -> _ObjectReference | None:
    # As ClickHouse's QualifiedTableName::tryParseFromString.
    parts = value.split(".")
    if any(len(part) == 0 for part in parts) or len(parts) > 2:  # noqa: PLR2004
        return None
    if len(parts) == 1:
        return _ObjectReference(own_database, parts[0], unqualified=True)
    return _ObjectReference(parts[0], parts[1])


def has_unqualified_reference(sql: str) -> bool:
    # CREATE binds such a name to the session's database, MODIFY QUERY to the view's.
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


def _word(tokens: list[SQLToken], i: int) -> str:
    return _text_at(tokens, i).lower()


def _kind_at(tokens: list[SQLToken], i: int) -> str | None:
    return tokens[i].kind if 0 <= i < len(tokens) else None


def strongly_connected_components(edges: list[list[int]]) -> list[list[int]]:
    counter = 0
    index: dict[int, int] = {}
    low_link: dict[int, int] = {}
    on_stack: set[int] = set()
    stack: list[int] = []
    components: list[list[int]] = []
    # Not recursive: a chain of thousands of columns would exceed Python's recursion limit.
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
