from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any, Literal, TypeAlias, cast

from chkit.core.canonical import canonicalize_definitions, definition_key
from chkit.core.conflict_markers import has_conflict_markers
from chkit.core.model import SchemaDefinition, Snapshot
from chkit.core.sql_lexer import js_trim

SnapshotUnreadableReason: TypeAlias = Literal["empty", "conflict_markers", "invalid_json"]


@dataclass(frozen=True, slots=True)
class ReadableSnapshotDocument:
    snapshot: Snapshot
    status: Literal["ok"] = "ok"


@dataclass(frozen=True, slots=True)
class UnreadableSnapshotDocument:
    reason: SnapshotUnreadableReason
    status: Literal["unreadable"] = "unreadable"


ParsedSnapshotDocument: TypeAlias = ReadableSnapshotDocument | UnreadableSnapshotDocument


@dataclass(frozen=True, slots=True)
class SnapshotDiff:
    added: list[str] = field(default_factory=list[str])
    removed: list[str] = field(default_factory=list[str])
    changed: list[str] = field(default_factory=list[str])


def parse_snapshot_document(
    raw: str, *, index_granularity: int | None = None
) -> ParsedSnapshotDocument:
    if js_trim(raw) == "":
        return UnreadableSnapshotDocument(reason="empty")

    try:
        parsed: Any = json.loads(raw)
    except ValueError:
        reason: SnapshotUnreadableReason = (
            "conflict_markers" if has_conflict_markers(raw) else "invalid_json"
        )
        return UnreadableSnapshotDocument(reason=reason)

    if parsed is None:
        msg = "Snapshot JSON is null"
        raise TypeError(msg)
    fields = cast("dict[str, Any]", parsed) if isinstance(parsed, dict) else {}
    generated_at = fields.get("generatedAt")
    definitions = fields.get("definitions")
    snapshot = Snapshot.model_validate(
        {
            "version": 1,
            "generatedAt": "" if generated_at is None else generated_at,
            "definitions": [] if definitions is None else definitions,
        }
    )
    canonical = canonicalize_definitions(snapshot.definitions, index_granularity=index_granularity)
    return ReadableSnapshotDocument(
        snapshot=snapshot.model_copy(update={"definitions": canonical})
    )


def diff_snapshot_definitions(
    previous: list[SchemaDefinition], next_definitions: list[SchemaDefinition]
) -> SnapshotDiff:
    previous_by_key = {definition_key(d): _fingerprint(d) for d in previous}
    next_keys = {definition_key(d) for d in next_definitions}

    added: list[str] = []
    changed: list[str] = []
    for definition in next_definitions:
        key = definition_key(definition)
        before = previous_by_key.get(key)
        if before is None:
            added.append(key)
        elif before != _fingerprint(definition):
            changed.append(key)
    removed = [key for key in previous_by_key if key not in next_keys]

    return SnapshotDiff(added=added, removed=removed, changed=changed)


def _fingerprint(definition: SchemaDefinition) -> str:
    payload = definition.model_dump(mode="json", by_alias=True, exclude_none=True)
    return json.dumps(payload, sort_keys=True)
