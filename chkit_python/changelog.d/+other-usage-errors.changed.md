The other usage errors fail as in TS too (#607): an unexpected argument, `query` without one SQL string, an unknown plugin or plugin command, and `codegen`
without its plugin print one line on stderr and exit 1 (it was 2, with click's usage banner),
with TS's messages and `--json` envelopes.
