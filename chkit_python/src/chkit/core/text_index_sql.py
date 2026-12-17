"""Small text-index SQL lexer; mirrors core/src/text-index-sql.ts."""

from __future__ import annotations

import re

from chkit.core.sql_lexer import UNICODE_CLOSING_QUOTE, WHITESPACE

_ESCAPES = {"0": 0, "a": 7, "b": 8, "t": 9, "n": 10, "v": 11, "f": 12, "r": 13, "e": 27}
_WORD = re.compile(r"(?:\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|[\w$]+|->|<=|>=|!=|<>|\|\||::|==)")
_CLOSE = {")": "(", "]": "[", "}": "{"}
_HEREDOC_TAG = re.compile(r"\$[A-Za-z0-9_]*\$")
# Mirror ClickHouse's writeProbablyQuotedStringImpl (src/IO/WriteHelpers.cpp),
# plus NULL, which its isValidIdentifier helper excludes separately.
_QUOTED_IDENTIFIERS = {
    "null",
    "true",
    "false",
    "inf",
    "infinity",
    "nan",
    "distinct",
    "all",
    "some",
    "table",
    "select",
    "from",
    "top",
    "values",
}


def string_literal(body: str) -> str:
    """A string literal's body as the canonical literal of the bytes ClickHouse reads from it."""
    data = bytearray()
    i = 0
    while i < len(body):
        char = body[i]
        if body[i : i + 2] == "''":
            data.append(39)
            i += 2
        elif char == "\\":
            next_char = body[i + 1]
            hex_value = body[i + 2 : i + 4]
            if next_char == "x" and re.fullmatch(r"[\da-fA-F]{2}", hex_value):
                data.append(int(hex_value, 16))
                i += 4
            else:
                if next_char == "x":
                    raise ValueError("Invalid hexadecimal SQL escape")
                if next_char == "N":
                    i += 2
                    continue
                if next_char not in _ESCAPES and next_char not in ("'", '"', "`", "\\", "/", "="):
                    data.append(92)
                if next_char in _ESCAPES:
                    data.append(_ESCAPES[next_char])
                else:
                    data.extend(next_char.encode())
                i += 2
        else:
            data.extend(char.encode())
            i += 1
    return _literal_from_bytes(data)


def _literal_from_bytes(data: bytes | bytearray) -> str:
    parts = []
    for byte in data:
        if byte == 39:
            parts.append("\\'")
        elif byte == 92:
            parts.append("\\\\")
        elif 32 <= byte < 127:
            parts.append(chr(byte))
        else:
            parts.append(f"\\x{byte:02x}")
    return "'" + "".join(parts) + "'"


def text_sql_tokens(sql: str) -> list[str]:
    tokens: list[str] = []
    brackets: list[str] = []
    i = 0
    while i < len(sql):
        char = sql[i]
        if char in WHITESPACE:
            i += 1
            continue
        if sql.startswith("--", i):
            end = sql.find("\n", i + 2)
            i = len(sql) if end < 0 else end + 1
            continue
        if sql.startswith("/*", i):
            end = sql.find("*/", i + 2)
            if end < 0:
                raise ValueError("Unterminated SQL comment")
            i = end + 2
            continue
        if char in ("'", '"', "`"):
            start = i
            i += 1
            closed = False
            while i < len(sql):
                if sql[i] == "\\":
                    i += 2
                    continue
                current = sql[i]
                i += 1
                if current == char:
                    if i < len(sql) and sql[i] == char:
                        i += 1
                        continue
                    closed = True
                    break
            if not closed:
                raise ValueError("Unterminated SQL quote")
            raw = sql[start:i]
            tokens.append(string_literal(raw[1:-1]) if char == "'" else raw)
            continue
        closing_quote = UNICODE_CLOSING_QUOTE.get(char)
        if closing_quote is not None:
            # ClickHouse reads \u2018…\u2019 and “…” as written and stores them as '...' and `...`.
            end = sql.find(closing_quote, i + 1)
            if end < 0:
                raise ValueError("Unterminated SQL quote")
            body = sql[i + 1 : end]
            tokens.append(
                _literal_from_bytes(body.encode())
                if char == "\u2018"
                else "`" + re.sub(r"[\\`]", r"\\\g<0>", body) + "`"
            )
            i = end + 1
            continue
        if char == "$":
            # ClickHouse reads $tag$...$tag$ as a raw string and stores it as '...'.
            tag = _HEREDOC_TAG.match(sql, i)
            end = -1 if tag is None else sql.find(tag.group(), tag.end())
            if tag is not None and end >= 0:
                tokens.append(_literal_from_bytes(sql[tag.end() : end].encode()))
                i = end + len(tag.group())
                continue
        if char == ";":
            raise ValueError("Expected a SQL expression, not a statement")
        if char in "([{":
            brackets.append(char)
        if char in _CLOSE and (not brackets or brackets.pop() != _CLOSE[char]):
            raise ValueError("Unbalanced SQL brackets")
        match = _WORD.match(sql, i)
        token = match.group() if match else char
        tokens.append(token)
        i += len(token)
    if brackets:
        raise ValueError("Unbalanced SQL brackets")
    return tokens


# Keywords that are operators after an operand (`a OR (b)`) but function names
# in operand position (`or(a, b)`), and keywords that are never function names.
_BINARY_KEYWORDS = {"and", "or", "in", "is", "like", "ilike", "between", "div", "mod", "regexp"}
_PREFIX_KEYWORDS = {"not", "case", "when", "then", "else"}


def _ends_operand(token: str | None) -> bool:
    if token is None:
        return False
    if token in (")", "]", "}") or token[:1] in ("'", '"', "`"):
        return True
    word = token.lower()
    # NOT and GLOBAL end an operand for what follows: `x NOT IN (...)`, `x GLOBAL IN (...)`.
    return (
        re.match(r"[\w$]", token) is not None
        and word not in _BINARY_KEYWORDS
        and not (word in _PREFIX_KEYWORDS and word != "not")
    )


def _is_call(tokens: list[str], i: int) -> bool:
    """Whether `(` at tokens[i] calls the word before it rather than following a keyword."""
    word = tokens[i - 1]
    if not re.fullmatch(r"[^\W\d]\w*", word):
        return False
    lower = word.lower()
    if lower in _PREFIX_KEYWORDS:
        return False
    return not (lower in _BINARY_KEYWORDS and _ends_operand(tokens[i - 2] if i >= 2 else None))


def format_text_sql(tokens: list[str]) -> str:
    parts = []
    for i, token in enumerate(tokens):
        previous = tokens[i - 1] if i else ""
        tight = (
            i == 0
            or token in (")", "]", "}", ",", ".")
            or previous in ("(", "[", "{", ".")
            or (token == "(" and _is_call(tokens, i))
            # `[` after an operand subscripts it, as ClickHouse writes `lower(s)[1]`;
            # after an operator or keyword it opens an array: `x IN [1]`, `NOT [1]`.
            or (token == "[" and _ends_operand(previous) and previous.lower() != "not")
        )
        parts.append(("" if tight else " ") + token)
    return "".join(parts)


def normalize_text_index_sql(sql: str) -> str:
    return format_text_sql(text_sql_tokens(sql))


def text_expression_fingerprint(sql: str) -> str:
    tokens = text_sql_tokens(sql)
    while tokens and tokens[0] == "(" and tokens[-1] == ")":
        depth = 0
        wraps = True
        for i, token in enumerate(tokens):
            if token == "(":
                depth += 1
            if token == ")":
                depth -= 1
            if depth == 0 and i < len(tokens) - 1:
                wraps = False
                break
        if not wraps:
            break
        tokens = tokens[1:-1]
    return format_text_sql(tokens)


def text_sql_fingerprint(sql: str) -> list[str]:
    """Ignore redundant simple identifier quotes only for comparisons."""
    result = []
    for token in text_sql_tokens(sql):
        match = re.fullmatch(r'([`"])([A-Za-z_][A-Za-z0-9_]*)\1', token)
        if match:
            identifier = match[2]
            # Normalize quote style without erasing meaningful quotes or case.
            result.append(
                f"`{identifier}`" if identifier.lower() in _QUOTED_IDENTIFIERS else identifier
            )
        else:
            result.append(token)
    return result
