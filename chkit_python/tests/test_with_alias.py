from chkit.clickhouse.with_alias import fold_with_aliases


def test_membership_uses_local_binding_and_restores_outer_one() -> None:
    sql = "WITH array(1) AS a SELECT (WITH array(2) AS a SELECT notIn(x, array(2) AS a)), in(y, array(1) AS a)"
    assert fold_with_aliases(sql) == "WITH array(1) AS a SELECT (WITH array(2) AS a SELECT notIn(x, a)), in(y, a)"


def test_unproven_expansions_stay_distinct() -> None:
    for sql in (
        "WITH array(1) AS a, array(2) AS a SELECT in(x, array(1) AS a)",
        "WITH array(1) AS a SELECT (WITH array(2) AS a SELECT in(x, array(1) AS a))",
        "WITH array(1) AS a SELECT in(x, array(2) AS a)",
        "WITH array(1) AS a SELECT in(x, array(1) AS b)",
        "WITH array(1) AS a SELECT other(x, array(1) AS a)",
        "WITH array(1) AS a SELECT arrayMap(a -> in(x, array(1) AS a), xs)",
        "WITH array(1) AS a SELECT x UNION ALL SELECT in(x, array(1) AS a)",
        "WITH a AS (SELECT 1) SELECT in(x, (SELECT 1) AS a)",
    ):
        assert fold_with_aliases(sql) == sql
