from __future__ import annotations

import hashlib
from collections.abc import Sequence

from chkit.core.sql_lexer import SQLToken, is_trivia, tokenize_sql


def statement_fingerprint(statement: str) -> str:
    # Migration journals store this value and chkit (TS) computes the same one, so a changed
    # encoding needs a new prefix.
    tokens = [token for token in tokenize_sql(statement) if not is_trivia(token)]
    data_start = _inline_data_start(tokens)
    sql = [
        token.text for token in tokens if data_start is None or token.end <= data_start
    ]
    if data_start is None:
        while sql and sql[-1] == ";":
            sql.pop()
    digest = hashlib.sha256()
    # Length prefixes make token boundaries part of the hash.
    for text in sql:
        encoded = text.encode("utf-8")
        digest.update(f"{len(encoded)}:".encode())
        digest.update(encoded)
    if data_start is not None:
        data = statement[data_start:].encode("utf-8")
        digest.update(f"#{len(data)}:".encode())
        digest.update(data)
    return f"v1:{digest.hexdigest()}"


_ROWS_START = frozenset({"SELECT", "WITH", "VALUES"})


def _inline_data_start(tokens: Sequence[SQLToken]) -> int | None:
    # Inline data is not SQL, so it counts byte for byte.
    if not tokens or tokens[0].text.upper() != "INSERT":
        return None
    depth = 0
    for index, token in enumerate(tokens):
        if token.text == "(":
            depth += 1
        elif token.text == ")":
            depth -= 1
        if depth != 0 or token.kind != "identifier":
            continue
        word = token.text.upper()
        if word in _ROWS_START:
            return None
        previous = tokens[index - 1].text.upper() if index > 0 else None
        is_table_name = previous == "INTO" or (
            previous == "TABLE" and tokens[index - 2].text.upper() == "INTO"
        )
        name = tokens[index + 1] if index + 1 < len(tokens) else None
        if (
            word == "FORMAT"
            and not is_table_name
            and name is not None
            and name.kind == "identifier"
        ):
            return name.end
    return None
