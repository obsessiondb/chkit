from __future__ import annotations

import contextlib
import sys
import threading
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Annotated, Any, NoReturn, cast

import typer

from chkit.cli import command_lifecycle
from chkit.cli.command_target import run_on_config_loaded_or_exit
from chkit.cli.commands.pull import builtin_pull_plugin
from chkit.cli.config_loader import load_config, loaded_config_path
from chkit.cli.flag_errors import report_flag_error, report_usage_error
from chkit.cli.json_output import emit_json, print_output
from chkit.cli.plugin_runtime import (
    PluginRuntime,
    load_plugin_runtime,
    make_plugin_context,
    null_plugin_context,
)
from chkit.cli.schema_loader import load_schema
from chkit.cli.table_scope import (
    TableScope,
    resolve_table_scope,
    table_keys_from_definitions,
)
from chkit.clickhouse.client import ClickHouseClient
from chkit.core.flags import (
    FlagDef,
    MissingFlagValueError,
    ParsedFlags,
    UnknownFlagError,
    expand_short_flags,
    parse_flags,
)
from chkit.core.model import ChxConfigEnv, ChxResolvedClickHouseConfig, ChxResolvedConfig
from chkit.plugins import (
    ChxGetContextInput,
    ChxOnConfigLoadedContext,
    ChxOnInitContext,
    ChxPlugin,
    ChxPluginCommandContext,
    LoadedPlugin,
)

NO_PLUGINS_MESSAGE = "No plugins configured. Add entries to config.plugins first."

_WELL_KNOWN_PLUGIN_COMMANDS: dict[str, str] = {
    "codegen": "Codegen",
}

class UnknownPluginError(LookupError):
    pass


def _unknown_plugin_error(plugin_name: str, loaded: list[LoadedPlugin]) -> UnknownPluginError:
    known = sorted(entry.plugin.manifest.name for entry in loaded)
    return UnknownPluginError(
        f'Unknown plugin "{plugin_name}". Available: {", ".join(known) or "(none)"}.'
    )


def _fail_no_plugins(*, json_mode: bool) -> NoReturn:
    if json_mode:
        emit_json("plugin", {"error": NO_PLUGINS_MESSAGE, "plugins": []})
    else:
        typer.echo(NO_PLUGINS_MESSAGE, err=True)
    raise typer.Exit(code=1)


def _command_entries(entry: LoadedPlugin) -> list[dict[str, str]]:
    return [
        {"name": command.name, "description": command.description or ""}
        for command in entry.plugin.commands or []
    ]


def _list_all(loaded: list[LoadedPlugin], *, json_mode: bool) -> None:
    if json_mode:
        plugins = [
            {
                "name": entry.plugin.manifest.name,
                "version": entry.plugin.manifest.version,
                "commands": _command_entries(entry),
            }
            for entry in loaded
        ]
        emit_json("plugin", {"plugins": plugins})
        return
    typer.echo("Configured plugins:")
    for entry in loaded:
        manifest = entry.plugin.manifest
        version = f" (v{manifest.version})" if manifest.version else ""
        typer.echo(f"- {manifest.name}{version}")
        commands = _command_entries(entry)
        if not commands:
            typer.echo("  (no commands)")
            continue
        for command in commands:
            description = f": {command['description']}" if command["description"] else ""
            typer.echo(f"  - {command['name']}{description}")


def _list_one(entry: LoadedPlugin, *, json_mode: bool) -> None:
    name = entry.plugin.manifest.name
    commands = _command_entries(entry)
    if json_mode:
        emit_json("plugin", {"plugin": name, "commands": commands})
        return
    if not commands:
        typer.echo(f'Plugin "{name}" has no registered commands.')
        return
    typer.echo(f'Plugin commands for "{name}":')
    for command in commands:
        description = f": {command['description']}" if command["description"] else ""
        typer.echo(f"- {command['name']}{description}")


def _split_positionals_and_flags(
    tokens: list[str], flag_defs: list[dict[str, Any]]
) -> tuple[list[str], ParsedFlags]:
    allowed = {"name", "type", "description", "placeholder", "negation", "short"}
    defs = [
        cast("FlagDef", {k: v for k, v in entry.items() if k in allowed})
        for entry in flag_defs
    ]
    rest: list[str] = []
    if "--" in tokens:
        end = tokens.index("--")
        tokens, rest = tokens[:end], tokens[end + 1 :]
    flags = parse_flags(tokens, defs)

    lookup = {d["name"]: d for d in defs}
    positionals: list[str] = []
    tokens = expand_short_flags(tokens, defs)
    i = 0
    while i < len(tokens):
        token = tokens[i]
        if token.startswith("--"):
            name = token.split("=", 1)[0]
            definition = lookup.get(name)
            consumes_value = (
                definition is not None
                and definition["type"] != "boolean"
                and "=" not in token
            )
            i += 2 if consumes_value else 1
            continue
        positionals.append(token)
        i += 1
    return [*positionals, *rest], flags


def _extended_flag_defs(
    runtime: Any, plugin_name: str
) -> list[dict[str, Any]]:
    extended: list[dict[str, Any]] = []
    for entry in runtime.plugins:
        for extension in entry.plugin.extend_commands or []:
            targets = extension.get("command")
            if isinstance(targets, list) and plugin_name in targets:
                extended.extend(extension.get("flags") or [])
    return extended


def _init_hooks(
    runtime: PluginRuntime,
    config: ChxResolvedConfig,
    *,
    command: str,
    config_path: str,
    output_json: bool,
    flags: ParsedFlags,
) -> None:
    command_lifecycle.run_on_init(
        runtime,
        ChxOnInitContext(
            command=command,
            config_path=config_path,
            is_interactive=sys.stdin.isatty(),
            json_mode=output_json,
            flags=dict(flags),
            config=config,
            options={},
        ),
    )


@contextlib.contextmanager
def _forwarder_context(
    runtime: PluginRuntime, config: ChxResolvedConfig, *, config_path: str, flags: ParsedFlags
) -> Iterator[None]:
    plugin_context = runtime.resolve_context(
        ChxGetContextInput(
            config=config,
            config_path=config_path,
            command="plugin",
            flags=dict(flags),
            defaults=null_plugin_context(),
        )
    )
    try:
        yield
    finally:
        if plugin_context is not None:
            runtime.dispose_context(plugin_context)


def _resolve_plugin_table_scope(
    schema: list[str], selector: str | None
) -> TableScope:
    if not selector:
        return resolve_table_scope(None, [])
    try:
        definitions = load_schema(schema)
    except Exception:
        definitions = []
    return resolve_table_scope(selector, table_keys_from_definitions(definitions))


def dispatch_plugin_command(  # noqa: PLR0912, PLR0915
    *,
    plugin_name: str,
    command_name: str | None,
    tokens: list[str],
    config_path: Path | None,
    output_json: bool,
    invoking_command: str = "plugin",
    config_flag: str | None = None,
    print_help: Callable[[], None] | None = None,
) -> None:
    config = load_config(config_path, ChxConfigEnv(command=invoking_command))
    plugins = [p for p in config.plugins if isinstance(p, ChxPlugin)]
    is_forwarder = invoking_command == "plugin"
    runtime = load_plugin_runtime(
        _with_builtin_pull(plugins, plugin_name) if is_forwarder else plugins
    )
    resolved_config_path = loaded_config_path(config_path)

    own_flags: ParsedFlags = {}
    if config_flag is not None:
        own_flags["--config"] = config_flag
    if output_json:
        own_flags["--json"] = True

    entry = next(
        (e for e in runtime.plugins if e.plugin.manifest.name == plugin_name), None
    )
    found = None if command_name is None else runtime.get_command(plugin_name, command_name)
    flags: ParsedFlags
    positionals: list[str] = []
    if found is None:
        flags = own_flags if is_forwarder else {}
    else:
        flag_defs = [*(found[0].flags or []), *_extended_flag_defs(runtime, plugin_name)]
        try:
            positionals, parsed = _split_positionals_and_flags(tokens, flag_defs)
        except (UnknownFlagError, MissingFlagValueError) as error:
            report_flag_error(invoking_command, str(error), json_mode=output_json)
        if not found[0].takes_args and positionals:
            report_usage_error(
                invoking_command,
                f"Got unexpected extra argument(s) ({' '.join(positionals)})",
                json_mode=output_json,
            )
        flags = {**own_flags, **parsed}

    with contextlib.ExitStack() as forwarder_scope:
        _init_hooks(
            runtime,
            config,
            command=invoking_command,
            config_path=resolved_config_path,
            output_json=output_json,
            flags=flags,
        )
        if is_forwarder:
            forwarder_scope.enter_context(
                _forwarder_context(
                    runtime, config, config_path=resolved_config_path, flags=own_flags
                )
            )
            if not runtime.plugins:
                _fail_no_plugins(json_mode=output_json)

        if entry is None:
            well_known = _WELL_KNOWN_PLUGIN_COMMANDS.get(invoking_command)
            if well_known is not None:
                report_usage_error(
                    invoking_command,
                    f"{well_known} plugin is not configured. Add it to config.plugins first.",
                    json_mode=output_json,
                    code="plugin_not_configured",
                )
            raise _unknown_plugin_error(plugin_name, list(runtime.plugins))
        if command_name is None:
            if print_help is not None:
                print_help()
            return
        if found is None:
            known = [command.name for command in entry.plugin.commands or []]
            message = (
                f'Unknown {plugin_name} command "{command_name}". '
                f'Available: {", ".join(known) or "(none)"}.'
            )
            if invoking_command == "plugin":
                report_flag_error("plugin", message, json_mode=output_json)
            report_usage_error(
                invoking_command,
                message,
                json_mode=output_json,
                code="unknown_subcommand",
                on_text=print_help,
            )

        table_selector = flags.get("--table")
        table_scope = _resolve_plugin_table_scope(
            config.schema_,
            table_selector if isinstance(table_selector, str) else None,
        )
        if not is_forwarder:
            run_on_config_loaded_or_exit(
                runtime,
                ChxOnConfigLoadedContext(
                    command=invoking_command,
                    config=config,
                    table_scope=table_scope,
                    flags=dict(flags),
                    config_path=resolved_config_path,
                    options={},
                ),
                output_json=output_json,
            )

        exit_code = _run_command(
            runtime,
            config,
            plugin_name=plugin_name,
            command_name=command_name,
            config_path=resolved_config_path,
            output_json=output_json,
            args=positionals,
            flags=flags,
            table_scope=table_scope,
        )
        if exit_code != 0:
            raise typer.Exit(code=exit_code)


class _LazyClickHouseClient:
    def __init__(self, config: ChxResolvedClickHouseConfig) -> None:
        self._config = config
        self._client: ClickHouseClient | None = None
        self._closed = False
        self._lock = threading.Lock()

    @property
    def database(self) -> str:
        return self._config.database

    @property
    def query_control_cluster(self) -> str | None:
        return self._config.cluster

    def _connected(self) -> ClickHouseClient:
        with self._lock:
            if self._closed:
                msg = "The ClickHouse client is closed."
                raise RuntimeError(msg)
            if self._client is None:
                self._client = ClickHouseClient.connect(self._config)
            return self._client

    def __getattr__(self, name: str) -> Any:
        method = getattr(ClickHouseClient, name, None) if not name.startswith("_") else None
        if not callable(method):
            raise AttributeError(name)

        def call(*args: Any, **kwargs: Any) -> Any:
            return getattr(self._connected(), name)(*args, **kwargs)

        return call

    def __enter__(self) -> _LazyClickHouseClient:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def close(self) -> None:
        with self._lock:
            self._closed = True
            client, self._client = self._client, None
        if client is not None:
            client.close()


def _run_command(
    runtime: PluginRuntime,
    config: ChxResolvedConfig,
    *,
    plugin_name: str,
    command_name: str,
    config_path: str,
    output_json: bool,
    args: list[str],
    flags: ParsedFlags,
    table_scope: TableScope,
) -> int:
    # Connects on first use: a command that sends no SQL must not need a connection.
    plugin_context = null_plugin_context()
    cm = None
    if config.clickhouse is not None:
        cm = _LazyClickHouseClient(config.clickhouse)
        plugin_context = make_plugin_context(cast("ClickHouseClient", cm))
    try:
        ctx = ChxPluginCommandContext(
            plugin_name=plugin_name,
            config=config,
            config_path=config_path,
            json_mode=output_json,
            args=args,
            flags=dict(flags),
            options={},
            raw_options={},
            table_scope=table_scope,
            print=lambda value: print_output(value, json_mode=output_json),
            plugin_runtime=runtime,
            plugin_context=plugin_context,
        )
        return runtime.run_plugin_command(plugin_name, command_name, ctx)
    finally:
        if cm is not None:
            cm.close()


def run(
    plugin_name: Annotated[
        str | None,
        typer.Argument(help="Plugin name to inspect or dispatch."),
    ] = None,
    command_name: Annotated[
        str | None,
        typer.Argument(help="Command name within the plugin."),
    ] = None,
    args: Annotated[
        list[str] | None,
        typer.Argument(
            help=(
                "Arguments forwarded to the plugin command — positionals and "
                "the command's own --flags."
            )
        ),
    ] = None,
    config_path: Annotated[
        Path | None,
        typer.Option("--config", "-c", help="Path to clickhouse.config.py."),
    ] = None,
    output_json: Annotated[
        bool,
        typer.Option(
            "--json", help="Emit the plugin command's print payload as JSON."
        ),
    ] = False,
) -> None:
    if plugin_name is None or command_name is None:
        config = load_config(config_path, ChxConfigEnv(command="plugin"))
        runtime = load_plugin_runtime(
            _with_builtin_pull(
                [p for p in config.plugins if isinstance(p, ChxPlugin)], plugin_name
            )
        )
        resolved_config_path = loaded_config_path(config_path)
        own_flags: ParsedFlags = {"--json": True} if output_json else {}
        _init_hooks(
            runtime,
            config,
            command="plugin",
            config_path=resolved_config_path,
            output_json=output_json,
            flags=own_flags,
        )
        with _forwarder_context(
            runtime, config, config_path=resolved_config_path, flags=own_flags
        ):
            loaded = list(runtime.plugins)
            if not loaded:
                _fail_no_plugins(json_mode=output_json)
            if plugin_name is None:
                _list_all(loaded, json_mode=output_json)
                return
            entry = next(
                (e for e in loaded if e.plugin.manifest.name == plugin_name), None
            )
            if entry is None:
                raise _unknown_plugin_error(plugin_name, loaded)
            _list_one(entry, json_mode=output_json)
        return

    dispatch_plugin_command(
        plugin_name=plugin_name,
        command_name=command_name,
        tokens=list(args or []),
        config_path=config_path,
        output_json=output_json,
    )


def _with_builtin_pull(plugins: list[ChxPlugin], plugin_name: str | None) -> list[ChxPlugin]:
    if plugin_name != "pull" or any(p.manifest.name == "pull" for p in plugins):
        return plugins
    return [*plugins, builtin_pull_plugin()]
