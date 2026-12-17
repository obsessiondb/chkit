"""chkit_plugin_obsessiondb — ObsessionDB integration for chkit-py.

``obsessiondb()`` is the plugin factory you put in your config's
``plugins`` list. It adds an ``on_schema_loaded`` hook that rewrites
``Shared*`` engines to standard equivalents when targeting a
non-ObsessionDB host, and strips cloud-only settings.
"""

from __future__ import annotations

from chkit_plugin_obsessiondb._version import __version__
from chkit_plugin_obsessiondb.engine import (
    find_distributed_tables,
    is_obsessiondb_host,
    resolve_strip_behavior,
    rewrite_shared_engines,
    strip_cloud_settings,
    strip_shared_prefix,
)
from chkit_plugin_obsessiondb.plugin import (
    LOCAL_FLAG_DEPRECATION,
    ObsessionDBPluginOptions,
    create_obsessiondb_plugin,
    obsessiondb,
)

__all__ = [
    "LOCAL_FLAG_DEPRECATION",
    "ObsessionDBPluginOptions",
    "__version__",
    "create_obsessiondb_plugin",
    "find_distributed_tables",
    "is_obsessiondb_host",
    "obsessiondb",
    "resolve_strip_behavior",
    "rewrite_shared_engines",
    "strip_cloud_settings",
    "strip_shared_prefix",
]
