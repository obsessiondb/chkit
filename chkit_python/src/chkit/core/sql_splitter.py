from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass, field

from chkit.core.sql_lexer import (
    JS_WHITESPACE,
    WHITESPACE,
    SQLToken,
    is_trivia,
    iter_sql_tokens,
    js_trim,
    tokenize_sql,
)

_OPENERS = frozenset("/`'\"$")
_OPENERS_WITH_LINE_COMMENTS = _OPENERS | {"#"}
_HEREDOC_OPEN = re.compile(r"\$[A-Za-z0-9_]*\$")


def split_sql_statements(text: str) -> list[str]:
    """``--`` comments are not special here; ``extract_executable_statements`` strips them first."""
    return [piece.text for piece in _split(text, line_comments=True)]


def extract_executable_statements(text: str) -> list[str]:
    """Comment-only statements are dropped, because ClickHouse rejects them as an empty query."""
    return [piece.text for piece in _extract(text, line_comments=True).statements]


@dataclass(frozen=True, slots=True)
class ExecutableStatementWithComments:
    sql: str
    comment_blocks: list[list[str]] = field(default_factory=list)


def extract_executable_statements_with_comments(text: str) -> list[ExecutableStatementWithComments]:
    extracted = _extract(text, line_comments=True)
    statements = extracted.statements
    result = [ExecutableStatementWithComments(sql=piece.text) for piece in statements]
    index = 0
    previous_offset: int | None = None
    for comment in extracted.comments:
        while index < len(statements) and statements[index].end <= comment.offset:
            index += 1
            previous_offset = None
        if index >= len(result):
            break
        if not comment.own_line:
            continue
        blocks = result[index].comment_blocks
        if (
            blocks
            and previous_offset is not None
            and js_trim(extracted.stripped[previous_offset : comment.offset]) == ""
        ):
            blocks[-1].append(comment.text)
        else:
            blocks.append([comment.text])
        previous_offset = comment.offset
    return result


def extract_legacy_executable_statements(text: str) -> list[str]:
    # Only for resuming a partly applied migration at the statements an older chkit recorded.
    return [piece.text for piece in _extract(text, line_comments=False).statements]


@dataclass(frozen=True, slots=True)
class _Piece:
    text: str
    end: int


@dataclass(frozen=True, slots=True)
class _LineComment:
    offset: int
    text: str
    own_line: bool


@dataclass(frozen=True, slots=True)
class _Extracted:
    statements: list[_Piece]
    comments: list[_LineComment]
    stripped: str


def _split(text: str, *, line_comments: bool) -> list[_Piece]:
    statements: list[_Piece] = []
    current: list[str] = []
    lexed_end = _lexed_end_at(text)
    openers = _OPENERS_WITH_LINE_COMMENTS if line_comments else _OPENERS
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        end = _region_end(text, i, lexed_end, line_comments) if ch in openers else None
        if end is not None:
            current.append(text[i:end])
            i = end
            continue
        if ch == ";":
            trimmed = js_trim("".join(current))
            if trimmed:
                statements.append(_Piece(text=f"{trimmed};", end=i))
            current = []
            i += 1
            continue
        current.append(ch)
        i += 1

    rest = "".join(current)
    tail = js_trim(rest)
    if tail:
        trailing = len(rest) - len(rest.rstrip(JS_WHITESPACE))
        statements.append(_Piece(text=f"{tail};", end=n - trailing))
    return statements


def _extract(text: str, *, line_comments: bool) -> _Extracted:
    stripped: list[str] = []
    comments: list[_LineComment] = []
    stripped_len = 0
    lexed_end = _lexed_end_at(text)
    openers = _OPENERS_WITH_LINE_COMMENTS if line_comments else _OPENERS
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if text.startswith("--", i):
            newline = text.find("\n", i)
            line_start = text.rfind("\n", 0, i) + 1
            comments.append(
                _LineComment(
                    offset=stripped_len,
                    text=js_trim(text[i : n if newline == -1 else newline]),
                    own_line=js_trim(text[line_start:i]) == "",
                )
            )
            if newline == -1:
                break
            i = newline
            continue
        end = _region_end(text, i, lexed_end, line_comments) if ch in openers else None
        if end is not None:
            stripped.append(text[i:end])
            stripped_len += end - i
            i = end
            continue
        stripped.append(ch)
        stripped_len += 1
        i += 1

    stripped_text = "".join(stripped)
    statements = _split(stripped_text, line_comments=line_comments)
    executable = [s for s in statements if _has_executable_content(s.text)]
    if len(executable) == len(statements):
        return _Extracted(statements, comments, stripped_text)
    # The old split kept this comment-only piece, so ClickHouse rejected the file instead of running
    # the commented-out text after the `;`.
    if not line_comments and any(
        _is_line_comment_with_semicolon(token)
        for token in iter_sql_tokens(stripped_text, unicode_quotes=False)
    ):
        return _Extracted(statements, comments, stripped_text)
    return _Extracted(executable, comments, stripped_text)


def _region_end(
    text: str, i: int, lexed_end: Callable[[int], int | None], line_comments: bool
) -> int | None:
    end = _quoted_end(text, i, lexed_end)
    if end is not None or not line_comments:
        return end
    return _line_comment_end(text, i)


def _line_comment_end(text: str, i: int) -> int | None:
    if not text.startswith(("//", "# ", "#!"), i):
        return None
    newline = text.find("\n", i)
    return len(text) if newline == -1 else newline


def _lexed_end_at(text: str) -> Callable[[int], int | None]:
    # Lexed once, and only when needed. The legacy split must keep its own reading inside `//` and
    # `#` comments.
    tokens = iter_sql_tokens(text, unicode_quotes=False)
    ends: dict[int, int] = {}
    lexed_to = 0

    def end_at(i: int) -> int | None:
        nonlocal lexed_to
        while lexed_to <= i:
            token = next(tokens, None)
            if token is None:
                break
            first = token.text[:1]
            if (
                token.kind == "block_comment"
                or (token.kind == "string" and first == "$")
                or (token.kind == "quoted_identifier" and first == "`")
            ):
                ends[token.start] = token.end
            lexed_to = token.end
        return ends.get(i)

    return end_at


def _quoted_end(text: str, i: int, lexed_end: Callable[[int], int | None]) -> int | None:
    ch = text[i]
    if text.startswith("/*", i):
        return _block_comment_end(text, i, lexed_end)
    if ch == "`":
        return _backtick_end(text, i, lexed_end)
    if ch in ("'", '"'):
        return _quote_end(text, i, ch)
    # An unclosed `$tag$` or a `$` inside a name is no heredoc.
    if ch == "$" and _HEREDOC_OPEN.match(text, i):
        return lexed_end(i)
    return None


def _block_comment_end(text: str, i: int, lexed_end: Callable[[int], int | None]) -> int:
    close = text.find("*/", i + 2)
    if close == -1:
        return len(text)
    if "/*" not in text[i + 2 : close + 1]:
        return close + 2
    end = lexed_end(i)
    return close + 2 if end is None else end


def _backtick_end(text: str, i: int, lexed_end: Callable[[int], int | None]) -> int:
    close = text.find("`", i + 1)
    if close == -1:
        return len(text)
    if "\\" not in text[i + 1 : close] and text[close + 1 : close + 2] != "`":
        return close + 1
    end = lexed_end(i)
    return close + 1 if end is None else end


def _quote_end(text: str, i: int, quote: str) -> int:
    # A doubled quote ends one part and starts the next, which ends where the escaped quote would.
    j = i + 1
    n = len(text)
    while j < n:
        ch = text[j]
        if ch == "\\" and j + 1 < n:
            j += 2
            continue
        if ch == quote:
            return j + 1
        j += 1
    return n


def _has_executable_content(statement: str) -> bool:
    # An unterminated comment counts as content, so ClickHouse reports it.
    if not statement.startswith(("-", "/", "#", *WHITESPACE)):
        return True
    # The splitter appended the `;`; a trailing line comment would swallow it.
    body = statement[:-1] if statement.endswith(";") else statement
    return any(not is_trivia(token) or not token.terminated for token in tokenize_sql(body))


def _is_line_comment_with_semicolon(token: SQLToken) -> bool:
    return token.kind == "line_comment" and ";" in token.text
