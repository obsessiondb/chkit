---
"chkit": patch
"@chkit/clickhouse": patch
---

chkit no longer gives up on a slow connection after 250 ms when the host also has an IPv6 address that cannot be reached. It now waits 2 seconds per address, and the error names what each address answered. A ClickHouse error that mentions a timeout to another server is no longer reported as "Could not connect to ClickHouse".
