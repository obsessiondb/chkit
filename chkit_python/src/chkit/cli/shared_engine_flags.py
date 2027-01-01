from __future__ import annotations

from typing import Annotated

import typer

FORCE_SHARED_ENGINES_HELP = (
    "Keep the storage_policy table setting even when the URL is not recognized "
    "as ObsessionDB (takes effect in generate and snapshot rebuild)"
)
NO_SHARED_ENGINES_HELP = (
    "Strip the storage_policy table setting even when targeting ObsessionDB "
    "(takes effect in generate and snapshot rebuild)"
)

ForceSharedEnginesOption = Annotated[
    bool, typer.Option("--force-shared-engines", help=FORCE_SHARED_ENGINES_HELP)
]
NoSharedEnginesOption = Annotated[
    bool, typer.Option("--no-shared-engines", help=NO_SHARED_ENGINES_HELP)
]
