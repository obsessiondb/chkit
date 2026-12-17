A plugin command's `flags` hold the global flags given, as in TS (#622): `--json` (as `True`)
in `chkit plugin <name> <command>` and `codegen`, and `--config` (the value as given) in
`codegen`. A flag that was not given has no key.
