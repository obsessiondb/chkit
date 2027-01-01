# A proof read must fail rather than skip a replica or return a cached or partial result.
STRICT_READ_SETTINGS = ", ".join(
    (
        "skip_unavailable_shards = 0",
        "use_query_cache = 0",
        "enable_reads_from_query_cache = 0",
        "enable_writes_to_query_cache = 0",
        "read_overflow_mode = 'throw'",
        "read_overflow_mode_leaf = 'throw'",
        "group_by_overflow_mode = 'throw'",
        "sort_overflow_mode = 'throw'",
        "result_overflow_mode = 'throw'",
        "timeout_overflow_mode = 'throw'",
        "timeout_overflow_mode_leaf = 'throw'",
        "set_overflow_mode = 'throw'",
        "transfer_overflow_mode = 'throw'",
        "distinct_overflow_mode = 'throw'",
    )
)
