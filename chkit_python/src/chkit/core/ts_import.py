from __future__ import annotations

import itertools
import sys
from pathlib import Path
from types import ModuleType


class ModuleLoadError(RuntimeError):
    pass


_load_counter = itertools.count()


def _synthetic_module_name(path: Path) -> str:
    # A path-based name would hit importlib's mtime-keyed cache when a file is rewritten quickly.
    serial = next(_load_counter)
    return f"chkit_user_module_{path.stem}_{serial:08x}"


def import_module_file(path: Path | str) -> ModuleType:
    # Compiled from source because importlib's mtime-keyed cache can serve a stale module.
    file_path = Path(path)
    if not file_path.is_absolute():
        file_path = file_path.resolve()

    try:
        source = file_path.read_text(encoding="utf-8")
    except OSError as error:
        msg = f"Unable to load module from {file_path}: {error}"
        raise ModuleLoadError(msg) from error

    module_name = _synthetic_module_name(file_path)
    module = ModuleType(module_name)
    module.__file__ = str(file_path)
    sys.modules[module_name] = module

    code = compile(source, str(file_path), "exec")
    exec(code, module.__dict__)
    return module
