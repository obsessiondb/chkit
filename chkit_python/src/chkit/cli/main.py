"""Top-level Typer app and command wiring."""

from __future__ import annotations

import contextlib
import logging
import re
from pathlib import Path
from typing import Any, NoReturn

import typer
from typer._click.exceptions import UsageError  # click, which typer vendors privately
from typer.core import TyperCommand, TyperGroup
from typer.exceptions import TyperException

from chkit import __version__
from chkit.cli import command_lifecycle
from chkit.cli.argv import GLOBAL_FLAGS, extract_config_path, normalize_global_args
from chkit.cli.commands import (
    check,
    codegen_shortcut,
    drift,
    generate,
    init,
    migrate,
    plugin,
    pull,
    query,
    snapshot,
    status,
)
from chkit.cli.config_loader import (
    DEFAULT_CONFIG_FILE,
    ConfigNotFoundError,
    load_config,
    resolve_like_node,
)
from chkit.cli.console_leftovers import console_leftover_warning
from chkit.cli.flag_errors import report_flag_error
from chkit.cli.help import (
    HELP_PLUGINS_META,
    HELP_SUBCOMMAND_META,
    PLUGIN_FLAG_NAMES,
    command_help_text,
    global_help_text,
)
from chkit.cli.json_output import emit_json_error, has_emitted_json, json_error_code
from chkit.cli.logging_setup import configure_cli_logging, is_debug_enabled
from chkit.cli.user_config import get_user_config_dir
from chkit.clickhouse.client import clickhouse_error_message
from chkit.core.flags import (
    FlagDef,
    MissingFlagValueError,
    UnknownFlagError,
    expand_short_flags,
)
from chkit.core.model import ChxConfigEnv

_HELP_OPTION_NAMES = ("-h", "--help")
_HELP_PLUGINS_OPTION = "--help-plugins"
# The commands of the TS CLI's internal registry
# (packages/cli/src/internal-plugins/core/plugin.ts). TS shows their help before
# reading --config; its plugin commands (codegen, pull) read the config first.
_TS_BUILTIN_COMMANDS = frozenset(
    {"generate", "migrate", "status", "drift", "check", "snapshot", "query", "plugin"}
)
# The top-level options, which TS reads only as the first token.
_ROOT_OPTION_NAMES = (*_HELP_OPTION_NAMES, "-v", "-V", "--version")


def _option_args(args: list[str]) -> list[str]:
    """The tokens before the first ``--`` (TS ``optionArgs``): after it,
    ``--json`` is an argument, not an option (#568)."""
    return args[: args.index("--")] if "--" in args else args


# TS TABLE_FLAG: only its forms matter here, to move a leading --table (#565).
_TABLE_FLAG: FlagDef = {
    "name": "--table",
    "short": "-t",
    "type": "string",
    "description": "Limit command scope to tables by exact name or trailing wildcard prefix",
}


def _option_forms(params: list[Any]) -> tuple[dict[str, bool], dict[str, str]]:
    """Map every form of every option (``-t``, ``--table``) to whether it takes
    a value, and to the long form TS names the flag by."""
    takes_value: dict[str, bool] = {}
    long_form: dict[str, str] = {}
    for param in params:
        if param.param_type_name != "option":
            continue
        long = next((opt for opt in param.opts if opt.startswith("--")), param.opts[0])
        for opt in [*param.opts, *param.secondary_opts]:
            takes_value[opt] = not (param.is_flag or param.count)
            long_form[opt] = long if opt in param.opts else opt
    return takes_value, long_form


def _normalize_short_options(args: list[str], params: list[Any]) -> list[str]:
    """Read a command's options the way the TS CLI does (#491, #563).

    click takes ``-t=x`` as the value ``=x`` and accepts bundles such as
    ``-fo x``; TS reads ``-t=x`` as ``--table=x`` and rejects a bundle as an
    unknown flag. So ``-t=x`` becomes ``-t x``. A value, including one that
    looks like a short flag (``--name -t=x``), and everything after ``--``
    pass through unchanged.

    The flags TS's ``parseFlags`` rejects raise the same errors here, with the
    same flag in the message: an unknown flag (``UnknownFlagError``:
    ``--nope``, ``-x``, a bundle such as ``-fo``, a boolean flag given a value
    such as ``--json=1``) and a value flag at the end or followed by a ``--``
    token (``MissingFlagValueError``).
    """
    takes_value, long_form = _option_forms(params)

    normalized: list[str] = []
    i = 0
    while i < len(args):
        token = args[i]
        i += 1
        if token == "--":
            normalized.extend(args[i - 1 :])
            break
        if token in _HELP_OPTION_NAMES or token == "-" or not token.startswith("-"):
            normalized.append(token)
            continue
        if token.startswith("--"):
            name, eq, value = token.partition("=")
            rest = eq + value
        else:
            name, rest = token[:2], token[2:]
        # As in TS, only an exact -h / --help is help: -hx and --help=1 are unknown.
        if name not in takes_value or name in _HELP_OPTION_NAMES:
            raise UnknownFlagError(token.split("=", 1)[0])
        if not takes_value[name]:
            if rest.startswith("="):
                raise UnknownFlagError(long_form[name] + rest)
            if rest:
                raise UnknownFlagError(token)
            normalized.append(token)
            continue
        if rest:
            normalized.extend([name, rest[1:] if rest.startswith("=") else rest])
            continue
        if i >= len(args) or args[i].startswith("--"):
            raise MissingFlagValueError(long_form[name])
        normalized.extend([token, args[i]])
        i += 1
    return normalized


def _after_dash_dash(rest: list[str], missing_names: int) -> list[str]:
    """The forwarded tokens for the user's ``--`` and the ``rest`` after it.

    Names the forwarder still needs (plugin, command) come first, then the
    ``--`` that ends the plugin command's flags (#568). Without those names the
    ``--`` ends nothing and is dropped, as in TS.
    """
    missing = max(missing_names, 0)
    if len(rest) < missing:
        return rest
    return [*rest[:missing], "--", *rest[missing:]]


def _split_forwarded_args(
    args: list[str], params: list[Any], *, config_first: bool = False
) -> list[str]:
    """Separate a plugin forwarder's own options from the plugin's arguments.

    ``plugin`` and ``codegen`` pass unknown tokens to the
    plugin command, but click would still read the letters of a token such as
    ``-hmodels.py`` (a value of ``--out-file``) or ``-xh`` as its own short
    options. As in TS, only the forwarder's options in their exact forms
    (``-h``, ``--json``, ``-c x`` / ``-c=x`` / ``-cx``, ``--config x``) are
    read here; every other token goes behind ``--``, in order, so click hands
    it to the plugin untouched (#491). A ``--`` of the user's own is kept, so
    the plugin command reads it as the end of its flags (#568). The plugin and
    command names still come first, as in TS: ``plugin -- p c x`` forwards
    ``p c -- x``.
    """
    takes_value, long_form = _option_forms(params)
    # The forwarder's own positional names (plugin, command), which a
    # user's `--` must not swallow (#568).
    names = sum(
        1 for param in params if param.param_type_name == "argument" and param.nargs == 1
    )

    end = args.index("--") if "--" in args else len(args)
    help_requested = any(token in _HELP_OPTION_NAMES for token in args[:end])
    # Where TS reads --config before the help (`config_first`), a --config
    # without its value fails first, as in TS.
    if help_requested and config_first:
        _check_config_value(args, params)

    own: list[str] = []
    forwarded: list[str] = []
    # A --table given before the names moves behind them, as in TS, so it is
    # never read as a name; the plugin command accepts or rejects it (#565).
    leading_table: list[str] = []
    i = 0
    while i < len(args):
        token = args[i]
        i += 1
        if token == "--":
            forwarded.extend(_after_dash_dash(args[i:], names - len(forwarded)))
            break
        table_token = expand_short_flags([token], [_TABLE_FLAG])[0]
        if len(forwarded) < names and (
            table_token == "--table" or table_token.startswith("--table=")
        ):
            leading_table.append(table_token)
            # Without a value (as parse_flags reads it), the plugin command
            # reports the missing value and the next flag, such as --json,
            # still counts.
            # Under help, a -h / --help is the help, not the value (TS reads
            # help from every token before `--`).
            if (
                table_token == "--table"
                and i < len(args)
                and not args[i].startswith("--")
                and not (help_requested and args[i] in _HELP_OPTION_NAMES)
            ):
                leading_table.append(args[i])
                i += 1
            continue
        long_name = token.split("=", 1)[0] if token.startswith("--") else None
        short_name = token[:2] if long_name is None else None
        if token in takes_value:
            own.append(token)
            if takes_value[token]:
                # As TS `extractConfigPath`: last, or followed by a `--` token,
                # the flag has no value. click would take that token (or the
                # `--` below) as the value. A -h / --help before `--` still
                # shows the help (once the check above passed, where TS reads
                # --config first): the flag is dropped, and a -h / --help
                # after it is never its value, so `--config -h --config=x`
                # shows the help instead of running the plugin command with
                # `x` (#619).
                missing = i >= len(args) or args[i].startswith("--")
                if help_requested and (missing or args[i] in _HELP_OPTION_NAMES):
                    own.pop()
                    continue
                if missing:
                    raise MissingFlagValueError(long_form[token])
                own.append(args[i])
                i += 1
        elif long_name is not None and takes_value.get(long_name):
            own.append(token)
        elif short_name is not None and takes_value.get(short_name):
            value = token[2:]
            own.extend([short_name, value[1:] if value.startswith("=") else value])
        else:
            forwarded.append(token)
    return [*own, "--", *forwarded[:names], *leading_table, *forwarded[names:]]


# JavaScript's `\s`, so both ports split SQL from flags on the same characters.
_JS_WHITESPACE = re.compile(
    "[\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]"
)


def _looks_like_flag(token: str) -> bool:
    """As TS ``looksLikeFlag``: a ``-`` token is a flag unless it holds a line
    break, or whitespace before any ``=``, as SQL that starts with a line
    comment does (``-- note\\nSELECT 1``, ``--tag=x\\nSELECT 1``). A lone
    ``-`` is not a flag."""
    if not token.startswith("-") or token == "-":
        return False
    if "\n" in token or "\r" in token:
        return False
    return _JS_WHITESPACE.search(token.split("=", 1)[0]) is None


def _query_sql_behind_terminator(args: list[str], params: list[Any]) -> list[str]:
    """Port of TS ``splitQueryArgs`` for ``chkit query`` (#584).

    click reads every argument that starts with ``-`` as an option, so SQL
    that starts with a line comment would be an unknown option. The SQL
    arguments go behind ``--``, in order; option values stay with their
    option, and a token that looks like a flag stays in front, so click
    still rejects an unknown one such as ``-x`` or ``--bogus``.
    """
    takes_value: dict[str, bool] = {}
    for param in params:
        if param.param_type_name == "option":
            for opt in [*param.opts, *param.secondary_opts]:
                takes_value[opt] = not (param.is_flag or param.count)

    options: list[str] = []
    positionals: list[str] = []
    i = 0
    while i < len(args):
        token = args[i]
        i += 1
        if token == "--":
            positionals.extend(args[i:])
            break
        # A declared option, with its value attached (`-c/my dir/c.py`,
        # `--config=/my dir/c.py`) or not, is an option whatever it holds.
        name = token.split("=", 1)[0] if token.startswith("--") else token[:2]
        if name not in takes_value and not _looks_like_flag(token):
            positionals.append(token)
            continue
        options.append(token)
        if takes_value.get(token):
            # Without its value, click would take the `--` below as the value.
            if i >= len(args):
                raise MissingFlagValueError(token)
            options.append(args[i])
            i += 1
    return [*options, "--", *positionals] if positionals else options


def _check_config_value(args: list[str], params: list[Any]) -> None:
    """As TS ``extractConfigPath`` after ``expandShortFlags``: a ``--config`` /
    ``-c`` before ``--``, last or followed by a ``--`` token, has no value.
    A value flag of ``params`` takes the next token unless it starts with
    ``--``, so a ``-c`` that is a value (``--name -c``) is not the flag."""
    takes_value, long_form = _option_forms(params)
    i = 0
    while i < len(args):
        token = args[i]
        i += 1
        if token == "--":
            return
        if not takes_value.get(token):
            continue
        if i < len(args) and not args[i].startswith("--"):
            i += 1
        elif long_form[token] == "--config":
            raise MissingFlagValueError("--config")


def _load_config_for_pull_help(args: list[str]) -> None:
    """TS loads the config for the help of pull, a plugin command there
    (#771): a config that fails to load is the error. As in TS, a user profile
    used alone must load too, and an empty ``--config`` value is no path."""
    config_path = extract_config_path(expand_short_flags(args, GLOBAL_FLAGS)) or None
    path = Path(config_path) if config_path is not None else None
    with contextlib.suppress(ConfigNotFoundError):
        load_config(path, ChxConfigEnv(command="pull"), allow_profile_only=True)


def _flag_defs(params: list[Any]) -> list[FlagDef]:
    defs: list[FlagDef] = []
    for param in params:
        if param.param_type_name != "option":
            continue
        flag: FlagDef = {
            "name": next((opt for opt in param.opts if opt.startswith("--")), param.opts[0]),
            "type": "boolean" if param.is_flag or param.count else "string",
        }
        short = next((opt for opt in param.opts if not opt.startswith("--")), None)
        if short is not None:
            flag["short"] = short
        defs.append(flag)
    return defs


def _warn_console_leftovers(argv: list[str]) -> bool:
    try:
        config_path = extract_config_path(argv)
    except MissingFlagValueError:
        return False
    warning = console_leftover_warning(
        str(get_user_config_dir()),
        resolve_like_node(Path(config_path or DEFAULT_CONFIG_FILE)),
    )
    if warning is None:
        return False
    typer.echo(warning, err=True)
    return True


def _first_plugin_positional(args: list[str]) -> str | None:
    """Port of TS ``firstPluginPositional``, the subcommand whose help a
    forwarder shows: the first token that is not a global flag (or ``--table``)
    with its value, or the token after ``--``. TS expands only the global short
    flags (``-c``) of a plugin command here, so ``-t`` and ``-h`` count as the
    subcommand, and the forwarder's help is shown."""
    argv = expand_short_flags(args, GLOBAL_FLAGS)
    flags: dict[str, FlagDef] = {flag["name"]: flag for flag in [*GLOBAL_FLAGS, _TABLE_FLAG]}
    i = 0
    while i < len(argv):
        token = argv[i]
        if token == "--":
            return argv[i + 1] if i + 1 < len(argv) else None
        name, equal, _value = token.partition("=") if token.startswith("--") else (token, "", "")
        flag = flags.get(name)
        if flag is None:
            return token
        i += 2 if flag["type"] != "boolean" and not equal else 1
    return None


def _read_help_plugins(ctx: Any, args: list[str]) -> list[str]:
    """As in TS, ``--help-plugins`` before any ``--`` is the help, with the
    flags plugins add to the command (``chkit.cli.help``)."""
    end = args.index("--") if "--" in args else len(args)
    if _HELP_PLUGINS_OPTION not in args[:end]:
        return args
    ctx.meta[HELP_PLUGINS_META] = True
    return [
        "--help" if token == _HELP_PLUGINS_OPTION else token for token in args[:end]
    ] + args[end:]


class _ChkitCommand(TyperCommand):
    """Every chkit command reads its options as TS does (#491) and reports a
    flag error as TS does (#563)."""

    def parse_args(self, ctx: Any, args: list[str]) -> list[str]:
        params = self.get_params(ctx)
        if self.name == "pull":
            # `chkit pull schema -h` shows the help of `schema` (#771).
            ctx.meta[HELP_SUBCOMMAND_META] = _first_plugin_positional(args)
        args = _read_help_plugins(ctx, args)
        # TS shows the help of a built-in command before reading --config,
        # unless --help-plugins asks for it (that help loads the config). init
        # reads no config.
        config_first = self.name != "init" and (
            bool(ctx.meta.get(HELP_PLUGINS_META)) or self.name not in _TS_BUILTIN_COMMANDS
        )
        wants_help = any(token in _HELP_OPTION_NAMES for token in _option_args(args))
        if self.name != "init" and (config_first or not wants_help):
            command_lifecycle.set_console_leftovers_warned(
                warned=_warn_console_leftovers(expand_short_flags(args, _flag_defs(params)))
            )
        try:
            if ctx.ignore_unknown_options:
                normalized = _split_forwarded_args(args, params, config_first=config_first)
            elif wants_help:
                # As in TS, -h / --help anywhere before `--` shows the help, even
                # next to a flag error or where it would be a flag's value. Where TS
                # reads --config first, a --config without its value fails
                # first. TS then knows only its internal registry's flags:
                # not the plugins', and for pull, a plugin command in TS,
                # none but --config.
                if config_first:
                    _check_config_value(
                        args,
                        [
                            param
                            for param in params
                            if "--config" in param.opts
                            or (
                                self.name in _TS_BUILTIN_COMMANDS
                                and not PLUGIN_FLAG_NAMES.intersection(param.opts)
                            )
                        ],
                    )
                if self.name == "pull":
                    _load_config_for_pull_help(args)
                normalized = ["--help"]
            else:
                # query first moves its SQL arguments behind `--` (#584), so SQL
                # that starts with a dash is not read as a flag here.
                if self.name == "query":
                    args = _query_sql_behind_terminator(args, params)
                normalized = _normalize_short_options(args, params)
        except (UnknownFlagError, MissingFlagValueError) as error:
            # A forwarder's own flag error here is a missing --config, which TS
            # reports before dispatching, so `plugin` gets the usage envelope.
            report_flag_error(
                ctx.info_name,
                str(error),
                json_mode="--json" in _option_args(args),
                global_flag=ctx.ignore_unknown_options,
            )
        return super().parse_args(ctx, normalized)

    def get_help(self, ctx: Any) -> str:
        return command_help_text(self, ctx.meta)


class _ChkitGroup(TyperGroup):
    """Port of the TS CLI's top-level catch (``packages/cli/src/bin/chkit.ts``):
    a command that fails under ``--json`` without having written JSON yet still
    leaves stdout a parseable error envelope. An unhandled error then prints
    its message as one line on stderr and exits 1; ``CHKIT_DEBUG=1`` also logs
    the traceback. A usage error of the command (an unexpected argument, a
    value that is not one of the choices) is reported as TS reports one: one
    line on stderr, exit 1 and, under ``--json``, a ``usage`` error envelope.
    A usage error before the command is resolved is re-raised, so click
    still reports it. It also runs the on_complete hooks of a command whose
    on_init ran, with the exit code, on success and on error (#488).
    """

    def parse_args(self, ctx: Any, args: list[str]) -> list[str]:
        """Read the tokens before the command as ``run`` in ``packages/cli/src/bin/chkit.ts``
        does (#597): leading global flags move behind the command, help or the
        version first ignores the rest, and any other first token that is not
        a command is an unknown command."""
        command = "chkit"
        try:
            normalized = normalize_global_args(args)
            if normalized and normalized[0] in _HELP_OPTION_NAMES:
                # TS `printGlobalHelp`: --help-plugins reads --config first.
                command = normalized[0]
                expanded = expand_short_flags(normalized[1:], GLOBAL_FLAGS)
                if _HELP_PLUGINS_OPTION in _option_args(expanded):
                    extract_config_path(expanded)
        except MissingFlagValueError as error:
            # TS's top-level catch: the command read so far, the error's own JSON code.
            if "--json" in _option_args(args):
                emit_json_error(command, {"code": json_error_code(error), "message": str(error)})
            typer.echo(str(error), err=True)
            raise typer.Exit(code=1) from error
        if normalized and normalized[0] in _ROOT_OPTION_NAMES:
            normalized = normalized[:1]
        elif normalized and self.get_command(ctx, normalized[0]) is None:
            command = normalized[0]
            # As TS, which reads the config path before it finds the command
            # unknown, from the command on (a `--` command ends the flags).
            argv = [command, *expand_short_flags(normalized[1:], GLOBAL_FLAGS)]
            try:
                extract_config_path(argv)
            except MissingFlagValueError as error:
                report_flag_error(command, str(error), json_mode="--json" in _option_args(argv))
            _warn_console_leftovers(argv)
            message = f"Unknown command: {command}"
            typer.echo(message, err=True)
            if "--json" in _option_args(normalized):
                emit_json_error(command, {"code": "unknown_command", "message": message})
            else:
                typer.echo(ctx.get_help())
            raise typer.Exit(code=1)
        return super().parse_args(ctx, normalized)

    def get_help(self, ctx: Any) -> str:  # noqa: ARG002 - click's signature
        return global_help_text(self.commands, __version__)

    # Any: typer vendors click privately (typer._click), and the public
    # typer.Context subclass would narrow the parameter (mypy [override]).
    def invoke(self, ctx: Any) -> Any:
        # The group's parser leaves the subcommand's arguments in ctx.args.
        json_mode = "--json" in _option_args(ctx.args)
        command_lifecycle.reset()
        try:
            result = super().invoke(ctx)
        except typer.Exit as exit_:
            self._complete(ctx, exit_.exit_code, json_mode=json_mode)
            raise
        except (typer.Abort, BrokenPipeError):
            _complete_after_error(1)
            raise
        except Exception as error:
            # As in TS, on_complete runs before the error is reported, and an
            # on_complete error must not mask it.
            if isinstance(error, UsageError) and ctx.invoked_subcommand is not None:
                # A usage error of the resolved command: its arguments or its
                # option values, exit 1 as in TS. A command that already wrote
                # JSON keeps it alone.
                _complete_after_error(1)
                report_flag_error(
                    ctx.invoked_subcommand,
                    error.format_message(),
                    json_mode=json_mode and not has_emitted_json(),
                )
            exit_code = getattr(error, "exit_code", 1) if isinstance(error, TyperException) else 1
            _complete_after_error(exit_code if isinstance(exit_code, int) else 1)
            self._report(ctx, error, json_mode=json_mode)
        self._complete(ctx, 0, json_mode=json_mode)
        return result

    def _complete(self, ctx: Any, exit_code: int, *, json_mode: bool) -> None:
        """Run on_complete after the command ended with ``exit_code``; as in
        TS, an on_complete error is the command's error then."""
        try:
            command_lifecycle.run_on_complete(exit_code)
        except Exception as error:
            self._report(ctx, error, json_mode=json_mode)

    def _report(self, ctx: Any, error: Exception, *, json_mode: bool) -> NoReturn:
        if is_debug_enabled():
            configure_cli_logging()
            logging.getLogger("chkit.cli").debug("fatal error", exc_info=error)
        message = clickhouse_error_message(error) or type(error).__name__
        if json_mode and not has_emitted_json():
            emit_json_error(
                ctx.invoked_subcommand or "chkit",
                {"code": json_error_code(error), "message": message},
            )
        if isinstance(error, TyperException):
            raise error
        typer.echo(message, err=True)
        raise typer.Exit(code=1) from error


def _complete_after_error(exit_code: int) -> None:
    """Run on_complete after a command failed. An on_complete error is dropped:
    the command's own error is the one to report (TS ``bin/chkit.ts``)."""
    with contextlib.suppress(Exception):
        command_lifecycle.run_on_complete(exit_code)


app = typer.Typer(
    name="chkit",
    help="ClickHouse schema and migration toolkit",
    add_completion=False,
    cls=_ChkitGroup,
    # As in TS, -h is --help on every command (#491).
    context_settings={"help_option_names": list(_HELP_OPTION_NAMES)},
)


def _command(name: str, **kwargs: Any) -> Any:
    return app.command(name, cls=_ChkitCommand, **kwargs)


# In the TS order, with the TS descriptions, which the help prints.
_command("init", help="Scaffold a new project with config and example schema")(init.run)
_command("generate", help="Generate migration artifacts from schema definitions")(generate.run)
_command("migrate", help="Review or execute pending migrations")(migrate.run)
_command("status", help="Show migration status and checksum mismatch information")(status.run)
_command("drift", help="Compare snapshot state with current ClickHouse objects")(drift.run)
_command("check", help="Run policy checks for CI and release gates")(check.run)
_command("snapshot", help=snapshot.SNAPSHOT_HELP)(snapshot.run)
_command("query", help="Run a SQL query against the configured target")(query.run)
_command(
    "plugin",
    help="List plugins and run plugin namespace commands",
    context_settings={"ignore_unknown_options": True},
)(plugin.run)
_command("pull", help="Introspect live ClickHouse and emit a Python schema file")(pull.run)
# The help lists this one, which runs a plugin's command, as TS lists the
# configured plugins' commands (see _PLUGIN_SHORTCUTS).
_command(
    "codegen",
    help="Generate typed row models via the codegen plugin (shortcut).",
    context_settings={"ignore_unknown_options": True},
)(codegen_shortcut.run)


@app.callback(invoke_without_command=True)
def _root(
    ctx: typer.Context,
    version: bool = typer.Option(
        False,  # noqa: FBT003 - typer positional default is part of its API
        "--version",
        "-V",
        "-v",
        help="Show the chkit version and exit.",
    ),
) -> None:
    if version:
        typer.echo(__version__)
        raise typer.Exit(code=0)
    if ctx.invoked_subcommand is None:
        typer.echo(ctx.get_help())
        raise typer.Exit(code=0)


def main() -> None:
    app()


if __name__ == "__main__":
    main()
