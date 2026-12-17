"""Statement fingerprints. Port of ``packages/core/src/sql-fingerprint.ts``."""

from __future__ import annotations

import hashlib
from collections.abc import Sequence

from chkit.core.sql_lexer import SQLToken, identifier_name, is_trivia, tokenize_sql


def statement_fingerprint(statement: str) -> str:
    """The SQL of a statement, comments and whitespace aside.

    What ClickHouse parses is the same for two statements with the same
    fingerprint. Any other change (a name, a literal, a keyword's case, a
    token added or removed) changes it. Trailing ``;`` do not count. The
    inline data of an ``INSERT … FORMAT <name>`` statement is not SQL:
    everything after the format name counts byte for byte.

    The journal records it per statement, so a resumed or retried migration
    can tell that a statement it skips as completed is the one that ran
    (#599). The ``v1:`` prefix names this encoding; TS computes the same value.
    """
    tokens = [token for token in tokenize_sql(statement) if not is_trivia(token)]
    data_start = _inline_data_start(tokens)
    sql = [
        token.text for token in tokens if data_start is None or token.end <= data_start
    ]
    if data_start is None:
        while sql and sql[-1] == ";":
            sql.pop()
    digest = hashlib.sha256()
    # Each token is length-prefixed, so token boundaries are part of the hash;
    # the inline data starts with ``#``, which no length prefix does.
    for text in sql:
        encoded = text.encode("utf-8")
        digest.update(f"{len(encoded)}:".encode())
        digest.update(encoded)
    if data_start is not None:
        data = statement[data_start:].encode("utf-8")
        digest.update(f"#{len(data)}:".encode())
        digest.update(data)
    return f"v1:{digest.hexdigest()}"


def _inline_data_start(tokens: Sequence[SQLToken]) -> int | None:
    """Where the inline data of ``INSERT … FORMAT <name>`` starts.

    Right after the format name. The clause is a ``FORMAT`` outside parentheses
    and after the table name, followed by a name. ``VALUES`` starts the rows
    another way, and so does a ``SELECT`` or ``WITH``, unless it reads the
    inline data with ``input()``. None for any other statement. A misreading
    only makes the fingerprint stricter.
    """
    words = [token.text.upper() for token in tokens]
    if words[:1] != ["INSERT"]:
        return None
    # `INTO`, an optional `TABLE` and the table name, where any word is a name.
    name_end = 2 if words[1:2] == ["INTO"] else 0
    if words[name_end : name_end + 1] == ["TABLE"]:
        name_end += 1
    while words[name_end + 1 : name_end + 2] == ["."]:
        name_end += 2
    depth = 0
    selects = False
    reads_input = False
    for index, token in enumerate(tokens):
        if token.text == "(":
            depth += 1
        elif token.text == ")":
            depth -= 1
        if index <= name_end:
            continue
        following = tokens[index + 1] if index + 1 < len(tokens) else None
        if (
            selects
            and identifier_name(token) == "input"
            and following is not None
            and following.text == "("
        ):
            reads_input = True
        if depth != 0 or token.kind != "identifier":
            continue
        word = words[index]
        if word in ("SELECT", "WITH"):
            selects = True
        if word == "VALUES" and not selects:
            return None
        if (
            word == "FORMAT"
            and (not selects or reads_input)
            and following is not None
            and following.kind == "identifier"
        ):
            return following.end
    return None
