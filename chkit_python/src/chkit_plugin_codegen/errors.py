from __future__ import annotations


class CodegenError(Exception):
    pass


class CodegenConfigError(CodegenError):
    pass


class UnsupportedTypeError(CodegenError):
    """Not raised with ``fail_on_unsupported_type=False``, which emits ``Any`` and a finding."""

    def __init__(self, path: str, type_str: str) -> None:
        super().__init__(
            f'Unsupported ClickHouse type "{type_str}" at {path}; '
            "set `failOnUnsupportedType: False` to emit `Any` instead."
        )
        self.path = path
        self.type_str = type_str


__all__ = [
    "CodegenConfigError",
    "CodegenError",
    "UnsupportedTypeError",
]
