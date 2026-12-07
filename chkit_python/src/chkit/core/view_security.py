from chkit.core.model import MaterializedViewDefinition, ViewDefinition, ViewSqlSecurity


def effective_view_security(
    definition: ViewDefinition | MaterializedViewDefinition,
) -> tuple[ViewSqlSecurity | None, str | None]:
    mode = definition.sql_security or ("DEFINER" if definition.definer is not None else None)
    definer = definition.definer
    if definer is None and mode == "DEFINER":
        definer = "CURRENT_USER"
    return mode, definer
