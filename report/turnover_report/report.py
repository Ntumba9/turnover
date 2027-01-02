"""Turning the API's answers into the report a manager reads at the end of a shift.

Everything here is pure: the same inputs give the same report, and the clock is
passed in rather than read, so the tests can pin a day.
"""

from __future__ import annotations

from dataclasses import replace

from datetime import date, datetime, time, timedelta, tzinfo
from typing import Iterable, Mapping

from .model import (
    Change,
    ChangeLine,
    Conflict,
    Item,
    OpenConflict,
    OverdueRoom,
    RemovalLine,
    Report,
    UrgentTicket,
)

FIELD_NAMES = {
    "status": "Status",
    "assignee": "Assigned to",
    "note": "Note",
    "priority": "Priority",
    "record": "Removal",
}


def field_name(field: str) -> str:
    return FIELD_NAMES.get(field, field)


def describe(value: object) -> str:
    if value is None:
        return "cleared"
    if isinstance(value, str):
        return value if value else "cleared"
    return str(value)


def day_window(day: date, tz: tzinfo) -> tuple[datetime, datetime]:
    start = datetime.combine(day, time.min, tzinfo=tz)
    return start, start + timedelta(days=1)


def build_report(
    *,
    items: Iterable[Item],
    changes: Iterable[Change],
    conflicts: Iterable[Conflict],
    day: date,
    now: datetime,
    tz: tzinfo,
    checkout: time,
    item_lookup: Mapping[str, Item] | None = None,
) -> Report:
    """What happened today, and what is still waiting for somebody."""
    start, end = day_window(day, tz)
    live = {item.id: item for item in items}
    known = dict(item_lookup or {})
    known.update(live)

    def room_of(item_id: str) -> tuple[str, str]:
        item = known.get(item_id)
        if item is None:
            return "a removed room", "housekeeping"
        return item.room, item.kind

    change_lines: list[ChangeLine] = []
    removals: list[RemovalLine] = []
    removed_at: dict[str, int] = {}
    for change in changes:
        if not (start <= change.at < end):
            continue
        room, kind = room_of(change.item_id)
        if change.field == "record":
            if isinstance(change.value, dict) and change.value.get("deleted"):
                # The tombstone carries the name: by the time this is read the room
                # is no longer in the item list, so the stream is the only place it lives.
                named = change.value.get("room")
                removals.append(
                    RemovalLine(
                        room=str(named) if named else room,
                        kind=str(change.value.get("kind") or kind),
                        actor=change.actor,
                        at=change.at,
                    )
                )
                removed_at[change.item_id] = len(removals) - 1
            elif isinstance(change.value, dict) and change.value.get("deleted") is False:
                # The room came back in the same shift: it is not gone, and a handover
                # that says it is would send somebody looking for a room that is there.
                index = removed_at.pop(change.item_id, None)
                if index is not None:
                    removals[index] = replace(
                        removals[index], put_back_at=change.at, put_back_actor=change.actor
                    )
            continue
        # A tombstone's field writes are noise; the removal line says it once.
        if change.item_id not in live:
            continue
        change_lines.append(
            ChangeLine(
                room=room,
                kind=kind,
                field=change.field,
                value=describe(change.value),
                actor=change.actor,
                at=change.at,
                reason=change.reason,
            )
        )

    open_conflicts: list[OpenConflict] = []
    for conflict in conflicts:
        if conflict.created_at >= end:
            continue
        room, kind = room_of(conflict.item_id)
        if conflict.is_removal:
            changed = conflict.theirs.get("changed", []) if isinstance(conflict.theirs, dict) else []
            what = ", ".join(
                f"{field_name(str(entry.get('field')))} changed by {entry.get('actor')}"
                for entry in changed
                if isinstance(entry, dict)
            ) or "the room changed after that phone last synced"
            open_conflicts.append(
                OpenConflict(
                    room=room,
                    kind=kind,
                    field="record",
                    mine="remove the room",
                    theirs=what,
                    actor=conflict.actor,
                    since=conflict.created_at,
                )
            )
            continue
        open_conflicts.append(
            OpenConflict(
                room=room,
                kind=kind,
                field=conflict.field,
                mine=describe(conflict.mine),
                theirs=describe(conflict.theirs),
                actor=conflict.actor,
                since=conflict.created_at,
            )
        )

    overdue: list[OverdueRoom] = []
    left_behind: list[OverdueRoom] = []
    if now.time() >= checkout:
        for item in live.values():
            if item.kind != "housekeeping":
                continue
            if item.service_date > day.isoformat():
                continue
            if item.text("status") != "dirty":
                continue
            if item.service_date < day.isoformat():
                # A room that was never finished on an earlier day is not this
                # shift's work: it is named once, with the day it belongs to,
                # instead of being reported as overdue every day after it.
                state = item.fields.get("status")
                left_behind.append(
                    OverdueRoom(
                        room=item.room,
                        kind=item.kind,
                        status=item.text("status"),
                        assignee=item.text("assignee") or "nobody",
                        since=state.updated_at if state else item.updated_at,
                        day=item.service_date,
                    )
                )
                continue
            status = item.fields.get("status")
            overdue.append(
                OverdueRoom(
                    room=item.room,
                    kind=item.kind,
                    status=item.text("status"),
                    assignee=item.text("assignee") or "nobody",
                    # When it went dirty, so the report can say how long it has been sitting.
                    since=status.updated_at if status else item.updated_at,
                )
            )
    overdue.sort(key=lambda room: room.room)
    left_behind.sort(key=lambda room: room.room)

    # An urgent ticket is the one thing in this report that must not wait for the
    # morning: somebody wrote "urgent" on it and nobody has finished it.
    urgent: list[UrgentTicket] = []
    for item in live.values():
        if item.kind != "maintenance":
            continue
        if item.text("priority") != "urgent":
            continue
        status = item.text("status")
        if status == "done":
            continue
        state = item.fields.get("status")
        urgent.append(
            UrgentTicket(
                room=item.room,
                status=status,
                assignee=item.text("assignee") or "nobody",
                since=state.updated_at if state else item.updated_at,
            )
        )
    urgent.sort(key=lambda ticket: (ticket.since, ticket.room))

    change_lines.sort(key=lambda line: (line.at, line.room))
    return Report(
        day=day.isoformat(),
        generated_at=now,
        changes=change_lines,
        removals=removals,
        conflicts=sorted(open_conflicts, key=lambda conflict: conflict.since),
        overdue=overdue,
        left_behind=left_behind,
        urgent=urgent,
    )
