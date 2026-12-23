from __future__ import annotations

from dataclasses import dataclass, field

from chkit.core.sql_lexer import SQLToken, identifier_name, is_trivia, tokenize_sql


@dataclass
class _Frame:
    bindings: dict[str, str | None] = field(default_factory=dict)
    rhs_index: int | None = None
    declaring: bool = False
    args: list[SQLToken] = field(default_factory=list)
    commas: int = 0

    def bind(self, sql: str) -> None:
        if not self.args:
            return
        first, last = self.args[0], self.args[-1]
        scalar = len(self.args) > 1 and self.args[-2].text.upper() == "AS"
        name = identifier_name(last if scalar else first)
        if name is not None:
            self.bindings[name] = (
                sql[first.start:last.end] if scalar and name not in self.bindings else None
            )

    def matches(self, sql: str, cursor: int) -> bool:
        if self.commas != self.rhs_index or not self.args:
            return False
        first, last = self.args[0], self.args[-1]
        name = identifier_name(last)
        return (
            first.start >= cursor
            and name is not None
            and self.bindings.get(name) == sql[first.start:last.end]
        )

    def membership_rhs(self, token: SQLToken) -> int | None:
        if token.text != "(" or not self.args:
            return None
        if len(self.args) > 1 and self.args[-2].text == ".":
            return None
        return {"IN": 0, "in": 1, "notIn": 1}.get(self.args[-1].text)


def fold_with_aliases(sql: str) -> str:
    stack: list[_Frame] = []
    current = _Frame()
    output: list[str] = []
    cursor = 0
    for token in tokenize_sql(sql):
        if is_trivia(token):
            continue
        word = token.text.upper() if token.kind == "identifier" else ""
        args = current.args
        if word == "WITH" and all(arg.text.upper() in ("ALL", "DISTINCT") for arg in args):
            current = _Frame(declaring=True)
        elif current.declaring and (word == "SELECT" or token.text == ","):
            current.bind(sql)
            current.declaring = word != "SELECT"
            current.args = [] if current.declaring else [token]
        elif word in ("UNION", "INTERSECT", "SELECT"):
            current = _Frame()
        elif token.text == ">" and args and args[-1].text == "-":
            current.bindings = {}
        elif token.text == ",":
            current.commas += 1
            current.args = []
        elif token.text in ("(", "[", "{"):
            stack.append(current)
            bindings = {} if current.declaring else current.bindings
            current = _Frame(bindings, current.membership_rhs(token))
            args.append(token)
        elif token.text in (")", "]", "}"):
            if not stack:
                return sql
            if current.matches(sql, cursor):
                infix = current.rhs_index == 0
                start = stack[-1].args[-1].start if infix else args[0].start
                output.extend((sql[cursor:start], args[-1].text))
                cursor = token.end if infix else args[-1].end
            current = stack.pop()
            current.args.append(token)
        else:
            args.append(token)
    return sql if stack else "".join(output) + sql[cursor:]
