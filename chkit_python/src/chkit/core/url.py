from __future__ import annotations

from urllib.parse import urlsplit

_SCHEME_DEFAULT_PORTS = {"http": 80, "https": 443, "ws": 80, "wss": 443, "ftp": 21}


def url_origin(url: str) -> str:
    """WHATWG ``new URL(url).origin``: lowercase scheme+host, no userinfo,
    scheme-default ports dropped. Raises ``ValueError`` on an unparseable URL,
    as TS ``new URL`` throws."""
    split = urlsplit(url)
    if not split.scheme or split.hostname is None:
        msg = f"Invalid URL: {url}"
        raise ValueError(msg)
    scheme = split.scheme.lower()
    host = split.hostname.lower()
    if ":" in host:  # IPv6 literal — restore brackets
        host = f"[{host}]"
    port = split.port
    if port is not None and _SCHEME_DEFAULT_PORTS.get(scheme) != port:
        return f"{scheme}://{host}:{port}"
    return f"{scheme}://{host}"
